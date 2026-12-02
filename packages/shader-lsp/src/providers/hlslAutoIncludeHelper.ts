import type { TextEdit } from 'vscode-languageserver';
import { blankShaderCommentsPreservingLayout } from '../parser/shaderLexer.ts';

export interface UnityAutoIncludeHelperSpec {
  name: string;
  signature: string;
  insertText: string;
  description: string;
  includePath: string;
  equivalentHeaders: readonly string[];
}

const URP_CORE_PATH = 'Packages/com.unity.render-pipelines.universal/ShaderLibrary/Core.hlsl';
const URP_LIGHTING_PATH = 'Packages/com.unity.render-pipelines.universal/ShaderLibrary/Lighting.hlsl';
const URP_DEPTH_PATH =
  'Packages/com.unity.render-pipelines.universal/ShaderLibrary/DeclareDepthTexture.hlsl';
const URP_OPAQUE_PATH =
  'Packages/com.unity.render-pipelines.universal/ShaderLibrary/DeclareOpaqueTexture.hlsl';
const HDRP_SHADER_VARIABLES_PATH =
  'Packages/com.unity.render-pipelines.high-definition/Runtime/ShaderLibrary/ShaderVariables.hlsl';
const CORE_COMMON_PATH = 'Packages/com.unity.render-pipelines.core/ShaderLibrary/Common.hlsl';

export type ActiveRenderPipeline = 'urp' | 'hdrp' | 'core' | 'builtin';

export function detectActiveRenderPipeline(
  pkgMap: ReadonlyMap<string, unknown>,
  documentText = '',
): ActiveRenderPipeline {
  const cleanText = documentText ? blankShaderCommentsPreservingLayout(documentText) : '';
  if (/Packages\/com\.unity\.render-pipelines\.high-definition\//i.test(cleanText)) {
    return 'hdrp';
  }
  if (/Packages\/com\.unity\.render-pipelines\.universal\//i.test(cleanText)) {
    return 'urp';
  }
  if (/Packages\/com\.unity\.render-pipelines\.core\//i.test(cleanText)) {
    return 'core';
  }

  if (pkgMap.has('com.unity.render-pipelines.universal')) return 'urp';
  if (pkgMap.has('com.unity.render-pipelines.high-definition')) return 'hdrp';
  if (pkgMap.has('com.unity.render-pipelines.core')) return 'core';

  return 'builtin';
}

export function resolveAutoIncludePath(
  pipelineKind: 'CoreRP' | 'URP' | 'HDRP' | 'Built-in',
  activePipeline: ActiveRenderPipeline,
): { includePath: string; autoIncludeBase: string; equivalentHeaders: readonly string[] } | null {
  if (pipelineKind === 'Built-in') {
    return {
      includePath: 'UnityCG.cginc',
      autoIncludeBase: 'UnityCG.cginc',
      equivalentHeaders: ['UnityCG.cginc', 'Core.hlsl'],
    };
  }
  if (pipelineKind === 'HDRP') {
    if (activePipeline !== 'hdrp') return null;
    return {
      includePath: HDRP_SHADER_VARIABLES_PATH,
      autoIncludeBase: 'ShaderVariables.hlsl',
      equivalentHeaders: [
        'ShaderVariables.hlsl',
        'Common.hlsl',
        'Core.hlsl',
        'ShaderVariablesFunctions.hlsl',
      ],
    };
  }
  if (pipelineKind === 'URP') {
    if (activePipeline !== 'urp') return null;
    return {
      includePath: URP_CORE_PATH,
      autoIncludeBase: 'Core.hlsl',
      equivalentHeaders: ['Core.hlsl', 'Common.hlsl', 'ShaderVariablesFunctions.hlsl'],
    };
  }
  if (activePipeline === 'urp') {
    return {
      includePath: URP_CORE_PATH,
      autoIncludeBase: 'Core.hlsl',
      equivalentHeaders: ['Core.hlsl', 'Common.hlsl', 'ShaderVariablesFunctions.hlsl'],
    };
  }
  if (activePipeline === 'hdrp') {
    return {
      includePath: HDRP_SHADER_VARIABLES_PATH,
      autoIncludeBase: 'ShaderVariables.hlsl',
      equivalentHeaders: [
        'ShaderVariables.hlsl',
        'Common.hlsl',
        'Core.hlsl',
        'ShaderVariablesFunctions.hlsl',
      ],
    };
  }
  if (activePipeline === 'core') {
    return {
      includePath: CORE_COMMON_PATH,
      autoIncludeBase: 'Common.hlsl',
      equivalentHeaders: [
        'Common.hlsl',
        'ShaderVariables.hlsl',
        'Core.hlsl',
        'ShaderVariablesFunctions.hlsl',
      ],
    };
  }
  return null;
}

