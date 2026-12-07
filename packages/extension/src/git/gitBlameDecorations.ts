import path from 'node:path';
import * as vscode from 'vscode';
import type { GitBlameConfigReader } from './gitBlameConfig.ts';
import { buildWrapContinuationCss } from './gitBlameFormatter.ts';
import {
  computeHeatBackgroundColor,
  computeHeatStripColor,
  formatBlameGutterColumnText,
  formatBlameInlineText,
  formatFullBlameDateTime,
  type GitBlameLineInfo,
} from './gitBlameParser.ts';

const VISIBLE_RANGE_BUFFER_LINES = 50;

/** Renders Git Blame gutter columns, heat strips, inline current-line hints, hovers, status bar, and popup. */
export class GitBlameDecorationRenderer implements vscode.Disposable {
  private readonly config: GitBlameConfigReader;
  private readonly gutterDecorationType: vscode.TextEditorDecorationType;
  private readonly heatStripDecorationType: vscode.TextEditorDecorationType;
  private readonly firstCharMarkerDecorationType: vscode.TextEditorDecorationType;
  private wrapContinuationDecorationType: vscode.TextEditorDecorationType;
  private wrapGutterMaskDecorationType: vscode.TextEditorDecorationType;
  private wrapContinuationSpecKey = '';
  private readonly inlineDecorationType: vscode.TextEditorDecorationType;
  private readonly statusBarItem: vscode.StatusBarItem | undefined;

  constructor(config: GitBlameConfigReader) {
    this.config = config;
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
    this.wrapGutterMaskDecorationType = this.createWrapGutterMaskType();
    this.inlineDecorationType = vscode.window.createTextEditorDecorationType({
      after: {
        fontStyle: 'italic',
        margin: '0 0 0 24px',
        textDecoration: 'none; position: absolute; white-space: nowrap;',
      },
    });
  }

