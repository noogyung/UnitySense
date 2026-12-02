import { blankShaderCommentsPreservingLayout } from '../../../../unity-core/src/shader/parser/shaderLabVirtualDoc.ts';

export interface InactivePreprocessorRange {
  startLine: number;
  endLine: number;
}

interface PreprocEvalVal {
  known: boolean;
  value: number;
}

type PreprocToken =
  | { kind: 'num'; value: number }
  | { kind: 'ident'; value: string }
  | { kind: 'op'; value: string };

function tokenizePreprocessorExpr(input: string): PreprocToken[] | null {
  const tokens: PreprocToken[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    const two = input.slice(i, i + 2);
    if (
      two === '||' ||
      two === '&&' ||
      two === '==' ||
      two === '!=' ||
      two === '<=' ||
      two === '>=' ||
      two === '<<' ||
      two === '>>'
    ) {
      tokens.push({ kind: 'op', value: two });
      i += 2;
      continue;
    }
    if ('()!~+-*/%<>&|^'.includes(ch)) {
      tokens.push({ kind: 'op', value: ch });
      i++;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const m = /^(0[xX][0-9a-fA-F]+|[0-9]+)[uUlL]*/.exec(input.slice(i));
      if (!m) return null;
      const val = m[1].toLowerCase().startsWith('0x')
        ? Number.parseInt(m[1].slice(2), 16)
        : Number.parseInt(m[1], 10);
      tokens.push({ kind: 'num', value: val });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(input.slice(i));
      if (!m) return null;
      tokens.push({ kind: 'ident', value: m[0] });
      i += m[0].length;
      continue;
    }
    return null;
  }
  return tokens;
}

