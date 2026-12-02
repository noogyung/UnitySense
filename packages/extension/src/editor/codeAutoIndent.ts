import * as vscode from 'vscode';
import {
  isShaderFilePath,
  SHADER_LANGUAGE_IDS,
} from '../../../unity-core/src/vfs/virtualPathResolver.ts';
import {
  autoIndentText,
  computeAutoIndentEdits,
  type AutoIndentOptions,
  type LineIndentEdit,
  type SupportedAutoIndentLanguage,
} from './indent/codeIndentFormatter.ts';
import { getLeadingWhitespaceLength } from './indent/codeIndentRules.ts';

export {
  autoIndentText,
  computeAutoIndentEdits,
  type AutoIndentOptions,
  type LineIndentEdit,
  type SupportedAutoIndentLanguage,
};

const SHADER_LANG_SET = new Set<string>(SHADER_LANGUAGE_IDS);

export function resolveAutoIndentLanguage(
  document: vscode.TextDocument,
): SupportedAutoIndentLanguage | null {
  if (document.languageId === 'csharp') {
    return 'csharp';
  }
  if (SHADER_LANG_SET.has(document.languageId) || isShaderFilePath(document.fileName)) {
    return 'shader';
  }
  return null;
}

const AUTO_PAIR_INSERTIONS = new Set(['""', "''", '()', '{}', '[]', '/* */', ', ']);

export function isPasteLikeChange(
  change: vscode.TextDocumentContentChangeEvent,
  document: vscode.TextDocument,
): boolean {
  const text = change.text;
  if (!text || text.length === 0) return false;
  if (/^\r?\n[ \t]*$/.test(text)) return false;
  if (text.length <= 1) return false;
  if (AUTO_PAIR_INSERTIONS.has(text)) return false;

  if (/\r?\n/.test(text)) {
    return text.trim().length > 0;
  }

  // Single-line insertion: treat as paste when non-whitespace >= 2 chars
  // and inserted at leading indentation or starts with whitespace.
  if (text.trim().length < 2) return false;
  const startLine = change.range.start.line;
  if (startLine < 0 || startLine >= document.lineCount) return false;
  const lineText = document.lineAt(startLine).text;
  const leadingLen = getLeadingWhitespaceLength(lineText);
  return change.range.start.character <= leadingLen || /^[ \t]+/.test(text);
}

interface EditorWithOptions {
  options?: { tabSize?: number | string; insertSpaces?: boolean | string };
  edit?: (
    callback: (editBuilder: { replace: (range: vscode.Range, newText: string) => void }) => void,
    options?: { undoStopBefore: boolean; undoStopAfter: boolean },
  ) => Promise<boolean>;
}

