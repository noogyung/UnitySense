import { UNITY_BUILTIN_MACROS } from '../../../../shader-lsp/src/parser/unityHlslMacroPrepass.ts';

export const SHADER_KEYWORDS_SKIP = new Set([
  'Shader', 'Properties', 'SubShader', 'Pass', 'Category', 'UsePass', 'GrabPass', 'Tags',
  'LOD', 'Fallback', 'CustomEditor', 'Dependency', 'Cull', 'ZWrite', 'ZTest', 'Blend',
  'BlendOp', 'ColorMask', 'Offset', 'Stencil', 'Ref', 'Comp', 'Fail', 'ZFail',
  'HLSLPROGRAM', 'ENDHLSL', 'HLSLINCLUDE', 'CGPROGRAM', 'ENDCG', 'CGINCLUDE',
  'struct', 'cbuffer', 'tbuffer', 'if', 'else', 'for', 'while', 'do', 'switch', 'case',
  'default', 'return', 'break', 'continue', 'discard', 'typedef', 'uniform', 'static',
  'inline', 'extern', 'const', 'in', 'out', 'inout', 'groupshared', 'void', 'bool', 'bool2',
  'bool3', 'bool4', 'int', 'uint', 'dword', 'half', 'float', 'double', 'real', 'fixed',
  'fixed2', 'fixed3', 'fixed4', 'float2', 'float3', 'float4', 'half2', 'half3', 'half4',
  'real2', 'real3', 'real4', 'int2', 'int3', 'int4', 'uint2', 'uint3', 'uint4',
  'float2x2', 'float3x3', 'float4x4', 'half2x2', 'half3x3', 'half4x4', 'real2x2',
  'real3x3', 'real4x4', 'Texture2D', 'Texture2DArray', 'Texture3D', 'TextureCube',
  'SamplerState', 'SamplerComparisonState', 'StructuredBuffer', 'RWStructuredBuffer',
  'TEXTURE2D', 'SAMPLER', 'CBUFFER_START', 'CBUFFER_END', 'true', 'false',
  'Range', 'Float', 'Int', 'Integer', 'Color', 'Vector', 'Cube', 'Any', 'Off', 'On',
]);

export const SWIZZLE_RE = /^(?:[xyzw]{1,4}|[rgba]{1,4})$/;
export const SCALAR_OR_VECTOR_TYPE_RE = /^(?:float|half|real|min16float|fixed|int|uint|bool)[1234]?$/;

