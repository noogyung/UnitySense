import path from 'node:path';
import * as vscode from 'vscode';
import { formatFullBlameDateTime, type GitBlameLineInfo } from './gitBlameParser.ts';

export interface DecoratedLineSpan {
  start: number;
  end: number;
  docVersion: number;
  uri: string;
}

const GUTTER_BUFFER_LINES = 50;
const SCROLL_REFRESH_MARGIN_LINES = 15;

/**
 * Returns true when `editor` is an embedded/peek widget editor (e.g. Peek Definition,
 * Peek References, Peek Implementation) rather than a top-level workbench editor tab.
 * In VS Code, top-level editors expose a numeric `viewColumn` (1, 2, ...), whereas
 * embedded peek editors define `viewColumn` as `undefined`.
 */
export function isEmbeddedPeekEditor(editor: vscode.TextEditor): boolean {
  return 'viewColumn' in editor && editor.viewColumn === undefined;
}

/**
 * Computes visible selected text ranges (starting at column >= 1 to avoid touching col 0..1
 * first-char markers) so `'align'` wrap mode can paint selection highlights directly onto
 * CSS-shifted Visual Row 2+ spans without leaving unhighlighted black holes.
 */
export function computeWrapSelectionRanges(
  editor: vscode.TextEditor,
  bufferLines: number = GUTTER_BUFFER_LINES,
): vscode.Range[] {
  const selections: readonly vscode.Selection[] =
    Array.isArray(editor.selections) && editor.selections.length > 0
      ? editor.selections
      : editor.selection
        ? [editor.selection]
        : [];
  if (selections.length === 0 || selections.every((s) => s.isEmpty)) {
    return [];
  }

  const visibleRanges = Array.isArray(editor.visibleRanges) ? editor.visibleRanges : [];
  const maxLine = Math.max(0, editor.document.lineCount - 1);
  let minVisLine = 0;
  let maxVisLine = maxLine;
  if (visibleRanges.length > 0) {
    minVisLine = maxLine;
    maxVisLine = 0;
    for (const vr of visibleRanges) {
      minVisLine = Math.min(minVisLine, Math.max(0, vr.start.line - bufferLines));
      maxVisLine = Math.max(maxVisLine, Math.min(maxLine, vr.end.line + bufferLines));
    }
  }

  const ranges: vscode.Range[] = [];
  for (const sel of selections) {
    if (sel.isEmpty) continue;
    const startLine = Math.max(minVisLine, sel.start.line);
    const endLine = Math.min(maxVisLine, sel.end.line);
    for (let lineIdx = startLine; lineIdx <= endLine; lineIdx++) {
      const lineLen = editor.document.lineAt(lineIdx).text.length;
      if (lineLen < 2) continue;
      const colStart = lineIdx === sel.start.line ? Math.max(1, sel.start.character) : 1;
      const colEnd = lineIdx === sel.end.line ? Math.min(lineLen, sel.end.character) : lineLen;
      if (colEnd > colStart) {
        ranges.push(new vscode.Range(lineIdx, colStart, lineIdx, colEnd));
      }
    }
  }
  return ranges;
}

/** Shows the compact QuickPick popup for the active line's Git Blame commit details. */
export async function showGitBlameQuickPickPopup(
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

/**
 * Tracks the last decorated gutter line span per editor so drag-scrolling inside
 * the already-buffered range does not repeatedly rebuild DOM decorations.
 */
export class DecoratedSpanTracker {
  private readonly spans = new WeakMap<vscode.TextEditor, DecoratedLineSpan>();

  public needsRefresh(editor: vscode.TextEditor): boolean {
    const cached = this.spans.get(editor);
    const docVersion = typeof editor.document.version === 'number' ? editor.document.version : 0;
    const uri = editor.document.uri.toString();
    if (!cached || cached.docVersion !== docVersion || cached.uri !== uri) {
      return true;
    }
    const visibleRanges = Array.isArray(editor.visibleRanges) ? editor.visibleRanges : [];
    if (visibleRanges.length === 0) return false;
    const maxLine = Math.max(0, editor.document.lineCount - 1);
    for (const vr of visibleRanges) {
      const needStart = Math.max(0, vr.start.line - SCROLL_REFRESH_MARGIN_LINES);
      const needEnd = Math.min(maxLine, vr.end.line + SCROLL_REFRESH_MARGIN_LINES);
      if (needStart < cached.start || needEnd > cached.end) {
        return true;
      }
    }
    return false;
  }

  public record(editor: vscode.TextEditor): void {
    const visibleRanges = Array.isArray(editor.visibleRanges) ? editor.visibleRanges : [];
    const maxLine = Math.max(0, editor.document.lineCount - 1);
    let minStart = maxLine;
    let maxEnd = 0;
    if (visibleRanges.length > 0) {
      for (const vr of visibleRanges) {
        minStart = Math.min(minStart, Math.max(0, vr.start.line - GUTTER_BUFFER_LINES));
        maxEnd = Math.max(maxEnd, Math.min(maxLine, vr.end.line + GUTTER_BUFFER_LINES));
      }
    } else {
      minStart = 0;
      maxEnd = maxLine;
    }
    this.spans.set(editor, {
      start: minStart,
      end: maxEnd,
      docVersion: typeof editor.document.version === 'number' ? editor.document.version : 0,
      uri: editor.document.uri.toString(),
    });
  }

  public clear(editor: vscode.TextEditor): void {
    this.spans.delete(editor);
  }
}
