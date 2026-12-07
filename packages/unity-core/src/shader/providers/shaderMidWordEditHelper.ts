import type { CompletionItem, Position } from './lspTypes.ts';

function applyIncludeSegmentReplacementEdits(
  items: CompletionItem[],
  currentLineText: string,
  linePrefix: string,
  position: Position,
): void {
  const segStart =
    Math.max(
      linePrefix.lastIndexOf('/'),
      linePrefix.lastIndexOf('\\'),
      linePrefix.lastIndexOf('"'),
      linePrefix.lastIndexOf('<'),
    ) + 1;
  let segEnd = position.character;
  while (segEnd < currentLineText.length && !/["/><\s]/.test(currentLineText[segEnd])) {
    segEnd++;
  }
  if (segEnd <= position.character) {
    return;
  }
  const replaceRange = {
    start: { line: position.line, character: segStart },
    end: { line: position.line, character: segEnd },
  };
  const hasTrailingSlash = currentLineText[segEnd] === '/';
  for (const item of items) {
    let newText = item.insertText ?? item.label;
    if (hasTrailingSlash && newText.endsWith('/')) {
      newText = newText.slice(0, -1);
    }
    item.textEdit = { range: replaceRange, newText };
  }
}

/** Attaches full-word or full-path-segment `textEdit` ranges so mid-word completion never duplicates trailing characters. */
export function applyMidWordReplacementEdits(
  items: CompletionItem[],
  currentLineText: string,
  linePrefix: string,
  position: Position,
): void {
  if (/^\s*#\s*include(?:_with_pragmas)?\s*["<][^">]*$/.test(linePrefix)) {
    applyIncludeSegmentReplacementEdits(items, currentLineText, linePrefix, position);
    return;
  }
  let wordStart = position.character;
  while (wordStart > 0 && /[A-Za-z0-9_]/.test(currentLineText[wordStart - 1])) {
    wordStart--;
  }
  let wordEnd = position.character;
  while (wordEnd < currentLineText.length && /[A-Za-z0-9_]/.test(currentLineText[wordEnd])) {
    wordEnd++;
  }
  const hasTrailingParen = currentLineText[wordEnd] === '(';
  if (wordEnd > position.character || hasTrailingParen) {
    const replaceRange = {
      start: { line: position.line, character: wordStart },
      end: { line: position.line, character: wordEnd },
    };
    for (const item of items) {
      let newText = item.insertText ?? item.label;
      if (hasTrailingParen && newText.includes('(') && newText.endsWith(')')) {
        newText = item.label;
      }
      item.textEdit = { range: replaceRange, newText };
    }
  }
}
