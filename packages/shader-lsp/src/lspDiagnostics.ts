import {
  DiagnosticSeverity,
  type Diagnostic,
} from 'vscode-languageserver/node.js';
import type { UnityProjectContext } from '../../unity-core/src/contracts/index.ts';
import { runShaderDiagnosticPipeline } from '../../unity-core/src/shader/diagnostics/shaderDiagnosticEngine.ts';
import type {
  PureDiagnostic,
  PureDiagnosticSeverity,
} from '../../unity-core/src/shader/diagnostics/types.ts';
import type { IncludeDependencyGraph } from '../../unity-core/src/shader/indexer/hlslIncludeGraph.ts';

const LSP_DIAGNOSTIC_SOURCE = 'unitysense-shader-lsp';

function mapSeverity(severity: PureDiagnosticSeverity): DiagnosticSeverity {
  switch (severity) {
    case 'error':
      return DiagnosticSeverity.Error;
    case 'warning':
      return DiagnosticSeverity.Warning;
    case 'info':
      return DiagnosticSeverity.Information;
    case 'hint':
      return DiagnosticSeverity.Hint;
  }
}

function toLspDiagnostic(diag: PureDiagnostic): Diagnostic {
  const endLine = diag.endLine ?? diag.line;
  const result: Diagnostic = {
    severity: mapSeverity(diag.severity),
    range: {
      start: { line: diag.line, character: diag.startCol },
      end: { line: endLine, character: diag.endCol },
    },
    source: LSP_DIAGNOSTIC_SOURCE,
    message: diag.message,
  };
  if (diag.code) {
    result.code = diag.code;
  }
  return result;
}

export function collectLspShaderDiagnostics(
  uri: string,
  text: string,
  graph: IncludeDependencyGraph,
  context: UnityProjectContext | null = null,
): Diagnostic[] {
  const res = runShaderDiagnosticPipeline({ uri, text, graph, context });
  return [...res.includeDiags, ...res.semanticDiags].map(toLspDiagnostic);
}
