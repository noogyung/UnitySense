import path from 'node:path';
import * as vscode from 'vscode';
import type {
  AssetUsageLocation,
  SerializedFieldValueEntry,
} from '../contracts/index.ts';
import {
  shortenCSharpType,
  UnityEventCompletionProvider,
} from '../completion/unityEventGenerator.ts';
import { openAssetInUnityEditor } from '../editor/unityEditorIntegration.ts';
import {
  formatClassUsageSummary,
  formatSerializedFieldCodeLens,
  formatUnityEventCallbackCodeLens,
  formatUnityEventMethodCodeLens,
  formatUsageQuickPickDescriptor,
  groupSerializedValuesByField,
} from './codeLensFormatter.ts';
import {
  parseCSharpDeclarations,
  type CSharpCodeDeclarations,
} from './csharpDeclarationParser.ts';
import type {
  CustomInspectorDescriptor,
  CustomInspectorFieldRef,
  ICustomInspectorLookup,
} from './customInspectorParser.ts';
import { readMetaGuid } from './daemonProcessHelper.ts';
import {
  UnityDaemonClient,
  type DaemonClientTransport,
  type DaemonIndexReadyEvent,
  type UnityDaemonClientOptions,
} from './unityDaemonClient.ts';

export type {
  DaemonClientTransport,
  DaemonIndexReadyEvent,
  UnityDaemonClientOptions,
  CSharpCodeDeclarations,
};
export { UnityDaemonClient, readMetaGuid, parseCSharpDeclarations };

export interface ShowAssetUsagesCommandArgs {
  title: string;
  projectRoot: string;
  locations: AssetUsageLocation[];
}

export interface OpenCustomInspectorCommandArgs {
  targetClassName: string;
  fieldName?: string;
  inspectors?: readonly CustomInspectorDescriptor[];
  fieldRefs?: readonly CustomInspectorFieldRef[];
}

