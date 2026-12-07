import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  blankShaderCommentsPreservingLayout,
  extractVirtualHlslDocument,
  parseShaderPragmas,
  parseShaderProperties,
} from '../../src/parser/shaderLabVirtualDoc.ts';
import { detectShaderLabContext } from '../../src/parser/shaderLabContext.ts';
import { UnityHlslMacroPrepass } from '../../src/parser/unityHlslMacroPrepass.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../../../..');
const FEATURE_TEST_SHADER = path.join(
  REPO_ROOT,
  'TestUnityProject',
  'Assets',
  'Shaders',
  'FeatureTestLit.shader',
);

/**
 * Self-contained multi-block ShaderLab fixture covering HLSLINCLUDE + HLSLPROGRAM,
 * 4 Properties, and 2 keyword pragma groups for 1:1 offset & pragma tests.
 */
const MULTI_BLOCK_SHADER_SOURCE = [
  'Shader "UnityBrain/TestLit"',
  '{',
  '    Properties',
  '    {',
  '        _BaseMap ("Base Map", 2D) = "white" {}',
  '        _BaseColor ("Base Color", Color) = (1, 1, 1, 1)',
  '        _Cutoff ("Alpha Cutoff", Range(0.0, 1.0)) = 0.5',
  '        _Smoothness ("Smoothness", Range(0.0, 1.0)) = 0.5',
  '    }',
  '    SubShader',
  '    {',
  '        Pass',
  '        {',
  '            HLSLINCLUDE',
  '            #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Core.hlsl"',
  '            ENDHLSL',
  '            HLSLPROGRAM',
  '            #pragma vertex Vert',
  '            #pragma fragment Frag',
  '            #pragma multi_compile _ _MAIN_LIGHT_SHADOWS _MAIN_LIGHT_SHADOWS_CASCADE',
  '            #pragma shader_feature_local _ALPHATEST_ON',
  '            half4 Frag() : SV_Target { return 1; }',
  '            ENDHLSL',
  '        }',
  '    }',
  '}',
].join('\n');

