import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { InsertTextFormat } from 'vscode-languageserver';
import type { UnityProjectContext } from '../../../extension/src/contracts/index.ts';
import { IncludeDependencyGraph } from '../../src/indexer/hlslIncludeGraph.ts';
import {
  detectActiveRenderPipeline,
  ShaderCompletionProvider,
} from '../../src/providers/completionProvider.ts';
import { ShaderDefinitionProvider } from '../../src/providers/definitionProvider.ts';
import { ShaderHoverProvider } from '../../src/providers/hoverProvider.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../../../..');
const tempDirs: string[] = [];

function createTempContext(): UnityProjectContext {
  const baseOut = path.join(REPO_ROOT, 'test-output');
  fs.mkdirSync(baseOut, { recursive: true });
  const root = fs.mkdtempSync(path.join(baseOut, 'ub-omni-lsp-'));
  tempDirs.push(root);
  fs.mkdirSync(path.join(root, 'Assets', 'Shaders'), { recursive: true });
  fs.mkdirSync(path.join(root, 'Packages'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Packages', 'manifest.json'), '{"dependencies":{}}', 'utf8');
  return {
    projectRoot: root,
    editorVersion: '6000.0.1f1',
    editorInstallPath: null,
    cgIncludesPath: null,
    builtInPackagesPath: null,
    manifestPath: path.join(root, 'Packages', 'manifest.json'),
    packagesLockPath: null,
    cacheDir: path.join(root, 'Library', 'UnityBrainCache'),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Omni Shader Features in shader-lsp', () => {
  it('provides snippet-formatted insertText for Unity builtin macros and standard HLSL intrinsics', () => {
    const ctx = createTempContext();
    const graph = new IncludeDependencyGraph(ctx);
    const completion = new ShaderCompletionProvider(graph);
    const uri = pathToFileURL(path.join(ctx.projectRoot, 'Assets', 'Shaders', 'Test.hlsl')).toString();

    const cbufItems = completion.provideCompletionItems(uri, { line: 0, character: 7 }, 'CBUFFER');
    const cbuf = cbufItems.find((i) => i.label === 'CBUFFER_START');
    expect(cbuf).toBeDefined();
    expect(cbuf?.insertTextFormat).toBe(InsertTextFormat.Snippet);
    expect(cbuf?.insertText).toContain('CBUFFER_START(${1:UnityPerMaterial})');
    expect(cbuf?.insertText).toContain('CBUFFER_END');

    const intrinsicItems = completion.provideCompletionItems(uri, { line: 0, character: 3 }, 'ddx');
    expect(intrinsicItems.some((i) => i.label === 'ddx')).toBe(true);
  });

  it('completes and hovers ShaderLab Properties attributes, Tags, Blend/Stencil states outside HLSL blocks', () => {
    const ctx = createTempContext();
    const graph = new IncludeDependencyGraph(ctx);
    const completion = new ShaderCompletionProvider(graph);
    const hover = new ShaderHoverProvider(graph);
    const uri = pathToFileURL(path.join(ctx.projectRoot, 'Assets', 'Shaders', 'Lit.shader')).toString();

    const shaderSrc = [
      'Shader "Custom/Test"',
      '{',
      '    Properties',
      '    {',
      '        [HD',
      '        _BaseColor ("Color", Col',
      '    }',
      '    SubShader',
      '    {',
      '        Tags { "RenderPipeline" = "UniversalPipeline" }',
      '        Pass',
      '        {',
      '            Blend SrcAlpha OneMinusSrcAlpha',
      '            Stencil',
      '            {',
      '                Co',
      '            }',
      '        }',
      '    }',
      '}',
    ].join('\n');

    const attrItems = completion.provideCompletionItems(uri, { line: 4, character: 11 }, shaderSrc);
    expect(attrItems.some((i) => i.label === 'HDR')).toBe(true);

    const typeItems = completion.provideCompletionItems(uri, { line: 5, character: 32 }, shaderSrc);
    expect(typeItems.some((i) => i.label === 'Color')).toBe(true);

    const tagItems = completion.provideCompletionItems(uri, { line: 9, character: 15 }, shaderSrc);
    expect(tagItems.some((i) => i.label === 'RenderPipeline')).toBe(true);

    const stencilItems = completion.provideCompletionItems(uri, { line: 15, character: 18 }, shaderSrc);
    expect(stencilItems.some((i) => i.label === 'Comp')).toBe(true);

    const blendHover = hover.provideHover(uri, { line: 12, character: 14 }, shaderSrc, ctx.projectRoot);
    expect(blendHover).not.toBeNull();
    expect((blendHover?.contents as { value: string }).value).toContain('블렌딩');
  });

  it('completes Cull/ZWrite values, pragma entry functions, Display Name in Properties, and Color HEX hover', () => {
    const ctx = createTempContext();
    const graph = new IncludeDependencyGraph(ctx);
    const completion = new ShaderCompletionProvider(graph);
    const hover = new ShaderHoverProvider(graph);
    const uri = pathToFileURL(path.join(ctx.projectRoot, 'Assets', 'Shaders', 'Details.shader')).toString();

    const src = [
      'Shader "Custom/Details"',
      '{',
      '    Properties',
      '    {',
      '        [HDR] _EmissionColor ("Emission", Color) = (1, 0.5, 0, 1)',
      '        _NewCol (Col)',
      '    }',
      '    SubShader',
      '    {',
      '        Tags { "Queue" = "" }',
      '        Pass',
      '        {',
      '            Cull ',
      '            HLSLPROGRAM',
      '            #pragma vertex ',
      '            float4 myVert() : SV_POSITION { return _EmissionColor; }',
      '            ENDHLSL',
      '        }',
      '    }',
      '}',
    ].join('\n');

    const propTypeItems = completion.provideCompletionItems(uri, { line: 5, character: 20 }, src);
    const colorItem = propTypeItems.find((i) => i.label === 'Color');
    expect(colorItem?.insertText).toContain('Display Name');

    const queueItems = completion.provideCompletionItems(uri, { line: 9, character: 26 }, src);
    expect(queueItems.some((i) => i.label === 'Geometry')).toBe(true);

    const openQuoteTagSrc = 'Shader "A"\n{\n    SubShader\n    {\n        Tags { "Queue\n    }\n}';
    const openQuoteItems = completion.provideCompletionItems(uri, { line: 4, character: 21 }, openQuoteTagSrc);
    const qItem = openQuoteItems.find((i) => i.label === 'Queue');
    expect(qItem?.insertText?.startsWith('"')).toBe(false);
    expect(qItem?.insertText).toContain('Queue" = "');

    const cullItems = completion.provideCompletionItems(uri, { line: 12, character: 17 }, src);
    expect(cullItems.map((i) => i.label)).toEqual(['Back', 'Front', 'Off']);

    const pragmaFnItems = completion.provideCompletionItems(uri, { line: 14, character: 27 }, src);
    expect(pragmaFnItems.some((i) => i.label === 'myVert')).toBe(true);

    const colorHover = hover.provideHover(uri, { line: 15, character: 55 }, src, ctx.projectRoot);
    expect((colorHover?.contents as { value: string }).value).toContain('#FF8000FF');
  });

  it('disambiguates Hover on same-named struct field declarations (Step8Attributes vs Step8Varyings)', () => {
    const ctx = createTempContext();
    const graph = new IncludeDependencyGraph(ctx);
    const hover = new ShaderHoverProvider(graph);
    const uri = pathToFileURL(path.join(ctx.projectRoot, 'Assets', 'Shaders', 'Step8SurfaceDemo.shader')).toString();

    const src = [
      'Shader "UnityBrain/Step8SurfaceDemo"',
      '{',
      '    SubShader',
      '    {',
      '        Pass',
      '        {',
      '            HLSLPROGRAM',
      '            struct Step8Attributes',
      '            {',
      '                float4 positionOS : POSITION;',
      '                float2 texcoord : TEXCOORD0;',
      '            };',
      '            struct Step8Varyings',
      '            {',
      '                float4 positionHCS : SV_POSITION;',
      '                float2 texcoord : TEXCOORD0;',
      '            };',
      '            Step8Varyings Vert(Step8Attributes input)',
      '            {',
      '                Step8Varyings output;',
      '                output.texcoord = input.texcoord;',
      '                return output;',
      '            }',
      '            ENDHLSL',
      '        }',
      '    }',
      '}',
    ].join('\n');

    const lines = src.split('\n');
    const attrTexLine = lines.findIndex((l, idx) => idx < 12 && l.includes('float2 texcoord'));
    const attrTexCol = lines[attrTexLine].indexOf('texcoord') + 2;
    const varyTexLine = lines.findIndex((l, idx) => idx > 12 && l.includes('float2 texcoord'));
    const varyTexCol = lines[varyTexLine].indexOf('texcoord') + 2;

    const attrHover = hover.provideHover(uri, { line: attrTexLine, character: attrTexCol }, src, ctx.projectRoot);
    const attrValue = (attrHover?.contents as { value: string }).value;
    expect(attrValue).toContain('Step8Attributes');
    expect(attrValue).not.toContain('Step8Varyings');
    expect(attrValue).toContain(`Step8SurfaceDemo.shader:${attrTexLine + 1}`);

    const varyHover = hover.provideHover(uri, { line: varyTexLine, character: varyTexCol }, src, ctx.projectRoot);
    const varyValue = (varyHover?.contents as { value: string }).value;
    expect(varyValue).toContain('Step8Varyings');
    expect(varyValue).not.toContain('Step8Attributes');
    expect(varyValue).toContain(`Step8SurfaceDemo.shader:${varyTexLine + 1}`);
  });

  it('attaches full-identifier textEdit for mid-word completion in standalone shader-lsp', () => {
    const ctx = createTempContext();
    const graph = new IncludeDependencyGraph(ctx);
    const completion = new ShaderCompletionProvider(graph);
    const shaderPath = path.join(ctx.projectRoot, 'Assets', 'Shaders', 'MidWordLsp.shader');
    const uri = pathToFileURL(shaderPath).toString();
    const line = '    float t = Smoothstep(0.0, 1.0, 0.5);';
    const src = `Shader "Custom/MidWordLsp"\n{\nSubShader { Pass { HLSLPROGRAM\n${line}\nENDHLSL } }\n}\n`;
    const cursorAfterSmooth = line.indexOf('Smooth') + 'Smooth'.length;
    const items = completion.provideCompletionItems(uri, { line: 3, character: cursorAfterSmooth }, src);
    const smoothItem = items.find((i) => i.label === 'smoothstep');
    expect(smoothItem).toBeDefined();
    expect(smoothItem?.textEdit).toBeDefined();
    if (smoothItem?.textEdit && 'range' in smoothItem.textEdit) {
      expect(smoothItem.textEdit.range.start.character).toBe(line.indexOf('Smoothstep'));
      expect(smoothItem.textEdit.range.end.character).toBe(
        line.indexOf('Smoothstep') + 'Smoothstep'.length,
      );
      expect(smoothItem.textEdit.newText).toBe('smoothstep');
    }
  });

  it('attaches automatic #include additionalTextEdits for URP/CoreRP helpers & macros when header is missing', () => {
    const ctx = createTempContext();
    const graph = new IncludeDependencyGraph(ctx);
    const completion = new ShaderCompletionProvider(graph);
    const shaderPath = path.join(ctx.projectRoot, 'Assets', 'Shaders', 'AutoInclude.shader');
    const uri = pathToFileURL(shaderPath).toString();
    const src = [
      'Shader "Custom/AutoInclude"',
      '{',
      '    SubShader { Pass {',
      '        HLSLPROGRAM',
      '        #pragma vertex vert',
      '        #pragma fragment frag',
      '        #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Core.hlsl"',
      '        half4 frag() : SV_Target {',
      '            GetMainL',
      '            TEXTURE2D',
      '            smoothstep',
      '            return 0;',
      '        }',
      '        ENDHLSL',
      '    } }',
      '}',
    ].join('\n');

    // 1. GetMainLight requires Lighting.hlsl (not yet included) -> auto-adds #include after Core.hlsl with matching indent
    const lightItems = completion.provideCompletionItems(uri, { line: 8, character: 20 }, src);
    const getMainLight = lightItems.find((i) => i.label === 'GetMainLight');
    expect(getMainLight).toBeDefined();
    expect(getMainLight?.detail).toContain('자동 #include: Lighting.hlsl');
    expect(getMainLight?.additionalTextEdits?.length).toBe(1);
    expect(getMainLight?.additionalTextEdits?.[0].range.start.line).toBe(7);
    expect(getMainLight?.additionalTextEdits?.[0].newText).toBe(
      '        #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Lighting.hlsl"\n',
    );

    // 2. TEXTURE2D needs Core.hlsl which is ALREADY included -> no duplicate additionalTextEdits
    const texItems = completion.provideCompletionItems(uri, { line: 9, character: 21 }, src);
    const tex2d = texItems.find((i) => i.label === 'TEXTURE2D');
    expect(tex2d).toBeDefined();
    expect(tex2d?.additionalTextEdits).toBeUndefined();

    // 3. smoothstep is a built-in HLSL intrinsic -> no #include needed
    const smoothItems = completion.provideCompletionItems(uri, { line: 10, character: 22 }, src);
    const smooth = smoothItems.find((i) => i.label === 'smoothstep');
    expect(smooth).toBeDefined();
    expect(smooth?.additionalTextEdits).toBeUndefined();
  });

  it('does not insert URP Core.hlsl for HDRP or Built-in projects when completing CoreRP macros', () => {
    // 1. HDRP project (no URP) -> uses HDRP ShaderVariables.hlsl, never URP Core.hlsl
    const hdrpCtx = createTempContext();
    const hdrpPkgDir = path.join(
      hdrpCtx.projectRoot,
      'Library',
      'PackageCache',
      'com.unity.render-pipelines.high-definition@14.0.10',
    );
    fs.mkdirSync(hdrpPkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(hdrpPkgDir, 'package.json'),
      JSON.stringify({ name: 'com.unity.render-pipelines.high-definition', version: '14.0.10' }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(hdrpCtx.projectRoot, 'Packages', 'manifest.json'),
      JSON.stringify({
        dependencies: { 'com.unity.render-pipelines.high-definition': '14.0.10' },
      }),
      'utf8',
    );
    const hdrpGraph = new IncludeDependencyGraph(hdrpCtx);
    const hdrpCompletion = new ShaderCompletionProvider(hdrpGraph);
    const hdrpUri = pathToFileURL(
      path.join(hdrpCtx.projectRoot, 'Assets', 'Shaders', 'HdrpTest.shader'),
    ).toString();
    const hdrpSrc = [
      'Shader "Custom/HdrpTest"',
      '{',
      '    SubShader { Pass {',
      '        HLSLPROGRAM',
      '        TEXTURE2D',
      '        ENDHLSL',
      '    } }',
      '}',
    ].join('\n');
    const hdrpItems = hdrpCompletion.provideCompletionItems(hdrpUri, { line: 4, character: 17 }, hdrpSrc);
    const hdrpTex = hdrpItems.find((i) => i.label === 'TEXTURE2D');
    expect(hdrpTex).toBeDefined();
    expect(hdrpTex?.additionalTextEdits?.length).toBe(1);
    expect(hdrpTex?.additionalTextEdits?.[0].newText).toContain(
      'Packages/com.unity.render-pipelines.high-definition/Runtime/ShaderLibrary/ShaderVariables.hlsl',
    );
    expect(hdrpTex?.additionalTextEdits?.[0].newText).not.toContain('com.unity.render-pipelines.universal');

    // 2. Built-in project (neither URP nor HDRP) -> no URP Core.hlsl auto-include
    const builtinCtx = createTempContext();
    const builtinGraph = new IncludeDependencyGraph(builtinCtx);
    const builtinCompletion = new ShaderCompletionProvider(builtinGraph);
    const builtinUri = pathToFileURL(
      path.join(builtinCtx.projectRoot, 'Assets', 'Shaders', 'BuiltinTest.shader'),
    ).toString();
    const builtinItems = builtinCompletion.provideCompletionItems(
      builtinUri,
      { line: 4, character: 17 },
      hdrpSrc,
    );
    const builtinTex = builtinItems.find((i) => i.label === 'TEXTURE2D');
    expect(builtinTex).toBeDefined();
    expect(builtinTex?.additionalTextEdits).toBeUndefined();
  });

  it('preserves separate block scopes for sequential for (int i = 0; ...) loops', () => {
    const ctx = createTempContext();
    const graph = new IncludeDependencyGraph(ctx);
    const hover = new ShaderHoverProvider(graph);
    const shaderPath = path.join(ctx.projectRoot, 'Assets', 'Shaders', 'SequentialFor.hlsl');
    const uri = pathToFileURL(shaderPath).toString();
    const hlsl = [
      'float SumTwoLoops(float seed) {',
      '    float total = seed;',
      '    for (int i = 0; i < 4; i++) {',
      '        total += i;',
      '    }',
      '    for (int i = 0; i < 8; i++) {',
      '        total += i;',
      '    }',
      '    return total;',
      '}',
    ].join('\n');

    const parsed = graph.setOpenDocumentContent(uri, hlsl);
    expect(parsed).toBeDefined();

    const firstLoopScope = parsed.localVarScopes.find((s) => 3 >= s.startLine && 3 <= s.endLine);
    const secondLoopScope = parsed.localVarScopes.find((s) => 6 >= s.startLine && 6 <= s.endLine);
    expect(firstLoopScope?.declarations.get('i')?.line).toBe(2);
    expect(secondLoopScope?.declarations.get('i')?.line).toBe(5);

    // Outer parameter `seed` remains visible inside inner loop scopes
    expect(firstLoopScope?.declarations.get('seed')?.line).toBe(0);

    const hoverResult = hover.provideHover(uri, { line: 3, character: 17 }, hlsl);
    expect(hoverResult).not.toBeNull();
  });

  it('keeps outer local variable visible before inner shadowing declaration and normalizes keyword URI casing', () => {
    const ctx = createTempContext();
    const hlslPath = path.join(ctx.projectRoot, 'Assets', 'Shaders', 'ShadowTest.hlsl');
    const hlslCode = [
      '#pragma multi_compile _ _FOG_ON',
      'float TestShadow(float x) {',
      '    float val = x + 1.0;',
      '    float beforeShadow = val;',
      '    {',
      '        float afterOuter = val;',
      '        float val = 2.0;',
      '        float afterInner = val;',
      '    }',
      '    for (int idx = 0; idx < 2; idx++) x += idx;',
      '    return beforeShadow;',
      '}',
    ].join('\n');
    fs.writeFileSync(hlslPath, hlslCode, 'utf8');

    const graph = new IncludeDependencyGraph(ctx);
    const hover = new ShaderHoverProvider(graph);
    const def = new ShaderDefinitionProvider(graph);
    const uri = pathToFileURL(hlslPath).toString();

    // Before inner `float val = 2.0;` (line 5: `float afterOuter = val;`), `val` must resolve to outer line 2
    const defBefore = def.provideDefinition(uri, { line: 5, character: 28 }, hlslCode);
    expect(defBefore.length).toBe(1);
    expect(defBefore[0].range.start.line).toBe(2);

    const hoverBefore = hover.provideHover(uri, { line: 5, character: 28 }, hlslCode);
    expect(hoverBefore?.contents && typeof hoverBefore.contents === 'object' && 'value' in hoverBefore.contents
      ? hoverBefore.contents.value
      : '').toContain(':3');

    // After inner `float val = 2.0;` (line 7: `float afterInner = val;`), `val` must resolve to inner line 6
    const defAfter = def.provideDefinition(uri, { line: 7, character: 28 }, hlslCode);
    expect(defAfter.length).toBe(1);
    expect(defAfter[0].range.start.line).toBe(6);

    // Braceless `for (int idx = 0; idx < 2; idx++) x += idx;` must resolve `idx` to line 9
    const defForIdx = def.provideDefinition(uri, { line: 9, character: 44 }, hlslCode);
    expect(defForIdx.length).toBe(1);
    expect(defForIdx[0].range.start.line).toBe(9);

    // Windows URI casing / percent-encoding normalization for activeKeywords
    const upperUri = uri.replace(/^file:\/\/\/([a-z]):/i, (_m, d: string) => `file:///${d.toUpperCase()}:`);
    const encodedLowerUri = uri.replace(/^file:\/\/\/([a-z]):/i, (_m, d: string) => `file:///${d.toLowerCase()}%3A`);
    hover.setActiveKeywords(['_FOG_ON'], upperUri);
    const kwHover = hover.provideHover(encodedLowerUri, { line: 0, character: 26 }, hlslCode);
    const kwVal =
      kwHover?.contents && typeof kwHover.contents === 'object' && 'value' in kwHover.contents
        ? kwHover.contents.value
        : '';
    expect(kwVal).toContain('ON (활성)');
  });

  it('ignores commented includes in detectActiveRenderPipeline and avoids Foo()() before open paren', () => {
    const ctx = createTempContext();
    const tmpDir = ctx.projectRoot;
    const hdrpDir = path.join(tmpDir, 'Packages', 'com.unity.render-pipelines.high-definition', 'ShaderLibrary');
    const urpDir = path.join(tmpDir, 'Packages', 'com.unity.render-pipelines.universal', 'ShaderLibrary');
    fs.mkdirSync(hdrpDir, { recursive: true });
    fs.mkdirSync(urpDir, { recursive: true });
    fs.writeFileSync(path.join(hdrpDir, 'ShaderVariables.hlsl'), '// hdrp\n', 'utf8');
    fs.writeFileSync(path.join(urpDir, 'Core.hlsl'), '// urp\n', 'utf8');
    fs.writeFileSync(
      path.join(tmpDir, 'Packages', 'manifest.json'),
      JSON.stringify({
        dependencies: {
          'com.unity.render-pipelines.universal': '14.0.0',
          'com.unity.render-pipelines.high-definition': '14.0.0',
        },
      }),
      'utf8',
    );

    const graph = new IncludeDependencyGraph(ctx);
    const pkgMap = graph.getResolver().getPackageMap();

    const hdrpShader = [
      '// #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Core.hlsl"',
      '#include "Packages/com.unity.render-pipelines.high-definition/ShaderLibrary/ShaderVariables.hlsl"',
      'float4 Frag() : SV_Target {',
      '    return saturate(0.5);',
      '}',
    ].join('\n');

    expect(detectActiveRenderPipeline(pkgMap, hdrpShader)).toBe('hdrp');

    const comp = new ShaderCompletionProvider(graph);
    const shaderPath = path.join(tmpDir, 'Assets', 'TestParen.hlsl');
    fs.mkdirSync(path.dirname(shaderPath), { recursive: true });
    fs.writeFileSync(shaderPath, hdrpShader, 'utf8');
    // Cursor right after `saturate` and before `(` on line 3: `    return saturate(0.5);`
    const items = comp.provideCompletionItems(pathToFileURL(shaderPath).toString(), { line: 3, character: 19 }, hdrpShader);
    const satItem = items.find((i) => i.label === 'saturate');
    expect(satItem).toBeDefined();
    if (satItem?.textEdit && 'newText' in satItem.textEdit) {
      expect(satItem.textEdit.newText).toBe('saturate');
    } else {
      expect(satItem?.insertText ?? satItem?.label).toBe('saturate');
    }
  });
});
