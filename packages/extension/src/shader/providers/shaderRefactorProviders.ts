import fs from 'node:fs';
import * as vscode from 'vscode';
import { findCustomEditorPropertyOccurrences } from '../../../../unity-core/src/shader/customEditor/customEditorMatcher.ts';
import {
  extractMemberChainExpression,
  type IncludeDependencyGraph,
} from '../../../../unity-core/src/shader/indexer/hlslIncludeGraph.ts';
import {
  isLineVisibleInPass,
  type ParsedHlslFile,
} from '../../../../unity-core/src/shader/indexer/hlslSymbolTable.ts';
import { isShaderFilePath, normalizePathKey } from '../../../../unity-core/src/vfs/virtualPathResolver.ts';
import {
  SCALAR_OR_VECTOR_TYPE_RE,
  SHADER_KEYWORDS_SKIP,
  stripCommentsAndStringsByLine,
  SWIZZLE_RE,
} from '../diagnostics/shaderTextUtils.ts';

export interface IdentifierMatch {
  line: number;
  col: number;
  isWrite: boolean;
  isDotAccess: boolean;
}

export function collectIdentifierMatches(text: string, symbolName: string): IdentifierMatch[] {
  const escaped = symbolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const wordRe = new RegExp(`\\b${escaped}\\b`, 'g');
  const codeLines = stripCommentsAndStringsByLine(text.split(/\r?\n/));
  const hits: IdentifierMatch[] = [];

  for (let lineIdx = 0; lineIdx < codeLines.length; lineIdx++) {
    const line = codeLines[lineIdx];
    wordRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = wordRe.exec(line)) !== null) {
      const col = m.index;
      const isDotAccess = col > 0 && line[col - 1] === '.';
      const after = line.slice(col + symbolName.length).trimStart();
      const isWrite = /^(?:\+=|-=|\*=|\/=|%=|=(?!=))/.test(after);
      hits.push({ line: lineIdx, col, isWrite, isDotAccess });
    }
  }
  return hits;
}

export function resolveTargetStructName(
  doc: vscode.TextDocument,
  parsed: ParsedHlslFile,
  word: string,
  wordRange: vscode.Range | undefined,
  position: vscode.Position,
  shaderGraph: IncludeDependencyGraph,
): string | null {
  const declSym =
    parsed.symbols.find(
      (s) =>
        s.kind === 'field' &&
        s.name === word &&
        s.line === position.line &&
        position.character >= s.column &&
        position.character <= s.column + s.name.length,
    ) ??
    parsed.symbols.find(
      (s) => s.kind === 'field' && s.name === word && s.line === position.line,
    );
  if (declSym) {
    return declSym.containerName ?? null;
  }

  const lineText = doc.lineAt(position.line).text;
  const isDotCursor = Boolean(
    wordRange && wordRange.start.character > 0 && lineText[wordRange.start.character - 1] === '.',
  );
  if (isDotCursor && wordRange) {
    const chainExpr = extractMemberChainExpression(lineText.slice(0, wordRange.end.character));
    if (chainExpr) {
      const entryNorm = shaderGraph.normalizeFilePath(doc.uri.toString());
      const resolved = shaderGraph.resolveExpressionChain(entryNorm, chainExpr, position.line);
      return resolved.field?.containerName ?? resolved.ownerType ?? null;
    }
  }
  return null;
}

export function filterFieldMatchesByStruct<T extends { line: number; col: number; isDotAccess: boolean }>(
  matches: readonly T[],
  fileLines: readonly string[],
  fileParsed: ParsedHlslFile,
  word: string,
  targetStructName: string,
  filePath: string,
  shaderGraph: IncludeDependencyGraph,
): T[] {
  return matches.filter((hit) => {
    if (hit.isDotAccess) {
      const hitLine = fileLines[hit.line] ?? '';
      const hitChain = extractMemberChainExpression(hitLine.slice(0, hit.col + word.length));
      if (!hitChain) return false;
      const hitResolved = shaderGraph.resolveExpressionChain(filePath, hitChain, hit.line);
      const hitOwner = hitResolved.field?.containerName ?? hitResolved.ownerType ?? null;
      return hitOwner === targetStructName;
    }
    return fileParsed.symbols.some(
      (s) =>
        s.kind === 'field' &&
        s.name === word &&
        s.line === hit.line &&
        s.containerName === targetStructName,
    );
  });
}

