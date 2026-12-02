import * as vscode from 'vscode';
import type { IncludeDependencyGraph } from '../../../../unity-core/src/shader/indexer/hlslIncludeGraph.ts';
import { blankShaderCommentsPreservingLayout } from '../../../../unity-core/src/shader/parser/shaderLabVirtualDoc.ts';
import {
  SHADER_KEYWORDS_SKIP,
  stripCommentsAndStringsByLine,
} from '../diagnostics/shaderTextUtils.ts';
import {
  collectIdentifierMatches,
  filterFieldMatchesByStruct,
  type IdentifierMatch,
  resolveTargetStructName,
} from './shaderRefactorProviders.ts';

export class ShaderDocumentHighlightProvider {
  constructor(private readonly shaderGraph?: IncludeDependencyGraph) {}

  public provideDocumentHighlights(
    doc: vscode.TextDocument,
    position: vscode.Position,
  ): vscode.DocumentHighlight[] {
    const wordRange = doc.getWordRangeAtPosition(position, /[A-Za-z_][A-Za-z0-9_]*/);
    if (!wordRange) return [];
    const word = doc.getText(wordRange);
    if (!word || SHADER_KEYWORDS_SKIP.has(word)) return [];

    const lineText = doc.lineAt(position.line).text;
    const isDotCursor = wordRange.start.character > 0 && lineText[wordRange.start.character - 1] === '.';
    const text = doc.getText();
    const allMatches = collectIdentifierMatches(text, word);
    let matches: IdentifierMatch[];

    if (this.shaderGraph) {
      const parsed = this.shaderGraph.setOpenDocumentContent(doc.uri.toString(), text);
      const cursorLine = position.line;
      const isFieldDeclCursor = parsed.symbols.some(
        (s) => s.kind === 'field' && s.name === word && s.line === cursorLine,
      );
      const isFieldCursor = isDotCursor || isFieldDeclCursor;

      if (isFieldCursor) {
        const targetStructName = resolveTargetStructName(
          doc,
          parsed,
          word,
          wordRange,
          position,
          this.shaderGraph,
        );
        if (targetStructName) {
          const entryNorm = this.shaderGraph.normalizeFilePath(doc.uri.toString());
          const lines = text.split(/\r?\n/);
          matches = filterFieldMatchesByStruct(
            allMatches,
            lines,
            parsed,
            word,
            targetStructName,
            entryNorm,
            this.shaderGraph,
          );
        } else {
          matches = allMatches.filter((hit) => {
            const isStructFieldDecl = parsed.symbols.some(
              (s) => s.kind === 'field' && s.name === word && s.line === hit.line,
            );
            return isDotCursor ? hit.isDotAccess : hit.isDotAccess || isStructFieldDecl;
          });
        }
      } else {
        const localScope = parsed.localVarScopes.find(
          (sc) => cursorLine >= sc.startLine && cursorLine <= sc.endLine && sc.declarations.has(word),
        );
        const decl = localScope?.declarations.get(word);
        if (localScope && decl && cursorLine >= decl.line) {
          matches = allMatches.filter(
            (hit) => !hit.isDotAccess && hit.line >= localScope.startLine && hit.line <= localScope.endLine,
          );
        } else {
          matches = allMatches.filter((hit) => !hit.isDotAccess);
        }
      }
    } else {
      matches = allMatches.filter((hit) => (isDotCursor ? hit.isDotAccess : !hit.isDotAccess));
    }

    return matches.map(
      (hit) =>
        new vscode.DocumentHighlight(
          new vscode.Range(hit.line, hit.col, hit.line, hit.col + word.length),
          hit.isWrite ? vscode.DocumentHighlightKind.Write : vscode.DocumentHighlightKind.Read,
        ),
    );
  }
}

export class ShaderFoldingRangeProvider {
  public provideFoldingRanges(doc: vscode.TextDocument): vscode.FoldingRange[] {
    const lines = doc.getText().split(/\r?\n/);
    const strippedLines = stripCommentsAndStringsByLine(lines);
    const ranges: vscode.FoldingRange[] = [];
    const braceStack: number[] = [];
    const directiveStack: number[] = [];
    const regionStack: number[] = [];
    const programStack: Array<{ startLine: number; expectedEnd: 'ENDHLSL' | 'ENDCG' }> = [];

    let blockCommentStart: number | null = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let inString = false;
      for (let c = 0; c < line.length; c++) {
        const ch = line[c];
        const next = line[c + 1];
        if (blockCommentStart !== null) {
          if (ch === '*' && next === '/') {
            if (i > blockCommentStart) {
              ranges.push(new vscode.FoldingRange(blockCommentStart, i, vscode.FoldingRangeKind.Comment));
            }
            blockCommentStart = null;
            c++;
          }
          continue;
        }
        if (inString) {
          if (ch === '\\' && c + 1 < line.length) c++;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') {
          inString = true;
        } else if (ch === '/' && next === '/') {
          break;
        } else if (ch === '/' && next === '*') {
          blockCommentStart = i;
          c++;
        }
      }
    }

