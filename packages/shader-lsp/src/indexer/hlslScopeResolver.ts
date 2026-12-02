import type { HlslSymbolEntry, ShaderPropertyEntry } from '../../../extension/src/contracts/index.ts';
import type { ShaderCodeBlock, ShaderPragmaInfo } from '../parser/shaderLabVirtualDoc.ts';
import {
  CONTROL_KEYWORDS,
  findIdentifierColumn,
  findMatchingParen,
  offsetToLineCol,
  parseDeclaratorItems,
  splitTopLevelCommas,
} from './hlslLexicalUtils.ts';

export interface HlslIncludeDirective {
  rawPath: string;
  isAngleBracket: boolean;
  line: number;
  column: number;
  pathStartColumn: number;
  pathEndColumn: number;
}

export interface LocalVarDeclaration {
  type: string;
  line: number;
  column: number;
  kind: 'parameter' | 'localVariable';
  signature: string;
}

export interface ScopedStructFieldGroup {
  blockIndex: number;
  fields: HlslSymbolEntry[];
}

export interface ParsedHlslFile {
  uri: string;
  filePath: string;
  shaderName: string | null;
  includes: HlslIncludeDirective[];
  symbols: HlslSymbolEntry[];
  properties: ShaderPropertyEntry[];
  pragmas: ShaderPragmaInfo;
  structFieldsByStruct: Map<string, HlslSymbolEntry[]>;
  scopedStructFields?: Map<string, ScopedStructFieldGroup[]>;
  blocks?: ShaderCodeBlock[];
  localVarScopes: Array<{
    startLine: number;
    endLine: number;
    variables: Map<string, string>;
    declarations: Map<string, LocalVarDeclaration>;
  }>;
  virtualHlsl: string;
}

export function findBlockIndexAtLine(blocks: readonly ShaderCodeBlock[] | undefined, line: number): number {
  if (!blocks || blocks.length === 0) return -1;
  for (let i = 0; i < blocks.length; i++) {
    if (line >= blocks[i].startLine && line <= blocks[i].endLine) {
      return i;
    }
  }
  return -1;
}

export function isLineVisibleInPass(
  blocks: readonly ShaderCodeBlock[] | undefined,
  symLine: number,
  cursorLine: number | undefined,
): boolean {
  if (cursorLine === undefined || !blocks || blocks.length <= 1) return true;
  const cursorBlk = findBlockIndexAtLine(blocks, cursorLine);
  const symBlk = findBlockIndexAtLine(blocks, symLine);
  if (cursorBlk < 0 || symBlk < 0) return true;
  if (symBlk === cursorBlk) return true;
  return blocks[cursorBlk].includeBlockIndices.includes(symBlk);
}

interface BlockScopeNode {
  startOffset: number;
  endOffset: number;
  startLine: number;
  endLine: number;
  variables: Map<string, string>;
  declarations: Map<string, LocalVarDeclaration>;
  parent: BlockScopeNode | null;
}

export interface FunctionScopeInput {
  cleanNormalized: string;
  normStarts: number[];
  rawLines: string[];
  cleanOrigLines: string[];
  headerStart: number;
  openParenOffset: number;
  rawParamsText: string;
  openBraceIdx: number;
  closeBraceIdx: number;
}

