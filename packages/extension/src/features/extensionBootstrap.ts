import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as vscode from 'vscode';
import type { ProjectSettingsCache, UnityApiDatabase, UnityProjectContext } from '../contracts/index.ts';
import { UnityProjectContextManager } from '../core/unityProjectContext.ts';
import { sharedWorkspaceFileIndex } from '../core/workspaceFileIndex.ts';
import { CodeAutoIndentManager, registerAutoIndentCommand } from '../editor/codeAutoIndent.ts';
import { CSharpInactiveBranchDecorator } from '../editor/csharpPreprocessorDecorator.ts';
import { registerGitBlameCommands, RiderGitBlameProvider } from '../git/riderGitBlameProvider.ts';
import { invalidateCustomEditorCache } from '../shader/shaderCustomEditorResolver.ts';
import { invalidateShaderNameCache } from '../shader/shaderFallbackResolver.ts';
import { registerToggleRiderHighlightingCommand, RiderHighlightingManager } from '../theme/riderHighlightingManager.ts';
import type { registerCSharpFeature } from './csharpFeature.ts';
import type { registerEcosystemFeature } from './ecosystemFeature.ts';
import { type registerShaderFeature, SHADER_EXT_GLOB, walkShaderFiles } from './shaderFeature.ts';

/** Updates the VS Code `unitySense.isUnityProject` context key. */
export function setUnityProjectContextKey(enabled: boolean): void {
  if (typeof vscode.commands.executeCommand === 'function') {
    void vscode.commands.executeCommand('setContext', 'unitySense.isUnityProject', enabled);
  }
}

function getModuleDir(): string {
  if (typeof __dirname === 'string') return __dirname;
  return import.meta.url ? path.dirname(fileURLToPath(import.meta.url)) : process.cwd();
}

/** Loads the bundled `resources/unity-api.json` database, falling back to an empty schema. */
export function loadUnityApiDatabase(extensionPath: string): UnityApiDatabase {
  const here = getModuleDir();
  const candidates = [
    path.join(extensionPath, 'resources', 'unity-api.json'),
    path.resolve(here, '..', 'resources', 'unity-api.json'),
    path.resolve(here, '..', '..', 'resources', 'unity-api.json'),
    path.resolve(here, '..', '..', '..', 'resources', 'unity-api.json'),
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

/** Creates a disposable debouncer that cancels pending timers on extension teardown. */
export function createDebouncer(delayMs: number, disposables: vscode.Disposable[]): (fn: () => void) => void {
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

/** Activates lightweight Rider/editor features when no Unity project is detected. */
export async function activateFallbackMode(params: {
  context: vscode.ExtensionContext;
  workspaceRoot?: string;
  configuredEditorPath: string;
  enableWatchers: boolean;
  onRegisterDispose: (disposeFn: () => void) => void;
}): Promise<void> {
  const { context, workspaceRoot, configuredEditorPath, enableWatchers, onRegisterDispose } = params;
  setUnityProjectContextKey(false);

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
            workspaceRoot,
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
  onRegisterDispose(disposeFallback);
}

/** Creates and initializes the primary UnitySense status bar item. */
export function createMainStatusBar(
  unityContext: UnityProjectContext,
  initialCache: ProjectSettingsCache,
): {
  statusBar: vscode.StatusBarItem;
  refresh: (ctx: UnityProjectContext, cache: ProjectSettingsCache) => void;
} {
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBar.command = 'unitySense.rebuildAssetIndex';
  const refresh = (ctx: UnityProjectContext, cache: ProjectSettingsCache) => {
    statusBar.text = `$(flame) [UnitySense] 활성 (Unity ${ctx.editorVersion} | 태그 ${cache.tags.length} · 레이어 ${cache.layers.length} · 씬 ${cache.buildScenes.length})`;
    statusBar.tooltip = `[UnitySense] 프로젝트: ${ctx.projectRoot}\n에디터 경로: ${ctx.editorInstallPath ?? '미감지 (PackageCache 기반 동작)'}\n클릭하여 에셋 인덱스를 다시 구축합니다.`;
  };
  refresh(unityContext, initialCache);
  statusBar.show();
  return { statusBar, refresh };
}

/** Registers workspace file system watchers for `.asmdef`, UXML/USS, packages, shaders, and C# files. */
export function registerWorkspaceWatchers(params: {
  unityContext: UnityProjectContext;
  getActiveContext: () => UnityProjectContext;
  shaderFeature: ReturnType<typeof registerShaderFeature>;
  ecosystemFeature: Awaited<ReturnType<typeof registerEcosystemFeature>>;
  csharpFeature: ReturnType<typeof registerCSharpFeature>;
  disposables: vscode.Disposable[];
}): void {
  const { unityContext, getActiveContext, shaderFeature, ecosystemFeature, csharpFeature, disposables } = params;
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
