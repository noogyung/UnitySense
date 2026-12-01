/**
 * Shared UTF-16-safe ShaderLab / HLSL lexical comment blanking utilities.
 * Preserves exact line numbers, newline characters (\r\n / \n), and UTF-16 column offsets.
 */
export function blankShaderCommentsPreservingLayout(sourceText: string): string {
  const chars = sourceText.split('');
  let i = 0;
  let inString = false;
  while (i < sourceText.length) {
    const ch = sourceText[i];
    const next = sourceText[i + 1];
    if (inString) {
      if (ch === '\n' || ch === '\r') {
        inString = false;
        i++;
        continue;
      }
      if (ch === '\\' && i + 1 < sourceText.length) {
        if (sourceText[i + 1] === '\n' || sourceText[i + 1] === '\r') {
          inString = false;
          i++;
          continue;
        }
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < sourceText.length && sourceText[i] !== '\n') {
        if (sourceText[i] !== '\r') chars[i] = ' ';
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i += 2;
      while (i < sourceText.length) {
        if (sourceText[i] === '*' && sourceText[i + 1] === '/') {
          chars[i] = ' ';
          chars[i + 1] = ' ';
          i += 2;
          break;
        }
        if (sourceText[i] !== '\n' && sourceText[i] !== '\r') chars[i] = ' ';
        i++;
      }
      continue;
    }
    i++;
  }
  return chars.join('');
}

export function stripCommentsPreservingLines(sourceText: string): string[] {
  return blankShaderCommentsPreservingLayout(sourceText).split(/\r?\n/);
}