export const UNITY_AUTO_INCLUDE_HELPERS: readonly UnityAutoIncludeHelperSpec[] = [
  {
    name: 'TransformObjectToHClip',
    signature: 'float4 TransformObjectToHClip(float3 positionOS)',
    insertText: 'TransformObjectToHClip(${1:positionOS})',
    description: '오브젝트 공간 좌표를 동차 클립 공간으로 변환합니다 (URP Core.hlsl).',
    includePath: URP_CORE_PATH,
    equivalentHeaders: ['Core.hlsl', 'SpaceTransforms.hlsl'],
  },
  {
    name: 'TransformObjectToWorld',
    signature: 'float3 TransformObjectToWorld(float3 positionOS)',
    insertText: 'TransformObjectToWorld(${1:positionOS})',
    description: '오브젝트 공간 좌표를 월드 공간으로 변환합니다 (URP Core.hlsl).',
    includePath: URP_CORE_PATH,
    equivalentHeaders: ['Core.hlsl', 'SpaceTransforms.hlsl'],
  },
  {
    name: 'TransformObjectToWorldNormal',
    signature: 'float3 TransformObjectToWorldNormal(float3 normalOS)',
    insertText: 'TransformObjectToWorldNormal(${1:normalOS})',
    description: '오브젝트 공간 노멀을 정규화된 월드 공간 노멀로 변환합니다 (URP Core.hlsl).',
    includePath: URP_CORE_PATH,
    equivalentHeaders: ['Core.hlsl', 'SpaceTransforms.hlsl'],
  },
  {
    name: 'ComputeFogFactor',
    signature: 'half ComputeFogFactor(float zIndex)',
    insertText: 'ComputeFogFactor(${1:positionHCS.z})',
    description: '클립 공간 Z로부터 URP 포그 계수를 계산합니다 (URP Core.hlsl).',
    includePath: URP_CORE_PATH,
    equivalentHeaders: ['Core.hlsl'],
  },
  {
    name: 'MixFog',
    signature: 'half3 MixFog(half3 fragColor, half fogCoord)',
    insertText: 'MixFog(${1:fragColor}, ${2:fogCoord})',
    description: '프래그먼트 색상에 URP 포그를 합성합니다 (URP Core.hlsl).',
    includePath: URP_CORE_PATH,
    equivalentHeaders: ['Core.hlsl'],
  },
  {
    name: 'LinearEyeDepth',
    signature: 'float LinearEyeDepth(float depth, float4 zBufferParam)',
    insertText: 'LinearEyeDepth(${1:depth}, _ZBufferParams)',
    description: '디바이스 깊이를 뷰 공간 선형 깊이(m)로 변환합니다 (URP Core.hlsl).',
    includePath: URP_CORE_PATH,
    equivalentHeaders: ['Core.hlsl', 'Common.hlsl'],
  },
  {
    name: 'GetMainLight',
    signature: 'Light GetMainLight()',
    insertText: 'GetMainLight($0)',
    description: 'URP 메인 디렉셔널 라이트 정보를 가져옵니다 (URP Lighting.hlsl).',
    includePath: URP_LIGHTING_PATH,
    equivalentHeaders: ['Lighting.hlsl'],
  },
  {
    name: 'GetAdditionalLight',
    signature: 'Light GetAdditionalLight(uint i, float3 positionWS)',
    insertText: 'GetAdditionalLight(${1:i}, ${2:positionWS})',
    description: '지정한 인덱스의 추가 라이트 정보를 가져옵니다 (URP Lighting.hlsl).',
    includePath: URP_LIGHTING_PATH,
    equivalentHeaders: ['Lighting.hlsl'],
  },
  {
    name: 'UniversalFragmentPBR',
    signature: 'half4 UniversalFragmentPBR(InputData inputData, SurfaceData surfaceData)',
    insertText: 'UniversalFragmentPBR(${1:inputData}, ${2:surfaceData})',
    description: 'URP 표준 PBR 라이팅을 계산합니다 (URP Lighting.hlsl).',
    includePath: URP_LIGHTING_PATH,
    equivalentHeaders: ['Lighting.hlsl'],
  },
  {
    name: 'UniversalFragmentBlinnPhong',
    signature: 'half4 UniversalFragmentBlinnPhong(InputData inputData, SurfaceData surfaceData)',
    insertText: 'UniversalFragmentBlinnPhong(${1:inputData}, ${2:surfaceData})',
    description: 'URP Blinn-Phong(SimpleLit) 라이팅을 계산합니다 (URP Lighting.hlsl).',
    includePath: URP_LIGHTING_PATH,
    equivalentHeaders: ['Lighting.hlsl'],
  },
  {
    name: 'SampleSceneDepth',
    signature: 'float SampleSceneDepth(float2 uv)',
    insertText: 'SampleSceneDepth(${1:uv})',
    description: '씬 깊이 텍스처(_CameraDepthTexture)를 샘플링합니다 (URP DeclareDepthTexture.hlsl).',
    includePath: URP_DEPTH_PATH,
    equivalentHeaders: ['DeclareDepthTexture.hlsl'],
  },
  {
    name: 'SampleSceneColor',
    signature: 'float3 SampleSceneColor(float2 uv)',
    insertText: 'SampleSceneColor(${1:uv})',
    description: '씬 불투명 컬러 텍스처(_CameraOpaqueTexture)를 샘플링합니다 (URP DeclareOpaqueTexture.hlsl).',
    includePath: URP_OPAQUE_PATH,
    equivalentHeaders: ['DeclareOpaqueTexture.hlsl'],
  },
];

