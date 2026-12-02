import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import {
  computeHeatBackgroundColor,
  computeHeatStripColor,
  DEFAULT_BLAME_AUTHOR_DISPLAY,
  DEFAULT_BLAME_COLUMN_FORMAT,
  DEFAULT_BLAME_COLUMN_WIDTH,
  DEFAULT_BLAME_DATE_FORMAT,
  DEFAULT_BLAME_INLINE_FORMAT,
  formatBlameGutterColumnText,
  formatBlameInlineText,
  formatFullBlameDateTime,
  type GitBlameAuthorDisplay,
  type GitBlameDateFormat,
  type GitBlameLineInfo,
  parseGitBlamePorcelain,
} from './gitBlameParser.ts';

const execFileAsync = promisify(execFile);

export type GitBlameRunner = (filePath: string, unsavedContent?: string) => Promise<string | null>;

interface CachedBlameEntry {
  mtimeMs: number;
  docVersion: number;
  isDirty: boolean;
  linesByNumber: Map<number, GitBlameLineInfo>;
}

interface LegacyWordWrapBackup {
  hadGlobal: boolean;
  previousGlobal?: string;
  languageBackups: Record<string, { hadValue: boolean; previousValue?: string }>;
}

const LEGACY_WORD_WRAP_BACKUP_KEY = 'unitySense.gitBlame.wordWrapBackup.v1';
const GIT_BLAME_TIMEOUT_MS = 10_000;
const VISIBLE_RANGE_BUFFER_LINES = 50;
const SAFE_CSS_COLOR_RE =
  /^(?:#[0-9a-fA-F]{3,8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|transparent|none)$/i;

function sanitizeCssColor(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  return SAFE_CSS_COLOR_RE.test(trimmed) ? trimmed : fallback;
}
const VALID_AUTHOR_DISPLAYS = new Set<GitBlameAuthorDisplay>([
  'name',
  'email',
  'emailLocalPart',
  'nameAndEmail',
  'none',
]);

function resolveGitExecutable(): string {
  try {
    const configured = vscode.workspace.getConfiguration('git').get<string>('path');
    if (typeof configured === 'string' && configured.trim().length > 0) {
      return configured.trim();
    }
  } catch {
    // Ignore missing git configuration section
  }
  return 'git';
}

function runGitBlameWithStdin(
  gitBin: string,
  cwd: string,
  baseName: string,
  stdinContent: string,
): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: string | null) => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };

    try {
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const finish = (val: string | null) => {
        if (!settled) {
          settled = true;
          if (timeoutHandle) clearTimeout(timeoutHandle);
          resolve(val);
        }
      };

      const child = spawn(
        gitBin,
        ['blame', '--porcelain', '--contents', '-', '--', baseName],
        {
          cwd,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'ignore'],
        },
      );
      timeoutHandle = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // Ignore kill failure
        }
        finish(null);
      }, GIT_BLAME_TIMEOUT_MS);
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      const maxBytes = 16 * 1024 * 1024;

      child.stdout?.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes <= maxBytes) {
          chunks.push(chunk);
        }
      });
      child.on('error', () => finish(null));
      child.on('close', (code) => {
        if (code === 0 && chunks.length > 0) {
          finish(Buffer.concat(chunks).toString('utf8'));
        } else {
          finish(null);
        }
      });

      child.stdin?.on('error', () => {
        // Ignore broken pipe when file is untracked
      });
      child.stdin?.end(stdinContent, 'utf8');
    } catch {
      finish(null);
    }
  });
}

async function defaultGitBlameRunner(
  filePath: string,
  unsavedContent?: string,
): Promise<string | null> {
  const cwd = path.dirname(filePath);
  const baseName = path.basename(filePath);
  const gitBin = resolveGitExecutable();

  if (unsavedContent !== undefined) {
    return runGitBlameWithStdin(gitBin, cwd, baseName, unsavedContent);
  }

  try {
    const { stdout } = await execFileAsync(
      gitBin,
      ['blame', '--porcelain', '--', baseName],
      {
        cwd,
        maxBuffer: 16 * 1024 * 1024,
        timeout: GIT_BLAME_TIMEOUT_MS,
        windowsHide: true,
      },
    );
    return stdout;
  } catch {
    return null;
  }
}

function buildWrapContinuationCss(
  _columnWidth: number,
  _hideAccentBar: boolean,
  _customBgColor: string,
  _customAccentColor: string,
): string {
  return 'none';
}

