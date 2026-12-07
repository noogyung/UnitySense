import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as vscode from 'vscode';
import { activate, deactivate } from '../../src/extension.ts';

const tempDirs: string[] = [];

const EXCLUDED_TOP_DIRS = new Set(['Temp', 'Logs', 'UserSettings', 'obj', '.git', '.unitybrain']);

function copyDirRecursive(src: string, dst: string, relBase = ''): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (!relBase && EXCLUDED_TOP_DIRS.has(entry.name)) {
      continue;
    }
    if (relBase === 'Library' && entry.name !== 'PackageCache') {
      continue;
    }

    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath, relPath);
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function createMockExtensionContext(extensionPath: string): vscode.ExtensionContext {
  const storageDir = path.join(extensionPath, 'test-output', 'e2e-storage');
  return {
    subscriptions: [],
    extensionPath,
    extensionUri: vscode.Uri.file(extensionPath),
    globalStorageUri: vscode.Uri.file(storageDir),
    storageUri: vscode.Uri.file(storageDir),
    extensionMode: vscode.ExtensionMode.Test,
    asAbsolutePath: (rel: string) => path.resolve(extensionPath, rel),
  } as unknown as vscode.ExtensionContext;
}

afterEach(() => {
  deactivate();
  vscode.__mock.reset();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('UnitySense Extension End-to-End Integration Suite', () => {
  it('activates on a temp copy of TestUnityProject without creating Directory.Build.props and integrates Shader Definition/Variants, C# Completions, CodeLens, and Meta Sync', async () => {
    const repoRoot = process.cwd();
    const fixtureProject = path.join(repoRoot, 'TestUnityProject');
    const extensionRoot = path.join(repoRoot, 'packages', 'extension');

    const workDir = path.join(
      repoRoot,
      'test-output',
      `e2e-unity-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    // Copy TestUnityProject into an isolated temp directory so tests never mutate the tracked project.
    const sampleRoot = path.join(workDir, 'TestUnityProject');
    const mockEditor = path.join(workDir, 'MockEditor');
    copyDirRecursive(fixtureProject, sampleRoot);
    fs.mkdirSync(path.join(mockEditor, 'Data', 'CGIncludes'), { recursive: true });
    fs.mkdirSync(
      path.join(mockEditor, 'Data', 'Resources', 'PackageManager', 'BuiltInPackages', 'com.unity.modules.physics', 'Shaders'),
      { recursive: true },
    );
    fs.writeFileSync(path.join(mockEditor, 'Data', 'CGIncludes', 'UnityCG.cginc'), '// mock UnityCG\n');
    fs.rmSync(path.join(sampleRoot, 'Directory.Build.props'), { force: true });
    tempDirs.push(workDir);

    (vscode.workspace as { workspaceFolders?: readonly vscode.WorkspaceFolder[] }).workspaceFolders = [
      { uri: vscode.Uri.file(sampleRoot), name: 'TestUnityProject', index: 0 },
    ];

    const extCtx = createMockExtensionContext(extensionRoot);
    const api = await activate(extCtx, {
      workspaceRoot: sampleRoot,
      unityEditorPath: mockEditor,
      enableWatchers: false,
      daemonTransportFactory: () => ({
        sendRequest: async <T>(method: string) => {
          if (method === 'usage/findByScriptGuid') {
            return {
              locations: [
                {
                  assetPath: 'Assets/Scenes/Main.unity',
                  assetType: 'scene',
                  assetGuid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                  gameObjectPath: 'Player',
                  fileId: '101',
                  line: 14,
                  usageKind: 'component',
                },
              ],
            } as T;
          }
          if (method === 'inspector/getSerializedValues') {
            return { fields: [] } as T;
          }
          if (method === 'usage/findByMethod') {
            return { locations: [] } as T;
          }
          return { state: 'ready', indexedAssets: 1, indexedMetas: 1, lastBuildMs: 1 } as T;
        },
        dispose: () => {},
      }),
    });

    expect(api).toBeDefined();
    expect(api!.context.editorVersion).toContain('6000.');

    // 1. Verify no Directory.Build.props or disk cache files are created inside the Unity project
    const propsPath = path.join(sampleRoot, 'Directory.Build.props');
    expect(fs.existsSync(propsPath)).toBe(false);

    expect(fs.existsSync(api!.context.cacheDir)).toBe(false);
    const memCache = api!.settingsWatcher.getCache();
    expect(memCache.tags).toContain('Enemy');
    expect(memCache.tags).toContain('Collectible');
    expect(memCache.tags).toContain('Hazard');
    expect(memCache.layers.some((l: { name: string }) => l.name === 'Ground')).toBe(true);
    expect(memCache.layers.some((l: { name: string }) => l.name === 'Interactable')).toBe(true);

    // 2. Verify ShaderLab relative #include Go-to-Definition + Shader Variant CodeLens on real FeatureTestLit.shader
    const testLitPath = path.join(sampleRoot, 'Assets', 'Shaders', 'FeatureTestLit.shader');
    const testLitText = fs.readFileSync(testLitPath, 'utf8');
    const shaderDoc = vscode.__mock.createTextDocument(
      vscode.Uri.file(testLitPath),
      testLitText,
      'unity-shaderlab',
    );

    const defEntry = vscode.__mock.registeredProviders.find((p: { type: string }) => p.type === 'definition');
    expect(defEntry).toBeDefined();
    const defProvider = defEntry!.provider as {
      provideDefinition: (doc: vscode.TextDocument, pos: vscode.Position) => vscode.Location[];
    };
    const commonIncludeLine = testLitText.split(/\r?\n/).findIndex((l) => l.includes('Include/TestCommon.hlsl'));
    const defs = defProvider.provideDefinition(shaderDoc, new vscode.Position(commonIncludeLine, 25));
    expect(defs.length).toBeGreaterThan(0);
    expect(defs[0].uri.fsPath.replace(/\\/g, '/')).toMatch(
      /Assets\/Shaders\/Include\/TestCommon\.hlsl$/,
    );

    const variantLenses = api!.shaderVariantCodeLensProvider.provideCodeLenses(shaderDoc);
    expect(variantLenses.length).toBe(1);
    expect(variantLenses[0].command?.title).toBe('$(layers) [UnitySense] 셰이더 배리언트 2개');

    // 3. Verify C# CompareTag("") completion + Asset Usage CodeLens
    const scriptsDir = path.join(sampleRoot, 'Assets', 'Scripts');
    fs.mkdirSync(scriptsDir, { recursive: true });
    const csPath = path.join(scriptsDir, 'HeroBehaviour.cs');
    const csText = [
      'using UnityEngine;',
      '',
      'public class HeroBehaviour : MonoBehaviour',
      '{',
      '    void Update()',
      '    {',
      '        if (CompareTag("',
      '    }',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(csPath, csText, 'utf8');
    fs.writeFileSync(`${csPath}.meta`, 'guid: 99887766554433221100ffeeddccbbaa\n', 'utf8');

    const csDoc = vscode.__mock.createTextDocument(vscode.Uri.file(csPath), csText, 'csharp');
    const compItems = await api!.stringCompletionProvider.provideCompletionItems(
      csDoc,
      new vscode.Position(6, 24),
    );
    expect(compItems).toBeDefined();
    expect(compItems!.some((i) => i.label === 'Enemy')).toBe(true);
    expect(compItems!.some((i) => i.label === 'Collectible')).toBe(true);

    const usageLenses = await api!.assetUsageCodeLensProvider.provideCodeLenses(
      csDoc,
      new vscode.CancellationTokenSource().token,
    );
    expect(usageLenses.length).toBeGreaterThan(0);
    expect(usageLenses[0].command?.title).toBe('$(symbol-reference) [UnitySense] 에셋 참조 1곳 (씬 1개)');

    // 4. Verify .meta lifecycle sync on newly created file
    const spawnedCs = path.join(scriptsDir, 'NewItem.cs');
    fs.writeFileSync(spawnedCs, 'public class NewItem {}', 'utf8');
    const createdMetas = await api!.metaSyncManager.handleDidCreateFiles([vscode.Uri.file(spawnedCs)]);
    expect(createdMetas.length).toBe(1);
    expect(fs.readFileSync(`${spawnedCs}.meta`, 'utf8')).toMatch(/guid:\s+[0-9a-f]{32}/);

    // 5. Verify clean deactivation disposes everything
    for (const s of extCtx.subscriptions) {
      s.dispose();
    }
    deactivate();
  });
});
