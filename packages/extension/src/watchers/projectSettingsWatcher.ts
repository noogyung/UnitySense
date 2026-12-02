import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import type {
  AnimatorControllerIndex,
  ProjectSettingsCache,
  UnityProjectContext,
} from '../contracts/index.ts';
import {
  BUILTIN_UNITY_TAGS,
  type InputActionEntry,
  parseAnimatorControllerYaml,
  parseEditorBuildSettingsYaml,
  parseInputActionsJson,
  parseInputManagerYaml,
  parseTagManagerYaml,
  readMetaGuid,
  scanAssetsForSettings,
  scanResourcePathsOnly,
} from './unityProjectSettingsParser.ts';

export {
  type InputActionEntry,
  parseAnimatorControllerYaml,
  parseEditorBuildSettingsYaml,
  parseInputActionsJson,
  parseInputManagerYaml,
  parseTagManagerYaml,
};

export class ProjectSettingsWatcher implements vscode.Disposable {
  private context: UnityProjectContext;
  private cache: ProjectSettingsCache;
  private inputActions: InputActionEntry[] = [];
  private resourcePaths: string[] = [];
  private readonly enableWatchers: boolean;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly _onDidUpdateCache = new vscode.EventEmitter<ProjectSettingsCache>();
  public readonly onDidUpdateCache = this._onDidUpdateCache.event;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private resourceDebounceTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(context: UnityProjectContext, options: { enableWatchers?: boolean } = {}) {
    this.context = context;
    this.enableWatchers = options.enableWatchers ?? true;
    this.cache = {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      tags: [...BUILTIN_UNITY_TAGS],
      layers: [],
      sortingLayers: [],
      inputAxes: [],
      buildScenes: [],
      animatorControllers: [],
    };
  }

  public getCache(): ProjectSettingsCache {
    return this.cache;
  }

  public getInputActions(): readonly InputActionEntry[] {
    return this.inputActions;
  }

  public getResourcePaths(): readonly string[] {
    return this.resourcePaths;
  }

  public updateContext(newContext: UnityProjectContext): void {
    this.context = newContext;
    this.disposeWatchers();
    this.inputActions = [];
    this.resourcePaths = [];
    this.cache = {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      tags: [...BUILTIN_UNITY_TAGS],
      layers: [],
      sortingLayers: [],
      inputAxes: [],
      buildScenes: [],
      animatorControllers: [],
    };
    void this.rebuildCache().catch(() => {});
    if (this.enableWatchers) {
      this.setupWatchers();
    }
  }

  public async start(): Promise<ProjectSettingsCache> {
    const result = await this.rebuildCache();
    if (this.enableWatchers) {
      this.setupWatchers();
    }
    return result;
  }

  private safeReadFile(filePath: string): string | null {
    try {
      return fs.readFileSync(filePath, 'utf8');
    } catch {
      return null;
    }
  }

  public rebuildResourcePaths(): string[] {
    try {
      const paths = scanResourcePathsOnly(path.join(this.context.projectRoot, 'Assets'));
      this.resourcePaths = Array.from(new Set(paths));
    } catch {
      // Keep previous resourcePaths on scan failure
    }
    return this.resourcePaths;
  }

  public async rebuildCache(): Promise<ProjectSettingsCache> {
    const settingsDir = path.join(this.context.projectRoot, 'ProjectSettings');
    const tagPath = path.join(settingsDir, 'TagManager.asset');
    const inputPath = path.join(settingsDir, 'InputManager.asset');
    const buildPath = path.join(settingsDir, 'EditorBuildSettings.asset');

    let tags = [...BUILTIN_UNITY_TAGS];
    let layers: Array<{ index: number; name: string }> = [];
    let sortingLayers: Array<{ id: number; name: string }> = [];

    const tagContent = fs.existsSync(tagPath) ? this.safeReadFile(tagPath) : null;
    if (tagContent !== null) {
      const parsed = parseTagManagerYaml(tagContent);
      tags = parsed.tags;
      layers = parsed.layers;
      sortingLayers = parsed.sortingLayers;
    }

    const inputContent = fs.existsSync(inputPath) ? this.safeReadFile(inputPath) : null;
    const inputAxes = inputContent !== null ? parseInputManagerYaml(inputContent) : [];

    const buildContent = fs.existsSync(buildPath) ? this.safeReadFile(buildPath) : null;
    const buildScenes = buildContent !== null ? parseEditorBuildSettingsYaml(buildContent) : [];

    const scanned = scanAssetsForSettings(path.join(this.context.projectRoot, 'Assets'));
    const animatorControllers: AnimatorControllerIndex[] = [];
    for (const file of scanned.controllerFiles) {
      const content = this.safeReadFile(file);
      if (content === null) continue;
      const relPath = path.relative(this.context.projectRoot, file).replace(/\\/g, '/');
      const guid = readMetaGuid(file);
      animatorControllers.push(parseAnimatorControllerYaml(content, relPath, guid));
    }

    const inputActions: InputActionEntry[] = [];
    for (const file of scanned.inputActionFiles) {
      const content = this.safeReadFile(file);
      if (content === null) continue;
      const relPath = path.relative(this.context.projectRoot, file).replace(/\\/g, '/');
      inputActions.push(...parseInputActionsJson(content, relPath));
    }
    this.inputActions = inputActions;
    this.resourcePaths = Array.from(new Set(scanned.resourcePaths));

    this.cache = {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      tags,
      layers,
      sortingLayers,
      inputAxes,
      buildScenes,
      animatorControllers,
    };

    this._onDidUpdateCache.fire(this.cache);

    return this.cache;
  }

  private setupWatchers(): void {
    const fullReloadPatterns = [
      'ProjectSettings/TagManager.asset',
      'ProjectSettings/InputManager.asset',
      'ProjectSettings/EditorBuildSettings.asset',
      'Assets/**/*.controller',
      'Assets/**/*.inputactions',
    ];
    for (const pat of fullReloadPatterns) {
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(this.context.projectRoot, pat),
      );
      const trigger = () => {
        if (this.debounceTimer) clearTimeout(this.debounceTimer);
        this.debounceTimer = setTimeout(() => {
          this.debounceTimer = undefined;
          void this.rebuildCache().catch(() => {});
        }, 300);
      };
      this.disposables.push(
        watcher,
        watcher.onDidChange(trigger),
        watcher.onDidCreate(trigger),
        watcher.onDidDelete(trigger),
      );
    }

    const resourcesWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(this.context.projectRoot, 'Assets/**/Resources/**/*'),
    );
    const triggerResources = () => {
      if (this.resourceDebounceTimer) clearTimeout(this.resourceDebounceTimer);
      this.resourceDebounceTimer = setTimeout(() => {
        this.resourceDebounceTimer = undefined;
        this.rebuildResourcePaths();
      }, 300);
    };
    this.disposables.push(
      resourcesWatcher,
      resourcesWatcher.onDidChange(triggerResources),
      resourcesWatcher.onDidCreate(triggerResources),
      resourcesWatcher.onDidDelete(triggerResources),
    );
  }

  private disposeWatchers(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.resourceDebounceTimer) {
      clearTimeout(this.resourceDebounceTimer);
      this.resourceDebounceTimer = undefined;
    }
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }

  public dispose(): void {
    this.disposeWatchers();
    this._onDidUpdateCache.dispose();
  }
}