function isTokenInCommentOrString(doc: vscode.TextDocument, wordRange: vscode.Range, word: string): boolean {
  const lines = doc.getText().split(/\r?\n/);
  const strippedLines = stripCommentsAndStringsByLine(lines);
  const strippedSlice = (strippedLines[wordRange.start.line] ?? '').slice(
    wordRange.start.character,
    wordRange.end.character,
  );
  return strippedSlice !== word;
}

function isVectorSwizzleToken(
  doc: vscode.TextDocument,
  wordRange: vscode.Range,
  word: string,
  shaderGraph?: IncludeDependencyGraph,
): boolean {
  if (!SWIZZLE_RE.test(word)) return false;
  const lineText = doc.lineAt(wordRange.start.line).text;
  if (wordRange.start.character <= 0 || lineText[wordRange.start.character - 1] !== '.') {
    return false;
  }
  if (!shaderGraph) return true;

  const uriStr = doc.uri.toString();
  shaderGraph.setOpenDocumentContent(uriStr, doc.getText());
  const chainExpr = extractMemberChainExpression(lineText.slice(0, wordRange.end.character));
  if (!chainExpr) return true;

  const entryNorm = shaderGraph.normalizeFilePath(uriStr);
  const resolved = shaderGraph.resolveExpressionChain(entryNorm, chainExpr, wordRange.start.line);
  if (resolved.field !== null) {
    return false;
  }
  if (!resolved.ownerType || resolved.type !== null) {
    return true;
  }
  return SCALAR_OR_VECTOR_TYPE_RE.test(resolved.ownerType.trim());
}

