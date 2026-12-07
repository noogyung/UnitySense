import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as vscode from 'vscode';
import {
  invalidateCustomEditorCache,
  setCsFileIndexProvider,
} from '../../../unity-core/src/shader/customEditor/customEditorCache.ts';
import { resolveCustomEditorDefinition } from '../../../unity-core/src/shader/customEditor/customEditorMatcher.ts';
import { UnityVirtualPathResolver } from '../../../unity-core/src/vfs/virtualPathResolver.ts';
import { CustomInspectorIndex } from '../../src/codelens/customInspectorIndex.ts';
import { parseCustomInspectorFile } from '../../src/codelens/customInspectorParser.ts';
import {
  type DaemonClientTransport,
  UnityAssetUsageCodeLensProvider,
  UnityDaemonClient,
} from '../../src/codelens/unityAssetUsageCodeLensProvider.ts';
import type { UnityProjectContext } from '../../src/contracts/index.ts';

const tempDirs: string[] = [];

function makeTempProject(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setCsFileIndexProvider(null);
  vscode.__mock.reset();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('CustomInspector & AsyncCsFileIndex', () => {
  it('parses [CustomEditor(typeof(...))] and FindProperty/FindPropertyRelative/nameof while ignoring comments', () => {
    const cs = [
      'using UnityEditor;',
      'namespace Game.Editor {',
      '  // [CustomEditor(typeof(IgnoredTarget))]',
      '  [CustomEditor(typeof(Game.Gameplay.PlayerController), true)]',
      '  public class PlayerControllerEditor : Editor {',
      '    public override void OnInspectorGUI() {',
      '      // serializedObject.FindProperty("_commentedOut");',
      '      var spd = serializedObject.FindProperty("_moveSpeed");',
      '      var nested = spd.FindPropertyRelative("boostMultiplier");',
      '      var hp = serializedObject.FindProperty(nameof(Game.Gameplay.PlayerController._hp));',
      '    }',
      '  }',
      '}',
    ].join('\n');

    const descs = parseCustomInspectorFile('Assets/Editor/PlayerControllerEditor.cs', cs);
    expect(descs.length).toBe(1);
    expect(descs[0].targetClassName).toBe('PlayerController');
    expect(descs[0].editorClassName).toBe('PlayerControllerEditor');
    expect(descs[0].editorForChildClasses).toBe(true);
    expect(descs[0].isInEditorFolder).toBe(true);
    expect(descs[0].fieldRefs.map((r) => r.fieldName)).toEqual([
      '_moveSpeed',
      'boostMultiplier',
      '_hp',
    ]);
    expect(descs[0].fieldRefs[0].line).toBe(7);
    expect(descs[0].fieldRefs[2].line).toBe(9);
  });

  it('prioritizes Assets/Editor inspectors first and supports incremental upsert/remove', () => {
    const root = makeTempProject('ub-insp-idx-');
    const pkgEditor = path.join(root, 'Packages', 'com.pkg', 'Editor', 'PkgHeroEditor.cs');
    const assetsNonEditor = path.join(root, 'Assets', 'Scripts', 'InlineHeroEditor.cs');
    const assetsEditor = path.join(root, 'Assets', 'Editor', 'HeroEditor.cs');
    fs.mkdirSync(path.dirname(pkgEditor), { recursive: true });
    fs.mkdirSync(path.dirname(assetsNonEditor), { recursive: true });
    fs.mkdirSync(path.dirname(assetsEditor), { recursive: true });

    fs.writeFileSync(
      pkgEditor,
      '[CustomEditor(typeof(Hero))] public class PkgHeroEditor : Editor { void F() { serializedObject.FindProperty("_hp"); } }',
    );
    fs.writeFileSync(
      assetsNonEditor,
      '[CustomEditor(typeof(Hero))] public class InlineHeroEditor : Editor {}',
    );
    fs.writeFileSync(
      assetsEditor,
      '[CustomEditor(typeof(Hero))] public class HeroEditor : Editor { void F() { serializedObject.FindProperty("_hp"); } }',
    );

    const idx = new CustomInspectorIndex(root);
    const list = idx.getInspectorsForTarget('Hero');
    expect(list.map((i) => i.editorClassName)).toEqual([
      'HeroEditor',
      'InlineHeroEditor',
      'PkgHeroEditor',
    ]);
    expect(idx.getFieldReferencesForTarget('Hero', '_hp').length).toBe(2);

    idx.removeFile(assetsEditor);
    expect(idx.getInspectorsForTarget('Hero').map((i) => i.editorClassName)).toEqual([
      'InlineHeroEditor',
      'PkgHeroEditor',
    ]);

    idx.upsertFile(
      assetsEditor,
      '[CustomEditor(typeof(Hero))] public class HeroEditorV2 : Editor { void F() { serializedObject.FindProperty("_speed"); } }',
    );
    expect(idx.getInspectorsForTarget('Hero')[0].editorClassName).toBe('HeroEditorV2');
    expect(idx.getFieldReferencesForTarget('Hero', '_speed').length).toBe(1);
  });

  it('emits priority Custom Inspector CodeLens before asset usage and field ref CodeLens even without showSerializedFieldValues', async () => {
    const root = makeTempProject('ub-insp-codelens-');
    const targetPath = path.join(root, 'Assets', 'Scripts', 'HeroUnit.cs');
    const editorPath = path.join(root, 'Assets', 'Editor', 'HeroUnitEditor.cs');
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.mkdirSync(path.dirname(editorPath), { recursive: true });

    const targetCode = [
      'using UnityEngine;',
      'public class HeroUnit : MonoBehaviour {',
      '  [SerializeField] private float _moveSpeed = 5f;',
      '}',
    ].join('\n');
    const editorCode = [
      'using UnityEditor;',
      '[CustomEditor(typeof(HeroUnit))]',
      'public class HeroUnitEditor : Editor {',
      '  public override void OnInspectorGUI() {',
      '    serializedObject.FindProperty("_moveSpeed");',
      '  }',
      '}',
    ].join('\n');
    fs.writeFileSync(targetPath, targetCode, 'utf8');
    fs.writeFileSync(`${targetPath}.meta`, 'guid: 1234567890abcdef1234567890abcdef\n', 'utf8');
    fs.writeFileSync(editorPath, editorCode, 'utf8');

    const transport: DaemonClientTransport = {
      sendRequest: async <T>(method: string) => {
        if (method === 'usage/findByScriptGuid') return { locations: [] } as T;
        if (method === 'usage/findByMethods') return {} as T;
        return { fields: [] } as T;
      },
      dispose: () => {},
    };
    const daemonClient = new UnityDaemonClient({
      projectRoot: root,
      extensionPath: root,
      cacheDir: path.join(root, 'Library', 'UnityBrainCache'),
      transportFactory: () => transport,
    });
    const customInspectorIndex = new CustomInspectorIndex(root);
    const provider = new UnityAssetUsageCodeLensProvider(
      root,
      daemonClient,
      undefined,
      customInspectorIndex,
    );

    try {
      const doc = vscode.__mock.createTextDocument(vscode.Uri.file(targetPath), targetCode, 'csharp');
      const lenses = await provider.provideCodeLenses(doc, new vscode.CancellationTokenSource().token);

      const classLenses = lenses.filter((l) => l.range.start.line === 1);
      expect(classLenses.length).toBeGreaterThanOrEqual(2);
      expect(classLenses[0].command?.title).toContain('Custom Inspector: HeroUnitEditor');
      expect(classLenses[0].command?.command).toBe('unitySense.openCustomInspector');
      expect(classLenses[1].command?.title).toContain('에셋 참조');

      const fieldLenses = lenses.filter((l) => l.range.start.line === 2);
      expect(fieldLenses.length).toBe(1);
      expect(fieldLenses[0].command?.title).toContain('Custom Inspector 참조 1곳 (HeroUnitEditor)');
    } finally {
      provider.dispose();
      daemonClient.dispose();
    }
  });

  it('uses injected ICsFileIndexProvider in CustomEditor F12 lookup without crawling filesystem', () => {
    const root = makeTempProject('ub-async-cs-dip-');
    const customCs = path.join(root, 'Assets', 'Editor', 'FastShaderGUI.cs');
    fs.mkdirSync(path.dirname(customCs), { recursive: true });
    fs.writeFileSync(
      customCs,
      'using UnityEditor;\npublic class FastShaderGUI : ShaderGUI {}',
      'utf8',
    );
    invalidateCustomEditorCache(root);

    let providerCalls = 0;
    setCsFileIndexProvider({
      getCachedCsFiles: (dir) => {
        if (path.resolve(dir) === path.resolve(path.join(root, 'Assets'))) {
          providerCalls++;
          return [customCs];
        }
        return [];
      },
    });

    const ctx: UnityProjectContext = {
      projectRoot: root,
      editorVersion: '6000.0.23f1',
      editorInstallPath: null,
      cgIncludesPath: null,
      builtInPackagesPath: null,
      manifestPath: path.join(root, 'Packages', 'manifest.json'),
      packagesLockPath: null,
      cacheDir: path.join(root, 'Library', 'UnityBrainCache'),
    };
    const resolver = new UnityVirtualPathResolver(ctx);
    const locs = resolveCustomEditorDefinition(resolver, 'FastShaderGUI');
    expect(providerCalls).toBeGreaterThan(0);
    expect(locs.length).toBe(1);
    expect(path.resolve(locs[0].filePath)).toBe(path.resolve(customCs));
  });
});