export const BUILTIN_HLSL_SIGNATURES: Record<string, Array<{ label: string; doc: string }>> = {
  lerp: [{ label: 'T lerp(T x, T y, T s)', doc: '[UnitySense] x와 y 사이를 s 비율로 선형 보간합니다.' }],
  saturate: [{ label: 'T saturate(T x)', doc: '[UnitySense] 값을 [0, 1] 범위로 클램프합니다.' }],
  clamp: [{ label: 'T clamp(T x, T min, T max)', doc: '[UnitySense] 값을 [min, max] 범위로 제한합니다.' }],
  smoothstep: [{ label: 'T smoothstep(T min, T max, T x)', doc: '[UnitySense] min~max 구간에서 부드러운 에르미트 보간을 수행합니다.' }],
  step: [{ label: 'T step(T edge, T x)', doc: '[UnitySense] x >= edge이면 1, 아니면 0을 반환합니다.' }],
  dot: [{ label: 'scalar dot(vec a, vec b)', doc: '[UnitySense] 두 벡터의 내적(dot product)을 계산합니다.' }],
  cross: [{ label: 'float3 cross(float3 a, float3 b)', doc: '[UnitySense] 두 3D 벡터의 외적(cross product)을 계산합니다.' }],
  mul: [
    { label: 'float4 mul(float4x4 m, float4 v)', doc: '[UnitySense] 행렬과 벡터 또는 두 행렬을 곱합니다.' },
    { label: 'float3 mul(float3x3 m, float3 v)', doc: '[UnitySense] 3x3 회전/변환 행렬과 3D 벡터를 곱합니다.' },
  ],
  normalize: [{ label: 'T normalize(T v)', doc: '[UnitySense] 벡터를 단위 길이(1)로 정규화합니다.' }],
  length: [{ label: 'float length(vec v)', doc: '[UnitySense] 벡터의 유클리드 길이를 반환합니다.' }],
  distance: [{ label: 'float distance(vec a, vec b)', doc: '[UnitySense] 두 점 사이의 거리를 반환합니다.' }],
  reflect: [{ label: 'T reflect(T i, T n)', doc: '[UnitySense] 입사 벡터 i를 법선 n 기준으로 반사합니다.' }],
  refract: [{ label: 'T refract(T i, T n, float eta)', doc: '[UnitySense] 굴절률 eta를 적용하여 굴절 벡터를 계산합니다.' }],
  pow: [{ label: 'T pow(T base, T exp)', doc: '[UnitySense] 거듭제곱 base^exp를 계산합니다.' }],
  max: [{ label: 'T max(T a, T b)', doc: '[UnitySense] 두 값 중 큰 값을 반환합니다.' }],
  min: [{ label: 'T min(T a, T b)', doc: '[UnitySense] 두 값 중 작은 값을 반환합니다.' }],
  tex2D: [{ label: 'float4 tex2D(sampler2D s, float2 uv)', doc: '[UnitySense] 레거시 2D 텍스처 샘플링을 수행합니다.' }],
  tex2Dlod: [{ label: 'float4 tex2Dlod(sampler2D s, float4 uv_lod)', doc: '[UnitySense] 명시적 밉맵 LOD(.w)로 2D 텍스처를 샘플링합니다.' }],
  SAMPLE_TEXTURE2D: [{ label: 'half4 SAMPLE_TEXTURE2D(Texture2D tex, SamplerState smp, float2 uv)', doc: '[UnitySense] URP/SRP 표준 2D 텍스처를 샘플링합니다.' }],
  SAMPLE_TEXTURE2D_LOD: [{ label: 'half4 SAMPLE_TEXTURE2D_LOD(Texture2D tex, SamplerState smp, float2 uv, float lod)', doc: '[UnitySense] 지정된 mip 레벨(lod)로 2D 텍스처를 샘플링합니다.' }],
  TEXTURE2D: [{ label: 'TEXTURE2D(textureName)', doc: '[UnitySense] SRP 플랫폼 호환 Texture2D 변수를 선언합니다.' }],
  SAMPLER: [{ label: 'SAMPLER(samplerName)', doc: '[UnitySense] SRP 플랫폼 호환 SamplerState 변수를 선언합니다.' }],
  TransformObjectToHClip: [{ label: 'float4 TransformObjectToHClip(float3 positionOS)', doc: '[UnitySense] 오브젝트 공간 좌표를 동차 클립 공간으로 변환합니다.' }],
  TransformObjectToWorld: [{ label: 'float3 TransformObjectToWorld(float3 positionOS)', doc: '[UnitySense] 오브젝트 공간 좌표를 월드 공간으로 변환합니다.' }],
  TransformObjectToWorldNormal: [{ label: 'float3 TransformObjectToWorldNormal(float3 normalOS, bool doNormalize)', doc: '[UnitySense] 오브젝트 공간 법선을 월드 공간 법선으로 변환합니다.' }],
  TransformWorldToHClip: [{ label: 'float4 TransformWorldToHClip(float3 positionWS)', doc: '[UnitySense] 월드 공간 좌표를 클립 공간으로 변환합니다.' }],
  GetVertexPositionInputs: [{ label: 'VertexPositionInputs GetVertexPositionInputs(float3 positionOS)', doc: '[UnitySense] positionWS/VS/CS/NDC를 한 번에 계산합니다.' }],
  GetVertexNormalInputs: [{ label: 'VertexNormalInputs GetVertexNormalInputs(float3 normalOS, float4 tangentOS)', doc: '[UnitySense] TBN(tangentWS, bitangentWS, normalWS) 벡터를 계산합니다.' }],
  GetMainLight: [
    { label: 'Light GetMainLight()', doc: '[UnitySense] 메인 방향성 라이트 정보를 반환합니다.' },
    { label: 'Light GetMainLight(float4 shadowCoord, float3 positionWS, half4 shadowMask)', doc: '[UnitySense] 그림자 감쇠가 포함된 메인 라이트 정보를 반환합니다.' },
  ],
  GetAdditionalLight: [{ label: 'Light GetAdditionalLight(uint i, float3 positionWS)', doc: '[UnitySense] 인덱스 i에 해당하는 추가 라이트(Point/Spot)를 반환합니다.' }],
  UniversalFragmentPBR: [{ label: 'half4 UniversalFragmentPBR(InputData inputData, SurfaceData surfaceData)', doc: '[UnitySense] URP PBR 라이팅 최종 색상을 계산합니다.' }],
  MixFog: [{ label: 'half3 MixFog(half3 fragColor, float fogCoord)', doc: '[UnitySense] 프래그먼트 색상에 씬 안개(Fog)를 혼합합니다.' }],
  TraceRay: [{ label: 'void TraceRay(RaytracingAccelerationStructure AccelerationStructure, uint RayFlags, uint InstanceInclusionMask, uint RayContributionToHitGroupIndex, uint MultiplierForGeometryContributionToHitGroupIndex, uint MissShaderIndex, RayDesc Ray, inout payload_t Payload)', doc: '[UnitySense] DXR / Unity RayTracing 가속 구조체에 대해 광선을 추적합니다.' }],
  WaveActiveSum: [{ label: 'T WaveActiveSum(T expr)', doc: '[UnitySense] SM 6.0 Wave 내 모든 활성 레인의 값 합계를 반환합니다.' }],
  WaveReadLaneFirst: [{ label: 'T WaveReadLaneFirst(T expr)', doc: '[UnitySense] SM 6.0 Wave의 첫 번째 활성 레인 값을 모든 레인에 브로드캐스트합니다.' }],
  asfloat: [{ label: 'float asfloat(uint x)', doc: '[UnitySense] 32비트 정수 비트를 IEEE 754 float로 재해석합니다.' }],
  asuint: [{ label: 'uint asuint(float x)', doc: '[UnitySense] IEEE 754 float 비트를 부호 없는 32비트 정수로 재해석합니다.' }],
  f16tof32: [{ label: 'float f16tof32(uint value)', doc: '[UnitySense] 하위 16비트 half 값을 32비트 float로 변환합니다.' }],
  f32tof16: [{ label: 'uint f32tof16(float value)', doc: '[UnitySense] 32비트 float 값을 하위 16비트 half 비트로 변환합니다.' }],
  NonUniformResourceIndex: [{ label: 'uint NonUniformResourceIndex(uint index)', doc: '[UnitySense] SM 5.1+/6.x 동적(비균일) 디스크립터 배열 인덱싱을 표시합니다.' }],
  sin: [{ label: 'T sin(T x)', doc: '[UnitySense] 라디안 각도 x의 사인 값을 계산합니다.' }],
  cos: [{ label: 'T cos(T x)', doc: '[UnitySense] 라디안 각도 x의 코사인 값을 계산합니다.' }],
  tan: [{ label: 'T tan(T x)', doc: '[UnitySense] 라디안 각도 x의 탄젠트 값을 계산합니다.' }],
  asin: [{ label: 'T asin(T x)', doc: '[UnitySense] [-1, 1] 범위 값의 아크사인을 계산합니다.' }],
  acos: [{ label: 'T acos(T x)', doc: '[UnitySense] [-1, 1] 범위 값의 아크코사인을 계산합니다.' }],
  atan: [{ label: 'T atan(T x)', doc: '[UnitySense] 값 x의 아크탄젠트를 계산합니다.' }],
  atan2: [{ label: 'T atan2(T y, T x)', doc: '[UnitySense] y/x의 아크탄젠트(사분면 보존)를 계산합니다.' }],
  abs: [{ label: 'T abs(T x)', doc: '[UnitySense] x의 절댓값을 반환합니다.' }],
  sign: [{ label: 'T sign(T x)', doc: '[UnitySense] x의 부호(-1, 0, 1)를 반환합니다.' }],
  floor: [{ label: 'T floor(T x)', doc: '[UnitySense] x보다 작거나 같은 최대 정수를 반환합니다.' }],
  ceil: [{ label: 'T ceil(T x)', doc: '[UnitySense] x보다 크거나 같은 최소 정수를 반환합니다.' }],
  round: [{ label: 'T round(T x)', doc: '[UnitySense] x를 가장 가까운 정수로 반올림합니다.' }],
  frac: [{ label: 'T frac(T x)', doc: '[UnitySense] x의 소수부(x - floor(x))를 반환합니다.' }],
  fmod: [{ label: 'T fmod(T x, T y)', doc: '[UnitySense] x를 y로 나눈 부동소수점 나머지를 반환합니다.' }],
  sqrt: [{ label: 'T sqrt(T x)', doc: '[UnitySense] x의 제곱근을 계산합니다.' }],
  rsqrt: [{ label: 'T rsqrt(T x)', doc: '[UnitySense] x의 역제곱근(1 / sqrt(x))을 계산합니다.' }],
  exp: [{ label: 'T exp(T x)', doc: '[UnitySense] 자연지수 e^x를 계산합니다.' }],
  exp2: [{ label: 'T exp2(T x)', doc: '[UnitySense] 2^x를 계산합니다.' }],
  log: [{ label: 'T log(T x)', doc: '[UnitySense] x의 자연로그 ln(x)를 계산합니다.' }],
  log2: [{ label: 'T log2(T x)', doc: '[UnitySense] x의 밑이 2인 로그를 계산합니다.' }],
  ddx: [{ label: 'T ddx(T x)', doc: '[UnitySense] 픽셀 셰이더에서 화면 X축 방향 편미분을 계산합니다.' }],
  ddy: [{ label: 'T ddy(T x)', doc: '[UnitySense] 픽셀 셰이더에서 화면 Y축 방향 편미분을 계산합니다.' }],
  fwidth: [{ label: 'T fwidth(T x)', doc: '[UnitySense] abs(ddx(x)) + abs(ddy(x))를 반환합니다.' }],
  clip: [{ label: 'void clip(T x)', doc: '[UnitySense] x의 어느 한 성분이라도 0 미만이면 현재 픽셀을 폐기합니다.' }],
  all: [{ label: 'bool all(T x)', doc: '[UnitySense] x의 모든 성분이 0이 아니면 true를 반환합니다.' }],
  any: [{ label: 'bool any(T x)', doc: '[UnitySense] x의 성분 중 하나라도 0이 아니면 true를 반환합니다.' }],
  mad: [{ label: 'T mad(T mvalue, T avalue, T bvalue)', doc: '[UnitySense] 곱셈-덧셈 융합 연산(mvalue * avalue + bvalue)을 수행합니다.' }],
  rcp: [{ label: 'T rcp(T x)', doc: '[UnitySense] x의 빠른 근사 역수(1 / x)를 계산합니다.' }],
  sincos: [{ label: 'void sincos(T x, out T s, out T c)', doc: '[UnitySense] x의 사인(s)과 코사인(c)을 동시에 계산합니다.' }],
  tex2Dproj: [{ label: 'float4 tex2Dproj(sampler2D s, float4 t)', doc: '[UnitySense] 투영 나눗셈(t.xy / t.w)을 적용해 2D 텍스처를 샘플링합니다.' }],
  texCUBE: [{ label: 'float4 texCUBE(samplerCUBE s, float3 t)', doc: '[UnitySense] 방향 벡터 t로 큐브맵 텍스처를 샘플링합니다.' }],
};