function collectCrossFileOccurrences(
  doc: vscode.TextDocument,
  word: string,
  shaderGraph: IncludeDependencyGraph,
  position: vscode.Position,
  includeCustomEditorRefs = false,
): Array<{ uri: vscode.Uri; filePath: string; line: number; col: number }> {
  const uriStr = doc.uri.toString();
  const entryKey = normalizePathKey(uriStr);
  const entryNorm = shaderGraph.normalizeFilePath(uriStr);
  const parsed = shaderGraph.setOpenDocumentContent(uriStr, doc.getText());
  const cursorLine = position.line;
  const lineText = doc.lineAt(cursorLine).text;
  const wordRange = doc.getWordRangeAtPosition(position, /[A-Za-z_][A-Za-z0-9_]*/);
  const isDotCursor = Boolean(
    wordRange && wordRange.start.character > 0 && lineText[wordRange.start.character - 1] === '.',
  );
  const isFieldDeclCursor = parsed.symbols.some(
    (s) => s.kind === 'field' && s.name === word && s.line === cursorLine,
  );
  const isFieldCursor = isDotCursor || isFieldDeclCursor;

  if (!isFieldCursor) {
    const localScope = parsed.localVarScopes.find(
      (sc) => cursorLine >= sc.startLine && cursorLine <= sc.endLine && sc.declarations.has(word),
    );
    const decl = localScope?.declarations.get(word);
    if (localScope && decl && cursorLine >= decl.line) {
      const matches = collectIdentifierMatches(doc.getText(), word);
      return matches
        .filter(
          (hit) => !hit.isDotAccess && hit.line >= localScope.startLine && hit.line <= localScope.endLine,
        )
        .map((hit) => ({
          uri: doc.uri,
          filePath: entryNorm,
          line: hit.line,
          col: hit.col,
        }));
    }
  }

  const openBuffersByKey = new Map<string, string>();
  for (const openDoc of vscode.workspace.textDocuments ?? []) {
    const openUriStr = openDoc.uri.toString();
    const openKey = normalizePathKey(openUriStr);
    const openText = openDoc.getText();
    openBuffersByKey.set(openKey, openText);
    if (
      openKey !== entryKey &&
      openUriStr.startsWith('file://') &&
      isShaderFilePath(openDoc.fileName || openUriStr)
    ) {
      shaderGraph.setOpenDocumentContent(openUriStr, openText);
    }
  }

  const walk = shaderGraph.collectReachableFiles(uriStr);
  const isShaderFile = /\.(shader|urtshader)$/i.test(entryNorm);
  const isShaderLabProp = parsed.properties.some((p) => p.name === word);
  const declaredInReachableHeader = walk.files
    .slice(1)
    .some((f) => f.symbols.some((s) => s.name === word));
  const restrictToCurrentShaderFile =
    isShaderFile && !isShaderLabProp && !declaredInReachableHeader && !isFieldCursor;

  const parents = restrictToCurrentShaderFile ? [] : [...shaderGraph.findParentIncludeFiles(uriStr)];
  if (!restrictToCurrentShaderFile) {
    for (const h of walk.files.slice(1)) {
      const declaresWord = isFieldCursor
        ? h.symbols.some((s) => s.kind === 'field' && s.name === word)
        : h.symbols.some((s) => s.name === word);
      if (declaresWord) {
        parents.push(...shaderGraph.findParentIncludeFiles(h.uri));
      }
    }
  }
  const candidates = restrictToCurrentShaderFile ? [parsed] : [...walk.files, ...parents];

  const symDeclInCurrent = parsed.symbols.find(
    (s) => s.name === word && s.kind !== 'property' && isLineVisibleInPass(parsed.blocks, s.line, cursorLine),
  );
  const targetStructName = isFieldCursor
    ? resolveTargetStructName(doc, parsed, word, wordRange, position, shaderGraph)
    : null;

  const visitedKeys = new Set<string>();
  const results: Array<{ uri: vscode.Uri; filePath: string; line: number; col: number }> = [];

  for (const file of candidates) {
    const fileKey = normalizePathKey(file.filePath);
    if (visitedKeys.has(fileKey)) continue;
    visitedKeys.add(fileKey);

    const isCurrent = fileKey === entryKey;
    let fileParsed = isCurrent ? parsed : file;
    let content = isCurrent ? doc.getText() : openBuffersByKey.get(fileKey);
    if (content !== undefined) {
      if (!isCurrent) {
        fileParsed = shaderGraph.setOpenDocumentContent(file.uri, content);
      }
    } else {
      try {
        content = fs.existsSync(file.filePath)
          ? fs.readFileSync(file.filePath, 'utf8')
          : file.virtualHlsl;
      } catch {
        content = file.virtualHlsl;
      }
    }

    const matches = collectIdentifierMatches(content, word);
    if (matches.length === 0) continue;

    const filteredMatches = isFieldCursor
      ? targetStructName
        ? filterFieldMatchesByStruct(
            matches,
            content.split(/\r?\n/),
            fileParsed,
            word,
            targetStructName,
            file.filePath,
            shaderGraph,
          )
        : matches.filter((hit) => {
            const isStructFieldDecl = fileParsed.symbols.some(
              (s) => s.kind === 'field' && s.name === word && s.line === hit.line,
            );
            return hit.isDotAccess || isStructFieldDecl;
          })
      : matches.filter((hit) => !hit.isDotAccess);

    for (const hit of filteredMatches) {
      if (
        isCurrent &&
        restrictToCurrentShaderFile &&
        symDeclInCurrent &&
        !isLineVisibleInPass(parsed.blocks, symDeclInCurrent.line, hit.line)
      ) {
        continue;
      }

      results.push({
        uri: vscode.Uri.parse(file.uri),
        filePath: file.filePath,
        line: hit.line,
        col: hit.col,
      });
    }
  }

  // Include connected C# CustomEditor property usages for Shift+F12 (never for Rename).
  if (includeCustomEditorRefs && isShaderFile && isShaderLabProp) {
    const seenOcc = new Set(results.map((r) => `${normalizePathKey(r.filePath)}:${r.line}:${r.col}`));
    const customRefs = findCustomEditorPropertyOccurrences(
      shaderGraph.getResolver(),
      doc.getText(),
      entryNorm,
      word,
    );
    for (const ref of customRefs) {
      const occKey = `${normalizePathKey(ref.filePath)}:${ref.line}:${ref.col}`;
      if (seenOcc.has(occKey)) continue;
      seenOcc.add(occKey);
      results.push({
        uri: vscode.Uri.file(ref.filePath),
        filePath: ref.filePath,
        line: ref.line,
        col: ref.col,
      });
    }
  }
  return results;
}

