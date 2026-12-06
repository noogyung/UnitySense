import { blankShaderCommentsPreservingLayout } from '../parser/shaderLabVirtualDoc.ts';
import { VALID_SHADERLAB_PROP_TYPES } from './shaderTextUtils.ts';
import type { PureDiagnostic, ShaderDiagnosticContext } from './types.ts';

function findMatchingDelimiter(
  text: string,
  startIdx: number,
  openChar: string,
  closeChar: string,
): number {
  let depth = 1;
  let inString = false;
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') {
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function validateShaderLabPropertiesSyntax(ctx: ShaderDiagnosticContext): PureDiagnostic[] {
  const { text, virtualDoc } = ctx;
  const diags: PureDiagnostic[] = [];
  if (!virtualDoc.isShaderLab) return diags;

  const cleanPropsSource = blankShaderCommentsPreservingLayout(text);
  const propBlockHeader = /\bProperties\s*\{/.exec(cleanPropsSource);
  if (!propBlockHeader) return diags;

  const propBlockStart = propBlockHeader.index + propBlockHeader[0].length;
  const foundEnd = findMatchingDelimiter(cleanPropsSource, propBlockStart, '{', '}');
  const propBlockEnd = foundEnd >= 0 ? foundEnd : cleanPropsSource.length;

  const propLineStarts = [0];
  for (let idx = 0; idx < cleanPropsSource.length; idx++) {
    if (cleanPropsSource.charCodeAt(idx) === 10) propLineStarts.push(idx + 1);
  }
  const offsetToLineCol = (offset: number): { line: number; col: number } => {
    let lo = 0;
    let hi = propLineStarts.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (propLineStarts[mid] > offset) hi = mid;
      else lo = mid + 1;
    }
    const line = Math.max(0, lo - 1);
    return { line, col: offset - propLineStarts[line] };
  };

  const propBody = cleanPropsSource.slice(propBlockStart, propBlockEnd);
  const propDeclRe = /^[ \t]*(?:\[[^\]]*\][ \t]*)*([A-Za-z_][A-Za-z0-9_]*)[ \t]*\(/gm;
  const seenPropNames = new Set<string>();
  let pm: RegExpExecArray | null;
  while ((pm = propDeclRe.exec(propBody)) !== null) {
    const propName = pm[1];
    const openParenRel = pm.index + pm[0].length - 1;
    const nameRel = propBody.lastIndexOf(propName, openParenRel);
    const namePos = offsetToLineCol(propBlockStart + nameRel);

    if (seenPropNames.has(propName)) {
      diags.push({
        line: namePos.line,
        startCol: namePos.col,
        endCol: namePos.col + propName.length,
        message: `[UnitySense] 중복된 ShaderLab 프로퍼티 '${propName}'입니다.`,
        severity: 'error',
      });
    } else {
      seenPropNames.add(propName);
    }

    const closeParenRel = findMatchingDelimiter(propBody, openParenRel + 1, '(', ')');
    if (closeParenRel < 0) continue;

    const inner = propBody.slice(openParenRel + 1, closeParenRel);
    let inInnerStr = false;
    let innerParenDepth = 0;
    let commaIdx = -1;
    for (let k = 0; k < inner.length; k++) {
      const ch = inner[k];
      if (inInnerStr) {
        if (ch === '\\') { k++; continue; }
        if (ch === '"') inInnerStr = false;
        continue;
      }
      if (ch === '"') { inInnerStr = true; continue; }
      if (ch === '(') innerParenDepth++;
      else if (ch === ')') innerParenDepth--;
      else if (ch === ',' && innerParenDepth === 0) { commaIdx = k; break; }
    }
    if (commaIdx < 0) continue;

    const rawType = inner.slice(commaIdx + 1).trim();
    const typeOffset = propBlockStart + openParenRel + 1 + commaIdx + 1 + inner.slice(commaIdx + 1).indexOf(rawType);
    const typePos = offsetToLineCol(Math.max(0, typeOffset));
    const lowerType = rawType.toLowerCase();
    const rangeMatch = /^range\s*\(\s*([^,]+?)\s*,\s*([^)]+?)\s*\)$/i.exec(rawType);
    let normalizedPropType = '';
    if (rangeMatch) {
      const minVal = Number(rangeMatch[1]);
      const maxVal = Number(rangeMatch[2]);
      normalizedPropType = 'range';
      if (!Number.isFinite(minVal) || !Number.isFinite(maxVal) || minVal > maxVal) {
        diags.push({
          line: typePos.line,
          startCol: typePos.col,
          endCol: typePos.col + rawType.length,
          message: `[UnitySense] 잘못된 ShaderLab Range 범위 '${rawType}'입니다 (min <= max 숫자여야 합니다).`,
          severity: 'error',
        });
      }
    } else if (VALID_SHADERLAB_PROP_TYPES.has(lowerType)) {
      normalizedPropType = lowerType;
    } else {
      diags.push({
        line: typePos.line,
        startCol: typePos.col,
        endCol: typePos.col + Math.max(1, rawType.length),
        message: `[UnitySense] 잘못된 ShaderLab 프로퍼티 타입 '${rawType}'입니다.`,
        severity: 'error',
      });
    }

    const afterClose = propBody.slice(closeParenRel + 1);
    const eqMatch = /^[ \t]*=[ \t]*([^\r\n]+)/.exec(afterClose);
    if (eqMatch && normalizedPropType) {
      const defVal = eqMatch[1].trim();
      const defOffset = propBlockStart + closeParenRel + 1 + eqMatch[0].indexOf(defVal);
      const defPos = offsetToLineCol(defOffset);
      if (
        (normalizedPropType === '2d' ||
          normalizedPropType === '2darray' ||
          normalizedPropType === '3d' ||
          normalizedPropType === 'cube' ||
          normalizedPropType === 'cubearray') &&
        !defVal.startsWith('"')
      ) {
        diags.push({
          line: defPos.line,
          startCol: defPos.col,
          endCol: defPos.col + defVal.length,
          message: `[UnitySense] 텍스처 프로퍼티 '${propName}'의 기본값은 "white" {} 같은 문자열 형식이어야 합니다.`,
          severity: 'error',
        });
      } else if (
        (normalizedPropType === 'color' || normalizedPropType === 'vector') &&
        !defVal.startsWith('(')
      ) {
        diags.push({
          line: defPos.line,
          startCol: defPos.col,
          endCol: defPos.col + defVal.length,
          message: `[UnitySense] ${rawType} 프로퍼티 '${propName}'의 기본값은 (x, y, z, w) 괄호 형식이어야 합니다.`,
          severity: 'error',
        });
      }
    }
  }

  return diags;
}