export class RiderGitBlameProvider implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly runner: GitBlameRunner;
  private readonly state?: vscode.Memento;
  private readonly editorAnnotateOverrides = new Map<string, boolean>();
  private readonly cache = new Map<string, CachedBlameEntry>();
  private readonly pendingLoads = new Map<string, Promise<Map<number, GitBlameLineInfo> | null>>();
  private readonly closedDocs = new Set<string>();
  private readonly gutterGenerations = new WeakMap<vscode.TextEditor, number>();
  private readonly inlineGenerations = new WeakMap<vscode.TextEditor, number>();
  private readonly changeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly gutterDecorationType: vscode.TextEditorDecorationType;
  private readonly heatStripDecorationType: vscode.TextEditorDecorationType;
  private readonly firstCharMarkerDecorationType: vscode.TextEditorDecorationType;
  private wrapContinuationDecorationType: vscode.TextEditorDecorationType;
  private wrapContinuationSpecKey = '';
  private readonly inlineDecorationType: vscode.TextEditorDecorationType;
  private readonly statusBarItem: vscode.StatusBarItem | undefined;
  private readonly statusBarGenerations = new WeakMap<vscode.TextEditor, number>();
  private disposed = false;

  constructor(runner: GitBlameRunner = defaultGitBlameRunner, context?: vscode.ExtensionContext) {
    this.runner = runner;
    this.state = context?.globalState;
    if (typeof vscode.window.createStatusBarItem === 'function') {
      const align = vscode.StatusBarAlignment?.Right ?? 2;
      this.statusBarItem = vscode.window.createStatusBarItem(align, 90);
      this.statusBarItem.command = 'unitySense.showBlamePopup';
    }
    this.gutterDecorationType = vscode.window.createTextEditorDecorationType({
      before: {
        fontStyle: 'normal',
        fontWeight: 'normal',
        textDecoration: 'none; overflow: clip; white-space: pre; box-sizing: border-box;',
      },
    });
    this.heatStripDecorationType = vscode.window.createTextEditorDecorationType({
      before: {
        fontStyle: 'normal',
        fontWeight: 'normal',
        width: '1ch',
        margin: '0 12px 0 0',
        textDecoration: 'none; overflow: clip; white-space: pre; box-sizing: border-box;',
      },
    });
    this.firstCharMarkerDecorationType = vscode.window.createTextEditorDecorationType({
      textDecoration: 'none',
    });
    this.wrapContinuationDecorationType = this.createWrapContinuationType();
    this.inlineDecorationType = vscode.window.createTextEditorDecorationType({
      after: {
        fontStyle: 'italic',
        margin: '0 0 0 24px',
      },
    });

    this.disposables.push(
      this.gutterDecorationType,
      this.heatStripDecorationType,
      this.firstCharMarkerDecorationType,
      this.inlineDecorationType,
      ...(this.statusBarItem ? [this.statusBarItem] : []),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        const key = doc.uri.toString();
        this.clearChangeTimer(key);
        this.cache.delete(key);
        for (const editor of this.findVisibleEditors(key)) {
          void this.refreshEditor(editor).catch(() => {});
        }
      }),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.contentChanges.length === 0) return;
        const doc = e.document;
        if (doc.isUntitled || doc.uri.scheme !== 'file') return;
        const key = doc.uri.toString();
        if (!this.isAnnotated(doc.uri) && !this.isInlineCurrentLineEnabled()) {
          return;
        }
        this.clearChangeTimer(key);
        this.changeTimers.set(
          key,
          setTimeout(() => {
            this.changeTimers.delete(key);
            this.cache.delete(key);
            for (const editor of this.findVisibleEditors(key)) {
              void this.refreshEditor(editor).catch(() => {});
            }
          }, 300),
        );
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        const key = doc.uri.toString();
        this.closedDocs.add(key);
        this.clearChangeTimer(key);
        this.editorAnnotateOverrides.delete(key);
        this.cache.delete(key);
        for (const inFlightKey of this.pendingLoads.keys()) {
          if (inFlightKey.startsWith(`${key}|`)) {
            this.pendingLoads.delete(inFlightKey);
          }
        }
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (editor) {
          void this.refreshEditor(editor).catch(() => {});
        } else {
          this.statusBarItem?.hide();
        }
      }),
      vscode.window.onDidChangeVisibleTextEditors((editors) => {
        for (const ed of editors) {
          void this.refreshEditor(ed).catch(() => {});
        }
      }),
      ...(typeof (
        vscode.window as unknown as {
          onDidChangeTextEditorVisibleRanges?: (
            cb: (e: { textEditor: vscode.TextEditor }) => void,
          ) => vscode.Disposable;
        }
      ).onDidChangeTextEditorVisibleRanges === 'function'
        ? [
            (
              vscode.window as unknown as {
                onDidChangeTextEditorVisibleRanges: (
                  cb: (e: { textEditor: vscode.TextEditor }) => void,
                ) => vscode.Disposable;
              }
            ).onDidChangeTextEditorVisibleRanges((event) => {
              if (this.isAnnotated(event.textEditor.document.uri)) {
                void this.refreshEditor(event.textEditor).catch(() => {});
              }
            }),
          ]
        : []),
      vscode.window.onDidChangeTextEditorSelection((event) => {
        if (this.isInlineCurrentLineEnabled()) {
          void this.renderInlineCurrentLine(event.textEditor).catch(() => {});
        } else if (this.isStatusBarEnabled()) {
          void this.updateStatusBarForEditor(event.textEditor).catch(() => {});
        }
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('unitySense.gitBlame')) {
          if (e.affectsConfiguration('unitySense.gitBlame.showGutterColumn')) {
            this.editorAnnotateOverrides.clear();
          }
          this.ensureWrapContinuationDecorationType();
          void this.refreshAllVisibleEditors().catch(() => {});
        }
      }),
    );

    void this.restoreLegacyWordWrapBackupIfPresent()
      .then(() => this.refreshAllVisibleEditors())
      .catch(() => {});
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

  private computeWrapSpecKey(): {
    key: string;
    columnWidth: number;
    hideAccentBar: boolean;
    customBgColor: string;
    customAccentColor: string;
  } {
    const columnWidth = this.getColumnWidth();
    const customBgColor = this.getCustomBackgroundColor();
    const customAccentColor = this.getCustomAccentBarColor();
    const hideAccentBar =
      customAccentColor.toLowerCase() === 'none' ||
      customAccentColor.toLowerCase() === 'transparent';
    const key = `${columnWidth}|${hideAccentBar ? '1' : '0'}|${customBgColor}|${customAccentColor}`;
    return { key, columnWidth, hideAccentBar, customBgColor, customAccentColor };
  }

  private createWrapContinuationType(): vscode.TextEditorDecorationType {
    const spec = this.computeWrapSpecKey();
    this.wrapContinuationSpecKey = spec.key;
    return vscode.window.createTextEditorDecorationType({
      textDecoration: buildWrapContinuationCss(
        spec.columnWidth,
        spec.hideAccentBar,
        spec.customBgColor,
        spec.customAccentColor,
      ),
    });
  }

  private ensureWrapContinuationDecorationType(): void {
    const spec = this.computeWrapSpecKey();
    if (spec.key === this.wrapContinuationSpecKey) return;

    const prevType = this.wrapContinuationDecorationType;
    for (const editor of vscode.window.visibleTextEditors) {
      editor.setDecorations?.(prevType, []);
    }
    if (vscode.window.activeTextEditor) {
      vscode.window.activeTextEditor.setDecorations?.(prevType, []);
    }
    prevType.dispose();
    this.wrapContinuationDecorationType = this.createWrapContinuationType();
  }

  private clearChangeTimer(key: string): void {
    const existing = this.changeTimers.get(key);
    if (existing) {
      clearTimeout(existing);
      this.changeTimers.delete(key);
    }
  }

  public isFeatureEnabled(): boolean {
    return vscode.workspace.getConfiguration('unitySense').get<boolean>('gitBlame.enabled', true);
  }

  public isGutterColumnAlwaysEnabled(): boolean {
    if (!this.isFeatureEnabled()) return false;
    return vscode.workspace
      .getConfiguration('unitySense')
      .get<boolean>('gitBlame.showGutterColumn', false);
  }

  public isStatusBarEnabled(): boolean {
    if (!this.isFeatureEnabled()) return false;
    return vscode.workspace
      .getConfiguration('unitySense')
      .get<boolean>('gitBlame.showStatusBar', true);
  }

  public shouldGroupConsecutiveCommits(): boolean {
    return vscode.workspace
      .getConfiguration('unitySense')
      .get<boolean>('gitBlame.groupConsecutiveCommits', false);
  }

  public isInlineCurrentLineEnabled(): boolean {
    if (!this.isFeatureEnabled()) return false;
    return vscode.workspace
      .getConfiguration('unitySense')
      .get<boolean>('gitBlame.inlineCurrentLine', false);
  }

  public getDateFormat(): GitBlameDateFormat {
    const raw = vscode.workspace
      .getConfiguration('unitySense')
      .get<string>('gitBlame.dateFormat', DEFAULT_BLAME_DATE_FORMAT);
    return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : DEFAULT_BLAME_DATE_FORMAT;
  }

  public getAuthorDisplay(): GitBlameAuthorDisplay {
    const raw = vscode.workspace
      .getConfiguration('unitySense')
      .get<string>('gitBlame.authorDisplay', DEFAULT_BLAME_AUTHOR_DISPLAY) as GitBlameAuthorDisplay;
    return VALID_AUTHOR_DISPLAYS.has(raw) ? raw : DEFAULT_BLAME_AUTHOR_DISPLAY;
  }

  public getColumnFormat(): string {
    const raw = vscode.workspace
      .getConfiguration('unitySense')
      .get<string>('gitBlame.columnFormat', DEFAULT_BLAME_COLUMN_FORMAT);
    return typeof raw === 'string' && raw.length > 0 ? raw : DEFAULT_BLAME_COLUMN_FORMAT;
  }

  public getColumnWidth(): number {
    const raw = vscode.workspace
      .getConfiguration('unitySense')
      .get<number>('gitBlame.columnWidth', DEFAULT_BLAME_COLUMN_WIDTH);
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      return DEFAULT_BLAME_COLUMN_WIDTH;
    }
    return Math.max(6, Math.min(80, Math.round(raw)));
  }

  public getForegroundColor(): string {
    const raw = vscode.workspace
      .getConfiguration('unitySense')
      .get<string>('gitBlame.foregroundColor', '#CBD5E1');
    return typeof raw === 'string' ? sanitizeCssColor(raw, '#CBD5E1') : '#CBD5E1';
  }

  public getUncommittedForegroundColor(): string {
    const raw = vscode.workspace
      .getConfiguration('unitySense')
      .get<string>('gitBlame.uncommittedForegroundColor', '#E5C07B');
    return typeof raw === 'string' ? sanitizeCssColor(raw, '#E5C07B') : '#E5C07B';
  }

  public getCustomBackgroundColor(): string {
    const raw = vscode.workspace
      .getConfiguration('unitySense')
      .get<string>('gitBlame.backgroundColor', '');
    return typeof raw === 'string' ? sanitizeCssColor(raw, '') : '';
  }

  public getCustomAccentBarColor(): string {
    const raw = vscode.workspace
      .getConfiguration('unitySense')
      .get<string>('gitBlame.accentBarColor', '');
    return typeof raw === 'string' ? sanitizeCssColor(raw, '') : '';
  }

  public getInlineFormat(): string {
    const raw = vscode.workspace
      .getConfiguration('unitySense')
      .get<string>('gitBlame.inlineFormat', DEFAULT_BLAME_INLINE_FORMAT);
    return typeof raw === 'string' && raw.trim().length > 0 ? raw : DEFAULT_BLAME_INLINE_FORMAT;
  }

  public getInlineForegroundColor(): string {
    const raw = vscode.workspace
      .getConfiguration('unitySense')
      .get<string>('gitBlame.inlineForegroundColor', 'rgba(148, 163, 184, 0.65)');
    return typeof raw === 'string'
      ? sanitizeCssColor(raw, 'rgba(148, 163, 184, 0.65)')
      : 'rgba(148, 163, 184, 0.65)';
  }

  public showHeatStrip(): boolean {
    return vscode.workspace
      .getConfiguration('unitySense')
      .get<boolean>('gitBlame.showHeatStrip', true);
  }

  public isAnnotated(uri: vscode.Uri): boolean {
    if (!this.isFeatureEnabled()) return false;
    const key = uri.toString();
    const override = this.editorAnnotateOverrides.get(key);
    return override !== undefined ? override : this.isGutterColumnAlwaysEnabled();
  }

  public resolveTargetEditor(contextArg?: unknown): vscode.TextEditor | undefined {
    if (contextArg && typeof contextArg === 'object') {
      if ('document' in contextArg && contextArg.document) {
        return contextArg as vscode.TextEditor;
      }
      const candidateUri =
        'uri' in contextArg && contextArg.uri && typeof (contextArg.uri as vscode.Uri).toString === 'function'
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
    if (!editor || !this.isFeatureEnabled()) {
      return false;
    }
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

  private clearGutterDecorations(editor: vscode.TextEditor): void {
    editor.setDecorations?.(this.gutterDecorationType, []);
    editor.setDecorations?.(this.heatStripDecorationType, []);
    editor.setDecorations?.(this.firstCharMarkerDecorationType, []);
    editor.setDecorations?.(this.wrapContinuationDecorationType, []);
  }

  public async refreshEditor(editor: vscode.TextEditor): Promise<void> {
    if (this.disposed) return;
    const key = editor.document.uri.toString();
    const gutterGen = (this.gutterGenerations.get(editor) ?? 0) + 1;
    this.gutterGenerations.set(editor, gutterGen);
    const inlineGen = (this.inlineGenerations.get(editor) ?? 0) + 1;
    this.inlineGenerations.set(editor, inlineGen);

    if (!this.isFeatureEnabled()) {
      this.editorAnnotateOverrides.delete(key);
      this.clearGutterDecorations(editor);
      editor.setDecorations?.(this.inlineDecorationType, []);
      if (this.isActiveEditor(editor)) {
        this.statusBarItem?.hide();
      }
      return;
    }

    const wantGutter = this.isAnnotated(editor.document.uri);
    const wantInline = this.isInlineCurrentLineEnabled();
    const wantStatusBar = this.isStatusBarEnabled() && this.isActiveEditor(editor);
    if (!wantGutter && !wantInline && !wantStatusBar) {
      this.clearGutterDecorations(editor);
      editor.setDecorations?.(this.inlineDecorationType, []);
      if (this.isActiveEditor(editor)) {
        this.statusBarItem?.hide();
      }
      return;
    }

    const blameMap = await this.loadBlameMap(editor.document);
    if (this.disposed) {
      return;
    }

    if (this.gutterGenerations.get(editor) === gutterGen) {
      if (!blameMap || blameMap.size === 0) {
        this.clearGutterDecorations(editor);
      } else if (wantGutter && this.isAnnotated(editor.document.uri)) {
        this.ensureWrapContinuationDecorationType();
        this.applyGutterDecorations(editor, blameMap);
      } else {
        this.clearGutterDecorations(editor);
      }
    }

    if (this.inlineGenerations.get(editor) === inlineGen) {
      if (!blameMap || blameMap.size === 0) {
        editor.setDecorations?.(this.inlineDecorationType, []);
      } else if (wantInline && this.isInlineCurrentLineEnabled()) {
        this.applyInlineCurrentLine(editor, blameMap);
      } else {
        editor.setDecorations?.(this.inlineDecorationType, []);
      }
    }

    if (this.isActiveEditor(editor)) {
      if (!blameMap || blameMap.size === 0 || !this.isStatusBarEnabled()) {
        this.statusBarItem?.hide();
      } else {
        this.applyStatusBar(editor, blameMap);
      }
    }
  }

  private isActiveEditor(editor: vscode.TextEditor): boolean {
    const active = vscode.window.activeTextEditor;
    return active === editor || active?.document?.uri.toString() === editor.document.uri.toString();
  }

  private async updateStatusBarForEditor(editor: vscode.TextEditor): Promise<void> {
    if (this.disposed || !this.statusBarItem) return;
    if (!this.isStatusBarEnabled() || !this.isActiveEditor(editor)) {
      if (this.isActiveEditor(editor)) {
        this.statusBarItem.hide();
      }
      return;
    }
    const gen = (this.statusBarGenerations.get(editor) ?? 0) + 1;
    this.statusBarGenerations.set(editor, gen);

    const blameMap = await this.loadBlameMap(editor.document);
    if (
      this.disposed ||
      this.statusBarGenerations.get(editor) !== gen ||
      !this.isStatusBarEnabled() ||
      !this.isActiveEditor(editor)
    ) {
      return;
    }
    if (!blameMap || blameMap.size === 0) {
      this.statusBarItem.hide();
      return;
    }
    this.applyStatusBar(editor, blameMap);
  }

  private applyStatusBar(
    editor: vscode.TextEditor,
    blameMap: Map<number, GitBlameLineInfo>,
  ): void {
    if (!this.statusBarItem || !this.isStatusBarEnabled()) {
      this.statusBarItem?.hide();
      return;
    }
    const activeLine = editor.selection?.active?.line ?? 0;
    if (activeLine < 0 || activeLine >= editor.document.lineCount) {
      this.statusBarItem.hide();
      return;
    }
    const info = blameMap.get(activeLine + 1);
    if (!info) {
      this.statusBarItem.hide();
      return;
    }
    const compact = formatBlameInlineText(info, {
      dateFormat: this.getDateFormat(),
      authorDisplay: this.getAuthorDisplay(),
      inlineFormat: '${date} · ${author}',
    });
    if (!compact) {
      this.statusBarItem.hide();
      return;
    }
    this.statusBarItem.text = `$(git-commit) ${compact}`;
    this.statusBarItem.tooltip = this.buildHoverMarkdown(info);
    this.statusBarItem.show();
  }

  public async showBlamePopup(editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor): Promise<void> {
    if (!editor) {
      void vscode.window.showInformationMessage('[UnitySense] 활성화된 편집기가 없습니다.');
      return;
    }
    const blameMap = await this.loadBlameMap(editor.document);
    const activeLine = editor.selection?.active?.line ?? 0;
    const info = blameMap?.get(activeLine + 1);
    if (!info) {
      void vscode.window.showInformationMessage('[UnitySense] 현재 파일 또는 줄에 대한 Git Blame 정보가 없습니다.');
      return;
    }

    const authorPart = info.commit.isUncommitted
      ? 'Not Committed Yet'
      : info.commit.author || 'Unknown';
    const datePart = info.commit.isUncommitted
      ? '미커밋 변경'
      : formatFullBlameDateTime(info.commit.authorTime);
    const summaryText = info.commit.summary || '(커밋 메시지 없음)';
    const headerDesc = info.commit.isUncommitted
      ? `Line ${info.lineNumber} · 아직 커밋되지 않은 변경`
      : `Line ${info.lineNumber} · ${authorPart} · ${datePart} · ${info.commit.shortSha}`;

    interface BlamePopupItem extends vscode.QuickPickItem {
      action: 'noop' | 'copy' | 'toggleGutter';
    }
    const items: BlamePopupItem[] = [
      {
        label: `$(git-commit) ${summaryText}`,
        description: headerDesc,
        action: 'noop',
      },
      ...(!info.commit.isUncommitted && info.commit.sha
        ? [
            {
              label: `$(copy) 커밋 해시 복사 (${info.commit.shortSha})`,
              description: info.commit.sha,
              action: 'copy' as const,
            },
          ]
        : []),
      {
        label: this.isAnnotated(editor.document.uri)
          ? '$(eye-closed) 좌측 Git Blame 열 숨기기 (Annotate 끄기)'
          : '$(eye) 좌측 Git Blame 열 표시하기 (Annotate 켜기)',
        description: '필요할 때만 좌측 Annotate 열을 토글합니다',
        action: 'toggleGutter',
      },
    ];

    const picked = await vscode.window.showQuickPick(items, {
      title: `Git Blame — ${path.basename(editor.document.fileName)}:${info.lineNumber}`,
      placeHolder: headerDesc,
    });
    if (!picked) return;
    if (picked.action === 'copy') {
      await vscode.commands.executeCommand('unitySense.copyBlameCommitHash', info.commit.sha);
    } else if (picked.action === 'toggleGutter') {
      await this.toggleForEditor(editor);
    }
  }

  private async renderInlineCurrentLine(editor: vscode.TextEditor): Promise<void> {
    if (this.disposed) return;
    if (!this.isInlineCurrentLineEnabled()) {
      editor.setDecorations?.(this.inlineDecorationType, []);
      return;
    }
    const inlineGen = (this.inlineGenerations.get(editor) ?? 0) + 1;
    this.inlineGenerations.set(editor, inlineGen);

    const blameMap = await this.loadBlameMap(editor.document);
    if (this.disposed || this.inlineGenerations.get(editor) !== inlineGen || !this.isInlineCurrentLineEnabled()) {
      return;
    }
    if (!blameMap || blameMap.size === 0) {
      editor.setDecorations?.(this.inlineDecorationType, []);
      return;
    }

    this.applyInlineCurrentLine(editor, blameMap);
    if (this.isActiveEditor(editor) && this.isStatusBarEnabled()) {
      this.applyStatusBar(editor, blameMap);
    }
  }

  private applyInlineCurrentLine(
    editor: vscode.TextEditor,
    blameMap: Map<number, GitBlameLineInfo>,
  ): void {
    const activeLine = editor.selection?.active?.line ?? 0;
    if (activeLine < 0 || activeLine >= editor.document.lineCount) {
      editor.setDecorations?.(this.inlineDecorationType, []);
      return;
    }
    const info = blameMap.get(activeLine + 1);
    if (!info) {
      editor.setDecorations?.(this.inlineDecorationType, []);
      return;
    }

    const contentText = formatBlameInlineText(info, {
      dateFormat: this.getDateFormat(),
      authorDisplay: this.getAuthorDisplay(),
      inlineFormat: this.getInlineFormat(),
    });
    if (!contentText) {
      editor.setDecorations?.(this.inlineDecorationType, []);
      return;
    }

    const lineLen = editor.document.lineAt(activeLine).text.length;
    const range = new vscode.Range(activeLine, lineLen, activeLine, lineLen);
    const gutterAlsoOnSamePos = this.isAnnotated(editor.document.uri) && lineLen === 0;
    const decoration: vscode.DecorationOptions = {
      range,
      ...(gutterAlsoOnSamePos ? {} : { hoverMessage: this.buildHoverMarkdown(info) }),
      renderOptions: {
        after: {
          contentText,
          color: this.getInlineForegroundColor(),
        },
      },
    };
    editor.setDecorations?.(this.inlineDecorationType, [decoration]);
  }

  private applyGutterDecorations(
    editor: vscode.TextEditor,
    blameMap: Map<number, GitBlameLineInfo>,
  ): void {
    const dateFormat = this.getDateFormat();
    const authorDisplay = this.getAuthorDisplay();
    const columnFormat = this.getColumnFormat();
    const columnWidth = this.getColumnWidth();
    const fgColor = this.getForegroundColor();
    const uncommittedFgColor = this.getUncommittedForegroundColor();
    const customBgColor = this.getCustomBackgroundColor();
    const customAccentColor = this.getCustomAccentBarColor();
    const hideAccentBar =
      customAccentColor.toLowerCase() === 'none' ||
      customAccentColor.toLowerCase() === 'transparent';
    const useHeatStrip = this.showHeatStrip();
    const groupConsecutive = this.shouldGroupConsecutiveCommits();
    const nowMs = Date.now();
    const columnDecorations: vscode.DecorationOptions[] = [];
    const stripDecorations: vscode.DecorationOptions[] = [];
    const firstCharRanges: vscode.Range[] = [];
    const wrapContinuationRanges: vscode.Range[] = [];

    const visibleRanges = Array.isArray(editor.visibleRanges) ? editor.visibleRanges : [];
    const lineRanges: Array<{ start: number; end: number }> =
      visibleRanges.length > 0
        ? visibleRanges.map((vr) => ({
            start: Math.max(0, vr.start.line - VISIBLE_RANGE_BUFFER_LINES),
            end: Math.min(editor.document.lineCount - 1, vr.end.line + VISIBLE_RANGE_BUFFER_LINES),
          }))
        : [{ start: 0, end: editor.document.lineCount - 1 }];

    const visitedLines = new Set<number>();
    for (const span of lineRanges) {
      for (let lineIdx = span.start; lineIdx <= span.end; lineIdx++) {
        if (visitedLines.has(lineIdx)) continue;
        visitedLines.add(lineIdx);
        const info = blameMap.get(lineIdx + 1);
        if (!info) continue;

      const text = formatBlameGutterColumnText(info, {
        dateFormat,
        authorDisplay,
        columnFormat,
        columnWidth,
        groupConsecutiveCommits: groupConsecutive,
        nowMs,
      });

      const heatColor = customAccentColor
        ? customAccentColor
        : useHeatStrip
          ? computeHeatStripColor(info.commit.authorTime, info.commit.isUncommitted, nowMs)
          : 'rgba(148, 163, 184, 0.25)';

      const bgColor = customBgColor
        ? customBgColor
        : useHeatStrip
          ? computeHeatBackgroundColor(info.commit.authorTime, info.commit.isUncommitted, nowMs)
          : 'rgba(148, 163, 184, 0.06)';

      const colWidthCss = `${columnWidth + 2}ch`;
      const range = new vscode.Range(lineIdx, 0, lineIdx, 0);
      columnDecorations.push({
        range,
        hoverMessage: this.buildHoverMarkdown(info),
        renderOptions: {
          before: {
            contentText: `\u00a0${text}\u00a0`,
            width: colWidthCss,
            color: info.commit.isUncommitted ? uncommittedFgColor : fgColor,
            backgroundColor: bgColor,
            fontStyle: 'normal',
            fontWeight: 'normal',
            ...(hideAccentBar ? { margin: '0 12px 0 0' } : {}),
          },
        },
      });

      if (!hideAccentBar) {
        stripDecorations.push({
          range,
          renderOptions: {
            before: {
              contentText: '▎',
              width: '1ch',
              color: heatColor,
              backgroundColor: bgColor,
              margin: '0 12px 0 0',
              fontStyle: 'normal',
              fontWeight: 'normal',
            },
          },
        });
      }

      const lineLen = editor.document.lineAt(lineIdx).text.length;
      if (lineLen >= 2) {
        firstCharRanges.push(new vscode.Range(lineIdx, 0, lineIdx, 1));
        wrapContinuationRanges.push(new vscode.Range(lineIdx, 1, lineIdx, lineLen));
      }
      }
    }

    editor.setDecorations?.(this.gutterDecorationType, columnDecorations);
    editor.setDecorations?.(this.heatStripDecorationType, stripDecorations);
    editor.setDecorations?.(this.firstCharMarkerDecorationType, firstCharRanges);
    editor.setDecorations?.(this.wrapContinuationDecorationType, wrapContinuationRanges);
  }

  private buildHoverMarkdown(info: GitBlameLineInfo): vscode.MarkdownString {
    const md = new vscode.MarkdownString('', true);
    md.isTrusted = true;
    md.supportThemeIcons = true;

    if (info.commit.isUncommitted) {
      md.appendMarkdown('**미커밋 변경 사항** (`Not Committed Yet`)');
      return md;
    }

    const dateStr = formatFullBlameDateTime(info.commit.authorTime);
    const copyArgs = encodeURIComponent(JSON.stringify([info.commit.sha]));
    const emailPart = info.commit.authorMail ? ` \`<${info.commit.authorMail}>\`` : '';
    md.appendMarkdown(
      `\`${info.commit.shortSha}\` — **${info.commit.author}**${emailPart} (${dateStr})\n\n`,
    );
    if (info.commit.summary) {
      md.appendMarkdown(`${info.commit.summary}\n\n`);
    }
    md.appendMarkdown(
      `[커밋 해시 복사 (GitFork 검색용)](command:unitySense.copyBlameCommitHash?${copyArgs})`,
    );
    return md;
  }

  private async loadBlameMap(doc: vscode.TextDocument): Promise<Map<number, GitBlameLineInfo> | null> {
    if (doc.isUntitled || doc.uri.scheme !== 'file') {
      return null;
    }

    const filePath = doc.uri.fsPath;
    let mtimeMs = 0;
    try {
      mtimeMs = (await fs.promises.stat(filePath)).mtimeMs;
    } catch {
      return null;
    }

    const isDirty = Boolean(doc.isDirty);
    const docVersion = typeof doc.version === 'number' ? doc.version : 0;
    const key = doc.uri.toString();
    this.closedDocs.delete(key);
    const cached = this.cache.get(key);
    if (
      cached &&
      cached.mtimeMs === mtimeMs &&
      cached.isDirty === isDirty &&
      (!isDirty || cached.docVersion === docVersion)
    ) {
      return cached.linesByNumber;
    }

    const inFlightKey = `${key}|${mtimeMs}|${isDirty ? docVersion : 'clean'}`;
    const existingLoad = this.pendingLoads.get(inFlightKey);
    if (existingLoad) {
      return existingLoad;
    }

    const loadPromise = (async (): Promise<Map<number, GitBlameLineInfo> | null> => {
      const output = await this.runner(filePath, isDirty ? doc.getText() : undefined);
      if (!output || this.disposed || this.closedDocs.has(key)) {
        return null;
      }

      const parsed = parseGitBlamePorcelain(output);
      const linesByNumber = new Map<number, GitBlameLineInfo>();
      for (const item of parsed) {
        linesByNumber.set(item.lineNumber, item);
      }

      if (!this.disposed && !this.closedDocs.has(key)) {
        this.cache.set(key, { mtimeMs, docVersion, isDirty, linesByNumber });
      }
      return linesByNumber;
    })().finally(() => {
      this.pendingLoads.delete(inFlightKey);
    });

    this.pendingLoads.set(inFlightKey, loadPromise);
    return loadPromise;
  }

  private findVisibleEditors(uriKey: string): vscode.TextEditor[] {
    const matches = vscode.window.visibleTextEditors.filter(
      (ed) => ed.document.uri.toString() === uriKey,
    );
    if (
      matches.length === 0 &&
      vscode.window.activeTextEditor &&
      vscode.window.activeTextEditor.document.uri.toString() === uriKey
    ) {
      return [vscode.window.activeTextEditor];
    }
    return matches;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const t of this.changeTimers.values()) {
      clearTimeout(t);
    }
    this.changeTimers.clear();
    for (const editor of vscode.window.visibleTextEditors) {
      this.clearGutterDecorations(editor);
      editor.setDecorations?.(this.inlineDecorationType, []);
    }
    if (vscode.window.activeTextEditor) {
      this.clearGutterDecorations(vscode.window.activeTextEditor);
      vscode.window.activeTextEditor.setDecorations?.(this.inlineDecorationType, []);
    }
    this.wrapContinuationDecorationType.dispose();
    this.editorAnnotateOverrides.clear();
    this.cache.clear();
    this.pendingLoads.clear();
    this.closedDocs.clear();
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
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
      if (vscode.env?.clipboard?.writeText) {
        await vscode.env.clipboard.writeText(value);
      }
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