  private computeWrapSpecKey(): {
    key: string;
    columnWidth: number;
    hideAccentBar: boolean;
    customBgColor: string;
    customAccentColor: string;
  } {
    const columnWidth = this.config.getColumnWidth();
    const customBgColor = this.config.getCustomBackgroundColor();
    const customAccentColor = this.config.getCustomAccentBarColor();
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

  private createWrapGutterMaskType(): vscode.TextEditorDecorationType {
    const spec = this.computeWrapSpecKey();
    const totalCh = spec.columnWidth + (spec.hideAccentBar ? 2 : 3);
    const ThemeColorCtor = (vscode as unknown as { ThemeColor?: new (id: string) => vscode.ThemeColor }).ThemeColor;
    // isWholeLine renders in .view-overlays at opacity 1, unaffected by inactive #if opacity: 0.45.
    return vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      borderStyle: 'solid',
      borderWidth: `0 0 0 calc(${totalCh}ch + 12px)`,
      borderColor: typeof ThemeColorCtor === 'function' ? new ThemeColorCtor('editor.background') : 'var(--vscode-editor-background)',
    });
  }

  public ensureWrapContinuationDecorationType(): void {
    const spec = this.computeWrapSpecKey();
    if (spec.key === this.wrapContinuationSpecKey) return;

    const prevType = this.wrapContinuationDecorationType;
    const prevMask = this.wrapGutterMaskDecorationType;
    for (const editor of vscode.window.visibleTextEditors) {
      editor.setDecorations?.(prevType, []);
      editor.setDecorations?.(prevMask, []);
    }
    if (vscode.window.activeTextEditor) {
      vscode.window.activeTextEditor.setDecorations?.(prevType, []);
      vscode.window.activeTextEditor.setDecorations?.(prevMask, []);
    }
    prevType.dispose();
    prevMask.dispose();
    this.wrapContinuationDecorationType = this.createWrapContinuationType();
    this.wrapGutterMaskDecorationType = this.createWrapGutterMaskType();
  }

  public clearGutterDecorations(editor: vscode.TextEditor): void {
    editor.setDecorations?.(this.gutterDecorationType, []);
    editor.setDecorations?.(this.heatStripDecorationType, []);
    editor.setDecorations?.(this.firstCharMarkerDecorationType, []);
    editor.setDecorations?.(this.wrapContinuationDecorationType, []);
    editor.setDecorations?.(this.wrapGutterMaskDecorationType, []);
  }

  public clearInlineDecorations(editor: vscode.TextEditor): void {
    editor.setDecorations?.(this.inlineDecorationType, []);
  }

  public hideStatusBar(): void {
    this.statusBarItem?.hide();
  }

  public applyGutterDecorations(
    editor: vscode.TextEditor,
    blameMap: Map<number, GitBlameLineInfo>,
  ): void {
    const dateFormat = this.config.getDateFormat();
    const authorDisplay = this.config.getAuthorDisplay();
    const columnFormat = this.config.getColumnFormat();
    const columnWidth = this.config.getColumnWidth();
    const fgColor = this.config.getForegroundColor();
    const uncommittedFgColor = this.config.getUncommittedForegroundColor();
    const customBgColor = this.config.getCustomBackgroundColor();
    const customAccentColor = this.config.getCustomAccentBarColor();
    const hideAccentBar =
      customAccentColor.toLowerCase() === 'none' ||
      customAccentColor.toLowerCase() === 'transparent';
    const useHeatStrip = this.config.showHeatStrip();
    const groupConsecutive = this.config.shouldGroupConsecutiveCommits();
    const nowMs = Date.now();
    const columnDecorations: vscode.DecorationOptions[] = [];
    const stripDecorations: vscode.DecorationOptions[] = [];
    const alignWrappedRows = this.config.getWrapContinuationMode() === 'align';
    const firstCharRanges: vscode.Range[] = [];
    const wrapContinuationRanges: vscode.Range[] = [];
    const wrapMaskRanges: vscode.Range[] = [];

    if (alignWrappedRows) {
      this.ensureWrapContinuationDecorationType();
    }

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

        if (alignWrappedRows) {
          const lineLen = editor.document.lineAt(lineIdx).text.length;
          if (lineLen >= 2) {
            firstCharRanges.push(new vscode.Range(lineIdx, 0, lineIdx, 1));
            wrapContinuationRanges.push(new vscode.Range(lineIdx, 1, lineIdx, lineLen));
            wrapMaskRanges.push(new vscode.Range(lineIdx, 0, lineIdx, 0));
          }
        }
      }
    }

    editor.setDecorations?.(this.gutterDecorationType, columnDecorations);
    editor.setDecorations?.(this.heatStripDecorationType, stripDecorations);
    editor.setDecorations?.(this.firstCharMarkerDecorationType, alignWrappedRows ? firstCharRanges : []);
    editor.setDecorations?.(this.wrapContinuationDecorationType, alignWrappedRows ? wrapContinuationRanges : []);
    editor.setDecorations?.(this.wrapGutterMaskDecorationType, alignWrappedRows ? wrapMaskRanges : []);
  }

  public applyInlineCurrentLine(
    editor: vscode.TextEditor,
    blameMap: Map<number, GitBlameLineInfo>,
    isGutterAnnotated: boolean,
  ): void {
    const activeLine = editor.selection?.active?.line ?? 0;
    if (activeLine < 0 || activeLine >= editor.document.lineCount) {
      this.clearInlineDecorations(editor);
      return;
    }
    const info = blameMap.get(activeLine + 1);
    if (!info) {
      this.clearInlineDecorations(editor);
      return;
    }

    const contentText = formatBlameInlineText(info, {
      dateFormat: this.config.getDateFormat(),
      authorDisplay: this.config.getAuthorDisplay(),
      inlineFormat: this.config.getInlineFormat(),
    });
    if (!contentText) {
      this.clearInlineDecorations(editor);
      return;
    }

    const lineLen = editor.document.lineAt(activeLine).text.length;
    const range = new vscode.Range(activeLine, lineLen, activeLine, lineLen);
    const gutterAlsoOnSamePos = isGutterAnnotated && lineLen === 0;
    const decoration: vscode.DecorationOptions = {
      range,
      ...(gutterAlsoOnSamePos ? {} : { hoverMessage: this.buildHoverMarkdown(info) }),
      renderOptions: {
        after: {
          contentText,
          color: this.config.getInlineForegroundColor(),
        },
      },
    };
    editor.setDecorations?.(this.inlineDecorationType, [decoration]);
  }

  public applyStatusBar(
    editor: vscode.TextEditor,
    blameMap: Map<number, GitBlameLineInfo>,
  ): void {
    if (!this.statusBarItem || !this.config.isStatusBarEnabled()) {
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
      dateFormat: this.config.getDateFormat(),
      authorDisplay: this.config.getAuthorDisplay(),
      inlineFormat: '${date} · ${author}',
    });
    if (!compact) {
      this.statusBarItem.hide();
      return;
    }
    this.statusBarItem.text = `$(git-commit) ${compact.trimStart()}`;
    this.statusBarItem.tooltip = this.buildHoverMarkdown(info);
    this.statusBarItem.show();
  }

  public buildHoverMarkdown(info: GitBlameLineInfo): vscode.MarkdownString {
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
    const summary = info.commit.summary?.trim();
    if (summary) {
      md.appendMarkdown(`${summary}\n\n`);
    }
    md.appendMarkdown(
      `[커밋 해시 복사 (GitFork 검색용)](command:unitySense.copyBlameCommitHash?${copyArgs})`,
    );
    return md;
  }

  public async showBlamePopup(
    editor: vscode.TextEditor,
    blameMap: Map<number, GitBlameLineInfo> | null,
    isAnnotated: boolean,
    onToggleGutter: () => Promise<unknown>,
  ): Promise<void> {
    const activeLine = editor.selection?.active?.line ?? 0;
    const info = blameMap?.get(activeLine + 1);
    if (!info) {
      void vscode.window.showInformationMessage(
        '[UnitySense] 현재 파일 또는 줄에 대한 Git Blame 정보가 없습니다.',
      );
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
        label: isAnnotated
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
      await onToggleGutter();
    }
  }

  public dispose(): void {
    for (const editor of vscode.window.visibleTextEditors) {
      this.clearGutterDecorations(editor);
      this.clearInlineDecorations(editor);
    }
    if (vscode.window.activeTextEditor) {
      this.clearGutterDecorations(vscode.window.activeTextEditor);
      this.clearInlineDecorations(vscode.window.activeTextEditor);
    }
    this.gutterDecorationType.dispose();
    this.heatStripDecorationType.dispose();
    this.firstCharMarkerDecorationType.dispose();
    this.wrapContinuationDecorationType.dispose();
    this.wrapGutterMaskDecorationType.dispose();
    this.inlineDecorationType.dispose();
    this.statusBarItem?.dispose();
  }
}
