import path from 'node:path';
import * as vscode from 'vscode';
import type { IncludeDependencyGraph } from '../../unity-core/src/shader/indexer/hlslIncludeGraph.ts';
import type { ShaderCompletionProvider } from '../../unity-core/src/shader/providers/completionProvider.ts';
import type { ShaderDefinitionProvider } from '../../unity-core/src/shader/providers/definitionProvider.ts';
import type { ShaderHoverProvider } from '../../unity-core/src/shader/providers/hoverProvider.ts';
import type { DaemonClientTransport, UnityAssetUsageCodeLensProvider, UnityDaemonClient } from './codelens/unityAssetUsageCodeLensProvider.ts';
import type { UnityEventCompletionProvider } from './completion/unityEventGenerator.ts';
import type { UnityStringCompletionProvider } from './completion/unityStringCompletionProvider.ts';
import type { UnityProjectContext } from './contracts/index.ts';
import { UnityProjectContextManager } from './core/unityProjectContext.ts';
import { sharedWorkspaceFileIndex } from './core/workspaceFileIndex.ts';
import type { CodeAutoIndentManager } from './editor/codeAutoIndent.ts';
import { registerAssetFeature } from './features/assetFeature.ts';
import { registerCSharpFeature } from './features/csharpFeature.ts';
import { registerEcosystemFeature } from './features/ecosystemFeature.ts';
import { activateFallbackMode, createMainStatusBar, loadUnityApiDatabase, registerWorkspaceWatchers, setUnityProjectContextKey } from './features/extensionBootstrap.ts';
import { FeatureRegistry } from './features/featureRegistry.ts';
import { registerShaderFeature } from './features/shaderFeature.ts';
import type { RiderGitBlameProvider } from './git/riderGitBlameProvider.ts';
import type { MetaFileSyncManager } from './meta/metaFileSyncManager.ts';
import type { ShaderKeywordContextStatusBar, ShaderVariantCodeLensProvider } from './shader/shaderKeywordContextStatusBar.ts';
import type { RiderHighlightingManager } from './theme/riderHighlightingManager.ts';
import { ProjectSettingsWatcher } from './watchers/projectSettingsWatcher.ts';

export interface UnitySenseActivationOptions {
  workspaceRoot?: string;
  unityEditorPath?: string | null;
  cacheDir?: string;
  enableWatchers?: boolean;
  daemonTransportFactory?: () => DaemonClientTransport;
  disableLspClient?: boolean;
}

export interface UnitySenseExtensionApi {
  context: UnityProjectContext;
  contextManager: UnityProjectContextManager;
  settingsWatcher: ProjectSettingsWatcher;
  daemonClient: UnityDaemonClient;
  shaderGraph: IncludeDependencyGraph;
  shaderDefinitionProvider: ShaderDefinitionProvider;
  shaderCompletionProvider: ShaderCompletionProvider;
  shaderHoverProvider: ShaderHoverProvider;
  assetUsageCodeLensProvider: UnityAssetUsageCodeLensProvider;
  shaderVariantCodeLensProvider: ShaderVariantCodeLensProvider;
  stringCompletionProvider: UnityStringCompletionProvider;
  eventCompletionProvider: UnityEventCompletionProvider;
  metaSyncManager: MetaFileSyncManager;
  shaderKeywordStatusBar: ShaderKeywordContextStatusBar;
  riderHighlightingManager: RiderHighlightingManager;
  gitBlameProvider: RiderGitBlameProvider;
  autoIndentManager: CodeAutoIndentManager;
  dispose: () => void;
}

let activeApi: UnitySenseExtensionApi | undefined;
let fallbackDispose: (() => void) | undefined;

