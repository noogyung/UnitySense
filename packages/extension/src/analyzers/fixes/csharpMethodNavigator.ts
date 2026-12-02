import type { PurePosition } from './csharpFixTypes.ts';

export type MethodBodyStart =
  | { kind: 'block'; openLine: number; openCol: number; sameLineCloseCol?: number }
  | {
      kind: 'expression';
      arrowLine: number;
      arrowCol: number;
      semiLine: number;
      semiCol: number;
      isNonVoid?: boolean;
    };

const CONTROL_FLOW_KEYWORDS = new Set([
  'if',
  'else',
  'for',
  'foreach',
  'while',
  'do',
  'switch',
  'catch',
  'finally',
  'try',
  'using',
  'lock',
  'fixed',
  'checked',
  'unchecked',
  'unsafe',
  'return',
  'new',
  'get',
  'set',
  'init',
  'add',
  'remove',
]);

export function sliceLineRange(
  lines: string[],
  startLine: number,
  startCol: number,
  endLine: number,
  endCol: number,
): string {
  if (startLine === endLine) {
    return (lines[startLine] ?? '').slice(startCol, endCol);
  }
  const parts: string[] = [(lines[startLine] ?? '').slice(startCol)];
  for (let l = startLine + 1; l < endLine; l++) {
    parts.push(lines[l] ?? '');
  }
  parts.push((lines[endLine] ?? '').slice(0, endCol));
  return parts.join('\n');
}

export function extractMethodBodyText(
  maskedLines: string[],
  bodyStart: MethodBodyStart,
  endPos: PurePosition,
): string {
  if (bodyStart.kind === 'expression') {
    return sliceLineRange(
      maskedLines,
      bodyStart.arrowLine,
      bodyStart.arrowCol + 2,
      bodyStart.semiLine,
      bodyStart.semiCol,
    );
  }

  if (bodyStart.sameLineCloseCol !== undefined) {
    const lineStr = maskedLines[bodyStart.openLine] ?? '';
    return lineStr.slice(bodyStart.openCol + 1, bodyStart.sameLineCloseCol);
  }

  const chunks: string[] = [];
  let depth = 1;
  const maxLine = Math.min(endPos.line, maskedLines.length - 1);
  for (let i = bodyStart.openLine; i <= maxLine; i++) {
    const rawLine = i === endPos.line ? (maskedLines[i] ?? '').slice(0, endPos.character) : (maskedLines[i] ?? '');
    const startCol = i === bodyStart.openLine ? bodyStart.openCol + 1 : 0;
    let endCol = rawLine.length;

    for (let c = startCol; c < rawLine.length; c++) {
      const ch = rawLine[c];
      if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          endCol = c;
          break;
        }
      }
    }

    chunks.push(rawLine.slice(startCol, endCol));
    if (depth === 0) break;
  }
  return chunks.join('\n');
}

