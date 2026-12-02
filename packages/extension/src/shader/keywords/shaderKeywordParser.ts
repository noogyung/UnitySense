import { blankShaderCommentsPreservingLayout } from '../../../../shader-lsp/src/parser/shaderLabVirtualDoc.ts';

export {
  evaluateInactivePreprocessorRanges,
  type InactivePreprocessorRange,
} from './shaderPreprocessorEvaluator.ts';
export {
  extractPreprocessorDirectiveKeywordsAtPosition,
  type PreprocessorKeywordContext,
} from './shaderDirectiveContext.ts';

export interface PragmaDirectiveInfo {
  line: number;
  kind: 'multi_compile' | 'shader_feature';
  keywords: string[];
  variantFactor: number;
}

export interface ShaderBlockVariantSummary {
  anchorLine: number;
  pragmas: PragmaDirectiveInfo[];
  variantCount: number;
}

export interface ShaderVariantAnalysis {
  blocks: ShaderBlockVariantSummary[];
  totalVariants: number;
  allKeywords: string[];
}

export type ResolveIncludeTextResult = string | { text: string; resolvedPath?: string } | undefined;
export type ResolveIncludeTextFn = (includePath: string, fromUri?: string) => ResolveIncludeTextResult;

export interface AnalyzeShaderVariantsOptions {
  resolveIncludeText?: ResolveIncludeTextFn;
}

const SPECIAL_PRAGMA_SHORTCUTS: Record<string, string[]> = {
  multi_compile_fog: ['_', 'FOG_EXP2'],
  multi_compile_instancing: ['_', 'INSTANCING_ON'],
  multi_compile_fwdbase: ['_', 'DIRECTIONAL', 'LIGHTMAP_ON'],
  multi_compile_fwdbase_fullshadows: ['_', 'DIRECTIONAL', 'LIGHTMAP_ON', 'SHADOWS_SCREEN'],
  multi_compile_fwdadd: ['_', 'POINT', 'SPOT'],
  multi_compile_shadowcaster: ['_', 'SHADOWS_DEPTH'],
};

/**
 * Parse a single `#pragma multi_compile*` or `#pragma shader_feature*` line.
 */
export function parsePragmaDirectiveLine(rawLine: string, lineNumber: number): PragmaDirectiveInfo | null {
  const withoutComment = rawLine.replace(/\/\/.*$/, '').trim();
  if (!withoutComment.startsWith('#pragma')) {
    return null;
  }

  const tokens = withoutComment.split(/\s+/);
  if (tokens.length < 2) {
    return null;
  }

  const directive = tokens[1];
  if (directive in SPECIAL_PRAGMA_SHORTCUTS) {
    const kws = SPECIAL_PRAGMA_SHORTCUTS[directive];
    return {
      line: lineNumber,
      kind: 'multi_compile',
      keywords: kws,
      variantFactor: kws.length,
    };
  }

  let kind: 'multi_compile' | 'shader_feature' | null = null;
  if (/^multi_compile(?:_local)?(?:_vertex|_fragment|_hull|_domain|_geometry|_raytracing)*$/.test(directive)) {
    kind = 'multi_compile';
  } else if (
    /^shader_feature(?:_local)?(?:_vertex|_fragment|_hull|_domain|_geometry|_raytracing)*$/.test(directive) ||
    /^dynamic_branch(?:_local)?(?:_vertex|_fragment|_hull|_domain|_geometry|_raytracing)*$/.test(directive)
  ) {
    kind = 'shader_feature';
  }

  if (!kind) {
    return null;
  }

  const rawKeywords = tokens.slice(2).filter(Boolean);
  if (rawKeywords.length === 0) {
    return null;
  }

  const keywords =
    kind === 'shader_feature' && rawKeywords.length === 1 && !/^_+$/.test(rawKeywords[0])
      ? ['_', rawKeywords[0]]
      : rawKeywords;

  return {
    line: lineNumber,
    kind,
    keywords,
    variantFactor: Math.max(1, keywords.length),
  };
}

function normalizeResolvedInclude(res: ResolveIncludeTextResult): { text: string; resolvedPath?: string } | null {
  if (!res) return null;
  if (typeof res === 'string') return { text: res };
  if (typeof res.text === 'string') return { text: res.text, resolvedPath: res.resolvedPath };
  return null;
}

function collectIncludeWithPragmas(
  text: string,
  resolveIncludeText: ResolveIncludeTextFn,
  fromUri: string | undefined,
  anchorLine: number,
  visited: Set<string>,
  out: PragmaDirectiveInfo[],
): void {
  const cleanText = blankShaderCommentsPreservingLayout(text);
  const lines = cleanText.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const incMatch = /^\s*#include_with_pragmas\s+"([^"]+)"/.exec(trimmed);
    if (incMatch) {
      const incPath = incMatch[1];
      if (!visited.has(incPath)) {
        visited.add(incPath);
        const incResolved = normalizeResolvedInclude(resolveIncludeText(incPath, fromUri));
        if (incResolved) {
          const nextFrom = incResolved.resolvedPath ?? incPath;
          visited.add(nextFrom);
          collectIncludeWithPragmas(
            incResolved.text,
            resolveIncludeText,
            nextFrom,
            anchorLine,
            visited,
            out,
          );
        }
      }
      continue;
    }
    const pragma = parsePragmaDirectiveLine(line, anchorLine);
    if (pragma) {
      out.push(pragma);
    }
  }
}

/**
 * Analyze shader `#pragma` variant blocks and total keyword combinations.
 */
