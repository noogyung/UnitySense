import * as vscode from 'vscode';
import { GitBlameConfigReader } from './gitBlameConfig.ts';
import { GitBlameDecorationRenderer } from './gitBlameDecorations.ts';
import { DecoratedSpanTracker, isEmbeddedPeekEditor } from './gitBlameEditorUtils.ts';
import type { GitBlameLineInfo } from './gitBlameParser.ts';
import { defaultGitBlameRunner, GitBlameCache, type GitBlameRunner } from './gitBlameRunner.ts';

export type { GitBlameRunner };

interface LegacyWordWrapBackup {
  hadGlobal: boolean;
  previousGlobal?: string;
  languageBackups: Record<string, { hadValue: boolean; previousValue?: string }>;
}

interface VisibleRangesWindowApi {
  onDidChangeTextEditorVisibleRanges?: (
    cb: (e: { textEditor: vscode.TextEditor }) => void,
  ) => vscode.Disposable;
}

const LEGACY_WORD_WRAP_BACKUP_KEY = 'unitySense.gitBlame.wordWrapBackup.v1';

/** Coordinates Git Blame caching, configuration, VS Code editor events, and decoration rendering. */
export class RiderGitBlameProvider implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly config = new GitBlameConfigReader();
  private readonly cache: GitBlameCache;
  private readonly renderer: GitBlameDecorationRenderer;
  private readonly state?: vscode.Memento;
  private readonly editorAnnotateOverrides = new Map<string, boolean>();
  private readonly gutterGenerations = new WeakMap<vscode.TextEditor, number>();
  private readonly inlineGenerations = new WeakMap<vscode.TextEditor, number>();
  private readonly statusBarGenerations = new WeakMap<vscode.TextEditor, number>();
  private readonly spanTracker = new DecoratedSpanTracker();
  private readonly changeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private disposed = false;

  constructor(runner?: GitBlameRunner, context?: vscode.ExtensionContext) {
    const effectiveRunner: GitBlameRunner =
      runner ??
      ((filePath, unsavedContent) =>
        defaultGitBlameRunner(filePath, unsavedContent, this.config.getGitExecutablePath()));
    this.cache = new GitBlameCache(effectiveRunner);
    this.renderer = new GitBlameDecorationRenderer(this.config);
    this.state = context?.globalState;
    this.registerWorkspaceEvents();
    void this.restoreLegacyWordWrapBackupIfPresent()
      .then(() => this.refreshAllVisibleEditors())
      .catch(() => {});
  }

  private registerWorkspaceEvents(): void {
    const visibleRangesApi = vscode.window as unknown as VisibleRangesWindowApi;
    this.disposables.push(
      this.renderer,
      vscode.workspace.onDidSaveTextDocument((doc) => {
        const key = doc.uri.toString();
        this.clearChangeTimer(key);
        this.cache.invalidate(key);
        for (const ed of this.findVisibleEditors(key)) void this.refreshEditor(ed).catch(() => {});
      }),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.contentChanges.length === 0) return;
        const doc = e.document;
        if (doc.isUntitled || doc.uri.scheme !== 'file') return;
        if (!this.isAnnotated(doc.uri) && !this.config.isInlineCurrentLineEnabled()) return;
        const key = doc.uri.toString();
        this.clearChangeTimer(key);
        this.changeTimers.set(key, setTimeout(() => {
          this.changeTimers.delete(key);
          this.cache.invalidate(key);
          for (const ed of this.findVisibleEditors(key)) void this.refreshEditor(ed).catch(() => {});
        }, 300));
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        const key = doc.uri.toString();
        this.clearChangeTimer(key);
        this.editorAnnotateOverrides.delete(key);
        this.cache.markClosed(key);
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (editor) void this.refreshEditor(editor).catch(() => {});
        else this.renderer.hideStatusBar();
      }),
      vscode.window.onDidChangeVisibleTextEditors((editors) => {
        for (const ed of editors) void this.refreshEditor(ed).catch(() => {});
      }),
      ...(typeof visibleRangesApi.onDidChangeTextEditorVisibleRanges === 'function'
        ? [visibleRangesApi.onDidChangeTextEditorVisibleRanges((event) => {
            const ed = event.textEditor;
            if (isEmbeddedPeekEditor(ed)) {
              this.clearAllDecorations(ed);
              return;
            }
            if (this.isAnnotated(ed.document.uri) && this.spanTracker.needsRefresh(ed)) {
              void this.refreshEditor(ed).catch(() => {});
            }
          })]
        : []),
      vscode.window.onDidChangeTextEditorSelection((event) => {
        if (isEmbeddedPeekEditor(event.textEditor)) return;
        this.renderer.updateWrapSelectionHighlights(
          event.textEditor,
          this.isAnnotated(event.textEditor.document.uri),
        );
        if (this.config.isInlineCurrentLineEnabled()) {
          void this.renderInlineCurrentLine(event.textEditor).catch(() => {});
        } else if (this.config.isStatusBarEnabled()) {
          void this.updateStatusBarForEditor(event.textEditor).catch(() => {});
        }
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration('unitySense.gitBlame') && !e.affectsConfiguration('editor.wordWrap')) {
          return;
        }
        if (e.affectsConfiguration('unitySense.gitBlame.showGutterColumn')) {
          this.editorAnnotateOverrides.clear();
        }
        this.renderer.ensureWrapContinuationDecorationType();
        void this.refreshAllVisibleEditors().catch(() => {});
      }),
    );
  }

  private async restoreLegacyWordWrapBackupIfPresent(): Promise<void> {
    if (!this.state) return;
    const legacyBackup = this.state.get<LegacyWordWrapBackup>(LEGACY_WORD_WRAP_BACKUP_KEY);
    if (!legacyBackup) return;

    const editorCfg = vscode.workspace.getConfiguration('editor');
    await editorCfg.update(
      'wordWrap',
      legacyBackup.hadGlobal ? legacyBackup.previousGlobal : undefined,
      vscode.ConfigurationTarget.Global,
    );
    for (const [langId, entry] of Object.entries(legacyBackup.languageBackups ?? {})) {
      const langCfg = vscode.workspace.getConfiguration('editor', { languageId: langId });
      await langCfg.update(
        'wordWrap',
        entry.hadValue ? entry.previousValue : undefined,
        vscode.ConfigurationTarget.Global,
        true,
      );
    }
    await this.state.update(LEGACY_WORD_WRAP_BACKUP_KEY, undefined);
  }

  private clearChangeTimer(key: string): void {
    const existing = this.changeTimers.get(key);
    if (existing) {
      clearTimeout(existing);
      this.changeTimers.delete(key);
    }
  }

  private clearAllDecorations(editor: vscode.TextEditor): void {
    this.spanTracker.clear(editor);
    this.renderer.clearGutterDecorations(editor);
    this.renderer.clearInlineDecorations(editor);
    if (this.isActiveEditor(editor)) this.renderer.hideStatusBar();
  }

  public isFeatureEnabled(): boolean {
    return this.config.isFeatureEnabled();
  }

  public isAnnotated(uri: vscode.Uri): boolean {
    if (!this.config.isFeatureEnabled()) return false;
    const override = this.editorAnnotateOverrides.get(uri.toString());
    return override !== undefined ? override : this.config.isGutterColumnAlwaysEnabled();
  }

  public resolveTargetEditor(contextArg?: unknown): vscode.TextEditor | undefined {
    if (contextArg && typeof contextArg === 'object') {
      if ('document' in contextArg && contextArg.document) {
        return contextArg as vscode.TextEditor;
      }
      const candidateUri =
        'uri' in contextArg &&
        contextArg.uri &&
        typeof (contextArg.uri as vscode.Uri).toString === 'function'
          ? (contextArg.uri as vscode.Uri)
          : 'fsPath' in contextArg && typeof (contextArg as vscode.Uri).toString === 'function'
            ? (contextArg as vscode.Uri)
            : undefined;
      if (candidateUri) {
        const matched = this.findVisibleEditors(candidateUri.toString())[0];
        if (matched) return matched;
      }
    }
    return vscode.window.activeTextEditor;
  }

  public async toggleForEditor(
    editorOrContext: unknown = vscode.window.activeTextEditor,
  ): Promise<boolean> {
    const editor = this.resolveTargetEditor(editorOrContext);
    if (!editor || !this.config.isFeatureEnabled()) return false;
    const currentlyAnnotated = this.isAnnotated(editor.document.uri);
    const unityCfg = vscode.workspace.getConfiguration('unitySense');

    if (currentlyAnnotated) {
      this.editorAnnotateOverrides.clear();
      await unityCfg.update('gitBlame.showGutterColumn', false, vscode.ConfigurationTarget.Global);
      await this.refreshAllVisibleEditors();
      return false;
    }

    const blameMap = await this.loadBlameMap(editor.document);
    if (!blameMap || blameMap.size === 0) {
      void vscode.window.showInformationMessage(
        '[UnitySense] Git Blame 정보를 불러올 수 없습니다. (Git 저장소 외부이거나 아직 추적되지 않은 파일)',
      );
      return false;
    }

    this.editorAnnotateOverrides.clear();
    await unityCfg.update('gitBlame.showGutterColumn', true, vscode.ConfigurationTarget.Global);
    await this.refreshAllVisibleEditors();
    return true;
  }

  public async refreshAllVisibleEditors(): Promise<void> {
    if (this.disposed) return;
    const seen = new Set<vscode.TextEditor>();
    for (const editor of vscode.window.visibleTextEditors) {
      seen.add(editor);
      await this.refreshEditor(editor);
    }
    if (vscode.window.activeTextEditor && !seen.has(vscode.window.activeTextEditor)) {
      await this.refreshEditor(vscode.window.activeTextEditor);
    }
  }

  public async refreshEditor(editor: vscode.TextEditor): Promise<void> {
    if (this.disposed) return;
    const gutterGen = (this.gutterGenerations.get(editor) ?? 0) + 1;
    this.gutterGenerations.set(editor, gutterGen);
    const inlineGen = (this.inlineGenerations.get(editor) ?? 0) + 1;
    this.inlineGenerations.set(editor, inlineGen);

    if (isEmbeddedPeekEditor(editor)) {
      this.spanTracker.clear(editor);
      this.renderer.clearGutterDecorations(editor);
      this.renderer.clearInlineDecorations(editor);
      return;
    }

    if (!this.config.isFeatureEnabled()) {
      this.editorAnnotateOverrides.delete(editor.document.uri.toString());
      this.clearAllDecorations(editor);
      return;
    }

    const wantGutter = this.isAnnotated(editor.document.uri);
    const wantInline = this.config.isInlineCurrentLineEnabled();
    const wantStatusBar = this.config.isStatusBarEnabled() && this.isActiveEditor(editor);
    if (!wantGutter && !wantInline && !wantStatusBar) {
      this.clearAllDecorations(editor);
      return;
    }

    const blameMap = await this.loadBlameMap(editor.document);
    if (this.disposed) return;

    if (this.gutterGenerations.get(editor) === gutterGen) {
      if (blameMap && blameMap.size > 0 && wantGutter && this.isAnnotated(editor.document.uri)) {
        this.renderer.applyGutterDecorations(editor, blameMap);
        this.spanTracker.record(editor);
      } else {
        this.spanTracker.clear(editor);
        this.renderer.clearGutterDecorations(editor);
      }
    }

    if (this.inlineGenerations.get(editor) === inlineGen) {
      if (blameMap && blameMap.size > 0 && wantInline && this.config.isInlineCurrentLineEnabled()) {
        this.renderer.applyInlineCurrentLine(editor, blameMap, this.isAnnotated(editor.document.uri));
      } else {
        this.renderer.clearInlineDecorations(editor);
      }
    }

    if (this.isActiveEditor(editor)) {
      if (!blameMap || blameMap.size === 0 || !this.config.isStatusBarEnabled()) {
        this.renderer.hideStatusBar();
      } else {
        this.renderer.applyStatusBar(editor, blameMap);
      }
    }
  }

  public async showBlamePopup(
    editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor,
  ): Promise<void> {
    if (!editor) {
      void vscode.window.showInformationMessage('[UnitySense] 활성화된 편집기가 없습니다.');
      return;
    }
    const blameMap = await this.loadBlameMap(editor.document);
    await this.renderer.showBlamePopup(
      editor,
      blameMap,
      this.isAnnotated(editor.document.uri),
      () => this.toggleForEditor(editor),
    );
  }

  private isActiveEditor(editor: vscode.TextEditor): boolean {
    const active = vscode.window.activeTextEditor;
    return active === editor || active?.document?.uri.toString() === editor.document.uri.toString();
  }

  private async updateStatusBarForEditor(editor: vscode.TextEditor): Promise<void> {
    if (this.disposed) return;
    if (!this.config.isStatusBarEnabled() || !this.isActiveEditor(editor)) {
      if (this.isActiveEditor(editor)) this.renderer.hideStatusBar();
      return;
    }
    const gen = (this.statusBarGenerations.get(editor) ?? 0) + 1;
    this.statusBarGenerations.set(editor, gen);

    const blameMap = await this.loadBlameMap(editor.document);
    if (
      this.disposed ||
      this.statusBarGenerations.get(editor) !== gen ||
      !this.config.isStatusBarEnabled() ||
      !this.isActiveEditor(editor)
    ) {
      return;
    }
    if (!blameMap || blameMap.size === 0) {
      this.renderer.hideStatusBar();
    } else {
      this.renderer.applyStatusBar(editor, blameMap);
    }
  }

  private async renderInlineCurrentLine(editor: vscode.TextEditor): Promise<void> {
    if (this.disposed) return;
    if (!this.config.isInlineCurrentLineEnabled()) {
      this.renderer.clearInlineDecorations(editor);
      return;
    }
    const inlineGen = (this.inlineGenerations.get(editor) ?? 0) + 1;
    this.inlineGenerations.set(editor, inlineGen);

    const blameMap = await this.loadBlameMap(editor.document);
    if (
      this.disposed ||
      this.inlineGenerations.get(editor) !== inlineGen ||
      !this.config.isInlineCurrentLineEnabled()
    ) {
      return;
    }
    if (!blameMap || blameMap.size === 0) {
      this.renderer.clearInlineDecorations(editor);
      return;
    }
    this.renderer.applyInlineCurrentLine(editor, blameMap, this.isAnnotated(editor.document.uri));
    if (this.isActiveEditor(editor) && this.config.isStatusBarEnabled()) {
      this.renderer.applyStatusBar(editor, blameMap);
    }
  }

  private loadBlameMap(doc: vscode.TextDocument): Promise<Map<number, GitBlameLineInfo> | null> {
    if (doc.isUntitled || doc.uri.scheme !== 'file') return Promise.resolve(null);
    return this.cache.load({
      key: doc.uri.toString(),
      filePath: doc.uri.fsPath,
      isDirty: Boolean(doc.isDirty),
      docVersion: typeof doc.version === 'number' ? doc.version : 0,
      getText: () => doc.getText(),
    });
  }

  private findVisibleEditors(uriKey: string): vscode.TextEditor[] {
    const matches = vscode.window.visibleTextEditors.filter(
      (ed) => !isEmbeddedPeekEditor(ed) && ed.document.uri.toString() === uriKey,
    );
    if (
      matches.length === 0 &&
      vscode.window.activeTextEditor &&
      !isEmbeddedPeekEditor(vscode.window.activeTextEditor) &&
      vscode.window.activeTextEditor.document.uri.toString() === uriKey
    ) {
      return [vscode.window.activeTextEditor];
    }
    return matches;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const t of this.changeTimers.values()) clearTimeout(t);
    this.changeTimers.clear();
    this.editorAnnotateOverrides.clear();
    this.cache.dispose();
    while (this.disposables.length > 0) this.disposables.pop()?.dispose();
  }
}