export class CodeAutoIndentManager implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly applyingUris = new Set<string>();
  private disposed = false;

  constructor() {
    this.disposables.push(
      vscode.workspace.onDidChangeTextDocument((event) => {
        void this.handleDocumentChange(event);
      }),
    );

    const workspaceWithWillSave = vscode.workspace as unknown as {
      onWillSaveTextDocument?: (
        listener: (e: {
          document: vscode.TextDocument;
          reason?: number;
          waitUntil: (thenable: PromiseLike<vscode.TextEdit[]>) => void;
        }) => void,
      ) => vscode.Disposable;
    };

    if (typeof workspaceWithWillSave.onWillSaveTextDocument === 'function') {
      this.disposables.push(
        workspaceWithWillSave.onWillSaveTextDocument((event) => {
          if (!this.isEnabled() || !this.isOnSaveEnabled()) return;
          if (event.reason !== undefined && event.reason !== 1) return;
          const edits = this.computeDocumentTextEdits(event.document);
          if (edits.length > 0) {
            event.waitUntil(Promise.resolve(edits));
          }
        }),
      );
    }
  }

  public isEnabled(): boolean {
    return vscode.workspace
      .getConfiguration('unitySense')
      .get<boolean>('autoIndent.enabled', false);
  }

  public isOnPasteEnabled(): boolean {
    return vscode.workspace
      .getConfiguration('unitySense')
      .get<boolean>('autoIndent.onPaste', false);
  }

  public isOnSaveEnabled(): boolean {
    return vscode.workspace
      .getConfiguration('unitySense')
      .get<boolean>('autoIndent.onSave', false);
  }

  public resolveOptions(
    document: vscode.TextDocument,
    language: SupportedAutoIndentLanguage,
    editor?: vscode.TextEditor,
  ): AutoIndentOptions {
    const editorCfg = vscode.workspace.getConfiguration('editor');
    let tabSize = editorCfg.get<number>('tabSize', 4);
    let insertSpaces = editorCfg.get<boolean>('insertSpaces', true);

    const targetEditor =
      editor ??
      vscode.window.visibleTextEditors.find(
        (ed) => ed.document.uri.toString() === document.uri.toString(),
      ) ??
      (vscode.window.activeTextEditor?.document.uri.toString() === document.uri.toString()
        ? vscode.window.activeTextEditor
        : undefined);

    const edOpts = (targetEditor as unknown as EditorWithOptions | undefined)?.options;
    if (edOpts) {
      if (typeof edOpts.tabSize === 'number' && Number.isFinite(edOpts.tabSize) && edOpts.tabSize > 0) {
        tabSize = Math.floor(edOpts.tabSize);
      }
      if (typeof edOpts.insertSpaces === 'boolean') {
        insertSpaces = edOpts.insertSpaces;
      }
    }

    if (language === 'shader') {
      const shaderIndentSize = vscode.workspace
        .getConfiguration('unitySense')
        .get<number>('shader.format.indentSize', 0);
      if (typeof shaderIndentSize === 'number' && Number.isFinite(shaderIndentSize) && shaderIndentSize > 0) {
        tabSize = Math.floor(shaderIndentSize);
      }
    }

    return {
      tabSize: Math.max(1, Math.floor(tabSize || 4)),
      insertSpaces: Boolean(insertSpaces),
    };
  }

  public computeDocumentTextEdits(
    document: vscode.TextDocument,
    startLine?: number,
    endLine?: number,
    editor?: vscode.TextEditor,
  ): vscode.TextEdit[] {
    const language = resolveAutoIndentLanguage(document);
    if (!language) return [];

    const options = this.resolveOptions(document, language, editor);
    const lines = Array.from({ length: document.lineCount }, (_, i) => document.lineAt(i).text);
    const indentEdits = computeAutoIndentEdits(lines, language, options, startLine, endLine);
    return indentEdits.map((ed) =>
      vscode.TextEdit.replace(
        new vscode.Range(ed.line, 0, ed.line, ed.oldIndentLength),
        ed.newIndent,
      ),
    );
  }

  public async indentEditor(
    editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor,
  ): Promise<boolean> {
    if (!editor || this.disposed) return false;
    const doc = editor.document;
    const language = resolveAutoIndentLanguage(doc);
    if (!language) return false;

    const sel = editor.selection;
    const hasSelection =
      sel && (sel.start.line !== sel.end.line || sel.start.character !== sel.end.character);
    const startLine = hasSelection ? sel.start.line : 0;
    const endLine = hasSelection ? sel.end.line : doc.lineCount - 1;

    const edits = this.computeDocumentTextEdits(doc, startLine, endLine, editor);
    if (edits.length === 0) return false;

    return this.applyTextEdits(doc, edits, editor, true);
  }

  private async handleDocumentChange(event: vscode.TextDocumentChangeEvent): Promise<void> {
    if (this.disposed) return;
    if (!this.isEnabled() || !this.isOnPasteEnabled()) return;
    if (event.contentChanges.length === 0) return;

    const doc = event.document;
    const uriKey = doc.uri.toString();
    if (this.applyingUris.has(uriKey)) return;

    const reasonEnum = (
      vscode as unknown as { TextDocumentChangeReason?: { Undo: number; Redo: number } }
    ).TextDocumentChangeReason;
    if (
      event.reason !== undefined &&
      reasonEnum !== undefined &&
      (event.reason === reasonEnum.Undo || event.reason === reasonEnum.Redo)
    ) {
      return;
    }

    const activeEditor = vscode.window.activeTextEditor;
    if (!activeEditor || activeEditor.document.uri.toString() !== uriKey) return;

    const language = resolveAutoIndentLanguage(doc);
    if (!language) return;

    const pasteChanges = event.contentChanges.filter((c) => isPasteLikeChange(c, doc));
    if (pasteChanges.length === 0) return;

    let minStartLine = Number.POSITIVE_INFINITY;
    let maxEndLine = -1;
    for (const change of pasteChanges) {
      const addedLines = change.text.split(/\r?\n/).length - 1;
      const startL = Math.max(0, change.range.start.line);
      const endL = Math.min(doc.lineCount - 1, startL + addedLines);
      if (startL < minStartLine) minStartLine = startL;
      if (endL > maxEndLine) maxEndLine = endL;
    }
    if (maxEndLine < minStartLine) return;

    const edits = this.computeDocumentTextEdits(doc, minStartLine, maxEndLine, activeEditor);
    if (edits.length === 0) return;

    await this.applyTextEdits(doc, edits, activeEditor, false);
  }

  private async applyTextEdits(
    document: vscode.TextDocument,
    edits: readonly vscode.TextEdit[],
    editor: vscode.TextEditor | undefined,
    undoStopBefore: boolean,
  ): Promise<boolean> {
    const uriKey = document.uri.toString();
    this.applyingUris.add(uriKey);
    try {
      const editable = editor as unknown as EditorWithOptions | undefined;
      if (editable && typeof editable.edit === 'function') {
        return await editable.edit(
          (builder) => {
            for (const te of edits) {
              builder.replace(te.range, te.newText);
            }
          },
          { undoStopBefore, undoStopAfter: true },
        );
      }

      const wsEdit = new vscode.WorkspaceEdit();
      for (const te of edits) {
        wsEdit.replace(document.uri, te.range, te.newText);
      }
      return await vscode.workspace.applyEdit(wsEdit);
    } finally {
      this.applyingUris.delete(uriKey);
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.applyingUris.clear();
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }
}

export function registerAutoIndentCommand(manager: CodeAutoIndentManager): vscode.Disposable {
  return vscode.commands.registerCommand('unitySense.autoIndentDocument', () =>
    manager.indentEditor(),
  );
}
