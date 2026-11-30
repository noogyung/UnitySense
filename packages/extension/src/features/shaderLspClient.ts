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
import { SHADER_LANGUAGE_IDS } from '../../../shader-lsp/src/vfs/virtualPathResolver.ts';

export interface ShaderLspClientHandle extends vscode.Disposable {
  isRunning: () => boolean;
  sendKeywords: (keywords: string[], uri?: string) => void;
  updateContext: (ctx: UnityProjectContext) => void;
}

export interface ShaderLspClientOptions {
  context: vscode.ExtensionContext;
  unityContext: UnityProjectContext;
  disabled?: boolean;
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

  if (isTestMode) {
    return {
      isRunning: () => false,
      sendKeywords: () => {},
      updateContext: () => {},
      dispose: () => {},
    };
  }

  let client: LanguageClient | null = null;
  let running = false;

  try {
    const lc = loadLanguageClientModule();
    if (!lc) {
      return {
        isRunning: () => false,
        sendKeywords: () => {},
        updateContext: () => {},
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
      documentSelector: SHADER_LANGUAGE_IDS.map((language) => ({ scheme: 'file', language })),
      initializationOptions: { unityContext: options.unityContext },
    };

    client = new lc.LanguageClient(
      'unitysense-shader-lsp',
      'UnitySense ShaderLab / HLSL Language Server',
      serverOptions,
      clientOptions,
    );
    running = true;
    void client.start().catch(() => {
      running = false;
    });
  } catch {
    client = null;
    running = false;
  }

  return {
    isRunning: () => running && client !== null,
    sendKeywords: (keywords: string[], uri?: string) => {
      if (!running || !client) return;
      void client.sendNotification('unitySense/setShaderKeywords', { keywords, uri }).catch(() => {});
    },
    updateContext: (ctx: UnityProjectContext) => {
      if (!running || !client) return;
      void client.sendNotification('unitySense/updateContext', { unityContext: ctx }).catch(() => {});
    },
    dispose: () => {
      running = false;
      const active = client;
      client = null;
      if (active) {
        void active.stop().catch(() => {});
      }
    },
  };
}
