import * as vscode from 'vscode';
import {
  type DaemonClientTransport,
  registerOpenCustomInspectorCommand,
  registerShowAssetUsagesCommand,
  UnityAssetUsageCodeLensProvider,
  UnityDaemonClient,
} from '../codelens/unityAssetUsageCodeLensProvider.ts';
import { CustomInspectorIndex } from '../codelens/customInspectorIndex.ts';
import type { UnityEventCompletionProvider } from '../completion/unityEventGenerator.ts';
import { MetaFileSyncManager } from '../meta/metaFileSyncManager.ts';
import { CSHARP_SELECTOR } from './csharpFeature.ts';

export interface AssetFeatureHandle {
  daemonClient: UnityDaemonClient;
  assetUsageCodeLensProvider: UnityAssetUsageCodeLensProvider;
  customInspectorIndex: CustomInspectorIndex;
  invalidateCustomInspectorFile: (csPath?: string) => void;
  metaSyncManager: MetaFileSyncManager;
  disposables: vscode.Disposable[];
}

export function registerAssetFeature(options: {
  projectRoot: string;
  extensionPath: string;
  cacheDir: string;
  eventCompletionProvider: UnityEventCompletionProvider;
  daemonTransportFactory?: () => DaemonClientTransport;
  outputChannel?: vscode.OutputChannel;
  enableWatchers: boolean;
}): AssetFeatureHandle {
  const {
    projectRoot,
    extensionPath,
    cacheDir,
    eventCompletionProvider,
    daemonTransportFactory,
    outputChannel,
    enableWatchers,
  } = options;

  const disposables: vscode.Disposable[] = [];
  let assetUsageCodeLensProvider: UnityAssetUsageCodeLensProvider | undefined;
  const daemonClient = new UnityDaemonClient({
    projectRoot,
    extensionPath,
    cacheDir,
    transportFactory: daemonTransportFactory,
    onIndexReady: () => {
      assetUsageCodeLensProvider?.refresh();
    },
  });

  const customInspectorIndex = new CustomInspectorIndex(projectRoot);
  assetUsageCodeLensProvider = new UnityAssetUsageCodeLensProvider(
    projectRoot,
    daemonClient,
    eventCompletionProvider,
    customInspectorIndex,
  );

  const metaSyncManager = new MetaFileSyncManager({ projectRoot });

  let assetRebuildTimer: ReturnType<typeof setTimeout> | undefined;

  disposables.push(
    daemonClient,
    assetUsageCodeLensProvider,
    metaSyncManager,
    new vscode.Disposable(() => {
      if (assetRebuildTimer) {
        clearTimeout(assetRebuildTimer);
        assetRebuildTimer = undefined;
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration('unitySense.codeLens.enabled') ||
        e.affectsConfiguration('unitySense.codeLens.showSerializedFieldValues')
      ) {
        assetUsageCodeLensProvider.refresh();
      }
    }),
    vscode.languages.registerCodeLensProvider(CSHARP_SELECTOR, assetUsageCodeLensProvider),
    registerShowAssetUsagesCommand(projectRoot),
    registerOpenCustomInspectorCommand(),
    vscode.commands.registerCommand('unitySense.rebuildAssetIndex', async () => {
      try {
        const res = await daemonClient.rebuild(true);
        assetUsageCodeLensProvider.refresh();
        void vscode.window.showInformationMessage(
          `[UnitySense] 에셋 인덱스 재구축 완료 (${res.indexedAssets}개 에셋, ${res.elapsedMs}ms)`,
        );
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        outputChannel?.appendLine(`[UnitySense] 에셋 인덱스 재구축 실패: ${msg}`);
        void vscode.window.showErrorMessage(`[UnitySense] 에셋 인덱스 재구축 실패: ${msg}`);
        return null;
      }
    }),
    vscode.commands.registerCommand('unitySense.cleanOrphanMetaFiles', async () => {
      const removed = await metaSyncManager.cleanOrphanMetaFiles();
      void vscode.window.showInformationMessage(
        `[UnitySense] 고아 .meta 파일 ${removed.length}개를 정리했습니다.`,
      );
      return removed;
    }),
  );

  if (enableWatchers) {
    for (const pat of [
      'Assets/**/*.{unity,prefab,asset,controller,meta}',
      'Packages/**/*.{unity,prefab,asset,controller,meta}',
    ]) {
      const assetWatcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(projectRoot, pat),
      );
      const onAssetChanged = () => {
        const codeLensEnabled = vscode.workspace
          .getConfiguration('unitySense')
          .get<boolean>('codeLens.enabled', true);
        if (!codeLensEnabled) return;
        if (assetRebuildTimer) clearTimeout(assetRebuildTimer);
        assetRebuildTimer = setTimeout(() => {
          assetRebuildTimer = undefined;
          void daemonClient
            .rebuild(false)
            .then(() => assetUsageCodeLensProvider.refresh())
            .catch(() => {});
        }, 400);
      };
      disposables.push(
        assetWatcher,
        assetWatcher.onDidChange(onAssetChanged),
        assetWatcher.onDidCreate(onAssetChanged),
        assetWatcher.onDidDelete(onAssetChanged),
      );
    }
  }

  return {
    daemonClient,
    assetUsageCodeLensProvider,
    customInspectorIndex,
    invalidateCustomInspectorFile: (csPath?: string) => {
      if (csPath) {
        customInspectorIndex.upsertFile(csPath);
      } else {
        customInspectorIndex.invalidate();
      }
      assetUsageCodeLensProvider?.refresh();
    },
    metaSyncManager,
    disposables,
  };
}
