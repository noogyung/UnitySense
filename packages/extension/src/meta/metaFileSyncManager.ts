import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { normalizePathKey } from '../../../shader-lsp/src/vfs/virtualPathResolver.ts';
import { isUnityEditorRunning } from '../editor/unityEditorIntegration.ts';
import {
  buildMetaContent,
  collectMissingMetaTargetPaths,
  collectParentDirectoryMetaPaths,
  findOrphanMetaPaths,
  generateUnityGuid,
  isEligibleUnityPath,
  SAFE_CREATE_META_EXTENSIONS,
} from './unityMetaGenerator.ts';

export interface MetaFileSyncOptions {
  projectRoot: string;
}

export class MetaFileSyncManager implements vscode.Disposable {
  private readonly projectRoot: string;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly pendingCreateTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(options: MetaFileSyncOptions) {
    this.projectRoot = path.resolve(options.projectRoot);
    this.disposables.push(
      vscode.workspace.onWillRenameFiles((e) => this.handleWillRenameFiles(e)),
      vscode.workspace.onWillDeleteFiles((e) => this.handleWillDeleteFiles(e)),
      vscode.workspace.onDidCreateFiles((e) => {
        // Yield (2500ms when Unity Editor is running, 150ms otherwise) so Unity's importer can emit `.meta` first
        const delayMs = isUnityEditorRunning(this.projectRoot) ? 2500 : 150;
        const timer = setTimeout(() => {
          this.pendingCreateTimers.delete(timer);
          void this.handleDidCreateFiles(e.files).catch(() => {});
        }, delayMs);
        this.pendingCreateTimers.add(timer);
      }),
    );
    const workspaceWithRename = vscode.workspace as unknown as {
      onDidRenameFiles?: (
        listener: (e: { files: ReadonlyArray<{ oldUri: vscode.Uri; newUri: vscode.Uri }> }) => unknown,
      ) => vscode.Disposable;
    };
    if (typeof workspaceWithRename.onDidRenameFiles === 'function') {
      this.disposables.push(
        workspaceWithRename.onDidRenameFiles((e) => {
          const delayMs = isUnityEditorRunning(this.projectRoot) ? 2500 : 150;
          const timer = setTimeout(() => {
            this.pendingCreateTimers.delete(timer);
            void this.handleDidRenameFiles(e.files).catch(() => {});
          }, delayMs);
          this.pendingCreateTimers.add(timer);
        }),
      );
    }
  }

  public isEnabled(): boolean {
    return vscode.workspace.getConfiguration('unitySense').get<boolean>('metaSync.enabled', true);
  }

  public isEligibleUnityPath(targetPath: string): boolean {
    return isEligibleUnityPath(this.projectRoot, targetPath);
  }

  public handleWillRenameFiles(event: vscode.FileWillRenameEvent): void {
    if (!this.isEnabled()) {
      return;
    }

    const movedOldKeys = new Set(event.files.map((e) => normalizePathKey(e.oldUri.fsPath)));
    const edit = new vscode.WorkspaceEdit();
    for (const entry of event.files) {
      const oldEligible = this.isEligibleUnityPath(entry.oldUri.fsPath);
      const newEligible = this.isEligibleUnityPath(entry.newUri.fsPath);
      if (!oldEligible && !newEligible) {
        // Quadrant 4: Outside -> Outside
        continue;
      }

      const oldMetaPath = `${entry.oldUri.fsPath}.meta`;
      const newMetaPath = `${entry.newUri.fsPath}.meta`;
      if (movedOldKeys.has(normalizePathKey(oldMetaPath))) {
        // User explicitly selected the .meta alongside the asset; skip duplicate op
        continue;
      }
      if (!fs.existsSync(oldMetaPath)) {
        continue;
      }

      if (oldEligible && newEligible) {
        // Quadrant 1: Assets/Packages -> Assets/Packages
        edit.renameFile(vscode.Uri.file(oldMetaPath), vscode.Uri.file(newMetaPath), {
          overwrite: true,
        });
      } else if (oldEligible && !newEligible) {
        // Quadrant 2: Assets/Packages -> Outside (delete orphan .meta)
        edit.deleteFile(vscode.Uri.file(oldMetaPath), {
          ignoreIfNotExists: true,
        });
      } else {
        // Quadrant 3: Outside -> Assets/Packages with pre-existing peer .meta
        edit.renameFile(vscode.Uri.file(oldMetaPath), vscode.Uri.file(newMetaPath), {
          overwrite: true,
        });
      }
    }

    if (edit.size > 0) {
      event.waitUntil(Promise.resolve(edit));
    }
  }

