import * as vscode from 'vscode';
import { evaluateInactivePreprocessorRanges } from './shaderKeywordParser.ts';

/**
 * VS Code adapter that dims inactive shader preprocessor branches in active editors.
 */
export class ShaderKeywordDecorator implements vscode.Disposable {
  private readonly inactiveDecorationType: vscode.TextEditorDecorationType | null;

  constructor() {
    this.inactiveDecorationType =
      typeof vscode.window.createTextEditorDecorationType === 'function'
        ? vscode.window.createTextEditorDecorationType({ opacity: '0.45', isWholeLine: true })
        : null;
  }

  public applyInactiveDecorations(
    editor: vscode.TextEditor | undefined,
    isShaderDoc: boolean,
    activeKeywords: readonly string[],
    definedMacros?: ReadonlySet<string>,
  ): void {
    if (!editor || !this.inactiveDecorationType || typeof editor.setDecorations !== 'function') {
      return;
    }
    if (!isShaderDoc) {
      editor.setDecorations(this.inactiveDecorationType, []);
      return;
    }
    const active = new Set(activeKeywords);
    const inactiveRanges = evaluateInactivePreprocessorRanges(
      editor.document.getText(),
      active,
      definedMacros,
    );
    const decorations = inactiveRanges.map((r) => {
      const endLineLen = editor.document.lineAt(Math.min(r.endLine, editor.document.lineCount - 1)).text.length;
      return new vscode.Range(r.startLine, 0, r.endLine, endLineLen);
    });
    editor.setDecorations(this.inactiveDecorationType, decorations);
  }

  public dispose(): void {
    this.inactiveDecorationType?.dispose();
  }
}
