import {
  getLeadingWhitespaceLength,
  HLSL_STANDALONE_MACRO_RE,
  isBracelessControlHeader,
  isCaseOrDefaultLabel,
  isLikelyHeaderExpectingBrace,
  isSwitchHeader,
  SHADER_BLOCK_CLOSE_RE,
  SHADER_BLOCK_OPEN_RE,
  SHADER_LAB_DOC_RE,
  SHADER_MACRO_BLOCK_CLOSE_RE,
  SHADER_MACRO_BLOCK_OPEN_RE,
  type AutoIndentOptions,
  type BraceFrame,
  type LineIndentEdit,
} from './codeIndentRules.ts';
import {
  scanLine,
  type ScannerState,
  type SupportedAutoIndentLanguage,
} from './codeIndentScanner.ts';

export type {
  AutoIndentOptions,
  LineIndentEdit,
  SupportedAutoIndentLanguage,
};

export function computeAutoIndentEdits(
  lines: readonly string[],
  language: SupportedAutoIndentLanguage,
  options: AutoIndentOptions,
  startLine = 0,
  endLine = lines.length - 1,
): LineIndentEdit[] {
  const safeTabSize = Math.max(1, Math.floor(options.tabSize || 4));
  const indentUnit = options.insertSpaces ? ' '.repeat(safeTabSize) : '\t';
  const clampedStart = Math.max(0, startLine);
  const clampedEnd = Math.min(lines.length - 1, endLine);
  if (clampedEnd < clampedStart) return [];

  const edits: LineIndentEdit[] = [];
  const braceStack: BraceFrame[] = [];
  let scannerState: ScannerState = {
    inBlockComment: false,
    inVerbatimString: false,
    inVerbatimInterpolated: false,
    inInterpolatedString: false,
    interpHoleDepth: 0,
    holeInVerbatimString: false,
    rawStringQuotes: 0,
  };
  let parenDepth = 0;
  let bracketDepth = 0;
  let singleLineControlDepth = 0;
  let inContinuation = false;
  let inAttribute = false;
  let prevNonBlankCode = '';
  const isShaderLabDoc =
    language === 'shader' && lines.some((l) => SHADER_LAB_DOC_RE.test(l));
  let inShaderCodeBlock = language === 'shader' ? !isShaderLabDoc : false;

  for (let lineIdx = 0; lineIdx <= clampedEnd; lineIdx++) {
    const rawLine = lines[lineIdx] ?? '';
    const oldIndentLen = getLeadingWhitespaceLength(rawLine);
    const oldIndent = rawLine.slice(0, oldIndentLen);
    const trimmed = rawLine.trim();
    const wasInMultilineString =
      scannerState.inVerbatimString ||
      scannerState.rawStringQuotes > 0 ||
      scannerState.holeInVerbatimString ||
      ((scannerState.inVerbatimInterpolated || scannerState.inInterpolatedString) &&
        scannerState.interpHoleDepth === 0);
    const wasInBlockComment = scannerState.inBlockComment;

    const scan = scanLine(rawLine, language, scannerState);
    scannerState = {
      inBlockComment: scan.endedInBlockComment,
      inVerbatimString: scan.endedInVerbatimString,
      inVerbatimInterpolated: scan.endedInVerbatimInterpolated,
      inInterpolatedString: scan.endedInInterpolatedString,
      interpHoleDepth: scan.endedInterpHoleDepth,
      holeInVerbatimString: scan.endedHoleInVerbatimString,
      rawStringQuotes: scan.endedRawStringQuotes,
    };

    // Never touch lines that start inside multi-line verbatim or raw strings,
    // but if the string closes on this line, still update brace/continuation state from trailing code.
    if (wasInMultilineString) {
      const codeAfterString = scan.codeOnly.trim();
      if (codeAfterString.length > 0) {
        for (let i = 0; i < scan.codeOnly.length; i++) {
          const ch = scan.codeOnly[i];
          if (ch === '{') {
            braceStack.push({ isSwitch: false, inCaseBody: false });
          } else if (ch === '}' && braceStack.length > 0) {
            braceStack.pop();
          } else if (ch === '(') {
            parenDepth++;
          } else if (ch === ')') {
            parenDepth = Math.max(0, parenDepth - 1);
          } else if (ch === '[') {
            bracketDepth++;
          } else if (ch === ']') {
            bracketDepth = Math.max(0, bracketDepth - 1);
          }
        }
        if (
          parenDepth === 0 &&
          bracketDepth === 0 &&
          (codeAfterString.endsWith(';') ||
            codeAfterString.endsWith('}') ||
            codeAfterString.endsWith('{'))
        ) {
          singleLineControlDepth = 0;
          inContinuation = false;
        }
      }
      continue;
    }

    // Blank line: strip stray whitespace only within target range
    if (trimmed.length === 0) {
      if (parenDepth === 0 && bracketDepth === 0) {
        inContinuation = false;
      }
      if (lineIdx >= clampedStart && oldIndentLen > 0) {
        edits.push({ line: lineIdx, oldIndentLength: oldIndentLen, newIndent: '' });
      }
      continue;
    }

    const codeTrimmed = scan.codeOnly.trim();
    const braceDepthBefore = braceStack.length;

    // Inside multi-line block comment (line has no leading code before comment)
    if (wasInBlockComment && codeTrimmed.length === 0) {
      const topSwitch = braceStack[braceStack.length - 1];
      const extraCase = topSwitch?.isSwitch && topSwitch.inCaseBody ? 1 : 0;
      const depth = braceDepthBefore + extraCase + (parenDepth > 0 ? 1 : 0);
      const baseIndent = indentUnit.repeat(depth);
      const expectedIndent = trimmed.startsWith('*') ? `${baseIndent} ` : baseIndent;
      if (lineIdx >= clampedStart && oldIndent !== expectedIndent) {
        edits.push({ line: lineIdx, oldIndentLength: oldIndentLen, newIndent: expectedIndent });
      }
      continue;
    }

    // Preprocessor directives
    if (!wasInBlockComment && trimmed.startsWith('#')) {
      if (language === 'shader' || /^#\s*(?:region|endregion|pragma)\b/.test(trimmed)) {
        inContinuation = false;
      }
      let expectedIndent = oldIndent;
      if (language === 'shader') {
        expectedIndent = indentUnit.repeat(braceDepthBefore);
      } else if (/^#\s*(?:region|endregion)\b/.test(trimmed)) {
        expectedIndent = indentUnit.repeat(braceDepthBefore);
      } else if (oldIndentLen > 0) {
        // Preserve column 0 directives if already at column 0; otherwise align to braceDepth
        expectedIndent = indentUnit.repeat(braceDepthBefore);
      }
      if (lineIdx >= clampedStart && oldIndent !== expectedIndent) {
        edits.push({ line: lineIdx, oldIndentLength: oldIndentLen, newIndent: expectedIndent });
      }
      continue;
    }

    const isShaderBlockOpen = language === 'shader' && SHADER_BLOCK_OPEN_RE.test(codeTrimmed);
    const isShaderBlockClose = language === 'shader' && SHADER_BLOCK_CLOSE_RE.test(codeTrimmed);
    if (isShaderBlockOpen) {
      inShaderCodeBlock = true;
      inContinuation = false;
      singleLineControlDepth = 0;
    } else if (isShaderBlockClose) {
      while (braceStack.length > 0 && braceStack[braceStack.length - 1].isMacroBlock) {
        braceStack.pop();
      }
      inShaderCodeBlock = false;
      inContinuation = false;
      singleLineControlDepth = 0;
    }

    const isMacroBlockOpen = language === 'shader' && SHADER_MACRO_BLOCK_OPEN_RE.test(codeTrimmed);
    const isMacroBlockClose = language === 'shader' && SHADER_MACRO_BLOCK_CLOSE_RE.test(codeTrimmed);
    if (isMacroBlockOpen || isMacroBlockClose) {
      inContinuation = false;
      singleLineControlDepth = 0;
    }

    const braceDepth = braceStack.length;

    // If line starts with '{', cancel braceless control & continuation indent
    if (codeTrimmed.startsWith('{')) {
      singleLineControlDepth = 0;
      inContinuation = false;
    }

    // Count leading closers ('}', ')', ']')
    let leadingBraceClosers = 0;
    let leadingParenClosers = 0;
    let leadingBracketClosers = 0;
    for (let i = 0; i < codeTrimmed.length; i++) {
      const c = codeTrimmed[i];
      if (c === '}') leadingBraceClosers++;
      else if (c === ')') leadingParenClosers++;
      else if (c === ']') leadingBracketClosers++;
      else if (!/\s/.test(c)) break;
    }

    const leadingMacroClosers =
      isMacroBlockClose && braceStack.length > 0 && braceStack[braceStack.length - 1].isMacroBlock
        ? 1
        : 0;
    const effectiveBraceDepth = Math.max(0, braceDepth - leadingBraceClosers - leadingMacroClosers);
    const effectiveParenDepth = Math.max(0, parenDepth - leadingParenClosers);
    const effectiveBracketDepth = Math.max(0, bracketDepth - leadingBracketClosers);

    const topFrame =
      effectiveBraceDepth > 0 ? braceStack[effectiveBraceDepth - 1] : undefined;
    const isCaseLine = Boolean(topFrame?.isSwitch && isCaseOrDefaultLabel(codeTrimmed));
    const caseBodyExtra =
      topFrame?.isSwitch && topFrame.inCaseBody && !isCaseLine && leadingBraceClosers === 0
        ? 1
        : 0;

    let extraDepth = caseBodyExtra;
    if (effectiveParenDepth > 0 || effectiveBracketDepth > 0) {
      extraDepth += 1;
    } else if (singleLineControlDepth > 0 && leadingBraceClosers === 0) {
      extraDepth += singleLineControlDepth;
    } else if (inContinuation && leadingBraceClosers === 0 && !isCaseLine) {
      extraDepth += 1;
    }

    const totalDepth = effectiveBraceDepth + extraDepth;
    const expectedIndent = indentUnit.repeat(totalDepth);

    if (lineIdx >= clampedStart && oldIndent !== expectedIndent) {
      edits.push({
        line: lineIdx,
        oldIndentLength: oldIndentLen,
        newIndent: expectedIndent,
      });
    }

    // Update switch case tracking on current switch frame
    if (topFrame?.isSwitch) {
      if (isCaseLine) {
        topFrame.inCaseBody = true;
      }
    }

    // Advance braceStack, parenDepth, bracketDepth from codeOnly
    const wasParenAndBracketZero = parenDepth === 0 && bracketDepth === 0;
    const pendingSwitchForNextBrace = isSwitchHeader(codeTrimmed);
    const prevWasSwitch = isSwitchHeader(prevNonBlankCode);
    for (let i = 0; i < scan.codeOnly.length; i++) {
      const ch = scan.codeOnly[i];
      if (ch === '{') {
        const isSwitch =
          pendingSwitchForNextBrace ||
          (i === scan.codeOnly.indexOf('{') && codeTrimmed.startsWith('{') && prevWasSwitch);
        braceStack.push({ isSwitch, inCaseBody: false });
      } else if (ch === '}') {
        if (braceStack.length > 0) {
          braceStack.pop();
        }
      } else if (ch === '(') {
        parenDepth++;
      } else if (ch === ')') {
        parenDepth = Math.max(0, parenDepth - 1);
      } else if (ch === '[') {
        bracketDepth++;
      } else if (ch === ']') {
        bracketDepth = Math.max(0, bracketDepth - 1);
      }
    }

    if (isMacroBlockClose && braceStack.length > 0 && braceStack[braceStack.length - 1].isMacroBlock) {
      braceStack.pop();
    } else if (isMacroBlockOpen) {
      braceStack.push({ isSwitch: false, inCaseBody: false, isMacroBlock: true });
    }

    if (
      language === 'csharp' &&
      wasParenAndBracketZero &&
      !inContinuation &&
      codeTrimmed.startsWith('[') &&
      bracketDepth > 0
    ) {
      inAttribute = true;
    }

    // Update singleLineControlDepth & inContinuation for next line
    if (codeTrimmed.length > 0) {
      if (language === 'shader' && !inShaderCodeBlock) {
        singleLineControlDepth = 0;
        inContinuation = false;
      } else if (
        language === 'shader' &&
        (isShaderBlockOpen ||
          isShaderBlockClose ||
          isMacroBlockOpen ||
          isMacroBlockClose ||
          HLSL_STANDALONE_MACRO_RE.test(codeTrimmed))
      ) {
        singleLineControlDepth = 0;
        inContinuation = false;
      } else if (parenDepth === 0 && bracketDepth === 0) {
        if (inAttribute) {
          inAttribute = false;
          inContinuation = false;
        } else if (isBracelessControlHeader(codeTrimmed, language)) {
          singleLineControlDepth++;
          inContinuation = false;
        } else if (
          codeTrimmed.endsWith(';') ||
          codeTrimmed.endsWith('}') ||
          codeTrimmed.endsWith('{')
        ) {
          singleLineControlDepth = 0;
          inContinuation = false;
        } else if (
          codeTrimmed.endsWith(':') ||
          codeTrimmed.endsWith(',') ||
          isLikelyHeaderExpectingBrace(codeTrimmed, language)
        ) {
          inContinuation = false;
        } else {
          inContinuation = true;
        }
      } else {
        inContinuation = false;
      }
      prevNonBlankCode = codeTrimmed;
    }
  }

  return edits;
}

export function autoIndentText(
  text: string,
  language: SupportedAutoIndentLanguage,
  options: AutoIndentOptions,
): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const edits = computeAutoIndentEdits(lines, language, options);
  if (edits.length === 0) return text;

  const updated = [...lines];
  for (const edit of edits) {
    updated[edit.line] = edit.newIndent + updated[edit.line].slice(edit.oldIndentLength);
  }
  return updated.join(eol);
}
