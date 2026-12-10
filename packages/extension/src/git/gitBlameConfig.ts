import * as vscode from 'vscode';
import {
  DEFAULT_BLAME_AUTHOR_DISPLAY,
  DEFAULT_BLAME_COLUMN_FORMAT,
  DEFAULT_BLAME_COLUMN_WIDTH,
  DEFAULT_BLAME_DATE_FORMAT,
  DEFAULT_BLAME_INLINE_FORMAT,
  type GitBlameAuthorDisplay,
  type GitBlameDateFormat,
} from './gitBlameParser.ts';

export type GitBlameWrapContinuationMode = 'align' | 'native';

const SAFE_CSS_COLOR_RE =
  /^(?:#[0-9a-fA-F]{3,8}|(?:rgb|hsl)a?\(\s*\d{1,3}%?(?:\s*,\s*\d{1,3}%?){2}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|var\(--[a-zA-Z0-9-]+\)|[a-zA-Z]{3,24})$/i;

const VALID_AUTHOR_DISPLAYS = new Set<GitBlameAuthorDisplay>([
  'name',
  'email',
  'emailLocalPart',
  'nameAndEmail',
  'none',
]);

/** Validates a CSS color string against an allowlist of hex, rgb/rgba, transparent, or none. */
export function sanitizeCssColor(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  return SAFE_CSS_COLOR_RE.test(trimmed) ? trimmed : fallback;
}

/** Reads and sanitizes `unitySense.gitBlame.*` configuration settings from VS Code workspace config. */
export class GitBlameConfigReader {
  private getConfig(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration('unitySense');
  }

  public getGitExecutablePath(): string | undefined {
    try {
      return vscode.workspace.getConfiguration('git').get<string>('path');
    } catch {
      return undefined;
    }
  }

  public isFeatureEnabled(): boolean {
    return this.getConfig().get<boolean>('gitBlame.enabled', true);
  }

  public isGutterColumnAlwaysEnabled(): boolean {
    if (!this.isFeatureEnabled()) return false;
    return this.getConfig().get<boolean>('gitBlame.showGutterColumn', false);
  }

  public isStatusBarEnabled(): boolean {
    if (!this.isFeatureEnabled()) return false;
    return this.getConfig().get<boolean>('gitBlame.showStatusBar', true);
  }

  public isInlineCurrentLineEnabled(): boolean {
    if (!this.isFeatureEnabled()) return false;
    return this.getConfig().get<boolean>('gitBlame.inlineCurrentLine', false);
  }

  public shouldGroupConsecutiveCommits(): boolean {
    return this.getConfig().get<boolean>('gitBlame.groupConsecutiveCommits', false);
  }

  public showHeatStrip(): boolean {
    return this.getConfig().get<boolean>('gitBlame.showHeatStrip', true);
  }

  public getDateFormat(): GitBlameDateFormat {
    const raw = this.getConfig().get<string>('gitBlame.dateFormat', DEFAULT_BLAME_DATE_FORMAT);
    return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : DEFAULT_BLAME_DATE_FORMAT;
  }

  public getAuthorDisplay(): GitBlameAuthorDisplay {
    const raw = this.getConfig().get<string>(
      'gitBlame.authorDisplay',
      DEFAULT_BLAME_AUTHOR_DISPLAY,
    ) as GitBlameAuthorDisplay;
    return VALID_AUTHOR_DISPLAYS.has(raw) ? raw : DEFAULT_BLAME_AUTHOR_DISPLAY;
  }

  public getColumnFormat(): string {
    const raw = this.getConfig().get<string>('gitBlame.columnFormat', DEFAULT_BLAME_COLUMN_FORMAT);
    return typeof raw === 'string' && raw.length > 0 ? raw : DEFAULT_BLAME_COLUMN_FORMAT;
  }

  public getColumnWidth(): number {
    const raw = this.getConfig().get<number>('gitBlame.columnWidth', DEFAULT_BLAME_COLUMN_WIDTH);
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      return DEFAULT_BLAME_COLUMN_WIDTH;
    }
    return Math.max(6, Math.min(80, Math.round(raw)));
  }

  public getForegroundColor(): string {
    const raw = this.getConfig().get<string>('gitBlame.foregroundColor', '#CBD5E1');
    return typeof raw === 'string' ? sanitizeCssColor(raw, '#CBD5E1') : '#CBD5E1';
  }

  public getUncommittedForegroundColor(): string {
    const raw = this.getConfig().get<string>('gitBlame.uncommittedForegroundColor', '#E5C07B');
    return typeof raw === 'string' ? sanitizeCssColor(raw, '#E5C07B') : '#E5C07B';
  }

  public getCustomBackgroundColor(): string {
    const raw = this.getConfig().get<string>('gitBlame.backgroundColor', '');
    return typeof raw === 'string' ? sanitizeCssColor(raw, '') : '';
  }

  public getCustomAccentBarColor(): string {
    const raw = this.getConfig().get<string>('gitBlame.accentBarColor', '');
    return typeof raw === 'string' ? sanitizeCssColor(raw, '') : '';
  }

  public getInlineFormat(): string {
    const raw = this.getConfig().get<string>('gitBlame.inlineFormat', DEFAULT_BLAME_INLINE_FORMAT);
    return typeof raw === 'string' && raw.trim().length > 0 ? raw : DEFAULT_BLAME_INLINE_FORMAT;
  }

  public getInlineForegroundColor(): string {
    const raw = this.getConfig().get<string>(
      'gitBlame.inlineForegroundColor',
      'rgba(148, 163, 184, 0.65)',
    );
    return typeof raw === 'string'
      ? sanitizeCssColor(raw, 'rgba(148, 163, 184, 0.65)')
      : 'rgba(148, 163, 184, 0.65)';
  }

  /** Returns `'align'` (default, aligns wrapped Visual Row 2+ past blame column with seamless selection highlight) or `'native'` (zero CSS offset). */
  public getWrapContinuationMode(): GitBlameWrapContinuationMode {
    const raw = this.getConfig().get<string>('gitBlame.wrapContinuationMode', 'align');
    return raw === 'native' ? 'native' : 'align';
  }

  /** Returns true when VS Code `editor.wordWrap` is enabled (`!== 'off'`) for the given document. */
  public isWordWrapEnabled(document?: vscode.TextDocument): boolean {
    try {
      const editorCfg = vscode.workspace.getConfiguration('editor', document?.uri);
      const raw = editorCfg.get<string>('wordWrap', 'off');
      return typeof raw === 'string' && raw !== 'off';
    } catch {
      return false;
    }
  }
}
