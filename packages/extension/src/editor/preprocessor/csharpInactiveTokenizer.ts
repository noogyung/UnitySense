import type { CSharpInactiveRange } from './csharpPreprocessorEvaluator.ts';

export type CSharpInactiveTokenKind =
  | 'comment'
  | 'string'
  | 'number'
  | 'keyword'
  | 'method'
  | 'type'
  | 'member'
  | 'identifier'
  | 'punctuation';

export interface InactiveTokenSpan {
  line: number;
  start: number;
  end: number;
}

const INACTIVE_TOKEN_COLORS_DARK: Record<CSharpInactiveTokenKind, string> = {
  comment: '#85C46C',
  string: '#C9A26D',
  number: '#ED94C0',
  keyword: '#6C95EB',
  method: '#3ACC9B',
  type: '#C191FF',
  member: '#65C3CC',
  identifier: '#D0D0D0',
  punctuation: '#BDBDBD',
};

export function getInactiveTokenColors(themeKind?: number): Record<CSharpInactiveTokenKind, string> | null {
  // vscode.ColorThemeKind: Light = 1, Dark = 2, HighContrast = 3, HighContrastLight = 4
  if (themeKind === 1 || themeKind === 4) {
    return null;
  }
  return INACTIVE_TOKEN_COLORS_DARK;
}

const CSHARP_DECORATOR_KEYWORDS = new Set([
  'abstract', 'as', 'async', 'await', 'base', 'bool', 'break', 'byte', 'case', 'catch',
  'char', 'checked', 'class', 'const', 'continue', 'decimal', 'default', 'delegate', 'do',
  'double', 'else', 'enum', 'event', 'explicit', 'extern', 'false', 'finally', 'fixed',
  'float', 'for', 'foreach', 'goto', 'if', 'implicit', 'in', 'int', 'interface', 'internal',
  'is', 'lock', 'long', 'namespace', 'new', 'null', 'object', 'operator', 'out', 'override',
  'params', 'private', 'protected', 'public', 'readonly', 'record', 'ref', 'return', 'sbyte',
  'sealed', 'short', 'sizeof', 'stackalloc', 'static', 'string', 'struct', 'switch', 'this',
  'throw', 'true', 'try', 'typeof', 'uint', 'ulong', 'unchecked', 'unsafe', 'ushort', 'using',
  'var', 'virtual', 'void', 'volatile', 'while', 'yield', 'get', 'set', 'init', 'add', 'remove',
]);

function isLineInactive(lineIdx: number, ranges: readonly CSharpInactiveRange[]): boolean {
  for (const r of ranges) {
    if (lineIdx >= r.startLine && lineIdx <= r.endLine) return true;
  }
  return false;
}

function isFollowedByInvocation(line: string, afterIdx: number): boolean {
  let j = afterIdx;
  while (j < line.length && /\s/.test(line[j])) j++;
  if (line[j] === '(') return true;
  if (line[j] === '<') {
    let depth = 1;
    j++;
    while (j < line.length && depth > 0) {
      if (line[j] === '<') depth++;
      else if (line[j] === '>') depth--;
      j++;
    }
    if (depth === 0) {
      while (j < line.length && /\s/.test(line[j])) j++;
      if (line[j] === '(') return true;
    }
  }
  return false;
}

function isPrecededByDot(line: string, beforeIdx: number): boolean {
  let j = beforeIdx - 1;
  while (j >= 0 && /\s/.test(line[j])) j--;
  return j >= 0 && line[j] === '.';
}

