import type { HlslSymbolEntry } from '../../../extension/src/contracts/index.ts';
import { blankShaderCommentsPreservingLayout } from '../parser/shaderLexer.ts';
import { extractVirtualHlslDocument, type ShaderCodeBlock } from '../parser/shaderLabVirtualDoc.ts';
import { UnityHlslMacroPrepass } from '../parser/unityHlslMacroPrepass.ts';
import {
  CONTROL_KEYWORDS,
  computeLineStarts,
  findIdentifierColumn,
  findMatchingBrace,
  findMatchingParen,
  offsetToLineCol,
  parseDeclaratorItems,
  parseParameterList,
} from './hlslLexicalUtils.ts';
import {
  collectFunctionBodyScopes,
  findBlockIndexAtLine,
  type ParsedHlslFile,
  type ScopedStructFieldGroup,
} from './hlslScopeResolver.ts';
import { extractDefines, extractIncludes } from './hlslPreprocessorParser.ts';

interface ParseContext {
  cleanNormalized: string;
  normStarts: number[];
  rawLines: string[];
  cleanOrigLines: string[];
  cleanNormLines: string[];
  uri: string;
  blocks: ShaderCodeBlock[];
  symbols: HlslSymbolEntry[];
}

function parseStructs(
  ctx: ParseContext,
  structFieldsByStruct: Map<string, HlslSymbolEntry[]>,
  scopedStructFields: Map<string, ScopedStructFieldGroup[]>,
): Array<{ start: number; end: number }> {
  const { cleanNormalized, normStarts, rawLines, cleanOrigLines, uri, blocks, symbols } = ctx;
  const structRegex = /\bstruct\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/g;
  const structRanges: Array<{ start: number; end: number }> = [];
  let sMatch: RegExpExecArray | null;
  while ((sMatch = structRegex.exec(cleanNormalized)) !== null) {
    const structName = sMatch[1];
    const openBraceIdx = sMatch.index + sMatch[0].length - 1;
    const closeBraceIdx = findMatchingBrace(cleanNormalized, openBraceIdx);
    structRanges.push({ start: sMatch.index, end: closeBraceIdx });

    const structPrefix = /\bstruct\s+/.exec(sMatch[0]);
    const nameInMatch = findIdentifierColumn(
      sMatch[0],
      structName,
      structPrefix ? structPrefix.index + structPrefix[0].length : 0,
    );
    const nameOffset = sMatch.index + (nameInMatch >= 0 ? nameInMatch : 0);
    const sPos = offsetToLineCol(normStarts, nameOffset);
    const origStructLine = rawLines[sPos.line] ?? '';
    const cleanStructLine = cleanOrigLines[sPos.line] ?? origStructLine;
    const exactCol = findIdentifierColumn(cleanStructLine, structName, 0, sPos.column);

    symbols.push({
      name: structName,
      kind: 'struct',
      signature: `struct ${structName}`,
      uri,
      line: sPos.line,
      column: exactCol >= 0 ? exactCol : sPos.column,
    });

    const bodyText = cleanNormalized.slice(openBraceIdx + 1, closeBraceIdx);
    const fieldRegex = /(?:^|(?<=[;\n]))\s*([A-Za-z_][A-Za-z0-9_<>]*)\s+([^;{}]+);/g;
    const fieldList: HlslSymbolEntry[] = [];
    let fMatch: RegExpExecArray | null;
    while ((fMatch = fieldRegex.exec(bodyText)) !== null) {
      const fieldType = fMatch[1].trim();
      const declTail = fMatch[2];
      if (CONTROL_KEYWORDS.has(fieldType) || declTail.includes('(')) continue;

      const tailStartInMatch = fMatch[0].indexOf(declTail);
      for (const item of parseDeclaratorItems(declTail, fieldType)) {
        const absOffset = openBraceIdx + 1 + fMatch.index + tailStartInMatch + item.relOffset;
        const fPos = offsetToLineCol(normStarts, absOffset);
        const origLine = rawLines[fPos.line] ?? '';
        const cleanLine = cleanOrigLines[fPos.line] ?? origLine;
        const origTypeField = cleanLine.trim();
        const col = findIdentifierColumn(cleanLine, item.name, 0, fPos.column);
        const semStr = item.semantic ? ` : ${item.semantic}` : '';

        const fieldEntry: HlslSymbolEntry = {
          name: item.name,
          kind: 'field',
          returnType: item.type,
          signature: `${origTypeField.replace(/;.*$/, '') || `${item.type} ${item.name}${semStr}`}`,
          containerName: structName,
          uri,
          line: fPos.line,
          column: col >= 0 ? col : fPos.column,
        };
        symbols.push(fieldEntry);
        fieldList.push(fieldEntry);
      }
    }

    const blockIndex = findBlockIndexAtLine(blocks, sPos.line);
    const existingGroups = scopedStructFields.get(structName) ?? [];
    existingGroups.push({ blockIndex, fields: fieldList });
    scopedStructFields.set(structName, existingGroups);
    if (!structFieldsByStruct.has(structName)) {
      structFieldsByStruct.set(structName, fieldList);
    }
  }
  return structRanges;
}

