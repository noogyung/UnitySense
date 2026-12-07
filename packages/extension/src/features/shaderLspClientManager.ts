import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { IncludeDependencyGraph } from '../../../unity-core/src/shader/indexer/hlslIncludeGraph.ts';
import { setCsFileIndexProvider } from '../../../unity-core/src/shader/customEditor/customEditorCache.ts';
import { ShaderCompletionProvider } from '../../../unity-core/src/shader/providers/completionProvider.ts';
import { ShaderDefinitionProvider } from '../../../unity-core/src/shader/providers/definitionProvider.ts';
import { ShaderHoverProvider } from '../../../unity-core/src/shader/providers/hoverProvider.ts';
import { SHADER_FILE_EXTENSIONS } from '../../../unity-core/src/vfs/virtualPathResolver.ts';
import type { ShaderSymbolIndex, UnityProjectContext } from '../contracts/index.ts';
import { sharedWorkspaceFileIndex } from '../core/workspaceFileIndex.ts';
import {
  findCustomEditorAtPosition,
  invalidateCustomEditorCache,
  isBuiltInCompiledShaderGui,
  resolveCustomEditorDefinition,
} from '../shader/shaderCustomEditorResolver.ts';
import { collectUnifiedShaderDiagnostics } from '../shader/shaderEditorProviders.ts';
import {
  findFallbackOrUsePassAtPosition,
  resolveShaderDefinitionByName,
} from '../shader/shaderFallbackResolver.ts';
import {
  analyzeShaderVariants,
  type DocResolveIncludeTextFn,
  isShaderDocument,
  ShaderKeywordContextStatusBar,
  ShaderVariantCodeLensProvider,
} from '../shader/shaderKeywordContextStatusBar.ts';
import { AsyncCsFileIndex } from '../shader/asyncCsFileIndex.ts';
import { UnityShaderLogDiagnosticsProvider } from '../shader/unityShaderLogDiagnostics.ts';
import { createShaderLspClient, type ShaderLspClientHandle } from './shaderLspClient.ts';

export function walkShaderFiles(dir: string): string[] {
  return sharedWorkspaceFileIndex.getFiles(dir, SHADER_FILE_EXTENSIONS);
}

export interface ShaderLspClientManagerOptions {
  extensionContext: vscode.ExtensionContext;
  unityContext: UnityProjectContext;
  getActiveContext: () => UnityProjectContext;
  enableWatchers: boolean;
  outputChannel?: vscode.OutputChannel;
  disableLspClient?: boolean;
  disposables: vscode.Disposable[];
}

export interface ShaderLspClientManager {
  shaderGraph: IncludeDependencyGraph;
  shaderDefinitionProvider: ShaderDefinitionProvider;
  shaderCompletionProvider: ShaderCompletionProvider;
  shaderHoverProvider: ShaderHoverProvider;
  shaderDiagnosticCollection: vscode.DiagnosticCollection;
  unityShaderLogProvider: UnityShaderLogDiagnosticsProvider;
  shaderVariantCodeLensProvider: ShaderVariantCodeLensProvider;
  shaderKeywordStatusBar: ShaderKeywordContextStatusBar;
  lspClient: ShaderLspClientHandle;
  getShaderIndex: () => ShaderSymbolIndex;
  getProjectShaderKeywords: () => string[];
  invalidateCaches: () => void;
  updateShaderDiagnostics: (doc: vscode.TextDocument) => void;
  scheduleShaderDiagnostics: (doc: vscode.TextDocument) => void;
  updateContext: (nextCtx: UnityProjectContext) => void;
}

