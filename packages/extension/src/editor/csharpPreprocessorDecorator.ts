import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';

export interface CSharpInactiveRange {
  startLine: number;
  endLine: number;
}

interface CachedProjectDefines {
  defines: Set<string>;
  expiresAt: number;
}

const CACHE_TTL_MS = 5000;
const MAX_PROJECT_DEFINES_CACHE_ENTRIES = 100;
const projectDefinesCache = new Map<string, CachedProjectDefines>();

export function invalidateCSharpProjectDefinesCache(): void {
  projectDefinesCache.clear();
}

function splitDefineList(raw: string, out: Set<string>): void {
  for (const part of raw.split(/[;,\s]+/)) {
    const trimmed = part.trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
      out.add(trimmed);
    }
  }
}

function readTextSafe(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function parseCsprojDefines(csprojContent: string, out: Set<string>): void {
  const re = /<DefineConstants>([\s\S]*?)<\/DefineConstants>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(csprojContent)) !== null) {
    splitDefineList(m[1], out);
  }
}

function parseProjectSettingsDefines(assetContent: string, out: Set<string>): void {
  const lines = assetContent.split(/\r?\n/);
  let inSection = false;
  let sectionIndent = 0;
  for (const line of lines) {
    if (!inSection) {
      const sectionMatch = /^(\s*)scriptingDefineSymbols\s*:/.exec(line);
      if (sectionMatch) {
        inSection = true;
        sectionIndent = sectionMatch[1].length;
      }
      continue;
    }

    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }

    const indent = line.length - line.trimStart().length;
    if (indent <= sectionIndent) {
      break;
    }

    const entryMatch = /^\s+(?:[0-9]+|[A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(line);
    if (entryMatch) {
      splitDefineList(entryMatch[1], out);
    }
  }
}

function parseRspDefines(rspContent: string, out: Set<string>): void {
  const re = /(?:^|\s)[-/]define:([^\s]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rspContent)) !== null) {
    splitDefineList(m[1], out);
  }
}

export function collectCSharpProjectDefines(projectRoot: string, filePath?: string): Set<string> {
  if (!projectRoot) return new Set<string>();

  const cacheKey = `${projectRoot}::${filePath ?? ''}`;
  const now = Date.now();
  const cached = projectDefinesCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    // Refresh LRU order
    projectDefinesCache.delete(cacheKey);
    projectDefinesCache.set(cacheKey, cached);
    return new Set(cached.defines);
  }

  const defines = new Set<string>();
  let hasCsprojDefines = false;

  // 1. Root .csproj files
  try {
    const entries = fs.readdirSync(projectRoot, { withFileTypes: true });
    const csprojFiles = entries
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.csproj'))
      .map((e) => path.join(projectRoot, e.name));

    let matchedCsprojContent: string | null = null;
    if (filePath) {
      const rel = path.relative(projectRoot, filePath);
      const relBackslash = rel.replace(/\//g, '\\').toLowerCase();
      const relForward = rel.replace(/\\/g, '/').toLowerCase();
      for (const csproj of csprojFiles) {
        const content = readTextSafe(csproj);
        if (content) {
          const lower = content.toLowerCase();
          if (lower.includes(relBackslash) || lower.includes(relForward)) {
            matchedCsprojContent = content;
            break;
          }
        }
      }
    }

    if (matchedCsprojContent) {
      parseCsprojDefines(matchedCsprojContent, defines);
      hasCsprojDefines = defines.size > 0;
    } else {
      for (const csproj of csprojFiles) {
        const content = readTextSafe(csproj);
        if (content) parseCsprojDefines(content, defines);
      }
      hasCsprojDefines = defines.size > 0;
    }
  } catch {
    // ignore missing projectRoot
  }

  // 2. ProjectSettings/ProjectSettings.asset (fallback only when no .csproj defines exist,
  //    to avoid merging conflicting multi-platform defines such as UNITY_ANDROID + UNITY_IOS)
  if (!hasCsprojDefines) {
    const psPath = path.join(projectRoot, 'ProjectSettings', 'ProjectSettings.asset');
    const psContent = readTextSafe(psPath);
    if (psContent) {
      parseProjectSettingsDefines(psContent, defines);
    }
  }

  // 3. Assets/csc.rsp & Assets/mcs.rsp
  for (const rspName of ['csc.rsp', 'mcs.rsp']) {
    const rspContent = readTextSafe(path.join(projectRoot, 'Assets', rspName));
    if (rspContent) {
      parseRspDefines(rspContent, defines);
    }
  }

  if (projectDefinesCache.has(cacheKey)) {
    projectDefinesCache.delete(cacheKey);
  } else if (projectDefinesCache.size >= MAX_PROJECT_DEFINES_CACHE_ENTRIES) {
    const oldestKey = projectDefinesCache.keys().next().value;
    if (oldestKey !== undefined) {
      projectDefinesCache.delete(oldestKey);
    }
  }
  projectDefinesCache.set(cacheKey, { defines: new Set(defines), expiresAt: now + CACHE_TTL_MS });
  return defines;
}