function parseCbuffers(ctx: ParseContext): Array<{ start: number; end: number }> {
  const { cleanNormalized, normStarts, rawLines, cleanOrigLines, uri, symbols } = ctx;
  const cbufferRegex = /\bcbuffer\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/g;
  const cbufferRanges: Array<{ start: number; end: number }> = [];
  let cMatch: RegExpExecArray | null;
  while ((cMatch = cbufferRegex.exec(cleanNormalized)) !== null) {
    const cbName = cMatch[1];
    const openBraceIdx = cMatch.index + cMatch[0].length - 1;
    const closeBraceIdx = findMatchingBrace(cleanNormalized, openBraceIdx);
    cbufferRanges.push({ start: cMatch.index, end: closeBraceIdx });

    const cPos = offsetToLineCol(normStarts, cMatch.index);
    const bodyText = cleanNormalized.slice(openBraceIdx + 1, closeBraceIdx);
    const varRegex = /(?:^|(?<=[;\n]))\s*(?:(?:static|const|uniform)\s+)*([A-Za-z_][A-Za-z0-9_<>]*)\s+([^;{}]+);/g;
    let vMatch: RegExpExecArray | null;
    while ((vMatch = varRegex.exec(bodyText)) !== null) {
      const vType = vMatch[1].trim();
      const declTail = vMatch[2];
      if (CONTROL_KEYWORDS.has(vType) || declTail.includes('(')) continue;
      const tailStartInMatch = vMatch[0].indexOf(declTail);
      for (const item of parseDeclaratorItems(declTail, vType)) {
        const absOffset = openBraceIdx + 1 + vMatch.index + tailStartInMatch + item.relOffset;
        const vPos = offsetToLineCol(normStarts, absOffset);
        const origLine = rawLines[vPos.line] ?? '';
        const cleanLine = cleanOrigLines[vPos.line] ?? origLine;
        const col = findIdentifierColumn(cleanLine, item.name, 0, vPos.column);
        symbols.push({
          name: item.name,
          kind: 'variable',
          returnType: item.type,
          signature: `${vType} ${item.name}${item.arraySuffix}`,
          containerName: cbName,
          uri,
          line: vPos.line,
          column: col >= 0 ? col : vPos.column,
        });
      }
    }
    if (!symbols.some((s) => s.name === cbName && s.kind === 'cbuffer')) {
      const cbCol = findIdentifierColumn(cleanOrigLines[cPos.line] ?? rawLines[cPos.line] ?? '', cbName, cPos.column);
      symbols.push({
        name: cbName,
        kind: 'cbuffer',
        signature: `cbuffer ${cbName}`,
        uri,
        line: cPos.line,
        column: cbCol >= 0 ? cbCol : cPos.column,
      });
    }
  }
  return cbufferRanges;
}

