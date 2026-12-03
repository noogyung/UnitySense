import * as vscode from 'vscode';
import { collectCSharpProjectDefines } from '../editor/csharpPreprocessorDecorator.ts';

const UNITY_BUILTIN_DEFINES: readonly string[] = [
  'UNITY_EDITOR',
  'UNITY_EDITOR_WIN',
  'UNITY_EDITOR_OSX',
  'UNITY_EDITOR_LINUX',
  'UNITY_STANDALONE',
  'UNITY_STANDALONE_WIN',
  'UNITY_STANDALONE_OSX',
  'UNITY_STANDALONE_LINUX',
  'UNITY_IOS',
  'UNITY_ANDROID',
  'UNITY_WEBGL',
  'DEVELOPMENT_BUILD',
  'ENABLE_INPUT_SYSTEM',
  'ENABLE_LEGACY_INPUT_MANAGER',
  'UNITY_6000_0_OR_NEWER',
];

function collectLocalDocumentDefines(document: vscode.TextDocument): string[] {
  const out: string[] = [];
  const lineCount = document.lineCount;
  for (let i = 0; i < lineCount; i++) {
    const m = /^\s*#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(document.lineAt(i).text);
    if (m) out.push(m[1]);
  }
  return out;
}

/**
 * Provides mid-word-safe completions for C# preprocessor directives (`#if`, `#elif`, `#undef`)
 * so accepting e.g. `UNITY_EDITOR` at `#if UNITY_EDI|TOR` replaces the entire identifier cleanly.
 */
export class UnityCSharpPreprocessorCompletionProvider implements vscode.CompletionItemProvider {
  private readonly projectRoot: string;

  constructor(projectRoot: string) {
    this.projectRoot = projectRoot;
  }

  public provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): vscode.CompletionItem[] | undefined {
    const lineText = document.lineAt(position.line).text;
    const directiveMatch = /^\s*#\s*(?:if|elif|undef)\b/.exec(lineText);
    if (!directiveMatch || position.character < directiveMatch[0].length) {
      return undefined;
    }

    let wordStart = position.character;
    while (wordStart > 0 && /[A-Za-z0-9_]/.test(lineText[wordStart - 1])) {
      wordStart--;
    }
    let wordEnd = position.character;
    while (wordEnd < lineText.length && /[A-Za-z0-9_]/.test(lineText[wordEnd])) {
      wordEnd++;
    }
    const replaceRange = new vscode.Range(position.line, wordStart, position.line, wordEnd);

    const symbols = new Set<string>(UNITY_BUILTIN_DEFINES);
    for (const def of collectLocalDocumentDefines(document)) {
      symbols.add(def);
    }
    for (const def of collectCSharpProjectDefines(this.projectRoot, document.fileName)) {
      symbols.add(def);
    }

    const items: vscode.CompletionItem[] = [];
    for (const sym of symbols) {
      const ci = new vscode.CompletionItem(sym, vscode.CompletionItemKind.Constant);
      ci.detail = 'Unity / C# Preprocessor Symbol';
      ci.range = replaceRange;
      ci.insertText = sym;
      items.push(ci);
    }
    return items;
  }
}
