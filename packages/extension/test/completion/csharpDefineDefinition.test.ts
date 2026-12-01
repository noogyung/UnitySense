import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, it } from 'vitest';
import * as vscode from 'vscode';
import { UnityCSharpDefinitionProvider } from '../../src/completion/unityCSharpDefinitionProvider.ts';
import type { ProjectSettingsCache } from '../../src/contracts/index.ts';

function emptyCache(): ProjectSettingsCache {
  return {
    schemaVersion: 1,
    updatedAt: '',
    tags: [],
    layers: [],
    sortingLayers: [],
    inputAxes: [],
    buildScenes: [],
    animatorControllers: [],
  };
}

describe('C# #define and inactive preprocessor branch Go-to-Definition', () => {
  beforeEach(() => {
    vscode.__mock.reset();
  });

  it('navigates from #if SYMBOL to local #define and ProjectSettings.asset', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'unitysense-csf12-'));
    try {
      fs.mkdirSync(path.join(tmpRoot, 'Assets', 'Scripts'), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, 'ProjectSettings'), { recursive: true });

      const psPath = path.join(tmpRoot, 'ProjectSettings', 'ProjectSettings.asset');
      fs.writeFileSync(psPath, 'scriptingDefineSymbols:\n  1: PROJECT_GLOBAL_DEF\n', 'utf8');

      const csPath = path.join(tmpRoot, 'Assets', 'Scripts', 'DefineNav.cs');
      const csCode = [
        '#define TEST_FEATURE_A',
        'using UnityEngine;',
        'public class DefineNav : MonoBehaviour {',
        '  void Start() {',
        '#if TEST_FEATURE_A',
        '    Debug.Log("A");',
        '#endif',
        '#if PROJECT_GLOBAL_DEF',
        '    Debug.Log("B");',
        '#endif',
        '  }',
        '}',
      ].join('\n');
      fs.writeFileSync(csPath, csCode, 'utf8');

      const doc = vscode.__mock.createTextDocument(vscode.Uri.file(csPath), csCode, 'csharp');
      const provider = new UnityCSharpDefinitionProvider({
        projectRoot: tmpRoot,
        getCache: emptyCache,
      });

      const localLoc = await provider.provideDefinition(doc, new vscode.Position(4, 6));
      assert.ok(localLoc);
      assert.equal(localLoc.uri.fsPath, csPath);
      assert.equal(localLoc.range.start.line, 0);

      const globalLoc = await provider.provideDefinition(doc, new vscode.Position(7, 6));
      assert.ok(globalLoc);
      assert.equal(globalLoc.uri.fsPath, psPath);
      assert.equal(globalLoc.range.start.line, 1);

      provider.dispose();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('resolves F12 inside inactive C# branches via same-file declarations, active-branch Roslyn proxy, and workspace fallback', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'unitysense-csinactive-'));
    try {
      fs.mkdirSync(path.join(tmpRoot, 'Assets', 'Scripts'), { recursive: true });

      const helperPath = path.join(tmpRoot, 'Assets', 'Scripts', 'ExternalHelper.cs');
      fs.writeFileSync(
        helperPath,
        'public class ExternalHelper {\n  public static void Ping() {}\n}\n',
        'utf8',
      );

      const csPath = path.join(tmpRoot, 'Assets', 'Scripts', 'InactiveTest.cs');
      const csCode = [
        '#define TEST_FEATURE_A',
        'using UnityEngine;',
        'public class InactiveTest : MonoBehaviour {',
        '  private int _myField;',
        '  private void HelperMethod() {}',
        '  private void Start() {',
        '#if TEST_FEATURE_A',
        '    Debug.Log("Active");',
        '#else',
        '    Debug.Log("Inactive");',
        '    HelperMethod();',
        '    _myField = 1;',
        '    ExternalHelper.Ping();',
        '#endif',
        '  }',
        '}',
      ].join('\n');
      fs.writeFileSync(csPath, csCode, 'utf8');

      const doc = vscode.__mock.createTextDocument(vscode.Uri.file(csPath), csCode, 'csharp');
      const provider = new UnityCSharpDefinitionProvider({
        projectRoot: tmpRoot,
        getCache: emptyCache,
      });

      const mockDebugUri = vscode.Uri.file(path.join(tmpRoot, 'UnityEngine.Debug.cs'));
      let proxyCalls = 0;
      const cmdDisp = vscode.commands.registerCommand(
        'vscode.executeDefinitionProvider',
        async (_uri: vscode.Uri, pos: vscode.Position) => {
          proxyCalls++;
          // Should be proxied to active line 7 (`Debug.Log("Active")`)
          if (pos.line === 7) {
            return [new vscode.Location(mockDebugUri, new vscode.Position(10, 4))];
          }
          return [];
        },
      );

      // 1. Same-file method & field inside #else
      const methodLoc = await provider.provideDefinition(doc, new vscode.Position(10, 6));
      assert.ok(methodLoc);
      assert.equal(methodLoc.range.start.line, 4);

      const fieldLoc = await provider.provideDefinition(doc, new vscode.Position(11, 6));
      assert.ok(fieldLoc);
      assert.equal(fieldLoc.range.start.line, 3);

      // 2. Active-branch Roslyn proxy for Debug.Log inside #else
      const debugLoc = await provider.provideDefinition(doc, new vscode.Position(9, 11));
      assert.ok(debugLoc);
      assert.equal(debugLoc.uri.fsPath, mockDebugUri.fsPath);
      assert.equal(proxyCalls, 1);

      // 3. Workspace .cs fallback for ExternalHelper.Ping() when not in active branch
      const extLoc = await provider.provideDefinition(doc, new vscode.Position(12, 20));
      assert.ok(extLoc);
      assert.equal(extLoc.uri.fsPath, helperPath);
      assert.equal(extLoc.range.start.line, 1);

      // 4. Library/PackageCache fallback for UPM package APIs inside inactive branch
      const pkgCacheCs = path.join(
        tmpRoot,
        'Library',
        'PackageCache',
        'com.unity.sample@1.0.0',
        'Runtime',
        'PackageApi.cs',
      );
      fs.mkdirSync(path.dirname(pkgCacheCs), { recursive: true });
      fs.writeFileSync(
        pkgCacheCs,
        'public class PackageApi {\n  public static void CallPkg() {}\n}\n',
        'utf8',
      );
      const pkgUseCode = [
        '#if false',
        'public class UsesPkg { void F() { PackageApi.CallPkg(); } }',
        '#endif',
      ].join('\n');
      const pkgDoc = vscode.__mock.createTextDocument(
        vscode.Uri.file(path.join(tmpRoot, 'Assets', 'Scripts', 'UsesPkg.cs')),
        pkgUseCode,
        'csharp',
      );
      const pkgLoc = await provider.provideDefinition(pkgDoc, new vscode.Position(1, 47));
      assert.ok(pkgLoc);
      assert.equal(pkgLoc.uri.fsPath, pkgCacheCs);
      assert.equal(pkgLoc.range.start.line, 1);

      // 5. Compiled Unity DLL type (e.g. Animator) inside #if false resolved via workspace active-code Roslyn proxy
      const otherActivePath = path.join(tmpRoot, 'Assets', 'Scripts', 'OtherActiveUser.cs');
      const otherActiveCode = 'using UnityEngine;\npublic class OtherActiveUser {\n  Animator _anim;\n}\n';
      fs.writeFileSync(otherActivePath, otherActiveCode, 'utf8');
      const prevOpenDoc = vscode.workspace.openTextDocument;
      (vscode.workspace as unknown as { openTextDocument: (uri: vscode.Uri) => Promise<vscode.TextDocument> }).openTextDocument =
        async (uri: vscode.Uri) =>
          vscode.__mock.createTextDocument(uri, fs.readFileSync(uri.fsPath, 'utf8'), 'csharp');

      const mockAnimatorMetaUri = vscode.Uri.file(path.join(tmpRoot, 'Animator.cs'));
      const dllCmdDisp = vscode.commands.registerCommand(
        'vscode.executeDefinitionProvider',
        async (uri: vscode.Uri, pos: vscode.Position) => {
          if (uri.fsPath === otherActivePath && pos.line === 2) {
            return [new vscode.Location(mockAnimatorMetaUri, new vscode.Position(1, 0))];
          }
          return [];
        },
      );
      try {
        const animInactiveCode = '#if false\nAnimator a = null;\n#endif\n';
        const animDoc = vscode.__mock.createTextDocument(
          vscode.Uri.file(path.join(tmpRoot, 'Assets', 'Scripts', 'UsesAnimatorInactive.cs')),
          animInactiveCode,
          'csharp',
        );
        const animLoc = await provider.provideDefinition(animDoc, new vscode.Position(1, 3));
        assert.ok(animLoc);
        assert.equal(animLoc.uri.fsPath, mockAnimatorMetaUri.fsPath);
      } finally {
        dllCmdDisp.dispose();
        (vscode.workspace as unknown as { openTextDocument: typeof prevOpenDoc }).openTextDocument = prevOpenDoc;
      }

      cmdDisp.dispose();
      provider.dispose();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('ignores return/await/new keywords as return types and scopes member lookup to target class braces', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'unitysense-def-scope-'));
    try {
      const assetsScripts = path.join(tmpRoot, 'Assets', 'Scripts');
      fs.mkdirSync(assetsScripts, { recursive: true });

      const typesPath = path.join(assetsScripts, 'TwoClasses.cs');
      fs.writeFileSync(
        typesPath,
        [
          'public class ClassA',
          '{',
          '    public void OnlyInA() {}',
          '}',
          'public class ClassB',
          '{',
          '    public void Target() {}',
          '}',
        ].join('\n'),
        'utf8',
      );

      const provider = new UnityCSharpDefinitionProvider({
        projectRoot: tmpRoot,
        getCache: emptyCache,
      });

      // 1. Same-file: `return Target();` must NOT be matched as declaration of Target;
      //    ClassA.Target must NOT jump to ClassB.Target
      const sameFileCode = [
        '#if false',
        'public class Caller',
        '{',
        '    int Run() { return Target(); }',
        '    void Call() { ClassA.Target(); }',
        '}',
        'public class ClassA { public void Other() {} }',
        'public class ClassB { public void Target() {} }',
        '#endif',
      ].join('\n');
      const sameFileDoc = vscode.__mock.createTextDocument(
        vscode.Uri.file(path.join(assetsScripts, 'SameFileScope.cs')),
        sameFileCode,
        'csharp',
      );
      const returnLoc = await provider.provideDefinition(sameFileDoc, new vscode.Position(3, 22));
      // Should NOT point to line 3 (`return Target();`), should resolve to ClassB.Target (line 7) or undefined
      assert.ok(!returnLoc || returnLoc.range.start.line !== 3);

      const scopedSameFileLoc = await provider.provideDefinition(sameFileDoc, new vscode.Position(4, 26));
      assert.equal(scopedSameFileLoc, undefined);

      // 2. Workspace fallback: ClassA.Target in TwoClasses.cs must NOT jump to ClassB.Target
      const wsCode = ['#if false', 'ClassA.Target();', '#endif'].join('\n');
      const wsDoc = vscode.__mock.createTextDocument(
        vscode.Uri.file(path.join(assetsScripts, 'WsScope.cs')),
        wsCode,
        'csharp',
      );
      const wsLoc = await provider.provideDefinition(wsDoc, new vscode.Position(1, 9));
      assert.equal(wsLoc, undefined);

      provider.dispose();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
