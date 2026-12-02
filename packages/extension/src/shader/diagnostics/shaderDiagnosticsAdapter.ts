import * as vscode from 'vscode';
import type { IncludeDependencyGraph } from '../../../../unity-core/src/shader/indexer/hlslIncludeGraph.ts';
import { extractVirtualHlslDocument } from '../../../../unity-core/src/shader/parser/shaderLabVirtualDoc.ts';
import { normalizePathKey } from '../../../../unity-core/src/vfs/virtualPathResolver.ts';
import { validateHlslCalls } from './hlslCallValidator.ts';
import {
  validateHlslStructuralSyntax,
  validatePragmaEntryPoints,
  validateProgramAndBraceBalance,
} from './hlslSyntaxValidator.ts';
import {
  validateShaderLabPropertiesSyntax,
  validateShaderLabPropertyUsage,
} from './propertiesValidator.ts';
import { validateShaderLabRenderStates } from './renderStateValidator.ts';
import { isBuiltInUnityCginc, stripCommentsAndStringsByLine } from './shaderTextUtils.ts';
import type {
  PureDiagnostic,
  PureDiagnosticSeverity,
  ReachableSymbol,
  ShaderDiagnosticContext,
  ShaderDiagnosticRule,
} from './types.ts';

export interface UnifiedShaderDiagnosticsResult {
  readonly includeDiags: vscode.Diagnostic[];
  readonly semanticDiags: vscode.Diagnostic[];
  readonly unityLogDiags: vscode.Diagnostic[];
  readonly diagnostics: vscode.Diagnostic[];
  readonly unresolvedIncludes: Array<{
    fromUri: string;
    fromFile: string;
    includePath: string;
    line: number;
    startCol: number;
    endCol: number;
  }>;
  readonly reachableFileCount: number;
}

const SHADER_DIAGNOSTIC_RULES: readonly ShaderDiagnosticRule[] = [
  { id: 'pragma-entry-points', validate: validatePragmaEntryPoints },
  { id: 'program-and-brace-balance', validate: validateProgramAndBraceBalance },
  { id: 'shaderlab-property-usage', validate: validateShaderLabPropertyUsage },
  { id: 'shaderlab-properties-syntax', validate: validateShaderLabPropertiesSyntax },
  { id: 'shaderlab-render-states', validate: validateShaderLabRenderStates },
  { id: 'hlsl-structural-syntax', validate: validateHlslStructuralSyntax },
  { id: 'hlsl-calls', validate: validateHlslCalls },
];

function mapSeverity(severity: PureDiagnosticSeverity): vscode.DiagnosticSeverity {
  switch (severity) {
    case 'error':
      return vscode.DiagnosticSeverity.Error;
    case 'warning':
      return vscode.DiagnosticSeverity.Warning;
    case 'info':
      return vscode.DiagnosticSeverity.Information;
    case 'hint':
      return vscode.DiagnosticSeverity.Hint;
  }
}

function toVscodeDiagnostic(diag: PureDiagnostic): vscode.Diagnostic {
  const endLine = diag.endLine ?? diag.line;
  return new vscode.Diagnostic(
    new vscode.Range(diag.line, diag.startCol, endLine, diag.endCol),
    diag.message,
    mapSeverity(diag.severity),
  );
}

