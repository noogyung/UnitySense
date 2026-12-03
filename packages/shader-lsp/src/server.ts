import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  createConnection,
  ProposedFeatures,
  SymbolKind,
  TextDocuments,
  TextDocumentSyncKind,
  type Connection,
  type InitializeParams,
} from 'vscode-languageserver/node.js';
import { TextDocument } from 'vscode-languageserver-textdocument';
import type { ShaderSymbolIndex, UnityProjectContext } from '../../unity-core/src/contracts/index.ts';
import { IncludeDependencyGraph } from '../../unity-core/src/shader/indexer/hlslIncludeGraph.ts';
import { ShaderDefinitionProvider } from '../../unity-core/src/shader/providers/definitionProvider.ts';
import { ShaderCompletionProvider } from '../../unity-core/src/shader/providers/completionProvider.ts';
import { ShaderHoverProvider } from '../../unity-core/src/shader/providers/hoverProvider.ts';
import { isShaderFilePath } from '../../unity-core/src/vfs/virtualPathResolver.ts';
import { invalidateCustomEditorCache } from '../../unity-core/src/shader/diagnostics/propertiesValidator.ts';
import { collectLspShaderDiagnostics } from './lspDiagnostics.ts';

function walkShaderFiles(dir: string, out: string[] = []): string[] {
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

export interface ShaderLanguageServerHandle {
  getGraph: () => IncludeDependencyGraph | null;
  getHoverProvider: () => ShaderHoverProvider | null;
  dispose: () => void;
}

export function createShaderLanguageServer(
  connection: Connection,
  initialContext: UnityProjectContext | null = null,
): ShaderLanguageServerHandle {
  const documents = new TextDocuments(TextDocument);
  const validationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let context: UnityProjectContext | null = initialContext;
  let graph: IncludeDependencyGraph | null = context ? new IncludeDependencyGraph(context) : null;
  let definitionProvider = graph ? new ShaderDefinitionProvider(graph) : null;
  let completionProvider = graph ? new ShaderCompletionProvider(graph) : null;
  let hoverProvider = graph ? new ShaderHoverProvider(graph) : null;

  let publishDiagnostics = true;

  const ensureContext = (newCtx: UnityProjectContext) => {
    context = newCtx;
    if (!graph) {
      graph = new IncludeDependencyGraph(newCtx);
      definitionProvider = new ShaderDefinitionProvider(graph);
      completionProvider = new ShaderCompletionProvider(graph);
      hoverProvider = new ShaderHoverProvider(graph);
    } else {
      graph.updateContext(newCtx);
    }
    graph.registerWorkspaceShaderFiles(walkShaderFiles(path.join(newCtx.projectRoot, 'Assets')));
  };

  const buildDefaultContextFromRoot = (rootPath: string): UnityProjectContext => ({
    projectRoot: rootPath,
    editorVersion: 'unknown',
    editorInstallPath: null,
    cgIncludesPath: null,
    builtInPackagesPath: null,
    manifestPath: path.join(rootPath, 'Packages', 'manifest.json'),
    packagesLockPath: fs.existsSync(path.join(rootPath, 'Packages', 'packages-lock.json'))
      ? path.join(rootPath, 'Packages', 'packages-lock.json')
      : null,
    cacheDir: path.join(rootPath, 'Library', 'UnityBrainCache'),
  });

  const validateDocument = (doc: TextDocument) => {
    if (!graph) return;
    graph.setOpenDocumentContent(doc.uri, doc.getText());
    if (!publishDiagnostics) return;
    const diagnostics = collectLspShaderDiagnostics(doc.uri, doc.getText(), graph, context);
    void connection.sendDiagnostics({ uri: doc.uri, diagnostics });
  };

  const scheduleValidation = (doc: TextDocument) => {
    const existing = validationTimers.get(doc.uri);
    if (existing) clearTimeout(existing);
    validationTimers.set(
      doc.uri,
      setTimeout(() => {
        validationTimers.delete(doc.uri);
        validateDocument(doc);
      }, 200),
    );
  };

  connection.onInitialize((params: InitializeParams) => {
    const initOpts = params.initializationOptions as
      | { unityContext?: UnityProjectContext; publishDiagnostics?: boolean }
      | undefined;
    if (typeof initOpts?.publishDiagnostics === 'boolean') {
      publishDiagnostics = initOpts.publishDiagnostics;
    }
    if (initOpts?.unityContext) {
      ensureContext(initOpts.unityContext);
    } else if (!context) {
      const candidateUri = params.workspaceFolders?.[0]?.uri ?? params.rootUri;
      if (candidateUri) {
        try {
          ensureContext(buildDefaultContextFromRoot(fileURLToPath(candidateUri)));
        } catch {
          // Ignore non-file rootUri
        }
      }
    }

    return {
      capabilities: {
        textDocumentSync: TextDocumentSyncKind.Incremental,
        definitionProvider: true,
        completionProvider: {
          resolveProvider: false,
          triggerCharacters: ['"', '/', '.', '#', '_', ' ', '['],
        },
        hoverProvider: true,
      },
    };
  });

  documents.onDidOpen(({ document }) => {
    validateDocument(document);
  });

  documents.onDidChangeContent(({ document }) => {
    scheduleValidation(document);
  });

  documents.onDidClose(({ document }) => {
    const t = validationTimers.get(document.uri);
    if (t) {
      clearTimeout(t);
      validationTimers.delete(document.uri);
    }
    graph?.closeOpenDocument(document.uri);
    hoverProvider?.clearActiveKeywords(document.uri);
    void connection.sendDiagnostics({ uri: document.uri, diagnostics: [] });
  });

  connection.onDefinition((params) => {
    if (!definitionProvider) return null;
    const doc = documents.get(params.textDocument.uri);
    const locs = definitionProvider.provideDefinition(
      params.textDocument.uri,
      params.position,
      doc?.getText(),
    );
    return locs.length > 0 ? locs : null;
  });

  connection.onCompletion((params) => {
    if (!completionProvider) return [];
    const doc = documents.get(params.textDocument.uri);
    const text =
      doc?.getText() ??
      (() => {
        try {
          const p = fileURLToPath(params.textDocument.uri);
          return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
        } catch {
          return '';
        }
      })();
    return completionProvider.provideCompletionItems(params.textDocument.uri, params.position, text);
  });

  connection.onHover((params) => {
    if (!hoverProvider) return null;
    const doc = documents.get(params.textDocument.uri);
    const text =
      doc?.getText() ??
      (() => {
        try {
          const p = fileURLToPath(params.textDocument.uri);
          return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
        } catch {
          return '';
        }
      })();
    return hoverProvider.provideHover(
      params.textDocument.uri,
      params.position,
      text,
      context?.projectRoot,
    );
  });

  connection.onDocumentSymbol((params) => {
    if (!graph) return [];
    const doc = documents.get(params.textDocument.uri);
    if (doc) {
      graph.setOpenDocumentContent(doc.uri, doc.getText());
    }
    const parsed = graph.getOrParseFile(params.textDocument.uri);
    if (!parsed) return [];
    const kindMap: Record<string, SymbolKind> = {
      function: SymbolKind.Function,
      struct: SymbolKind.Struct,
      field: SymbolKind.Field,
      macro: SymbolKind.Constant,
      cbuffer: SymbolKind.Namespace,
      variable: SymbolKind.Variable,
      property: SymbolKind.Property,
    };
    return parsed.symbols.map((sym) => ({
      name: sym.name,
      kind: kindMap[sym.kind] ?? SymbolKind.Variable,
      location: {
        uri: sym.uri,
        range: {
          start: { line: sym.line, character: sym.column },
          end: { line: sym.line, character: sym.column + sym.name.length },
        },
      },
    }));
  });

  connection.onRequest('unitySense/getShaderPropertyIndex', async (): Promise<ShaderSymbolIndex> => {
    if (!graph || !context) {
      return { schemaVersion: 1, shaderNames: [], properties: [], symbolsByFile: {} };
    }
    const assetsShaders = walkShaderFiles(path.join(context.projectRoot, 'Assets'));
    const openPaths = documents.all().map((d) => graph!.normalizeFilePath(d.uri));
    const allPaths = Array.from(new Set([...assetsShaders, ...openPaths]));
    return graph.buildShaderSymbolIndex(allPaths);
  });

  connection.onNotification(
    'unitySense/setShaderKeywords',
    (params: { keywords?: string[]; uri?: string }) => {
      hoverProvider?.setActiveKeywords(params?.keywords ?? [], params?.uri);
    },
  );

  connection.onNotification(
    'unitySense/setDiagnosticsEnabled',
    (params?: { enabled?: boolean }) => {
      publishDiagnostics = Boolean(params?.enabled);
      for (const doc of documents.all()) {
        if (!publishDiagnostics) {
          void connection.sendDiagnostics({ uri: doc.uri, diagnostics: [] });
        } else {
          validateDocument(doc);
        }
      }
    },
  );

  connection.onNotification('unitySense/updateContext', (params: { unityContext?: UnityProjectContext }) => {
    if (params?.unityContext) {
      ensureContext(params.unityContext);
      for (const doc of documents.all()) {
        validateDocument(doc);
      }
    }
  });

  connection.onNotification(
    'unitySense/invalidateShaderFiles',
    (params: { paths?: string[]; csPaths?: string[]; all?: boolean; packages?: boolean }) => {
      if (!graph) return;
      if (params?.packages || params?.all) {
        graph.getResolver().invalidateCache();
        invalidateCustomEditorCache(context?.projectRoot);
      }
      if (Array.isArray(params?.csPaths)) {
        if (params.csPaths.length === 0) {
          invalidateCustomEditorCache(context?.projectRoot);
        } else {
          for (const csPath of params.csPaths) {
            invalidateCustomEditorCache(context?.projectRoot, csPath);
          }
        }
      }
      if (params?.all) {
        graph.invalidateAll();
      } else if (Array.isArray(params?.paths)) {
        for (const p of params.paths) {
          graph.invalidateFile(p);
        }
      }
      if (context) {
        graph.registerWorkspaceShaderFiles(walkShaderFiles(path.join(context.projectRoot, 'Assets')));
      }
      for (const doc of documents.all()) {
        validateDocument(doc);
      }
    },
  );

  documents.listen(connection);
  connection.listen();

  return {
    getGraph: () => graph,
    getHoverProvider: () => hoverProvider,
    dispose: () => {
      for (const t of validationTimers.values()) clearTimeout(t);
      validationTimers.clear();
      connection.dispose();
    },
  };
}

function isRunningAsMainEntry(): boolean {
  if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
    return true;
  }
  if (!process.argv[1] || !import.meta.url) return false;
  const argvPath = path.resolve(process.argv[1]);
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === 'win32'
    ? argvPath.toLowerCase() === selfPath.toLowerCase()
    : argvPath === selfPath;
}

if (isRunningAsMainEntry()) {
  const conn = createConnection(ProposedFeatures.all);
  createShaderLanguageServer(conn);
}
