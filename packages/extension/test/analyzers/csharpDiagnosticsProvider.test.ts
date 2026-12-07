import { describe, expect, it } from 'vitest';
import * as vscode from 'vscode';
import {
  classifyTypeFromHoverText,
  collectUnityCSharpDiagnostics,
} from '../../src/analyzers/csharpDiagnosticsProvider.ts';
import {
  findEnclosingClassContext,
  maskCSharpCommentsAndStrings,
} from '../../src/completion/unityEventGenerator.ts';
import type { ProjectSettingsCache } from '../../src/contracts/index.ts';

function makeCache(): ProjectSettingsCache {
  return {
    schemaVersion: 1,
    updatedAt: '',
    tags: ['Untagged', 'Player', 'Enemy'],
    layers: [
      { index: 0, name: 'Default' },
      { index: 8, name: 'Hitbox' },
    ],
    sortingLayers: [],
    buildScenes: [
      { name: 'MainMenu', path: 'Assets/Scenes/MainMenu.unity', guid: 'scene-main', enabled: true, buildIndex: 0 },
      { name: 'DisabledScene', path: 'Assets/Scenes/DisabledScene.unity', guid: 'scene-disabled', enabled: false, buildIndex: -1 },
    ],
    inputAxes: [],
    animatorControllers: [],
  };
}

