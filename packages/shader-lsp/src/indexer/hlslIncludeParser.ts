import type { HlslSymbolEntry } from '../../../extension/src/contracts/index.ts';
import {
  findBlockIndexAtLine,
  isLineVisibleInPass,
  type ParsedHlslFile,
} from './hlslSymbolTable.ts';

export interface UnresolvedIncludeDiagnostic {
  includePath: string;
  fromFile: string;
  fromUri: string;
  line: number;
  column: number;
  startCol: number;
  endCol: number;
}

export interface IncludeGraphWalkResult {
  files: ParsedHlslFile[];
  unresolvedIncludes: UnresolvedIncludeDiagnostic[];
}

export function extractMemberChainExpression(exprEndSlice: string): string | null {
  let i = exprEndSlice.length - 1;
  while (i >= 0 && /\s/.test(exprEndSlice[i])) i--;
  if (i < 0) return null;

  let pDepth = 0;
  let bDepth = 0;
  const startLimit = 0;
  let start = i;
  while (start >= startLimit) {
    const ch = exprEndSlice[start];
    if (ch === ')') pDepth++;
    else if (ch === '(') {
      if (pDepth === 0) break;
      pDepth--;
    } else if (ch === ']') bDepth++;
    else if (ch === '[') {
      if (bDepth === 0) break;
      bDepth--;
    } else if (pDepth === 0 && bDepth === 0) {
      if (!/[A-Za-z0-9_.]/.test(ch)) {
        break;
      }
    }
    start--;
  }
  const sliced = exprEndSlice.slice(start + 1, i + 1).trim();
  return sliced.length > 0 ? sliced : null;
}

export function findSymbolsVisibleInWalk(
  files: readonly ParsedHlslFile[],
  symbolName: string,
  cursorLine?: number,
): HlslSymbolEntry[] {
  const current = files[0];
  const results: HlslSymbolEntry[] = [];
  const fallbackProps: HlslSymbolEntry[] = [];
  const otherPassHits: HlslSymbolEntry[] = [];

  for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
    const file = files[fileIdx];
    for (const sym of file.symbols) {
      if (sym.name !== symbolName) continue;
      if (sym.kind === 'property') {
        fallbackProps.push(sym);
        continue;
      }
      if (fileIdx === 0 && !isLineVisibleInPass(current?.blocks, sym.line, cursorLine)) {
        otherPassHits.push(sym);
        continue;
      }
      results.push(sym);
    }
  }

  return [...results, ...fallbackProps, ...otherPassHits];
}

