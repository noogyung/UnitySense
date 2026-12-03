import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as vscode from 'vscode';
import { IncludeDependencyGraph } from '../../unity-core/src/shader/indexer/hlslIncludeGraph.ts';
import { ShaderCompletionProvider } from '../../unity-core/src/shader/providers/completionProvider.ts';
import { UnityVirtualPathResolver } from '../../unity-core/src/vfs/virtualPathResolver.ts';
import { loadUnityApiDatabase } from '../src/completion/events/unityEventCatalog.ts';
import type { UnityProjectContext } from '../src/contracts/index.ts';
import { sanitizeCssColor } from '../src/git/gitBlameConfig.ts';
import {
  invalidateShaderNameCache,
  resolveShaderDefinitionByName,
} from '../src/shader/shaderFallbackResolver.ts';
import { executeShaderLiveTestCommand } from '../src/shader/shaderLiveTester.ts';
import { RIDER_DARK_TEXTMATE_RULES } from '../src/theme/riderTokenColorPalette.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeUnityContext(projectRoot: string): UnityProjectContext {
  return {
    projectRoot,
    editorVersion: '2022.3.20f1',
    editorInstallPath: null,
    cgIncludesPath: null,
    builtInPackagesPath: null,
    manifestPath: path.join(projectRoot, 'Packages', 'manifest.json'),
    packagesLockPath: null,
    cacheDir: path.join(projectRoot, 'Library', 'UnityBrainCache'),
  };
}

afterEach(() => {
  invalidateShaderNameCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Master Forensic Audit Regressions', () => {
  it('applies mid-word textEdit for ShaderLab and HLSL member-chain completions', () => {
    const root = makeTempDir('ub-shader-comp-');
    fs.mkdirSync(path.join(root, 'Assets', 'Shaders'), { recursive: true });
    const shaderPath = path.join(root, 'Assets', 'Shaders', 'Test.shader');
    const source = [
      'Shader "Custom/Test"',
      '{',
      '    SubShader',
      '    {',
      '        Pass',
      '        {',
      '            CullOff',
      '            HLSLPROGRAM',
      '            struct appdata { float2 uv : TEXCOORD0; };',
      '            float4 frag(appdata i) : SV_Target { return float4(i.uvx, 0, 1); }',
      '            ENDHLSL',
      '        }',
      '    }',
      '}',
    ].join('\n');
    fs.writeFileSync(shaderPath, source, 'utf8');

    const graph = new IncludeDependencyGraph(makeUnityContext(root));
    const provider = new ShaderCompletionProvider(graph);
    const uri = vscode.Uri.file(shaderPath).toString();

    const cullItems = provider.provideCompletionItems(uri, { line: 6, character: 14 }, source);
    const cullItem = cullItems.find((item) => item.label === 'Cull');
    expect(cullItem?.textEdit).toBeDefined();
    expect(cullItem?.textEdit?.range).toEqual({
      start: { line: 6, character: 12 },
      end: { line: 6, character: 19 },
    });

    const hlslLine = '            float4 frag(appdata i) : SV_Target { return float4(i.uvx, 0, 1); }';
    const uvStart = hlslLine.indexOf('uvx');
    const memberItems = provider.provideCompletionItems(
      uri,
      { line: 9, character: uvStart + 2 },
      source,
    );
    const uvItem = memberItems.find((item) => item.label === 'uv');
    expect(uvItem?.textEdit).toBeDefined();
    expect(uvItem?.textEdit?.range).toEqual({
      start: { line: 9, character: uvStart },
      end: { line: 9, character: uvStart + 3 },
    });
  });

  it('rebuilds shaderFallbackResolver index on lookup miss when a new shader is added', () => {
    const root = makeTempDir('ub-fallback-');
    fs.mkdirSync(path.join(root, 'Assets', 'Shaders'), { recursive: true });
    const resolver = new UnityVirtualPathResolver(makeUnityContext(root));

    expect(resolveShaderDefinitionByName(resolver, 'Custom/LateAdded')).toBeNull();

    const addedPath = path.join(root, 'Assets', 'Shaders', 'LateAdded.shader');
    fs.writeFileSync(addedPath, 'Shader "Custom/LateAdded" { SubShader { Pass {} } }\n', 'utf8');

    const resolved = resolveShaderDefinitionByName(resolver, 'Custom/LateAdded');
    expect(resolved).not.toBeNull();
    expect(resolved?.filePath).toBe(addedPath);
  });

  it('does not duplicate LSP diagnostics in diagnosticCollection during executeShaderLiveTestCommand', async () => {
    const root = makeTempDir('ub-livetest-');
    fs.mkdirSync(path.join(root, 'Assets', 'Shaders'), { recursive: true });
    const shaderPath = path.join(root, 'Assets', 'Shaders', 'Broken.shader');
    const brokenSource = [
      'Shader "Custom/Broken"',
      '{',
      '    SubShader',
      '    {',
      '        Pass',
      '        {',
      '            Cull InvalidMode',
      '        }',
      '    }',
      '}',
    ].join('\n');
    fs.writeFileSync(shaderPath, brokenSource, 'utf8');

    const doc = vscode.__mock.createTextDocument(
      vscode.Uri.file(shaderPath),
      brokenSource,
      'unity-shaderlab',
    );
    await vscode.window.showTextDocument(doc);

    const graph = new IncludeDependencyGraph(makeUnityContext(root));
    const collection = vscode.languages.createDiagnosticCollection('test-shader');
    const result = await executeShaderLiveTestCommand(
      graph,
      collection,
      undefined,
      undefined,
      () => true,
    );

    expect(result).not.toBeNull();
    expect(result!.diagnosticCount).toBeGreaterThan(0);
    expect(collection.get(doc.uri)).toEqual([]);
  });

  it('falls back gracefully when unity-api.json is malformed and supports valid CSS colors', () => {
    const root = makeTempDir('ub-apidb-');
    fs.mkdirSync(path.join(root, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(root, 'resources', 'unity-api.json'), '{not-valid-json', 'utf8');

    const db = loadUnityApiDatabase(root);
    expect(Array.isArray(db.types)).toBe(true);

    expect(sanitizeCssColor('hsl(210, 50%, 60%)', '#CBD5E1')).toBe('hsl(210, 50%, 60%)');
    expect(sanitizeCssColor('var(--vscode-editor-foreground)', '#CBD5E1')).toBe(
      'var(--vscode-editor-foreground)',
    );
    expect(sanitizeCssColor('silver', '#CBD5E1')).toBe('silver');
    expect(sanitizeCssColor('red; background: url(evil)', '#CBD5E1')).toBe('#CBD5E1');
  });

  it('includes HLSL string and escape scopes in Rider Dark TextMate rules', () => {
    const stringRule = RIDER_DARK_TEXTMATE_RULES.find((r) => r.name?.includes('Strings & Escapes'));
    const escapeRule = RIDER_DARK_TEXTMATE_RULES.find((r) =>
      r.name?.includes('String Escape Sequences'),
    );
    expect(stringRule?.scope).toContain('string.quoted.double.hlsl');
    expect(escapeRule?.scope).toContain('constant.character.escape.hlsl');
  });
});