export function createShaderLspClientManager(
  options: ShaderLspClientManagerOptions,
): ShaderLspClientManager {
  const {
    extensionContext,
    unityContext,
    getActiveContext,
    enableWatchers,
    outputChannel,
    disposables,
  } = options;

  const shaderGraph = new IncludeDependencyGraph(unityContext);
  const asyncCsIndex = new AsyncCsFileIndex();
  setCsFileIndexProvider(asyncCsIndex);
  if (enableWatchers) {
    asyncCsIndex.scheduleWarmup([
      path.join(unityContext.projectRoot, 'Assets'),
      path.join(unityContext.projectRoot, 'Packages'),
      path.join(unityContext.projectRoot, 'Library', 'PackageCache'),
    ]);
  }
  disposables.push({
    dispose: () => {
      setCsFileIndexProvider(null);
      asyncCsIndex.dispose();
    },
  });
  shaderGraph.registerWorkspaceShaderFiles(
    walkShaderFiles(path.join(unityContext.projectRoot, 'Assets')),
  );
  const shaderDefinitionProvider = new ShaderDefinitionProvider(shaderGraph);
  const shaderCompletionProvider = new ShaderCompletionProvider(shaderGraph);
  const shaderHoverProvider = new ShaderHoverProvider(shaderGraph);
  const shaderDiagnosticCollection = vscode.languages.createDiagnosticCollection('unitysense-shader');
  const lspClient = createShaderLspClient({
    context: extensionContext,
    unityContext,
    outputChannel,
    disabled: options.disableLspClient,
    onDidChangeRunning: () => {
      for (const openDoc of vscode.workspace.textDocuments) {
        updateShaderDiagnostics(openDoc);
      }
    },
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
    shaderGraph.setOpenDocumentContent(doc.uri.toString(), doc.getText());
    const diagsEnabled = vscode.workspace
      .getConfiguration('unitySense')
      .get<boolean>('shader.diagnostics.enabled', true);
    if (!diagsEnabled) {
      shaderDiagnosticCollection.delete(doc.uri);
      return;
    }
    if (lspClient.isRunning() && lspClient.handlesDocument(doc)) {
      const unityLogDiags = unityShaderLogProvider.getDiagnosticsForDocument(doc);
      if (unityLogDiags.length > 0) {
        shaderDiagnosticCollection.set(doc.uri, unityLogDiags);
      } else {
        shaderDiagnosticCollection.delete(doc.uri);
      }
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
    new vscode.Disposable(() => {
      for (const t of shaderDiagTimers.values()) clearTimeout(t);
      shaderDiagTimers.clear();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('unitySense.codeLens.enabled')) {
        shaderVariantCodeLensProvider.refresh();
      }
      if (e.affectsConfiguration('unitySense.shader.diagnostics.enabled')) {
        const enabled = vscode.workspace
          .getConfiguration('unitySense')
          .get<boolean>('shader.diagnostics.enabled', true);
        lspClient.notifyDiagnosticsEnabled(enabled);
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
        sharedWorkspaceFileIndex.invalidate(path.join(getActiveContext().projectRoot, 'Assets'));
        cachedShaderIndex = null;
        cachedShaderKeywords = null;
        lspClient.invalidateFiles({ paths: [doc.uri.fsPath] });
        unityShaderLogProvider.markDocumentSaved(doc);
        updateShaderDiagnostics(doc);
      } else if (doc.fileName.toLowerCase().endsWith('.cs')) {
        asyncCsIndex.invalidate(doc.fileName);
        invalidateCustomEditorCache(unityContext.projectRoot, doc.fileName);
        lspClient.invalidateFiles({ csPaths: [doc.uri.fsPath] });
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
  );

  return {
    shaderGraph,
    shaderDefinitionProvider,
    shaderCompletionProvider,
    shaderHoverProvider,
    shaderDiagnosticCollection,
    unityShaderLogProvider,
    shaderVariantCodeLensProvider,
    shaderKeywordStatusBar,
    lspClient,
    getShaderIndex,
    getProjectShaderKeywords,
    invalidateCaches: () => {
      asyncCsIndex.invalidate();
      cachedShaderIndex = null;
      cachedShaderKeywords = null;
    },
    updateShaderDiagnostics,
    scheduleShaderDiagnostics,
    updateContext: (nextCtx) => {
      sharedWorkspaceFileIndex.invalidate();
      asyncCsIndex.invalidate();
      if (enableWatchers) {
        asyncCsIndex.scheduleWarmup([
          path.join(nextCtx.projectRoot, 'Assets'),
          path.join(nextCtx.projectRoot, 'Packages'),
          path.join(nextCtx.projectRoot, 'Library', 'PackageCache'),
        ]);
      }
      shaderGraph.updateContext(nextCtx);
      shaderGraph.registerWorkspaceShaderFiles(
        walkShaderFiles(path.join(nextCtx.projectRoot, 'Assets')),
      );
      lspClient.updateContext(nextCtx);
      cachedShaderIndex = null;
      cachedShaderKeywords = null;
      for (const openDoc of vscode.workspace.textDocuments) {
        updateShaderDiagnostics(openDoc);
      }
    },
  };
}

export async function executeShaderGoToDefinitionCommand(
  shaderGraph: IncludeDependencyGraph,
): Promise<void> {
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
}
