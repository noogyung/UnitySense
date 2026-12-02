/**
 * Scans C# source text for interpolated string literal start positions (line -> col/length).
 */
export function findInterpolatedStringStarts(
  source: string,
): Map<number, Array<{ col: number; length: number }>> {
  const result = new Map<number, Array<{ col: number; length: number }>>();
  let i = 0;
  let line = 0;
  let col = 0;
  const n = source.length;

  const advance = (count: number): void => {
    for (let k = 0; k < count && i < n; k++) {
      if (source[i] === '\n') {
        line++;
        col = 0;
      } else {
        col++;
      }
      i++;
    }
  };

  const record = (startLine: number, startCol: number, length: number): void => {
    let arr = result.get(startLine);
    if (!arr) {
      arr = [];
      result.set(startLine, arr);
    }
    arr.push({ col: startCol, length });
  };

  const scanHole = (closingBraceCount: number): void => {
    let innerBraceDepth = 0;
    while (i < n) {
      if (innerBraceDepth === 0 && source[i] === '}') {
        let closeRun = 0;
        while (closeRun < closingBraceCount && source[i + closeRun] === '}') {
          closeRun++;
        }
        if (closeRun === closingBraceCount) {
          advance(closingBraceCount);
          return;
        }
      }
      if (source[i] === '\\' && (source[i + 1] === '"' || source[i + 1] === "'")) {
        advance(2);
        continue;
      }
      if (trySkipCommentOrString()) {
        continue;
      }
      if (source[i] === '{') {
        innerBraceDepth++;
        advance(1);
        continue;
      }
      if (source[i] === '}' && innerBraceDepth > 0) {
        innerBraceDepth--;
        advance(1);
        continue;
      }
      advance(1);
    }
  };

  const trySkipCommentOrString = (): boolean => {
    const ch = source[i];
    const next = source[i + 1];
    if ((i === 0 || source[i - 1] === '\n') && (ch === ' ' || ch === '\t' || ch === '#')) {
      let k = i;
      while (k < n && (source[k] === ' ' || source[k] === '\t')) {
        k++;
      }
      if (source[k] === '#') {
        const rest = source.slice(k, Math.min(n, k + 32));
        if (/^#\s*(?:region|endregion|error|warning|pragma|line|nullable)\b/.test(rest)) {
          while (i < n && source[i] !== '\n' && source[i] !== '\r') {
            advance(1);
          }
          return true;
        }
      }
    }
    if (ch === '/' && next === '/') {
      advance(2);
      while (i < n && source[i] !== '\n') advance(1);
      return true;
    }
    if (ch === '/' && next === '*') {
      advance(2);
      while (i < n) {
        if (source[i] === '*' && source[i + 1] === '/') {
          advance(2);
          break;
        }
        advance(1);
      }
      return true;
    }

    let dollarCount = 0;
    while (i + dollarCount < n && source[i + dollarCount] === '$') dollarCount++;
    if (source[i + dollarCount] === '"') {
      let quoteCount = 0;
      while (i + dollarCount + quoteCount < n && source[i + dollarCount + quoteCount] === '"') quoteCount++;
      if (quoteCount >= 3) {
        if (dollarCount > 0) {
          record(line, col, dollarCount + quoteCount);
        }
        advance(dollarCount + quoteCount);
        while (i < n) {
          if (source[i] === '"') {
            let runLen = 0;
            while (source[i + runLen] === '"') runLen++;
            advance(runLen);
            if (runLen >= quoteCount) break;
            continue;
          }
          if (dollarCount > 0 && source[i] === '{') {
            let openRun = 0;
            while (source[i + openRun] === '{') openRun++;
            advance(openRun);
            if (openRun >= dollarCount) {
              scanHole(dollarCount);
            }
            continue;
          }
          advance(1);
        }
        return true;
      }
    }

    if ((ch === '@' && next === '$' && source[i + 2] === '"') || (ch === '$' && next === '@' && source[i + 2] === '"')) {
      record(line, col, 3);
      advance(3);
      while (i < n) {
        if (source[i] === '"' && source[i + 1] === '"') {
          advance(2);
          continue;
        }
        if (source[i] === '"') {
          advance(1);
          break;
        }
        if (source[i] === '{') {
          if (source[i + 1] === '{') {
            advance(2);
            continue;
          }
          advance(1);
          scanHole(1);
          continue;
        }
        advance(1);
      }
      return true;
    }

    if (ch === '$' && next === '"') {
      record(line, col, 2);
      advance(2);
      while (i < n) {
        if (source[i] === '\n' || source[i] === '\r') {
          break;
        }
        if (source[i] === '\\' && i + 1 < n) {
          if (source[i + 1] === '\n' || source[i + 1] === '\r') {
            break;
          }
          advance(2);
          continue;
        }
        if (source[i] === '"') {
          advance(1);
          break;
        }
        if (source[i] === '{') {
          if (source[i + 1] === '{') {
            advance(2);
            continue;
          }
          advance(1);
          scanHole(1);
          continue;
        }
        advance(1);
      }
      return true;
    }

    if (ch === '@' && next === '"') {
      advance(2);
      while (i < n) {
        if (source[i] === '"' && source[i + 1] === '"') {
          advance(2);
          continue;
        }
        if (source[i] === '"') {
          advance(1);
          break;
        }
        advance(1);
      }
      return true;
    }

    if (ch === '"') {
      advance(1);
      while (i < n) {
        if (source[i] === '\n' || source[i] === '\r') {
          break;
        }
        if (source[i] === '\\' && i + 1 < n) {
          if (source[i + 1] === '\n' || source[i + 1] === '\r') {
            break;
          }
          advance(2);
          continue;
        }
        if (source[i] === '"') {
          advance(1);
          break;
        }
        advance(1);
      }
      return true;
    }

    if (ch === "'") {
      advance(1);
      while (i < n) {
        if (source[i] === '\n' || source[i] === '\r') break;
        if (source[i] === '\\' && i + 1 < n) {
          if (source[i + 1] === '\n' || source[i + 1] === '\r') break;
          advance(2);
          continue;
        }
        if (source[i] === "'") {
          advance(1);
          break;
        }
        advance(1);
      }
      return true;
    }

    return false;
  };

  while (i < n) {
    if (!trySkipCommentOrString()) {
      advance(1);
    }
  }
  return result;
}
