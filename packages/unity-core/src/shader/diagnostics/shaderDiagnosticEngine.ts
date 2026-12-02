import type { UnityProjectContext } from '../../contracts/index.ts';
import { normalizePathKey } from '../../vfs/virtualPathResolver.ts';
import type { IncludeDependencyGraph } from '../indexer/hlslIncludeGraph.ts';
import { extractVirtualHlslDocument } from '../parser/shaderLabVirtualDoc.ts';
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
  ReachableSymbol,
  ReachableWalkResult,
  ShaderDiagnosticContext,
  ShaderDiagnosticRule,
} from './types.ts';

export const DEFAULT_SHADER_DIAGNOSTIC_RULES: readonly ShaderDiagnosticRule[] = [
  { id: 'pragma-entry-points', validate: validatePragmaEntryPoints },
  { id: 'program-and-brace-balance', validate: validateProgramAndBraceBalance },
  { id: 'shaderlab-property-usage', validate: validateShaderLabPropertyUsage },
  { id: 'shaderlab-properties-syntax', validate: validateShaderLabPropertiesSyntax },
  { id: 'shaderlab-render-states', validate: validateShaderLabRenderStates },
  { id: 'hlsl-structural-syntax', validate: validateHlslStructuralSyntax },
  { id: 'hlsl-calls', validate: validateHlslCalls },
];

export interface UnresolvedIncludeEntry {
  readonly fromUri: string;
  readonly fromFile: string;
  readonly includePath: string;
  readonly line: number;
  readonly startCol: number;
  readonly endCol: number;
}

export interface ShaderDiagnosticPipelineParams {
  readonly uri: string;
  readonly text: string;
  readonly graph: IncludeDependencyGraph;
  readonly context?: UnityProjectContext | null;
  readonly precomputedWalk?: ReachableWalkResult;
  readonly rules?: readonly ShaderDiagnosticRule[];
}

export interface ShaderDiagnosticPipelineResult {
  readonly unresolvedIncludes: UnresolvedIncludeEntry[];
  readonly includeDiags: PureDiagnostic[];
  readonly semanticDiags: PureDiagnostic[];
  readonly reachableFileCount: number;
}

function buildReachableSymbolMap(walk: ReachableWalkResult): Map<string, ReachableSymbol[]> {
  const map = new Map<string, ReachableSymbol[]>();
  for (const rf of walk.files) {
    for (const sym of rf.symbols) {
      let arr = map.get(sym.name);
      if (!arr) {
        arr = [];
        map.set(sym.name, arr);
      }
      arr.push(sym);
    }
  }
  return map;
}

export function runShaderDiagnosticPipeline(
  params: ShaderDiagnosticPipelineParams,
): ShaderDiagnosticPipelineResult {
  const { uri, text, graph, context, precomputedWalk } = params;
  const rules = params.rules ?? DEFAULT_SHADER_DIAGNOSTIC_RULES;

  graph.setOpenDocumentContent(uri, text);
  const walk = precomputedWalk ?? graph.collectReachableFiles(uri);
  const docKey = normalizePathKey(uri);
  const hasCgIncludes = Boolean(
    context?.cgIncludesPath ?? graph.getResolver().getContext().cgIncludesPath,
  );

  const unresolvedIncludes: UnresolvedIncludeEntry[] = walk.unresolvedIncludes.filter((u) => {
    if (u.fromUri !== uri && normalizePathKey(u.fromFile) !== docKey) return false;
    if (!hasCgIncludes && isBuiltInUnityCginc(u.includePath)) return false;
    return true;
  });

  const includeDiags: PureDiagnostic[] = unresolvedIncludes.map((u) => ({
    line: u.line,
    startCol: u.startCol,
    endCol: u.endCol,
    code: 'UB-SHADER-001',
    severity: 'error',
    message: `[UnitySense] 해석할 수 없는 유니티 셰이더 include 경로입니다: "${u.includePath}"`,
  }));

  let semanticDiags: PureDiagnostic[] = [];
  try {
    const filePath = graph.normalizeFilePath(uri);
    const virtualDoc = extractVirtualHlslDocument(text, filePath);
    const currentFile = walk.files[0];
    const currentBlocks = currentFile?.blocks ?? virtualDoc.blocks;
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
      reachableSymbolMap: buildReachableSymbolMap(walk),
      hlslRanges,
      hasAllIncludesResolved: unresolvedIncludes.length === 0,
      shaderGraph: graph,
    };

    const collected: PureDiagnostic[] = [];
    for (const rule of rules) {
      collected.push(...rule.validate(ctx));
    }
    semanticDiags = collected;
  } catch {
    semanticDiags = [];
  }

  return {
    unresolvedIncludes,
    includeDiags,
    semanticDiags,
    reachableFileCount: walk.files.length,
  };
}
