import type { UnityApiTypeEntry, UnityEventFunction } from '../../contracts/index.ts';
import { shortenCSharpType } from './unityEventCatalog.ts';

const VIRTUAL_OVERRIDE_EVENTS: Record<string, ReadonlySet<string>> = {
  'UnityEngine.StateMachineBehaviour': new Set([
    'OnStateEnter',
    'OnStateUpdate',
    'OnStateExit',
    'OnStateMove',
    'OnStateIK',
    'OnStateMachineEnter',
    'OnStateMachineExit',
  ]),
  'UnityEditor.Editor': new Set([
    'OnInspectorGUI',
    'CreateInspectorGUI',
    'HasPreviewGUI',
    'OnPreviewGUI',
    'OnInteractivePreviewGUI',
    'RequiresConstantRepaint',
  ]),
  'UnityEditor.PropertyDrawer': new Set(['OnGUI', 'GetPropertyHeight', 'CreatePropertyGUI']),
  'UnityEditor.AssetImporters.ScriptedImporter': new Set(['OnImportAsset']),
  'Unity.Netcode.NetworkBehaviour': new Set([
    'OnNetworkSpawn',
    'OnNetworkDespawn',
    'OnGainedOwnership',
    'OnLostOwnership',
  ]),
};

const PROTECTED_OVERRIDE_EVENTS: Record<string, ReadonlySet<string>> = {
  'UnityEngine.EventSystems.UIBehaviour': new Set([
    'Awake',
    'OnEnable',
    'Start',
    'OnDisable',
    'OnDestroy',
    'OnRectTransformDimensionsChange',
    'OnBeforeTransformParentChanged',
    'OnTransformParentChanged',
    'OnDidApplyAnimationProperties',
    'OnCanvasGroupChanged',
    'OnCanvasHierarchyChanged',
    'IsActive',
    'IsDestroyed',
  ]),
};

export function resolveMethodModifier(
  ev: UnityEventFunction,
  ownerFullName?: string,
  explicitAccessModifier?: string,
): string {
  if (ev.isStatic) {
    return explicitAccessModifier ? `${explicitAccessModifier} static` : 'private static';
  }
  const isPublicOverride = Boolean(ownerFullName && VIRTUAL_OVERRIDE_EVENTS[ownerFullName]?.has(ev.name));
  const isProtectedOverride = Boolean(ownerFullName && PROTECTED_OVERRIDE_EVENTS[ownerFullName]?.has(ev.name));
  if (isPublicOverride || isProtectedOverride) {
    const access = explicitAccessModifier ?? (isProtectedOverride ? 'protected' : 'public');
    return `${access} override`;
  }
  return explicitAccessModifier ?? 'private';
}

export function formatUnityEventMethod(
  ev: UnityEventFunction,
  options: {
    asCoroutine?: boolean;
    asAwaitable?: boolean;
    snippet?: boolean;
    indent?: string;
    ownerFullName?: string;
    explicitAccessModifier?: string;
    signatureOnly?: boolean;
  } = {},
): string {
  const indent = options.indent ?? (options.snippet ? '' : '    ');
  const bodyIndent = `${indent}    `;
  const modifier = resolveMethodModifier(ev, options.ownerFullName, options.explicitAccessModifier);
  const effectiveModifier = options.asAwaitable ? `${modifier} async` : modifier;
  const returnType = options.asAwaitable
    ? 'Awaitable'
    : options.asCoroutine
      ? 'IEnumerator'
      : shortenCSharpType(ev.returnType);
  const paramsStr = ev.parameters
    .map((p) => `${shortenCSharpType(p.type)} ${p.name}`)
    .join(', ');

  if (options.signatureOnly) {
    return `${effectiveModifier} ${returnType} ${ev.name}(${paramsStr})`;
  }

  if (options.snippet) {
    const inner = options.asAwaitable
      ? `${bodyIndent}$0\n${bodyIndent}await Awaitable.NextFrameAsync();`
      : options.asCoroutine
        ? `${bodyIndent}$0\n${bodyIndent}yield break;`
        : `${bodyIndent}$0`;
    return `${indent}${effectiveModifier} ${returnType} ${ev.name}(${paramsStr})\n${indent}{\n${inner}\n${indent}}`;
  }

  const inner = options.asAwaitable
    ? `${bodyIndent}await Awaitable.NextFrameAsync();`
    : options.asCoroutine
      ? `${bodyIndent}// TODO: yield\n${bodyIndent}yield break;`
      : `${bodyIndent}`;
  return `${indent}${effectiveModifier} ${returnType} ${ev.name}(${paramsStr})\n${indent}{\n${inner}\n${indent}}`;
}

export interface EventCompletionDescriptor {
  label: string;
  kind: 'method' | 'snippet';
  detail: string;
  documentation: string;
  snippetText: string;
  filterText?: string;
  sortText: string;
  preselect?: boolean;
}