export function stripCommentsAndStringsByLine(lines: readonly string[]): string[] {
  const out: string[] = [];
  let inBlockComment = false;
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const rawLine = lines[lineIdx];
    const chars = rawLine.split('');
    let inString = false;
    for (let c = 0; c < chars.length; c++) {
      const ch = rawLine[c];
      const next = rawLine[c + 1];
      if (inBlockComment) {
        chars[c] = ' ';
        if (ch === '*' && next === '/') {
          chars[c + 1] = ' ';
          inBlockComment = false;
          c++;
        }
        continue;
      }
      if (inString) {
        chars[c] = ' ';
        if (ch === '\\' && c + 1 < chars.length) {
          chars[c + 1] = ' ';
          c++;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '/' && next === '/') {
        for (let k = c; k < chars.length; k++) chars[k] = ' ';
        break;
      }
      if (ch === '/' && next === '*') {
        chars[c] = ' ';
        chars[c + 1] = ' ';
        inBlockComment = true;
        c++;
        continue;
      }
      if (ch === '"') {
        chars[c] = ' ';
        inString = true;
      }
    }
    out.push(chars.join(''));
  }
  return out;
}

export const VALID_CULL_VALUES = new Set(['back', 'front', 'off']);
export const VALID_ZWRITE_VALUES = new Set(['on', 'off']);
export const VALID_ZTEST_VALUES = new Set([
  'less', 'greater', 'lequal', 'gequal', 'equal', 'notequal', 'always', 'never', 'off',
]);
export const VALID_BLEND_FACTORS = new Set([
  'one', 'zero', 'srccolor', 'srcalpha', 'dstcolor', 'dstalpha',
  'oneminussrccolor', 'oneminussrcalpha', 'oneminusdstcolor', 'oneminusdstalpha',
]);
export const VALID_BLEND_OPS = new Set([
  'add', 'sub', 'revsub', 'min', 'max',
  'logicalclear', 'logicalset', 'logicalcopy', 'logicalcopyinverted', 'logicalnoop',
  'logicalinvert', 'logicaland', 'logicalnand', 'logicalor', 'logicalnor', 'logicalxor',
  'logicalequiv', 'logicalandreverse', 'logicalandinverted', 'logicalorreverse', 'logicalorinverted',
]);
export const VALID_STENCIL_OPS = new Set([
  'keep', 'zero', 'replace', 'incrsat', 'decrsat', 'invert', 'incrwrap', 'decrwrap',
]);
export const VALID_SHADERLAB_PROP_TYPES = new Set([
  'float', 'int', 'integer', 'color', 'vector', '2d', '2darray', '3d', 'cube', 'cubearray', 'any',
]);

