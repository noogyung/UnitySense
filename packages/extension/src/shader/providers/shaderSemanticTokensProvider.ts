import * as vscode from 'vscode';
import type { IncludeDependencyGraph } from '../../../../unity-core/src/shader/indexer/hlslIncludeGraph.ts';
import { extractVirtualHlslDocument } from '../../../../unity-core/src/shader/parser/shaderLabVirtualDoc.ts';
import {
  SHADER_KEYWORDS_SKIP,
  stripCommentsAndStringsByLine,
  SWIZZLE_RE,
} from '../diagnostics/shaderTextUtils.ts';

export const SHADER_SEMANTIC_TOKEN_TYPES = [
  'struct',
  'function',
  'parameter',
  'variable',
  'property',
  'macro',
  'type',
] as const;

export const SHADER_SEMANTIC_TOKEN_MODIFIERS = ['declaration', 'readonly'] as const;

export class ShaderSemanticTokensProvider {
  constructor(
    private readonly shaderGraph: IncludeDependencyGraph,
    private readonly legend: vscode.SemanticTokensLegend,
  ) {}

  public provideDocumentSemanticTokens(doc: vscode.TextDocument): vscode.SemanticTokens | undefined {
    const text = doc.getText();
    this.shaderGraph.setOpenDocumentContent(doc.uri.toString(), text);
    const filePath = this.shaderGraph.normalizeFilePath(doc.uri.toString());
    const walk = this.shaderGraph.collectReachableFiles(doc.uri.toString());
    const parsed = walk.files[0];
    if (!parsed) return undefined;

    const virtualDoc = extractVirtualHlslDocument(text, filePath);
    const pragmaEntryNames = new Set(virtualDoc.pragmas.entryPoints.map((e) => e.name));
    const pragmaKeywords = new Set<string>();
    for (const grp of virtualDoc.pragmas.keywordGroups) {
      for (const kw of grp.keywords) {
        if (!/^_+$/.test(kw)) pragmaKeywords.add(kw);
      }
    }

    const structNames = new Set<string>();
    const functionNames = new Set<string>();
    const propertyNames = new Set<string>();
    const macroNames = new Set<string>();
    const globalVarNames = new Set<string>();

    for (const f of walk.files) {
      for (const sym of f.symbols) {
        if (sym.kind === 'struct') structNames.add(sym.name);
        else if (sym.kind === 'function') functionNames.add(sym.name);
        else if (sym.kind === 'property') propertyNames.add(sym.name);
        else if (sym.kind === 'macro') macroNames.add(sym.name);
        else if (sym.kind === 'variable' || sym.kind === 'cbuffer') globalVarNames.add(sym.name);
      }
    }

    const lines = text.split(/\r?\n/);
    const codeLines = stripCommentsAndStringsByLine(lines);
    const builder = new vscode.SemanticTokensBuilder(this.legend);

    const hlslRanges = virtualDoc.isShaderLab
      ? virtualDoc.blocks.map((b) => ({ start: b.startLine, end: b.endLine }))
      : [{ start: 0, end: Math.max(0, lines.length - 1) }];

    const isInsideHlsl = (lineIdx: number): boolean =>
      hlslRanges.some((r) => lineIdx >= r.start && lineIdx <= r.end);

    for (let lineIdx = 0; lineIdx < codeLines.length; lineIdx++) {
      const codeLine = codeLines[lineIdx];
      const inHlsl = isInsideHlsl(lineIdx);

      if (!inHlsl) {
        const identRe = /\b([A-Za-z_][A-Za-z0-9_]*)\b/g;
        let m: RegExpExecArray | null;
        while ((m = identRe.exec(codeLine)) !== null) {
          const ident = m[1];
          if (propertyNames.has(ident) && !SHADER_KEYWORDS_SKIP.has(ident)) {
            builder.push(lineIdx, m.index, ident.length, 4, 0);
          }
        }
        continue;
      }

      if (/^\s*#/.test(codeLine)) {
        const trimmed = codeLine.trim();
        const incDirectiveMatch = /^(\s*#\s*(?:include_with_pragmas|include))\b/.exec(codeLine);
        if (incDirectiveMatch) {
          const hashIdx = incDirectiveMatch[1].indexOf('#');
          if (hashIdx >= 0) {
            builder.push(lineIdx, hashIdx, incDirectiveMatch[1].length - hashIdx, 5, 0);
          }
        } else if (/^#\s*pragma\b/.test(trimmed)) {
          const identRe = /\b([A-Za-z_][A-Za-z0-9_]*)\b/g;
          let m: RegExpExecArray | null;
          while ((m = identRe.exec(codeLine)) !== null) {
            const ident = m[1];
            if (pragmaEntryNames.has(ident)) {
              builder.push(lineIdx, m.index, ident.length, 1, 0);
            } else if (pragmaKeywords.has(ident) || macroNames.has(ident)) {
              builder.push(lineIdx, m.index, ident.length, 5, 0);
            }
          }
        } else if (/^#\s*(?:if|ifdef|ifndef|elif)\b/.test(trimmed)) {
          const identRe = /\b([A-Za-z_][A-Za-z0-9_]*)\b/g;
          let m: RegExpExecArray | null;
          while ((m = identRe.exec(codeLine)) !== null) {
            const ident = m[1];
            if (ident === 'if' || ident === 'ifdef' || ident === 'ifndef' || ident === 'elif' || ident === 'defined') {
              continue;
            }
            if (macroNames.has(ident) || pragmaKeywords.has(ident) || /^[A-Z][A-Z0-9_]{2,}$/.test(ident)) {
              builder.push(lineIdx, m.index, ident.length, 5, 0);
            }
          }
        }
        continue;
      }

      const scope = parsed.localVarScopes.find(
        (sc) => lineIdx >= sc.startLine && lineIdx <= sc.endLine,
      );

      const identRe = /\b([A-Za-z_][A-Za-z0-9_]*)\b/g;
      let m: RegExpExecArray | null;
      while ((m = identRe.exec(codeLine)) !== null) {
        const ident = m[1];
        const col = m.index;
        if (SHADER_KEYWORDS_SKIP.has(ident)) continue;

        const isDotMember = col > 0 && codeLine[col - 1] === '.';
        if (isDotMember) {
          const isCall = codeLine.slice(col + ident.length).trimStart().startsWith('(');
          if (isCall) {
            builder.push(lineIdx, col, ident.length, 1, 0);
          } else if (!SWIZZLE_RE.test(ident)) {
            builder.push(lineIdx, col, ident.length, 4, 0);
          }
          continue;
        }

        const localDecl = scope?.declarations.get(ident);
        if (localDecl && lineIdx >= localDecl.line) {
          const typeIdx = localDecl.kind === 'parameter' ? 2 : 3;
          const modMask = localDecl.line === lineIdx ? 1 : 0;
          builder.push(lineIdx, col, ident.length, typeIdx, modMask);
          continue;
        }

        if (structNames.has(ident)) {
          builder.push(lineIdx, col, ident.length, 0, 0);
        } else if (functionNames.has(ident)) {
          builder.push(lineIdx, col, ident.length, 1, 0);
        } else if (globalVarNames.has(ident)) {
          builder.push(lineIdx, col, ident.length, 3, 0);
        } else if (propertyNames.has(ident)) {
          builder.push(lineIdx, col, ident.length, 4, 0);
        } else if (macroNames.has(ident) || pragmaKeywords.has(ident)) {
          builder.push(lineIdx, col, ident.length, 5, 0);
        } else if (codeLine.slice(col + ident.length).trimStart().startsWith('(')) {
          builder.push(lineIdx, col, ident.length, 1, 0);
        }
      }
    }

    return builder.build();
  }
}
