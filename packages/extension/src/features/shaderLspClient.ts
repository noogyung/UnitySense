import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import * as vscode from 'vscode';
import type {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
} from 'vscode-languageclient/node.js';
import type { UnityProjectContext } from '../contracts/index.ts';
import { isShaderFilePath, SHADER_FILE_EXTENSIONS, SHADER_LANGUAGE_IDS } from '../../../unity-core/src/vfs/virtualPathResolver.ts';

const SHADER_EXT_GLOB = `**/*.{${SHADER_FILE_EXTENSIONS.map((e) => e.slice(1)).join(',')}}`;
const SHADER_LANG_SET = new Set<string>(SHADER_LANGUAGE_IDS);

export interface ShaderLspClientHandle extends vscode.Disposable {
  isRunning: () => boolean;
  handlesDocument: (doc: vscode.TextDocument) => boolean;
  sendKeywords: (keywords: string[], uri?: string) => void;
  updateContext: (ctx: UnityProjectContext) => void;
  invalidateFiles: (params: { paths?: string[]; all?: boolean; packages?: boolean }) => void;
  notifyDiagnosticsEnabled: (enabled: boolean) => void;
}

export interface ShaderLspClientOptions {
  context: vscode.ExtensionContext;
  unityContext: UnityProjectContext;
  outputChannel?: vscode.OutputChannel;
  disabled?: boolean;
  onDidChangeRunning?: (running: boolean) => void;
}

function loadLanguageClientModule(): typeof import('vscode-languageclient/node.js') | null {
  try {
    if (typeof require === 'function') {
      return require('vscode-languageclient/node.js') as typeof import('vscode-languageclient/node.js');
    }
    const req = createRequire(import.meta.url);
    return req('vscode-languageclient/node.js') as typeof import('vscode-languageclient/node.js');
  } catch {
    return null;
  }
}

export function createShaderLspClient(options: ShaderLspClientOptions): ShaderLspClientHandle {
  const serverModule = path.join(options.context.extensionPath, 'dist', 'shader-lsp', 'server.cjs');
  const isTestMode =
    options.disabled === true ||
    options.context.extensionMode === (vscode.ExtensionMode?.Test ?? 3) ||
    !fs.existsSync(serverModule);

  const handlesDocument = (doc: vscode.TextDocument): boolean =>
    SHADER_LANG_SET.has(doc.languageId) || isShaderFilePath(doc.fileName);

  if (isTestMode) {
    return {
      isRunning: () => false,
      handlesDocument: () => false,
      sendKeywords: () => {},
      updateContext: () => {},
      invalidateFiles: () => {},
      notifyDiagnosticsEnabled: () => {},
      dispose: () => {},
    };
  }

  let client: LanguageClient | null = null;
  let running = false;
  let disposed = false;
  const pendingKeywords = new Map<string, string[]>();
  let pendingContext: UnityProjectContext | null = null;
  let stateSub: vscode.Disposable | null = null;

  const log = (msg: string) => {
    options.outputChannel?.appendLine(`[UnitySense Shader LSP] ${msg}`);
  };

  try {
    const lc = loadLanguageClientModule();
    if (!lc) {
      return {
        isRunning: () => false,
        handlesDocument: () => false,
        sendKeywords: () => {},
        updateContext: () => {},
        invalidateFiles: () => {},
        notifyDiagnosticsEnabled: () => {},
        dispose: () => {},
      };
    }

    const serverOptions: ServerOptions = {
      run: { module: serverModule, transport: lc.TransportKind.ipc },
      debug: {
        module: serverModule,
        transport: lc.TransportKind.ipc,
        options: { execArgv: ['--nolazy', '--inspect=6009'] },
      },
    };

    const clientOptions: LanguageClientOptions = {
      documentSelector: [
        ...SHADER_LANGUAGE_IDS.map((language) => ({ language })),
        { pattern: SHADER_EXT_GLOB },
      ],
      initializationOptions: {
        unityContext: options.unityContext,
        publishDiagnostics: vscode.workspace
          .getConfiguration('unitySense')
          .get<boolean>('shader.diagnostics.enabled', true),
      },
    };

    client = new lc.LanguageClient(
      'unitysense-shader-lsp',
      'UnitySense ShaderLab / HLSL Language Server',
      serverOptions,
      clientOptions,
    );

    if (typeof client.onDidChangeState === 'function') {
      stateSub = client.onDidChangeState((e) => {
        if (disposed) return;
        running = e.newState === lc.State.Running;
        if (e.newState === lc.State.Stopped) {
          log('Language server stopped; falling back to in-process providers.');
        }
        options.onDidChangeRunning?.(running);
      });
    }

    void client
      .start()
      .then(() => {
        if (disposed || !client) return;
        running = true;
        options.onDidChangeRunning?.(true);
        if (pendingContext) {
          const ctxToSend = pendingContext;
          pendingContext = null;
          void client.sendNotification('unitySense/updateContext', { unityContext: ctxToSend }).catch((err) => {
            log(`Failed to flush pending context: ${String(err)}`);
          });
        }
        for (const [uriKey, kws] of pendingKeywords.entries()) {
          void client
            .sendNotification('unitySense/setShaderKeywords', {
              keywords: kws,
              uri: uriKey || undefined,
            })
            .catch((err) => {
              log(`Failed to flush pending keywords: ${String(err)}`);
            });
        }
        pendingKeywords.clear();
      })
      .catch((err) => {
        running = false;
        log(`Failed to start server (${String(err)}); using in-process fallback.`);
      });
  } catch (err) {
    client = null;
    running = false;
    log(`LanguageClient initialization failed (${String(err)}); using in-process fallback.`);
  }

  return {
    isRunning: () => running && client !== null,
    handlesDocument: (doc) => running && client !== null && handlesDocument(doc),
    sendKeywords: (keywords: string[], uri?: string) => {
      if (disposed || !client) return;
      if (!running) {
        pendingKeywords.set(uri ?? '', [...keywords]);
        return;
      }
      void client.sendNotification('unitySense/setShaderKeywords', { keywords, uri }).catch((err) => {
        log(`Failed to send keywords: ${String(err)}`);
      });
    },
    updateContext: (ctx: UnityProjectContext) => {
      if (disposed || !client) return;
      if (!running) {
        pendingContext = ctx;
        return;
      }
      void client.sendNotification('unitySense/updateContext', { unityContext: ctx }).catch((err) => {
        log(`Failed to send context update: ${String(err)}`);
      });
    },
    invalidateFiles: (params) => {
      if (disposed || !running || !client) return;
      void client.sendNotification('unitySense/invalidateShaderFiles', params).catch((err) => {
        log(`Failed to send file invalidation: ${String(err)}`);
      });
    },
    notifyDiagnosticsEnabled: (enabled: boolean) => {
      if (disposed || !running || !client) return;
      void client.sendNotification('unitySense/setDiagnosticsEnabled', { enabled }).catch((err) => {
        log(`Failed to send diagnostics toggle: ${String(err)}`);
      });
    },
    dispose: () => {
      disposed = true;
      running = false;
      pendingKeywords.clear();
      pendingContext = null;
      stateSub?.dispose();
      stateSub = null;
      const active = client;
      client = null;
      if (active) {
        void active.stop().catch(() => {});
      }
    },
  };
}