export function computeShaderAutoIncludeEdit(
  documentText: string,
  cursorLine: number,
  includePath: string,
  equivalentHeaders: readonly string[] = [],
): TextEdit | null {
  const lines = documentText.split(/\r?\n/);
  const eol = documentText.includes('\r\n') ? '\r\n' : '\n';

  let blockStart = 0;
  let blockEnd = Math.max(0, lines.length - 1);
  let openerLine = -1;
  let openerIndent = '';

  const openRe = /^\s*(HLSLPROGRAM|HLSLINCLUDE|CGPROGRAM|CGINCLUDE)\b/;
  const closeRe = /^\s*(ENDHLSL|ENDCG)\b/;

  const blocks: Array<{ kind: string; start: number; end: number; indent: string }> = [];
  let activeOpen: { kind: string; start: number; indent: string } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const om = openRe.exec(lines[i]);
    if (om && !activeOpen) {
      const indentMatch = /^(\s*)/.exec(lines[i]);
      activeOpen = { kind: om[1], start: i, indent: indentMatch?.[1] ?? '' };
      continue;
    }
    if (activeOpen && closeRe.test(lines[i])) {
      blocks.push({
        kind: activeOpen.kind,
        start: activeOpen.start,
        end: i,
        indent: activeOpen.indent,
      });
      activeOpen = null;
    }
  }
  if (activeOpen) {
    blocks.push({
      kind: activeOpen.kind,
      start: activeOpen.start,
      end: lines.length - 1,
      indent: activeOpen.indent,
    });
  }

  const enclosing = blocks.find((b) => cursorLine >= b.start && cursorLine <= b.end);
  if (enclosing) {
    blockStart = enclosing.start;
    blockEnd = enclosing.end;
    openerLine = enclosing.start;
    openerIndent = enclosing.indent;
  }

  const targetBase = includePath.split('/').pop()?.toLowerCase() ?? includePath.toLowerCase();
  const equivSet = new Set([
    includePath.toLowerCase(),
    targetBase,
    ...equivalentHeaders.map((h) => h.toLowerCase()),
  ]);

  const includeLineRe = /^\s*#\s*include(?:_with_pragmas)?\s*["<]([^">]+)[">]/;
  const pragmaLineRe = /^\s*#\s*pragma\b/;
  let lastIncludeLine = -1;
  let lastIncludeIndent = openerIndent;
  let lastPragmaLine = -1;
  let lastPragmaIndent = openerIndent;

  for (let i = 0; i <= blockEnd; i++) {
    const inPrecedingSharedInclude =
      enclosing !== undefined &&
      i < blockStart &&
      blocks.some((b) => (b.kind === 'HLSLINCLUDE' || b.kind === 'CGINCLUDE') && i >= b.start && i <= b.end);
    const inCurrentScope = i >= blockStart && i <= blockEnd;
    if (!inPrecedingSharedInclude && !inCurrentScope) continue;

    const incM = includeLineRe.exec(lines[i]);
    if (incM) {
      const existingRaw = incM[1].trim().replace(/\\/g, '/').toLowerCase();
      const existingBase = existingRaw.split('/').pop() ?? existingRaw;
      if (equivSet.has(existingRaw) || equivSet.has(existingBase)) {
        return null;
      }
      if (inCurrentScope) {
        lastIncludeLine = i;
        lastIncludeIndent = /^(\s*)/.exec(lines[i])?.[1] ?? openerIndent;
      }
    } else if (inCurrentScope && pragmaLineRe.test(lines[i])) {
      lastPragmaLine = i;
      lastPragmaIndent = /^(\s*)/.exec(lines[i])?.[1] ?? openerIndent;
    }
  }

  let insertLine = 0;
  let indent = '';
  if (lastIncludeLine >= 0) {
    insertLine = lastIncludeLine + 1;
    indent = lastIncludeIndent;
  } else if (lastPragmaLine >= 0) {
    insertLine = lastPragmaLine + 1;
    indent = lastPragmaIndent;
  } else if (openerLine >= 0) {
    insertLine = openerLine + 1;
    indent = openerIndent;
  }

  return {
    range: {
      start: { line: insertLine, character: 0 },
      end: { line: insertLine, character: 0 },
    },
    newText: `${indent}#include "${includePath}"${eol}`,
  };
}
