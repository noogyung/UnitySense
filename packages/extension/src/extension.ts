import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as vscode from 'vscode';
import type { IncludeDependencyGraph } from '../../shader-lsp/src/indexer/hlslIncludeGraph.ts';
import type { ShaderCompletionProvider } from '../../shader-lsp/src/providers/completionProvider.ts';
import type { ShaderDefinitionProvider } from '../../shader-lsp/src/providers/definitionProvider.ts';
import type { ShaderHoverProvider } from '../../shader-lsp/src/providers/hoverProvider.ts';
import type {
  DaemonClientTransport,
  UnityAssetUsageCodeLensProvider,
  UnityDaemonClient,
} from './codelens/unityAssetUsageCodeLensProvider.ts';
import type { UnityEventCompletionProvider } from './completion/unityEventGenerator.ts';
import type { UnityStringCompletionProvider } from './completion/unityStringCompletionProvider.ts';
import type { ProjectSettingsCache, UnityApiDatabase, UnityProjectContext } from './contracts/index.ts';
import { UnityProjectContextManager } from './core/unityProjectContext.ts';
import { sharedWorkspaceFileIndex } from './core/workspaceFileIndex.ts';
import { CodeAutoIndentManager, registerAutoIndentCommand } from './editor/codeAutoIndent.ts';
import { CSharpInactiveBranchDecorator } from './editor/csharpPreprocessorDecorator.ts';
import { registerAssetFeature } from './features/assetFeature.ts';
import { registerCSharpFeature } from './features/csharpFeature.ts';
import { registerEcosystemFeature } from './features/ecosystemFeature.ts';
import { registerShaderFeature, SHADER_EXT_GLOB, walkShaderFiles } from './features/shaderFeature.ts';
import { registerGitBlameCommands, RiderGitBlameProvider } from './git/riderGitBlameProvider.ts';
import type { MetaFileSyncManager } from './meta/metaFileSyncManager.ts';
import { invalidateCustomEditorCache } from './shader/shaderCustomEditorResolver.ts';
import type { ShaderExplorerProvider } from './shader/shaderExplorerView.ts';
import { invalidateShaderNameCache } from './shader/shaderFallbackResolver.ts';
import type {
  ShaderKeywordContextStatusBar,
  ShaderVariantCodeLensProvider,
} from './shader/shaderKeywordContextStatusBar.ts';
import { registerToggleRiderHighlightingCommand, RiderHighlightingManager } from './theme/riderHighlightingManager.ts';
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
  shaderExplorerProvider: ShaderExplorerProvider;
  riderHighlightingManager: RiderHighlightingManager;
  gitBlameProvider: RiderGitBlameProvider;
  autoIndentManager: CodeAutoIndentManager;
  dispose: () => void;
}

let activeApi: UnitySenseExtensionApi | undefined;
let fallbackDispose: (() => void) | undefined;

function setUnityProjectContextKey(enabled: boolean): void {
  if (typeof vscode.commands.executeCommand === 'function') {
    void vscode.commands.executeCommand('setContext', 'unitySense.isUnityProject', enabled);
  }
}

function getModuleDir(): string {
  if (typeof __dirname === 'string') return __dirname;
  return import.meta.url ? path.dirname(fileURLToPath(import.meta.url)) : process.cwd();
}

function loadUnityApiDatabase(extensionPath: string): UnityApiDatabase {
  const here = getModuleDir();
  const candidates = [
    path.join(extensionPath, 'resources', 'unity-api.json'),
    path.resolve(here, '..', 'resources', 'unity-api.json'),
    path.resolve(here, '..', '..', 'resources', 'unity-api.json'),
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      return JSON.parse(fs.readFileSync(candidate, 'utf8')) as UnityApiDatabase;
    } catch {
      // Try next candidate
    }
  }
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    types: [],
  };
}

function createDebouncer(delayMs: number, disposables: vscode.Disposable[]): (fn: () => void) => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  disposables.push(
    new vscode.Disposable(() => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    }),
  );
  return (fn: () => void) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      fn();
    }, delayMs);
  };
}