    const blockTokenRe = /\b(HLSLPROGRAM|HLSLINCLUDE|CGPROGRAM|CGINCLUDE|ENDHLSL|ENDCG)\b/g;
    for (let i = 0; i < strippedLines.length; i++) {
      const codeOnly = strippedLines[i];
      const trimmedCode = codeOnly.trim();
      const rawTrimmed = lines[i].trim();

      if (/^\/\/\s*#?region\b/i.test(rawTrimmed)) {
        regionStack.push(i);
      } else if (/^\/\/\s*#?endregion\b/i.test(rawTrimmed) && regionStack.length > 0) {
        const start = regionStack.pop()!;
        if (i > start) ranges.push(new vscode.FoldingRange(start, i, vscode.FoldingRangeKind.Region));
      }

      if (/^#\s*(?:if|ifdef|ifndef)\b/.test(trimmedCode)) {
        directiveStack.push(i);
      } else if (/^#\s*endif\b/.test(trimmedCode) && directiveStack.length > 0) {
        const start = directiveStack.pop()!;
        if (i > start) ranges.push(new vscode.FoldingRange(start, i, vscode.FoldingRangeKind.Region));
      }

      blockTokenRe.lastIndex = 0;
      let bm: RegExpExecArray | null;
      while ((bm = blockTokenRe.exec(codeOnly)) !== null) {
        const tok = bm[1];
        if (tok === 'ENDHLSL' || tok === 'ENDCG') {
          for (let k = programStack.length - 1; k >= 0; k--) {
            if (programStack[k].expectedEnd === tok) {
              const [{ startLine }] = programStack.splice(k, 1);
              if (i > startLine) {
                ranges.push(new vscode.FoldingRange(startLine, i, vscode.FoldingRangeKind.Region));
              }
              break;
            }
          }
        } else {
          programStack.push({
            startLine: i,
            expectedEnd: tok.startsWith('HLSL') ? 'ENDHLSL' : 'ENDCG',
          });
        }
      }

      for (const ch of codeOnly) {
        if (ch === '{') braceStack.push(i);
        else if (ch === '}' && braceStack.length > 0) {
          const start = braceStack.pop()!;
          if (i > start) ranges.push(new vscode.FoldingRange(start, i));
        }
      }
    }
    return ranges;
  }
}

export class ShaderDocumentColorProvider {
  public provideDocumentColors(doc: vscode.TextDocument): vscode.ColorInformation[] {
    const cleanLines = blankShaderCommentsPreservingLayout(doc.getText()).split(/\r?\n/);
    const infos: vscode.ColorInformation[] = [];
    const propColorRe =
      /\(\s*([0-9]*\.?[0-9]+)[fFhH]?\s*,\s*([0-9]*\.?[0-9]+)[fFhH]?\s*,\s*([0-9]*\.?[0-9]+)[fFhH]?\s*,\s*([0-9]*\.?[0-9]+)[fFhH]?\s*\)/g;
    const colorVarRe =
      /\b(?:float4|half4|real4|fixed4)\s+[A-Za-z0-9_]*(?:color|col|tint|albedo|diffuse|specular|emissive|emission|ambient)[A-Za-z0-9_]*\s*=\s*(?:float4|half4|real4|fixed4)?\s*\(/i;

    for (let i = 0; i < cleanLines.length; i++) {
      const line = cleanLines[i];
      const isShaderLabColor = /,\s*Color\s*\)\s*=/.test(line);
      const isColorVar = colorVarRe.test(line);
      if (!isShaderLabColor && !isColorVar) continue;

      propColorRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = propColorRe.exec(line)) !== null) {
        const r = Number.parseFloat(m[1]);
        const g = Number.parseFloat(m[2]);
        const b = Number.parseFloat(m[3]);
        const a = Number.parseFloat(m[4]);
        if (r > 1.0 || g > 1.0 || b > 1.0 || a > 1.0 || r < 0 || g < 0 || b < 0 || a < 0) {
          continue;
        }
        const range = new vscode.Range(i, m.index, i, m.index + m[0].length);
        infos.push(new vscode.ColorInformation(range, new vscode.Color(r, g, b, a)));
      }
    }
    return infos;
  }

  public provideColorPresentations(color: vscode.Color): vscode.ColorPresentation[] {
    const fmt = (v: number) => Number(v.toFixed(3)).toString();
    return [
      new vscode.ColorPresentation(`(${fmt(color.red)}, ${fmt(color.green)}, ${fmt(color.blue)}, ${fmt(color.alpha)})`),
    ];
  }
}

const INCLUDE_COMPLETION_LINE_RE = /^\s*#\s*include(?:_with_pragmas)?\s*["<][^">]*$/;

/**
 * Returns a full-identifier replacement range when completing in the middle of an identifier
 * (e.g. `Smooth|step` -> replace `Smoothstep` instead of inserting `Smootherstep` before `step`).
 */
export function computeShaderCompletionReplaceRange(
  lineText: string,
  line: number,
  character: number,
): vscode.Range | undefined {
  const beforeCursor = lineText.slice(0, character);
  if (INCLUDE_COMPLETION_LINE_RE.test(beforeCursor)) {
    return undefined;
  }
  let wordStart = character;
  while (wordStart > 0 && /[A-Za-z0-9_]/.test(lineText[wordStart - 1])) {
    wordStart--;
  }
  let wordEnd = character;
  while (wordEnd < lineText.length && /[A-Za-z0-9_]/.test(lineText[wordEnd])) {
    wordEnd++;
  }
  if (wordEnd <= character) {
    return undefined;
  }
  return new vscode.Range(line, wordStart, line, wordEnd);
}
