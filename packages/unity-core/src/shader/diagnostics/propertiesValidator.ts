import fs from 'node:fs';
import { blankShaderCommentsPreservingLayout } from '../parser/shaderLabVirtualDoc.ts';
import {
  extractCustomEditorDirectives,
  invalidateCustomEditorCache,
  isBuiltInCompiledShaderGui,
  resolveCustomEditorProperties,
} from '../../../../extension/src/shader/shaderCustomEditorResolver.ts';
export { invalidateCustomEditorCache };
import { VALID_SHADERLAB_PROP_TYPES } from './shaderTextUtils.ts';
import type { PureDiagnostic, ShaderDiagnosticContext } from './types.ts';

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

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

function extractDerivedKeywords(propName: string, attrBlock: string): string[] {
  const keywords: string[] = [];
  const upperName = propName.toUpperCase();

  const toggleRe = /\[\s*(?:Toggle|MaterialToggle)\s*(?:\(\s*([^)]*?)\s*\))?\s*\]/g;
  let tm: RegExpExecArray | null;
  while ((tm = toggleRe.exec(attrBlock)) !== null) {
    const explicit = tm[1]?.trim();
    keywords.push(explicit && explicit.length > 0 ? explicit : `${upperName}_ON`);
  }

  const toggleOffRe = /\[\s*ToggleOff\s*(?:\(\s*([^)]*?)\s*\))?\s*\]/g;
  let tom: RegExpExecArray | null;
  while ((tom = toggleOffRe.exec(attrBlock)) !== null) {
    const explicit = tom[1]?.trim();
    keywords.push(explicit && explicit.length > 0 ? explicit : `${upperName}_OFF`);
  }

  const kwEnumRe = /\[\s*KeywordEnum\s*\(\s*([^)]+)\s*\)\s*\]/g;
  let km: RegExpExecArray | null;
  while ((km = kwEnumRe.exec(attrBlock)) !== null) {
    for (const item of km[1].split(',')) {
      const normalized = item.trim().replace(/\s+/g, '_').toUpperCase();
      if (normalized) {
        keywords.push(`${upperName}_${normalized}`);
      }
    }
  }

  return keywords;
}

function isPropUsedInHlslBody(bodyText: string, propName: string): boolean {
  const escaped = escapeRegExp(propName);
  const paramDeclRe = new RegExp(
    `\\b(?:float|half|fixed|int|uint|bool|real|min16float|min10float)[1-4]?(?:x[1-4])?\\s+${escaped}\\s*(?=[,)])`,
    'g',
  );
  const withoutParams = bodyText.replace(paramDeclRe, '');
  const identRe = new RegExp(`(?<![.\\w])${escaped}\\b`);
  return identRe.test(withoutParams);
}