describe('shaderLabVirtualDoc & UnityHlslMacroPrepass', () => {
  it('preserves 1:1 line and column offsets when extracting HLSLINCLUDE and HLSLPROGRAM blocks', () => {
    const source = MULTI_BLOCK_SHADER_SOURCE;
    const result = extractVirtualHlslDocument(source, 'TestLit.shader');

    expect(result.isShaderLab).toBe(true);
    expect(result.shaderName).toBe('UnityBrain/TestLit');
    expect(result.blocks.length).toBe(2);
    expect(result.blocks[0].kind).toBe('HLSLINCLUDE');
    expect(result.blocks[1].kind).toBe('HLSLPROGRAM');
    expect(result.blocks[1].includeBlockIndices).toEqual([0]);

    // Line & character length parity check
    const rawLines = source.split('\n');
    const virtualLines = result.virtualHlsl.split('\n');
    expect(virtualLines.length).toBe(rawLines.length);

    const fragRawLine = rawLines.findIndex((l) => l.includes('half4 Frag('));
    const fragVirtualLine = virtualLines.findIndex((l) => l.includes('half4 Frag('));
    expect(fragRawLine).toBeGreaterThan(0);
    expect(fragVirtualLine).toBe(fragRawLine);
    expect(virtualLines[fragVirtualLine].indexOf('Frag')).toBe(rawLines[fragRawLine].indexOf('Frag'));
    expect(virtualLines[0].trim()).toBe(''); // Shader "Name" replaced by spaces
  });

  it('extracts ShaderLab Properties with exact lines and columns and pragma directives', () => {
    const source = MULTI_BLOCK_SHADER_SOURCE;
    const props = parseShaderProperties(source, 'TestLit.shader');
    expect(props.length).toBe(4);
    expect(props.map((p) => p.name)).toEqual(['_BaseMap', '_BaseColor', '_Cutoff', '_Smoothness']);
    expect(props[0].type).toBe('2D');

    const rawLines = source.split('\n');
    const baseColorProp = props.find((p) => p.name === '_BaseColor');
    expect(baseColorProp?.line).toBe(rawLines.findIndex((l) => l.includes('_BaseColor ("Base Color"')));

    const pragmas = parseShaderPragmas(source);
    expect(pragmas.entryPoints.map((e) => `${e.stage}:${e.name}`)).toEqual(['vertex:Vert', 'fragment:Frag']);
    expect(pragmas.keywordGroups.length).toBe(2);
    expect(pragmas.keywordGroups[0].keywords).toContain('_MAIN_LIGHT_SHADOWS_CASCADE');

    // Also verify parsing against the real tracked TestUnityProject shader
    const realSource = fs.readFileSync(FEATURE_TEST_SHADER, 'utf8');
    const realVirtual = extractVirtualHlslDocument(realSource, FEATURE_TEST_SHADER);
    expect(realVirtual.shaderName).toBe('TestUnity/FeatureTestLit');
    expect(parseShaderProperties(realSource, FEATURE_TEST_SHADER).map((p) => p.name)).toEqual([
      '_BaseColor',
      '_RimColor',
      '_RimPower',
    ]);
  });

  it('normalizes URP/HDRP Unity HLSL macros without shifting line numbers', () => {
    const prepass = new UnityHlslMacroPrepass();
    const hlsl = [
      'TEXTURE2D(_MainTex);',
      'SAMPLER(sampler_MainTex);',
      'CBUFFER_START(UnityPerMaterial)',
      '    half4 _BaseColor;',
      'CBUFFER_END',
      'half4 SampleTex(TEXTURE2D_PARAM(tex, smp), real2 uv) {',
      '    return SAMPLE_TEXTURE2D(tex, smp, uv);',
      '}',
    ].join('\n');

    const res = prepass.preprocess(hlsl, 'file:///test.hlsl');
    const outLines = res.normalizedText.split('\n');
    expect(outLines.length).toBe(8);
    expect(outLines[0]).toBe('Texture2D _MainTex;');
    expect(outLines[1]).toBe('SamplerState sampler_MainTex;');
    expect(outLines[2]).toBe('cbuffer UnityPerMaterial {');
    expect(outLines[3]).toBe('    float4 _BaseColor;');
    expect(outLines[4]).toBe('};');
    expect(outLines[5]).toContain('Texture2D tex, SamplerState smp');
    expect(res.synthesizedSymbols.some((s) => s.name === '_MainTex' && s.returnType === 'Texture2D')).toBe(true);
    expect(res.synthesizedSymbols.some((s) => s.name === 'UnityPerMaterial' && s.kind === 'cbuffer')).toBe(true);
  });

  it('computes #pragma entry point columns without matching inside stage keyword (P1-S1)', () => {
    const pragmas = parseShaderPragmas([
      '#pragma vertex vert',
      '#pragma fragment frag',
      '    #pragma vertex vert',
    ].join('\n'));
    expect(pragmas.entryPoints).toEqual([
      { stage: 'vertex', name: 'vert', line: 0, column: 15 },
      { stage: 'fragment', name: 'frag', line: 1, column: 17 },
      { stage: 'vertex', name: 'vert', line: 2, column: 19 },
    ]);
  });

  it('preserves UTF-16 code-unit offsets across non-BMP emoji comments without truncating code or leaking ENDHLSL (P1-S2)', () => {
    const source = [
      'Shader "Test/Emoji" {',
      '  // 😀😀😀😀 outer comment',
      '  SubShader {',
      '    Pass {',
      '      HLSLPROGRAM',
      '      // 😀😀😀😀 inner comment',
      '      float4 Frag() : SV_Target { return float4(1,1,1,1); }',
      '      ENDHLSL',
      '    }',
      '  }',
      '}',
    ].join('\n');

    const blanked = blankShaderCommentsPreservingLayout(source);
    expect(blanked.length).toBe(source.length);
    expect(blanked).toContain('float4 Frag() : SV_Target { return float4(1,1,1,1); }');

    const result = extractVirtualHlslDocument(source, 'Emoji.shader');
    expect(result.virtualHlsl.length).toBe(source.length);
    expect(result.virtualHlsl).toContain('float4 Frag() : SV_Target { return float4(1,1,1,1); }');
    expect(result.virtualHlsl).not.toContain('ENDHLSL');

    const lines = result.virtualHlsl.split('\n');
    const rawLines = source.split('\n');
    const fragLine = lines.findIndex((l) => l.includes('float4 Frag'));
    expect(lines[fragLine].indexOf('Frag')).toBe(rawLines[fragLine].indexOf('Frag'));
  });

  it('uses word-boundary column lookup for synthesized symbols in UnityHlslMacroPrepass (P1-S3)', () => {
    const prepass = new UnityHlslMacroPrepass();
    const hlsl = [
      'TEXTURE2D(T);',
      'RW_TEXTURE2D(float4, R);',
      'SAMPLER(S);',
      'CBUFFER_START(C)',
      '    UNITY_DEFINE_INSTANCED_PROP(float, f)',
      'CBUFFER_END',
    ].join('\n');

    const res = prepass.preprocess(hlsl, 'file:///short.hlsl');
    const byName = new Map(res.synthesizedSymbols.map((s) => [s.name, s]));
    expect(byName.get('T')?.column).toBe(10);
    expect(byName.get('R')?.column).toBe(21);
    expect(byName.get('S')?.column).toBe(8);
    expect(byName.get('C')?.column).toBe(14);
    expect(byName.get('f')?.column).toBe(39);
  });

  it('preserves UTF-16 column alignment in detectShaderLabContext across non-BMP emoji comments', () => {
    const shader = [
      'Shader "Test/EmojiContext" {',
      '  Properties {',
      '    /* 🔥 */ [HDR] _MainTex ("Main", 2D) = "white" {}',
      '  }',
      '  SubShader {',
      '    /* 🔥 */ Tags { "RenderType" = "Opaque" }',
      '  }',
      '}',
    ].join('\n');

    const lines = shader.split('\n');
    const propAttrCol = lines[2].indexOf('HDR');
    expect(detectShaderLabContext(shader, 2, propAttrCol, 'EmojiContext.shader')).toBe('propertyAttribute');

    const tagsCol = lines[5].indexOf('"Opaque"');
    expect(detectShaderLabContext(shader, 5, tagsCol, 'EmojiContext.shader')).toBe('tags');
  });

  it('synthesizes both TEXTURE2D and SAMPLER on the same line, handles UNITY_DOTS_INSTANCING_START/END, and preserves half in comments/strings/identifiers', () => {
    const prepass = new UnityHlslMacroPrepass();
    const hlsl = [
      'TEXTURE2D(_BaseMap); SAMPLER(sampler_BaseMap);',
      'UNITY_DOTS_INSTANCING_START(MaterialPropertyMetadata)',
      '    UNITY_DOTS_INSTANCED_PROP(float4, _BaseColor)',
      'UNITY_DOTS_INSTANCING_END(MaterialPropertyMetadata)',
      '// half comment_only = 1;',
      'float half = 0.5;',
      'half4 col = half4(half, 1.0, 1.0, 1.0);',
      'const char* msg = "half real fixed";',
    ].join('\n');

    const res = prepass.preprocess(hlsl, 'file:///dots.hlsl');
    const byName = new Map(res.synthesizedSymbols.map((s) => [s.name, s]));
    expect(byName.get('_BaseMap')?.returnType).toBe('Texture2D');
    expect(byName.get('sampler_BaseMap')?.returnType).toBe('SamplerState');
    expect(byName.get('MaterialPropertyMetadata')?.kind).toBe('cbuffer');
    expect(byName.get('_BaseColor')?.returnType).toBe('float4');

    const outLines = res.normalizedText.split('\n');
    expect(outLines[0]).toBe('Texture2D _BaseMap; SamplerState sampler_BaseMap;');
    expect(outLines[1]).toBe('cbuffer MaterialPropertyMetadata {');
    expect(outLines[3]).toBe('};');
    expect(outLines[4]).toBe('// half comment_only = 1;');
    expect(outLines[5]).toBe('float half = 0.5;');
    expect(outLines[6]).toBe('float4 col = float4(half, 1.0, 1.0, 1.0);');
    expect(outLines[7]).toBe('const char* msg = "half real fixed";');
  });

  it('extracts ShaderLab Properties accurately when displayName contains the property name', () => {
    const shader = [
      'Shader "Custom/SameNameProp"',
      '{',
      '    Properties',
      '    {',
      '        _Color ("_Color", Color) = (1, 0.5, 0.25, 1)',
      '        [Toggle(_UseFog)] _UseFog ("_UseFog", Float) = 0',
      '    }',
      '    SubShader { Pass {} }',
      '}',
    ].join('\n');

    const doc = extractVirtualHlslDocument(shader, 'SameNameProp.shader');
    expect(doc.properties.length).toBe(2);
    expect(doc.properties[0].name).toBe('_Color');
    expect(doc.properties[0].displayName).toBe('_Color');
    expect(doc.properties[0].type).toBe('Color');
    expect(doc.properties[0].defaultValue).toBe('(1, 0.5, 0.25, 1)');
    expect(doc.properties[0].line).toBe(4);
    expect(doc.properties[0].column).toBe(8);

    expect(doc.properties[1].name).toBe('_UseFog');
    expect(doc.properties[1].displayName).toBe('_UseFog');
    expect(doc.properties[1].type).toBe('Float');
    expect(doc.properties[1].line).toBe(5);
    expect(doc.properties[1].column).toBe(26);
  });

  it('resets unclosed string state at newline so subsequent comments are still blanked', () => {
    const src = [
      'float a = "unclosed string literal',
      '// this line comment must be blanked',
      '/* block comment must be blanked */',
      'float b = 1.0;',
    ].join('\n');

    const blanked = blankShaderCommentsPreservingLayout(src);
    const lines = blanked.split('\n');
    expect(lines[1].trim()).toBe('');
    expect(lines[2].trim()).toBe('');
    expect(lines[3]).toBe('float b = 1.0;');
  });

  it('skips multi-line #define continuations and guards vector half2/real3/fixed4 identifiers', () => {
    const prepass = new UnityHlslMacroPrepass();
    const src = [
      '#define MY_MACRO(tex) \\',
      '    TEXTURE2D(tex); \\',
      '    half2 v = half2(1, 2);',
      'float half2 = 0.5;',
      'float real3 = 1.0;',
      'float fixed4 = 2.0;',
      'half2 vecVal = half2(1.0, 2.0);',
    ].join('\n');

    const res = prepass.preprocess(src, 'file:///test.hlsl');
    const outLines = res.normalizedText.split('\n');
    expect(res.synthesizedSymbols.some((s) => s.name === 'tex')).toBe(false);
    expect(outLines[1]).toContain('TEXTURE2D(tex);');
    expect(outLines[2]).toContain('half2 v = half2(1, 2);');
    expect(outLines[3]).toBe('float half2 = 0.5;');
    expect(outLines[4]).toBe('float real3 = 1.0;');
    expect(outLines[5]).toBe('float fixed4 = 2.0;');
    expect(outLines[6]).toBe('float2 vecVal = float2(1.0, 2.0);');
  });
});