function evaluatePreprocessorCondition(
  expr: string,
  definedSet: ReadonlySet<string>,
  numericMacros: ReadonlyMap<string, number>,
): boolean | null {
  const cleaned = blankShaderCommentsPreservingLayout(expr).trim();
  if (!cleaned) return null;

  const tokens = tokenizePreprocessorExpr(cleaned);
  if (!tokens || tokens.length === 0) return null;

  let pos = 0;
  const peek = (): PreprocToken | undefined => tokens[pos];
  const consume = (): PreprocToken | undefined => tokens[pos++];
  const matchOp = (op: string): boolean => {
    const t = peek();
    if (t && t.kind === 'op' && t.value === op) {
      pos++;
      return true;
    }
    return false;
  };

  const combineBinary = (
    left: PreprocEvalVal,
    right: PreprocEvalVal,
    fn: (a: number, b: number) => number,
  ): PreprocEvalVal => {
    if (!left.known || !right.known) return { known: false, value: 0 };
    return { known: true, value: fn(left.value, right.value) };
  };

  const hasComparisonOrArith = /(?:<=|>=|==|!=|[<>+\-*/%])/.test(cleaned);

  const parsePrimary = (): PreprocEvalVal => {
    if (matchOp('(')) {
      const val = parseLogicalOr();
      if (!matchOp(')')) return { known: false, value: 0 };
      return val;
    }
    const t = consume();
    if (!t) return { known: false, value: 0 };
    if (t.kind === 'num') {
      return { known: true, value: t.value };
    }
    if (t.kind === 'ident') {
      if (t.value === 'defined') {
        const hasParen = matchOp('(');
        const symTok = consume();
        if (!symTok || symTok.kind !== 'ident') return { known: false, value: 0 };
        if (hasParen && !matchOp(')')) return { known: false, value: 0 };
        return { known: true, value: definedSet.has(symTok.value) ? 1 : 0 };
      }
      if (t.value === 'true') return { known: true, value: 1 };
      if (t.value === 'false') return { known: true, value: 0 };
      if (numericMacros.has(t.value)) {
        return { known: true, value: numericMacros.get(t.value)! };
      }
      if (definedSet.has(t.value)) {
        return { known: true, value: 1 };
      }
      return hasComparisonOrArith
        ? { known: false, value: 0 }
        : { known: true, value: 0 };
    }
    return { known: false, value: 0 };
  };

  const parseUnary = (): PreprocEvalVal => {
    if (matchOp('!')) {
      const v = parseUnary();
      return v.known ? { known: true, value: v.value === 0 ? 1 : 0 } : { known: false, value: 0 };
    }
    if (matchOp('-')) {
      const v = parseUnary();
      return v.known ? { known: true, value: -v.value } : { known: false, value: 0 };
    }
    if (matchOp('+')) {
      return parseUnary();
    }
    if (matchOp('~')) {
      const v = parseUnary();
      return v.known ? { known: true, value: ~v.value } : { known: false, value: 0 };
    }
    return parsePrimary();
  };

  const parseMultiplicative = (): PreprocEvalVal => {
    let left = parseUnary();
    while (true) {
      if (matchOp('*')) left = combineBinary(left, parseUnary(), (a, b) => a * b);
      else if (matchOp('/')) {
        const right = parseUnary();
        left =
          right.known && right.value === 0
            ? { known: false, value: 0 }
            : combineBinary(left, right, (a, b) => Math.trunc(a / b));
      } else if (matchOp('%')) {
        const right = parseUnary();
        left =
          right.known && right.value === 0
            ? { known: false, value: 0 }
            : combineBinary(left, right, (a, b) => a % b);
      } else break;
    }
    return left;
  };

  const parseAdditive = (): PreprocEvalVal => {
    let left = parseMultiplicative();
    while (true) {
      if (matchOp('+')) left = combineBinary(left, parseMultiplicative(), (a, b) => a + b);
      else if (matchOp('-')) left = combineBinary(left, parseMultiplicative(), (a, b) => a - b);
      else break;
    }
    return left;
  };

  const parseShift = (): PreprocEvalVal => {
    let left = parseAdditive();
    while (true) {
      if (matchOp('<<')) left = combineBinary(left, parseAdditive(), (a, b) => a << b);
      else if (matchOp('>>')) left = combineBinary(left, parseAdditive(), (a, b) => a >> b);
      else break;
    }
    return left;
  };

  const parseRelational = (): PreprocEvalVal => {
    let left = parseShift();
    while (true) {
      if (matchOp('<=')) left = combineBinary(left, parseShift(), (a, b) => (a <= b ? 1 : 0));
      else if (matchOp('>=')) left = combineBinary(left, parseShift(), (a, b) => (a >= b ? 1 : 0));
      else if (matchOp('<')) left = combineBinary(left, parseShift(), (a, b) => (a < b ? 1 : 0));
      else if (matchOp('>')) left = combineBinary(left, parseShift(), (a, b) => (a > b ? 1 : 0));
      else break;
    }
    return left;
  };

  const parseEquality = (): PreprocEvalVal => {
    let left = parseRelational();
    while (true) {
      if (matchOp('==')) left = combineBinary(left, parseRelational(), (a, b) => (a === b ? 1 : 0));
      else if (matchOp('!=')) left = combineBinary(left, parseRelational(), (a, b) => (a !== b ? 1 : 0));
      else break;
    }
    return left;
  };

  const parseBitAnd = (): PreprocEvalVal => {
    let left = parseEquality();
    while (matchOp('&')) left = combineBinary(left, parseEquality(), (a, b) => a & b);
    return left;
  };

  const parseBitXor = (): PreprocEvalVal => {
    let left = parseBitAnd();
    while (matchOp('^')) left = combineBinary(left, parseBitAnd(), (a, b) => a ^ b);
    return left;
  };

  const parseBitOr = (): PreprocEvalVal => {
    let left = parseBitXor();
    while (matchOp('|')) left = combineBinary(left, parseBitXor(), (a, b) => a | b);
    return left;
  };

  const parseLogicalAnd = (): PreprocEvalVal => {
    let left = parseBitOr();
    while (matchOp('&&')) {
      const right = parseBitOr();
      if ((left.known && left.value === 0) || (right.known && right.value === 0)) {
        left = { known: true, value: 0 };
      } else if (left.known && right.known) {
        left = { known: true, value: left.value !== 0 && right.value !== 0 ? 1 : 0 };
      } else {
        left = { known: false, value: 0 };
      }
    }
    return left;
  };

  const parseLogicalOr = (): PreprocEvalVal => {
    let left = parseLogicalAnd();
    while (matchOp('||')) {
      const right = parseLogicalAnd();
      if ((left.known && left.value !== 0) || (right.known && right.value !== 0)) {
        left = { known: true, value: 1 };
      } else if (left.known && right.known) {
        left = { known: true, value: 0 };
      } else {
        left = { known: false, value: 0 };
      }
    }
    return left;
  };

  const result = parseLogicalOr();
  if (pos !== tokens.length || !result.known) {
    return null;
  }
  return result.value !== 0;
}

/**
 * Evaluate inactive `#if` / `#ifdef` / `#ifndef` / `#elif` / `#else` / `#endif` line ranges
 * for a given set of active shader keywords and defined macros.
 */
