import { maskCSharpCommentsAndStrings } from './csharpCommentStringMasker.ts';

export interface CSharpInactiveRange {
  startLine: number;
  endLine: number;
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