export function analyzeShaderVariants(
  text: string,
  options?: AnalyzeShaderVariantsOptions,
): ShaderVariantAnalysis {
  const cleanText = blankShaderCommentsPreservingLayout(text);
  const lines = cleanText.split(/\r?\n/);
  const rootIncludePragmas: PragmaDirectiveInfo[] = [];
  const rootVisitedIncludes = new Set<string>();
  let subShaderIncludePragmas: PragmaDirectiveInfo[] = [];
  let subShaderVisitedIncludes = new Set<string>();

  const programBlocks: Array<{
    anchorLine: number;
    inheritedPragmas: PragmaDirectiveInfo[];
    pragmas: PragmaDirectiveInfo[];
  }> = [];
  const standalonePragmas: PragmaDirectiveInfo[] = [];

  let braceDepth = 0;
  let inInclude = false;
  let includeIsRootLevel = true;
  let inProgram = false;
  let passVisitedIncludes = new Set<string>();
  let currentProgram: {
    anchorLine: number;
    inheritedPragmas: PragmaDirectiveInfo[];
    pragmas: PragmaDirectiveInfo[];
  } | null = null;

  const pushPragmas = (pragmas: PragmaDirectiveInfo[]) => {
    for (const pragma of pragmas) {
      if (inInclude) {
        if (includeIsRootLevel) {
          rootIncludePragmas.push(pragma);
        } else {
          subShaderIncludePragmas.push(pragma);
        }
      } else if (inProgram && currentProgram) {
        currentProgram.pragmas.push(pragma);
      } else {
        standalonePragmas.push(pragma);
      }
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;

    if (/^(HLSLINCLUDE|CGINCLUDE)\b/.test(trimmed)) {
      inInclude = true;
      includeIsRootLevel = braceDepth <= 1;
      continue;
    }
    if (/^(ENDHLSL|ENDCG)\b/.test(trimmed)) {
      inInclude = false;
      if (inProgram && currentProgram) {
        programBlocks.push(currentProgram);
      }
      inProgram = false;
      currentProgram = null;
      continue;
    }
    if (/^(HLSLPROGRAM|CGPROGRAM)\b/.test(trimmed)) {
      inProgram = true;
      passVisitedIncludes = new Set([...rootVisitedIncludes, ...subShaderVisitedIncludes]);
      currentProgram = {
        anchorLine: i,
        inheritedPragmas: [...rootIncludePragmas, ...subShaderIncludePragmas],
        pragmas: [],
      };
      continue;
    }

    if (!inInclude && !inProgram) {
      let inStr = false;
      for (let c = 0; c < trimmed.length; c++) {
        const ch = trimmed[c];
        if (inStr) {
          if (ch === '\\') c++;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === '{') braceDepth++;
        else if (ch === '}') {
          braceDepth = Math.max(0, braceDepth - 1);
          if (braceDepth <= 1) {
            subShaderIncludePragmas = [];
            subShaderVisitedIncludes = new Set<string>();
          }
        }
      }
    }

    const incWithPragmasMatch = /^\s*#include_with_pragmas\s+"([^"]+)"/.exec(trimmed);
    if (incWithPragmasMatch && options?.resolveIncludeText) {
      const incPath = incWithPragmasMatch[1];
      const activeVisited = inInclude
        ? (includeIsRootLevel ? rootVisitedIncludes : subShaderVisitedIncludes)
        : passVisitedIncludes;
      if (!activeVisited.has(incPath)) {
        activeVisited.add(incPath);
        const incResolved = normalizeResolvedInclude(options.resolveIncludeText(incPath));
        if (incResolved) {
          const nextFrom = incResolved.resolvedPath ?? incPath;
          activeVisited.add(nextFrom);
          const collected: PragmaDirectiveInfo[] = [];
          collectIncludeWithPragmas(
            incResolved.text,
            options.resolveIncludeText,
            nextFrom,
            i,
            activeVisited,
            collected,
          );
          pushPragmas(collected);
        }
      }
      continue;
    }

    const pragma = parsePragmaDirectiveLine(lines[i], i);
    if (!pragma) continue;
    pushPragmas([pragma]);
  }

  if (inProgram && currentProgram) {
    programBlocks.push(currentProgram);
  }

  const blocks: ShaderBlockVariantSummary[] = [];
  if (programBlocks.length > 0) {
    for (const blk of programBlocks) {
      const combined = [...blk.inheritedPragmas, ...blk.pragmas];
      const variantCount = combined.reduce((acc, p) => acc * p.variantFactor, 1);
      blocks.push({
        anchorLine: blk.anchorLine,
        pragmas: combined,
        variantCount,
      });
    }
  } else if (standalonePragmas.length > 0 || rootIncludePragmas.length > 0 || subShaderIncludePragmas.length > 0) {
    const combined = [...rootIncludePragmas, ...subShaderIncludePragmas, ...standalonePragmas];
    const variantCount = combined.reduce((acc, p) => acc * p.variantFactor, 1);
    blocks.push({
      anchorLine: combined[0].line,
      pragmas: combined,
      variantCount,
    });
  }

  const keywordSet = new Set<string>();
  for (const blk of blocks) {
    for (const p of blk.pragmas) {
      for (const kw of p.keywords) {
        if (!/^_+$/.test(kw)) {
          keywordSet.add(kw);
        }
      }
    }
  }

  const totalVariants =
    blocks.length > 0 ? blocks.reduce((acc, blk) => acc + blk.variantCount, 0) : 0;

  return {
    blocks,
    totalVariants,
    allKeywords: Array.from(keywordSet),
  };
}