export function findAllVisibleSymbolsInWalk(
  files: readonly ParsedHlslFile[],
  cursorLine?: number,
): HlslSymbolEntry[] {
  const current = files[0];
  const out: HlslSymbolEntry[] = [];
  const seen = new Set<string>();
  for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
    const file = files[fileIdx];
    for (const sym of file.symbols) {
      if (
        fileIdx === 0 &&
        sym.kind !== 'property' &&
        !isLineVisibleInPass(current?.blocks, sym.line, cursorLine)
      ) {
        continue;
      }
      const key = `${sym.uri}:${sym.line}:${sym.kind}:${sym.name}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(sym);
      }
    }
  }
  return out;
}

export function findStructFieldsInWalk(
  files: readonly ParsedHlslFile[],
  structName: string,
  cursorLine?: number,
): HlslSymbolEntry[] {
  const current = files[0];
  if (current && cursorLine !== undefined && current.scopedStructFields) {
    const groups = current.scopedStructFields.get(structName);
    if (groups && groups.length > 0) {
      const cursorBlk = findBlockIndexAtLine(current.blocks, cursorLine);
      if (cursorBlk >= 0) {
        const exact = groups.find((g) => g.blockIndex === cursorBlk);
        if (exact) return exact.fields;
        const includedIndices = current.blocks?.[cursorBlk]?.includeBlockIndices ?? [];
        const shared = groups.find((g) => includedIndices.includes(g.blockIndex));
        if (shared) return shared.fields;
      }
      const unblocked = groups.find((g) => g.blockIndex < 0);
      if (unblocked) return unblocked.fields;

      for (const file of files.slice(1)) {
        const headerFields = file.structFieldsByStruct.get(structName);
        if (headerFields && headerFields.length > 0) {
          return headerFields;
        }
      }
      return groups[0].fields;
    }
  }

  for (const file of files) {
    const fields = file.structFieldsByStruct.get(structName);
    if (fields && fields.length > 0) {
      return fields;
    }
  }
  return [];
}

export function inferVariableTypeInWalk(
  files: readonly ParsedHlslFile[],
  varName: string,
  line: number,
): string | null {
  const current = files[0];
  if (current) {
    for (const scope of current.localVarScopes) {
      if (line >= scope.startLine && line <= scope.endLine) {
        const decl = scope.declarations.get(varName);
        if (decl && line >= decl.line) return decl.type;
      }
    }
  }
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const sym = file.symbols.find(
      (s) =>
        s.name === varName &&
        s.kind === 'variable' &&
        (i > 0 || isLineVisibleInPass(file.blocks, s.line, line)),
    );
    if (sym?.returnType) return sym.returnType;
  }
  for (const file of files) {
    const propSym = file.symbols.find((s) => s.name === varName && s.kind === 'property');
    if (propSym?.returnType) return propSym.returnType;
  }
  return null;
}

export function resolveExpressionChainInWalk(
  files: readonly ParsedHlslFile[],
  expression: string,
  line: number,
): {
  type: string | null;
  field: HlslSymbolEntry | null;
  ownerType: string | null;
  rootSymbol: HlslSymbolEntry | null;
} {
  const segments = splitChainSegments(expression.trim());
  if (segments.length === 0) return { type: null, field: null, ownerType: null, rootSymbol: null };

  let currentType = resolveRootSegmentTypeInWalk(files, segments[0], line);
  const rootSymbol = resolveRootSymbolInWalk(files, segments[0], line);
  let lastField: HlslSymbolEntry | null = null;
  let ownerType: string | null = null;

  for (let i = 1; i < segments.length; i++) {
    if (!currentType) return { type: null, field: null, ownerType: null, rootSymbol };
    const rawSeg = segments[i].replace(/\[[^\]]*\]/g, '').trim();
    const callMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(.*\)$/.exec(rawSeg);
    const memberName = callMatch ? callMatch[1] : rawSeg;
    if (!memberName) return { type: null, field: null, ownerType: null, rootSymbol };

    const cleanOwner = unwrapContainerType(currentType, segments[i].includes('['));
    const fields = findStructFieldsInWalk(files, cleanOwner, line);
    const matched = fields.find((f) => f.name === memberName);
    if (matched) {
      ownerType = cleanOwner;
      lastField = matched;
      currentType = matched.returnType ?? null;
      if (currentType && segments[i].includes('[')) {
        currentType = unwrapIndexedElementType(currentType);
      }
      continue;
    }

    const swizzleType = resolveSwizzleType(cleanOwner, memberName);
    if (swizzleType) {
      ownerType = cleanOwner;
      lastField = null;
      currentType = swizzleType;
      continue;
    }

    const builtinMethodType = resolveBuiltinObjectMethodType(cleanOwner, memberName);
    if (builtinMethodType) {
      ownerType = cleanOwner;
      lastField = null;
      currentType = builtinMethodType;
      continue;
    }

    return { type: null, field: null, ownerType: cleanOwner, rootSymbol };
  }

  return { type: currentType, field: lastField, ownerType, rootSymbol };
}

function resolveRootSymbolInWalk(
  files: readonly ParsedHlslFile[],
  segment: string,
  line: number,
): HlslSymbolEntry | null {
  const trimmed = segment.trim();
  const fnCallMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(.*\)$/.exec(trimmed);
  const targetName = fnCallMatch
    ? fnCallMatch[1]
    : /^([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed)?.[1];
  if (!targetName) return null;

  if (!fnCallMatch) {
    const current = files[0];
    if (current) {
      for (const scope of current.localVarScopes) {
        if (line >= scope.startLine && line <= scope.endLine) {
          const decl = scope.declarations.get(targetName);
          if (decl && line >= decl.line) {
            return {
              name: targetName,
              kind: 'variable',
              returnType: decl.type,
              signature: decl.signature,
              uri: current.uri,
              line: decl.line,
              column: decl.column,
            };
          }
        }
      }
    }
  }

  const hits = findSymbolsVisibleInWalk(files, targetName, line);
  if (fnCallMatch) {
    return hits.find((s) => s.kind === 'function') ?? hits[0] ?? null;
  }
  return hits.find((s) => s.kind === 'variable') ?? hits[0] ?? null;
}

function resolveBuiltinObjectMethodType(ownerType: string, methodName: string): string | null {
  if (
    /^(?:Texture|RWTexture)/.test(ownerType) &&
    (methodName === 'Sample' ||
      methodName === 'SampleLevel' ||
      methodName === 'SampleBias' ||
      methodName === 'SampleGrad' ||
      methodName === 'SampleCmp' ||
      methodName === 'SampleCmpLevelZero' ||
      methodName === 'Load')
  ) {
    return methodName.startsWith('SampleCmp') ? 'float' : 'float4';
  }
  if (
    /^(?:StructuredBuffer|RWStructuredBuffer|AppendStructuredBuffer|ConsumeStructuredBuffer|Buffer|RWBuffer)$/.test(
      ownerType,
    ) &&
    methodName === 'Load'
  ) {
    return 'float4';
  }
  return null;
}

function splitChainSegments(expr: string): string[] {
  const out: string[] = [];
  let pDepth = 0;
  let bDepth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '(') pDepth++;
    else if (ch === ')' && pDepth > 0) pDepth--;
    else if (ch === '[') bDepth++;
    else if (ch === ']' && bDepth > 0) bDepth--;
    else if (ch === '.' && pDepth === 0 && bDepth === 0) {
      const part = expr.slice(start, i).trim();
      if (part) out.push(part);
      start = i + 1;
    }
  }
  const tail = expr.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function resolveRootSegmentTypeInWalk(
  files: readonly ParsedHlslFile[],
  segment: string,
  line: number,
): string | null {
  const hasIndex = segment.includes('[');
  const trimmed = segment.trim();
  const fnCallMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(([\s\S]*)\)$/.exec(trimmed);
  if (fnCallMatch) {
    const fnName = fnCallMatch[1];
    const argsBody = fnCallMatch[2];
    const hits = findSymbolsVisibleInWalk(files, fnName, line);
    const fn = hits.find((s) => s.kind === 'function' && s.returnType);
    if (fn?.returnType) return fn.returnType;

    if (
      /^(?:SAMPLE_TEXTURE(?:2D|2D_X|2D_ARRAY|3D|CUBE)(?:_LOD|_BIAS|_GRAD)?|LOAD_TEXTURE(?:2D|2D_X|2D_ARRAY|3D)|tex2D)$/i.test(
        fnName,
      )
    ) {
      return 'float4';
    }
    if (/^SAMPLE_TEXTURE(?:2D|2D_X|2D_ARRAY|CUBE)_SHADOW$/i.test(fnName)) {
      return 'float';
    }
    if (/^UNITY_ACCESS_DOTS_INSTANCED_PROP(?:_WITH_DEFAULT)?$/.test(fnName)) {
      const argParts = argsBody.split(',');
      const propIdent =
        argParts.length >= 2 ? /^([A-Za-z_][A-Za-z0-9_]*)/.exec(argParts[1].trim())?.[1] : undefined;
      if (propIdent) {
        const propHits = findSymbolsVisibleInWalk(files, propIdent, line);
        const varSym = propHits.find((s) => s.kind === 'variable' && s.returnType);
        if (varSym?.returnType) return varSym.returnType;
      }
      const typeArgMatch = /^([A-Za-z_][A-Za-z0-9_]*)/.exec((argParts[0] ?? '').trim());
      if (
        typeArgMatch &&
        /^(?:float|half|real|min16float|fixed|int|uint|bool)(?:[234](?:x[234])?)?$/.test(
          typeArgMatch[1],
        )
      ) {
        return typeArgMatch[1];
      }
      if (propIdent) {
        const propHits = findSymbolsVisibleInWalk(files, propIdent, line);
        const fallbackSym = propHits.find((s) => s.returnType);
        if (fallbackSym?.returnType) return fallbackSym.returnType;
      }
    }
    return null;
  }

  const identMatch = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
  if (!identMatch) return null;
  const rawType = inferVariableTypeInWalk(files, identMatch[1], line);
  if (!rawType) return null;
  return hasIndex ? unwrapIndexedElementType(rawType) : rawType;
}

function unwrapIndexedElementType(typeName: string): string {
  const withoutArrays = typeName.trim().replace(/(?:\[[^\]]*\])+$/, '').trim();
  const generic = /^(?:StructuredBuffer|RWStructuredBuffer|AppendStructuredBuffer|ConsumeStructuredBuffer|Buffer|RWBuffer)<\s*([A-Za-z_][A-Za-z0-9_]*)\s*>$/.exec(
    withoutArrays,
  );
  if (generic) return generic[1];
  return withoutArrays;
}

function unwrapContainerType(typeName: string, indexed: boolean): string {
  const base = indexed ? unwrapIndexedElementType(typeName) : typeName;
  return base.replace(/<.*>$/, '').replace(/(?:\[[^\]]*\])+$/, '').trim();
}

function resolveSwizzleType(ownerType: string, swizzle: string): string | null {
  const vecMatch = /^(float|half|real|min16float|fixed|int|uint|bool)([234])?$/.exec(
    ownerType.trim(),
  );
  if (!vecMatch) return null;
  const scalar = vecMatch[1];
  const dim = vecMatch[2] ? Number(vecMatch[2]) : 1;
  const swizzlePatternByDim: Record<number, RegExp> = {
    1: /^(?:x{1,4}|r{1,4})$/,
    2: /^(?:[xy]{1,4}|[rg]{1,4})$/,
    3: /^(?:[xyz]{1,4}|[rgb]{1,4})$/,
    4: /^(?:[xyzw]{1,4}|[rgba]{1,4})$/,
  };
  if (!swizzlePatternByDim[dim]?.test(swizzle)) return null;
  return swizzle.length === 1 ? scalar : `${scalar}${swizzle.length}`;
}