const SHADERLAB_PROP_REF_RE = /^\[[A-Za-z_][A-Za-z0-9_]*\]$/;
export function isValidShaderLabPropRef(token: string): boolean {
  return SHADERLAB_PROP_REF_RE.test(token.trim());
}

export const BUILTIN_UNITY_CGINC_NAMES = new Set([
  'unitycg.cginc', 'autolight.cginc', 'lighting.cginc', 'hlslsupport.cginc',
  'unitypbslighting.cginc', 'unityshadervariables.cginc', 'unityshaderutilities.cginc',
  'unityinstancing.cginc', 'unityglobalillumination.cginc', 'unityshadowlibrary.cginc',
  'unitystandardcore.cginc', 'unitystandardcoreforward.cginc', 'unitystandardcoreforwardsimple.cginc',
  'unitystandardinput.cginc', 'unitystandardbrdf.cginc', 'unitystandardutils.cginc',
  'unitystandardconfig.cginc', 'unitystandardmeta.cginc', 'unitystandardshadow.cginc',
  'unityimageeffects.cginc', 'unitymetapass.cginc', 'unityui.cginc', 'unitysprites.cginc',
  'unitydeferredlibrary.cginc', 'unitygbuffer.cginc', 'unitylightingcommon.cginc',
  'unitybuiltin3xtreelibrary.cginc', 'unitybuiltin2xtreelibrary.cginc', 'unitycustomrendertexture.cginc',
  'terrainengine.cginc', 'terrainsplatmapcommon.cginc', 'speedtreecommon.cginc',
  'speedtree8common.cginc', 'speedtreewind.cginc', 'tessellation.cginc',
]);