export async function activate(
  context: vscode.ExtensionContext,
  options: UnitySenseActivationOptions = {},
): Promise<UnitySenseExtensionApi | undefined> {
  const enableWatchers = options.enableWatchers ?? true;
  const configuredEditorPath = vscode.workspace
    .getConfiguration('unitySense')
    .get<string>('unityEditorPath', '');

  const contextManager = new UnityProjectContextManager({
    workspaceRoot: options.workspaceRoot,
    unityEditorPath:
      options.unityEditorPath !== undefined
        ? options.unityEditorPath
        : configuredEditorPath || undefined,
    enableWatchers,
  });

  const unityContext = await contextManager.initialize();
  if (!unityContext) {
    setUnityProjectContextKey(false);
    contextManager.dispose();
    const fallbackDisposables: vscode.Disposable[] = [];
    const riderHighlightingManager = new RiderHighlightingManager(context);
    await riderHighlightingManager.initialize();
    const gitBlameProvider = new RiderGitBlameProvider(undefined, context);
    const autoIndentManager = new CodeAutoIndentManager();
    const csharpInactiveDecorator = new CSharpInactiveBranchDecorator(
      vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '',
    );
    const wsFoldersListener =
      enableWatchers && typeof vscode.workspace.onDidChangeWorkspaceFolders === 'function'
        ? vscode.workspace.onDidChangeWorkspaceFolders(async () => {
            const probe = new UnityProjectContextManager({
              workspaceRoot: options.workspaceRoot,
              unityEditorPath: configuredEditorPath || undefined,
              enableWatchers: false,
            });
            const detected = await probe.initialize();
            probe.dispose();
            if (detected) {
              setUnityProjectContextKey(true);
              void vscode.window.showInformationMessage(
                '[UnitySense] Unity 프로젝트 폴더가 감지되었습니다. 전체 기능을 활성화하려면 창을 다시 로드(Reload Window)해 주세요.',
              );
            }
          })
        : undefined;
    fallbackDisposables.push(
      riderHighlightingManager,
      registerToggleRiderHighlightingCommand(riderHighlightingManager),
      gitBlameProvider,
      ...registerGitBlameCommands(gitBlameProvider),
      autoIndentManager,
      registerAutoIndentCommand(autoIndentManager),
      csharpInactiveDecorator,
      ...(wsFoldersListener ? [wsFoldersListener] : []),
    );
    let fallbackDisposed = false;
    const disposeFallback = () => {
      if (fallbackDisposed) return;
      fallbackDisposed = true;
      while (fallbackDisposables.length > 0) {
        try {
          fallbackDisposables.pop()?.dispose();
        } catch {
          // Ignore disposal errors
        }
      }
    };
    context.subscriptions.push({ dispose: disposeFallback });
    fallbackDispose = disposeFallback;
    return undefined;
  }

  setUnityProjectContextKey(true);
  if (options.cacheDir) {
    unityContext.cacheDir = path.resolve(options.cacheDir);
  }

  const settingsWatcher = new ProjectSettingsWatcher(unityContext, { enableWatchers });
  const initialCache = await settingsWatcher.start();

  const outputChannel = vscode.window.createOutputChannel?.('UnitySense');
  const shaderLiveOutputChannel = vscode.window.createOutputChannel?.('UnitySense Shader Live Profiler');

  const mainStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  mainStatusBar.command = 'unitySense.rebuildAssetIndex';
  const refreshMainStatusBar = (ctx: UnityProjectContext, cache: ProjectSettingsCache) => {
    mainStatusBar.text = `$(flame) [UnitySense] 활성 (Unity ${ctx.editorVersion} | 태그 ${cache.tags.length} · 레이어 ${cache.layers.length} · 씬 ${cache.buildScenes.length})`;
    mainStatusBar.tooltip = `[UnitySense] 프로젝트: ${ctx.projectRoot}\n에디터 경로: ${ctx.editorInstallPath ?? '미감지 (PackageCache 기반 동작)'}\n클릭하여 에셋 인덱스를 다시 구축합니다.`;
  };
  refreshMainStatusBar(unityContext, initialCache);
  mainStatusBar.show();

  outputChannel?.appendLine(
    `[UnitySense] 활성화 완료 (Unity ${unityContext.editorVersion}) | 루트: ${unityContext.projectRoot}`,
  );
  outputChannel?.appendLine(
    `[UnitySense] 설정 로드: 태그 ${initialCache.tags.length}개, 레이어 ${initialCache.layers.length}개, 빌드 씬 ${initialCache.buildScenes.length}개`,
  );

  const apiDatabase = loadUnityApiDatabase(context.extensionPath);
  const getActiveContext = () => contextManager.context ?? unityContext;

  const shaderFeature = registerShaderFeature({
    extensionContext: context,
    unityContext,
    getActiveContext,
    enableWatchers,
    outputChannel,
    shaderLiveOutputChannel,
    disableLspClient: options.disableLspClient,
  });

  const ecosystemFeature = await registerEcosystemFeature({
    extensionContext: context,
    projectRoot: unityContext.projectRoot,
    enableWatchers,
  });

  const csharpFeature = registerCSharpFeature({
    projectRoot: unityContext.projectRoot,
    editorVersion: unityContext.editorVersion,
    getEditorVersion: () => getActiveContext().editorVersion,
    apiDatabase,
    settingsWatcher,
    getShaderIndex: shaderFeature.getShaderIndex,
    getProjectShaderKeywords: shaderFeature.getProjectShaderKeywords,
    getUiToolkitElements: ecosystemFeature.getUiToolkitElements,
    enableWatchers,
  });

  const assetFeature = registerAssetFeature({
    projectRoot: unityContext.projectRoot,
    extensionPath: context.extensionPath,
    cacheDir: unityContext.cacheDir,
    eventCompletionProvider: csharpFeature.eventCompletionProvider,
    daemonTransportFactory: options.daemonTransportFactory,
    outputChannel,
    enableWatchers,
  });

  const disposables: vscode.Disposable[] = [
    ...(outputChannel ? [outputChannel] : []),
    ...(shaderLiveOutputChannel ? [shaderLiveOutputChannel] : []),
    mainStatusBar,
    contextManager,
    settingsWatcher,
    ...shaderFeature.disposables,
    ...ecosystemFeature.disposables,
    ...csharpFeature.disposables,
    ...assetFeature.disposables,
    contextManager.onDidChangeContext((nextCtx) => {
      if (!nextCtx) return;
      settingsWatcher.updateContext(nextCtx);
      shaderFeature.updateContext(nextCtx);
      refreshMainStatusBar(nextCtx, settingsWatcher.getCache());
    }),
    settingsWatcher.onDidUpdateCache((nextCache) => {
      refreshMainStatusBar(getActiveContext(), nextCache);
      for (const openDoc of vscode.workspace.textDocuments) {
        if (openDoc.languageId === 'csharp') {
          void csharpFeature.updateCSharpDiagnostics(openDoc);
        }
      }
    }),
    vscode.workspace.onDidOpenTextDocument((doc) => {
      shaderFeature.updateShaderDiagnostics(doc);
      void csharpFeature.updateCSharpDiagnostics(doc);
    }),
    vscode.workspace.onDidChangeTextDocument((e) => {
      shaderFeature.scheduleShaderDiagnostics(e.document);
    }),
  ];

  if (enableWatchers) {
    const debounceEco = createDebouncer(300, disposables);
    const debouncePkg = createDebouncer(300, disposables);
    const debounceShader = createDebouncer(300, disposables);
    const debounceCs = createDebouncer(300, disposables);
    const pendingShaderUris = new Set<string>();
    const pendingCsPaths = new Set<string>();

    for (const pat of [
      'Assets/**/*.{asmdef,asmref,uxml,uss}',
      'Assets/**/*.asmdef.meta',
      'Packages/**/*.{asmdef,asmref,uxml,uss}',
      'Packages/**/*.asmdef.meta',
    ]) {
      const uiAndAsmWatcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(unityContext.projectRoot, pat),
      );
      const onEco = () =>
        debounceEco(() => {
          sharedWorkspaceFileIndex.invalidate();
          ecosystemFeature.invalidateEcosystemCaches();
        });
      disposables.push(
        uiAndAsmWatcher,
        uiAndAsmWatcher.onDidChange(onEco),
        uiAndAsmWatcher.onDidCreate(onEco),
        uiAndAsmWatcher.onDidDelete(onEco),
      );
    }

    for (const pat of ['Packages/**/*', 'Library/PackageCache/*']) {
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(unityContext.projectRoot, pat),
      );
      const onPackageChanged = () =>
        debouncePkg(() => {
          sharedWorkspaceFileIndex.invalidate();
          shaderFeature.shaderGraph.getResolver().invalidateCache();
          invalidateCustomEditorCache(unityContext.projectRoot);
          invalidateShaderNameCache(unityContext.projectRoot);
          shaderFeature.invalidateCaches();
          shaderFeature.lspClient.invalidateFiles({ all: true, packages: true });
          shaderFeature.shaderExplorerProvider.refresh();
          ecosystemFeature.invalidateEcosystemCaches();
          for (const openDoc of vscode.workspace.textDocuments) {
            shaderFeature.updateShaderDiagnostics(openDoc);
          }
        });
      disposables.push(
        watcher,
        watcher.onDidChange(onPackageChanged),
        watcher.onDidCreate(onPackageChanged),
        watcher.onDidDelete(onPackageChanged),
      );
    }

    const shaderWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(unityContext.projectRoot, `Assets/${SHADER_EXT_GLOB}`),
    );
    const onShaderFilesChanged = (uri?: vscode.Uri) => {
      if (uri?.fsPath) pendingShaderUris.add(uri.fsPath);
      debounceShader(() => {
        sharedWorkspaceFileIndex.invalidate(path.join(getActiveContext().projectRoot, 'Assets'));
        const activeCtx = getActiveContext();
        const changedPaths = Array.from(pendingShaderUris);
        for (const p of changedPaths) {
          shaderFeature.shaderGraph.invalidateFile(p);
        }
        pendingShaderUris.clear();
        shaderFeature.shaderGraph.registerWorkspaceShaderFiles(
          walkShaderFiles(path.join(activeCtx.projectRoot, 'Assets')),
        );
        shaderFeature.lspClient.invalidateFiles({ paths: changedPaths });
        invalidateShaderNameCache(unityContext.projectRoot);
        shaderFeature.invalidateCaches();
        shaderFeature.shaderExplorerProvider.refresh();
        for (const openDoc of vscode.workspace.textDocuments) {
          shaderFeature.updateShaderDiagnostics(openDoc);
        }
      });
    };
    disposables.push(
      shaderWatcher,
      shaderWatcher.onDidChange(onShaderFilesChanged),
      shaderWatcher.onDidCreate(onShaderFilesChanged),
      shaderWatcher.onDidDelete(onShaderFilesChanged),
    );

    const csWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(unityContext.projectRoot, 'Assets/**/*.cs'),
    );
    const onCsChanged = (uri?: vscode.Uri) => {
      if (uri?.fsPath) pendingCsPaths.add(uri.fsPath);
      debounceCs(() => {
        csharpFeature.eventCompletionProvider.invalidateInheritanceCache();
        for (const p of pendingCsPaths) {
          invalidateCustomEditorCache(unityContext.projectRoot, p);
        }
        if (pendingCsPaths.size === 0) {
          invalidateCustomEditorCache(unityContext.projectRoot);
        }
        pendingCsPaths.clear();
        for (const openDoc of vscode.workspace.textDocuments) {
          shaderFeature.updateShaderDiagnostics(openDoc);
        }
      });
    };
    disposables.push(
      csWatcher,
      csWatcher.onDidChange(onCsChanged),
      csWatcher.onDidCreate(onCsChanged),
      csWatcher.onDidDelete(onCsChanged),
    );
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
    context: unityContext,
    contextManager,
    settingsWatcher,
    daemonClient: assetFeature.daemonClient,
    shaderGraph: shaderFeature.shaderGraph,
    shaderDefinitionProvider: shaderFeature.shaderDefinitionProvider,
    shaderCompletionProvider: shaderFeature.shaderCompletionProvider,
    shaderHoverProvider: shaderFeature.shaderHoverProvider,
    assetUsageCodeLensProvider: assetFeature.assetUsageCodeLensProvider,
    shaderVariantCodeLensProvider: shaderFeature.shaderVariantCodeLensProvider,
    stringCompletionProvider: csharpFeature.stringCompletionProvider,
    eventCompletionProvider: csharpFeature.eventCompletionProvider,
    metaSyncManager: assetFeature.metaSyncManager,
    shaderKeywordStatusBar: shaderFeature.shaderKeywordStatusBar,
    shaderExplorerProvider: shaderFeature.shaderExplorerProvider,
    riderHighlightingManager: ecosystemFeature.riderHighlightingManager,
    gitBlameProvider: ecosystemFeature.gitBlameProvider,
    autoIndentManager: ecosystemFeature.autoIndentManager,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      setUnityProjectContextKey(false);
      while (disposables.length > 0) {
        try {
          disposables.pop()?.dispose();
        } catch {
          // Ignore individual disposal failures during teardown
        }
      }
      if (activeApi === api) {
        activeApi = undefined;
      }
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