  public async handleDidRenameFiles(
    files: ReadonlyArray<{ oldUri: vscode.Uri; newUri: vscode.Uri }>,
  ): Promise<string[]> {
    if (!this.isEnabled()) {
      return [];
    }

    const created: string[] = [];
    for (const entry of files) {
      const oldEligible = this.isEligibleUnityPath(entry.oldUri.fsPath);
      const newEligible = this.isEligibleUnityPath(entry.newUri.fsPath);
      if (!newEligible) {
        continue;
      }

      // Ensure parent directory .meta files exist for newly entered directories
      created.push(...(await this.ensureParentDirectoryMetas(entry.newUri.fsPath)));

      if (!oldEligible) {
        // Quadrant 3: Outside -> Assets/Packages (generate missing .meta for asset/folder & children)
        created.push(...(await this.createMissingMetaRecursively(entry.newUri.fsPath)));
      }
    }
    return created;
  }

  private async ensureParentDirectoryMetas(assetPath: string): Promise<string[]> {
    const ancestors = collectParentDirectoryMetaPaths(assetPath, this.projectRoot);
    return this.createMetaFilesInternal(ancestors.map((dir) => vscode.Uri.file(dir)));
  }

  private async createMissingMetaRecursively(entryPath: string): Promise<string[]> {
    const targets = collectMissingMetaTargetPaths(entryPath, this.projectRoot);
    return this.createMetaFilesInternal(targets.map((target) => vscode.Uri.file(target)));
  }

  public handleWillDeleteFiles(event: vscode.FileWillDeleteEvent): void {
    if (!this.isEnabled()) {
      return;
    }

    const edit = new vscode.WorkspaceEdit();
    for (const uri of event.files) {
      if (!this.isEligibleUnityPath(uri.fsPath)) {
        continue;
      }

      const metaPath = `${uri.fsPath}.meta`;
      if (fs.existsSync(metaPath)) {
        edit.deleteFile(vscode.Uri.file(metaPath), {
          ignoreIfNotExists: true,
        });
      }
    }

    if (edit.size > 0) {
      event.waitUntil(Promise.resolve(edit));
    }
  }

  public async handleDidCreateFiles(files: readonly vscode.Uri[]): Promise<string[]> {
    if (!this.isEnabled()) {
      return [];
    }

    for (const uri of files) {
      if (this.isEligibleUnityPath(uri.fsPath)) {
        await this.ensureParentDirectoryMetas(uri.fsPath);
      }
    }

    return this.createMetaFilesInternal(files);
  }

  private async createMetaFilesInternal(files: readonly vscode.Uri[]): Promise<string[]> {
    if (!this.isEnabled()) {
      return [];
    }

    const createdMetaPaths: string[] = [];
    for (const uri of files) {
      if (!this.isEligibleUnityPath(uri.fsPath)) {
        continue;
      }

      const metaPath = `${uri.fsPath}.meta`;
      if (fs.existsSync(metaPath)) {
        continue;
      }

      let isDirectory = false;
      try {
        isDirectory = fs.statSync(uri.fsPath).isDirectory();
      } catch {
        continue;
      }

      if (!isDirectory) {
        const ext = path.extname(uri.fsPath).toLowerCase();
        if (!SAFE_CREATE_META_EXTENSIONS.has(ext)) {
          // Complex binary/serialized assets (.fbx, .mat, .prefab, .unity, .png, .wav, .dll, etc.)
          // must have their importer .meta authored by Unity Editor to avoid DefaultImporter/GUID mismatch.
          continue;
        }
      }

      const guid = MetaFileSyncManager.generateUnityGuid();
      const content = MetaFileSyncManager.buildMetaContent(uri.fsPath, guid, isDirectory);

      try {
        await fs.promises.writeFile(metaPath, content, { encoding: 'utf8', flag: 'wx' });
        createdMetaPaths.push(metaPath);
      } catch {
        // Ignore EEXIST or transient FS lock errors without aborting remaining files in batch
      }
    }

    return createdMetaPaths;
  }

  public async cleanOrphanMetaFiles(): Promise<string[]> {
    const removed: string[] = [];
    const orphans = findOrphanMetaPaths(this.projectRoot);
    const wsFs = (
      vscode.workspace as unknown as {
        fs?: { delete?: (uri: vscode.Uri, opts?: { useTrash?: boolean }) => Promise<void> };
      }
    ).fs;

    for (const full of orphans) {
      try {
        if (typeof wsFs?.delete === 'function') {
          await wsFs.delete(vscode.Uri.file(full), { useTrash: true });
        } else {
          await fs.promises.unlink(full);
        }
        removed.push(full);
      } catch {
        try {
          await fs.promises.unlink(full);
          removed.push(full);
        } catch {
          // Ignore unlink errors
        }
      }
    }

    return removed;
  }

  public static generateUnityGuid(): string {
    return generateUnityGuid();
  }

  public static buildMetaContent(assetPath: string, guid: string, isDirectory: boolean): string {
    return buildMetaContent(assetPath, guid, isDirectory);
  }

  public dispose(): void {
    for (const timer of this.pendingCreateTimers) {
      clearTimeout(timer);
    }
    this.pendingCreateTimers.clear();
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }
}