type CSharpPreprocToken =
  | { type: 'ident'; value: string }
  | { type: 'bool'; value: boolean }
  | { type: 'not' }
  | { type: 'and' }
  | { type: 'or' }
  | { type: 'eq' }
  | { type: 'neq' }
  | { type: 'lparen' }
  | { type: 'rparen' };

function stripDirectiveLineComment(raw: string): string {
  return raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/, '').trim();
}

function tokenizeCSharpPreprocExpr(expr: string): CSharpPreprocToken[] | null {
  const tokens: CSharpPreprocToken[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen' });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen' });
      i++;
      continue;
    }
    if (expr.slice(i, i + 2) === '&&') {
      tokens.push({ type: 'and' });
      i += 2;
      continue;
    }
    if (expr.slice(i, i + 2) === '||') {
      tokens.push({ type: 'or' });
      i += 2;
      continue;
    }
    if (expr.slice(i, i + 2) === '==') {
      tokens.push({ type: 'eq' });
      i += 2;
      continue;
    }
    if (expr.slice(i, i + 2) === '!=') {
      tokens.push({ type: 'neq' });
      i += 2;
      continue;
    }
    if (ch === '!') {
      tokens.push({ type: 'not' });
      i++;
      continue;
    }
    const idMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(expr.slice(i));
    if (idMatch) {
      const id = idMatch[0];
      if (id === 'true') tokens.push({ type: 'bool', value: true });
      else if (id === 'false') tokens.push({ type: 'bool', value: false });
      else tokens.push({ type: 'ident', value: id });
      i += id.length;
      continue;
    }
    return null;
  }
  return tokens;
}

function evaluateCSharpPreprocCondition(
  rawExpr: string,
  defined: ReadonlySet<string>,
): boolean | null {
  const tokens = tokenizeCSharpPreprocExpr(stripDirectiveLineComment(rawExpr));
  if (!tokens || tokens.length === 0) return null;
  let pos = 0;

  const parseOr = (): boolean | null => {
    let left = parseAnd();
    if (left === null) return null;
    while (tokens[pos]?.type === 'or') {
      pos++;
      const right = parseAnd();
      if (right === null) return null;
      left = left || right;
    }
    return left;
  };

  const parseAnd = (): boolean | null => {
    let left = parseEquality();
    if (left === null) return null;
    while (tokens[pos]?.type === 'and') {
      pos++;
      const right = parseEquality();
      if (right === null) return null;
      left = left && right;
    }
    return left;
  };

  const parseEquality = (): boolean | null => {
    let left = parseUnary();
    if (left === null) return null;
    while (tokens[pos]?.type === 'eq' || tokens[pos]?.type === 'neq') {
      const op = tokens[pos].type;
      pos++;
      const right = parseUnary();
      if (right === null) return null;
      left = op === 'eq' ? left === right : left !== right;
    }
    return left;
  };

  const parseUnary = (): boolean | null => {
    const tok = tokens[pos];
    if (!tok) return null;
    if (tok.type === 'not') {
      pos++;
      const val = parseUnary();
      return val === null ? null : !val;
    }
    if (tok.type === 'lparen') {
      pos++;
      const val = parseOr();
      if (val === null || tokens[pos]?.type !== 'rparen') return null;
      pos++;
      return val;
    }
    if (tok.type === 'bool') {
      pos++;
      return tok.value;
    }
    if (tok.type === 'ident') {
      pos++;
      return defined.has(tok.value);
    }
    return null;
  };

  const result = parseOr();
  if (result === null || pos !== tokens.length) return null;
  return result;
}