describe('collectUnityCSharpDiagnostics', () => {
  it('detects UB1002, UB1003, UB3002, UB3003 without touching Directory.Build.props', async () => {
    const code = [
      'using UnityEngine;',
      'using UnityEngine.SceneManagement;',
      'public class Sample : MonoBehaviour',
      '{',
      '    void Update()',
      '    {',
      '        var rb = GetComponent<Rigidbody>();',
      '        var cam = Camera.main;',
      '        mat.SetFloat("_Glossiness", 1f);',
      '        if (CompareTag("UnknownTag")) {}',
      '        int layer = LayerMask.NameToLayer("MissingLayer");',
      '        SceneManager.LoadScene("DisabledScene");',
      '    }',
      '}',
    ].join('\n');

    const doc = vscode.__mock.createTextDocument(
      vscode.Uri.file('Assets/Scripts/Sample.cs'),
      code,
      'csharp',
    );
    const diags = await collectUnityCSharpDiagnostics(doc, makeCache());
    const codes = diags.map((d) => d.code);

    expect(codes).toContain('UB1002');
    expect(codes).toContain('UB1003');
    expect(codes).toContain('UB3002');
    expect(codes).toContain('UB3003');
  });

  it('detects BurstCompile violations using built-in lists and C# LSP hover resolver', async () => {
    const code = [
      'using Unity.Burst;',
      '[BurstCompile]',
      'public struct MyJob',
      '{',
      '    public CustomRefClass badField;',
      '    public CustomValStruct goodField;',
      '    public void Execute()',
      '    {',
      '        string s = "oops";',
      '        var x = new CustomRefClass();',
      '        var boxed = (IMyInterface)goodField;',
      '        try { } catch { }',
      '    }',
      '    [BurstDiscard]',
      '    private void DebugLog() { string ok = "allowed"; }',
      '}',
    ].join('\n');

    const doc = vscode.__mock.createTextDocument(
      vscode.Uri.file('Assets/Scripts/MyJob.cs'),
      code,
      'csharp',
    );

    const mockHoverResolver = async (_d: vscode.TextDocument, _p: vscode.Position, typeName: string) => {
      if (typeName === 'CustomRefClass') return classifyTypeFromHoverText('```csharp\nclass Game.CustomRefClass\n```');
      if (typeName === 'CustomValStruct') return classifyTypeFromHoverText('```csharp\nstruct Game.CustomValStruct\n```');
      if (typeName === 'IMyInterface') return classifyTypeFromHoverText('```csharp\ninterface Game.IMyInterface\n```');
      return 'unknown' as const;
    };

    const diags = await collectUnityCSharpDiagnostics(doc, makeCache(), mockHoverResolver);

    expect(diags.some((d) => d.code === 'UB2001' && d.message.includes('CustomRefClass'))).toBe(true);
    expect(diags.some((d) => d.message.includes('CustomValStruct'))).toBe(false);
    expect(diags.some((d) => d.code === 'UB2002' && d.message.includes('IMyInterface'))).toBe(true);
    expect(diags.some((d) => d.code === 'UB2003')).toBe(true);
    expect(diags.some((d) => d.code === 'UB2004')).toBe(true);
    // [BurstDiscard] line (line 14) must be excluded
    expect(diags.some((d) => d.range.start.line === 14)).toBe(false);
  });

  it('skips Library/PackageCache files, suppresses UB1003 in ShaderGUI/Editor scripts, and emits UB1004 outside Editor folder without UNITY_EDITOR', async () => {
    const pkgCacheLit = vscode.__mock.createTextDocument(
      vscode.Uri.file('D:/Proj/Library/PackageCache/com.unity.render-pipelines.universal@d7774c218bdf/Editor/ShaderGUI/Shaders/LitShader.cs'),
      [
        'public class LitShader : BaseShaderGUI {',
        '    void Foo(Material m) {',
        '        if (m.HasProperty("_Emission")) m.SetFloat("_WorkflowMode", 1f);',
        '    }',
        '}',
      ].join('\n'),
      'csharp',
    );
    expect(await collectUnityCSharpDiagnostics(pkgCacheLit, makeCache())).toEqual([]);

    const editorGui = vscode.__mock.createTextDocument(
      vscode.Uri.file('D:/Proj/Assets/Editor/TestShaderGUI.cs'),
      [
        'using UnityEditor;',
        'public class TestShaderGUI : ShaderGUI {',
        '    public override void OnGUI(MaterialEditor ed, MaterialProperty[] props) {',
        '        var m = (UnityEngine.Material)ed.target;',
        '        m.SetFloat("_Surface", 1f);',
        '    }',
        '}',
      ].join('\n'),
      'csharp',
    );
    const editorDiags = await collectUnityCSharpDiagnostics(editorGui, makeCache());
    expect(editorDiags.some((d) => d.code === 'UB1003')).toBe(false);
    expect(editorDiags.some((d) => d.code === 'UB1004')).toBe(false);

    const misplacedGui = vscode.__mock.createTextDocument(
      vscode.Uri.file('D:/Proj/Assets/Shaders/TestShaderGUI.cs'),
      [
        'using UnityEditor;',
        'public class TestShaderGUI : ShaderGUI {',
        '    public override void OnGUI(MaterialEditor ed, MaterialProperty[] props) {}',
        '}',
      ].join('\n'),
      'csharp',
    );
    const misplacedDiags = await collectUnityCSharpDiagnostics(misplacedGui, makeCache());
    expect(misplacedDiags.some((d) => d.code === 'UB1004')).toBe(true);

    const guardedMisplacedGui = vscode.__mock.createTextDocument(
      vscode.Uri.file('D:/Proj/Assets/Shaders/TestShaderGUI.cs'),
      [
        '#if UNITY_EDITOR',
        'using UnityEditor;',
        'public class TestShaderGUI : ShaderGUI {}',
        '#endif',
      ].join('\n'),
      'csharp',
    );
    const guardedDiags = await collectUnityCSharpDiagnostics(guardedMisplacedGui, makeCache());
    expect(guardedDiags.some((d) => d.code === 'UB1004')).toBe(false);
  });

  it('skips UB1002 and UB1003 diagnostics inside inactive #if false preprocessor branches', async () => {
    const doc = vscode.__mock.createTextDocument(
      vscode.Uri.file('D:/Proj/Assets/Scripts/InactiveDiagSkip.cs'),
      [
        'using UnityEngine;',
        'public class InactiveDiagSkip : MonoBehaviour',
        '{',
        '    void Update()',
        '    {',
        '#if false',
        '        var rb = GetComponent<Rigidbody>();',
        '        int h = Animator.StringToHash("Speed");',
        '#else',
        '        var cam = Camera.main;',
        '#endif',
        '    }',
        '}',
      ].join('\n'),
      'csharp',
    );
    const diags = await collectUnityCSharpDiagnostics(doc, makeCache());
    // Lines 6 & 7 (#if false) must be skipped; line 9 (#else active) still reports Camera.main (UB1002)
    expect(diags.some((d) => d.range.start.line === 6 || d.range.start.line === 7)).toBe(false);
    expect(diags.some((d) => d.range.start.line === 9 && d.code === 'UB1002')).toBe(true);
  });

  it('skips duplicate TS UB1002 when Roslyn already emitted UB1001 or UB1002 on the same line', async () => {
    const doc = vscode.__mock.createTextDocument(
      vscode.Uri.file('D:/Proj/Assets/Scripts/DedupePerf.cs'),
      [
        'using UnityEngine;',
        'public class DedupePerf : MonoBehaviour',
        '{',
        '    void Update()',
        '    {',
        '        var cam = Camera.main;',
        '    }',
        '}',
      ].join('\n'),
      'csharp',
    );
    const roslynDiag = new vscode.Diagnostic(
      new vscode.Range(5, 18, 5, 29),
      "[UnitySense] 성능 민감 호출 경로(Update())에서 고비용 유니티 API 'Camera.main'이(가) 호출되었습니다.",
      vscode.DiagnosticSeverity.Warning,
    );
    roslynDiag.code = 'UB1001';
    roslynDiag.source = 'UnityBrain.Analyzers';

    const langs = vscode.languages as unknown as {
      getDiagnostics?: (uri: vscode.Uri) => vscode.Diagnostic[];
    };
    const prevGetDiags = langs.getDiagnostics;
    langs.getDiagnostics = () => [roslynDiag];
    try {
      const diags = await collectUnityCSharpDiagnostics(doc, makeCache());
      expect(diags.some((d) => d.code === 'UB1002' && d.range.start.line === 5)).toBe(false);
    } finally {
      langs.getDiagnostics = prevGetDiags;
    }
  });

  it('handles #region apostrophes, C# 12 primary ctors, PlayerPrefs/AudioMixer exclusions, Unity 6 Find*ByType, UB2003 interpolated strings, and UB1004 guards', async () => {
    // 1. #region apostrophe & #error apostrophe must not swallow rest of file
    const regionCode = [
      'using UnityEngine;',
      'public class RegionSample(int speed) : MonoBehaviour',
      '{',
      '    #region Player\'s Health',
      '    #error Don\'t compile this',
      '    void Update()',
      '    {',
      '        var rb = GetComponent<Rigidbody>();',
      '        var otherRb = other.GetComponent<Rigidbody>();',
      '        var hitCol = hit.collider.GetComponent<Collider>();',
      '        if (TryGetComponent<BoxCollider>(out var bc)) {}',
      '        var cam = FindFirstObjectByType<Camera>();',
      '        var anyCam = FindAnyObjectByType<Camera>();',
      '        var allCams = FindObjectsByType<Camera>(FindObjectsSortMode.None);',
      '        PlayerPrefs.SetFloat("Vol", 1f);',
      '        EditorPrefs.SetInt("Key", 1);',
      '        audioMixer.SetFloat("Master", 0f);',
      '        animator.SetFloat("Speed", 1f);',
      '        mpb.SetFloat("_Glossiness", 1f);',
      '    }',
      '    #endregion',
      '}',
    ].join('\n');

    const masked = maskCSharpCommentsAndStrings(regionCode);
    expect(masked).toContain('void Update()');
    const classCtx = findEnclosingClassContext(regionCode, regionCode.indexOf('void Update()'));
    expect(classCtx?.className).toBe('RegionSample');
    expect(classCtx?.baseTypes).toContain('MonoBehaviour');

    const genericWhereCode = 'public class Box<T> : MonoBehaviour where T : class { void Update() {} }';
    const genericCtx = findEnclosingClassContext(genericWhereCode, genericWhereCode.indexOf('void Update()'));
    expect(genericCtx?.className).toBe('Box');
    expect(genericCtx?.baseTypes).toEqual(['MonoBehaviour']);

    const regionDoc = vscode.__mock.createTextDocument(
      vscode.Uri.file('D:/Proj/Assets/Scripts/RegionSample.cs'),
      regionCode,
      'csharp',
    );
    const diags = await collectUnityCSharpDiagnostics(regionDoc, makeCache());

    // UB1002: line 7 (GetComponent), 11, 12, 13 (Find*ByType); NOT 8, 9 (external), NOT 10 (TryGetComponent)
    const ub1002Lines = diags.filter((d) => d.code === 'UB1002').map((d) => d.range.start.line);
    expect(ub1002Lines).toContain(7);
    expect(ub1002Lines).toContain(11);
    expect(ub1002Lines).toContain(12);
    expect(ub1002Lines).toContain(13);
    expect(ub1002Lines).not.toContain(8);
    expect(ub1002Lines).not.toContain(9);
    expect(ub1002Lines).not.toContain(10);

    // UB1003: NOT PlayerPrefs (14), EditorPrefs (15), audioMixer (16); YES animator (17 -> StringToHash), mpb (18 -> PropertyToID)
    const ub1003 = diags.filter((d) => d.code === 'UB1003');
    expect(ub1003.some((d) => d.range.start.line === 14)).toBe(false);
    expect(ub1003.some((d) => d.range.start.line === 15)).toBe(false);
    expect(ub1003.some((d) => d.range.start.line === 16)).toBe(false);
    expect(ub1003.some((d) => d.range.start.line === 17 && d.message.includes('Animator.StringToHash'))).toBe(true);
    expect(ub1003.some((d) => d.range.start.line === 18 && d.message.includes('Shader.PropertyToID'))).toBe(true);

    // 2. UB2003 interpolated strings + [BurstCompile] on class only checks [BurstCompile] methods
    const burstClassCode = [
      'using Unity.Burst;',
      '[BurstCompile]',
      'public static class BurstContainer',
      '{',
      '    public static void ManagedHelper() { string ok = $"allowed {1}"; }',
      '    [BurstCompile]',
      '    public static void Fast()',
      '    {',
      '        var a = $"bad {1}";',
      '        var b = @$"also bad {2}";',
      '        // var c = $"commented {3}";',
      '    }',
      '}',
    ].join('\n');
    const burstDoc = vscode.__mock.createTextDocument(
      vscode.Uri.file('D:/Proj/Assets/Scripts/BurstContainer.cs'),
      burstClassCode,
      'csharp',
    );
    const burstDiags = await collectUnityCSharpDiagnostics(burstDoc, makeCache());
    const ub2003Lines = burstDiags.filter((d) => d.code === 'UB2003').map((d) => d.range.start.line);
    expect(ub2003Lines).not.toContain(4);
    expect(ub2003Lines).toContain(8);
    expect(ub2003Lines).toContain(9);
    expect(ub2003Lines).not.toContain(10);

    // 3. UB1004: negated #if !UNITY_EDITOR or commented // #if UNITY_EDITOR still flags; #if false branch does not
    const badGuardDoc = vscode.__mock.createTextDocument(
      vscode.Uri.file('D:/Proj/Assets/Scripts/BadGuard.cs'),
      [
        '// #if UNITY_EDITOR',
        '#if !UNITY_EDITOR',
        'public class BadGuardEditor : Editor {}',
        '#endif',
      ].join('\n'),
      'csharp',
    );
    const badGuardDiags = await collectUnityCSharpDiagnostics(badGuardDoc, makeCache());
    expect(badGuardDiags.some((d) => d.code === 'UB1004')).toBe(true);

    const inactiveEditorDoc = vscode.__mock.createTextDocument(
      vscode.Uri.file('D:/Proj/Assets/Scripts/InactiveEditor.cs'),
      [
        '#if false',
        'public class InactiveEditor : Editor {}',
        '#endif',
      ].join('\n'),
      'csharp',
    );
    const inactiveEditorDiags = await collectUnityCSharpDiagnostics(inactiveEditorDoc, makeCache());
    expect(inactiveEditorDiags.some((d) => d.code === 'UB1004')).toBe(false);
  });

  it('handles expression-bodied Update, nested generics, .Update() calls, Burst arrays/partials, #region quotes, and scoped UB1004', async () => {
    const code = [
      'using UnityEngine;',
      'using Unity.Burst;',
      '#region "UnclosedQuoteInRegion',
      'public class Stage5DiagActor : MonoBehaviour',
      '{',
      '    #if UNITY_EDITOR',
      '    void EditorOnlyHelper() {}',
      '    #endif',
      '    void Update() => GetComponent<Foo<Bar>>();',
      '    void NotUpdate(Helper obj)',
      '    {',
      '        if (obj.Update()) { GetComponent<Rigidbody>(); }',
      '    }',
      '    [BurstCompile]',
      '    static partial void ForwardDecl();',
      '    static void NonBurstAfterPartial() { var s = $"ok {1}"; }',
      '    [BurstCompile]',
      '    static void BurstArrayAndDiscard()',
      '    {',
      '        var arr = new int[4];',
      '        var s = $"bad {1}";',
      '        LogOnly($"ignored {2}");',
      '    }',
      '    [BurstDiscard]',
      '    static void LogOnly(string m) => Debug.Log($"discard {m}");',
      '}',
      'public class UnguardedEditor : Editor {}',
      '#endregion',
    ].join('\n');

    const doc = vscode.__mock.createTextDocument(
      vscode.Uri.file('D:/Proj/Assets/Scripts/Stage5DiagActor.cs'),
      code,
      'csharp',
    );
    const diags = await collectUnityCSharpDiagnostics(doc, makeCache());

    // 1. Expression-bodied Update() => GetComponent<Foo<Bar>>() -> UB1002 on line 8
    const ub1002Lines = diags.filter((d) => d.code === 'UB1002').map((d) => d.range.start.line);
    expect(ub1002Lines).toContain(8);
    // 2. obj.Update() { GetComponent<Rigidbody>(); } -> NOT UB1002 on line 11
    expect(ub1002Lines).not.toContain(11);

    // 3. Managed array `new int[4]` inside [BurstCompile] -> UB2001 on line 19
    const ub2001Lines = diags.filter((d) => d.code === 'UB2001').map((d) => d.range.start.line);
    expect(ub2001Lines).toContain(19);

    // 4. Single-line [BurstCompile] partial void does NOT bleed into NonBurstAfterPartial (line 15);
    //    BurstArrayAndDiscard (line 20) DOES get UB2003; expression-bodied [BurstDiscard] (line 24) does NOT get UB2003
    const ub2003Lines = diags.filter((d) => d.code === 'UB2003').map((d) => d.range.start.line);
    expect(ub2003Lines).not.toContain(15);
    expect(ub2003Lines).toContain(20);
    expect(ub2003Lines).not.toContain(24);

    // 5. UB1004 still fires on UnguardedEditor (line 26) despite earlier #if UNITY_EDITOR in Stage5DiagActor
    const ub1004Lines = diags.filter((d) => d.code === 'UB1004').map((d) => d.range.start.line);
    expect(ub1004Lines).toContain(26);
  });

  it('emits UB1003 in MonoBehaviour even when a ShaderGUI class exists in the same file, while suppressing inside ShaderGUI', async () => {
    const code = [
      'using UnityEngine;',
      'public class RuntimeMover : MonoBehaviour {',
      '  void Update() {',
      '    _animator.SetFloat("Speed", 1f);',
      '  }',
      '}',
      '#if UNITY_EDITOR',
      'public class MyShaderGUI : UnityEditor.ShaderGUI {',
      '  void DrawProps() {',
      '    _material.SetFloat("_Gloss", 0.5f);',
      '  }',
      '}',
      '#endif',
    ].join('\n');
    const doc = vscode.__mock.createTextDocument(
      vscode.Uri.file('D:/Proj/Assets/Scripts/MixedEditorFile.cs'),
      code,
      'csharp',
    );
    const diags = await collectUnityCSharpDiagnostics(doc, makeCache());
    const ub1003Lines = diags.filter((d) => d.code === 'UB1003').map((d) => d.range.start.line);
    expect(ub1003Lines).toContain(3);
    expect(ub1003Lines).not.toContain(9);
  });
});
