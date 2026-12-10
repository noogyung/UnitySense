import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as vscode from 'vscode';
import { runShaderDiagnosticPipeline } from '../../unity-core/src/shader/diagnostics/shaderDiagnosticEngine.ts';
import { IncludeDependencyGraph } from '../../unity-core/src/shader/indexer/hlslIncludeGraph.ts';
import { ShaderCompletionProvider } from '../../unity-core/src/shader/providers/completionProvider.ts';
import { CompletionItemKind } from '../../unity-core/src/shader/providers/lspTypes.ts';
import { applyMidWordReplacementEdits } from '../../unity-core/src/shader/providers/shaderMidWordEditHelper.ts';
import { UnityVirtualPathResolver } from '../../unity-core/src/vfs/virtualPathResolver.ts';
import { loadUnityApiDatabase } from '../src/completion/events/unityEventCatalog.ts';
import {
  registerCSharpGoToDefinitionCommand,
  UnityCSharpDefinitionProvider,
} from '../src/completion/unityCSharpDefinitionProvider.ts';
import { UnityCSharpPreprocessorCompletionProvider } from '../src/completion/unityCSharpPreprocessorCompletionProvider.ts';
import type { ProjectSettingsCache, UnityProjectContext } from '../src/contracts/index.ts';
import { GitBlameConfigReader, sanitizeCssColor } from '../src/git/gitBlameConfig.ts';
import { GitBlameDecorationRenderer } from '../src/git/gitBlameDecorations.ts';
import {
  buildWrapContinuationCss,
  buildWrapSelectionHighlightCss,
} from '../src/git/gitBlameFormatter.ts';
import { findCustomEditorAtPosition } from '../src/shader/shaderCustomEditorResolver.ts';
import {
  findFallbackOrUsePassAtPosition,
  invalidateShaderNameCache,
  resolveShaderDefinitionByName,
} from '../src/shader/shaderFallbackResolver.ts';
import {
  ShaderReferenceProvider,
  ShaderRenameProvider,
} from '../src/shader/providers/shaderRefactorProviders.ts';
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

  it('resolves CompareTag/NameToLayer/GetAxis F12 to ProjectSettings assets and blocks string.cs jump on arbitrary strings', async () => {
    const root = makeTempDir('ub-str-f12-');
    fs.mkdirSync(path.join(root, 'ProjectSettings'), { recursive: true });
    fs.mkdirSync(path.join(root, 'Assets', 'Scripts'), { recursive: true });
    const tagPath = path.join(root, 'ProjectSettings', 'TagManager.asset');
    const inputPath = path.join(root, 'ProjectSettings', 'InputManager.asset');
    fs.writeFileSync(
      tagPath,
      ['tags:', '  - Enemy', 'layers:', '  - Default', '  - Interactable'].join('\n'),
      'utf8',
    );
    fs.writeFileSync(inputPath, ['m_Axes:', '  - serializedVersion: 3', '    m_Name: Horizontal'].join('\n'), 'utf8');

    const csPath = path.join(root, 'Assets', 'Scripts', 'NavTest.cs');
    const code = [
      'class NavTest {',
      '  void Start() {',
      '    gameObject.CompareTag("Enemy");',
      '    LayerMask.NameToLayer("Interactable");',
      '    Input.GetAxis("Horizontal");',
      '    string s = "arbitrary text";',
      '  }',
      '}',
    ].join('\n');
    fs.writeFileSync(csPath, code, 'utf8');

    const emptyCache: ProjectSettingsCache = {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      tags: ['Enemy'],
      layers: [
        { index: 0, name: 'Default' },
        { index: 7, name: 'Interactable' },
      ],
      sortingLayers: [],
      inputAxes: [{ name: 'Horizontal', type: 0 }],
      buildScenes: [],
      animatorControllers: [],
    };
    const provider = new UnityCSharpDefinitionProvider({
      projectRoot: root,
      getCache: () => emptyCache,
    });
    const doc = vscode.__mock.createTextDocument(vscode.Uri.file(csPath), code, 'csharp');

    const tagLoc = provider.provideDefinition(doc, new vscode.Position(2, 28)) as vscode.Location;
    expect(path.resolve(tagLoc.uri.fsPath)).toBe(path.resolve(tagPath));
    expect(tagLoc.range.start.line).toBe(1);

    const layerLoc = provider.provideDefinition(doc, new vscode.Position(3, 30)) as vscode.Location;
    expect(path.resolve(layerLoc.uri.fsPath)).toBe(path.resolve(tagPath));
    expect(layerLoc.range.start.line).toBe(4);

    const inputLoc = provider.provideDefinition(doc, new vscode.Position(4, 22)) as vscode.Location;
    expect(path.resolve(inputLoc.uri.fsPath)).toBe(path.resolve(inputPath));
    expect(inputLoc.range.start.line).toBe(2);

    const editor = await vscode.window.showTextDocument(doc);
    editor.selection = new vscode.Selection(new vscode.Position(5, 20), new vscode.Position(5, 20));
    let revealCalled = false;
    const cmdDisp = registerCSharpGoToDefinitionCommand(provider);
    const origExec = vscode.commands.executeCommand;
    (vscode.commands as { executeCommand: typeof vscode.commands.executeCommand }).executeCommand = (async (
      cmd: string,
      ...args: unknown[]
    ) => {
      if (cmd === 'editor.action.revealDefinition') {
        revealCalled = true;
      }
      return origExec.call(vscode.commands, cmd, ...args);
    }) as typeof vscode.commands.executeCommand;
    try {
      await vscode.commands.executeCommand('unitySense.csharpGoToDefinition');
      expect(revealCalled).toBe(false);
    } finally {
      (vscode.commands as { executeCommand: typeof vscode.commands.executeCommand }).executeCommand = origExec;
      cmdDisp.dispose();
      provider.dispose();
    }
  });

  it('replaces full identifier on #if UNITY_EDI|TOR completion and excludes meta.preprocessor.cs from blue keywords', () => {
    const root = makeTempDir('ub-preproc-comp-');
    const csPath = path.join(root, 'Test.cs');
    const code = '#if UNITY_EDITOR\nint x = 1;\n#endif\n';
    const doc = vscode.__mock.createTextDocument(vscode.Uri.file(csPath), code, 'csharp');
    const compProvider = new UnityCSharpPreprocessorCompletionProvider(root);
    const items = compProvider.provideCompletionItems(doc, new vscode.Position(0, 13));
    const unityEditorItem = items?.find((i) => i.label === 'UNITY_EDITOR');
    expect(unityEditorItem).toBeDefined();
    expect(unityEditorItem?.range).toEqual(new vscode.Range(0, 4, 0, 16));

    const kwRule = RIDER_DARK_TEXTMATE_RULES.find((r) => r.name?.includes('C# & Shader Keywords'));
    expect(kwRule?.scope).not.toContain('meta.preprocessor.cs');
  });

  it('defaults to align wrap-continuation mode when wordWrap is on, skips align when wordWrap is off, and supports native mode', async () => {
    const doc = vscode.__mock.createTextDocument(vscode.Uri.file('D:/Repo/WrapTest.cs'), 'int a = 1;', 'csharp');
    const capturedWidths: Array<unknown> = [];
    const capturedRanges: vscode.Range[][] = [];
    const mockEditor = {
      document: doc,
      visibleRanges: [new vscode.Range(0, 0, 0, 10)],
      setDecorations: (_t: vscode.TextEditorDecorationType, opts: Array<vscode.DecorationOptions | vscode.Range>) => {
        if (opts.length > 0 && 'range' in opts[0]) {
          for (const o of opts as vscode.DecorationOptions[]) {
            if (o.renderOptions?.before?.width !== undefined) {
              capturedWidths.push(o.renderOptions.before.width);
            }
          }
        } else if (opts.length > 0) {
          capturedRanges.push(opts as vscode.Range[]);
        }
      },
    } as unknown as vscode.TextEditor;

    await vscode.workspace.getConfiguration('editor').update('wordWrap', 'on', true);
    const renderer = new GitBlameDecorationRenderer(new GitBlameConfigReader());
    try {
      const blameMap = new Map([
        [
          1,
          {
            lineNumber: 1,
            isGroupStart: true,
            commit: {
              sha: '1234567890abcdef1234567890abcdef12345678',
              shortSha: '12345678',
              author: 'Noog',
              authorMail: 'n@example.com',
              authorTime: 1700000000,
              authorTz: '+0900',
              summary: 'init',
              isUncommitted: false,
            },
          },
        ],
      ]);
      // 1. Default ('align') with wordWrap=on: emits wrap-continuation alignment, mask, & selection highlight ranges
      (mockEditor as unknown as { selections: vscode.Selection[] }).selections = [
        new vscode.Selection(new vscode.Position(0, 0), new vscode.Position(0, 10)),
      ];
      renderer.applyGutterDecorations(mockEditor, blameMap);
      expect(capturedWidths).toEqual(['22ch', '1ch']);
      expect(capturedRanges.length).toBe(4);
      expect(capturedRanges[0][0]).toEqual(new vscode.Range(0, 0, 0, 1));
      expect(capturedRanges[1][0]).toEqual(new vscode.Range(0, 1, 0, 10));
      expect(capturedRanges[2][0]).toEqual(new vscode.Range(0, 0, 0, 0));
      expect(capturedRanges[3][0]).toEqual(new vscode.Range(0, 1, 0, 10));

      const selCss = buildWrapSelectionHighlightCss();
      expect(selCss).toContain('background-color: var(--vscode-editor-selectionBackground)');
      expect(selCss).toContain('padding-top: 1px');
      expect(selCss).toContain('padding-bottom: 1px');

      // Clearing selection removes wrap-selection highlight without touching gutter
      (mockEditor as unknown as { selections: vscode.Selection[] }).selections = [
        new vscode.Selection(new vscode.Position(0, 0), new vscode.Position(0, 0)),
      ];
      renderer.updateWrapSelectionHighlights(mockEditor, true);

      // 2. Default ('align') with wordWrap=off: skips wrap-continuation ranges completely
      capturedWidths.length = 0;
      capturedRanges.length = 0;
      await vscode.workspace.getConfiguration('editor').update('wordWrap', 'off', true);
      renderer.applyGutterDecorations(mockEditor, blameMap);
      expect(capturedWidths).toEqual(['22ch', '1ch']);
      expect(capturedRanges).toEqual([]);

      // 3. Opt-in 'native' mode even with wordWrap=on: emits zero wrap-continuation ranges
      capturedWidths.length = 0;
      capturedRanges.length = 0;
      await vscode.workspace.getConfiguration('editor').update('wordWrap', 'on', true);
      await vscode.workspace.getConfiguration('unitySense').update('gitBlame.wrapContinuationMode', 'native', true);
      renderer.applyGutterDecorations(mockEditor, blameMap);
      expect(capturedWidths).toEqual(['22ch', '1ch']);
      expect(capturedRanges).toEqual([]);

      const css = buildWrapContinuationCss(20, false, '', '');
      expect(css).toContain('padding-left: calc(23ch + 12px)');
      expect(css).toContain('background-color: var(--vscode-editor-background)');
      expect(css).toContain('background-image: linear-gradient(');
      expect(css).toContain('border-right: 12px solid var(--vscode-editor-background)');
      expect(css).toContain('height: 100%');
      expect(css).not.toContain(', var(--vscode-editor-background)');
      expect(css).toContain('user-select: none');

      // 4. Rider Dark comment TextMate scopes include source.cs fallback rules
      const commentRule = RIDER_DARK_TEXTMATE_RULES.find((r) => r.name?.includes('Comments & Documentation'));
      expect(commentRule?.scope).toContain('source.cs comment');
      expect(commentRule?.scope).toContain('source.cs comment.block.documentation');
    } finally {
      await vscode.workspace.getConfiguration('unitySense').update('gitBlame.wrapContinuationMode', 'align', true);
      await vscode.workspace.getConfiguration('editor').update('wordWrap', 'off', true);
      renderer.dispose();
    }
  });

  it('emits SRP Batcher warning on URP shaders without CBUFFER_START and replaces #include path segments mid-word', () => {
    const root = makeTempDir('ub-urp-srp-');
    const shaderPath = path.join(root, 'Assets', 'Shaders', 'UrpNoCbuf.shader');
    fs.mkdirSync(path.dirname(shaderPath), { recursive: true });
    const shaderText = [
      'Shader "Test/UrpNoCbuf" {',
      '  Properties { _BaseColor ("Base", Color) = (1,1,1,1) }',
      '  SubShader {',
      '    Tags { "RenderPipeline" = "UniversalPipeline" }',
      '    Pass {',
      '      HLSLPROGRAM',
      '      float4 _BaseColor;',
      '      half4 Frag() : SV_Target { return (half4)_BaseColor; }',
      '      ENDHLSL',
      '    }',
      '  }',
      '}',
    ].join('\n');
    fs.writeFileSync(shaderPath, shaderText, 'utf8');
    const ctx: UnityProjectContext = {
      projectRoot: root,
      editorVersion: '6000.0.0f1',
      editorInstallPath: '',
      cgIncludesPath: null,
      builtInPackagesPath: null,
      manifestPath: path.join(root, 'Packages', 'manifest.json'),
      packagesLockPath: path.join(root, 'Packages', 'packages-lock.json'),
      cacheDir: path.join(root, 'Library', 'UnityBrainCache'),
    };
    const graph = new IncludeDependencyGraph(ctx);
    const diagRes = runShaderDiagnosticPipeline({
      uri: vscode.Uri.file(shaderPath).toString(),
      text: shaderText,
      graph,
      context: ctx,
    });
    expect(diagRes.semanticDiags.some((d) => d.message.includes('CBUFFER_START(UnityPerMaterial)'))).toBe(true);

    const line = '#include "Assets/Shaders/Core.hlsl"';
    const cursorChar = '#include "Assets/Shaders/Co'.length;
    const items = [{ label: 'Core.hlsl', kind: CompletionItemKind.File, insertText: 'Core.hlsl' }];
    applyMidWordReplacementEdits(items, line, line.slice(0, cursorChar), { line: 0, character: cursorChar });
    const textEdit = (items[0] as { textEdit?: { range: { start: { character: number }; end: { character: number } }; newText: string } }).textEdit;
    expect(textEdit?.range.start.character).toBe('#include "Assets/Shaders/'.length);
    expect(textEdit?.range.end.character).toBe('#include "Assets/Shaders/Core.hlsl'.length);
    expect(textEdit?.newText).toBe('Core.hlsl');

    const folderLine = '#include "Assets/Shad/Core.hlsl"';
    const folderCursor = '#include "Assets/Sh'.length;
    const folderItems = [{ label: 'Shaders', kind: CompletionItemKind.Folder, insertText: 'Shaders/' }];
    applyMidWordReplacementEdits(folderItems, folderLine, folderLine.slice(0, folderCursor), {
      line: 0,
      character: folderCursor,
    });
    const folderEdit = (folderItems[0] as { textEdit?: { range: { start: { character: number }; end: { character: number } }; newText: string } }).textEdit;
    expect(folderEdit?.newText).toBe('Shaders');
    expect(folderEdit?.range.end.character).toBe('#include "Assets/Shad'.length);
  });

  it('includes connected CustomEditor C# property refs in Shift+F12 without touching C# on Rename, and fast-paths F12 directive checks', () => {
    const root = makeTempDir('ub-custom-editor-refs-');
    const shaderPath = path.join(root, 'Assets', 'Shaders', 'RefTest.shader');
    const editorPath = path.join(root, 'Assets', 'Editor', 'RefTestShaderGUI.cs');
    fs.mkdirSync(path.dirname(shaderPath), { recursive: true });
    fs.mkdirSync(path.dirname(editorPath), { recursive: true });

    const shaderText = [
      'Shader "Test/RefTest" {',
      '  Properties {',
      '    _RimPower ("Rim Power", Range(0.5, 8.0)) = 3.0',
      '  }',
      '  SubShader { Pass { HLSLPROGRAM',
      '    float _RimPower;',
      '    half4 Frag() : SV_Target { return _RimPower.xxxx; }',
      '  ENDHLSL } }',
      '  Fallback "Diffuse"',
      '  CustomEditor "TestUnity.RefTestShaderGUI"',
      '}',
    ].join('\n');
    const editorText = [
      'using UnityEditor;',
      'namespace TestUnity {',
      '  public class RefTestShaderGUI : ShaderGUI {',
      '    public override void OnGUI(MaterialEditor me, MaterialProperty[] props) {',
      '      // FindProperty("_RimPower", props, false);',
      '      FindProperty("_RimPower", props, false);',
      '    }',
      '  }',
      '}',
    ].join('\n');
    fs.writeFileSync(shaderPath, shaderText, 'utf8');
    fs.writeFileSync(editorPath, editorText, 'utf8');

    const ctx = makeUnityContext(root);
    const graph = new IncludeDependencyGraph(ctx);
    const doc = vscode.__mock.createTextDocument(vscode.Uri.file(shaderPath), shaderText, 'unity-shaderlab');
    const propPos = new vscode.Position(2, 6);

    const refs = new ShaderReferenceProvider(graph).provideReferences(doc, propPos);
    const csRefs = refs.filter((loc) => path.resolve(loc.uri.fsPath) === path.resolve(editorPath));
    expect(csRefs.length).toBe(1);
    expect(csRefs[0].range.start.line).toBe(5);
    expect(csRefs[0].range.start.character).toBe(editorText.split('\n')[5].indexOf('_RimPower'));

    const renameEdit = new ShaderRenameProvider(graph).provideRenameEdits(doc, propPos, '_RimStrength');
    expect(renameEdit).toBeDefined();
    const renamedEditorEdits = renameEdit!.get(vscode.Uri.file(editorPath));
    expect(renamedEditorEdits.length).toBe(0);

    // O(1) cursor-line fast-path checks for non-directive HLSL lines vs actual directives
    expect(findCustomEditorAtPosition(shaderText, 6, 15)).toBeNull();
    expect(findFallbackOrUsePassAtPosition(shaderText, 6, 15)).toBeNull();
    expect(findCustomEditorAtPosition(shaderText, 9, 20)?.name).toBe('TestUnity.RefTestShaderGUI');
    expect(findFallbackOrUsePassAtPosition(shaderText, 8, 14)?.shaderName).toBe('Diffuse');
  });
});
