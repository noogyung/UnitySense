import * as vscode from 'vscode';
import type {
  UnityApiDatabase,
  UnityApiTypeEntry,
  UnityEventFunction,
} from '../contracts/index.ts';
import { maskCSharpCommentsAndStrings } from '../core/csharpLexer.ts';
import {
  extractClassInheritanceFromSource,
  filterMissingEvents,
  findEnclosingClassContext,
  isVersionCompatible,
  loadUnityApiDatabase,
  resolveUnityApiType,
  scanProjectInheritance,
  shortenCSharpType,
  type ClassContextInfo,
} from './events/unityEventCatalog.ts';
import {
  analyzeEventCompletionPrefix,
  buildEventCompletionDescriptors,
  buildEventQuickPickChoices,
  buildGeneratedEventsBlock,
  formatUnityEventMethod,
  type EventQuickPickChoice,
} from './events/unityEventStubBuilder.ts';

export {
  maskCSharpCommentsAndStrings,
  loadUnityApiDatabase,
  isVersionCompatible,
  shortenCSharpType,
  findEnclosingClassContext,
  resolveUnityApiType,
  formatUnityEventMethod,
  extractClassInheritanceFromSource,
  type ClassContextInfo,
};

export interface EventGeneratorOptions {
  apiDatabase?: UnityApiDatabase;
  projectRoot?: string;
  getEditorVersion?: () => string | undefined;
  getInheritanceMap?: () => ReadonlyMap<string, string[]>;
}

export class UnityEventCompletionProvider implements vscode.CompletionItemProvider {
  private readonly db: UnityApiDatabase;
  private readonly options: EventGeneratorOptions;
  private cachedProjectInheritance: Map<string, string[]> | null = null;

  constructor(options: EventGeneratorOptions = {}) {
    this.options = options;
    this.db = options.apiDatabase ?? loadUnityApiDatabase();
  }

  private buildCombinedInheritanceMap(documentText?: string): ReadonlyMap<string, string[]> {
    const explicit = this.options.getInheritanceMap?.();
    const combined = new Map<string, string[]>();
    if (explicit) {
      for (const [k, v] of explicit.entries()) {
        combined.set(k, v);
      }
    }

    const projectRoot = this.options.projectRoot;
    if (projectRoot) {
      if (!this.cachedProjectInheritance) {
        this.cachedProjectInheritance = scanProjectInheritance(projectRoot);
      }
      for (const [k, v] of this.cachedProjectInheritance.entries()) {
        if (!combined.has(k)) combined.set(k, v);
      }
    }

    if (documentText) {
      extractClassInheritanceFromSource(documentText, combined);
    }
    return combined;
  }

  public invalidateInheritanceCache(): void {
    this.cachedProjectInheritance = null;
  }

  public findUnityEventInfo(
    documentText: string,
    offsetInClass: number,
    methodName: string,
  ): { apiType: UnityApiTypeEntry; event: UnityEventFunction } | null {
    const classCtx = findEnclosingClassContext(documentText, offsetInClass);
    if (!classCtx) return null;
    const inheritanceMap = this.buildCombinedInheritanceMap(documentText);
    const apiType = resolveUnityApiType(classCtx.baseTypes, this.db, inheritanceMap);
    if (!apiType) return null;
    const ev = apiType.events.find((e) => e.name === methodName);
    return ev ? { apiType, event: ev } : null;
  }

  public getMissingEventsForDocument(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): { classCtx: ClassContextInfo; apiType: UnityApiTypeEntry; events: UnityEventFunction[] } | null {
    const text = document.getText();
    const offset = document.offsetAt(position);
    const classCtx = findEnclosingClassContext(text, offset);
    if (!classCtx) return null;

    const inheritanceMap = this.buildCombinedInheritanceMap(text);
    const apiType = resolveUnityApiType(classCtx.baseTypes, this.db, inheritanceMap);
    if (!apiType) return null;

    const editorVersion = this.options.getEditorVersion?.();
    const events = filterMissingEvents(apiType, classCtx.existingMethods, editorVersion);
    return { classCtx, apiType, events };
  }

