import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, it } from 'vitest';
import * as vscode from 'vscode';
import {
  collectCSharpProjectDefines,
  CSharpInactiveBranchDecorator,
  evaluateCSharpInactiveRanges,
  extractRoslynExcludedCodeRanges,
  getInactiveTokenColors,
  isLineInInactiveCSharpBranch,
  tokenizeInactiveCSharpLines,
} from '../../src/editor/csharpPreprocessorDecorator.ts';

describe('csharpPreprocessorDecorator', () => {
  beforeEach(() => {
    vscode.__mock.reset();
  });

  it('evaluates #define/#undef/#if/#elif/#else/#endif and nested branches accurately', () => {
    const source = [
      '#define TEST_FEATURE_A',
      'using UnityEngine;',
      'public class Demo : MonoBehaviour {',
      '  void Start() {',
      '#if TEST_FEATURE_A',
      '    Debug.Log("active");',
      '#if false',
      '    Debug.Log("nested inactive");',
      '#endif',
      '#else',
      '    Debug.Log("inactive else");',
      '#endif',
      '#undef TEST_FEATURE_A',
      '#if TEST_FEATURE_A',
      '    Debug.Log("now inactive");',
      '#elif !TEST_FEATURE_A && (true || false)',
      '    Debug.Log("elif active");',
      '#endif',
      '  }',
      '}',
    ].join('\n');

    const ranges = evaluateCSharpInactiveRanges(source);
    assert.deepEqual(ranges, [
      { startLine: 7, endLine: 7 },
      { startLine: 10, endLine: 10 },
      { startLine: 14, endLine: 14 },
    ]);
    assert.equal(isLineInInactiveCSharpBranch(source, 5), false);
    assert.equal(isLineInInactiveCSharpBranch(source, 7), true);
    assert.equal(isLineInInactiveCSharpBranch(source, 10), true);
    assert.equal(isLineInInactiveCSharpBranch(source, 14), true);
    assert.equal(isLineInInactiveCSharpBranch(source, 16), false);
  });

  it('collects project defines from .csproj, ProjectSettings.asset, and csc.rsp and applies opacity 0.45 decoration', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'unitysense-csdef-'));
    try {
      fs.mkdirSync(path.join(tmpRoot, 'Assets', 'Scripts'), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, 'ProjectSettings'), { recursive: true });

      const csPath = path.join(tmpRoot, 'Assets', 'Scripts', 'Sample.cs');
      const csSource = [
        '#if CUSTOM_PROJ_DEFINE',
        'int activeLine = 1;',
        '#else',
        'int inactiveLine = 2;',
        '#endif',
      ].join('\n');
      fs.writeFileSync(csPath, csSource, 'utf8');

      fs.writeFileSync(
        path.join(tmpRoot, 'Assembly-CSharp.csproj'),
        '<Project><PropertyGroup><DefineConstants>UNITY_6000_0;UNITY_IOS;CUSTOM_PROJ_DEFINE</DefineConstants></PropertyGroup></Project>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmpRoot, 'ProjectSettings', 'ProjectSettings.asset'),
        'scriptingDefineSymbols:\n  1: PS_DEFINE_ONE;UNITY_ANDROID\notherKey: 1\n',
        'utf8',
      );
      fs.writeFileSync(path.join(tmpRoot, 'Assets', 'csc.rsp'), '-define:RSP_DEFINE\n', 'utf8');

      const defines = collectCSharpProjectDefines(tmpRoot, csPath);
      assert.equal(defines.has('CUSTOM_PROJ_DEFINE'), true);
      assert.equal(defines.has('UNITY_IOS'), true);
      // When .csproj defines exist, conflicting platform defines from ProjectSettings.asset must NOT be merged
      assert.equal(defines.has('UNITY_ANDROID'), false);
      assert.equal(defines.has('PS_DEFINE_ONE'), false);
      assert.equal(defines.has('RSP_DEFINE'), true);

      const doc = vscode.__mock.createTextDocument(vscode.Uri.file(csPath), csSource, 'csharp');
      const appliedDecorations: vscode.Range[][] = [];
      const mockEditor = {
        document: doc,
        setDecorations: (_type: vscode.TextEditorDecorationType, ranges: vscode.Range[]) => {
          appliedDecorations.push(ranges);
        },
      } as unknown as vscode.TextEditor;

      const decorator = new CSharpInactiveBranchDecorator(tmpRoot);
      decorator.refreshEditor(mockEditor);

      // Alpha-only decoration by default (0 token color decorations)
      assert.equal(appliedDecorations.length, 1);
      assert.equal(appliedDecorations[0].length, 1);
      assert.equal(appliedDecorations[0][0].start.line, 3);
      assert.equal(appliedDecorations[0][0].end.line, 3);
      decorator.dispose();

      // Opt-in Roslyn excludedCode workaround: unitySense.csharp.inactiveBranchColorRestore = true
      await vscode.workspace
        .getConfiguration('unitySense')
        .update('csharp.inactiveBranchColorRestore', true, true);
      try {
        const appliedRestored: vscode.Range[][] = [];
        const restoreEditor = {
          document: doc,
          setDecorations: (_type: vscode.TextEditorDecorationType, ranges: vscode.Range[]) => {
            appliedRestored.push(ranges);
          },
        } as unknown as vscode.TextEditor;
        const restoreDecorator = new CSharpInactiveBranchDecorator(tmpRoot);
        restoreDecorator.refreshEditor(restoreEditor);
        // 1 opacity decoration + 9 per-token color restore decorations
        assert.equal(appliedRestored.length, 10);
        restoreDecorator.dispose();
      } finally {
        await vscode.workspace
          .getConfiguration('unitySense')
          .update('csharp.inactiveBranchColorRestore', false, true);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('tokenizes inactive C# lines into syntax categories while skipping active lines', () => {
    const lines = [
      'Debug.Log("Active");',
      '#if false',
      'Debug.Log("Feature A Inactive");',
      'Helper(); // note',
      '#endif',
    ];
    const inactive = evaluateCSharpInactiveRanges(lines.join('\n'));
    const tokens = tokenizeInactiveCSharpLines(lines, inactive);

    const slice = (kind: keyof typeof tokens): string[] =>
      tokens[kind].map((sp) => lines[sp.line].slice(sp.start, sp.end));

    // Active line 0 must not emit any tokens
    assert.equal(
      Object.values(tokens).some((arr) => arr.some((sp) => sp.line === 0)),
      false,
    );
    assert.deepEqual(slice('type'), ['Debug']);
    assert.deepEqual(slice('method'), ['Log', 'Helper']);
    assert.deepEqual(slice('string'), ['"Feature A Inactive"']);
    assert.deepEqual(slice('comment'), ['// note']);
    assert.deepEqual(slice('punctuation'), ['.', '(', ');', '();']);
  });

  it('returns null token palette on Light/HighContrastLight themes and applies only opacity 0.45 decoration', () => {
    const darkPalette = getInactiveTokenColors(2);
    assert.ok(darkPalette !== null);
    assert.equal(getInactiveTokenColors(1), null);
    assert.equal(getInactiveTokenColors(4), null);

    const winWithTheme = vscode.window as unknown as {
      activeColorTheme?: { kind?: number };
    };
    const prevTheme = winWithTheme.activeColorTheme;
    try {
      winWithTheme.activeColorTheme = { kind: 1 }; // Light
      const csSource = ['#if false', 'int x = 1;', '#endif'].join('\n');
      const doc = vscode.__mock.createTextDocument(
        vscode.Uri.file('D:/Proj/Assets/Scripts/LightTest.cs'),
        csSource,
        'csharp',
      );
      const appliedDecorations: vscode.Range[][] = [];
      const mockEditor = {
        document: doc,
        setDecorations: (_type: vscode.TextEditorDecorationType, ranges: vscode.Range[]) => {
          appliedDecorations.push(ranges);
        },
      } as unknown as vscode.TextEditor;

      const decorator = new CSharpInactiveBranchDecorator('');
      decorator.refreshEditor(mockEditor);
      // Only 1 opacity decoration (0 token color decorations)
      assert.equal(appliedDecorations.length, 1);
      assert.equal(appliedDecorations[0].length, 1);
      assert.equal(appliedDecorations[0][0].start.line, 1);
      decorator.dispose();
    } finally {
      winWithTheme.activeColorTheme = prevTheme;
    }
  });

  it('falls back to ProjectSettings.asset when no .csproj exists and bounds projectDefinesCache', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'unitysense-csfallback-'));
    try {
      fs.mkdirSync(path.join(tmpRoot, 'ProjectSettings'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, 'ProjectSettings', 'ProjectSettings.asset'),
        'scriptingDefineSymbols:\n  1: PS_FALLBACK_DEFINE\notherKey: 1\n',
        'utf8',
      );
      const defines = collectCSharpProjectDefines(tmpRoot, path.join(tmpRoot, 'Assets', 'Test.cs'));
      assert.equal(defines.has('PS_FALLBACK_DEFINE'), true);

      // Exercise > 100 cache entries to verify LRU eviction works cleanly
      for (let i = 0; i < 110; i++) {
        const d = collectCSharpProjectDefines(tmpRoot, path.join(tmpRoot, 'Assets', `File${i}.cs`));
        assert.equal(d.has('PS_FALLBACK_DEFINE'), true);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('stops ProjectSettings.asset section at same/lower indent, matches forward-slash .csproj paths, and ignores #if inside verbatim/raw strings and comments', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'unitysense-csreg-'));
    try {
      fs.mkdirSync(path.join(tmpRoot, 'ProjectSettings'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, 'ProjectSettings', 'ProjectSettings.asset'),
        [
          'PlayerSettings:',
          '  scriptingDefineSymbols:',
          '    1: VALID_PS_DEFINE',
          '  productName: MyGame',
          '  companyName: MyStudio',
        ].join('\n'),
        'utf8',
      );
      const psDefines = collectCSharpProjectDefines(tmpRoot);
      assert.equal(psDefines.has('VALID_PS_DEFINE'), true);
      assert.equal(psDefines.has('MyGame'), false);
      assert.equal(psDefines.has('MyStudio'), false);

      // Forward-slash .csproj Include path (macOS/Linux style)
      fs.mkdirSync(path.join(tmpRoot, 'Assets', 'Scripts'), { recursive: true });
      const scriptPath = path.join(tmpRoot, 'Assets', 'Scripts', 'UnixStyle.cs');
      fs.writeFileSync(scriptPath, 'class UnixStyle {}', 'utf8');
      fs.writeFileSync(
        path.join(tmpRoot, 'Assembly-CSharp.csproj'),
        [
          '<Project>',
          '  <PropertyGroup><DefineConstants>CSPROJ_UNIX_DEFINE</DefineConstants></PropertyGroup>',
          '  <ItemGroup><Compile Include="Assets/Scripts/UnixStyle.cs" /></ItemGroup>',
          '</Project>',
        ].join('\n'),
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmpRoot, 'Assembly-CSharp-Editor.csproj'),
        '<Project><PropertyGroup><DefineConstants>WRONG_EDITOR_DEFINE</DefineConstants></PropertyGroup></Project>',
        'utf8',
      );

      const csprojDefines = collectCSharpProjectDefines(tmpRoot, scriptPath);
      assert.equal(csprojDefines.has('CSPROJ_UNIX_DEFINE'), true);
      assert.equal(csprojDefines.has('WRONG_EDITOR_DEFINE'), false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    const codeWithStringDirectives = [
      'public class StringDirectives {',
      '  string s = @"',
      '#if false',
      'should stay active',
      '#endif',
      '";',
      '  string r = """',
      '#if false',
      'raw string line',
      '#endif',
      '""";',
      '  /* block comment',
      '#if false',
      'commented out',
      '#endif',
      '  */',
      '}',
    ].join('\n');
    assert.deepEqual(evaluateCSharpInactiveRanges(codeWithStringDirectives), []);
  });

  it('reconciles inactive ranges with Roslyn excludedCode semantic tokens when Player.csproj is active', async () => {
    const noExcludedLegend = { tokenTypes: ['keyword', 'class'], tokenModifiers: [] } as unknown as vscode.SemanticTokensLegend;
    assert.equal(
      extractRoslynExcludedCodeRanges(noExcludedLegend, { data: new Uint32Array([0, 0, 5, 0, 0]) } as vscode.SemanticTokens),
      null,
    );

    const roslynLegend = { tokenTypes: ['keyword', 'excludedCode'], tokenModifiers: [] } as unknown as vscode.SemanticTokensLegend;
    const encoded = new Uint32Array([
      1, 0, 10, 1, 0,
      1, 0, 10, 1, 0,
      2, 0, 5, 0, 0,
    ]);
    assert.deepEqual(
      extractRoslynExcludedCodeRanges(roslynLegend, { data: encoded } as vscode.SemanticTokens),
      [{ startLine: 1, endLine: 2 }],
    );

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'unitysense-roslyn-sync-'));
    try {
      fs.mkdirSync(path.join(tmpRoot, 'Assets', 'Scripts'), { recursive: true });
      const csPath = path.join(tmpRoot, 'Assets', 'Scripts', 'EditorSplit.cs');
      const csSource = [
        '#if UNITY_EDITOR',
        'public class EditorOnly {}',
        '#else',
        'public class PlayerFallback {}',
        '#endif',
      ].join('\n');
      fs.writeFileSync(csPath, csSource, 'utf8');
      fs.writeFileSync(
        path.join(tmpRoot, 'Gameplay.csproj'),
        '<Project><PropertyGroup><DefineConstants>UNITY_EDITOR</DefineConstants></PropertyGroup><ItemGroup><Compile Include="Assets\\Scripts\\EditorSplit.cs" /></ItemGroup></Project>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmpRoot, 'Gameplay.Player.csproj'),
        '<Project><PropertyGroup><DefineConstants>UNITY_STANDALONE</DefineConstants></PropertyGroup><ItemGroup><Compile Include="Assets\\Scripts\\EditorSplit.cs" /></ItemGroup></Project>',
        'utf8',
      );

      const legendCmd = vscode.commands.registerCommand('vscode.provideDocumentSemanticTokensLegend', () => roslynLegend);
      const tokensCmd = vscode.commands.registerCommand('vscode.provideDocumentSemanticTokens', () => ({
        data: new Uint32Array([1, 0, 26, 1, 0]),
      }));

      try {
        const doc = vscode.__mock.createTextDocument(vscode.Uri.file(csPath), csSource, 'csharp');
        let lastRanges: readonly vscode.Range[] = [];
        const mockEditor = {
          document: doc,
          setDecorations: (_type: vscode.TextEditorDecorationType, ranges: readonly vscode.Range[]) => {
            lastRanges = ranges;
          },
        } as unknown as vscode.TextEditor;

        const decorator = new CSharpInactiveBranchDecorator(tmpRoot);
        decorator.refreshEditor(mockEditor);
        assert.equal(lastRanges[0]?.start.line, 3);

        await new Promise((r) => setTimeout(r, 20));
        assert.equal(lastRanges.length, 1);
        assert.equal(lastRanges[0].start.line, 1);
        assert.equal(lastRanges[0].end.line, 1);
        decorator.dispose();
      } finally {
        legendCmd.dispose();
        tokensCmd.dispose();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