export class ShaderReferenceProvider {
  constructor(private readonly shaderGraph: IncludeDependencyGraph) {}

  public provideReferences(doc: vscode.TextDocument, position: vscode.Position): vscode.Location[] {
    const wordRange = doc.getWordRangeAtPosition(position, /[A-Za-z_][A-Za-z0-9_]*/);
    if (!wordRange) return [];
    const word = doc.getText(wordRange);
    if (!word || SHADER_KEYWORDS_SKIP.has(word)) return [];

    return collectCrossFileOccurrences(doc, word, this.shaderGraph, position, true).map(
      (occ) =>
        new vscode.Location(occ.uri, new vscode.Range(occ.line, occ.col, occ.line, occ.col + word.length)),
    );
  }
}

export class ShaderRenameProvider {
  constructor(private readonly shaderGraph: IncludeDependencyGraph) {}

  public prepareRename(doc: vscode.TextDocument, position: vscode.Position): vscode.Range {
    const filePath = this.shaderGraph.normalizeFilePath(doc.uri.toString());
    if (filePath.replace(/\\/g, '/').toLowerCase().includes('/library/packagecache/')) {
      throw new Error('[UnitySense] 읽기 전용 PackageCache 셰이더 파일의 심볼은 이름을 변경할 수 없습니다.');
    }
    const wordRange = doc.getWordRangeAtPosition(position, /[A-Za-z_][A-Za-z0-9_]*/);
    if (!wordRange) {
      throw new Error('[UnitySense] 이름을 변경할 심볼 위에 커서를 두세요.');
    }
    const word = doc.getText(wordRange);
    if (!word || SHADER_KEYWORDS_SKIP.has(word)) {
      throw new Error('[UnitySense] 셰이더 예약어는 이름을 변경할 수 없습니다.');
    }
    if (isTokenInCommentOrString(doc, wordRange, word)) {
      throw new Error('[UnitySense] 주석 또는 문자열 리터럴 내부에서는 이름을 변경할 수 없습니다.');
    }
    if (isVectorSwizzleToken(doc, wordRange, word, this.shaderGraph)) {
      throw new Error('[UnitySense] 벡터 스위즐 컴포넌트(.xyz, .rgba)는 이름을 변경할 수 없습니다.');
    }
    return wordRange;
  }

  public provideRenameEdits(
    doc: vscode.TextDocument,
    position: vscode.Position,
    newName: string,
  ): vscode.WorkspaceEdit | undefined {
    const trimmedNewName = newName.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmedNewName) || SHADER_KEYWORDS_SKIP.has(trimmedNewName)) {
      throw new Error(`[UnitySense] '${newName}'은(는) 유효한 HLSL/ShaderLab 식별자 이름이 아닙니다.`);
    }

    const filePath = this.shaderGraph.normalizeFilePath(doc.uri.toString());
    if (filePath.replace(/\\/g, '/').toLowerCase().includes('/library/packagecache/')) {
      return undefined;
    }

    const wordRange = doc.getWordRangeAtPosition(position, /[A-Za-z_][A-Za-z0-9_]*/);
    if (!wordRange) return undefined;
    const word = doc.getText(wordRange);
    if (!word || SHADER_KEYWORDS_SKIP.has(word)) return undefined;
    if (isTokenInCommentOrString(doc, wordRange, word) || isVectorSwizzleToken(doc, wordRange, word, this.shaderGraph)) {
      return undefined;
    }

    const edit = new vscode.WorkspaceEdit();
    for (const occ of collectCrossFileOccurrences(doc, word, this.shaderGraph, position)) {
      if (occ.filePath.replace(/\\/g, '/').toLowerCase().includes('/library/packagecache/')) {
        continue;
      }
      edit.replace(
        occ.uri,
        new vscode.Range(occ.line, occ.col, occ.line, occ.col + word.length),
        trimmedNewName,
      );
    }
    return edit;
  }
}