  public provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    _token?: vscode.CancellationToken,
    context?: vscode.CompletionContext,
  ): vscode.CompletionItem[] | undefined {
    const enabled = vscode.workspace
      .getConfiguration('unitySense')
      .get<boolean>('completion.showEventSnippets', true);
    if (!enabled) return undefined;

    const rawLineBeforeCursor = document.lineAt(position.line).text.slice(0, position.character);
    const lineText = rawLineBeforeCursor.trimStart();
    if (lineText.startsWith('//') || lineText.startsWith('/*')) return undefined;

    const triggerKindChar =
      (vscode as unknown as { CompletionTriggerKind?: { TriggerCharacter: number } })
        .CompletionTriggerKind?.TriggerCharacter ?? 1;
    if (
      context?.triggerKind === triggerKindChar &&
      context.triggerCharacter === ' ' &&
      !/^\s*(?:(?:public|private|protected|internal|static|virtual|override|async|new)\s+)*(?:override|void|bool|float|int|IEnumerator|Awaitable|VisualElement|private|protected|public|internal|static|virtual|async|new)\s+$/.test(
        rawLineBeforeCursor,
      )
    ) {
      return undefined;
    }

    const missing = this.getMissingEventsForDocument(document, position);
    if (!missing || !missing.classCtx.isAtMemberDeclarationLevel) {
      return undefined;
    }

    const afterCursor = document.lineAt(position.line).text.slice(position.character);
    let nextNonEmptyLine: string | undefined;
    for (let ln = position.line + 1; ln < document.lineCount && ln <= position.line + 3; ln++) {
      const nextTrim = document.lineAt(ln).text.trim();
      if (!nextTrim) continue;
      nextNonEmptyLine = nextTrim;
      break;
    }

    const prefix = analyzeEventCompletionPrefix(
      rawLineBeforeCursor,
      afterCursor,
      position.character,
      nextNonEmptyLine,
    );
    if (!prefix) {
      return undefined;
    }

    const replaceRange = prefix.hasReplaceRange
      ? new vscode.Range(
          new vscode.Position(position.line, prefix.replaceStartCol),
          new vscode.Position(position.line, prefix.replaceEndCol),
        )
      : undefined;

    const descriptors = buildEventCompletionDescriptors(missing.events, missing.apiType, prefix);
    return descriptors.map((desc) => {
      const item = new vscode.CompletionItem(
        desc.label,
        desc.kind === 'snippet'
          ? vscode.CompletionItemKind.Snippet
          : vscode.CompletionItemKind.Method,
      );
      item.detail = desc.detail;
      item.documentation = new vscode.MarkdownString(desc.documentation);
      item.insertText = new vscode.SnippetString(desc.snippetText);
      if (replaceRange) {
        item.range = replaceRange;
      }
      if (desc.filterText !== undefined) {
        item.filterText = desc.filterText;
      }
      item.sortText = desc.sortText;
      if (desc.preselect !== undefined) {
        (item as vscode.CompletionItem & { preselect?: boolean }).preselect = desc.preselect;
      }
      return item;
    });
  }
}

export function registerGenerateEventFunctionsCommand(
  provider: UnityEventCompletionProvider,
): vscode.Disposable {
  return vscode.commands.registerCommand(
    'unitySense.generateEventFunctions',
    async (preselectedLabels?: string[]) => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.languageId !== 'csharp') {
        await vscode.window.showInformationMessage(
          '[UnitySense] C# 스크립트 파일 안에서만 유니티 이벤트 함수를 생성할 수 있습니다.',
        );
        return 0;
      }
      const doc = editor.document;
      const pos = editor.selection.active;
      const missing = provider.getMissingEventsForDocument(doc, pos);
      if (!missing || missing.events.length === 0) {
        await vscode.window.showInformationMessage(
          '[UnitySense] 현재 위치에서 생성 가능한 유니티 이벤트 함수가 없습니다. MonoBehaviour 등 유니티 클래스 내부에 커서를 두세요.',
        );
        return 0;
      }

      const choices: Array<vscode.QuickPickItem & EventQuickPickChoice> =
        buildEventQuickPickChoices(missing.events);

      let selected = preselectedLabels
        ? choices.filter((c) => preselectedLabels.includes(c.label))
        : ((await vscode.window.showQuickPick(choices, {
            canPickMany: true,
            placeHolder: `[UnitySense] ${missing.classCtx.className} 클래스에 생성할 유니티 이벤트 함수를 선택하세요 (복수 선택 가능)`,
          })) as typeof choices | undefined);

      if (!selected) return 0;
      if (!Array.isArray(selected)) selected = [selected];
      if (selected.length === 0) return 0;

      const closeBracePos = doc.positionAt(missing.classCtx.classCloseBraceOffset);
      const docText = doc.getText();
      const openLine = doc.positionAt(missing.classCtx.classOpenBraceOffset).line;
      let classIndent = '';
      const classKwPos = docText.lastIndexOf('class ', missing.classCtx.classOpenBraceOffset);
      if (classKwPos >= 0) {
        const classLineText = doc.lineAt(doc.positionAt(classKwPos).line).text;
        const m = /^(\s*)/.exec(classLineText);
        if (m) classIndent = m[1];
      } else if (openLine < doc.lineCount) {
        const m = /^(\s*)/.exec(doc.lineAt(openLine).text);
        if (m) classIndent = m[1];
      }
      const indentUnit = classIndent.includes('\t') ? '\t' : '    ';
      const memberIndent = `${classIndent}${indentUnit}`;

      const generatedText = buildGeneratedEventsBlock(selected, memberIndent, missing.apiType.fullName);

      const beforeCloseText =
        closeBracePos.character > 0
          ? doc.lineAt(closeBracePos.line).text.slice(0, closeBracePos.character).trim()
          : '';
      const insertPos =
        closeBracePos.character === 0 || beforeCloseText.length === 0
          ? new vscode.Position(closeBracePos.line, 0)
          : closeBracePos;
      const edit = new vscode.WorkspaceEdit();
      edit.insert(doc.uri, insertPos, generatedText);
      await vscode.workspace.applyEdit(edit);
      return selected.length;
    },
  );
}
