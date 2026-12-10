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
  extractRoslynExcludedCodeRanges,
} from './preprocessor/roslynExcludedCodeSync.ts';
import {
  collectCSharpProjectDefines,
  invalidateCSharpProjectDefinesCache,
} from './preprocessor/unityDefineResolver.ts';

export {
  collectCSharpProjectDefines,
  evaluateCSharpInactiveRanges,
  extractRoslynExcludedCodeRanges,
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

function isColorRestoreEnabled(): boolean {
  if (typeof vscode.workspace.getConfiguration !== 'function') {
    return false;
  }
  return vscode.workspace
    .getConfiguration('unitySense')
    .get<boolean>('csharp.inactiveBranchColorRestore', false);
}

export class CSharpInactiveBranchDecorator implements vscode.Disposable {
  private readonly projectRoot: string;
  private readonly decorationType: vscode.TextEditorDecorationType | null;
  private readonly tokenDecorationTypes: Partial<
    Record<CSharpInactiveTokenKind, vscode.TextEditorDecorationType>
  > = {};
  private readonly disposables: vscode.Disposable[] = [];
  private readonly editorGenerations = new WeakMap<vscode.TextEditor, number>();
  private readonly roslynRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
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

    this.rebuildTokenDecorationTypes(
      (vscode.window as unknown as { activeColorTheme?: { kind?: number } }).activeColorTheme?.kind,
    );

    const winWithTheme = vscode.window as unknown as {
      onDidChangeActiveColorTheme?: (cb: (theme: { kind?: number }) => void) => vscode.Disposable;
    };
    if (typeof winWithTheme.onDidChangeActiveColorTheme === 'function') {
      this.disposables.push(
        winWithTheme.onDidChangeActiveColorTheme((theme) => {
          this.rebuildTokenDecorationTypes(theme?.kind);
          this.refreshAllVisibleEditors();
        }),
      );
    }

    if (typeof vscode.workspace.onDidChangeConfiguration === 'function') {
      this.disposables.push(
        vscode.workspace.onDidChangeConfiguration((e) => {
          if (e.affectsConfiguration('unitySense.csharp.inactiveBranchColorRestore')) {
            this.rebuildTokenDecorationTypes(
              (vscode.window as unknown as { activeColorTheme?: { kind?: number } }).activeColorTheme?.kind,
            );
            this.refreshAllVisibleEditors();
          }
        }),
      );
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

  private disposeTokenDecorationTypes(): void {
    for (const [kind, oldType] of Object.entries(this.tokenDecorationTypes) as Array<
      [CSharpInactiveTokenKind, vscode.TextEditorDecorationType | undefined]
    >) {
      if (oldType) {
        oldType.dispose();
        delete this.tokenDecorationTypes[kind];
      }
    }
  }

  private rebuildTokenDecorationTypes(themeKind?: number): void {
    this.disposeTokenDecorationTypes();
    if (!isColorRestoreEnabled()) return;
    if (typeof vscode.window.createTextEditorDecorationType !== 'function') return;
    const palette = getInactiveTokenColors(themeKind);
    if (!palette) return;
    for (const [kind, color] of Object.entries(palette) as Array<[CSharpInactiveTokenKind, string]>) {
      this.tokenDecorationTypes[kind] = vscode.window.createTextEditorDecorationType({ color });
    }
  }

  private refreshAllVisibleEditors(): void {
    for (const ed of vscode.window.visibleTextEditors ?? []) {
      this.refreshEditor(ed);
    }
    this.refreshEditor(vscode.window.activeTextEditor);
  }

  private clearRoslynRetryTimer(uriKey: string): void {
    const existing = this.roslynRetryTimers.get(uriKey);
    if (existing) {
      clearTimeout(existing);
      this.roslynRetryTimers.delete(uriKey);
    }
  }

  private applyInactiveRanges(
    editor: vscode.TextEditor,
    text: string,
    inactiveRanges: readonly CSharpInactiveRange[],
  ): void {
    if (!this.decorationType || typeof editor.setDecorations !== 'function') return;
    const decorations = inactiveRanges.map((r) => {
      const endLine = Math.min(r.endLine, Math.max(0, editor.document.lineCount - 1));
      const endLineLen = editor.document.lineAt(endLine).text.length;
      return new vscode.Range(r.startLine, 0, endLine, endLineLen);
    });
    editor.setDecorations(this.decorationType, decorations);

    const tokenTypeEntries = Object.entries(this.tokenDecorationTypes) as Array<
      [CSharpInactiveTokenKind, vscode.TextEditorDecorationType | undefined]
    >;
    if (tokenTypeEntries.length === 0) {
      return;
    }

    const tokenSpans = tokenizeInactiveCSharpLines(text.split(/\r?\n/), inactiveRanges);
    for (const [kind, decType] of tokenTypeEntries) {
      if (!decType) continue;
      const ranges = (tokenSpans[kind] ?? []).map(
        (sp) => new vscode.Range(sp.line, sp.start, sp.line, sp.end),
      );
      editor.setDecorations(decType, ranges);
    }
  }

  private async syncWithRoslynExcludedCode(
    editor: vscode.TextEditor,
    gen: number,
    retriesLeft: number,
  ): Promise<void> {
    if (this.disposed || typeof vscode.commands?.executeCommand !== 'function') return;
    if (!isCSharpDocument(editor.document)) return;
    let roslynRanges: CSharpInactiveRange[] | null = null;
    try {
      const legend = await vscode.commands.executeCommand<vscode.SemanticTokensLegend | undefined>(
        'vscode.provideDocumentSemanticTokensLegend',
        editor.document.uri,
      );
      if (this.disposed || this.editorGenerations.get(editor) !== gen) return;
      const tokens = await vscode.commands.executeCommand<vscode.SemanticTokens | undefined>(
        'vscode.provideDocumentSemanticTokens',
        editor.document.uri,
      );
      roslynRanges = extractRoslynExcludedCodeRanges(legend, tokens);
    } catch {
      return;
    }
    if (this.disposed || this.editorGenerations.get(editor) !== gen) return;

    if (roslynRanges !== null) {
      this.applyInactiveRanges(editor, editor.document.getText(), roslynRanges);
      return;
    }

    if (retriesLeft > 0) {
      const uriKey = editor.document.uri.toString();
      const delayMs = retriesLeft === 2 ? 800 : 2000;
      this.clearRoslynRetryTimer(uriKey);
      this.roslynRetryTimers.set(
        uriKey,
        setTimeout(() => {
          this.roslynRetryTimers.delete(uriKey);
          void this.syncWithRoslynExcludedCode(editor, gen, retriesLeft - 1);
        }, delayMs),
      );
    }
  }

  public refreshEditor(editor: vscode.TextEditor | undefined): void {
    if (this.disposed || !editor || !this.decorationType || typeof editor.setDecorations !== 'function') {
      return;
    }
    const gen = (this.editorGenerations.get(editor) ?? 0) + 1;
    this.editorGenerations.set(editor, gen);
    this.clearRoslynRetryTimer(editor.document.uri.toString());

    if (!isCSharpDocument(editor.document)) {
      editor.setDecorations(this.decorationType, []);
      for (const decType of Object.values(this.tokenDecorationTypes)) {
        if (decType) editor.setDecorations(decType, []);
      }
      return;
    }
    const text = editor.document.getText();
    const projectDefines = collectCSharpProjectDefines(this.projectRoot, editor.document.fileName);
    const inactiveRanges = evaluateCSharpInactiveRanges(text, projectDefines);
    this.applyInactiveRanges(editor, text, inactiveRanges);

    if (typeof vscode.commands?.executeCommand === 'function') {
      void this.syncWithRoslynExcludedCode(editor, gen, 2);
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    for (const timer of this.roslynRetryTimers.values()) {
      clearTimeout(timer);
    }
    this.roslynRetryTimers.clear();
    this.disposeTokenDecorationTypes();
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }
}
