import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import * as vscode from 'vscode';
import { normalizePathKey } from '../../../unity-core/src/vfs/virtualPathResolver.ts';
import {
  parseUnityShaderLog,
  UnityShaderLogDiagnosticsProvider,
} from '../../src/shader/unityShaderLogDiagnostics.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../../../..');
const tempDirs: string[] = [];
const providers: UnityShaderLogDiagnosticsProvider[] = [];

function createTempProject(): string {
  const baseOut = path.join(REPO_ROOT, 'test-output');
  fs.mkdirSync(baseOut, { recursive: true });
  const root = fs.mkdtempSync(path.join(baseOut, 'ub-unity-shader-log-'));
  tempDirs.push(root);
  fs.mkdirSync(path.join(root, 'Assets', 'Shaders'), { recursive: true });
  fs.mkdirSync(path.join(root, 'Logs'), { recursive: true });
  return root;
}

function makeDoc(filePath: string, content: string): vscode.TextDocument {
  const lines = content.split(/\r?\n/);
  return {
    uri: vscode.Uri.file(filePath),
    fileName: filePath,
    languageId: 'unity-shaderlab',
    version: 1,
    lineCount: lines.length,
    getText: () => content,
    lineAt: (line: number) => ({
      lineNumber: line,
      text: lines[line] ?? '',
      range: new vscode.Range(line, 0, line, (lines[line] ?? '').length),
    }),
  } as unknown as vscode.TextDocument;
}