export function collectUnifiedShaderDiagnostics(
  doc: vscode.TextDocument,
  shaderGraph: IncludeDependencyGraph,
  unityShaderLogProvider?: { getDiagnosticsForDocument(doc: vscode.TextDocument): vscode.Diagnostic[] },
): UnifiedShaderDiagnosticsResult {
  const uriStr = doc.uri.toString();
  shaderGraph.setOpenDocumentContent(uriStr, doc.getText());
  const walk = shaderGraph.collectReachableFiles(uriStr);
  const docKey = normalizePathKey(uriStr);
  const hasCgIncludes = Boolean(shaderGraph.getResolver().getContext().cgIncludesPath);

  const unresolvedIncludes = walk.unresolvedIncludes.filter((u) => {
    if (u.fromUri !== uriStr && normalizePathKey(u.fromFile) !== docKey) {
      return false;
    }
    if (!hasCgIncludes && isBuiltInUnityCginc(u.includePath)) {
      return false;
    }
    return true;
  });

  const includeDiags = unresolvedIncludes.map(
    (u) =>
      new vscode.Diagnostic(
        new vscode.Range(u.line, u.startCol, u.line, u.endCol),
        `[UnitySense] 해석할 수 없는 유니티 셰이더 include 경로입니다: "${u.includePath}"`,
        vscode.DiagnosticSeverity.Error,
      ),
  );

  let semanticDiags: vscode.Diagnostic[] = [];
  try {
    semanticDiags = collectComputeAndShaderLabDiagnostics(doc, shaderGraph, walk);
  } catch {
    semanticDiags = [];
  }

  let unityLogDiags: vscode.Diagnostic[] = [];
  if (unityShaderLogProvider) {
    try {
      unityLogDiags = unityShaderLogProvider.getDiagnosticsForDocument(doc);
    } catch {
      unityLogDiags = [];
    }
  }

  return {
    includeDiags,
    semanticDiags,
    unityLogDiags,
    diagnostics: [...includeDiags, ...semanticDiags, ...unityLogDiags],
    unresolvedIncludes,
    reachableFileCount: walk.files.length,
  };
}

export function collectComputeAndShaderLabDiagnostics(
  doc: vscode.TextDocument,
  shaderGraph: IncludeDependencyGraph,
  precomputedWalk?: ReturnType<IncludeDependencyGraph['collectReachableFiles']>,
): vscode.Diagnostic[] {
  const text = doc.getText();
  const docUriStr = doc.uri.toString();
  const docKey = normalizePathKey(docUriStr);
  shaderGraph.setOpenDocumentContent(docUriStr, text);
  const filePath = shaderGraph.normalizeFilePath(docUriStr);
  const virtualDoc = extractVirtualHlslDocument(text, filePath);
  const reachableWalk = precomputedWalk ?? shaderGraph.collectReachableFiles(docUriStr);
  const currentFile = reachableWalk.files[0];
  const currentBlocks = currentFile?.blocks ?? virtualDoc.blocks;

  const reachableSymbolMap = new Map<string, ReachableSymbol[]>();
  for (const rf of reachableWalk.files) {
    for (const sym of rf.symbols) {
      let arr = reachableSymbolMap.get(sym.name);
      if (!arr) {
        arr = [];
        reachableSymbolMap.set(sym.name, arr);
      }
      arr.push(sym);
    }
  }

  const lines = text.split(/\r?\n/);
  const strippedLines = stripCommentsAndStringsByLine(lines);
  const hlslRanges = virtualDoc.isShaderLab
    ? virtualDoc.blocks.map((b) => ({ start: b.startLine, end: b.endLine }))
    : [{ start: 0, end: Math.max(0, lines.length - 1) }];

  const hasCgIncludes = Boolean(shaderGraph.getResolver().getContext().cgIncludesPath);
  const hasAllIncludesResolved =
    reachableWalk.unresolvedIncludes.filter((u) => {
      if (u.fromUri !== docUriStr && normalizePathKey(u.fromFile) !== docKey) return false;
      if (!hasCgIncludes && isBuiltInUnityCginc(u.includePath)) return false;
      return true;
    }).length === 0;

  const ctx: ShaderDiagnosticContext = {
    text,
    lines,
    strippedLines,
    docUriStr,
    docKey,
    filePath,
    virtualDoc,
    reachableWalk,
    currentFile,
    currentBlocks,
    reachableSymbolMap,
    hlslRanges,
    hasAllIncludesResolved,
    shaderGraph,
  };

  const pureDiags: PureDiagnostic[] = [];
  for (const rule of SHADER_DIAGNOSTIC_RULES) {
    pureDiags.push(...rule.validate(ctx));
  }
  return pureDiags.map(toVscodeDiagnostic);
}