function maskCSharpCommentsAndStrings(sourceText: string): string {
  const out: string[] = [];
  const n = sourceText.length;
  let i = 0;

  let inLineComment = false;
  let inBlockComment = false;
  let inVerbatimString = false;
  let inVerbatimInterpolated = false;
  let interpHoleDepth = 0;
  let holeInString = false;
  let holeInVerbatimString = false;
  let holeInChar = false;
  let inString = false;
  let inChar = false;
  let rawQuoteCount = 0;

  const pushMasked = (ch: string): void => {
    out.push(ch === '\r' || ch === '\n' ? ch : ' ');
  };

  while (i < n) {
    const ch = sourceText[i];
    const next = sourceText[i + 1];

    if (inLineComment) {
      pushMasked(ch);
      if (ch === '\n') inLineComment = false;
      i++;
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        out.push(' ', ' ');
        i += 2;
        inBlockComment = false;
      } else {
        pushMasked(ch);
        i++;
      }
      continue;
    }

    if (rawQuoteCount > 0) {
      if (ch === '"') {
        let count = 1;
        while (i + count < n && sourceText[i + count] === '"') count++;
        if (count >= rawQuoteCount) {
          for (let k = 0; k < rawQuoteCount; k++) out.push(' ');
          i += rawQuoteCount;
          rawQuoteCount = 0;
        } else {
          for (let k = 0; k < count; k++) out.push(' ');
          i += count;
        }
      } else {
        pushMasked(ch);
        i++;
      }
      continue;
    }

    if (inVerbatimInterpolated) {
      if (interpHoleDepth > 0) {
        if (holeInVerbatimString) {
          if (ch === '"' && next === '"') {
            out.push(' ', ' ');
            i += 2;
          } else if (ch === '"') {
            out.push(' ');
            holeInVerbatimString = false;
            i++;
          } else {
            pushMasked(ch);
            i++;
          }
          continue;
        }
        if (holeInString) {
          if (ch === '\\' && i + 1 < n && next !== '\r' && next !== '\n') {
            out.push(' ', ' ');
            i += 2;
          } else if (ch === '"' || ch === '\r' || ch === '\n') {
            pushMasked(ch);
            holeInString = false;
            i++;
          } else {
            pushMasked(ch);
            i++;
          }
          continue;
        }
        if (holeInChar) {
          if (ch === '\\' && i + 1 < n && next !== '\r' && next !== '\n') {
            out.push(' ', ' ');
            i += 2;
          } else if (ch === '\'' || ch === '\r' || ch === '\n') {
            pushMasked(ch);
            holeInChar = false;
            i++;
          } else {
            pushMasked(ch);
            i++;
          }
          continue;
        }
        if (ch === '@' && next === '"') {
          out.push(' ', ' ');
          holeInVerbatimString = true;
          i += 2;
          continue;
        }
        if (ch === '"') {
          out.push(' ');
          holeInString = true;
          i++;
          continue;
        }
        if (ch === '\'') {
          out.push(' ');
          holeInChar = true;
          i++;
          continue;
        }
        if (ch === '{') {
          interpHoleDepth++;
          pushMasked(ch);
          i++;
          continue;
        }
        if (ch === '}') {
          interpHoleDepth--;
          pushMasked(ch);
          i++;
          continue;
        }
        pushMasked(ch);
        i++;
        continue;
      }

      if (ch === '"' && next === '"') {
        out.push(' ', ' ');
        i += 2;
        continue;
      }
      if (ch === '"') {
        out.push(' ');
        inVerbatimInterpolated = false;
        i++;
        continue;
      }
      if (ch === '{') {
        if (next === '{') {
          out.push(' ', ' ');
          i += 2;
        } else {
          out.push(' ');
          interpHoleDepth = 1;
          i++;
        }
        continue;
      }
      pushMasked(ch);
      i++;
      continue;
    }

    if (inVerbatimString) {
      if (ch === '"' && next === '"') {
        out.push(' ', ' ');
        i += 2;
      } else if (ch === '"') {
        out.push(' ');
        inVerbatimString = false;
        i++;
      } else {
        pushMasked(ch);
        i++;
      }
      continue;
    }

    if (inString) {
      if (ch === '\\' && i + 1 < n && next !== '\r' && next !== '\n') {
        out.push(' ', ' ');
        i += 2;
      } else if (ch === '"' || ch === '\r' || ch === '\n') {
        pushMasked(ch);
        inString = false;
        i++;
      } else {
        pushMasked(ch);
        i++;
      }
      continue;
    }

    if (inChar) {
      if (ch === '\\' && i + 1 < n && next !== '\r' && next !== '\n') {
        out.push(' ', ' ');
        i += 2;
      } else if (ch === '\'' || ch === '\r' || ch === '\n') {
        pushMasked(ch);
        inChar = false;
        i++;
      } else {
        pushMasked(ch);
        i++;
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      out.push(' ', ' ');
      inLineComment = true;
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      out.push(' ', ' ');
      inBlockComment = true;
      i += 2;
      continue;
    }
    if ((ch === '$' && next === '@' && sourceText[i + 2] === '"') ||
        (ch === '@' && next === '$' && sourceText[i + 2] === '"')) {
      out.push(' ', ' ', ' ');
      inVerbatimInterpolated = true;
      interpHoleDepth = 0;
      i += 3;
      continue;
    }
    if (ch === '@' && next === '"') {
      out.push(' ', ' ');
      inVerbatimString = true;
      i += 2;
      continue;
    }
    if (ch === '$' && next === '"') {
      if (sourceText[i + 2] === '"' && sourceText[i + 3] === '"') {
        let q = 3;
        while (i + 1 + q < n && sourceText[i + 1 + q] === '"') q++;
        for (let k = 0; k <= q; k++) out.push(' ');
        rawQuoteCount = q;
        i += q + 1;
        continue;
      }
      out.push(' ', ' ');
      inString = true;
      i += 2;
      continue;
    }
    if (ch === '"' && next === '"' && sourceText[i + 2] === '"') {
      let q = 3;
      while (i + q < n && sourceText[i + q] === '"') q++;
      for (let k = 0; k < q; k++) out.push(' ');
      rawQuoteCount = q;
      i += q;
      continue;
    }
    if (ch === '"') {
      out.push(' ');
      inString = true;
      i++;
      continue;
    }
    if (ch === '\'') {
      out.push(' ');
      inChar = true;
      i++;
      continue;
    }

    out.push(ch);
    i++;
  }

  return out.join('');
}