export function tokenizeInactiveCSharpLines(
  lines: readonly string[],
  inactiveRanges: readonly CSharpInactiveRange[],
): Record<CSharpInactiveTokenKind, InactiveTokenSpan[]> {
  const result: Record<CSharpInactiveTokenKind, InactiveTokenSpan[]> = {
    comment: [],
    string: [],
    number: [],
    keyword: [],
    method: [],
    type: [],
    member: [],
    identifier: [],
    punctuation: [],
  };
  if (inactiveRanges.length === 0) return result;

  let inBlockComment = false;
  let inVerbatimString = false;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx] ?? '';
    const activeLine = isLineInactive(lineIdx, inactiveRanges);
    const emit = (kind: CSharpInactiveTokenKind, start: number, end: number): void => {
      if (activeLine && end > start) {
        result[kind].push({ line: lineIdx, start, end });
      }
    };

    let i = 0;
    while (i < line.length) {
      if (inBlockComment) {
        const start = i;
        const closeIdx = line.indexOf('*/', i);
        if (closeIdx >= 0) {
          i = closeIdx + 2;
          inBlockComment = false;
          emit('comment', start, i);
        } else {
          i = line.length;
          emit('comment', start, i);
        }
        continue;
      }

      if (inVerbatimString) {
        const start = i;
        while (i < line.length) {
          if (line[i] === '"') {
            if (line[i + 1] === '"') {
              i += 2;
              continue;
            }
            i++;
            inVerbatimString = false;
            break;
          }
          i++;
        }
        emit('string', start, i);
        continue;
      }

      const ch = line[i];
      if (/\s/.test(ch)) {
        i++;
        continue;
      }

      if (ch === '/' && line[i + 1] === '/') {
        emit('comment', i, line.length);
        break;
      }

      if (ch === '/' && line[i + 1] === '*') {
        const start = i;
        const closeIdx = line.indexOf('*/', i + 2);
        if (closeIdx >= 0) {
          i = closeIdx + 2;
          emit('comment', start, i);
        } else {
          i = line.length;
          inBlockComment = true;
          emit('comment', start, i);
        }
        continue;
      }

      // Verbatim strings: @"...", $@"...", @$"..."
      if (
        (ch === '@' && line[i + 1] === '"') ||
        ((ch === '$' && line[i + 1] === '@' || ch === '@' && line[i + 1] === '$') && line[i + 2] === '"')
      ) {
        const start = i;
        i += ch === '@' && line[i + 1] === '"' ? 2 : 3;
        inVerbatimString = true;
        while (i < line.length) {
          if (line[i] === '"') {
            if (line[i + 1] === '"') {
              i += 2;
              continue;
            }
            i++;
            inVerbatimString = false;
            break;
          }
          i++;
        }
        emit('string', start, i);
        continue;
      }

      // Regular or interpolated string: "..." or $"..."
      if (ch === '"' || (ch === '$' && line[i + 1] === '"')) {
        const start = i;
        i += ch === '$' ? 2 : 1;
        while (i < line.length) {
          if (line[i] === '\\' && i + 1 < line.length) {
            i += 2;
            continue;
          }
          if (line[i] === '"') {
            i++;
            break;
          }
          i++;
        }
        emit('string', start, i);
        continue;
      }

      // Char literal: '...'
      if (ch === "'") {
        const start = i;
        i++;
        while (i < line.length) {
          if (line[i] === '\\' && i + 1 < line.length) {
            i += 2;
            continue;
          }
          if (line[i] === "'") {
            i++;
            break;
          }
          i++;
        }
        emit('string', start, i);
        continue;
      }

      // Numbers
      const numMatch = /^(?:0[xX][0-9A-Fa-f_]+|0[bB][01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?)[fFdDmMuUlL]*/.exec(
        line.slice(i),
      );
      if (numMatch) {
        emit('number', i, i + numMatch[0].length);
        i += numMatch[0].length;
        continue;
      }

      // Identifiers & keywords
      const idMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(line.slice(i));
      if (idMatch) {
        const word = idMatch[0];
        const end = i + word.length;
        let kind: CSharpInactiveTokenKind;
        if (CSHARP_DECORATOR_KEYWORDS.has(word)) {
          kind = 'keyword';
        } else if (isFollowedByInvocation(line, end)) {
          kind = 'method';
        } else if (isPrecededByDot(line, i) || word.startsWith('_')) {
          kind = 'member';
        } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word)) {
          kind = 'type';
        } else {
          kind = 'identifier';
        }
        emit(kind, i, end);
        i = end;
        continue;
      }

      // Punctuation / operators
      const punctStart = i;
      while (i < line.length && !/[\sA-Za-z0-9_"'/$@]/.test(line[i])) {
        if (line[i] === '/' && (line[i + 1] === '/' || line[i + 1] === '*')) break;
        i++;
      }
      if (i === punctStart) i++;
      emit('punctuation', punctStart, i);
    }
  }

  return result;
}
