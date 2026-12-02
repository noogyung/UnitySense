import {
  CompletionItemKind,
  InsertTextFormat,
  type CompletionItem,
} from 'vscode-languageserver';
import {
  SHADERLAB_PROPERTY_ATTRIBUTES,
  SHADERLAB_PROPERTY_TYPES,
  SHADERLAB_RENDER_STATES,
  SHADERLAB_STENCIL_ITEMS,
  SHADERLAB_TAGS,
  type ShaderLabContextKind,
  type ShaderLabDocEntry,
} from '../parser/shaderLabContext.ts';

export function stripRedundantClosingDelim(
  insertText: string | undefined,
  lineSuffix: string,
): string | undefined {
  if (!insertText) return insertText;
  if (lineSuffix.startsWith('"') && insertText.endsWith('"')) {
    return insertText.slice(0, -1);
  }
  if (lineSuffix.startsWith(')') && insertText.endsWith(')')) {
    return insertText.slice(0, -1);
  }
  return insertText;
}

function toShaderLabCompletionItems(
  entries: readonly ShaderLabDocEntry[],
  prefix: string,
  kind: CompletionItemKind,
  lineSuffix = '',
): CompletionItem[] {
  return entries
    .filter((e) => !prefix || e.label.toLowerCase().startsWith(prefix))
    .map((e) => ({
      label: e.label,
      kind,
      detail: e.detail,
      documentation: e.documentation,
      insertText: stripRedundantClosingDelim(e.insertText, lineSuffix),
      insertTextFormat: e.isSnippet ? InsertTextFormat.Snippet : InsertTextFormat.PlainText,
    }));
}

const SHADERLAB_VALUE_MAP: Record<string, readonly ShaderLabDocEntry[]> = {
  Cull: [
    { label: 'Back', detail: '[UnitySense] Cull Mode', documentation: '뒷면 폴리곤을 컬링합니다 (기본값).' },
    { label: 'Front', detail: '[UnitySense] Cull Mode', documentation: '앞면 폴리곤을 컬링합니다.' },
    { label: 'Off', detail: '[UnitySense] Cull Mode', documentation: '양면을 모두 렌더링합니다.' },
  ],
  ZWrite: [
    { label: 'On', detail: '[UnitySense] ZWrite Mode', documentation: '깊이 버퍼에 기록합니다 (불투명 기본값).' },
    { label: 'Off', detail: '[UnitySense] ZWrite Mode', documentation: '깊이 버퍼에 기록하지 않습니다 (투명/이펙트).' },
  ],
  ZTest: [
    { label: 'LEqual', detail: '[UnitySense] ZTest Mode', documentation: '기존 깊이보다 작거나 같으면 통과합니다 (기본값).' },
    { label: 'Less', detail: '[UnitySense] ZTest Mode', documentation: '기존 깊이보다 작으면 통과합니다.' },
    { label: 'Greater', detail: '[UnitySense] ZTest Mode', documentation: '기존 깊이보다 크면 통과합니다.' },
    { label: 'GEqual', detail: '[UnitySense] ZTest Mode', documentation: '기존 깊이보다 크거나 같으면 통과합니다.' },
    { label: 'Equal', detail: '[UnitySense] ZTest Mode', documentation: '기존 깊이와 같으면 통과합니다.' },
    { label: 'NotEqual', detail: '[UnitySense] ZTest Mode', documentation: '기존 깊이와 다르면 통과합니다.' },
    { label: 'Always', detail: '[UnitySense] ZTest Mode', documentation: '깊이 테스트를 항상 통과합니다.' },
    { label: 'Never', detail: '[UnitySense] ZTest Mode', documentation: '깊이 테스트를 항상 실패합니다.' },
  ],
  Blend: [
    { label: 'SrcAlpha OneMinusSrcAlpha', detail: '[UnitySense] Alpha Blend', documentation: '표준 알파 블렌딩.' },
    { label: 'One One', detail: '[UnitySense] Additive Blend', documentation: '가산(Additive) 블렌딩.' },
    { label: 'One OneMinusSrcAlpha', detail: '[UnitySense] Premultiplied Blend', documentation: 'Premultiplied 알파 블렌딩.' },
    { label: 'DstColor Zero', detail: '[UnitySense] Multiplicative Blend', documentation: '곱셈(Multiply) 블렌딩.' },
    { label: 'Off', detail: '[UnitySense] Blend Off', documentation: '블렌딩을 비활성화합니다.' },
  ],
  BlendOp: [
    { label: 'Add', detail: '[UnitySense] BlendOp', documentation: 'Source + Destination' },
    { label: 'Sub', detail: '[UnitySense] BlendOp', documentation: 'Source - Destination' },
    { label: 'RevSub', detail: '[UnitySense] BlendOp', documentation: 'Destination - Source' },
    { label: 'Min', detail: '[UnitySense] BlendOp', documentation: 'min(Source, Destination)' },
    { label: 'Max', detail: '[UnitySense] BlendOp', documentation: 'max(Source, Destination)' },
  ],
  ColorMask: [
    { label: 'RGBA', detail: '[UnitySense] ColorMask', documentation: '모든 컬러 채널 기록 (기본값).' },
    { label: 'RGB', detail: '[UnitySense] ColorMask', documentation: '알파 제외 RGB 채널만 기록.' },
    { label: 'A', detail: '[UnitySense] ColorMask', documentation: '알파 채널만 기록.' },
    { label: '0', detail: '[UnitySense] ColorMask', documentation: '컬러 버퍼 기록 안 함 (ShadowCaster/DepthOnly).' },
  ],
  Comp: [
    { label: 'Always', detail: '[UnitySense] Stencil Comp', documentation: '항상 통과' },
    { label: 'Equal', detail: '[UnitySense] Stencil Comp', documentation: 'Ref == StencilBuffer' },
    { label: 'NotEqual', detail: '[UnitySense] Stencil Comp', documentation: 'Ref != StencilBuffer' },
    { label: 'Less', detail: '[UnitySense] Stencil Comp', documentation: 'Ref < StencilBuffer' },
    { label: 'LEqual', detail: '[UnitySense] Stencil Comp', documentation: 'Ref <= StencilBuffer' },
    { label: 'Greater', detail: '[UnitySense] Stencil Comp', documentation: 'Ref > StencilBuffer' },
    { label: 'GEqual', detail: '[UnitySense] Stencil Comp', documentation: 'Ref >= StencilBuffer' },
    { label: 'Never', detail: '[UnitySense] Stencil Comp', documentation: '항상 실패' },
  ],
  Pass: [
    { label: 'Keep', detail: '[UnitySense] Stencil Op', documentation: '현재 스텐실 값 유지' },
    { label: 'Replace', detail: '[UnitySense] Stencil Op', documentation: 'Ref 값으로 대체' },
    { label: 'Zero', detail: '[UnitySense] Stencil Op', documentation: '0으로 설정' },
    { label: 'Invert', detail: '[UnitySense] Stencil Op', documentation: '비트 반전' },
    { label: 'IncrSat', detail: '[UnitySense] Stencil Op', documentation: '1 증가 (포화)' },
    { label: 'DecrSat', detail: '[UnitySense] Stencil Op', documentation: '1 감소 (포화)' },
  ],
};
SHADERLAB_VALUE_MAP.Fail = SHADERLAB_VALUE_MAP.Pass;
SHADERLAB_VALUE_MAP.ZFail = SHADERLAB_VALUE_MAP.Pass;