export function collectFunctionBodyScopes(
  input: FunctionScopeInput,
): ParsedHlslFile['localVarScopes'] {
  const {
    cleanNormalized,
    normStarts,
    rawLines,
    cleanOrigLines,
    headerStart,
    openParenOffset,
    rawParamsText,
    openBraceIdx,
    closeBraceIdx,
  } = input;

  const startPos = offsetToLineCol(normStarts, headerStart);
  const endPos = offsetToLineCol(normStarts, closeBraceIdx);
  const scopeVars = new Map<string, string>();
  const scopeDecls = new Map<string, LocalVarDeclaration>();

  for (const { segment: rawPart, offset: relPartOffset } of splitTopLevelCommas(rawParamsText)) {
    const partStart = openParenOffset + 1 + relPartOffset;
    const withoutDefault = rawPart.split('=')[0].split(':')[0];
    const cleaned = withoutDefault
      .trim()
      .replace(/^(?:in|out|inout|uniform|const)\s+/g, '')
      .trim();
    const pm = /^(.+?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*((?:\[[^\]]*\])+)?$/.exec(cleaned);
    if (!pm) continue;
    const arrSuffix = pm[3] ? pm[3].replace(/\s+/g, '') : '';
    const pType = arrSuffix ? `${pm[1].trim()}${arrSuffix}` : pm[1].trim();
    const pName = pm[2];
    scopeVars.set(pName, pType);
    const nameInPart = withoutDefault.lastIndexOf(pName);
    const absParamOffset = partStart + (nameInPart >= 0 ? nameInPart : 0);
    const pPos = offsetToLineCol(normStarts, absParamOffset);
    const origParamLine = rawLines[pPos.line] ?? '';
    const cleanParamLine = cleanOrigLines[pPos.line] ?? origParamLine;
    const paramCol = findIdentifierColumn(cleanParamLine, pName, 0, pPos.column);
    scopeDecls.set(pName, {
      type: pType,
      line: pPos.line,
      column: paramCol >= 0 ? paramCol : pPos.column,
      kind: 'parameter',
      signature: `${pType} ${pName}`,
    });
  }

  const bodySlice = cleanNormalized.slice(openBraceIdx + 1, closeBraceIdx);
  const rootNode: BlockScopeNode = {
    startOffset: openBraceIdx,
    endOffset: closeBraceIdx,
    startLine: startPos.line,
    endLine: endPos.line,
    variables: scopeVars,
    declarations: scopeDecls,
    parent: null,
  };
  const fnScopes: BlockScopeNode[] = [rootNode];

  const braceOpenStack: number[] = [];
  let inBodyStr = false;
  for (let idx = openBraceIdx + 1; idx < closeBraceIdx; idx++) {
    const ch = cleanNormalized[idx];
    if (inBodyStr) {
      if (ch === '\\') idx++;
      else if (ch === '"') inBodyStr = false;
      continue;
    }
    if (ch === '"') {
      inBodyStr = true;
      continue;
    }
    if (ch === '{') {
      braceOpenStack.push(idx);
    } else if (ch === '}' && braceOpenStack.length > 0) {
      const blkOpen = braceOpenStack.pop()!;
      const blkStartPos = offsetToLineCol(normStarts, blkOpen);
      const blkEndPos = offsetToLineCol(normStarts, idx);
      fnScopes.push({
        startOffset: blkOpen,
        endOffset: idx,
        startLine: blkStartPos.line,
        endLine: blkEndPos.line,
        variables: new Map(),
        declarations: new Map(),
        parent: null,
      });
    }
  }

  fnScopes.sort((a, b) => (a.endOffset - a.startOffset) - (b.endOffset - b.startOffset));
  for (const node of fnScopes) {
    if (node === rootNode) continue;
    node.parent =
      fnScopes.find(
        (cand) =>
          cand !== node &&
          cand.startOffset <= node.startOffset &&
          cand.endOffset >= node.endOffset,
      ) ?? rootNode;
  }

  const findEnclosingScope = (absOffset: number): BlockScopeNode => {
    for (const node of fnScopes) {
      if (absOffset >= node.startOffset && absOffset <= node.endOffset) {
        return node;
      }
    }
    return rootNode;
  };

  const forVarRegex = /\bfor\s*\(\s*(?:const\s+)?([A-Za-z_][A-Za-z0-9_<>]*)\s+([^;)]+);/g;
  let fvMatch: RegExpExecArray | null;
  while ((fvMatch = forVarRegex.exec(bodySlice)) !== null) {
    const lType = fvMatch[1];
    const declTail = fvMatch[2];
    if (CONTROL_KEYWORDS.has(lType)) continue;
    const forAbsOffset = openBraceIdx + 1 + fvMatch.index;
    const forOpenParen = cleanNormalized.indexOf('(', forAbsOffset);
    const forCloseParen = forOpenParen >= 0 ? findMatchingParen(cleanNormalized, forOpenParen) : -1;

    let targetScope: BlockScopeNode | null = null;
    if (forCloseParen >= 0) {
      let afterIdx = forCloseParen + 1;
      while (afterIdx < closeBraceIdx && /\s/.test(cleanNormalized[afterIdx])) {
        afterIdx++;
      }
      if (afterIdx < closeBraceIdx && cleanNormalized[afterIdx] === '{') {
        targetScope = fnScopes.find((s) => s.startOffset === afterIdx) ?? null;
        if (targetScope && forAbsOffset < targetScope.startOffset) {
          const forStartPos = offsetToLineCol(normStarts, forAbsOffset);
          targetScope.startOffset = forAbsOffset;
          targetScope.startLine = Math.min(targetScope.startLine, forStartPos.line);
        }
      } else {
        let pDepth = 0;
        let stmtEnd = closeBraceIdx;
        for (let k = afterIdx; k < closeBraceIdx; k++) {
          const c = cleanNormalized[k];
          if (c === '(') pDepth++;
          else if (c === ')' && pDepth > 0) pDepth--;
          else if (c === ';' && pDepth === 0) {
            stmtEnd = k;
            break;
          }
        }
        const forStartPos = offsetToLineCol(normStarts, forAbsOffset);
        const forEndPos = offsetToLineCol(normStarts, stmtEnd);
        targetScope = {
          startOffset: forAbsOffset,
          endOffset: stmtEnd,
          startLine: forStartPos.line,
          endLine: forEndPos.line,
          variables: new Map(),
          declarations: new Map(),
          parent: findEnclosingScope(forAbsOffset),
        };
        fnScopes.push(targetScope);
      }
    }
    if (!targetScope) {
      targetScope = findEnclosingScope(forAbsOffset);
    }

    const tailStart = fvMatch[0].indexOf(declTail);
    for (const item of parseDeclaratorItems(declTail, lType)) {
      targetScope.variables.set(item.name, item.type);
      const absVarOffset = openBraceIdx + 1 + fvMatch.index + tailStart + item.relOffset;
      const lvPos = offsetToLineCol(normStarts, absVarOffset);
      const origVarLine = rawLines[lvPos.line] ?? '';
      const cleanVarLine = cleanOrigLines[lvPos.line] ?? origVarLine;
      const varCol = findIdentifierColumn(cleanVarLine, item.name, 0, lvPos.column);
      targetScope.declarations.set(item.name, {
        type: item.type,
        line: lvPos.line,
        column: varCol >= 0 ? varCol : lvPos.column,
        kind: 'localVariable',
        signature: `${item.type} ${item.name}`,
      });
    }
  }

  fnScopes.sort((a, b) => (a.endOffset - a.startOffset) - (b.endOffset - b.startOffset));

  const localVarRegex =
    /(?:^|(?<=[;\n{}]))\s*(?:(?:static|const)\s+)*([A-Za-z_][A-Za-z0-9_<>]*)\s+([^;{}]+);/g;
  let lvMatch: RegExpExecArray | null;
  while ((lvMatch = localVarRegex.exec(bodySlice)) !== null) {
    const lType = lvMatch[1];
    const declTail = lvMatch[2];
    if (CONTROL_KEYWORDS.has(lType) || lType === 'return' || lType === 'case') continue;
    const absMatchOffset = openBraceIdx + 1 + lvMatch.index;
    const targetScope = findEnclosingScope(absMatchOffset);
    const tailStart = lvMatch[0].indexOf(declTail);
    for (const item of parseDeclaratorItems(declTail, lType)) {
      targetScope.variables.set(item.name, item.type);
      const absVarOffset = openBraceIdx + 1 + lvMatch.index + tailStart + item.relOffset;
      const lvPos = offsetToLineCol(normStarts, absVarOffset);
      const origVarLine = rawLines[lvPos.line] ?? '';
      const cleanVarLine = cleanOrigLines[lvPos.line] ?? origVarLine;
      const varCol = findIdentifierColumn(cleanVarLine, item.name, 0, lvPos.column);
      targetScope.declarations.set(item.name, {
        type: item.type,
        line: lvPos.line,
        column: varCol >= 0 ? varCol : lvPos.column,
        kind: 'localVariable',
        signature: `${lType} ${item.name}${item.arraySuffix}`,
      });
    }
  }

  const outerToInner = [...fnScopes].sort(
    (a, b) => (b.endOffset - a.startOffset) - (a.endOffset - a.startOffset),
  );
  for (const node of outerToInner) {
    if (!node.parent) continue;
    const mergedVars = new Map(node.parent.variables);
    for (const [k, v] of node.variables) mergedVars.set(k, v);
    node.variables = mergedVars;

    const mergedDecls = new Map(node.parent.declarations);
    for (const [k, v] of node.declarations) mergedDecls.set(k, v);
    node.declarations = mergedDecls;
  }

  const innerToOuter = [...fnScopes].sort(
    (a, b) =>
      (a.endLine - a.startLine) - (b.endLine - b.startLine) ||
      (a.endOffset - a.startOffset) - (b.endOffset - b.startOffset),
  );
  return innerToOuter.map((node) => ({
    startLine: node.startLine,
    endLine: node.endLine,
    variables: node.variables,
    declarations: node.declarations,
  }));
}