export function evaluateCSharpInactiveRanges(
  sourceText: string,
  projectDefines?: ReadonlySet<string>,
): CSharpInactiveRange[] {
  const lines = maskCSharpCommentsAndStrings(sourceText).split(/\r?\n/);
  const defined = new Set<string>(projectDefines ?? []);

  interface Frame {
    parentActive: boolean;
    anyBranchTaken: boolean;
    currentActive: boolean;
    inactiveStartLine: number | null;
  }

  const stack: Frame[] = [];
  const ranges: CSharpInactiveRange[] = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const parentActive = stack.length === 0 ? true : stack[stack.length - 1].currentActive;

    if (!trimmed.startsWith('#')) continue;
    const clean = stripDirectiveLineComment(trimmed);

    const defMatch = /^#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(clean);
    if (defMatch) {
      if (parentActive) defined.add(defMatch[1]);
      continue;
    }

    const undefMatch = /^#\s*undef\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(clean);
    if (undefMatch) {
      if (parentActive) defined.delete(undefMatch[1]);
      continue;
    }

    const ifMatch = /^#\s*if\s+(.+)$/.exec(clean);
    if (ifMatch) {
      const cond = parentActive ? (evaluateCSharpPreprocCondition(ifMatch[1], defined) ?? true) : false;
      const currentActive = parentActive && cond;
      stack.push({
        parentActive,
        anyBranchTaken: currentActive,
        currentActive,
        inactiveStartLine: parentActive && !currentActive ? i + 1 : null,
      });
      continue;
    }

    const elifMatch = /^#\s*elif\s+(.+)$/.exec(clean);
    if (elifMatch && stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top.inactiveStartLine !== null && i - 1 >= top.inactiveStartLine) {
        ranges.push({ startLine: top.inactiveStartLine, endLine: i - 1 });
      }
      top.inactiveStartLine = null;

      if (top.parentActive && !top.anyBranchTaken) {
        const cond = evaluateCSharpPreprocCondition(elifMatch[1], defined) ?? true;
        top.currentActive = cond;
        if (cond) top.anyBranchTaken = true;
        else top.inactiveStartLine = i + 1;
      } else {
        top.currentActive = false;
        if (top.parentActive) top.inactiveStartLine = i + 1;
      }
      continue;
    }

    if (/^#\s*else\b/.test(clean) && stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top.inactiveStartLine !== null && i - 1 >= top.inactiveStartLine) {
        ranges.push({ startLine: top.inactiveStartLine, endLine: i - 1 });
      }
      top.inactiveStartLine = null;

      if (top.parentActive && !top.anyBranchTaken) {
        top.currentActive = true;
        top.anyBranchTaken = true;
      } else {
        top.currentActive = false;
        if (top.parentActive) top.inactiveStartLine = i + 1;
      }
      continue;
    }

    if (/^#\s*endif\b/.test(clean) && stack.length > 0) {
      const top = stack.pop()!;
      if (top.inactiveStartLine !== null && i - 1 >= top.inactiveStartLine) {
        ranges.push({ startLine: top.inactiveStartLine, endLine: i - 1 });
      }
    }
  }

  for (const frame of stack) {
    if (frame.inactiveStartLine !== null && lines.length - 1 >= frame.inactiveStartLine) {
      ranges.push({ startLine: frame.inactiveStartLine, endLine: lines.length - 1 });
    }
  }

  return ranges;
}

