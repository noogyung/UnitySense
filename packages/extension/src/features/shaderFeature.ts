import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { IncludeDependencyGraph } from '../../../shader-lsp/src/indexer/hlslIncludeGraph.ts';
import { ShaderCompletionProvider } from '../../../shader-lsp/src/providers/completionProvider.ts';
import { ShaderDefinitionProvider } from '../../../shader-lsp/src/providers/definitionProvider.ts';
import { ShaderHoverProvider } from '../../../shader-lsp/src/providers/hoverProvider.ts';
import {
  isShaderFilePath,
  SHADER_FILE_EXTENSIONS,
  SHADER_LANGUAGE_IDS,
} from '../../../shader-lsp/src/vfs/virtualPathResolver.ts';
import type { ShaderSymbolIndex, UnityProjectContext } from '../contracts/index.ts';
import {
  findCustomEditorAtPosition,
  invalidateCustomEditorCache,
  resolveCustomEditorDefinition,
  isBuiltInCompiledShaderGui,
} from '../shader/shaderCustomEditorResolver.ts';
import {
  collectUnifiedShaderDiagnostics,
  computeShaderCompletionReplaceRange,
  SHADER_SEMANTIC_TOKEN_MODIFIERS,
  SHADER_SEMANTIC_TOKEN_TYPES,
  ShaderDocumentColorProvider,
  ShaderDocumentHighlightProvider,
  ShaderDocumentSymbolProvider,
  ShaderFoldingRangeProvider,
  ShaderReferenceProvider,
  ShaderRenameProvider,
  ShaderSemanticTokensProvider,
  ShaderSignatureHelpProvider,
} from '../shader/shaderEditorProviders.ts';
import { ShaderExplorerProvider } from '../shader/shaderExplorerView.ts';
import {
  findFallbackOrUsePassAtPosition,
  invalidateShaderNameCache,
  resolveShaderDefinitionByName,
} from '../shader/shaderFallbackResolver.ts';
import { ShaderFormattingProvider } from '../shader/shaderFormatter.ts';
import {
  analyzeShaderVariants,
  buildShaderPreprocessorKeywordCompletions,
  type DocResolveIncludeTextFn,
  isShaderDocument,
  ShaderKeywordContextStatusBar,
  ShaderVariantCodeLensProvider,
} from '../shader/shaderKeywordContextStatusBar.ts';
import { executeShaderLiveTestCommand } from '../shader/shaderLiveTester.ts';
import { UnityShaderLogDiagnosticsProvider } from '../shader/unityShaderLogDiagnostics.ts';
import { createShaderLspClient, type ShaderLspClientHandle } from './shaderLspClient.ts';

export const SHADER_EXT_GLOB = `**/*.{${SHADER_FILE_EXTENSIONS.map((e) => e.slice(1)).join(',')}}`;
export const SHADER_SELECTOR: vscode.DocumentSelector = [
  ...SHADER_LANGUAGE_IDS.map((language) => ({ language })),
  { pattern: SHADER_EXT_GLOB },
];

