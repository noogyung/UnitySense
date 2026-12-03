import * as vscode from 'vscode';
import type { IncludeDependencyGraph } from '../../../unity-core/src/shader/indexer/hlslIncludeGraph.ts';
import type { ShaderCompletionProvider } from '../../../unity-core/src/shader/providers/completionProvider.ts';
import type { ShaderDefinitionProvider } from '../../../unity-core/src/shader/providers/definitionProvider.ts';
import type { ShaderHoverProvider } from '../../../unity-core/src/shader/providers/hoverProvider.ts';
import {
  SHADER_FILE_EXTENSIONS,
  SHADER_LANGUAGE_IDS,
} from '../../../unity-core/src/vfs/virtualPathResolver.ts';
import type { ShaderSymbolIndex, UnityProjectContext } from '../contracts/index.ts';
import {
  findCustomEditorAtPosition,
  resolveCustomEditorDefinition,
} from '../shader/shaderCustomEditorResolver.ts';
import {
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
import {
  findFallbackOrUsePassAtPosition,
  resolveShaderDefinitionByName,
} from '../shader/shaderFallbackResolver.ts';
import { ShaderFormattingProvider } from '../shader/shaderFormatter.ts';
import {
  buildShaderPreprocessorKeywordCompletions,
  type ShaderKeywordContextStatusBar,
  type ShaderVariantCodeLensProvider,
} from '../shader/shaderKeywordContextStatusBar.ts';
import { executeShaderLiveTestCommand } from '../shader/shaderLiveTester.ts';
import type { ShaderLspClientHandle } from './shaderLspClient.ts';
import {
  createShaderLspClientManager,
  executeShaderGoToDefinitionCommand,
  walkShaderFiles,
} from './shaderLspClientManager.ts';

export { walkShaderFiles };

export const SHADER_EXT_GLOB = `**/*.{${SHADER_FILE_EXTENSIONS.map((e) => e.slice(1)).join(',')}}`;
export const SHADER_SELECTOR: vscode.DocumentSelector = [
  ...SHADER_LANGUAGE_IDS.map((language) => ({ language })),
  { pattern: SHADER_EXT_GLOB },
];

export interface ShaderFeatureHandle {
  shaderGraph: IncludeDependencyGraph;
  shaderDefinitionProvider: ShaderDefinitionProvider;
  shaderCompletionProvider: ShaderCompletionProvider;
  shaderHoverProvider: ShaderHoverProvider;
  shaderVariantCodeLensProvider: ShaderVariantCodeLensProvider;
  shaderKeywordStatusBar: ShaderKeywordContextStatusBar;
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
  outputChannel?: vscode.OutputChannel;
  shaderLiveOutputChannel?: vscode.OutputChannel;
  disableLspClient?: boolean;
}): ShaderFeatureHandle {
  const {
    extensionContext,
    unityContext,
    getActiveContext,
    enableWatchers,
    outputChannel,
    shaderLiveOutputChannel,
    disableLspClient,
  } = options;
  const disposables: vscode.Disposable[] = [];

  const manager = createShaderLspClientManager({
    extensionContext,
    unityContext,
    getActiveContext,
    enableWatchers,
    outputChannel,
    disableLspClient,
    disposables,
  });

  const {
    shaderGraph,
    shaderDefinitionProvider,
    shaderCompletionProvider,
    shaderHoverProvider,
    shaderDiagnosticCollection,
    unityShaderLogProvider,
    shaderVariantCodeLensProvider,
    shaderKeywordStatusBar,
    lspClient,
  } = manager;

  disposables.push(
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

        if (lspClient.handlesDocument(doc)) {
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
    vscode.commands.registerCommand('unitySense.shaderGoToDefinition', () =>
      executeShaderGoToDefinitionCommand(shaderGraph),
    ),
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
          if (lspClient.handlesDocument(doc)) {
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
            const mappedRange = item.textEdit?.range
              ? new vscode.Range(
                  item.textEdit.range.start.line,
                  item.textEdit.range.start.character,
                  item.textEdit.range.end.line,
                  item.textEdit.range.end.character,
                )
              : replaceRange;
            if (mappedRange) {
              ci.range = mappedRange;
            }
            if (typeof item.documentation === 'string') {
              ci.documentation = item.documentation;
            } else if (item.documentation && typeof item.documentation === 'object' && 'value' in item.documentation) {
              ci.documentation = new vscode.MarkdownString(String(item.documentation.value));
            }
            const rawInsert = item.textEdit?.newText ?? item.insertText;
            if (rawInsert) {
              if (
                hasTrailingCallParen &&
                rawInsert.includes('(') &&
                rawInsert.endsWith(')')
              ) {
                ci.insertText = item.label;
              } else {
                ci.insertText =
                  item.insertTextFormat === 2
                    ? new vscode.SnippetString(rawInsert)
                    : rawInsert;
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
        if (lspClient.handlesDocument(doc)) {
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
        (doc) => lspClient.isRunning() && lspClient.handlesDocument(doc),
      ),
    ),
  );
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
    lspClient,
    getShaderIndex: manager.getShaderIndex,
    getProjectShaderKeywords: manager.getProjectShaderKeywords,
    invalidateCaches: manager.invalidateCaches,
    updateShaderDiagnostics: manager.updateShaderDiagnostics,
    scheduleShaderDiagnostics: manager.scheduleShaderDiagnostics,
    updateContext: manager.updateContext,
    disposables,
  };
}
