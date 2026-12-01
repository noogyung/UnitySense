import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createMessageConnection,
  IPCMessageReader,
  IPCMessageWriter,
} from 'vscode-jsonrpc/node.js';
import type {
  CompletionItem,
  Hover,
  InitializeResult,
  Location,
} from 'vscode-languageserver-protocol';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../../../..');
const SERVER_CJS = path.join(REPO_ROOT, 'packages', 'extension', 'dist', 'shader-lsp', 'server.cjs');

const tempDirs: string[] = [];

function createTempUnityProject(): string {
  const baseOut = path.join(REPO_ROOT, 'test-output');
  fs.mkdirSync(baseOut, { recursive: true });
  const root = fs.mkdtempSync(path.join(baseOut, 'unitysense-lsp-e2e-'));
  tempDirs.push(root);
  fs.mkdirSync(path.join(root, 'Assets', 'Shaders'), { recursive: true });
  fs.mkdirSync(path.join(root, 'Packages'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Packages', 'manifest.json'), JSON.stringify({ dependencies: {} }), 'utf8');
  return root;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('shader-lsp real process E2E', () => {
  it('spawns dist/shader-lsp/server.cjs over IPC and verifies capabilities, reverse-include F12, keyword casing, and completion before (', async () => {
    expect(fs.existsSync(SERVER_CJS)).toBe(true);

    const projectRoot = createTempUnityProject();
    const shaderPath = path.join(projectRoot, 'Assets', 'Shaders', 'Owner.shader');
    const hlslPath = path.join(projectRoot, 'Assets', 'Shaders', 'SharedHelper.hlsl');

    const shaderText = [
      'Shader "Custom/Owner"',
      '{',
      '    Properties { _Tint ("Tint", Color) = (1, 1, 1, 1) }',
      '    SubShader { Pass { HLSLPROGRAM',
      '    #include "SharedHelper.hlsl"',
      '    float4 Frag() : SV_Target { return SampleTint(); }',
      '    ENDHLSL } }',
      '}',
    ].join('\n');

    const hlslText = [
      '#pragma multi_compile _ _CUSTOM_KW',
      'float4 SampleTint() {',
      '    float4 baseCol = _Tint;',
      '    return saturate(baseCol);',
      '}',
    ].join('\n');

    fs.writeFileSync(shaderPath, shaderText, 'utf8');
    fs.writeFileSync(hlslPath, hlslText, 'utf8');

    const child = fork(SERVER_CJS, ['--node-ipc'], { silent: true });
    const conn = createMessageConnection(new IPCMessageReader(child), new IPCMessageWriter(child));
    conn.listen();

    try {
      const rootUri = pathToFileURL(projectRoot).toString();
      const initResult = await conn.sendRequest<InitializeResult>('initialize', {
        processId: process.pid,
        rootUri,
        workspaceFolders: [{ uri: rootUri, name: 'UnityProj' }],
        capabilities: {},
        initializationOptions: { publishDiagnostics: false },
      });

      // 1. Must NOT advertise documentSymbolProvider
      expect(initResult.capabilities.documentSymbolProvider).toBeUndefined();
      expect(initResult.capabilities.definitionProvider).toBe(true);
      expect(initResult.capabilities.hoverProvider).toBe(true);

      await conn.sendNotification('initialized', {});

      // 2. Open ONLY SharedHelper.hlsl (NOT Owner.shader) and verify reverse-include F12 to Owner.shader's _Tint
      const hlslUri = pathToFileURL(hlslPath).toString();
      const shaderUri = pathToFileURL(shaderPath).toString();
      await conn.sendNotification('textDocument/didOpen', {
        textDocument: {
          uri: hlslUri,
          languageId: 'hlsl',
          version: 1,
          text: hlslText,
        },
      });

      const defResult = await conn.sendRequest<Location[] | null>('textDocument/definition', {
        textDocument: { uri: hlslUri },
        position: { line: 2, character: 22 },
      });
      expect(Array.isArray(defResult)).toBe(true);
      expect(defResult!.length).toBeGreaterThanOrEqual(1);
      expect(defResult![0].uri.toLowerCase()).toBe(shaderUri.toLowerCase());
      expect(defResult![0].range.start.line).toBe(2);

      // 3. unitySense/setShaderKeywords with uppercase drive letter vs hover with lowercase %3A
      const upperDriveUri = hlslUri.replace(
        /^file:\/\/\/([a-z]):/i,
        (_m, d: string) => `file:///${d.toUpperCase()}:`,
      );
      const lowerEncodedUri = hlslUri.replace(
        /^file:\/\/\/([a-z]):/i,
        (_m, d: string) => `file:///${d.toLowerCase()}%3A`,
      );
      await conn.sendNotification('unitySense/setShaderKeywords', {
        uri: upperDriveUri,
        keywords: ['_CUSTOM_KW'],
      });

      const hoverResult = await conn.sendRequest<Hover | null>('textDocument/hover', {
        textDocument: { uri: lowerEncodedUri },
        position: { line: 0, character: 26 },
      });
      const hoverVal =
        hoverResult?.contents && typeof hoverResult.contents === 'object' && 'value' in hoverResult.contents
          ? hoverResult.contents.value
          : '';
      expect(hoverVal).toContain('ON (활성)');

      // 4. textDocument/completion right before `(` on `    return saturate(baseCol);` must not produce `saturate()()`
      const compResult = await conn.sendRequest<CompletionItem[]>('textDocument/completion', {
        textDocument: { uri: hlslUri },
        position: { line: 3, character: 19 },
      });
      const satItem = compResult.find((item) => item.label === 'saturate');
      expect(satItem).toBeDefined();
      if (satItem?.textEdit && 'newText' in satItem.textEdit) {
        expect(satItem.textEdit.newText).toBe('saturate');
      } else {
        expect(satItem?.insertText ?? satItem?.label).toBe('saturate');
      }

      await conn.sendRequest('shutdown');
      await conn.sendNotification('exit');
    } finally {
      conn.dispose();
      if (!child.killed) {
        child.kill();
      }
    }
  });
});
