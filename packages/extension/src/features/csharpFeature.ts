import * as vscode from 'vscode';
import { UnityCSharpCodeActionProvider } from '../analyzers/csharpCodeActionProvider.ts';
import { collectUnityCSharpDiagnostics } from '../analyzers/csharpDiagnosticsProvider.ts';
import {
  registerCSharpGoToDefinitionCommand,
  UnityCSharpDefinitionProvider,
} from '../completion/unityCSharpDefinitionProvider.ts';
import { UnityCSharpPreprocessorCompletionProvider } from '../completion/unityCSharpPreprocessorCompletionProvider.ts';
import {
  registerGenerateEventFunctionsCommand,
  UnityEventCompletionProvider,
} from '../completion/unityEventGenerator.ts';
import {
  detectApiParenOrStringContext,
  type UiToolkitElementRef,
  UnityStringCompletionProvider,
} from '../completion/unityStringCompletionProvider.ts';
import type { ProjectSettingsCache, ShaderSymbolIndex, UnityApiDatabase } from '../contracts/index.ts';
import type { ProjectSettingsWatcher } from '../watchers/projectSettingsWatcher.ts';

export const CSHARP_SELECTOR: vscode.DocumentSelector = [{ language: 'csharp' }];

export interface CSharpFeatureHandle {
  stringCompletionProvider: UnityStringCompletionProvider;
  eventCompletionProvider: UnityEventCompletionProvider;
  updateCSharpDiagnostics: (doc: vscode.TextDocument) => Promise<void>;
  scheduleCSharpDiagnostics: (doc: vscode.TextDocument) => void;
  disposables: vscode.Disposable[];
}

