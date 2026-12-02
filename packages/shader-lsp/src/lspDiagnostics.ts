import {
  DiagnosticSeverity,
  type Diagnostic,
} from 'vscode-languageserver/node.js';
import type { UnityProjectContext } from '../../unity-core/src/contracts/index.ts';
import { validateHlslCalls } from '../../unity-core/src/shader/diagnostics/hlslCallValidator.ts';
import {
  validateHlslStructuralSyntax,
  validatePragmaEntryPoints,
  validateProgramAndBraceBalance,
} from '../../unity-core/src/shader/diagnostics/hlslSyntaxValidator.ts';
import {
  validateShaderLabPropertiesSyntax,
  validateShaderLabPropertyUsage,
} from '../../unity-core/src/shader/diagnostics/propertiesValidator.ts';
import { validateShaderLabRenderStates } from '../../unity-core/src/shader/diagnostics/renderStateValidator.ts';
import {
  isBuiltInUnityCginc,
  stripCommentsAndStringsByLine,
} from '../../unity-core/src/shader/diagnostics/shaderTextUtils.ts';
import type {
  PureDiagnostic,
  PureDiagnosticSeverity,
  ReachableSymbol,
  ShaderDiagnosticContext,
  ShaderDiagnosticRule,
} from '../../unity-core/src/shader/diagnostics/types.ts';
import type { IncludeDependencyGraph } from '../../unity-core/src/shader/indexer/hlslIncludeGraph.ts';
import { extractVirtualHlslDocument } from '../../unity-core/src/shader/parser/shaderLabVirtualDoc.ts';
import { normalizePathKey } from '../../unity-core/src/vfs/virtualPathResolver.ts';

const LSP_DIAGNOSTIC_SOURCE = 'unitysense-shader-lsp';

const SHADER_DIAGNOSTIC_RULES: readonly ShaderDiagnosticRule[] = [
  { id: 'pragma-entry-points', validate: validatePragmaEntryPoints },
  { id: 'program-and-brace-balance', validate: validateProgramAndBraceBalance },
  { id: 'shaderlab-property-usage', validate: validateShaderLabPropertyUsage },
  { id: 'shaderlab-properties-syntax', validate: validateShaderLabPropertiesSyntax },
  { id: 'shaderlab-render-states', validate: validateShaderLabRenderStates },
  { id: 'hlsl-structural-syntax', validate: validateHlslStructuralSyntax },
  { id: 'hlsl-calls', validate: validateHlslCalls },
];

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
  return {
    severity: mapSeverity(diag.severity),
    range: {
      start: { line: diag.line, character: diag.startCol },
      end: { line: endLine, character: diag.endCol },
    },
    source: LSP_DIAGNOSTIC_SOURCE,
    message: diag.message,
  };
}

export function collectLspShaderDiagnostics(
  uri: string,
  text: string,
  graph: IncludeDependencyGraph,
  context: UnityProjectContext | null = null,
): Diagnostic[] {
  graph.setOpenDocumentContent(uri, text);
  const walk = graph.collectReachableFiles(uri);
  const docKey = normalizePathKey(uri);
  const hasCgIncludes = Boolean(
    context?.cgIncludesPath ?? graph.getResolver().getContext().cgIncludesPath,
  );

  const unresolvedIncludes = walk.unresolvedIncludes.filter((u) => {
    if (u.fromUri !== uri && normalizePathKey(u.fromFile) !== docKey) return false;
    if (!hasCgIncludes && isBuiltInUnityCginc(u.includePath)) return false;
    return true;
  });

  const includeDiags: Diagnostic[] = unresolvedIncludes.map((u) => ({
    severity: DiagnosticSeverity.Error,
    range: {
      start: { line: u.line, character: u.startCol },
      end: { line: u.line, character: u.endCol },
    },
    source: LSP_DIAGNOSTIC_SOURCE,
    code: 'UB-SHADER-001',
    message: `[UnitySense] 해석할 수 없는 유니티 셰이더 include 경로입니다: "${u.includePath}"`,
  }));

  let semanticDiags: Diagnostic[] = [];
  try {
    const filePath = graph.normalizeFilePath(uri);
    const virtualDoc = extractVirtualHlslDocument(text, filePath);
    const currentFile = walk.files[0];
    const currentBlocks = currentFile?.blocks ?? virtualDoc.blocks;

    const reachableSymbolMap = new Map<string, ReachableSymbol[]>();
    for (const rf of walk.files) {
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

    const ctx: ShaderDiagnosticContext = {
      text,
      lines,
      strippedLines,
      docUriStr: uri,
      docKey,
      filePath,
      virtualDoc,
      reachableWalk: walk,
      currentFile,
      currentBlocks,
      reachableSymbolMap,
      hlslRanges,
      hasAllIncludesResolved: unresolvedIncludes.length === 0,
      shaderGraph: graph,
    };

    const pureDiags: PureDiagnostic[] = [];
    for (const rule of SHADER_DIAGNOSTIC_RULES) {
      pureDiags.push(...rule.validate(ctx));
    }
    semanticDiags = pureDiags.map(toLspDiagnostic);
  } catch {
    semanticDiags = [];
  }

  return [...includeDiags, ...semanticDiags];
}