export interface EventCompletionPrefixInfo {
  modifierPrefix: string;
  typedPartial: string;
  explicitAccessModifier?: string;
  hasTypedOverride: boolean;
  hasTypedAsyncOrAwaitable: boolean;
  replaceStartCol: number;
  replaceEndCol: number;
  hasReplaceRange: boolean;
  hasExistingBody: boolean;
}

export function analyzeEventCompletionPrefix(
  rawLineBeforeCursor: string,
  afterCursor: string,
  character: number,
  nextNonEmptyLine?: string,
): EventCompletionPrefixInfo | null {
  const prefixMatch =
    /^(\s*)((?:(?:public|private|protected|internal|static|virtual|override|async|new)\s+)*(?:(?:void|bool|float|int|IEnumerator|Awaitable|VisualElement)\s+)?)([A-Za-z_][A-Za-z0-9_]*)?$/.exec(
      rawLineBeforeCursor,
    );
  if (!prefixMatch) {
    return null;
  }

  const modifierPrefix = prefixMatch[2] ?? '';
  const typedPartial = prefixMatch[3] ?? '';
  const explicitAccessMatch = /\b(public|private|protected|internal)\b/.exec(modifierPrefix);
  const explicitAccessModifier = explicitAccessMatch?.[1];
  const hasTypedOverride = /\boverride\b/.test(modifierPrefix);
  const hasTypedAsyncOrAwaitable = /\b(?:async|Awaitable)\b/.test(modifierPrefix);

  const trailingSigMatch = /^[A-Za-z0-9_]*(?:\s*\(\s*[^)]*\s*\))?/.exec(afterCursor);
  const trailingLen = trailingSigMatch ? trailingSigMatch[0].length : 0;
  const hasReplaceRange = modifierPrefix.length > 0 || trailingLen > 0;
  const replaceStartCol = hasReplaceRange ? prefixMatch[1].length : character;
  const replaceEndCol = character + trailingLen;

  const restAfterSig = afterCursor.slice(trailingLen).trim();
  let hasExistingBody = restAfterSig.startsWith('{');
  if (!hasExistingBody && restAfterSig.length === 0 && nextNonEmptyLine !== undefined) {
    hasExistingBody = nextNonEmptyLine.startsWith('{');
  }

  return {
    modifierPrefix,
    typedPartial,
    explicitAccessModifier,
    hasTypedOverride,
    hasTypedAsyncOrAwaitable,
    replaceStartCol,
    replaceEndCol,
    hasReplaceRange,
    hasExistingBody,
  };
}