export function isLineInInactiveCSharpBranch(
  sourceText: string,
  line: number,
  projectDefines?: ReadonlySet<string>,
): boolean {
  const ranges = evaluateCSharpInactiveRanges(sourceText, projectDefines);
  return ranges.some((r) => line >= r.startLine && line <= r.endLine);
}

function isCSharpDocument(doc: vscode.TextDocument | undefined): boolean {
  if (!doc) return false;
  return doc.languageId === 'csharp' || /\.cs$/i.test(doc.fileName);
}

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

export class CSharpInactiveBranchDecorator implements vscode.Disposable {
  private readonly projectRoot: string;
  private readonly decorationType: vscode.TextEditorDecorationType | null;
  private readonly tokenDecorationTypes: Partial<
    Record<CSharpInactiveTokenKind, vscode.TextEditorDecorationType>
  > = {};
  private readonly disposables: vscode.Disposable[] = [];
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(projectRoot: string) {
    this.projectRoot = projectRoot;
    this.decorationType =
      typeof vscode.window.createTextEditorDecorationType === 'function'
        ? vscode.window.createTextEditorDecorationType({ opacity: '0.45', isWholeLine: true })
        : null;

    if (this.decorationType) {
      this.disposables.push(this.decorationType);
    }

    this.rebuildTokenDecorationTypes(
      (vscode.window as unknown as { activeColorTheme?: { kind?: number } }).activeColorTheme?.kind,
    );

    const winWithTheme = vscode.window as unknown as {
      onDidChangeActiveColorTheme?: (cb: (theme: { kind?: number }) => void) => vscode.Disposable;
    };
    if (typeof winWithTheme.onDidChangeActiveColorTheme === 'function') {
      this.disposables.push(
        winWithTheme.onDidChangeActiveColorTheme((theme) => {
          this.rebuildTokenDecorationTypes(theme?.kind);
          this.refreshAllVisibleEditors();
        }),
      );
    }

    if (
      this.projectRoot &&
      typeof vscode.workspace.createFileSystemWatcher === 'function' &&
      typeof (vscode as unknown as { RelativePattern?: new (base: string, pattern: string) => vscode.GlobPattern })
        .RelativePattern === 'function'
    ) {
      const RelativePatternCtor = (
        vscode as unknown as {
          RelativePattern: new (base: string, pattern: string) => vscode.GlobPattern;
        }
      ).RelativePattern;
      const patterns = ['ProjectSettings/ProjectSettings.asset', 'Assets/*.rsp', '*.csproj'];
      for (const pat of patterns) {
        try {
          const watcher = vscode.workspace.createFileSystemWatcher(
            new RelativePatternCtor(this.projectRoot, pat),
          );
          const onDefinesFileChanged = () => {
            invalidateCSharpProjectDefinesCache();
            this.refreshAllVisibleEditors();
          };
          watcher.onDidCreate(onDefinesFileChanged);
          watcher.onDidChange(onDefinesFileChanged);
          watcher.onDidDelete(onDefinesFileChanged);
          this.disposables.push(watcher);
        } catch {
          // Ignore watcher setup failure in restricted/mock environments
        }
      }
    }

    if (typeof vscode.window.onDidChangeActiveTextEditor === 'function') {
      this.disposables.push(
        vscode.window.onDidChangeActiveTextEditor((editor) => {
          this.refreshEditor(editor);
        }),
      );
    }

    const win = vscode.window as unknown as {
      onDidChangeVisibleTextEditors?: (cb: (editors: readonly vscode.TextEditor[]) => void) => vscode.Disposable;
    };
    if (typeof win.onDidChangeVisibleTextEditors === 'function') {
      this.disposables.push(
        win.onDidChangeVisibleTextEditors((editors) => {
          for (const ed of editors) {
            this.refreshEditor(ed);
          }
        }),
      );
    }

    if (typeof vscode.workspace.onDidChangeTextDocument === 'function') {
      this.disposables.push(
        vscode.workspace.onDidChangeTextDocument((event) => {
          const active = vscode.window.activeTextEditor;
          if (!active || active.document.uri.toString() !== event.document.uri.toString()) {
            return;
          }
          if (!isCSharpDocument(event.document)) return;
          if (this.debounceTimer) clearTimeout(this.debounceTimer);
          this.debounceTimer = setTimeout(() => {
            this.debounceTimer = undefined;
            this.refreshEditor(vscode.window.activeTextEditor);
          }, 200);
        }),
      );
    }

    for (const ed of vscode.window.visibleTextEditors ?? []) {
      this.refreshEditor(ed);
    }
    this.refreshEditor(vscode.window.activeTextEditor);
  }

