export type SupportedAutoIndentLanguage = 'csharp' | 'shader';

export interface ScannerState {
  inBlockComment: boolean;
  inVerbatimString: boolean;
  inVerbatimInterpolated: boolean;
  inInterpolatedString: boolean;
  interpHoleDepth: number;
  holeInVerbatimString: boolean;
  rawStringQuotes: number;
}

export interface LineScanResult {
  codeOnly: string;
  startedInCommentOrString: boolean;
  endedInBlockComment: boolean;
  endedInVerbatimString: boolean;
  endedInVerbatimInterpolated: boolean;
  endedInInterpolatedString: boolean;
  endedInterpHoleDepth: number;
  endedHoleInVerbatimString: boolean;
  endedRawStringQuotes: number;
}

export function scanLine(
  line: string,
  language: SupportedAutoIndentLanguage,
  state: ScannerState,
): LineScanResult {
  let inBlockComment = state.inBlockComment;
  let inVerbatimString = state.inVerbatimString;
  let inVerbatimInterpolated = state.inVerbatimInterpolated;
  let inInterpolatedString = state.inInterpolatedString;
  let interpHoleDepth = state.interpHoleDepth;
  let holeInVerbatimString = state.holeInVerbatimString;
  let rawStringQuotes = state.rawStringQuotes;
  const startedInCommentOrString =
    inBlockComment ||
    inVerbatimString ||
    rawStringQuotes > 0 ||
    holeInVerbatimString ||
    ((inVerbatimInterpolated || inInterpolatedString) && interpHoleDepth === 0);

  let inString = false;
  let holeInString = false;
  let holeInChar = false;
  let inChar = false;
  let codeOnly = '';

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const next = line[i + 1];

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }

    if (rawStringQuotes > 0) {
      if (ch === '"') {
        let count = 1;
        while (i + count < line.length && line[i + count] === '"') {
          count++;
        }
        if (count >= rawStringQuotes) {
          i += rawStringQuotes - 1;
          rawStringQuotes = 0;
        } else {
          i += count - 1;
        }
      }
      continue;
    }

    if (inVerbatimInterpolated || inInterpolatedString) {
      if (interpHoleDepth > 0) {
        if (holeInVerbatimString) {
          if (ch === '"') {
            if (next === '"') {
              i++;
            } else {
              holeInVerbatimString = false;
            }
          }
          continue;
        }
        if (holeInString) {
          if (ch === '\\' && i + 1 < line.length) {
            i++;
          } else if (ch === '"') {
            holeInString = false;
          }
          continue;
        }
        if (holeInChar) {
          if (ch === '\\' && i + 1 < line.length) {
            i++;
          } else if (ch === '\'') {
            holeInChar = false;
          }
          continue;
        }
        if (ch === '/' && next === '/') {
          break;
        }
        if (ch === '/' && next === '*') {
          inBlockComment = true;
          i++;
          continue;
        }
        if (ch === '@' && next === '"') {
          holeInVerbatimString = true;
          i++;
          continue;
        }
        if (ch === '"') {
          holeInString = true;
          continue;
        }
        if (ch === '\'') {
          holeInChar = true;
          continue;
        }
        if (ch === '{') {
          interpHoleDepth++;
          codeOnly += ch;
          continue;
        }
        if (ch === '}') {
          interpHoleDepth--;
          codeOnly += ch;
          continue;
        }
        codeOnly += ch;
        continue;
      }

      if (inVerbatimInterpolated) {
        if (ch === '"' && next === '"') {
          i++;
          continue;
        }
        if (ch === '"') {
          inVerbatimInterpolated = false;
          continue;
        }
      } else {
        if (ch === '\\' && i + 1 < line.length) {
          i++;
          continue;
        }
        if (ch === '"') {
          inInterpolatedString = false;
          continue;
        }
      }

      if (ch === '{') {
        if (next === '{') {
          i++;
        } else {
          interpHoleDepth = 1;
          codeOnly += ch;
        }
      }
      continue;
    }

    if (inVerbatimString) {
      if (ch === '"') {
        if (next === '"') {
          i++;
        } else {
          inVerbatimString = false;
        }
      }
      continue;
    }

    if (inString) {
      if (ch === '\\' && i + 1 < line.length) {
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (inChar) {
      if (ch === '\\' && i + 1 < line.length) {
        i++;
      } else if (ch === '\'') {
        inChar = false;
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      break;
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }

    if (language === 'csharp') {
      if (ch === '$' && next === '@' && line[i + 2] === '"') {
        inVerbatimInterpolated = true;
        interpHoleDepth = 0;
        i += 2;
        continue;
      }
      if (ch === '@' && next === '$' && line[i + 2] === '"') {
        inVerbatimInterpolated = true;
        interpHoleDepth = 0;
        i += 2;
        continue;
      }
      if (ch === '@' && next === '"') {
        inVerbatimString = true;
        i++;
        continue;
      }
      if (ch === '$' && next === '"') {
        // Check for interpolated raw string ($"""...""")
        if (line[i + 2] === '"' && line[i + 3] === '"') {
          let q = 3;
          while (i + 1 + q < line.length && line[i + 1 + q] === '"') q++;
          rawStringQuotes = q;
          i += q;
          continue;
        }
        inInterpolatedString = true;
        interpHoleDepth = 0;
        i++;
        continue;
      }
      if (ch === '"' && next === '"' && line[i + 2] === '"') {
        let q = 3;
        while (i + q < line.length && line[i + q] === '"') q++;
        rawStringQuotes = q;
        i += q - 1;
        continue;
      }
      if (ch === '\'') {
        inChar = true;
        continue;
      }
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    codeOnly += ch;
  }

  return {
    codeOnly,
    startedInCommentOrString,
    endedInBlockComment: inBlockComment,
    endedInVerbatimString: inVerbatimString,
    endedInVerbatimInterpolated: inVerbatimInterpolated,
    endedInInterpolatedString: inInterpolatedString,
    endedInterpHoleDepth: interpHoleDepth,
    endedHoleInVerbatimString: holeInVerbatimString,
    endedRawStringQuotes: rawStringQuotes,
  };
}
