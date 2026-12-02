import type { ShaderPropertyEntry } from '../../../extension/src/contracts/index.ts';
import { blankShaderCommentsPreservingLayout } from './shaderLexer.ts';
import {
  computeLineStarts,
  extractShaderName,
  parseShaderPragmas,
  parseShaderProperties,
  scanShaderCodeBlocks,
  type PragmaEntryPoint,
  type PragmaKeywordGroup,
  type ShaderBlockKind,
  type ShaderCodeBlock,
  type ShaderPragmaInfo,
} from './shaderLabBlockScanner.ts';

export {
  blankShaderCommentsPreservingLayout,
  extractShaderName,
  parseShaderPragmas,
  parseShaderProperties,
  type PragmaEntryPoint,
  type PragmaKeywordGroup,
  type ShaderBlockKind,
  type ShaderCodeBlock,
  type ShaderPragmaInfo,
};

export interface VirtualHlslExtractionResult {
  virtualHlsl: string;
  shaderName: string | null;
  blocks: ShaderCodeBlock[];
  properties: ShaderPropertyEntry[];
  pragmas: ShaderPragmaInfo;
  isShaderLab: boolean;
}

export function extractVirtualHlslDocument(
  sourceText: string,
  shaderFile = '',
): VirtualHlslExtractionResult {
  const cleanSource = blankShaderCommentsPreservingLayout(sourceText);
  const lineStarts = computeLineStarts(sourceText);
  const shaderName = extractShaderName(sourceText, cleanSource);
  const properties = parseShaderProperties(sourceText, shaderFile, cleanSource, shaderName);
  const hasBlocks = /\b(HLSLPROGRAM|HLSLINCLUDE|CGPROGRAM|CGINCLUDE)\b/.test(cleanSource);
  const isShaderLab =
    /^\s*Shader\s+"/m.test(cleanSource) || hasBlocks;

  if (!hasBlocks) {
    const pragmas = parseShaderPragmas(sourceText, cleanSource);
    return {
      virtualHlsl: sourceText,
      shaderName,
      blocks: [],
      properties,
      pragmas,
      isShaderLab,
    };
  }

  const { blocks, virtualHlsl } = scanShaderCodeBlocks(sourceText, lineStarts);
  const pragmas = parseShaderPragmas(virtualHlsl);

  return {
    virtualHlsl,
    shaderName,
    blocks,
    properties,
    pragmas,
    isShaderLab,
  };
}