const TAG_VALUES_BY_KEY: Record<string, readonly string[]> = {
  Queue: ['Background', 'Geometry', 'AlphaTest', 'Transparent', 'Overlay'],
  RenderType: ['Opaque', 'Transparent', 'TransparentCutout', 'Background', 'Overlay'],
  RenderPipeline: ['UniversalPipeline', 'HDRenderPipeline'],
  LightMode: ['UniversalForward', 'UniversalForwardOnly', 'ShadowCaster', 'DepthOnly', 'DepthNormals', 'Meta', 'SRPDefaultUnlit'],
  IgnoreProjector: ['True', 'False'],
  DisableBatching: ['True', 'False', 'LODFading'],
  PreviewType: ['Sphere', 'Plane', 'Skybox'],
};

const ROOT_BLOCK_ENTRIES: readonly ShaderLabDocEntry[] = [
  { label: 'Properties', insertText: 'Properties\n{\n\t$0\n}', isSnippet: true, detail: '[UnitySense] ShaderLab Block', documentation: '머티리얼 인스펙터 프로퍼티 선언 블록입니다.' },
  { label: 'SubShader', insertText: 'SubShader\n{\n\tTags { "RenderPipeline" = "UniversalPipeline" "RenderType" = "Opaque" }\n\t$0\n}', isSnippet: true, detail: '[UnitySense] ShaderLab Block', documentation: '셰이더 서브 구현 블록입니다.' },
  { label: 'Pass', insertText: 'Pass\n{\n\tName "${1:ForwardLit}"\n\tHLSLPROGRAM\n\t$0\n\tENDHLSL\n}', isSnippet: true, detail: '[UnitySense] ShaderLab Block', documentation: '렌더 패스 블록입니다.' },
];

