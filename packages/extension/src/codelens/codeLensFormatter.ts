import path from 'node:path';
import type {
  AssetUsageLocation,
  SerializedFieldValueEntry,
} from '../contracts/index.ts';

export interface FormattedCodeLensCommand {
  title: string;
  tooltip: string;
  commandTitle?: string;
  locations?: AssetUsageLocation[];
}

export interface UsageQuickPickDescriptor {
  label: string;
  description: string;
  detail: string;
}

export function formatClassUsageSummary(locations: AssetUsageLocation[]): string {
  if (locations.length === 0) {
    return '$(symbol-reference) [UnitySense] 에셋 참조 0곳';
  }

  let scenes = 0;
  let prefabs = 0;
  let assets = 0;
  for (const loc of locations) {
    if (loc.assetType === 'scene') scenes++;
    else if (loc.assetType === 'prefab') prefabs++;
    else assets++;
  }

  const parts: string[] = [];
  if (scenes > 0) parts.push(`씬 ${scenes}개`);
  if (prefabs > 0) parts.push(`프리팹 ${prefabs}개`);
  if (assets > 0) parts.push(`에셋 ${assets}개`);

  const total = locations.length;
  return `$(symbol-reference) [UnitySense] 에셋 참조 ${total}곳 (${parts.join(', ')})`;
}

export function groupSerializedValuesByField(
  serializedValues: SerializedFieldValueEntry[],
): Map<string, SerializedFieldValueEntry[]> {
  const valuesByField = new Map<string, SerializedFieldValueEntry[]>();
  for (const entry of serializedValues) {
    const normalizedFieldName = entry.fieldName.replace(
      /<([A-Za-z_][A-Za-z0-9_]*)>k__BackingField/g,
      '$1',
    );
    const directList = valuesByField.get(normalizedFieldName) ?? [];
    directList.push(entry);
    valuesByField.set(normalizedFieldName, directList);

    const dotIdx = normalizedFieldName.indexOf('.');
    if (dotIdx > 0) {
      const rootField = normalizedFieldName.slice(0, dotIdx);
      const subPath = normalizedFieldName.slice(dotIdx + 1);
      const rootList = valuesByField.get(rootField) ?? [];
      rootList.push({
        ...entry,
        value: `${subPath}=${entry.value}`,
      });
      valuesByField.set(rootField, rootList);
    }
  }
  return valuesByField;
}

export function formatSerializedFieldCodeLens(
  fieldName: string,
  className: string,
  entries: SerializedFieldValueEntry[],
): FormattedCodeLensCommand {
  const preview = entries
    .slice(0, 3)
    .map((e) => `${e.value} (${path.basename(e.assetPath, path.extname(e.assetPath))})`)
    .join(', ');
  const suffix = entries.length > 3 ? ` 외 ${entries.length - 3}곳` : '';
  const locations: AssetUsageLocation[] = entries.map((e) => ({
    assetPath: e.assetPath,
    assetType: e.assetType,
    assetGuid: '',
    gameObjectPath: e.gameObjectPath,
    fileId: e.fileId,
    line: e.line,
    usageKind: 'component',
    serializedValues: { [e.fieldName]: e.value },
  }));

  return {
    title: `$(settings-gear) [UnitySense] 인스펙터 값: ${preview}${suffix}`,
    tooltip: `[UnitySense] 유니티 에셋에 직렬화된 '${fieldName}' 필드 값 보기`,
    commandTitle: `[UnitySense] ${className}.${fieldName} 인스펙터 직렬화 값`,
    locations,
  };
}

export function formatUnityEventCallbackCodeLens(
  methodName: string,
  className: string,
  locations: AssetUsageLocation[],
): FormattedCodeLensCommand {
  return {
    title: `$(zap) [UnitySense] 이벤트 콜백 ${locations.length}곳`,
    tooltip: `[UnitySense] ${methodName}()를 호출하는 UnityEvent 바인딩 보기`,
    commandTitle: `[UnitySense] ${className}.${methodName}() 이벤트 콜백 목록`,
    locations,
  };
}

export function formatUnityEventMethodCodeLens(
  shortOwner: string,
  apiTypeFullName: string,
  eventName: string,
  eventDescription: string,
  isPerformanceCritical: boolean,
): FormattedCodeLensCommand {
  const perfBadge = isPerformanceCritical ? ', 매 프레임 호출' : '';
  return {
    title: `$(symbol-event) ${shortOwner}${perfBadge}`,
    tooltip: `[UnitySense] ${apiTypeFullName}.${eventName}: ${eventDescription}`,
  };
}

export function formatUsageQuickPickDescriptor(
  loc: AssetUsageLocation,
): UsageQuickPickDescriptor {
  return {
    label: `${loc.assetPath}:${loc.line}`,
    description: loc.gameObjectPath,
    detail: loc.methodName
      ? `[UnitySense] UnityEvent 콜백 -> ${loc.methodName}()`
      : loc.usageKind === 'prefabOverride'
        ? '[UnitySense] 프리팹 오버라이드'
        : `[UnitySense] 컴포넌트 참조 (${loc.assetType})`,
  };
}