export function isBuiltInUnityCginc(includePath: string): boolean {
  const trimmed = includePath.trim().replace(/\\/g, '/').toLowerCase();
  return !trimmed.includes('/') && BUILTIN_UNITY_CGINC_NAMES.has(trimmed);
}

export const HLSL_INTRINSIC_CANONICAL_MAP = new Map<string, string>(
  [
    'smoothstep', 'lerp', 'clamp', 'saturate', 'normalize', 'dot', 'cross', 'length', 'distance',
    'pow', 'sqrt', 'rsqrt', 'abs', 'min', 'max', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan',
    'atan2', 'floor', 'ceil', 'round', 'trunc', 'frac', 'step', 'mul', 'reflect', 'refract',
    'ddx', 'ddy', 'fwidth', 'exp', 'exp2', 'log', 'log2', 'sign', 'fmod', 'modf', 'all', 'any',
    'clip', 'tex2D', 'tex2Dlod', 'tex2Dproj', 'tex3D', 'texCUBE', 'asfloat', 'asint', 'asuint',
    'isnan', 'isinf', 'isfinite', 'mad', 'rcp', 'sincos', 'degrees', 'radians', 'transpose',
    'determinant',
  ].map((fn) => [fn.toLowerCase(), fn]),
);

export const HLSL_KNOWN_CALLABLE_NAMES = new Set<string>([
  ...HLSL_INTRINSIC_CANONICAL_MAP.values(),
  ...UNITY_BUILTIN_MACROS.map((m) => m.name),
  'if', 'for', 'while', 'switch', 'return', 'sizeof', 'defined', 'discard',
  'bool', 'bool2', 'bool3', 'bool4',
  'int', 'int2', 'int3', 'int4',
  'uint', 'uint2', 'uint3', 'uint4',
  'float', 'float2', 'float3', 'float4',
  'float2x2', 'float3x3', 'float4x4', 'float3x4', 'float4x3',
  'half', 'half2', 'half3', 'half4', 'half2x2', 'half3x3', 'half4x4',
  'real', 'real2', 'real3', 'real4', 'real3x3', 'real4x4',
  'fixed', 'fixed2', 'fixed3', 'fixed4',
  'double', 'min16float', 'min16float2', 'min16float3', 'min16float4',
  'SamplerState', 'SamplerComparisonState',
  'InterlockedAdd', 'InterlockedAnd', 'InterlockedCompareExchange', 'InterlockedCompareStore',
  'InterlockedExchange', 'InterlockedMax', 'InterlockedMin', 'InterlockedOr', 'InterlockedXor',
  'GroupMemoryBarrier', 'GroupMemoryBarrierWithGroupSync',
  'DeviceMemoryBarrier', 'DeviceMemoryBarrierWithGroupSync',
  'AllMemoryBarrier', 'AllMemoryBarrierWithGroupSync',
  'countbits', 'firstbithigh', 'firstbitlow', 'reversebits', 'f16tof32', 'f32tof16',
  'ldexp', 'frexp', 'D3DCOLORtoUBYTE4', 'lit', 'dst', 'noise', 'tex1D', 'tex2Dbias', 'tex2Dgrad',
  'TraceRay', 'CallShader', 'ReportHit', 'AcceptHitAndEndSearch', 'IgnoreHit',
  'DispatchRaysIndex', 'DispatchRaysDimensions', 'WorldRayOrigin', 'WorldRayDirection',
  'ObjectRayOrigin', 'ObjectRayDirection', 'RayTMin', 'RayTCurrent', 'HitKind',
  'InstanceID', 'InstanceIndex', 'PrimitiveIndex', 'GeometryIndex',
  'ObjectToWorld3x4', 'ObjectToWorld4x3', 'WorldToObject3x4', 'WorldToObject4x3', 'RayFlags',
  'WaveActiveSum', 'WaveActiveProduct', 'WaveActiveMin', 'WaveActiveMax',
  'WaveActiveAllTrue', 'WaveActiveAnyTrue', 'WaveActiveAllEqual', 'WaveActiveBallot',
  'WaveActiveCountBits', 'WaveActiveBitAnd', 'WaveActiveBitOr', 'WaveActiveBitXor',
  'WaveReadLaneFirst', 'WaveReadLaneAt', 'WaveGetLaneIndex', 'WaveGetLaneCount', 'WaveIsFirstLane',
  'WavePrefixSum', 'WavePrefixProduct', 'WavePrefixCountBits',
  'QuadReadLaneAt', 'QuadReadAcrossX', 'QuadReadAcrossY', 'QuadReadAcrossDiagonal',
  'NonUniformResourceIndex',
  'SAMPLE_TEXTURE2D_GRAD', 'SAMPLE_TEXTURE2D_BIAS', 'SAMPLE_TEXTURE2D_ARRAY', 'SAMPLE_TEXTURE2D_ARRAY_LOD',
  'SAMPLE_TEXTURECUBE', 'SAMPLE_TEXTURECUBE_LOD', 'SAMPLE_TEXTURECUBE_ARRAY',
  'SAMPLE_TEXTURE3D', 'SAMPLE_TEXTURE3D_LOD', 'LOAD_TEXTURE2D', 'LOAD_TEXTURE2D_LOD',
  'GATHER_TEXTURE2D', 'GATHER_RED_TEXTURE2D', 'GATHER_GREEN_TEXTURE2D', 'GATHER_BLUE_TEXTURE2D', 'GATHER_ALPHA_TEXTURE2D',
  'UNITY_BRANCH', 'UNITY_UNROLL', 'UNITY_LOOP', 'UNITY_FLATTEN',
  'UNITY_TRANSFER_VERTEX_OUTPUT_STEREO', 'UNITY_INITIALIZE_VERTEX_OUTPUT_STEREO',
  'UNITY_SETUP_INSTANCE_ID', 'UNITY_TRANSFER_INSTANCE_ID', 'UNITY_ACCESS_INSTANCED_PROP',
  'UNITY_DEFINE_INSTANCED_PROP', 'UNITY_DOTS_INSTANCED_PROP',
]);