export function findEnclosingMethodName(
  maskedLines: string[],
  lineIdx: number,
  startCol?: number,
): string | null {
  let braceBalance = 0;
  for (let i = lineIdx; i >= 0; i--) {
    const clean = maskedLines[i] ?? '';
    const initialK =
      i === lineIdx && startCol !== undefined
        ? Math.min(clean.length - 1, startCol - 1)
        : clean.length - 1;
    for (let k = initialK; k >= 0; k--) {
      if (clean[k] === '}') braceBalance++;
      else if (clean[k] === '{') {
        braceBalance--;
        if (braceBalance < 0) {
          const rawBeforeBrace = clean.slice(0, k);
          const lastSep = Math.max(
            rawBeforeBrace.lastIndexOf('{'),
            rawBeforeBrace.lastIndexOf(';'),
            rawBeforeBrace.lastIndexOf('}'),
          );
          const beforeBrace = (lastSep >= 0 ? rawBeforeBrace.slice(lastSep + 1) : rawBeforeBrace).trim();
          let headerCandidate = beforeBrace;
          if (headerCandidate.length === 0) {
            for (let prev = i - 1; prev >= 0; prev--) {
              const trimmedPrev = (maskedLines[prev] ?? '').trim();
              if (trimmedPrev.length > 0) {
                headerCandidate = trimmedPrev;
                break;
              }
            }
          }
          if (/\b(?:class|struct|interface|enum|namespace)\b/.test(headerCandidate)) {
            // Check if lineIdx is inside a class-level expression-bodied method (`void Awake() => ...;`)
            const memberParts: string[] = [];
            for (let m = lineIdx; m >= i; m--) {
              const seg = m === i ? (maskedLines[m] ?? '').slice(k + 1) : (maskedLines[m] ?? '');
              if (m < lineIdx && /[;}]/.test(seg)) {
                const sep = Math.max(seg.lastIndexOf(';'), seg.lastIndexOf('}'));
                memberParts.unshift(seg.slice(sep + 1));
                break;
              }
              memberParts.unshift(seg);
            }
            const exprSig = /(?:^|\s)([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)\s*=>/.exec(
              memberParts.join(' ').trim(),
            );
            if (exprSig && !CONTROL_FLOW_KEYWORDS.has(exprSig[1])) {
              return exprSig[1];
            }
            return null;
          }
          const methodSig =
            /(?:^|\s)([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)\s*(?:=>|$)/.exec(headerCandidate);
          if (methodSig && !CONTROL_FLOW_KEYWORDS.has(methodSig[1])) {
            return methodSig[1];
          }
          // Control-flow block (if/for/foreach/while/switch/catch/using/lock/etc.): keep climbing to method
          braceBalance++;
        }
      }
    }
  }
  return null;
}

export function findMethodBodyStart(
  maskedLines: string[],
  startPos: PurePosition,
  endPos: PurePosition,
  methodName: string,
): MethodBodyStart | null {
  const re = new RegExp(`\\b(void|Awaitable)\\s+${methodName}\\s*\\(`, 'g');
  const maxLine = Math.min(endPos.line, maskedLines.length - 1);
  let classBraceDepth = 1;

  for (let i = startPos.line; i <= maxLine; i++) {
    const candidateLine =
      i === endPos.line ? (maskedLines[i] ?? '').slice(0, endPos.character) : (maskedLines[i] ?? '');
    const scanStartCol = i === startPos.line ? startPos.character + 1 : 0;

    // Compute brace depth at each column of candidateLine starting at scanStartCol
    const depthAtCol = new Int32Array(candidateLine.length);
    for (let col = scanStartCol; col < candidateLine.length; col++) {
      depthAtCol[col] = classBraceDepth;
      const ch = candidateLine[col];
      if (ch === '{') classBraceDepth++;
      else if (ch === '}') {
        classBraceDepth--;
        if (classBraceDepth <= 0) break;
      }
    }

    re.lastIndex = scanStartCol;
    let m: RegExpExecArray | null;
    while ((m = re.exec(candidateLine)) !== null) {
      if (depthAtCol[m.index] !== 1) continue;
      const isNonVoid = m[1] !== 'void';

      let parenDepth = 0;
      let foundParen = false;
      let aborted = false;

      for (let j = i; j <= maxLine && !aborted; j++) {
        const lineStr =
          j === endPos.line ? (maskedLines[j] ?? '').slice(0, endPos.character) : (maskedLines[j] ?? '');
        const startCol = j === i ? m.index + m[0].length - 1 : 0;

        for (let c = startCol; c < lineStr.length; c++) {
          const ch = lineStr[c];
          if (!foundParen || parenDepth > 0) {
            if (ch === '(') {
              foundParen = true;
              parenDepth++;
            } else if (ch === ')') {
              parenDepth = Math.max(0, parenDepth - 1);
            } else if (foundParen && !/\s/.test(ch)) {
              aborted = true;
              break;
            } else if (ch === ';' || ch === '{' || ch === '}') {
              aborted = true;
              break;
            }
            continue;
          }

          if (ch === ';' || ch === '}') {
            aborted = true;
            break;
          }

          if (ch === '{') {
            let depth = 1;
            let sameLineCloseCol: number | undefined;
            for (let k = c + 1; k < lineStr.length; k++) {
              if (lineStr[k] === '{') depth++;
              else if (lineStr[k] === '}') {
                depth--;
                if (depth === 0) {
                  sameLineCloseCol = k;
                  break;
                }
              }
            }
            return { kind: 'block', openLine: j, openCol: c, sameLineCloseCol };
          }

          if (ch === '=' && lineStr[c + 1] === '>') {
            let exprParenDepth = 0;
            let exprBraceDepth = 0;
            let exprBracketDepth = 0;
            for (let sLine = j; sLine <= maxLine; sLine++) {
              const exprLineStr =
                sLine === endPos.line
                  ? (maskedLines[sLine] ?? '').slice(0, endPos.character)
                  : (maskedLines[sLine] ?? '');
              const exprStartCol = sLine === j ? c + 2 : 0;
              for (let sCol = exprStartCol; sCol < exprLineStr.length; sCol++) {
                const ec = exprLineStr[sCol];
                if (ec === '(') exprParenDepth++;
                else if (ec === ')') exprParenDepth = Math.max(0, exprParenDepth - 1);
                else if (ec === '{') exprBraceDepth++;
                else if (ec === '}') {
                  exprBraceDepth--;
                  if (exprBraceDepth < 0) {
                    return null;
                  }
                } else if (ec === '[') exprBracketDepth++;
                else if (ec === ']') exprBracketDepth = Math.max(0, exprBracketDepth - 1);
                else if (
                  ec === ';' &&
                  exprParenDepth === 0 &&
                  exprBraceDepth === 0 &&
                  exprBracketDepth === 0
                ) {
                  return {
                    kind: 'expression',
                    arrowLine: j,
                    arrowCol: c,
                    semiLine: sLine,
                    semiCol: sCol,
                    isNonVoid,
                  };
                }
              }
            }
            return null;
          }
        }
      }
    }

    if (classBraceDepth <= 0) break;
  }
  return null;
}