export function registerGitBlameCommands(provider: RiderGitBlameProvider): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand('unitySense.toggleGitBlame', async (contextArg?: unknown) => {
      const target = provider.resolveTargetEditor(contextArg);
      const wasAnnotated = target ? provider.isAnnotated(target.document.uri) : false;
      const nextAnnotated = await provider.toggleForEditor(contextArg);
      if (target && wasAnnotated !== nextAnnotated) {
        void vscode.window.showInformationMessage(
          nextAnnotated
            ? '[UnitySense] Git Blame 좌측 주석 열(날짜·작성자)이 활성화되었습니다.'
            : '[UnitySense] Git Blame 좌측 주석 열이 비활성화되었습니다.',
        );
      }
      return nextAnnotated;
    }),
    vscode.commands.registerCommand('unitySense.copyBlameCommitHash', async (sha?: unknown) => {
      const value = typeof sha === 'string' ? sha.trim() : '';
      if (!value) return false;
      if (vscode.env?.clipboard?.writeText) await vscode.env.clipboard.writeText(value);
      void vscode.window.showInformationMessage(
        `[UnitySense] 커밋 해시를 복사했습니다: ${value.slice(0, 8)}`,
      );
      return true;
    }),
    vscode.commands.registerCommand('unitySense.showBlamePopup', async () => {
      await provider.showBlamePopup();
    }),
  ];
}