export function registerCSharpFeature(options: {
  projectRoot: string;
  editorVersion: string;
  getEditorVersion: () => string;
  apiDatabase: UnityApiDatabase;
  settingsWatcher: ProjectSettingsWatcher;
  getShaderIndex: () => ShaderSymbolIndex;
  getProjectShaderKeywords: () => string[];
  getUiToolkitElements: () => UiToolkitElementRef[];
  enableWatchers: boolean;
}): CSharpFeatureHandle {
  const {
    projectRoot,
    getEditorVersion,
    apiDatabase,
    settingsWatcher,
    getShaderIndex,
    getProjectShaderKeywords,
    getUiToolkitElements,
    enableWatchers,
  } = options;

  const disposables: vscode.Disposable[] = [];
  const csharpDiagnosticCollection = vscode.languages.createDiagnosticCollection('unitysense-csharp');
  const csharpDiagTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const suggestTimers = new Set<ReturnType<typeof setTimeout>>();
  const latestDiagnosticVersion = new Map<string, number>();
  const lastRoslynPerfKeyByUri = new Map<string, string>();

  const getRoslynPerfLinesKey = (uri: vscode.Uri): string => {
    const getDiags = (
      vscode.languages as unknown as {
        getDiagnostics?: (u: vscode.Uri) => readonly vscode.Diagnostic[];
      }
    ).getDiagnostics;
    if (typeof getDiags !== 'function') return '';
    const lines = new Set<number>();
    for (const existing of getDiags(uri) ?? []) {
      if (existing.source === 'UnitySense') continue;
      const codeStr =
        typeof existing.code === 'object' && existing.code !== null && 'value' in existing.code
          ? String(existing.code.value)
          : String(existing.code ?? '');
      if (codeStr === 'UB1001' || codeStr === 'UB1002') {
        lines.add(existing.range.start.line);
      }
    }
    return [...lines].sort((a, b) => a - b).join(',');
  };

  const updateCSharpDiagnostics = async (doc: vscode.TextDocument): Promise<void> => {
    if (doc.languageId !== 'csharp') return;
    const enabled = vscode.workspace
      .getConfiguration('unitySense')
      .get<boolean>('analyzers.enabled', true);
    const uriStr = doc.uri.toString();
    if (!enabled) {
      csharpDiagnosticCollection.delete(doc.uri);
      return;
    }
    const targetVersion = typeof doc.version === 'number' ? doc.version : 0;
    latestDiagnosticVersion.set(uriStr, targetVersion);
    try {
      lastRoslynPerfKeyByUri.set(uriStr, getRoslynPerfLinesKey(doc.uri));
      const diags = await collectUnityCSharpDiagnostics(
        doc,
        settingsWatcher.getCache(),
        undefined,
        projectRoot,
      );
      if (latestDiagnosticVersion.get(uriStr) !== targetVersion) {
        return;
      }
      csharpDiagnosticCollection.set(doc.uri, diags);
    } catch {
      // Ignore transient document/LSP errors
    }
  };

  const scheduleCSharpDiagnostics = (doc: vscode.TextDocument) => {
    if (doc.languageId !== 'csharp') return;
    if (!enableWatchers) {
      void updateCSharpDiagnostics(doc);
      return;
    }
    const key = doc.uri.toString();
    const existing = csharpDiagTimers.get(key);
    if (existing) clearTimeout(existing);
    csharpDiagTimers.set(
      key,
      setTimeout(() => {
        csharpDiagTimers.delete(key);
        void updateCSharpDiagnostics(doc);
      }, 250),
    );
  };

  const eventCompletionProvider = new UnityEventCompletionProvider({
    apiDatabase,
    projectRoot,
    getEditorVersion,
  });

  const stringCompletionProvider = new UnityStringCompletionProvider(
    () => settingsWatcher.getCache(),
    getShaderIndex,
    {
      getInputActions: () => settingsWatcher.getInputActions(),
      getResourcePaths: () => settingsWatcher.getResourcePaths(),
      getShaderKeywords: getProjectShaderKeywords,
      getUiToolkitElements,
    },
  );

  const csharpCodeActionProvider = new UnityCSharpCodeActionProvider();
  const csharpDefinitionProvider = new UnityCSharpDefinitionProvider({
    projectRoot,
    getCache: () => settingsWatcher.getCache(),
    getUiToolkitElements,
  });
  const preprocessorCompletionProvider = new UnityCSharpPreprocessorCompletionProvider(projectRoot);

  disposables.push(
    csharpDiagnosticCollection,
    csharpDefinitionProvider,
    new vscode.Disposable(() => {
      for (const t of csharpDiagTimers.values()) clearTimeout(t);
      csharpDiagTimers.clear();
      for (const t of suggestTimers) clearTimeout(t);
      suggestTimers.clear();
      latestDiagnosticVersion.clear();
      lastRoslynPerfKeyByUri.clear();
    }),
    ...(typeof (vscode.languages as unknown as { onDidChangeDiagnostics?: unknown }).onDidChangeDiagnostics === 'function'
      ? [
          (
            vscode.languages as unknown as {
              onDidChangeDiagnostics: (cb: (e: { uris: readonly vscode.Uri[] }) => void) => vscode.Disposable;
            }
          ).onDidChangeDiagnostics((e) => {
            for (const uri of e.uris) {
              const uriStr = uri.toString();
              const openDoc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uriStr);
              if (!openDoc || openDoc.languageId !== 'csharp') continue;
              const nextKey = getRoslynPerfLinesKey(uri);
              if (nextKey !== (lastRoslynPerfKeyByUri.get(uriStr) ?? '')) {
                lastRoslynPerfKeyByUri.set(uriStr, nextKey);
                scheduleCSharpDiagnostics(openDoc);
              }
            }
          }),
        ]
      : []),
    vscode.workspace.onDidChangeConfiguration(async (e) => {
      if (e.affectsConfiguration('unitySense.analyzers.enabled')) {
        for (const openDoc of vscode.workspace.textDocuments) {
          if (openDoc.languageId === 'csharp') {
            await updateCSharpDiagnostics(openDoc);
          }
        }
      }
    }),
    ...(typeof vscode.workspace.onDidCloseTextDocument === 'function'
      ? [
          vscode.workspace.onDidCloseTextDocument((doc) => {
            const key = doc.uri.toString();
            const cTimer = csharpDiagTimers.get(key);
            if (cTimer) {
              clearTimeout(cTimer);
              csharpDiagTimers.delete(key);
            }
            latestDiagnosticVersion.delete(key);
            lastRoslynPerfKeyByUri.delete(key);
            if (doc.languageId === 'csharp') {
              csharpDiagnosticCollection.delete(doc.uri);
            }
          }),
        ]
      : []),
    vscode.workspace.onDidChangeTextDocument((e) => {
      scheduleCSharpDiagnostics(e.document);
      const changeReason = (e as { reason?: number }).reason;
      const reasonEnum = (
        vscode as unknown as { TextDocumentChangeReason?: { Undo: number; Redo: number } }
      ).TextDocumentChangeReason;
      const isUndoOrRedo =
        changeReason !== undefined &&
        reasonEnum !== undefined &&
        (changeReason === reasonEnum.Undo || changeReason === reasonEnum.Redo);
      if (
        enableWatchers &&
        !isUndoOrRedo &&
        e.document.languageId === 'csharp' &&
        e.contentChanges.length > 0 &&
        vscode.window.activeTextEditor?.document.uri.toString() === e.document.uri.toString()
      ) {
        const lastChange = e.contentChanges[e.contentChanges.length - 1];
        if (
          lastChange.text === '"' ||
          lastChange.text === '""' ||
          lastChange.text === '(' ||
          lastChange.text === '()' ||
          lastChange.text === ',' ||
          lastChange.text === ', '
        ) {
          const afterOffset =
            lastChange.text === '""' || lastChange.text === '()'
              ? e.document.offsetAt(lastChange.range.start) + 1
              : e.document.offsetAt(lastChange.range.start) + lastChange.text.length;
          const cursorPos = e.document.positionAt(afterOffset);
          const startLine = Math.max(0, cursorPos.line - 3);
          const snippet = e.document.getText(
            new vscode.Range(new vscode.Position(startLine, 0), cursorPos),
          );
          if (detectApiParenOrStringContext(snippet, e.document.getText())) {
            const suggestTimer = setTimeout(() => {
              suggestTimers.delete(suggestTimer);
              void vscode.commands.executeCommand('editor.action.triggerSuggest');
            }, 20);
            suggestTimers.add(suggestTimer);
          }
        }
      }
    }),
    vscode.languages.registerCompletionItemProvider(
      CSHARP_SELECTOR,
      stringCompletionProvider,
      '"',
      '(',
      ',',
      ' ',
    ),
    vscode.languages.registerCompletionItemProvider(
      CSHARP_SELECTOR,
      eventCompletionProvider,
      ' ',
    ),
    vscode.languages.registerCompletionItemProvider(
      CSHARP_SELECTOR,
      preprocessorCompletionProvider,
      '_',
      ' ',
      '!',
      '&',
      '|',
      '(',
    ),
    vscode.languages.registerCodeActionsProvider(
      CSHARP_SELECTOR,
      csharpCodeActionProvider,
      { providedCodeActionKinds: UnityCSharpCodeActionProvider.providedCodeActionKinds },
    ),
    vscode.languages.registerDefinitionProvider(CSHARP_SELECTOR, csharpDefinitionProvider),
    registerCSharpGoToDefinitionCommand(csharpDefinitionProvider),
    registerGenerateEventFunctionsCommand(eventCompletionProvider),
  );

  return {
    stringCompletionProvider,
    eventCompletionProvider,
    updateCSharpDiagnostics,
    scheduleCSharpDiagnostics,
    disposables,
  };
}
