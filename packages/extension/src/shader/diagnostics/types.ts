import type { IncludeDependencyGraph } from '../../../../shader-lsp/src/indexer/hlslIncludeGraph.ts';
import type { ParsedHlslFile } from '../../../../shader-lsp/src/indexer/hlslSymbolTable.ts';
import type { extractVirtualHlslDocument } from '../../../../shader-lsp/src/parser/shaderLabVirtualDoc.ts';

export type VirtualHlslDoc = ReturnType<typeof extractVirtualHlslDocument>;
export type ShaderProgramBlock = VirtualHlslDoc['blocks'][number];

export type PureDiagnosticSeverity = 'error' | 'warning' | 'info' | 'hint';

export interface PureDiagnostic {
  readonly line: number;
  readonly startCol: number;
  readonly endCol: number;
  readonly endLine?: number;
  readonly message: string;
  readonly severity: PureDiagnosticSeverity;
}

export type ReachableWalkResult = ReturnType<IncludeDependencyGraph['collectReachableFiles']>;
export type ReachableSymbol = ReachableWalkResult['files'][number]['symbols'][number];

export interface ShaderDiagnosticContext {
  readonly text: string;
  readonly lines: readonly string[];
  readonly strippedLines: readonly string[];
  readonly docUriStr: string;
  readonly docKey: string;
  readonly filePath: string;
  readonly virtualDoc: VirtualHlslDoc;
  readonly reachableWalk: ReachableWalkResult;
  readonly currentFile: ParsedHlslFile | undefined;
  readonly currentBlocks: readonly ShaderProgramBlock[];
  readonly reachableSymbolMap: ReadonlyMap<string, readonly ReachableSymbol[]>;
  readonly hlslRanges: ReadonlyArray<{ readonly start: number; readonly end: number }>;
  readonly hasAllIncludesResolved: boolean;
  readonly shaderGraph: IncludeDependencyGraph;
}

export interface ShaderDiagnosticRule {
  readonly id: string;
  validate(ctx: ShaderDiagnosticContext): PureDiagnostic[];
}