export class UnityAssetUsageCodeLensProvider implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly projectRoot: string;
  private readonly daemonClient: UnityDaemonClient;
  private readonly eventProvider: UnityEventCompletionProvider;
  private readonly customInspectorLookup?: ICustomInspectorLookup;
  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>();

  public readonly onDidChangeCodeLenses: vscode.Event<void> = this.onDidChangeEmitter.event;

  constructor(
    projectRoot: string,
    daemonClient: UnityDaemonClient,
    eventProvider?: UnityEventCompletionProvider,
    customInspectorLookup?: ICustomInspectorLookup,
  ) {
    this.projectRoot = path.resolve(projectRoot);
    this.daemonClient = daemonClient;
    this.eventProvider =
      eventProvider ?? new UnityEventCompletionProvider({ projectRoot: this.projectRoot });
    this.customInspectorLookup = customInspectorLookup;
  }

  public refresh(): void {
    this.onDidChangeEmitter.fire();
  }

  public async provideCodeLenses(
    document: vscode.TextDocument,
    token: vscode.CancellationToken,
  ): Promise<vscode.CodeLens[]> {
    const enabled = vscode.workspace
      .getConfiguration('unitySense')
      .get<boolean>('codeLens.enabled', true);
    if (!enabled || document.languageId !== 'csharp' || token.isCancellationRequested) {
      return [];
    }

    const sourceText = document.getText();
    const decls = parseCSharpDeclarations(sourceText);
    if (decls.classes.length === 0) {
      return [];
    }

    const lenses: vscode.CodeLens[] = [];
    const primaryClass = decls.classes[0].className;

    const appendUnityEventMethodLenses = () => {
      for (const method of decls.methods) {
        const methodOffset = document.offsetAt(new vscode.Position(method.line, 0));
        const evInfo = this.eventProvider.findUnityEventInfo(sourceText, methodOffset, method.methodName);
        if (!evInfo) continue;

        const shortOwner = shortenCSharpType(evInfo.apiType.fullName);
        const formatted = formatUnityEventMethodCodeLens(
          shortOwner,
          evInfo.apiType.fullName,
          evInfo.event.name,
          evInfo.event.description,
          Boolean(evInfo.event.isPerformanceCritical),
        );
        const range = new vscode.Range(method.line, 0, method.line, 0);
        lenses.push(
          new vscode.CodeLens(range, {
            title: formatted.title,
            command: 'unitySense.generateEventFunctions',
            tooltip: formatted.tooltip,
          }),
        );
      }
    };

    const appendCustomInspectorLenses = () => {
      if (!this.customInspectorLookup) return;
      // 0a. Priority class-level Custom Inspector CodeLenses (emitted BEFORE generic asset usage lenses)
      for (const cls of decls.classes) {
        const inspectors = this.customInspectorLookup.getInspectorsForTarget(cls.className);
        if (inspectors.length === 0) continue;
        const primary = inspectors[0];
        const extra = inspectors.length > 1 ? ` (+${inspectors.length - 1}개)` : '';
        lenses.push(
          new vscode.CodeLens(new vscode.Range(cls.line, 0, cls.line, 0), {
            title: `$(tools) [UnitySense] Custom Inspector: ${primary.editorClassName}${extra}`,
            command: 'unitySense.openCustomInspector',
            tooltip: `[UnitySense] 연결된 Custom Inspector (${primary.filePath})로 이동합니다`,
            arguments: [
              {
                targetClassName: cls.className,
                inspectors,
              } satisfies OpenCustomInspectorCommandArgs,
            ],
          }),
        );
      }

      // 0b. Field-level Custom Inspector FindProperty(...) reference CodeLenses
      for (const field of decls.serializedFields) {
        const ownerClass = field.className ?? primaryClass;
        const refs = this.customInspectorLookup.getFieldReferencesForTarget(ownerClass, field.fieldName);
        if (refs.length === 0) continue;
        const editors = Array.from(new Set(refs.map((r) => r.editorClassName))).join(', ');
        lenses.push(
          new vscode.CodeLens(new vscode.Range(field.line, 0, field.line, 0), {
            title: `$(references) [UnitySense] Custom Inspector 참조 ${refs.length}곳 (${editors})`,
            command: 'unitySense.openCustomInspector',
            tooltip: `[UnitySense] Custom Inspector(${editors})에서 FindProperty("${field.fieldName}")로 참조 중입니다`,
            arguments: [
              {
                targetClassName: ownerClass,
                fieldName: field.fieldName,
                fieldRefs: refs,
              } satisfies OpenCustomInspectorCommandArgs,
            ],
          }),
        );
      }
    };

    appendCustomInspectorLenses();

    const scriptGuid = await readMetaGuid(document.fileName);
    if (!scriptGuid || token.isCancellationRequested) {
      appendUnityEventMethodLenses();
      return lenses;
    }

    const showSerializedFieldValues = vscode.workspace
      .getConfiguration('unitySense')
      .get<boolean>('codeLens.showSerializedFieldValues', false);

    let scriptUsages: AssetUsageLocation[] = [];
    let serializedValues: SerializedFieldValueEntry[] = [];
    try {
      [scriptUsages, serializedValues] = await Promise.all([
        this.daemonClient.findByScriptGuid(scriptGuid),
        showSerializedFieldValues
          ? this.daemonClient.getSerializedValues(scriptGuid)
          : Promise.resolve<SerializedFieldValueEntry[]>([]),
      ]);
    } catch {
      appendUnityEventMethodLenses();
      return lenses;
    }

    if (token.isCancellationRequested) {
      return lenses;
    }

    // 1. Class-level Asset Usage CodeLenses
    const classTitle = formatClassUsageSummary(scriptUsages);
    for (const cls of decls.classes) {
      const range = new vscode.Range(cls.line, 0, cls.line, 0);
      lenses.push(
        new vscode.CodeLens(range, {
          title: classTitle,
          command: 'unitySense.showAssetUsages',
          tooltip: '[UnitySense] 클릭하여 이 스크립트를 참조하는 유니티 씬/프리팹/에셋 목록으로 이동합니다',
          arguments: [
            {
              title: `[UnitySense] ${cls.className} 에셋 참조 위치`,
              projectRoot: this.projectRoot,
              locations: scriptUsages,
            } satisfies ShowAssetUsagesCommandArgs,
          ],
        }),
      );
    }

    // 2. Field-level Inspector Serialized Values CodeLenses (opt-in, hidden by default)
    if (showSerializedFieldValues && serializedValues.length > 0) {
      const valuesByField = groupSerializedValuesByField(serializedValues);

      for (const field of decls.serializedFields) {
        const entries = valuesByField.get(field.fieldName);
        if (!entries || entries.length === 0) {
          continue;
        }

        const formatted = formatSerializedFieldCodeLens(
          field.fieldName,
          field.className ?? primaryClass,
          entries,
        );
        const range = new vscode.Range(field.line, 0, field.line, 0);
        lenses.push(
          new vscode.CodeLens(range, {
            title: formatted.title,
            command: 'unitySense.showAssetUsages',
            tooltip: formatted.tooltip,
            arguments: [
              {
                title: formatted.commandTitle!,
                projectRoot: this.projectRoot,
                locations: formatted.locations!,
              } satisfies ShowAssetUsagesCommandArgs,
            ],
          }),
        );
      }
    }

    // 3. Method-level UnityEvent callback CodeLenses (batched RPC per class)
    const candidateMethods = decls.methods.slice(0, 40);
    const methodsByClass = new Map<string, typeof candidateMethods>();
    for (const m of candidateMethods) {
      const clsName = m.className ?? primaryClass;
      const group = methodsByClass.get(clsName) ?? [];
      group.push(m);
      methodsByClass.set(clsName, group);
    }
    const locationsByClass = new Map<string, Record<string, AssetUsageLocation[]>>();
    await Promise.all(
      Array.from(methodsByClass.entries()).map(async ([clsName, group]) => {
        const res = await this.daemonClient
          .findByMethods(
            scriptGuid,
            clsName,
            group.map((m) => m.methodName),
          )
          .catch(() => ({} as Record<string, AssetUsageLocation[]>));
        locationsByClass.set(clsName, res);
      }),
    );

    if (token.isCancellationRequested) {
      return [];
    }

    for (const method of candidateMethods) {
      const clsName = method.className ?? primaryClass;
      const locations = locationsByClass.get(clsName)?.[method.methodName] ?? [];
      if (locations.length === 0) {
        continue;
      }
      const formatted = formatUnityEventCallbackCodeLens(method.methodName, clsName, locations);
      const range = new vscode.Range(method.line, 0, method.line, 0);
      lenses.push(
        new vscode.CodeLens(range, {
          title: formatted.title,
          command: 'unitySense.showAssetUsages',
          tooltip: formatted.tooltip,
          arguments: [
            {
              title: formatted.commandTitle!,
              projectRoot: this.projectRoot,
              locations: formatted.locations!,
            } satisfies ShowAssetUsagesCommandArgs,
          ],
        }),
      );
    }

    appendUnityEventMethodLenses();
    return lenses;
  }

  public dispose(): void {
    this.onDidChangeEmitter.dispose();
  }
}