export function buildEventCompletionDescriptors(
  events: readonly UnityEventFunction[],
  apiType: UnityApiTypeEntry,
  prefix: EventCompletionPrefixInfo,
): EventCompletionDescriptor[] {
  const {
    modifierPrefix,
    typedPartial,
    explicitAccessModifier,
    hasTypedOverride,
    hasTypedAsyncOrAwaitable,
    hasReplaceRange,
    hasExistingBody,
  } = prefix;

  const descriptors: EventCompletionDescriptor[] = [];
  for (const ev of events) {
    const canonicalMod = resolveMethodModifier(ev, apiType.fullName);
    const effectiveExplicit =
      hasTypedOverride && explicitAccessModifier && !canonicalMod.startsWith(explicitAccessModifier)
        ? undefined
        : explicitAccessModifier;
    const chosenMod = resolveMethodModifier(ev, apiType.fullName, effectiveExplicit);
    const isPrefixMatch =
      typedPartial.length > 0 && ev.name.toLowerCase().startsWith(typedPartial.toLowerCase());

    descriptors.push({
      label: ev.name,
      kind: 'method',
      detail:
        hasExistingBody && chosenMod !== canonicalMod
          ? `[UnitySense] 유니티 이벤트 시그니처 변환 (${chosenMod})`
          : `[UnitySense] 유니티 이벤트 함수 (${apiType.fullName})`,
      documentation: `[UnitySense] ${ev.description}`,
      snippetText: formatUnityEventMethod(ev, {
        asCoroutine: false,
        snippet: true,
        ownerFullName: apiType.fullName,
        explicitAccessModifier: effectiveExplicit,
        signatureOnly: hasExistingBody,
      }),
      filterText: hasReplaceRange ? `${modifierPrefix}${ev.name}` : undefined,
      sortText: hasTypedAsyncOrAwaitable
        ? isPrefixMatch
          ? `0_unity_${ev.name}_1void`
          : `1_unity_${ev.name}`
        : isPrefixMatch
          ? `0_unity_${ev.name}`
          : `1_unity_${ev.name}`,
      preselect: !hasTypedAsyncOrAwaitable && isPrefixMatch,
    });

    if (chosenMod !== canonicalMod) {
      descriptors.push({
        label: `${ev.name} (${canonicalMod})`,
        kind: 'method',
        detail: `[UnitySense] ${apiType.fullName} 표준 시그니처(${canonicalMod})로 변환`,
        documentation: `[UnitySense] ${ev.description}`,
        snippetText: formatUnityEventMethod(ev, {
          asCoroutine: false,
          snippet: true,
          ownerFullName: apiType.fullName,
          signatureOnly: hasExistingBody,
        }),
        filterText: hasReplaceRange ? `${modifierPrefix}${ev.name}` : undefined,
        sortText: hasTypedAsyncOrAwaitable
          ? isPrefixMatch
            ? `0_unity_${ev.name}_2canon`
            : `1_unity_${ev.name}_canon`
          : isPrefixMatch
            ? `0_unity_${ev.name}_canon`
            : `1_unity_${ev.name}_canon`,
      });
    }

    if (ev.supportsCoroutine) {
      descriptors.push({
        label: `${ev.name} (Coroutine)`,
        kind: 'snippet',
        filterText: hasReplaceRange ? `${modifierPrefix}${ev.name}` : ev.name,
        detail: `[UnitySense] 유니티 코루틴 이벤트 (${apiType.fullName})`,
        documentation: `[UnitySense] ${ev.description}\n\n코루틴 실행을 위해 \`IEnumerator\`를 반환합니다.`,
        snippetText: formatUnityEventMethod(ev, {
          asCoroutine: true,
          snippet: true,
          ownerFullName: apiType.fullName,
          explicitAccessModifier: effectiveExplicit,
          signatureOnly: hasExistingBody,
        }),
        sortText: `2_unity_${ev.name}_coro`,
      });
    }

    if (ev.supportsCoroutine || (hasTypedAsyncOrAwaitable && shortenCSharpType(ev.returnType) === 'void')) {
      const paramsStr = ev.parameters
        .map((p) => `${shortenCSharpType(p.type)} ${p.name}`)
        .join(', ');
      const prioritizeAwaitable = hasTypedAsyncOrAwaitable && (isPrefixMatch || typedPartial.length === 0);
      descriptors.push({
        label: `${ev.name} (Awaitable)`,
        kind: 'snippet',
        filterText: hasReplaceRange ? `${modifierPrefix}${ev.name}` : ev.name,
        detail: `[UnitySense] Unity 6 Awaitable 비동기 이벤트 함수 — async Awaitable ${ev.name}(${paramsStr})`,
        documentation: `[UnitySense] ${ev.description}\n\nUnity 6 비동기 실행을 위해 \`async Awaitable\`을 반환합니다.`,
        snippetText: formatUnityEventMethod(ev, {
          asAwaitable: true,
          snippet: true,
          ownerFullName: apiType.fullName,
          explicitAccessModifier: effectiveExplicit,
          signatureOnly: hasExistingBody,
        }),
        sortText: prioritizeAwaitable
          ? `0_unity_${ev.name}_0awaitable`
          : hasTypedAsyncOrAwaitable
            ? `1_unity_${ev.name}_0awaitable`
            : `2_unity_${ev.name}_awaitable`,
        preselect: prioritizeAwaitable,
      });
    }
  }

  return descriptors;
}

export interface EventQuickPickChoice {
  label: string;
  description: string;
  detail: string;
  event: UnityEventFunction;
  asCoroutine: boolean;
  asAwaitable: boolean;
}

export function buildEventQuickPickChoices(
  events: readonly UnityEventFunction[],
): EventQuickPickChoice[] {
  const choices: EventQuickPickChoice[] = [];
  for (const ev of events) {
    const params = ev.parameters.map((p) => `${shortenCSharpType(p.type)} ${p.name}`).join(', ');
    const retType = shortenCSharpType(ev.returnType);
    choices.push({
      label: ev.name,
      description: `${retType} ${ev.name}(${params})`,
      detail: `[UnitySense] ${ev.description}`,
      event: ev,
      asCoroutine: false,
      asAwaitable: false,
    });
    if (ev.supportsCoroutine) {
      choices.push({
        label: `${ev.name} (Coroutine)`,
        description: `IEnumerator ${ev.name}(${params})`,
        detail: `[UnitySense] ${ev.description} (코루틴)`,
        event: ev,
        asCoroutine: true,
        asAwaitable: false,
      });
    }
    if (ev.supportsCoroutine || retType === 'void') {
      choices.push({
        label: `${ev.name} (Awaitable)`,
        description: `async Awaitable ${ev.name}(${params})`,
        detail: `[UnitySense] ${ev.description} (Unity 6 Awaitable 비동기)`,
        event: ev,
        asCoroutine: false,
        asAwaitable: true,
      });
    }
  }
  return choices;
}

export function buildGeneratedEventsBlock(
  selected: readonly Pick<EventQuickPickChoice, 'event' | 'asCoroutine' | 'asAwaitable'>[],
  memberIndent: string,
  ownerFullName: string,
): string {
  return (
    '\n' +
    selected
      .map((s) =>
        formatUnityEventMethod(s.event, {
          asCoroutine: s.asCoroutine,
          asAwaitable: s.asAwaitable,
          snippet: false,
          indent: memberIndent,
          ownerFullName,
        }),
      )
      .join('\n\n') +
    '\n'
  );
}
