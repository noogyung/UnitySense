import type { CSharpInactiveRange } from './csharpPreprocessorEvaluator.ts';

export interface SemanticTokensLegendLike {
  readonly tokenTypes?: readonly string[];
}

export interface SemanticTokensLike {
  readonly data?: ArrayLike<number>;
}

/**
 * Extracts merged inactive line ranges from Roslyn's delta-encoded semantic tokens
 * (`excludedCode` token type). Returns `null` when `excludedCode` is unavailable.
 */
export function extractRoslynExcludedCodeRanges(
  legend: SemanticTokensLegendLike | undefined,
  tokens: SemanticTokensLike | undefined,
): CSharpInactiveRange[] | null {
  const excludedIdx = legend?.tokenTypes?.indexOf('excludedCode') ?? -1;
  if (excludedIdx < 0 || !tokens?.data || tokens.data.length < 5) {
    return null;
  }

  const excludedLines = new Set<number>();
  const data = tokens.data;
  let line = 0;
  for (let i = 0; i + 4 < data.length; i += 5) {
    line += data[i];
    if (data[i + 3] === excludedIdx) {
      excludedLines.add(line);
    }
  }

  if (excludedLines.size === 0) return [];
  const sorted = Array.from(excludedLines).sort((a, b) => a - b);
  const ranges: CSharpInactiveRange[] = [];
  let startLine = sorted[0];
  let endLine = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const ln = sorted[i];
    if (ln <= endLine + 1) {
      endLine = ln;
    } else {
      ranges.push({ startLine, endLine });
      startLine = ln;
      endLine = ln;
    }
  }
  ranges.push({ startLine, endLine });
  return ranges;
}