export function registerShowAssetUsagesCommand(defaultProjectRoot: string): vscode.Disposable {
  return vscode.commands.registerCommand('unitySense.showAssetUsages', async (rawArgs?: unknown) => {
    const args = rawArgs as ShowAssetUsagesCommandArgs | undefined;
    const locations = args?.locations ?? [];
    const root = args?.projectRoot ?? defaultProjectRoot;

    if (locations.length === 0) {
      await vscode.window.showInformationMessage('[UnitySense] 이 심볼을 참조하는 유니티 씬/프리팹/에셋이 없습니다.');
      return undefined;
    }

    interface UsageQuickPickItem extends vscode.QuickPickItem {
      location: AssetUsageLocation;
    }

    const items: UsageQuickPickItem[] = locations.map((loc) => ({
      ...formatUsageQuickPickDescriptor(loc),
      location: loc,
    }));

    const picked = await vscode.window.showQuickPick<UsageQuickPickItem>(items, {
      placeHolder: args?.title ?? '[UnitySense] 이동할 유니티 에셋 참조 위치를 선택하세요',
    });

    const selected = Array.isArray(picked) ? picked[0] : picked;
    if (!selected) {
      return undefined;
    }

    const targetPath = path.resolve(root, selected.location.assetPath);
    const openedInUnity = await openAssetInUnityEditor(
      root,
      selected.location.assetPath,
      selected.location.gameObjectPath,
    );
    if (openedInUnity) {
      void vscode.window.showInformationMessage(
        `[UnitySense] Unity Editor에서 '${selected.location.assetPath}' (${selected.location.gameObjectPath}) 위치를 열었습니다.`,
      );
      return selected.location;
    }

    const targetUri = vscode.Uri.file(targetPath);
    const targetLine = Math.max(0, selected.location.line - 1);
    const pos = new vscode.Position(targetLine, 0);

    const doc = await vscode.workspace.openTextDocument(targetUri);
    await vscode.window.showTextDocument(doc, {
      selection: new vscode.Range(pos, pos),
      preserveFocus: false,
    });
    return selected.location;
  });
}

/**
 * Registers `unitySense.openCustomInspector` to jump directly to a connected `[CustomEditor]`
 * class or `FindProperty("...")` call site (showing a QuickPick when multiple exist).
 */
export function registerOpenCustomInspectorCommand(): vscode.Disposable {
  return vscode.commands.registerCommand('unitySense.openCustomInspector', async (rawArgs?: unknown) => {
    const args = rawArgs as OpenCustomInspectorCommandArgs | undefined;
    const entries = args?.fieldRefs?.length
      ? args.fieldRefs.map((r) => ({
          label: `$(references) ${r.editorClassName} — Line ${r.line + 1}`,
          description: r.filePath,
          filePath: r.filePath,
          line: r.line,
          column: r.column,
          endColumn: r.endColumn,
        }))
      : (args?.inspectors ?? []).map((i) => ({
          label: `$(tools) ${i.editorClassName}`,
          description: i.filePath,
          filePath: i.filePath,
          line: i.line,
          column: i.column,
          endColumn: i.endColumn,
        }));

    if (entries.length === 0) {
      void vscode.window.showInformationMessage('[UnitySense] 연결된 Custom Inspector를 찾을 수 없습니다.');
      return undefined;
    }

    const chosen =
      entries.length === 1
        ? entries[0]
        : await vscode.window.showQuickPick(entries, {
            placeHolder: args?.fieldName
              ? `[UnitySense] '${args.fieldName}' Custom Inspector 참조 위치 선택`
              : `[UnitySense] '${args?.targetClassName ?? ''}' Custom Inspector 선택`,
          });
    if (!chosen) return undefined;

    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(chosen.filePath));
    await vscode.window.showTextDocument(doc, {
      selection: new vscode.Range(chosen.line, chosen.column, chosen.line, chosen.endColumn),
      preserveFocus: false,
    });
    return chosen;
  });
}
