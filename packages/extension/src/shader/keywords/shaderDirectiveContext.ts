import { parsePragmaDirectiveLine } from './shaderKeywordParser.ts';

export interface PreprocessorKeywordContext {
  isPreprocessorKeywordLine: boolean;
  keywords: string[];
  wordToken: {
    text: string;
    startCol: number;
    endCol: number;
  };
}

const PREPROCESSOR_CONDITION_IGNORED_TOKENS = new Set(['defined', 'true', 'false']);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Extract preprocessor directive keywords at a given 0-based line/character position,
 * ordered by relevance to the cursor token.
 */
export function extractPreprocessorDirectiveKeywordsAtPosition(
  documentText: string,
  position: { line: number; character: number },
): PreprocessorKeywordContext {
  const lines = documentText.split(/\r?\n/);
  const fallback: PreprocessorKeywordContext = {
    isPreprocessorKeywordLine: false,
    keywords: [],
    wordToken: {
      text: '',
      startCol: position.character,
      endCol: position.character,
    },
  };

  if (position.line < 0 || position.line >= lines.length) {
    return fallback;
  }

  const physicalLine = lines[position.line] ?? '';
  let wordToken = fallback.wordToken;
  const wordRe = /[A-Za-z0-9_]+/g;
  let wordMatch: RegExpExecArray | null;
  while ((wordMatch = wordRe.exec(physicalLine)) !== null) {
    const start = wordMatch.index;
    const end = start + wordMatch[0].length;
    if (start <= position.character && position.character <= end) {
      wordToken = { text: wordMatch[0], startCol: start, endCol: end };
      break;
    }
  }

  let startLine = position.line;
  while (startLine > 0) {
    const prevStripped = lines[startLine - 1].replace(/\/\/.*$/, '').trimEnd();
    if (!prevStripped.endsWith('\\')) {
      break;
    }
    startLine -= 1;
  }

  let endLine = position.line;
  while (endLine + 1 < lines.length) {
    const currStripped = lines[endLine].replace(/\/\/.*$/, '').trimEnd();
    if (!currStripped.endsWith('\\')) {
      break;
    }
    endLine += 1;
  }

  const logicalParts: string[] = [];
  for (let i = startLine; i <= endLine; i++) {
    let part = lines[i].replace(/\/\/.*$/, '').trimEnd();
    if (part.endsWith('\\')) {
      part = part.slice(0, -1).trimEnd();
    }
    logicalParts.push(part.trim());
  }
  const joined = logicalParts.join(' ').trim();
  if (!joined.startsWith('#')) {
    return { isPreprocessorKeywordLine: false, keywords: [], wordToken };
  }

  const extractedSet = new Set<string>();
  const condMatch = /^#\s*(?:if|elif|ifdef|ifndef)\b(.*)$/.exec(joined);
  if (condMatch) {
    const condExpr = condMatch[1].replace(/\/\*.*?\*\//g, ' ');
    const identMatches = condExpr.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
    for (const ident of identMatches) {
      if (!PREPROCESSOR_CONDITION_IGNORED_TOKENS.has(ident)) {
        extractedSet.add(ident);
      }
    }
  } else if (/^#\s*pragma\b/.test(joined)) {
    const pragma = parsePragmaDirectiveLine(joined, startLine);
    if (pragma) {
      for (const kw of pragma.keywords) {
        if (!/^_+$/.test(kw)) {
          extractedSet.add(kw);
        }
      }
    }
  }

  const extractedKeywords = Array.from(extractedSet);
  if (extractedKeywords.length === 0) {
    return { isPreprocessorKeywordLine: false, keywords: [], wordToken };
  }

  const ordered: string[] = [];
  const added = new Set<string>();
  const pushKw = (kw: string) => {
    if (!added.has(kw)) {
      added.add(kw);
      ordered.push(kw);
    }
  };

  if (wordToken.text && extractedSet.has(wordToken.text)) {
    pushKw(wordToken.text);
  }

  const physicalCode = physicalLine.replace(/\/\/.*$/, '');
  const sameLineDistances: Array<{ kw: string; dist: number }> = [];
  for (const kw of extractedKeywords) {
    if (added.has(kw)) continue;
    const kwRe = new RegExp(`\\b${escapeRegExp(kw)}\\b`, 'g');
    let m: RegExpExecArray | null;
    let bestDist = Number.POSITIVE_INFINITY;
    while ((m = kwRe.exec(physicalCode)) !== null) {
      const s = m.index;
      const e = s + kw.length;
      const dist =
        position.character >= s && position.character <= e
          ? 0
          : Math.min(Math.abs(position.character - s), Math.abs(position.character - e));
      if (dist < bestDist) {
        bestDist = dist;
      }
    }
    if (Number.isFinite(bestDist)) {
      sameLineDistances.push({ kw, dist: bestDist });
    }
  }
  sameLineDistances.sort((a, b) => a.dist - b.dist);
  for (const entry of sameLineDistances) {
    pushKw(entry.kw);
  }

  for (const kw of extractedKeywords) {
    pushKw(kw);
  }

  return {
    isPreprocessorKeywordLine: true,
    keywords: ordered,
    wordToken,
  };
}