export function walkShaderFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkShaderFiles(full, out);
    } else if (entry.isFile() && isShaderFilePath(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

export interface ShaderFeatureHandle {
  shaderGraph: IncludeDependencyGraph;
  shaderDefinitionProvider: ShaderDefinitionProvider;
  shaderCompletionProvider: ShaderCompletionProvider;
  shaderHoverProvider: ShaderHoverProvider;
  shaderVariantCodeLensProvider: ShaderVariantCodeLensProvider;
  shaderKeywordStatusBar: ShaderKeywordContextStatusBar;
  shaderExplorerProvider: ShaderExplorerProvider;
  lspClient: ShaderLspClientHandle;
  getShaderIndex: () => ShaderSymbolIndex;
  getProjectShaderKeywords: () => string[];
  invalidateCaches: () => void;
  updateShaderDiagnostics: (doc: vscode.TextDocument) => void;
  scheduleShaderDiagnostics: (doc: vscode.TextDocument) => void;
  updateContext: (nextCtx: UnityProjectContext) => void;
  disposables: vscode.Disposable[];
}

export function registerShaderFeature(options: {
  extensionContext: vscode.ExtensionContext;
  unityContext: UnityProjectContext;
  getActiveContext: () => UnityProjectContext;
  enableWatchers: boolean;
  shaderLiveOutputChannel?: vscode.OutputChannel;
  disableLspClient?: boolean;
}): ShaderFeatureHandle {
  const { extensionContext, unityContext, getActiveContext, enableWatchers, shaderLiveOutputChannel } = options;
  const disposables: vscode.Disposable[] = [];

  const shaderGraph = new IncludeDependencyGraph(unityContext);
  shaderGraph.registerWorkspaceShaderFiles(walkShaderFiles(path.join(unityContext.projectRoot, 'Assets')));
  const shaderDefinitionProvider = new ShaderDefinitionProvider(shaderGraph);
  const shaderCompletionProvider = new ShaderCompletionProvider(shaderGraph);
  const shaderHoverProvider = new ShaderHoverProvider(shaderGraph);
  const shaderDiagnosticCollection = vscode.languages.createDiagnosticCollection('unitysense-shader');
  const lspClient = createShaderLspClient({
    context: extensionContext,
    unityContext,
    disabled: options.disableLspClient,
  });

  const unityShaderLogProvider = new UnityShaderLogDiagnosticsProvider({
    projectRoot: unityContext.projectRoot,
    enableWatch: enableWatchers,
    onDidUpdate: () => {
      for (const openDoc of vscode.workspace.textDocuments) {
        updateShaderDiagnostics(openDoc);
      }
    },
  });

  const updateShaderDiagnostics = (doc: vscode.TextDocument) => {
    if (!isShaderDocument(doc)) return;
    const diagsEnabled = vscode.workspace
      .getConfiguration('unitySense')
      .get<boolean>('shader.diagnostics.enabled', true);
    if (!diagsEnabled) {
      shaderDiagnosticCollection.delete(doc.uri);
      return;
    }
    const unified = collectUnifiedShaderDiagnostics(doc, shaderGraph, unityShaderLogProvider);
    shaderDiagnosticCollection.set(doc.uri, unified.diagnostics);
  };

  let cachedShaderIndex: ShaderSymbolIndex | null = null;
  let cachedShaderKeywords: string[] | null = null;
  const getShaderIndex = (): ShaderSymbolIndex => {
    if (cachedShaderIndex) return cachedShaderIndex;
    const activeCtx = getActiveContext();
    const files = walkShaderFiles(path.join(activeCtx.projectRoot, 'Assets'));
    cachedShaderIndex = shaderGraph.buildShaderSymbolIndex(files);
    return cachedShaderIndex;
  };

  const getProjectShaderKeywords = (): string[] => {
    if (cachedShaderKeywords !== null) return cachedShaderKeywords;
    const activeCtx = getActiveContext();
    const files = walkShaderFiles(path.join(activeCtx.projectRoot, 'Assets'));
    const kwSet = new Set<string>();
    for (const file of files) {
      try {
        const analysis = analyzeShaderVariants(fs.readFileSync(file, 'utf8'));
        for (const kw of analysis.allKeywords) kwSet.add(kw);
      } catch {
        // Ignore unreadable shader
      }
    }
    cachedShaderKeywords = Array.from(kwSet);
    return cachedShaderKeywords;
  };

  const resolveIncludeText: DocResolveIncludeTextFn = (docUri, includePath, fromUri) => {
    const fromFs =
      fromUri && !fromUri.startsWith('Packages/') && !fromUri.startsWith('Assets/')
        ? shaderGraph.normalizeFilePath(fromUri)
        : docUri.fsPath;
    const resolved = shaderGraph.getResolver().resolve(includePath, fromFs);
    if (resolved.physicalPath && fs.existsSync(resolved.physicalPath)) {
      try {
        return {
          text: fs.readFileSync(resolved.physicalPath, 'utf8'),
          resolvedPath: resolved.physicalPath,
        };
      } catch {
        return undefined;
      }
    }
    return undefined;
  };

  const shaderVariantCodeLensProvider = new ShaderVariantCodeLensProvider({ resolveIncludeText });

  const shaderKeywordStatusBar = new ShaderKeywordContextStatusBar({
    onKeywordsChanged: (uri, keywords) => {
      shaderHoverProvider.setActiveKeywords(keywords, uri?.toString());
      lspClient.sendKeywords(Array.from(keywords), uri?.toString());
      shaderVariantCodeLensProvider.refresh();
    },
    getDefinedMacros: (uri) => {
      const macros = new Set<string>();
      const walk = shaderGraph.collectReachableFiles(uri.toString());
      const zeroDefineRe = /^#define\s+[A-Za-z_][A-Za-z0-9_]*\s+\(?\s*0\s*\)?$/;
      for (const file of walk.files.slice(1)) {
        for (const sym of file.symbols) {
          if (sym.kind !== 'macro') continue;
          if (sym.signature && zeroDefineRe.test(sym.signature.trim())) continue;
          macros.add(sym.name);
        }
      }
      return macros;
    },
    resolveIncludeText,
  });

  const shaderExplorerProvider = new ShaderExplorerProvider(
    () => getActiveContext().projectRoot,
    shaderGraph,
    { resolveIncludeText },
  );

  const shaderDiagTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const scheduleShaderDiagnostics = (doc: vscode.TextDocument) => {
    if (!isShaderDocument(doc)) return;
    if (!enableWatchers) {
      updateShaderDiagnostics(doc);
      return;
    }
    const key = doc.uri.toString();
    const existing = shaderDiagTimers.get(key);
    if (existing) clearTimeout(existing);
    shaderDiagTimers.set(
      key,
      setTimeout(() => {
        shaderDiagTimers.delete(key);
        updateShaderDiagnostics(doc);
      }, 200),
    );
  };

  disposables.push(
    lspClient,
    shaderDiagnosticCollection,
    unityShaderLogProvider,
    shaderVariantCodeLensProvider,
    shaderKeywordStatusBar,
    shaderExplorerProvider,
    new vscode.Disposable(() => {
      for (const t of shaderDiagTimers.values()) clearTimeout(t);
      shaderDiagTimers.clear();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('unitySense.codeLens.enabled')) {
        shaderVariantCodeLensProvider.refresh();
      }
      if (e.affectsConfiguration('unitySense.shader.diagnostics.enabled')) {
        for (const openDoc of vscode.workspace.textDocuments) {
          updateShaderDiagnostics(openDoc);
        }
      }
    }),
    ...(typeof vscode.window.onDidChangeActiveTextEditor === 'function'
      ? [
          vscode.window.onDidChangeActiveTextEditor((editor) => {
            if (editor && isShaderDocument(editor.document)) {
              updateShaderDiagnostics(editor.document);
            }
          }),
        ]
      : []),
    ...(typeof vscode.workspace.onDidCloseTextDocument === 'function'
      ? [
          vscode.workspace.onDidCloseTextDocument((doc) => {
            const key = doc.uri.toString();
            const sTimer = shaderDiagTimers.get(key);
            if (sTimer) {
              clearTimeout(sTimer);
              shaderDiagTimers.delete(key);
            }
            if (isShaderDocument(doc)) {
              shaderGraph.closeOpenDocument(key);
              shaderDiagnosticCollection.delete(doc.uri);
            }
          }),
        ]
      : []),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (isShaderDocument(doc)) {
        cachedShaderIndex = null;
        cachedShaderKeywords = null;
        shaderExplorerProvider.refresh();
        unityShaderLogProvider.markDocumentSaved(doc);
        updateShaderDiagnostics(doc);
      } else if (doc.fileName.toLowerCase().endsWith('.cs')) {
        invalidateCustomEditorCache(unityContext.projectRoot, doc.fileName);
        for (const openDoc of vscode.workspace.textDocuments) {
          updateShaderDiagnostics(openDoc);
        }
      }
    }),
    ...(typeof (
      vscode.window as unknown as {
        onDidChangeWindowState?: (cb: (state: { focused: boolean }) => void) => vscode.Disposable;
      }
    ).onDidChangeWindowState === 'function'
      ? [
          (
            vscode.window as unknown as {
              onDidChangeWindowState: (
                cb: (state: { focused: boolean }) => void,
              ) => vscode.Disposable;
            }
          ).onDidChangeWindowState((state) => {
            if (!state.focused) return;
            for (const openDoc of vscode.workspace.textDocuments) {
              updateShaderDiagnostics(openDoc);
            }
          }),
        ]
      : []),
    vscode.languages.registerDefinitionProvider(SHADER_SELECTOR, {
      provideDefinition(doc: vscode.TextDocument, pos: vscode.Position) {
        const docText = doc.getText();
        const customEditorDir = findCustomEditorAtPosition(docText, pos.line, pos.character);
        if (customEditorDir) {
          const defLocs = resolveCustomEditorDefinition(
            shaderGraph.getResolver(),
            customEditorDir.name,
            doc.uri.fsPath,
          );
          if (defLocs.length > 0) {
            return defLocs.map(
              (loc) =>
                new vscode.Location(
                  vscode.Uri.file(loc.filePath),
                  new vscode.Range(loc.line, loc.column, loc.line, loc.endColumn),
                ),
            );
          }
        }

        const fallbackTarget = findFallbackOrUsePassAtPosition(docText, pos.line, pos.character);
        if (fallbackTarget) {
          const shaderLoc = resolveShaderDefinitionByName(
            shaderGraph.getResolver(),
            fallbackTarget.shaderName,
            fallbackTarget.passName,
            doc.uri.fsPath,
          );
          if (shaderLoc) {
            return [
              new vscode.Location(
                vscode.Uri.file(shaderLoc.filePath),
                new vscode.Range(shaderLoc.line, shaderLoc.column, shaderLoc.line, shaderLoc.endColumn),
              ),
            ];
          }
        }

        if (lspClient.isRunning()) {
          return undefined;
        }

        const locs = shaderDefinitionProvider.provideDefinition(
          doc.uri.toString(),
          { line: pos.line, character: pos.character },
          docText,
        );
        return locs.map(
          (l) =>
            new vscode.Location(
              vscode.Uri.parse(l.uri),
              new vscode.Range(
                l.range.start.line,
                l.range.start.character,
                l.range.end.line,
                l.range.end.character,
              ),
            ),
        );
      },
    }),
    vscode.commands.registerCommand('unitySense.shaderGoToDefinition', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || !isShaderDocument(editor.document)) {
        await vscode.commands.executeCommand('editor.action.revealDefinition');
        return;
      }

      const doc = editor.document;
      const pos = editor.selection.active;
      const docText = doc.getText();

      const customEditorDir = findCustomEditorAtPosition(docText, pos.line, pos.character);
      if (customEditorDir) {
        const defLocs = resolveCustomEditorDefinition(
          shaderGraph.getResolver(),
          customEditorDir.name,
          doc.uri.fsPath,
        );
        if (defLocs.length > 0) {
          const first = defLocs[0];
          const targetDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(first.filePath));
          await vscode.window.showTextDocument(targetDoc, {
            selection: new vscode.Range(first.line, first.column, first.line, first.endColumn),
          });
        } else if (isBuiltInCompiledShaderGui(customEditorDir.name)) {
          void vscode.window.showInformationMessage(
            `[UnitySense] '${customEditorDir.name}'은(는) Unity 엔진 내장(UnityEditor.dll) 컴파일 ShaderGUI입니다.`,
          );
        } else {
          void vscode.window.showInformationMessage(
            `[UnitySense] CustomEditor 클래스 '${customEditorDir.name}'의 C# 파일을 프로젝트 또는 패키지에서 찾을 수 없습니다.`,
          );
        }
        return;
      }

      const fallbackTarget = findFallbackOrUsePassAtPosition(docText, pos.line, pos.character);
      if (fallbackTarget) {
        const shaderLoc = resolveShaderDefinitionByName(
          shaderGraph.getResolver(),
          fallbackTarget.shaderName,
          fallbackTarget.passName,
          doc.uri.fsPath,
        );
        if (shaderLoc) {
          const targetDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(shaderLoc.filePath));
          await vscode.window.showTextDocument(targetDoc, {
            selection: new vscode.Range(
              shaderLoc.line,
              shaderLoc.column,
              shaderLoc.line,
              shaderLoc.endColumn,
            ),
          });
        } else {
          void vscode.window.showInformationMessage(
            `[UnitySense] '${fallbackTarget.shaderName}'은(는) Unity 엔진 내장(Built-in) 셰이더이거나 프로젝트/패키지 내에 원본 .shader 파일이 없습니다.`,
          );
        }
        return;
      }

      await vscode.commands.executeCommand('editor.action.revealDefinition');
    }),
    vscode.languages.registerCompletionItemProvider(
      SHADER_SELECTOR,
      {
        provideCompletionItems(doc: vscode.TextDocument, pos: vscode.Position) {
          const keywordToggleItems = buildShaderPreprocessorKeywordCompletions(
            doc,
            pos,
            shaderKeywordStatusBar,
          );
          if (keywordToggleItems && keywordToggleItems.length > 0) {
            return keywordToggleItems;
          }
          if (lspClient.isRunning()) {
            return undefined;
          }

          const lineText = doc.lineAt(pos.line).text;
          const replaceRange = computeShaderCompletionReplaceRange(
            lineText,
            pos.line,
            pos.character,
          );
          const hasTrailingCallParen =
            replaceRange !== undefined && lineText[replaceRange.end.character] === '(';

          const items = shaderCompletionProvider.provideCompletionItems(
            doc.uri.toString(),
            { line: pos.line, character: pos.character },
            doc.getText(),
          );
          return items.map((item) => {
            const mappedKind =
              typeof item.kind === 'number'
                ? (Math.max(0, item.kind - 1) as vscode.CompletionItemKind)
                : undefined;
            const ci = new vscode.CompletionItem(item.label, mappedKind);
            ci.detail = item.detail;
            if (replaceRange) {
              ci.range = replaceRange;
            }
            if (typeof item.documentation === 'string') {
              ci.documentation = item.documentation;
            } else if (item.documentation && typeof item.documentation === 'object' && 'value' in item.documentation) {
              ci.documentation = new vscode.MarkdownString(String(item.documentation.value));
            }
            if (item.insertText) {
              if (
                hasTrailingCallParen &&
                item.insertText.includes('(') &&
                item.insertText.endsWith(')')
              ) {
                ci.insertText = item.label;
              } else {
                ci.insertText =
                  item.insertTextFormat === 2
                    ? new vscode.SnippetString(item.insertText)
                    : item.insertText;
              }
            }
            if (item.filterText) ci.filterText = item.filterText;
            if (item.sortText) ci.sortText = item.sortText;
            if (Array.isArray(item.additionalTextEdits) && item.additionalTextEdits.length > 0) {
              ci.additionalTextEdits = item.additionalTextEdits.map((te) =>
                vscode.TextEdit.replace(
                  new vscode.Range(
                    te.range.start.line,
                    te.range.start.character,
                    te.range.end.line,
                    te.range.end.character,
                  ),
                  te.newText,
                ),
              );
            }
            return ci;
          });
        },
      },
      '"',
      '/',
      '.',
      '#',
      '_',
      ' ',
      '[',
    ),
    vscode.languages.registerHoverProvider(SHADER_SELECTOR, {
      provideHover(doc: vscode.TextDocument, pos: vscode.Position) {
        if (lspClient.isRunning()) {
          return undefined;
        }
        const hover = shaderHoverProvider.provideHover(
          doc.uri.toString(),
          { line: pos.line, character: pos.character },
          doc.getText(),
          unityContext.projectRoot,
        );
        if (!hover) return undefined;
        const val =
          typeof hover.contents === 'string'
            ? hover.contents
            : 'value' in hover.contents
              ? String(hover.contents.value)
              : '';
        return new vscode.Hover(new vscode.MarkdownString(val));
      },
    }),
    vscode.languages.registerCodeLensProvider(SHADER_SELECTOR, shaderVariantCodeLensProvider),
  );

  const langWithLinks = vscode.languages as unknown as {
    registerDocumentLinkProvider?: (
      selector: vscode.DocumentSelector,
      provider: { provideDocumentLinks: (doc: vscode.TextDocument) => unknown[] },
    ) => vscode.Disposable;
  };
  const DocLinkCtor = (vscode as unknown as {
    DocumentLink?: new (
      range: vscode.Range,
      target?: vscode.Uri,
    ) => { range: vscode.Range; target?: vscode.Uri; tooltip?: string };
  }).DocumentLink;

  if (typeof langWithLinks.registerDocumentLinkProvider === 'function') {
    disposables.push(
      langWithLinks.registerDocumentLinkProvider(SHADER_SELECTOR, {
        provideDocumentLinks(doc: vscode.TextDocument) {
          shaderGraph.setOpenDocumentContent(doc.uri.toString(), doc.getText());
          const filePath = shaderGraph.normalizeFilePath(doc.uri.toString());
          const parsed = shaderGraph.getOrParseFile(filePath);
          if (!parsed) return [];
          const links: unknown[] = [];
          for (const inc of parsed.includes) {
            const resolved = shaderGraph.getResolver().resolve(inc.rawPath, filePath);
            if (!resolved.physicalPath) continue;
            const range = new vscode.Range(
              inc.line,
              inc.pathStartColumn,
              inc.line,
              inc.pathEndColumn,
            );
            const target = vscode.Uri.file(resolved.physicalPath);
            const link = DocLinkCtor
              ? new DocLinkCtor(range, target)
              : { range, target, tooltip: '' };
            link.tooltip = `[UnitySense] 클릭하여 셰이더 파일 열기: ${resolved.physicalPath}`;
            links.push(link);
          }
          return links;
        },
      }),
    );
  }

  const semanticLegend = new vscode.SemanticTokensLegend(
    [...SHADER_SEMANTIC_TOKEN_TYPES],
    [...SHADER_SEMANTIC_TOKEN_MODIFIERS],
  );
  const shaderSemanticTokensProvider = new ShaderSemanticTokensProvider(shaderGraph, semanticLegend);
  const shaderDocumentSymbolProvider = new ShaderDocumentSymbolProvider(shaderGraph);
  const shaderSignatureHelpProvider = new ShaderSignatureHelpProvider(shaderGraph);
  const shaderHighlightProvider = new ShaderDocumentHighlightProvider(shaderGraph);
  const shaderReferenceProvider = new ShaderReferenceProvider(shaderGraph);
  const shaderRenameProvider = new ShaderRenameProvider(shaderGraph);
  const shaderFoldingRangeProvider = new ShaderFoldingRangeProvider();
  const shaderColorProvider = new ShaderDocumentColorProvider();
  const shaderFormattingProvider = new ShaderFormattingProvider();

  disposables.push(
    vscode.languages.registerDocumentSemanticTokensProvider(
      SHADER_SELECTOR,
      shaderSemanticTokensProvider,
      semanticLegend,
    ),
    vscode.languages.registerDocumentSymbolProvider(SHADER_SELECTOR, shaderDocumentSymbolProvider),
    vscode.languages.registerSignatureHelpProvider(
      SHADER_SELECTOR,
      shaderSignatureHelpProvider,
      { triggerCharacters: ['(', ','], retriggerCharacters: ['(', ',', ' ', '\t', '\n'] },
    ),
    vscode.languages.registerDocumentHighlightProvider(SHADER_SELECTOR, shaderHighlightProvider),
    vscode.languages.registerReferenceProvider(SHADER_SELECTOR, shaderReferenceProvider),
    vscode.languages.registerRenameProvider(SHADER_SELECTOR, shaderRenameProvider),
    vscode.languages.registerFoldingRangeProvider(SHADER_SELECTOR, shaderFoldingRangeProvider),
    vscode.languages.registerColorProvider(SHADER_SELECTOR, shaderColorProvider),
    vscode.commands.registerCommand('unitySense.testCurrentShader', () =>
      executeShaderLiveTestCommand(
        shaderGraph,
        shaderDiagnosticCollection,
        shaderLiveOutputChannel,
        unityShaderLogProvider,
      ),
    ),
    vscode.commands.registerCommand('unitySense.refreshShaderExplorer', () => {
      shaderExplorerProvider.refresh();
    }),
  );
  if (typeof vscode.window.registerTreeDataProvider === 'function') {
    disposables.push(
      vscode.window.registerTreeDataProvider('unitySense.shaderExplorer', shaderExplorerProvider),
    );
  }
  if (typeof vscode.languages.registerDocumentFormattingEditProvider === 'function') {
    disposables.push(
      vscode.languages.registerDocumentFormattingEditProvider(SHADER_SELECTOR, shaderFormattingProvider),
    );
  }
  if (typeof vscode.languages.registerDocumentRangeFormattingEditProvider === 'function') {
    disposables.push(
      vscode.languages.registerDocumentRangeFormattingEditProvider(SHADER_SELECTOR, shaderFormattingProvider),
    );
  }
  if (typeof vscode.languages.registerOnTypeFormattingEditProvider === 'function') {
    disposables.push(
      vscode.languages.registerOnTypeFormattingEditProvider(SHADER_SELECTOR, shaderFormattingProvider, '}', '\n'),
    );
  }

  return {
    shaderGraph,
    shaderDefinitionProvider,
    shaderCompletionProvider,
    shaderHoverProvider,
    shaderVariantCodeLensProvider,
    shaderKeywordStatusBar,
    shaderExplorerProvider,
    lspClient,
    getShaderIndex,
    getProjectShaderKeywords,
    invalidateCaches: () => {
      cachedShaderIndex = null;
      cachedShaderKeywords = null;
    },
    updateShaderDiagnostics,
    scheduleShaderDiagnostics,
    updateContext: (nextCtx) => {
      shaderGraph.updateContext(nextCtx);
      shaderGraph.registerWorkspaceShaderFiles(walkShaderFiles(path.join(nextCtx.projectRoot, 'Assets')));
      lspClient.updateContext(nextCtx);
      cachedShaderIndex = null;
      cachedShaderKeywords = null;
      shaderExplorerProvider.refresh();
      for (const openDoc of vscode.workspace.textDocuments) {
        updateShaderDiagnostics(openDoc);
      }
    },
    disposables,
  };
}
