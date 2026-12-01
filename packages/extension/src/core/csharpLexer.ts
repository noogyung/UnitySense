/**
 * Lightweight C# lexer helpers for masking comments, preprocessor directives,
 * and string/char literals while preserving line and column offsets.
 */

export function maskCSharpCommentsAndStrings(source: string): string {
  const out: string[] = [];
  let i = 0;
  const n = source.length;

  const pushMasked = (count: number): void => {
    for (let k = 0; k < count && i < n; k++) {
      const c = source[i];
      out.push(c === '\n' || c === '\r' ? c : ' ');
      i++;
    }
  };

  const maskCharLiteral = (): void => {
    pushMasked(1);
    while (i < n) {
      if (source[i] === '\n' || source[i] === '\r') {
        break;
      }
      if (source[i] === '\\' && i + 1 < n) {
        if (source[i + 1] === '\n' || source[i + 1] === '\r') {
          break;
        }
        pushMasked(2);
        continue;
      }
      if (source[i] === "'") {
        pushMasked(1);
        break;
      }
      pushMasked(1);
    }
  };

  const maskNormalString = (): void => {
    pushMasked(1);
    while (i < n) {
      if (source[i] === '\n' || source[i] === '\r') {
        break;
      }
      if (source[i] === '\\' && i + 1 < n) {
        if (source[i + 1] === '\n' || source[i + 1] === '\r') {
          break;
        }
        pushMasked(2);
        continue;
      }
      if (source[i] === '"') {
        pushMasked(1);
        break;
      }
      pushMasked(1);
    }
  };

  const maskVerbatimString = (): void => {
    pushMasked(2);
    while (i < n) {
      if (source[i] === '"' && source[i + 1] === '"') {
        pushMasked(2);
        continue;
      }
      if (source[i] === '"') {
        pushMasked(1);
        break;
      }
      pushMasked(1);
    }
  };

  const maskInterpolationHole = (closingBraceCount: number): void => {
    let innerBraceDepth = 0;
    while (i < n) {
      if (innerBraceDepth === 0 && source[i] === '}') {
        let closeRun = 0;
        while (closeRun < closingBraceCount && source[i + closeRun] === '}') {
          closeRun++;
        }
        if (closeRun === closingBraceCount) {
          pushMasked(closingBraceCount);
          return;
        }
      }
      if (source[i] === '\\' && (source[i + 1] === '"' || source[i + 1] === "'")) {
        pushMasked(2);
        continue;
      }
      if (tryMaskCommentOrLiteral()) {
        continue;
      }
      if (source[i] === '{') {
        innerBraceDepth++;
        pushMasked(1);
        continue;
      }
      if (source[i] === '}' && innerBraceDepth > 0) {
        innerBraceDepth--;
        pushMasked(1);
        continue;
      }
      pushMasked(1);
    }
  };

  const maskInterpolatedString = (): void => {
    pushMasked(2);
    while (i < n) {
      if (source[i] === '\n' || source[i] === '\r') {
        break;
      }
      if (source[i] === '\\' && i + 1 < n) {
        if (source[i + 1] === '\n' || source[i + 1] === '\r') {
          break;
        }
        pushMasked(2);
        continue;
      }
      if (source[i] === '"') {
        pushMasked(1);
        break;
      }
      if (source[i] === '{') {
        if (source[i + 1] === '{') {
          pushMasked(2);
          continue;
        }
        pushMasked(1);
        maskInterpolationHole(1);
        continue;
      }
      pushMasked(1);
    }
  };

  const maskVerbatimInterpolatedString = (): void => {
    pushMasked(3);
    while (i < n) {
      if (source[i] === '"' && source[i + 1] === '"') {
        pushMasked(2);
        continue;
      }
      if (source[i] === '"') {
        pushMasked(1);
        break;
      }
      if (source[i] === '{') {
        if (source[i + 1] === '{') {
          pushMasked(2);
          continue;
        }
        pushMasked(1);
        maskInterpolationHole(1);
        continue;
      }
      pushMasked(1);
    }
  };

  const maskRawString = (dollarCount: number, quoteCount: number): void => {
    pushMasked(dollarCount + quoteCount);
    while (i < n) {
      if (source[i] === '"') {
        let runLen = 0;
        while (source[i + runLen] === '"') {
          runLen++;
        }
        pushMasked(runLen);
        if (runLen >= quoteCount) {
          break;
        }
        continue;
      }
      if (dollarCount > 0 && source[i] === '{') {
        let openRun = 0;
        while (source[i + openRun] === '{') {
          openRun++;
        }
        if (openRun < dollarCount) {
          pushMasked(openRun);
          continue;
        }
        pushMasked(openRun);
        maskInterpolationHole(dollarCount);
        continue;
      }
      pushMasked(1);
    }
  };

  const tryMaskCommentOrLiteral = (): boolean => {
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
            pushMasked(1);
          }
          return true;
        }
      }
    }
    if (ch === '/' && next === '/') {
      pushMasked(2);
      while (i < n && source[i] !== '\n') {
        pushMasked(1);
      }
      return true;
    }
    if (ch === '/' && next === '*') {
      pushMasked(2);
      while (i < n) {
        if (source[i] === '*' && source[i + 1] === '/') {
          pushMasked(2);
          break;
        }
        pushMasked(1);
      }
      return true;
    }

    let dollarCount = 0;
    while (i + dollarCount < n && source[i + dollarCount] === '$') {
      dollarCount++;
    }
    if (source[i + dollarCount] === '"') {
      let quoteCount = 0;
      while (i + dollarCount + quoteCount < n && source[i + dollarCount + quoteCount] === '"') {
        quoteCount++;
      }
      if (quoteCount >= 3) {
        maskRawString(dollarCount, quoteCount);
        return true;
      }
    }

    if (
      (ch === '@' && next === '$' && source[i + 2] === '"') ||
      (ch === '$' && next === '@' && source[i + 2] === '"')
    ) {
      maskVerbatimInterpolatedString();
      return true;
    }

    if (ch === '$' && next === '"') {
      maskInterpolatedString();
      return true;
    }
    if (ch === '@' && next === '"') {
      maskVerbatimString();
      return true;
    }
    if (ch === '"') {
      maskNormalString();
      return true;
    }
    if (ch === "'") {
      maskCharLiteral();
      return true;
    }
    return false;
  };

  while (i < n) {
    if (!tryMaskCommentOrLiteral()) {
      out.push(source[i]);
      i++;
    }
  }
  return out.join('');
}