  private rebuildTokenDecorationTypes(themeKind?: number): void {
    for (const [kind, oldType] of Object.entries(this.tokenDecorationTypes) as Array<
      [CSharpInactiveTokenKind, vscode.TextEditorDecorationType | undefined]
    >) {
      if (oldType) {
        oldType.dispose();
        delete this.tokenDecorationTypes[kind];
      }
    }
    if (typeof vscode.window.createTextEditorDecorationType !== 'function') return;
    const palette = getInactiveTokenColors(themeKind);
    if (!palette) return;
    for (const [kind, color] of Object.entries(palette) as Array<[CSharpInactiveTokenKind, string]>) {
      const decType = vscode.window.createTextEditorDecorationType({ color });
      this.tokenDecorationTypes[kind] = decType;
      this.disposables.push(decType);
    }
  }

  private refreshAllVisibleEditors(): void {
    for (const ed of vscode.window.visibleTextEditors ?? []) {
      this.refreshEditor(ed);
    }
    this.refreshEditor(vscode.window.activeTextEditor);
  }

  public refreshEditor(editor: vscode.TextEditor | undefined): void {
    if (this.disposed || !editor || !this.decorationType || typeof editor.setDecorations !== 'function') {
      return;
    }
    if (!isCSharpDocument(editor.document)) {
      editor.setDecorations(this.decorationType, []);
      for (const decType of Object.values(this.tokenDecorationTypes)) {
        if (decType) editor.setDecorations(decType, []);
      }
      return;
    }
    const text = editor.document.getText();
    const projectDefines = collectCSharpProjectDefines(this.projectRoot, editor.document.fileName);
    const inactiveRanges = evaluateCSharpInactiveRanges(text, projectDefines);
    const decorations = inactiveRanges.map((r) => {
      const endLine = Math.min(r.endLine, Math.max(0, editor.document.lineCount - 1));
      const endLineLen = editor.document.lineAt(endLine).text.length;
      return new vscode.Range(r.startLine, 0, endLine, endLineLen);
    });
    editor.setDecorations(this.decorationType, decorations);

    const tokenTypeEntries = Object.entries(this.tokenDecorationTypes) as Array<
      [CSharpInactiveTokenKind, vscode.TextEditorDecorationType | undefined]
    >;
    if (tokenTypeEntries.length === 0) {
      return;
    }

    const tokenSpans = tokenizeInactiveCSharpLines(text.split(/\r?\n/), inactiveRanges);
    for (const [kind, decType] of tokenTypeEntries) {
      if (!decType) continue;
      const ranges = (tokenSpans[kind] ?? []).map(
        (sp) => new vscode.Range(sp.line, sp.start, sp.line, sp.end),
      );
      editor.setDecorations(decType, ranges);
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }
}
