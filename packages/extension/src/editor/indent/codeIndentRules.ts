import type { SupportedAutoIndentLanguage } from './codeIndentScanner.ts';

export interface AutoIndentOptions {
  tabSize: number;
  insertSpaces: boolean;
}

export interface LineIndentEdit {
  line: number;
  oldIndentLength: number;
  newIndent: string;
}

export interface BraceFrame {
  isSwitch: boolean;
  inCaseBody: boolean;
  isMacroBlock?: boolean;
}

export const SHADER_LAB_DOC_RE =
  /^\s*(?:Shader\b|HLSLPROGRAM\b|HLSLINCLUDE\b|CGPROGRAM\b|CGINCLUDE\b|GLSLPROGRAM\b)/;
export const SHADER_BLOCK_OPEN_RE =
  /^(?:HLSLPROGRAM|HLSLINCLUDE|CGPROGRAM|CGINCLUDE|GLSLPROGRAM)\b/;
export const SHADER_BLOCK_CLOSE_RE = /^(?:ENDHLSL|ENDCG|ENDGLSL)\b/;
export const SHADER_MACRO_BLOCK_OPEN_RE =
  /^(?:CBUFFER_START(?:_WITH_SRP)?|UNITY_INSTANCING_BUFFER_START|UNITY_DOTS_INSTANCING_START)\b/;
export const SHADER_MACRO_BLOCK_CLOSE_RE =
  /^(?:CBUFFER_END|UNITY_INSTANCING_BUFFER_END|UNITY_DOTS_INSTANCING_END)\b/;
export const HLSL_STANDALONE_MACRO_RE = /^[A-Z][A-Z0-9_]{2,}(?:\s*\(.*\))?$/;

export function getLeadingWhitespaceLength(line: string): number {
  let len = 0;
  while (len < line.length && (line[len] === ' ' || line[len] === '\t')) {
    len++;
  }
  return len;
}

export function findMatchingCloseParen(str: string, openParenIdx: number): number {
  let depth = 0;
  for (let i = openParenIdx; i < str.length; i++) {
    if (str[i] === '(') depth++;
    else if (str[i] === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function isSwitchHeader(codeTrimmed: string): boolean {
  const m = /\bswitch\s*\(/.exec(codeTrimmed);
  if (!m) return false;
  const openIdx = m.index + m[0].length - 1;
  const closeIdx = findMatchingCloseParen(codeTrimmed, openIdx);
  if (closeIdx < 0) return false;
  return /^\s*\{?$/.test(codeTrimmed.slice(closeIdx + 1));
}

export function isCaseOrDefaultLabel(codeTrimmed: string): boolean {
  return /^(?:case\b.*:|default\s*:)/.test(codeTrimmed);
}

export function isBracelessControlHeader(
  codeTrimmed: string,
  language: SupportedAutoIndentLanguage,
): boolean {
  if (language === 'shader' && /^\s*#/.test(codeTrimmed)) return false;
  if (codeTrimmed.endsWith('{') || codeTrimmed.endsWith(';')) return false;
  const m = /^(?:else\s+if|if|for|foreach|while|using|lock|fixed)\s*\(/.exec(codeTrimmed);
  if (m) {
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingCloseParen(codeTrimmed, openIdx);
    return closeIdx === codeTrimmed.length - 1;
  }
  if (/^else$/.test(codeTrimmed)) {
    return true;
  }
  return false;
}

export function isLikelyHeaderExpectingBrace(
  codeTrimmed: string,
  language: SupportedAutoIndentLanguage,
): boolean {
  if (!codeTrimmed) return false;
  if (codeTrimmed.endsWith(')') || codeTrimmed.endsWith(']')) {
    // Method/control header or attribute
    if (/^\[.*\]$/.test(codeTrimmed)) return true;
    if (
      /^(?:public|private|protected|internal|static|virtual|override|abstract|sealed|async|extern|unsafe|partial|new|inline|void|bool|int|uint|float|double|half|real|fixed|string|var|[A-Za-z_][A-Za-z0-9_<>,.\s]*)\s+[A-Za-z_][A-Za-z0-9_]*\s*\(/.test(
        codeTrimmed,
      )
    ) {
      return true;
    }
    if (/^(?:if|else\s+if|for|foreach|while|switch|catch|using|lock|fixed)\s*\(/.test(codeTrimmed)) {
      return true;
    }
  }
  if (
    /^(?:namespace|class|struct|interface|enum|record|try|else|finally|do|get|set|init|add|remove)\b/.test(
      codeTrimmed,
    )
  ) {
    return true;
  }
  if (
    language === 'shader' &&
    /\)\s*:\s*[A-Za-z_][A-Za-z0-9_]*$/.test(codeTrimmed)
  ) {
    return true;
  }
  if (
    language === 'shader' &&
    /^(?:Shader|Properties|SubShader|Pass|Category|Stencil|Blend|Fallback|cbuffer|tbuffer|struct)\b/.test(
      codeTrimmed,
    )
  ) {
    return true;
  }
  return false;
}