afterEach(() => {
  while (providers.length > 0) {
    providers.pop()!.dispose();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('UnityShaderLogDiagnosticsProvider', () => {
  it('parses Unity shader errors and warnings across formats and merges duplicate graphics APIs', () => {
    const root = createTempProject();
    const logContent = [
      "Shader error in 'Custom/TestGui': undeclared identifier 'foo' at Assets/Shaders/TestGui.shader(18) (on d3d11)",
      "Shader error in 'Custom/TestGui': undeclared identifier 'foo' at Assets/Shaders/TestGui.shader(18) (on vulkan)",
      "Shader warning in 'Custom/TestGui': implicit truncation of vector type at line 25 (on d3d11)",
      "Shader error in 'MyCompute.compute': Kernel 'CSMain' not found",
    ].join('\n');

    const index = parseUnityShaderLog(logContent, root);
    const shaderPath = path.join(root, 'Assets', 'Shaders', 'TestGui.shader');
    const byFile = index.byFilePath.get(normalizePathKey(shaderPath)) ?? [];
    expect(byFile.length).toBe(1);
    expect(byFile[0].severity).toBe('error');
    expect(byFile[0].line).toBe(17);
    expect(byFile[0].apis).toEqual(['d3d11', 'vulkan']);

    const byName = index.byShaderName.get('Custom/TestGui') ?? [];
    expect(byName.length).toBe(2);
    expect(byName[1].severity).toBe('warning');
    expect(byName[1].line).toBe(24);

    const byComputeName = index.byFileName.get('mycompute.compute') ?? [];
    expect(byComputeName.length).toBe(1);
    expect(byComputeName[0].line).toBe(0);
  });

  it('clears stale diagnostics when a newer Start importing or Compiling shader occurs', () => {
    const root = createTempProject();
    const logContent = [
      "Shader error in 'Custom/TestGui': syntax error at Assets/Shaders/TestGui.shader(10) (on d3d11)",
      'Start importing Assets/Shaders/TestGui.shader using Guid(1234567890abcdef)',
      'Compiling shader "Custom/TestGui" pass "ForwardLit"',
      "Shader warning in 'Custom/TestGui': floating point division by zero at Assets/Shaders/TestGui.shader(12)",
    ].join('\n');

    const index = parseUnityShaderLog(logContent, root);
    const shaderPath = path.join(root, 'Assets', 'Shaders', 'TestGui.shader');
    const active = index.byFilePath.get(normalizePathKey(shaderPath)) ?? [];
    expect(active.length).toBe(1);
    expect(active[0].severity).toBe('warning');
    expect(active[0].line).toBe(11);
  });

  it('provides live diagnostics for open shader documents and refreshes when Editor.log changes', () => {
    const root = createTempProject();
    const logPath = path.join(root, 'Logs', 'Editor.log');
    fs.writeFileSync(
      logPath,
      "Shader error in 'Custom/TestGui': undeclared identifier 'badVar' at Assets/Shaders/TestGui.shader(3) (on d3d11)\n",
      'utf8',
    );

    const provider = new UnityShaderLogDiagnosticsProvider({
      projectRoot: root,
      logPathOverride: logPath,
      enableWatch: false,
    });
    providers.push(provider);

    const shaderPath = path.join(root, 'Assets', 'Shaders', 'TestGui.shader');
    const doc = makeDoc(
      shaderPath,
      [
        'Shader "Custom/TestGui"',
        '{',
        '    half4 x = badVar;',
        '}',
      ].join('\n'),
    );

    const diags1 = provider.getDiagnosticsForDocument(doc);
    expect(diags1.length).toBe(1);
    expect(diags1[0].severity).toBe(vscode.DiagnosticSeverity.Error);
    expect(diags1[0].range.start.line).toBe(2);
    expect(diags1[0].source).toBe('Unity Shader Compiler');
    expect(diags1[0].message).toContain('[Unity]');

    // Update Editor.log with clean reimport
    fs.writeFileSync(
      logPath,
      'Start importing Assets/Shaders/TestGui.shader using Guid(1234)\n',
      'utf8',
    );
    const bump = new Date(Date.now() + 2000);
    fs.utimesSync(logPath, bump, bump);

    const diags2 = provider.getDiagnosticsForDocument(doc);
    expect(diags2.length).toBe(0);
  });

  it('parses [Worker0] prefixed shader errors, preserves them across Done importing asset, and clears on subsequent clean Start importing', () => {
    const root = createTempProject();
    const shaderPath = path.join(root, 'Assets', 'Shaders', 'TestGui.shader');
    fs.writeFileSync(shaderPath, 'Shader "Custom/TestGui"\n{\n}\n', 'utf8');

    // Real Unity 6 order: Start importing -> Shader error -> Done importing asset
    // Done importing asset must NOT delete the error that Unity just logged!
    const failedImportLog = [
      "Start importing Assets/Shaders/TestGui.shader using Guid(1234)",
      "[Worker0] Shader error in 'Custom/TestGui': undeclared identifier 'x' at line 14 (on d3d11)",
      "Done importing asset: 'Assets/Shaders/TestGui.shader'",
    ].join('\n');

    const indexWithError = parseUnityShaderLog(failedImportLog, root);
    const errs = indexWithError.byShaderName.get('Custom/TestGui') ?? [];
    expect(errs.length).toBe(1);
    expect(errs[0].line).toBe(13);

    // Subsequent clean reimport (Start importing -> Done importing asset without errors) clears it
    const cleanReimportLog = [
      failedImportLog,
      "Start importing Assets/Shaders/TestGui.shader using Guid(1234)",
      "Done importing asset: 'Assets/Shaders/TestGui.shader'",
    ].join('\n');
    const cleanIndex = parseUnityShaderLog(cleanReimportLog, root);
    expect(cleanIndex.byShaderName.get('Custom/TestGui') ?? []).toEqual([]);
  });

  it('retains Unity implicit conversion errors (cannot implicitly convert) even after Done importing asset and repeated document checks', () => {
    const root = createTempProject();
    const logPath = path.join(root, 'Logs', 'EditorConvert.log');
    const shaderDir = path.join(root, 'Assets', 'AuditVerificationSamples', 'Shaders');
    fs.mkdirSync(shaderDir, { recursive: true });
    const shaderPath = path.join(shaderDir, 'AuditShaderTest.shader');
    const lines = Array.from({ length: 56 }, (_, idx) =>
      idx === 53
        ? '                half4 c2 = _BaseColor.rgb * (1.0 - t);'
        : idx === 0
          ? 'Shader "UnityBrain/AuditShaderTest"'
          : '// line',
    );
    fs.writeFileSync(shaderPath, lines.join('\n'), 'utf8');

    // Ensure Editor.log mtime is newer than shaderPath mtime
    const baseTime = Date.now() - 2000;
    fs.utimesSync(shaderPath, new Date(baseTime), new Date(baseTime));
    fs.writeFileSync(
      logPath,
      [
        "Start importing Assets/AuditVerificationSamples/Shaders/AuditShaderTest.shader using Guid(abcd)",
        "Shader error in 'UnityBrain/AuditShaderTest': cannot implicitly convert from 'const float3' to 'half4' at Assets/AuditVerificationSamples/Shaders/AuditShaderTest.shader(54) (on d3d11)",
        "Done importing asset: 'Assets/AuditVerificationSamples/Shaders/AuditShaderTest.shader'",
      ].join('\n'),
      'utf8',
    );
    const logTime = new Date(baseTime + 2000);
    fs.utimesSync(logPath, logTime, logTime);

    const provider = new UnityShaderLogDiagnosticsProvider({
      projectRoot: root,
      logPathOverride: logPath,
      enableWatch: false,
    });
    providers.push(provider);

    const doc = makeDoc(shaderPath, lines.join('\n'));
    const diags1 = provider.getDiagnosticsForDocument(doc);
    expect(diags1.length).toBe(1);
    expect(diags1[0].range.start.line).toBe(53);
    expect(diags1[0].message).toContain("cannot implicitly convert from 'const float3' to 'half4'");

    // Calling again after Editor.log is already newer must still retain it
    const diags2 = provider.getDiagnosticsForDocument(doc);
    expect(diags2.length).toBe(1);
  });

  it('drops stale undeclared identifier errors when fixed, relocates shifted lines, and clears when .shader is newer than Editor.log', () => {
    const root = createTempProject();
    const logPath = path.join(root, 'Logs', 'Editor.log');
    const shaderPath = path.join(root, 'Assets', 'Shaders', 'OmniShaderShowcase.shader');

    fs.writeFileSync(
      logPath,
      "Shader error in 'Custom/Omni': undeclared identifier 'SmoothStep' at Assets/Shaders/OmniShaderShowcase.shader(6) (on d3d11)\n",
      'utf8',
    );

    const provider = new UnityShaderLogDiagnosticsProvider({
      projectRoot: root,
      logPathOverride: logPath,
      enableWatch: false,
    });
    providers.push(provider);

    // 1. SmoothStep fixed to smoothstep, line 6 is now `return pos;` -> stale error must be dropped
    const fixedDoc = makeDoc(
      shaderPath,
      [
        'Shader "Custom/Omni"',
        '{',
        '    half x = smoothstep(0, 1, 0.5);',
        '    float4 shadowVert(float4 pos : POSITION) : SV_POSITION',
        '    {',
        '        return pos;',
        '    }',
        '}',
      ].join('\n'),
    );
    expect(provider.getDiagnosticsForDocument(fixedDoc)).toEqual([]);

    // 2. SmoothStep still exists on line 2 (shifted from line 6) -> relocated to line 2, not line 5
    const shiftedDoc = makeDoc(
      shaderPath,
      [
        'Shader "Custom/Omni"',
        '{',
        '    half x = SmoothStep(0, 1, 0.5);',
        '    float4 shadowVert(float4 pos : POSITION) : SV_POSITION',
        '    {',
        '        return pos;',
        '    }',
        '}',
      ].join('\n'),
    );
    const shiftedDiags = provider.getDiagnosticsForDocument(shiftedDoc);
    expect(shiftedDiags.length).toBe(1);
    expect(shiftedDiags[0].range.start.line).toBe(2);

    // 3. .shader file on disk saved newer than Editor.log -> cleared immediately
    fs.writeFileSync(shaderPath, shiftedDoc.getText(), 'utf8');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(shaderPath, future, future);
    expect(provider.getDiagnosticsForDocument(shiftedDoc)).toEqual([]);

    // 4. Updating / Reimporting / single-quoted Compiling shader clears prior errors
    const reimportedLog = parseUnityShaderLog(
      [
        "Shader error in 'Custom/Omni': syntax error at Assets/Shaders/OmniShaderShowcase.shader(4)",
        "Reimporting 'Assets/Shaders/OmniShaderShowcase.shader'",
      ].join('\n'),
      root,
    );
    expect(reimportedLog.byShaderName.get('Custom/Omni') ?? []).toEqual([]);

    // 5. Dirty document with edited syntax-error line clears stale non-identifier error before Ctrl+S
    const syntaxLogPath = path.join(root, 'Logs', 'EditorSyntax.log');
    const syntaxShaderPath = path.join(root, 'Assets', 'Shaders', 'SyntaxDirty.shader');
    const diskText = 'Shader "Custom/SyntaxDirty"\n{\n    half a = ;\n}\n';
    fs.writeFileSync(syntaxShaderPath, diskText, 'utf8');
    fs.writeFileSync(
      syntaxLogPath,
      "Shader error in 'Custom/SyntaxDirty': syntax error at Assets/Shaders/SyntaxDirty.shader(3) (on d3d11)\n",
      'utf8',
    );
    const futureLog = new Date(Date.now() + 3000);
    fs.utimesSync(syntaxLogPath, futureLog, futureLog);

    const syntaxProvider = new UnityShaderLogDiagnosticsProvider({
      projectRoot: root,
      logPathOverride: syntaxLogPath,
      enableWatch: false,
    });
    providers.push(syntaxProvider);

    const dirtyDoc = {
      ...makeDoc(syntaxShaderPath, 'Shader "Custom/SyntaxDirty"\n{\n    half a = 1.0;\n}\n'),
      isDirty: true,
    } as unknown as vscode.TextDocument;
    expect(syntaxProvider.getDiagnosticsForDocument(dirtyDoc)).toEqual([]);

    // 6. Zombie log prevention: once saved after error, even if Unity later appends unrelated lines
    //    making Editor.log newer than .shader, the previously dismissed error must NOT resurrect.
    const fixedSavedText = 'Shader "Custom/SyntaxDirty"\n{\n    half a = 1.0;\n}\n';
    fs.writeFileSync(syntaxShaderPath, fixedSavedText, 'utf8');
    const saveTime = new Date(Date.now() + 6000);
    fs.utimesSync(syntaxShaderPath, saveTime, saveTime);
    const savedDoc = makeDoc(syntaxShaderPath, fixedSavedText);
    expect(syntaxProvider.getDiagnosticsForDocument(savedDoc)).toEqual([]);

    // Now Unity appends an unrelated line to Editor.log (mtime newer than saved .shader)
    fs.appendFileSync(syntaxLogPath, 'Unrelated Unity editor log line\n', 'utf8');
    const laterLogTime = new Date(Date.now() + 9000);
    fs.utimesSync(syntaxLogPath, laterLogTime, laterLogTime);
    expect(syntaxProvider.getDiagnosticsForDocument(savedDoc)).toEqual([]);

    // A genuinely NEW error appended after the dismissed offset MUST appear
    fs.appendFileSync(
      syntaxLogPath,
      "Shader error in 'Custom/SyntaxDirty': syntax error at Assets/Shaders/SyntaxDirty.shader(3) (on d3d11)\n",
      'utf8',
    );
    const evenLater = new Date(Date.now() + 12000);
    fs.utimesSync(syntaxLogPath, evenLater, evenLater);
    expect(syntaxProvider.getDiagnosticsForDocument(savedDoc).length).toBe(1);
  });

  it('tracks absolute file offsets with non-zero baseOffset so >4MB Editor.log tails do not drop new errors', () => {
    const root = createTempProject();
    const baseOffset = 10 * 1024 * 1024; // Simulate 10MB Editor.log tail
    const logChunk =
      "Shader error in 'Custom/LargeLog': syntax error at Assets/Shaders/LargeLog.shader(4) (on d3d11)\n";
    const index = parseUnityShaderLog(logChunk, root, baseOffset);
    const errs = index.byShaderName.get('Custom/LargeLog') ?? [];
    expect(errs.length).toBe(1);
    expect(errs[0].logOffset).toBe(baseOffset);
    expect(index.logEndOffset).toBe(baseOffset + Buffer.byteLength(logChunk, 'utf8'));
  });

  it('clears prior errors on Unity 6 ShaderImporter boundary while ignoring PreviewImporter, and handles NTFS mtimeMs lag', () => {
    const root = createTempProject();
    const logPath = path.join(root, 'Logs', 'EditorUnity6.log');
    const shaderPath = path.join(root, 'Assets', 'Shaders', 'Unity6Test.shader');
    const shaderText = [
      'Shader "UnityBrain/Unity6Test"',
      '{',
      '    half4 c = _BaseColor.rgb * (1.0 - t);',
      '}',
    ].join('\n');
    fs.writeFileSync(shaderPath, shaderText, 'utf8');

    const realUnity6Log = [
      "Importing 'GUID: a5509de6ab4f01c408000dfe88956d8e - Path: Assets/Shaders/Unity6Test.shader' with importer (ShaderImporter)",
      "Shader error in 'UnityBrain/Unity6Test': syntax error: unexpected token ';' at Assets/Shaders/Unity6Test.shader(3) (on d3d11)",
      "[Worker0] Imported GUID: a5509de6ab4f01c408000dfe88956d8e - Path: Assets/Shaders/Unity6Test.shader - Importer: PreviewImporter -> (ImportResultId: '111') in 0.01s",
      "Importing 'GUID: a5509de6ab4f01c408000dfe88956d8e - Path: Assets/Shaders/Unity6Test.shader' with importer (ShaderImporter)",
      "Shader error in 'UnityBrain/Unity6Test': cannot implicitly convert from 'const float3' to 'half4' at Assets/Shaders/Unity6Test.shader(3) (on d3d11)",
      "[Worker0] Imported GUID: a5509de6ab4f01c408000dfe88956d8e - Path: Assets/Shaders/Unity6Test.shader - Importer: PreviewImporter -> (ImportResultId: '222') in 0.01s",
    ].join('\n');

    const idx = parseUnityShaderLog(realUnity6Log, root);
    const parsedErrs = idx.byShaderName.get('UnityBrain/Unity6Test') ?? [];
    expect(parsedErrs.length).toBe(1);
    expect(parsedErrs[0].message).toContain("cannot implicitly convert from 'const float3' to 'half4'");

    // Simulate Windows NTFS buffered open-file mtimeMs lag:
    // 1. Shader saved at T_save, Editor.log has old mtime < T_save - 2000
    const now = Date.now();
    fs.writeFileSync(
      logPath,
      "Importing 'GUID: a5509de6ab4f01c408000dfe88956d8e - Path: Assets/Shaders/Unity6Test.shader' with importer (ShaderImporter)\n",
      'utf8',
    );
    fs.utimesSync(logPath, new Date(now - 5000), new Date(now - 5000));
    fs.utimesSync(shaderPath, new Date(now), new Date(now));

    const provider = new UnityShaderLogDiagnosticsProvider({
      projectRoot: root,
      logPathOverride: logPath,
      enableWatch: false,
    });
    providers.push(provider);

    const doc = makeDoc(shaderPath, shaderText);
    provider.markDocumentSaved(doc);
    expect(provider.getDiagnosticsForDocument(doc)).toEqual([]);

    // 2. Unity appends new error to Editor.log, but NTFS mtimeMs on log stays lagged (< T_save)
    fs.appendFileSync(
      logPath,
      "Shader error in 'UnityBrain/Unity6Test': cannot implicitly convert from 'const float3' to 'half4' at Assets/Shaders/Unity6Test.shader(3) (on d3d11)\n",
      'utf8',
    );
    fs.utimesSync(logPath, new Date(now - 4000), new Date(now - 4000));

    const diagsAfterGrowth = provider.getDiagnosticsForDocument(doc);
    expect(diagsAfterGrowth.length).toBe(1);
    expect(diagsAfterGrowth[0].message).toContain("cannot implicitly convert from 'const float3' to 'half4'");
  });

  it('handles error -> fix -> re-error cycle on large CRLF (\\r\\n) Editor.log without byte-offset drift', () => {
    const root = createTempProject();
    const logPath = path.join(root, 'Logs', 'EditorCrlf.log');
    const shaderPath = path.join(root, 'Assets', 'Shaders', 'CrlfCycle.shader');
    const badText = 'Shader "UnityBrain/CrlfCycle"\n{\n    half4 c = _BaseColor.rgb * (1.0 - t);\n}\n';
    const goodText = 'Shader "UnityBrain/CrlfCycle"\n{\n    half4 c = _BaseColor * (1.0 - t);\n}\n';

    // 2,000 CRLF padding lines so any +1 byte/line drift would create a 2,000-byte offset deficit
    const padding = Array.from({ length: 2000 }, (_, i) => `Asset Pipeline Refresh padding line ${i}\r\n`).join('');
    fs.writeFileSync(shaderPath, badText, 'utf8');
    fs.writeFileSync(
      logPath,
      padding +
        "Importing 'GUID: 11112222333344445555666677778888 - Path: Assets/Shaders/CrlfCycle.shader' with importer (ShaderImporter)\r\n" +
        "Shader error in 'UnityBrain/CrlfCycle': cannot implicitly convert from 'const float3' to 'half4' at Assets/Shaders/CrlfCycle.shader(3) (on d3d11)\r\n",
      'utf8',
    );
    const t0 = Date.now();
    fs.utimesSync(shaderPath, new Date(t0 - 2000), new Date(t0 - 2000));
    fs.utimesSync(logPath, new Date(t0 - 1000), new Date(t0 - 1000));

    const provider = new UnityShaderLogDiagnosticsProvider({
      projectRoot: root,
      logPathOverride: logPath,
      enableWatch: false,
    });
    providers.push(provider);

    // 1. First error appears
    const badDoc1 = makeDoc(shaderPath, badText);
    expect(provider.getDiagnosticsForDocument(badDoc1).length).toBe(1);

    // 2. User fixes & saves -> Unity logs clean reimport -> error clears
    fs.writeFileSync(shaderPath, goodText, 'utf8');
    fs.utimesSync(shaderPath, new Date(t0), new Date(t0));
    const goodDoc = makeDoc(shaderPath, goodText);
    provider.markDocumentSaved(goodDoc);
    expect(provider.getDiagnosticsForDocument(goodDoc)).toEqual([]);

    fs.appendFileSync(
      logPath,
      "Importing 'GUID: 11112222333344445555666677778888 - Path: Assets/Shaders/CrlfCycle.shader' with importer (ShaderImporter)\r\n",
      'utf8',
    );
    fs.utimesSync(logPath, new Date(t0 + 1000), new Date(t0 + 1000));
    expect(provider.getDiagnosticsForDocument(goodDoc)).toEqual([]);

    // 3. User re-introduces the SAME error & saves -> Unity logs Error #2 -> MUST appear immediately
    fs.writeFileSync(shaderPath, badText, 'utf8');
    fs.utimesSync(shaderPath, new Date(t0 + 2000), new Date(t0 + 2000));
    const badDoc2 = makeDoc(shaderPath, badText);
    provider.markDocumentSaved(badDoc2);

    fs.appendFileSync(
      logPath,
      "Importing 'GUID: 11112222333344445555666677778888 - Path: Assets/Shaders/CrlfCycle.shader' with importer (ShaderImporter)\r\n" +
        "Shader error in 'UnityBrain/CrlfCycle': cannot implicitly convert from 'const float3' to 'half4' at Assets/Shaders/CrlfCycle.shader(3) (on d3d11)\r\n",
      'utf8',
    );
    fs.utimesSync(logPath, new Date(t0 + 3000), new Date(t0 + 3000));

    const diagsReError = provider.getDiagnosticsForDocument(badDoc2);
    expect(diagsReError.length).toBe(1);
    expect(diagsReError[0].message).toContain("cannot implicitly convert from 'const float3' to 'half4'");
  });
});
