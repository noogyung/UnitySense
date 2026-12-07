import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createMessageConnection } from 'vscode-jsonrpc';
import { StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node.js';
import { createConnection, type Diagnostic } from 'vscode-languageserver/node.js';
import type { UnityProjectContext } from '../../unity-core/src/contracts/index.ts';
import { createShaderLanguageServer } from '../src/server.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../../..');
const TEMP_DIAG_ROOT = path.join(REPO_ROOT, 'test-output', 'lsp-diagnostics-temp');

/**
 * Creates a self-contained Unity project fixture for shader-lsp diagnostics tests
 * and seeds it with the real FeatureTestLit.shader & TestCommon.hlsl from TestUnityProject.
 */
function createIsolatedDiagContext(): UnityProjectContext {
  const projectRoot = path.join(
    TEMP_DIAG_ROOT,
    `proj-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  const realShadersDir = path.join(REPO_ROOT, 'TestUnityProject', 'Assets', 'Shaders');
  fs.mkdirSync(path.join(projectRoot, 'Assets', 'Shaders', 'Include'), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, 'ProjectSettings'), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, 'Packages'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.0.23f1\n');
  fs.writeFileSync(path.join(projectRoot, 'Packages', 'manifest.json'), '{"dependencies":{}}\n');
  fs.writeFileSync(path.join(projectRoot, 'Packages', 'packages-lock.json'), '{"dependencies":{}}\n');
  fs.copyFileSync(
    path.join(realShadersDir, 'Include', 'TestCommon.hlsl'),
    path.join(projectRoot, 'Assets', 'Shaders', 'Include', 'TestCommon.hlsl'),
  );
  fs.copyFileSync(
    path.join(realShadersDir, 'FeatureTestLit.shader'),
    path.join(projectRoot, 'Assets', 'Shaders', 'FeatureTestLit.shader'),
  );

  return {
    projectRoot,
    editorVersion: '6000.0.23f1',
    editorInstallPath: null,
    cgIncludesPath: null,
    builtInPackagesPath: null,
    manifestPath: path.join(projectRoot, 'Packages', 'manifest.json'),
    packagesLockPath: path.join(projectRoot, 'Packages', 'packages-lock.json'),
    cacheDir: path.join(projectRoot, 'Library', 'UnityBrainCache'),
  };
}

interface PublishedDiagnosticsParams {
  uri: string;
  diagnostics: Diagnostic[];
}

describe('shader-lsp pre-reimport diagnostics', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    if (fs.existsSync(TEMP_DIAG_ROOT)) {
      fs.rmSync(TEMP_DIAG_ROOT, { recursive: true, force: true });
    }
  });

  it('publishes pre-reimport ShaderLab property, render state, HLSL syntax, and include diagnostics over LSP', async () => {
    const sampleCtx = createIsolatedDiagContext();
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();

    const serverConn = createConnection(
      new StreamMessageReader(clientToServer),
      new StreamMessageWriter(serverToClient),
    );
    const serverHandle = createShaderLanguageServer(serverConn, sampleCtx);

    const clientConn = createMessageConnection(
      new StreamMessageReader(serverToClient),
      new StreamMessageWriter(clientToServer),
    );
    const published: PublishedDiagnosticsParams[] = [];
    clientConn.onNotification('textDocument/publishDiagnostics', (params: PublishedDiagnosticsParams) => {
      published.push(params);
    });
    clientConn.listen();

    cleanups.push(() => {
      clientConn.dispose();
      serverHandle.dispose();
      clientToServer.destroy();
      serverToClient.destroy();
    });

    await clientConn.sendRequest('initialize', {
      processId: process.pid,
      rootUri: pathToFileURL(sampleCtx.projectRoot).toString(),
      capabilities: {},
      initializationOptions: { unityContext: sampleCtx },
    });

    const shaderPath = path.join(sampleCtx.projectRoot, 'Assets', 'Shaders', 'DiagTestVirtual.shader');
    const shaderUri = pathToFileURL(shaderPath).toString();
    const brokenShader = [
      'Shader "UnityBrain/DiagTest"',
      '{',
      '    Properties',
      '    {',
      '        _BadProp ("Bad", InvalidPropType) = 1',
      '    }',
      '    SubShader',
      '    {',
      '        Pass',
      '        {',
      '            Cull InvalidCullMode',
      '            HLSLPROGRAM',
      '            #include "Packages/nonexistent.pkg/Missing.hlsl"',
      '            float4 Frag() : SV_Target',
      '            {',
      '                return float4(1, 0, 0, 1)',
      '            }',
      '            ENDHLSL',
      '        }',
      '    }',
      '}',
    ].join('\n');

    await clientConn.sendNotification('textDocument/didOpen', {
      textDocument: {
        uri: shaderUri,
        languageId: 'shaderlab',
        version: 1,
        text: brokenShader,
      },
    });

    for (let w = 0; w < 50 && published.length === 0; w++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(published.length).toBeGreaterThanOrEqual(1);
    const latest = published[published.length - 1];
    expect(latest.uri).toBe(shaderUri);
    expect(latest.diagnostics.length).toBeGreaterThanOrEqual(3);
    expect(latest.diagnostics.every((d) => d.source === 'unitysense-shader-lsp')).toBe(true);

    // Unresolved include (UB-SHADER-001)
    expect(latest.diagnostics.some((d) => d.code === 'UB-SHADER-001' && d.message.includes('Missing.hlsl'))).toBe(true);
    // ShaderLab Properties syntax error
    expect(latest.diagnostics.some((d) => d.message.includes('InvalidPropType'))).toBe(true);
    // ShaderLab RenderState error
    expect(latest.diagnostics.some((d) => d.message.includes('InvalidCullMode') || d.message.includes('Cull'))).toBe(true);
    // HLSL syntax error (missing semicolon or missing #pragma vertex)
    expect(latest.diagnostics.some((d) => d.range.start.line >= 11)).toBe(true);

    // Verify clean real shader from TestUnityProject clears diagnostics on didChange
    const cleanShaderPath = path.join(sampleCtx.projectRoot, 'Assets', 'Shaders', 'FeatureTestLit.shader');
    const cleanText = fs.readFileSync(cleanShaderPath, 'utf8');
    const beforeClear = published.length;
    await clientConn.sendNotification('textDocument/didChange', {
      textDocument: { uri: shaderUri, version: 2 },
      contentChanges: [{ text: cleanText }],
    });
    for (let w = 0; w < 50 && published.length === beforeClear; w++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const afterClean = published[published.length - 1];
    expect(afterClean.diagnostics.filter((d) => d.code === 'UB-SHADER-001')).toHaveLength(0);

    // Toggle diagnostics off and back on via unitySense/setDiagnosticsEnabled
    const beforeDisable = published.length;
    await clientConn.sendNotification('textDocument/didChange', {
      textDocument: { uri: shaderUri, version: 3 },
      contentChanges: [{ text: brokenShader }],
    });
    for (let w = 0; w < 50 && published.length === beforeDisable; w++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(published[published.length - 1].diagnostics.length).toBeGreaterThanOrEqual(3);

    const beforeToggleOff = published.length;
    await clientConn.sendNotification('unitySense/setDiagnosticsEnabled', { enabled: false });
    for (let w = 0; w < 50 && published.length === beforeToggleOff; w++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(published[published.length - 1].diagnostics).toEqual([]);

    const beforeToggleOn = published.length;
    await clientConn.sendNotification('unitySense/setDiagnosticsEnabled', { enabled: true });
    for (let w = 0; w < 50 && published.length === beforeToggleOn; w++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(published[published.length - 1].diagnostics.length).toBeGreaterThanOrEqual(3);
  });
});