export function validateShaderLabPropertyUsage(ctx: ShaderDiagnosticContext): PureDiagnostic[] {
  const { text, lines, strippedLines, filePath, virtualDoc, reachableWalk, hlslRanges, shaderGraph } = ctx;
  const diags: PureDiagnostic[] = [];
  if (!virtualDoc.isShaderLab) return diags;

  const customEditorProps = new Set<string>();
  const resolvedEditors: string[] = [];
  const customEditorDirectives = extractCustomEditorDirectives(text);
  const seenResolved = new Set<string>();
  for (const dir of customEditorDirectives) {
    const resolution = resolveCustomEditorProperties(shaderGraph.getResolver(), dir.name, filePath);
    if (resolution.resolved) {
      if (!seenResolved.has(dir.name)) {
        seenResolved.add(dir.name);
        resolvedEditors.push(dir.name);
      }
      for (const propName of resolution.referencedProperties) {
        customEditorProps.add(propName);
      }
    } else if (!isBuiltInCompiledShaderGui(dir.name)) {
      diags.push({
        line: dir.line,
        startCol: dir.startCol,
        endCol: dir.endCol,
        message: `[UnitySense] CustomEditor 클래스 '${dir.name}'을(를) 프로젝트 또는 패키지에서 찾을 수 없습니다.`,
        severity: 'warning',
      });
    }
  }

  if (virtualDoc.properties.length === 0) return diags;

  const cleanSources: Array<{ src: string; isShaderLibrary: boolean }> = [
    { src: blankShaderCommentsPreservingLayout(virtualDoc.virtualHlsl), isShaderLibrary: false },
  ];
  for (let fi = 1; fi < reachableWalk.files.length; fi++) {
    const f = reachableWalk.files[fi];
    let fileText = f.virtualHlsl;
    try {
      if (fs.existsSync(f.filePath)) {
        fileText = fs.readFileSync(f.filePath, 'utf8');
      }
    } catch {
      // Keep parsed virtualHlsl fallback
    }
    cleanSources.push({
      src: blankShaderCommentsPreservingLayout(fileText),
      isShaderLibrary: /[\\/]ShaderLibrary[\\/]/i.test(f.filePath),
    });
  }

  const unityPerMaterialRe = /CBUFFER_START\s*\(\s*UnityPerMaterial\s*\)([\s\S]*?)CBUFFER_END/g;
  const anyCbufferRe = /CBUFFER_START\s*\([^)]*\)[\s\S]*?CBUFFER_END/g;
  const dotsInstancingBlockRe =
    /UNITY_DOTS_INSTANCING_START\s*\([^)]*\)[\s\S]*?UNITY_DOTS_INSTANCING_END(?:\s*\([^)]*\))?/g;
  const gpuInstancingBlockRe =
    /UNITY_INSTANCING_BUFFER_START\s*\([^)]*\)[\s\S]*?UNITY_INSTANCING_BUFFER_END\s*\([^)]*\)/g;
  const instancedPropDeclRe =
    /\b(?:UNITY_DOTS_INSTANCED_PROP(?:_OVERRIDE_SUPPORTED|_OVERRIDE_REQUIRED|_FLOAT|_FLOAT2|_FLOAT3|_FLOAT4|_INT|_UINT|_MATRIX)?|UNITY_DEFINE_INSTANCED_PROP)\s*\([^)]*\)/g;
  const dotsAccessMacroRe =
    /\bUNITY_ACCESS_DOTS_INSTANCED_PROP(?:_WITH_DEFAULT|_WITH_CUSTOM_DEFAULT)?\s*\([^)]*\)/g;
  const stringLiteralRe = /"(?:\\.|[^"\\\r\n])*"/g;
  const instancedPropNames = new Set<string>();
  const propIdentRe = /\b(_[A-Za-z0-9_]+)\b/g;
  const collectInstancedPropNames = (chunk: string) => {
    propIdentRe.lastIndex = 0;
    let pm: RegExpExecArray | null;
    while ((pm = propIdentRe.exec(chunk)) !== null) {
      instancedPropNames.add(pm[1]);
    }
  };
  const maskInstancingAndCollect = (m: string) => {
    collectInstancedPropNames(m);
    return m.replace(/[^\n]/g, ' ');
  };
  const maskPreservingNewlines = (m: string) => m.replace(/[^\n]/g, ' ');
  const cbufferBodies: string[] = [];
  const preprocChunks: string[] = [];
  const hlslBodyChunks: string[] = [];
  const localHlslBodyChunks: string[] = [];

  for (const entry of cleanSources) {
    const src = entry.src;
    unityPerMaterialRe.lastIndex = 0;
    let cm: RegExpExecArray | null;
    while ((cm = unityPerMaterialRe.exec(src)) !== null) {
      cbufferBodies.push(cm[1]);
    }

    const withoutCbuffers = src
      .replace(stringLiteralRe, maskPreservingNewlines)
      .replace(anyCbufferRe, maskPreservingNewlines)
      .replace(dotsInstancingBlockRe, maskInstancingAndCollect)
      .replace(gpuInstancingBlockRe, maskInstancingAndCollect)
      .replace(instancedPropDeclRe, maskInstancingAndCollect)
      .replace(dotsAccessMacroRe, maskInstancingAndCollect);
    const srcLines = withoutCbuffers.split(/\r?\n/);
    const bodyLines: string[] = [];
    let inPreprocContinuation = false;

    for (const rawLine of srcLines) {
      if (inPreprocContinuation || /^\s*#/.test(rawLine)) {
        preprocChunks.push(rawLine);
        inPreprocContinuation = rawLine.trimEnd().endsWith('\\');
        bodyLines.push('');
      } else {
        bodyLines.push(rawLine);
      }
    }

    const joinedBody = bodyLines.join('\n');
    hlslBodyChunks.push(joinedBody);
    if (!entry.isShaderLibrary) {
      localHlslBodyChunks.push(joinedBody);
    }
  }

  const hasUnityPerMaterial = cbufferBodies.length > 0;
  const combinedCbufferBody = cbufferBodies.join('\n');
  const combinedPreproc = preprocChunks.join('\n');
  const combinedHlslBody = hlslBodyChunks.join('\n');
  const combinedLocalHlslBody = localHlslBodyChunks.join('\n');

  const renderStateRefs = new Set<string>();
  const propLineSet = new Set<number>(virtualDoc.properties.map((p) => p.line ?? -1));
  const stateRefRe = /\[(_[A-Za-z0-9_]+)\]/g;
  for (let i = 0; i < strippedLines.length; i++) {
    if (propLineSet.has(i)) continue;
    if (hlslRanges.some((r) => i >= r.start && i <= r.end)) continue;
    const lineText = strippedLines[i] ?? '';
    if (/\([^)]*\)\s*=/.test(lineText)) continue;
    stateRefRe.lastIndex = 0;
    let sm: RegExpExecArray | null;
    while ((sm = stateRefRe.exec(lineText)) !== null) {
      renderStateRefs.add(sm[1]);
    }
  }

  const texTypes = new Set(['2D', '2DArray', '3D', 'Cube', 'CubeArray', 'Any']);
  for (const prop of virtualDoc.properties) {
    if (texTypes.has(prop.type)) continue;
    const propLine = prop.line ?? 0;
    const propCol = prop.column ?? 0;

    const attrLines: string[] = [];
    for (let lookback = 0; lookback <= 8 && propLine - lookback >= 0; lookback++) {
      const checkLine = lines[propLine - lookback] ?? '';
      if (lookback > 0 && (checkLine.includes('=') || checkLine.includes('{') || checkLine.includes('}'))) {
        break;
      }
      attrLines.push(checkLine);
    }
    const attrBlock = attrLines.join('\n');

    const hasHideInInspector = /\[HideInInspector\]/.test(attrBlock);
    const hasPerRendererData = /\[PerRendererData\]/.test(attrBlock);
    const hasNonModifiable = /\[NonModifiableTextureData\]/.test(attrBlock);
    const derivedKeywords = extractDerivedKeywords(prop.name, attrBlock);

    const escapedProp = escapeRegExp(prop.name);
    const propRe = new RegExp(`\\b${escapedProp}\\b`);
    const isVarUsed = isPropUsedInHlslBody(combinedHlslBody, prop.name);
    const isVarUsedLocal = isPropUsedInHlslBody(combinedLocalHlslBody, prop.name);
    const hasLooseGlobalDecl = new RegExp(
      `^[ \\t]*(?:uniform\\s+)?(?:float|half|fixed|int|uint|bool|real|min16float|min10float)[1-4]?(?:x[1-4])?\\s+${escapedProp}\\s*(?:=|;|\\[)`,
      'm',
    ).test(combinedHlslBody);
    const isKeywordUsed = derivedKeywords.some((kw) =>
      new RegExp(`\\b${escapeRegExp(kw)}\\b`).test(combinedPreproc),
    );
    const isStateUsed = renderStateRefs.has(prop.name);
    const isCustomEditorUsed = customEditorProps.has(prop.name);
    const isInstancedUsed = instancedPropNames.has(prop.name);
    const inCBuffer = hasUnityPerMaterial && propRe.test(combinedCbufferBody);
    const isInternalEditorProp = prop.displayName.startsWith('__') && isCustomEditorUsed;

    if (isVarUsed) {
      if (
        hasUnityPerMaterial &&
        !inCBuffer &&
        !isInstancedUsed &&
        !hasPerRendererData &&
        !hasNonModifiable &&
        !hasHideInInspector &&
        (hasLooseGlobalDecl || (isVarUsedLocal && !isInternalEditorProp))
      ) {
        diags.push({
          line: propLine,
          startCol: propCol,
          endCol: propCol + prop.name.length,
          message: `[UnitySense] SRP Batcher: 프로퍼티 '${prop.name}'이(가) HLSL에서 사용되지만 CBUFFER_START(UnityPerMaterial)에 선언되어 있지 않습니다.`,
          severity: 'warning',
        });
      }
    } else if (
      !isKeywordUsed &&
      !isStateUsed &&
      !isCustomEditorUsed &&
      !isInstancedUsed &&
      !hasHideInInspector
    ) {
      const message =
        resolvedEditors.length > 0
          ? `[UnitySense] 미사용 프로퍼티: '${prop.name}'이(가) HLSL 변수, 키워드, ShaderLab 렌더 상태 및 CustomEditor(${resolvedEditors.join(', ')}) 어디에서도 사용되지 않습니다.`
          : `[UnitySense] 미사용 프로퍼티: '${prop.name}'이(가) HLSL 변수, 키워드, ShaderLab 렌더 상태 어디에서도 사용되지 않습니다.`;
      diags.push({
        line: propLine,
        startCol: propCol,
        endCol: propCol + prop.name.length,
        message,
        severity: 'warning',
      });
    }
  }

  return diags;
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