export function findSymbolsByNameInFiles(
  files: Iterable<ParsedHlslFile>,
  name: string,
): HlslSymbolEntry[] {
  const results: HlslSymbolEntry[] = [];
  for (const file of files) {
    for (const sym of file.symbols) {
      if (sym.name === name) results.push(sym);
    }
  }
  return results;
}

export function findStructFieldInFiles(
  files: Iterable<ParsedHlslFile>,
  structName: string,
  fieldName: string,
): HlslSymbolEntry[] {
  const results: HlslSymbolEntry[] = [];
  for (const file of files) {
    const fields = file.structFieldsByStruct.get(structName);
    if (!fields) continue;
    for (const f of fields) {
      if (f.name === fieldName) results.push(f);
    }
  }
  return results;
}

export function inferVariableTypeAtLineInFile(
  file: ParsedHlslFile | undefined,
  varName: string,
  line: number,
): string | null {
  if (!file) return null;
  for (const scope of file.localVarScopes) {
    if (line >= scope.startLine && line <= scope.endLine) {
      const decl = scope.declarations.get(varName);
      if (decl && line >= decl.line) return decl.type;
    }
  }
  const hlslSym = file.symbols.find(
    (s) =>
      s.name === varName &&
      s.kind === 'variable' &&
      isLineVisibleInPass(file.blocks, s.line, line),
  );
  if (hlslSym?.returnType) return hlslSym.returnType;
  const propSym = file.symbols.find((s) => s.name === varName && s.kind === 'property');
  return propSym?.returnType ?? null;
}
