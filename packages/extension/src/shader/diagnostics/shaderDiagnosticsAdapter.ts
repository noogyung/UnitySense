import * as vscode from 'vscode';
import {
  runShaderDiagnosticPipeline,
  type UnresolvedIncludeEntry,
} from '../../../../unity-core/src/shader/diagnostics/shaderDiagnosticEngine.ts';
import type {
  PureDiagnostic,
  PureDiagnosticSeverity,
  ReachableWalkResult,
} from '../../../../unity-core/src/shader/diagnostics/types.ts';
import type { IncludeDependencyGraph } from '../../../../unity-core/src/shader/indexer/hlslIncludeGraph.ts';

export interface UnifiedShaderDiagnosticsResult {
  readonly includeDiags: vscode.Diagnostic[];
  readonly semanticDiags: vscode.Diagnostic[];
  readonly unityLogDiags: vscode.Diagnostic[];
  readonly diagnostics: vscode.Diagnostic[];
  readonly unresolvedIncludes: UnresolvedIncludeEntry[];
  readonly reachableFileCount: number;
}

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
  const result = new vscode.Diagnostic(
    new vscode.Range(diag.line, diag.startCol, endLine, diag.endCol),
    diag.message,
    mapSeverity(diag.severity),
  );
  if (diag.code) {
    result.code = diag.code;
  }
  return result;
}

export function collectUnifiedShaderDiagnostics(
  doc: vscode.TextDocument,
  shaderGraph: IncludeDependencyGraph,
  unityShaderLogProvider?: { getDiagnosticsForDocument(doc: vscode.TextDocument): vscode.Diagnostic[] },
): UnifiedShaderDiagnosticsResult {
  const pipeline = runShaderDiagnosticPipeline({
    uri: doc.uri.toString(),
    text: doc.getText(),
    graph: shaderGraph,
  });

  const includeDiags = pipeline.includeDiags.map(toVscodeDiagnostic);
  const semanticDiags = pipeline.semanticDiags.map(toVscodeDiagnostic);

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
    unresolvedIncludes: pipeline.unresolvedIncludes,
    reachableFileCount: pipeline.reachableFileCount,
  };
}

export function collectComputeAndShaderLabDiagnostics(
  doc: vscode.TextDocument,
  shaderGraph: IncludeDependencyGraph,
  precomputedWalk?: ReachableWalkResult,
): vscode.Diagnostic[] {
  const pipeline = runShaderDiagnosticPipeline({
    uri: doc.uri.toString(),
    text: doc.getText(),
    graph: shaderGraph,
    precomputedWalk,
  });
  return pipeline.semanticDiags.map(toVscodeDiagnostic);
}