export function provideShaderLabCompletions(
  shaderLabCtx: ShaderLabContextKind,
  linePrefix: string,
  lineSuffix: string,
): CompletionItem[] | null {
  const stateValMatch = /^\s*(Cull|ZWrite|ZTest|Blend|BlendOp|ColorMask|Comp|Pass|Fail|ZFail)\s+([A-Za-z0-9_]*)$/.exec(
    linePrefix,
  );
  if (stateValMatch) {
    const candidates = SHADERLAB_VALUE_MAP[stateValMatch[1]] ?? [];
    const valPrefix = stateValMatch[2].toLowerCase();
    return toShaderLabCompletionItems(candidates, valPrefix, CompletionItemKind.EnumMember, lineSuffix);
  }

  const slIdentMatch = /([A-Za-z_][A-Za-z0-9_]*)?$/.exec(linePrefix);
  const slPrefix = (slIdentMatch?.[1] ?? '').toLowerCase();
  if (shaderLabCtx === 'propertyAttribute') {
    return toShaderLabCompletionItems(SHADERLAB_PROPERTY_ATTRIBUTES, slPrefix, CompletionItemKind.Property, lineSuffix);
  }
  if (shaderLabCtx === 'properties') {
    const propTypePrefix = (/([A-Za-z0-9_]*)$/.exec(linePrefix)?.[1] ?? '').toLowerCase();
    const missingDisplayName = /\(\s*[A-Za-z0-9_]*$/.test(linePrefix);
    const typeEntries = missingDisplayName
      ? SHADERLAB_PROPERTY_TYPES.map((t) => ({
          ...t,
          insertText: `"\${1:Display Name}", ${t.insertText ?? t.label}`,
          isSnippet: true,
        }))
      : SHADERLAB_PROPERTY_TYPES;
    const attrItems = toShaderLabCompletionItems(SHADERLAB_PROPERTY_ATTRIBUTES, slPrefix, CompletionItemKind.Property, lineSuffix);
    const typeItems = toShaderLabCompletionItems(typeEntries, propTypePrefix, CompletionItemKind.TypeParameter, lineSuffix);
    return [...typeItems, ...attrItems];
  }
  if (shaderLabCtx === 'tags') {
    const tagValMatch = /"([A-Za-z0-9_]+)"\s*=\s*"([^"]*)$/.exec(linePrefix);
    if (tagValMatch) {
      const vals = TAG_VALUES_BY_KEY[tagValMatch[1]] ?? [];
      const vPrefix = tagValMatch[2].toLowerCase();
      return vals
        .filter((v) => !vPrefix || v.toLowerCase().startsWith(vPrefix))
        .map((v) => ({
          label: v,
          kind: CompletionItemKind.EnumMember,
          detail: `[UnitySense] ${tagValMatch[1]} Tag Value`,
        }));
    }
    const hasOpeningQuote = /"[^"=]*$/.test(linePrefix);
    if (hasOpeningQuote) {
      return SHADERLAB_TAGS
        .filter((t) => !slPrefix || t.label.toLowerCase().startsWith(slPrefix))
        .map((t) => {
          const strippedInsert = t.insertText?.startsWith('"')
            ? t.insertText.slice(1)
            : t.insertText;
          return {
            label: t.label,
            kind: CompletionItemKind.Property,
            detail: t.detail,
            documentation: t.documentation,
            insertText: stripRedundantClosingDelim(strippedInsert, lineSuffix),
            insertTextFormat: t.isSnippet ? InsertTextFormat.Snippet : InsertTextFormat.PlainText,
          };
        });
    }
    return toShaderLabCompletionItems(SHADERLAB_TAGS, slPrefix, CompletionItemKind.Property, lineSuffix);
  }
  if (shaderLabCtx === 'stencil') {
    return toShaderLabCompletionItems(SHADERLAB_STENCIL_ITEMS, slPrefix, CompletionItemKind.Keyword, lineSuffix);
  }
  if (shaderLabCtx === 'pass' || shaderLabCtx === 'subshader' || shaderLabCtx === 'renderState' || shaderLabCtx === 'root') {
    const stateItems = toShaderLabCompletionItems(SHADERLAB_RENDER_STATES, slPrefix, CompletionItemKind.Keyword, lineSuffix);
    const rootBlocks: readonly ShaderLabDocEntry[] =
      shaderLabCtx === 'root' || shaderLabCtx === 'subshader' ? ROOT_BLOCK_ENTRIES : [];
    return [
      ...toShaderLabCompletionItems(rootBlocks, slPrefix, CompletionItemKind.Snippet, lineSuffix),
      ...stateItems,
    ];
  }
  return null;
}