export async function activate(
  context: vscode.ExtensionContext,
  options: UnitySenseActivationOptions = {},
): Promise<UnitySenseExtensionApi | undefined> {
  const enableWatchers = options.enableWatchers ?? true;
  const configuredEditorPath = vscode.workspace.getConfiguration('unitySense').get<string>('unityEditorPath', '');
  const contextManager = new UnityProjectContextManager({
    workspaceRoot: options.workspaceRoot,
    unityEditorPath: options.unityEditorPath !== undefined ? options.unityEditorPath : configuredEditorPath || undefined,
    enableWatchers,
  });

  const unityContext = await contextManager.initialize();
  if (!unityContext) {
    contextManager.dispose();
    await activateFallbackMode({
      context,
      workspaceRoot: options.workspaceRoot,
      configuredEditorPath,
      enableWatchers,
      onRegisterDispose: (disposeFn) => { fallbackDispose = disposeFn; },
    });
    return undefined;
  }

  setUnityProjectContextKey(true);
  sharedWorkspaceFileIndex.invalidate();
  if (options.cacheDir) unityContext.cacheDir = path.resolve(options.cacheDir);

  const settingsWatcher = new ProjectSettingsWatcher(unityContext, { enableWatchers });
  const initialCache = await settingsWatcher.start();
  const outputChannel = vscode.window.createOutputChannel?.('UnitySense');
  const shaderLiveOutputChannel = vscode.window.createOutputChannel?.('UnitySense Shader Live Profiler');
  const { statusBar: mainStatusBar, refresh: refreshMainStatusBar } = createMainStatusBar(unityContext, initialCache);

  outputChannel?.appendLine(`[UnitySense] 활성화 완료 (Unity ${unityContext.editorVersion}) | 루트: ${unityContext.projectRoot}`);
  outputChannel?.appendLine(`[UnitySense] 설정 로드: 태그 ${initialCache.tags.length}개, 레이어 ${initialCache.layers.length}개, 빌드 씬 ${initialCache.buildScenes.length}개`);

  const apiDatabase = loadUnityApiDatabase(context.extensionPath);
  const getActiveContext = () => contextManager.context ?? unityContext;

  const shaderFeature = registerShaderFeature({
    extensionContext: context, unityContext, getActiveContext, enableWatchers,
    outputChannel, shaderLiveOutputChannel, disableLspClient: options.disableLspClient,
  });
  const ecosystemFeature = await registerEcosystemFeature({
    extensionContext: context, projectRoot: unityContext.projectRoot, enableWatchers,
  });
  const csharpFeature = registerCSharpFeature({
    projectRoot: unityContext.projectRoot, editorVersion: unityContext.editorVersion,
    getEditorVersion: () => getActiveContext().editorVersion, apiDatabase, settingsWatcher,
    getShaderIndex: shaderFeature.getShaderIndex, getProjectShaderKeywords: shaderFeature.getProjectShaderKeywords,
    getUiToolkitElements: ecosystemFeature.getUiToolkitElements, enableWatchers,
  });
  const assetFeature = registerAssetFeature({
    projectRoot: unityContext.projectRoot, extensionPath: context.extensionPath, cacheDir: unityContext.cacheDir,
    eventCompletionProvider: csharpFeature.eventCompletionProvider, daemonTransportFactory: options.daemonTransportFactory,
    outputChannel, enableWatchers,
  });

  const registry = new FeatureRegistry();
  if (outputChannel) registry.registerDisposable('output:main', outputChannel);
  if (shaderLiveOutputChannel) registry.registerDisposable('output:shader-live', shaderLiveOutputChannel);
  registry.registerDisposable('statusBar:main', mainStatusBar);
  registry.registerDisposable('core:contextManager', contextManager);
  registry.registerDisposable('core:settingsWatcher', settingsWatcher);
  registry.registerGroup('shader', shaderFeature.disposables);
  registry.registerGroup('ecosystem', ecosystemFeature.disposables);
  registry.registerGroup('csharp', csharpFeature.disposables);
  registry.registerGroup('asset', assetFeature.disposables);
  registry.registerGroup('events:workspace', [
    contextManager.onDidChangeContext((nextCtx) => {
      if (!nextCtx) return;
      settingsWatcher.updateContext(nextCtx);
      shaderFeature.updateContext(nextCtx);
      refreshMainStatusBar(nextCtx, settingsWatcher.getCache());
    }),
    settingsWatcher.onDidUpdateCache((nextCache) => {
      refreshMainStatusBar(getActiveContext(), nextCache);
      for (const openDoc of vscode.workspace.textDocuments) {
        if (openDoc.languageId === 'csharp') void csharpFeature.updateCSharpDiagnostics(openDoc);
      }
    }),
    vscode.workspace.onDidOpenTextDocument((doc) => {
      shaderFeature.updateShaderDiagnostics(doc);
      void csharpFeature.updateCSharpDiagnostics(doc);
    }),
    vscode.workspace.onDidChangeTextDocument((e) => shaderFeature.scheduleShaderDiagnostics(e.document)),
  ]);

  if (enableWatchers) {
    const watcherDisposables: vscode.Disposable[] = [];
    registerWorkspaceWatchers({ unityContext, getActiveContext, shaderFeature, ecosystemFeature, csharpFeature, assetFeature, disposables: watcherDisposables });
    registry.registerGroup('watchers', watcherDisposables);
  }

  for (const openDoc of vscode.workspace.textDocuments) {
    shaderFeature.updateShaderDiagnostics(openDoc);
    void csharpFeature.updateCSharpDiagnostics(openDoc);
  }

  void vscode.window.showInformationMessage(
    `[UnitySense] 유니티 프로젝트 활성화 완료! (Unity ${unityContext.editorVersion} | 태그 ${initialCache.tags.length}개 · 레이어 ${initialCache.layers.length}개 · 씬 ${initialCache.buildScenes.length}개 로드됨)`,
  );

  let disposed = false;
  const api: UnitySenseExtensionApi = {
    context: unityContext, contextManager, settingsWatcher,
    daemonClient: assetFeature.daemonClient, shaderGraph: shaderFeature.shaderGraph,
    shaderDefinitionProvider: shaderFeature.shaderDefinitionProvider,
    shaderCompletionProvider: shaderFeature.shaderCompletionProvider,
    shaderHoverProvider: shaderFeature.shaderHoverProvider,
    assetUsageCodeLensProvider: assetFeature.assetUsageCodeLensProvider,
    shaderVariantCodeLensProvider: shaderFeature.shaderVariantCodeLensProvider,
    stringCompletionProvider: csharpFeature.stringCompletionProvider,
    eventCompletionProvider: csharpFeature.eventCompletionProvider,
    metaSyncManager: assetFeature.metaSyncManager,
    shaderKeywordStatusBar: shaderFeature.shaderKeywordStatusBar,
    riderHighlightingManager: ecosystemFeature.riderHighlightingManager,
    gitBlameProvider: ecosystemFeature.gitBlameProvider,
    autoIndentManager: ecosystemFeature.autoIndentManager,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      setUnityProjectContextKey(false);
      sharedWorkspaceFileIndex.invalidate();
      registry.disposeAll();
      if (activeApi === api) activeApi = undefined;
    },
  };

  context.subscriptions.push({ dispose: () => api.dispose() });
  activeApi = api;
  return api;
}

export function deactivate(): void {
  activeApi?.dispose();
  activeApi = undefined;
  fallbackDispose?.();
  fallbackDispose = undefined;
}
