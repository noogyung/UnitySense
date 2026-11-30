import * as vscode from 'vscode';
import { UnityAsmdefProvider } from '../asmdef/unityAsmdefProvider.ts';
import type { UiToolkitElementRef } from '../completion/unityStringCompletionProvider.ts';
import { CodeAutoIndentManager, registerAutoIndentCommand } from '../editor/codeAutoIndent.ts';
import { CSharpInactiveBranchDecorator } from '../editor/csharpPreprocessorDecorator.ts';
import { registerUnityEditorCommands } from '../editor/unityEditorIntegration.ts';
import {
  registerGitBlameCommands,
  RiderGitBlameProvider,
} from '../git/riderGitBlameProvider.ts';
import {
  registerToggleRiderHighlightingCommand,
  RiderHighlightingManager,
} from '../theme/riderHighlightingManager.ts';
import {
  collectUiToolkitElements,
  UnityUssCompletionProvider,
  UnityUxmlDefinitionProvider,
} from '../uitoolkit/unityUiToolkitProvider.ts';

export interface EcosystemFeatureHandle {
  riderHighlightingManager: RiderHighlightingManager;
  gitBlameProvider: RiderGitBlameProvider;
  autoIndentManager: CodeAutoIndentManager;
  getUiToolkitElements: () => UiToolkitElementRef[];
  invalidateEcosystemCaches: () => void;
  disposables: vscode.Disposable[];
}

export async function registerEcosystemFeature(options: {
  extensionContext: vscode.ExtensionContext;
  projectRoot: string;
  enableWatchers: boolean;
}): Promise<EcosystemFeatureHandle> {
  const { extensionContext, projectRoot, enableWatchers } = options;
  const disposables: vscode.Disposable[] = [];

  let cachedUiElements: UiToolkitElementRef[] | null = null;
  const getUiToolkitElements = (): UiToolkitElementRef[] => {
    if (!cachedUiElements) {
      cachedUiElements = collectUiToolkitElements(projectRoot);
    }
    return cachedUiElements;
  };

  const asmdefProvider = new UnityAsmdefProvider(projectRoot);
  const asmdefDiagCollection = vscode.languages.createDiagnosticCollection('unitysense-asmdef');
  const asmdefDiagTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const updateAsmdefDiagnostics = (doc: vscode.TextDocument) => {
    if (!/\.(?:asmdef|asmref)$/i.test(doc.fileName)) return;
    asmdefDiagCollection.set(doc.uri, asmdefProvider.validateDocument(doc));
  };

  const scheduleAsmdefDiagnostics = (doc: vscode.TextDocument) => {
    if (!/\.(?:asmdef|asmref)$/i.test(doc.fileName)) return;
    if (!enableWatchers) {
      updateAsmdefDiagnostics(doc);
      return;
    }
    const key = doc.uri.toString();
    const existing = asmdefDiagTimers.get(key);
    if (existing) clearTimeout(existing);
    asmdefDiagTimers.set(
      key,
      setTimeout(() => {
        asmdefDiagTimers.delete(key);
        updateAsmdefDiagnostics(doc);
      }, 250),
    );
  };

  const invalidateEcosystemCaches = () => {
    asmdefProvider.invalidate();
    cachedUiElements = null;
    for (const openDoc of vscode.workspace.textDocuments) {
      updateAsmdefDiagnostics(openDoc);
    }
  };

  const ussCompletionProvider = new UnityUssCompletionProvider(getUiToolkitElements);
  const uxmlDefinitionProvider = new UnityUxmlDefinitionProvider(projectRoot, getUiToolkitElements);
  const ASMDEF_SELECTOR: vscode.DocumentSelector = [{ pattern: '**/*.{asmdef,asmref}' }];
  const USS_SELECTOR: vscode.DocumentSelector = [{ language: 'uss' }, { pattern: '**/*.uss' }];
  const UXML_SELECTOR: vscode.DocumentSelector = [{ language: 'uxml' }, { pattern: '**/*.uxml' }];

  const riderHighlightingManager = new RiderHighlightingManager(extensionContext);
  await riderHighlightingManager.initialize();
  const gitBlameProvider = new RiderGitBlameProvider(undefined, extensionContext);
  const autoIndentManager = new CodeAutoIndentManager();
  const csharpInactiveDecorator = new CSharpInactiveBranchDecorator(projectRoot);

  disposables.push(
    riderHighlightingManager,
    registerToggleRiderHighlightingCommand(riderHighlightingManager),
    gitBlameProvider,
    ...registerGitBlameCommands(gitBlameProvider),
    autoIndentManager,
    registerAutoIndentCommand(autoIndentManager),
    csharpInactiveDecorator,
    asmdefProvider,
    asmdefDiagCollection,
    new vscode.Disposable(() => {
      for (const t of asmdefDiagTimers.values()) clearTimeout(t);
      asmdefDiagTimers.clear();
    }),
    vscode.languages.registerDefinitionProvider(ASMDEF_SELECTOR, asmdefProvider),
    vscode.languages.registerCompletionItemProvider(ASMDEF_SELECTOR, asmdefProvider, '"', '[', ',', ' '),
    vscode.languages.registerCompletionItemProvider(USS_SELECTOR, ussCompletionProvider, ':', '.', '#', '-'),
    vscode.languages.registerDefinitionProvider(UXML_SELECTOR, uxmlDefinitionProvider),
    ...registerUnityEditorCommands(projectRoot),
    vscode.workspace.onDidOpenTextDocument((doc) => updateAsmdefDiagnostics(doc)),
    vscode.workspace.onDidChangeTextDocument((e) => scheduleAsmdefDiagnostics(e.document)),
    ...(typeof vscode.workspace.onDidCloseTextDocument === 'function'
      ? [
          vscode.workspace.onDidCloseTextDocument((doc) => {
            const key = doc.uri.toString();
            const aTimer = asmdefDiagTimers.get(key);
            if (aTimer) {
              clearTimeout(aTimer);
              asmdefDiagTimers.delete(key);
            }
            if (/\.(?:asmdef|asmref)$/i.test(doc.fileName)) {
              asmdefDiagCollection.delete(doc.uri);
            }
          }),
        ]
      : []),
  );

  const langWithInlayHints = vscode.languages as unknown as {
    registerInlayHintsProvider?: (
      selector: vscode.DocumentSelector,
      provider: vscode.InlayHintsProvider,
    ) => vscode.Disposable;
  };
  if (typeof langWithInlayHints.registerInlayHintsProvider === 'function') {
    disposables.push(langWithInlayHints.registerInlayHintsProvider(ASMDEF_SELECTOR, asmdefProvider));
  }

  for (const openDoc of vscode.workspace.textDocuments) {
    updateAsmdefDiagnostics(openDoc);
  }

  return {
    riderHighlightingManager,
    gitBlameProvider,
    autoIndentManager,
    getUiToolkitElements,
    invalidateEcosystemCaches,
    disposables,
  };
}
