import * as vscode from 'vscode';
import {
  getInactiveTokenColors,
  tokenizeInactiveCSharpLines,
  type CSharpInactiveTokenKind,
  type InactiveTokenSpan,
} from './preprocessor/csharpInactiveTokenizer.ts';
import {
  evaluateCSharpInactiveRanges,
  isLineInInactiveCSharpBranch,
  type CSharpInactiveRange,
} from './preprocessor/csharpPreprocessorEvaluator.ts';
import {
  collectCSharpProjectDefines,
  invalidateCSharpProjectDefinesCache,
} from './preprocessor/unityDefineResolver.ts';

export {
  collectCSharpProjectDefines,
  evaluateCSharpInactiveRanges,
  getInactiveTokenColors,
  invalidateCSharpProjectDefinesCache,
  isLineInInactiveCSharpBranch,
  tokenizeInactiveCSharpLines,
  type CSharpInactiveRange,
  type CSharpInactiveTokenKind,
  type InactiveTokenSpan,
};

function isCSharpDocument(doc: vscode.TextDocument | undefined): boolean {
  if (!doc) return false;
  return doc.languageId === 'csharp' || /\.cs$/i.test(doc.fileName);
}

export class CSharpInactiveBranchDecorator implements vscode.Disposable {
  private readonly projectRoot: string;
  private readonly decorationType: vscode.TextEditorDecorationType | null;
  private readonly disposables: vscode.Disposable[] = [];
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(projectRoot: string) {
    this.projectRoot = projectRoot;
    this.decorationType =
      typeof vscode.window.createTextEditorDecorationType === 'function'
        ? vscode.window.createTextEditorDecorationType({ opacity: '0.45', isWholeLine: true })
        : null;

    if (this.decorationType) {
      this.disposables.push(this.decorationType);
    }

    if (
      this.projectRoot &&
      typeof vscode.workspace.createFileSystemWatcher === 'function' &&
      typeof (vscode as unknown as { RelativePattern?: new (base: string, pattern: string) => vscode.GlobPattern })
        .RelativePattern === 'function'
    ) {
      const RelativePatternCtor = (
        vscode as unknown as {
          RelativePattern: new (base: string, pattern: string) => vscode.GlobPattern;
        }
      ).RelativePattern;
      const patterns = ['ProjectSettings/ProjectSettings.asset', 'Assets/*.rsp', '*.csproj'];
      for (const pat of patterns) {
        try {
          const watcher = vscode.workspace.createFileSystemWatcher(
            new RelativePatternCtor(this.projectRoot, pat),
          );
          const onDefinesFileChanged = () => {
            invalidateCSharpProjectDefinesCache();
            this.refreshAllVisibleEditors();
          };
          watcher.onDidCreate(onDefinesFileChanged);
          watcher.onDidChange(onDefinesFileChanged);
          watcher.onDidDelete(onDefinesFileChanged);
          this.disposables.push(watcher);
        } catch {
          // Ignore watcher setup failure in restricted/mock environments
        }
      }
    }

    if (typeof vscode.window.onDidChangeActiveTextEditor === 'function') {
      this.disposables.push(
        vscode.window.onDidChangeActiveTextEditor((editor) => {
          this.refreshEditor(editor);
        }),
      );
    }

    const win = vscode.window as unknown as {
      onDidChangeVisibleTextEditors?: (cb: (editors: readonly vscode.TextEditor[]) => void) => vscode.Disposable;
    };
    if (typeof win.onDidChangeVisibleTextEditors === 'function') {
      this.disposables.push(
        win.onDidChangeVisibleTextEditors((editors) => {
          for (const ed of editors) {
            this.refreshEditor(ed);
          }
        }),
      );
    }

    if (typeof vscode.workspace.onDidChangeTextDocument === 'function') {
      this.disposables.push(
        vscode.workspace.onDidChangeTextDocument((event) => {
          const active = vscode.window.activeTextEditor;
          if (!active || active.document.uri.toString() !== event.document.uri.toString()) {
            return;
          }
          if (!isCSharpDocument(event.document)) return;
          if (this.debounceTimer) clearTimeout(this.debounceTimer);
          this.debounceTimer = setTimeout(() => {
            this.debounceTimer = undefined;
            this.refreshEditor(vscode.window.activeTextEditor);
          }, 200);
        }),
      );
    }

    for (const ed of vscode.window.visibleTextEditors ?? []) {
      this.refreshEditor(ed);
    }
    this.refreshEditor(vscode.window.activeTextEditor);
  }

  private refreshAllVisibleEditors(): void {
    for (const ed of vscode.window.visibleTextEditors ?? []) {
      this.refreshEditor(ed);
    }
    this.refreshEditor(vscode.window.activeTextEditor);
  }

  public refreshEditor(editor: vscode.TextEditor | undefined): void {
    if (this.disposed || !editor || !this.decorationType || typeof editor.setDecorations !== 'function') {
      return;
    }
    if (!isCSharpDocument(editor.document)) {
      editor.setDecorations(this.decorationType, []);
      return;
    }
    const text = editor.document.getText();
    const projectDefines = collectCSharpProjectDefines(this.projectRoot, editor.document.fileName);
    const inactiveRanges = evaluateCSharpInactiveRanges(text, projectDefines);
    const decorations = inactiveRanges.map((r) => {
      const endLine = Math.min(r.endLine, Math.max(0, editor.document.lineCount - 1));
      const endLineLen = editor.document.lineAt(endLine).text.length;
      return new vscode.Range(r.startLine, 0, endLine, endLineLen);
    });
    editor.setDecorations(this.decorationType, decorations);
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }
}
