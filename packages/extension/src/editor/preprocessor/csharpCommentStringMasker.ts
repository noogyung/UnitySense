export function maskCSharpCommentsAndStrings(sourceText: string): string {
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