export function evaluateInactivePreprocessorRanges(
  text: string,
  activeKeywords: ReadonlySet<string>,
  definedMacros?: ReadonlySet<string>,
): InactivePreprocessorRange[] {
  const lines = blankShaderCommentsPreservingLayout(text).split(/\r?\n/);
  const definedSet = new Set<string>(activeKeywords);
  if (definedMacros) {
    for (const m of definedMacros) definedSet.add(m);
  }
  const numericMacros = new Map<string, number>();

  interface Frame {
    parentActive: boolean;
    branchTaken: boolean;
    currentActive: boolean;
    inactiveBodyStartLine: number | null;
  }

  const stack: Frame[] = [];
  const ranges: InactivePreprocessorRange[] = [];

  const isParentActive = (): boolean => (stack.length === 0 ? true : stack[stack.length - 1].currentActive);

  for (let i = 0; i < lines.length; i++) {
    let trimmed = lines[i].replace(/\/\/.*$/, '').trim();
    if (!trimmed.startsWith('#')) continue;

    const directiveStartLine = i;
    while (trimmed.endsWith('\\') && i + 1 < lines.length) {
      trimmed = trimmed.slice(0, -1).trimEnd() + ' ' + lines[++i].replace(/\/\/.*$/, '').trim();
    }

    const ifdefMatch = /^#\s*(ifdef|ifndef)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
    if (ifdefMatch) {
      const parentActive = isParentActive();
      const sym = ifdefMatch[2];
      const cond = ifdefMatch[1] === 'ifdef' ? definedSet.has(sym) : !definedSet.has(sym);
      const active = parentActive && cond;
      stack.push({
        parentActive,
        branchTaken: active,
        currentActive: active,
        inactiveBodyStartLine: !active && parentActive ? i + 1 : null,
      });
      continue;
    }

    const ifMatch = /^#\s*if\s+(.+)$/.exec(trimmed);
    if (ifMatch) {
      const parentActive = isParentActive();
      const evalRes = evaluatePreprocessorCondition(ifMatch[1], definedSet, numericMacros);
      const cond = evalRes === null ? true : evalRes;
      const active = parentActive && cond;
      stack.push({
        parentActive,
        branchTaken: active,
        currentActive: active,
        inactiveBodyStartLine: !active && parentActive ? i + 1 : null,
      });
      continue;
    }

    const elifMatch = /^#\s*elif\s+(.+)$/.exec(trimmed);
    if (elifMatch && stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top.inactiveBodyStartLine !== null && directiveStartLine - 1 >= top.inactiveBodyStartLine) {
        ranges.push({ startLine: top.inactiveBodyStartLine, endLine: directiveStartLine - 1 });
      }
      top.inactiveBodyStartLine = null;

      if (!top.parentActive || top.branchTaken) {
        top.currentActive = false;
        if (top.parentActive) {
          top.inactiveBodyStartLine = i + 1;
        }
      } else {
        const evalRes = evaluatePreprocessorCondition(elifMatch[1], definedSet, numericMacros);
        const cond = evalRes === null ? true : evalRes;
        top.currentActive = cond;
        if (cond) {
          top.branchTaken = true;
        } else {
          top.inactiveBodyStartLine = i + 1;
        }
      }
      continue;
    }

    if (/^#\s*else\b/.test(trimmed) && stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top.inactiveBodyStartLine !== null && directiveStartLine - 1 >= top.inactiveBodyStartLine) {
        ranges.push({ startLine: top.inactiveBodyStartLine, endLine: directiveStartLine - 1 });
      }
      top.inactiveBodyStartLine = null;

      if (!top.parentActive || top.branchTaken) {
        top.currentActive = false;
        if (top.parentActive) {
          top.inactiveBodyStartLine = i + 1;
        }
      } else {
        top.currentActive = true;
        top.branchTaken = true;
      }
      continue;
    }

    if (/^#\s*endif\b/.test(trimmed) && stack.length > 0) {
      const top = stack.pop()!;
      if (top.inactiveBodyStartLine !== null && directiveStartLine - 1 >= top.inactiveBodyStartLine) {
        ranges.push({ startLine: top.inactiveBodyStartLine, endLine: directiveStartLine - 1 });
      }
      continue;
    }

    if (isParentActive()) {
      const defineMatch = /^#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+(\d+))?/.exec(trimmed);
      if (defineMatch) {
        definedSet.add(defineMatch[1]);
        if (defineMatch[2] !== undefined) {
          numericMacros.set(defineMatch[1], Number(defineMatch[2]));
        }
      } else {
        const undefMatch = /^#\s*undef\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
        if (undefMatch) {
          definedSet.delete(undefMatch[1]);
          numericMacros.delete(undefMatch[1]);
        }
      }
    }
  }

  return ranges;
}