function parseFunctions(
  ctx: ParseContext,
  blockContainerRanges: Array<{ start: number; end: number }>,
  localVarScopes: ParsedHlslFile['localVarScopes'],
): Array<{ start: number; end: number }> {
  const { cleanNormalized, normStarts, rawLines, cleanOrigLines, uri, symbols } = ctx;
  const fnHeaderRegex =
    /(?:^|\n)[ \t]*(?:\[[^\]]*\][ \t\r\n]*)*(?:(?:inline|static|extern)[ \t]+)*([A-Za-z_][A-Za-z0-9_<>]*)[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*\(/g;
  const fnBodyRanges: Array<{ start: number; end: number }> = [];
  let fnHeaderMatch: RegExpExecArray | null;
  while ((fnHeaderMatch = fnHeaderRegex.exec(cleanNormalized)) !== null) {
    const returnType = fnHeaderMatch[1].trim();
    const fnName = fnHeaderMatch[2].trim();
    if (CONTROL_KEYWORDS.has(returnType) || CONTROL_KEYWORDS.has(fnName)) continue;

    const inBlock = blockContainerRanges.some(
      (r) => fnHeaderMatch!.index >= r.start && fnHeaderMatch!.index <= r.end,
    );
    if (inBlock) continue;

    const openParenOffset = fnHeaderMatch.index + fnHeaderMatch[0].length - 1;
    const closeParenOffset = findMatchingParen(cleanNormalized, openParenOffset);
    if (closeParenOffset < 0) continue;

    const afterParenMatch = /^\s*(?::\s*[A-Za-z0-9_]+)?\s*(\{|;)/.exec(
      cleanNormalized.slice(closeParenOffset + 1, closeParenOffset + 256),
    );
    if (!afterParenMatch) {
      fnHeaderRegex.lastIndex = closeParenOffset + 1;
      continue;
    }

    const terminator = afterParenMatch[1];
    const rawParamsText = cleanNormalized.slice(openParenOffset + 1, closeParenOffset);
    const rawParams = rawParamsText.trim();

    const returnInMatch = fnHeaderMatch[0].indexOf(returnType);
    const nameInMatch = findIdentifierColumn(
      fnHeaderMatch[0],
      fnName,
      returnInMatch >= 0 ? returnInMatch + returnType.length : 0,
    );
    const nameOffset = fnHeaderMatch.index + (nameInMatch >= 0 ? nameInMatch : 0);
    const fnPos = offsetToLineCol(normStarts, nameOffset);
    const origLine = rawLines[fnPos.line] ?? '';
    const origCleanLine = cleanOrigLines[fnPos.line] ?? origLine;
    const origReturnMatch = /^\s*(?:\[[^\]]*\]\s*)*(?:(?:inline|static|extern)\s+)*([A-Za-z_][A-Za-z0-9_<>]*)\s+/.exec(
      origCleanLine,
    );
    const displayReturn = origReturnMatch ? origReturnMatch[1] : returnType;
    const col = findIdentifierColumn(origCleanLine, fnName, 0, fnPos.column);

    symbols.push({
      name: fnName,
      kind: 'function',
      returnType: displayReturn,
      signature: `${displayReturn} ${fnName}(${rawParams.replace(/\s+/g, ' ')})`,
      parameters: parseParameterList(rawParams),
      uri,
      line: fnPos.line,
      column: col >= 0 ? col : fnPos.column,
    });

    if (terminator === '{') {
      const openBraceIdx = closeParenOffset + 1 + afterParenMatch[0].length - 1;
      const closeBraceIdx = findMatchingBrace(cleanNormalized, openBraceIdx);
      const headerStart = fnHeaderMatch[0].startsWith('\n')
        ? fnHeaderMatch.index + 1
        : fnHeaderMatch.index;
      fnBodyRanges.push({ start: headerStart, end: closeBraceIdx });
      fnHeaderRegex.lastIndex = closeBraceIdx + 1;

      const scopes = collectFunctionBodyScopes({
        cleanNormalized,
        normStarts,
        rawLines,
        cleanOrigLines,
        headerStart,
        openParenOffset,
        rawParamsText,
        openBraceIdx,
        closeBraceIdx,
      });
      localVarScopes.push(...scopes);
    } else {
      fnHeaderRegex.lastIndex = closeParenOffset + 1;
    }
  }
  return fnBodyRanges;
}

function parseGlobalVariables(
  ctx: ParseContext,
  allContainerRanges: Array<{ start: number; end: number }>,
): void {
  const { cleanNormLines, normStarts, rawLines, cleanOrigLines, uri, symbols } = ctx;
  for (let lineIdx = 0; lineIdx < cleanNormLines.length; lineIdx++) {
    const lineStart = normStarts[lineIdx];
    const inAnyContainer = allContainerRanges.some(
      (r) => lineStart >= r.start && lineStart <= r.end,
    );
    if (inAnyContainer) continue;

    const line = cleanNormLines[lineIdx];
    if (/^\s*#/.test(line)) continue;
    const gMatch =
      /^\s*(?:(?:static|const|uniform|extern|groupshared|precise|volatile)\s+)*([A-Za-z_][A-Za-z0-9_<>]*)\s+([^;()]+);/.exec(
        line,
      );
    if (!gMatch) continue;
    const gType = gMatch[1];
    const declTail = gMatch[2];
    if (CONTROL_KEYWORDS.has(gType) || gType === 'return') continue;
    for (const item of parseDeclaratorItems(declTail, gType)) {
      if (symbols.some((s) => s.name === item.name && s.line === lineIdx)) continue;
      const origLine = rawLines[lineIdx] ?? '';
      const cleanLine = cleanOrigLines[lineIdx] ?? origLine;
      const declPrefixMatch =
        /^\s*(?:(?:static|const|uniform|extern|groupshared|precise|volatile)\s+)*([A-Za-z_][A-Za-z0-9_<>]*)\s+/.exec(
          cleanLine,
        );
      const col = findIdentifierColumn(
        cleanLine,
        item.name,
        declPrefixMatch ? declPrefixMatch[0].length : 0,
      );
      symbols.push({
        name: item.name,
        kind: 'variable',
        returnType: item.type,
        signature: `${gType} ${item.name}${item.arraySuffix}`,
        uri,
        line: lineIdx,
        column: col >= 0 ? col : 0,
      });
    }
  }
}

export function parseHlslSymbols(
  sourceText: string,
  filePath: string,
  uri: string,
  prepass = new UnityHlslMacroPrepass(),
): ParsedHlslFile {
  const extracted = extractVirtualHlslDocument(sourceText, filePath);
  const prepassRes = prepass.preprocess(extracted.virtualHlsl, uri);
  const normalized = prepassRes.normalizedText;
  const cleanNormalized = blankShaderCommentsPreservingLayout(normalized);
  const cleanOriginal = blankShaderCommentsPreservingLayout(extracted.virtualHlsl);

  const rawLines = sourceText.split(/\r?\n/);
  const cleanOrigLines = cleanOriginal.split(/\r?\n/);
  const cleanNormLines = cleanNormalized.split(/\r?\n/);
  const normStarts = computeLineStarts(cleanNormalized);

  const includes = extractIncludes(cleanOrigLines, rawLines);
  const macroSymbols = extractDefines(cleanOrigLines, rawLines, uri);
  const symbols: HlslSymbolEntry[] = [...macroSymbols, ...prepassRes.synthesizedSymbols];
  const structFieldsByStruct = new Map<string, HlslSymbolEntry[]>();
  const scopedStructFields = new Map<string, ScopedStructFieldGroup[]>();
  const localVarScopes: ParsedHlslFile['localVarScopes'] = [];

  for (const prop of extracted.properties) {
    symbols.push({
      name: prop.name,
      kind: 'property',
      returnType: prop.type,
      signature: `${prop.name} ("${prop.displayName}", ${prop.type})`,
      documentation: `ShaderLab Property (${prop.shaderName ?? filePath}): ${prop.defaultValue ?? ''}`,
      uri,
      line: prop.line ?? 0,
      column: prop.column ?? 0,
    });
  }

  const ctx: ParseContext = {
    cleanNormalized,
    normStarts,
    rawLines,
    cleanOrigLines,
    cleanNormLines,
    uri,
    blocks: extracted.blocks,
    symbols,
  };

  const structRanges = parseStructs(ctx, structFieldsByStruct, scopedStructFields);
  const cbufferRanges = parseCbuffers(ctx);
  const fnBodyRanges = parseFunctions(ctx, [...structRanges, ...cbufferRanges], localVarScopes);
  parseGlobalVariables(ctx, [...structRanges, ...cbufferRanges, ...fnBodyRanges]);

  return {
    uri,
    filePath,
    shaderName: extracted.shaderName,
    includes,
    symbols,
    properties: extracted.properties,
    pragmas: extracted.pragmas,
    structFieldsByStruct,
    scopedStructFields,
    blocks: extracted.blocks,
    localVarScopes,
    virtualHlsl: extracted.virtualHlsl,
  };
}
