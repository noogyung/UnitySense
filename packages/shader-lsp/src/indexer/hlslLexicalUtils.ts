export const CONTROL_KEYWORDS = new Set([
  'if',
  'else',
  'for',
  'while',
  'do',
  'switch',
  'case',
  'return',
  'struct',
  'cbuffer',
  'class',
  'interface',
  'namespace',
  'discard',
  'break',
  'continue',
  'typedef',
]);

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function findIdentifierColumn(
  line: string,
  name: string,
  searchStart = 0,
  preferredColumn?: number,
): number {
  const start = Math.max(0, Math.min(searchStart, line.length));
  const re = new RegExp(`\\b${escapeRegExp(name)}\\b`, 'g');
  re.lastIndex = start;
  let bestIndex = -1;
  let bestDist = Number.POSITIVE_INFINITY;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    if (preferredColumn === undefined) {
      return m.index;
    }
    const dist = Math.abs(m.index - preferredColumn);
    if (dist < bestDist) {
      bestDist = dist;
      bestIndex = m.index;
    }
  }
  if (bestIndex >= 0) return bestIndex;
  return line.indexOf(name, start);
}

export function splitTopLevelCommas(text: string): Array<{ segment: string; offset: number }> {
  const out: Array<{ segment: string; offset: number }> = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (ch === '{') braceDepth++;
    else if (ch === '}' && braceDepth > 0) braceDepth--;
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      out.push({ segment: text.slice(start, i), offset: start });
      start = i + 1;
    }
  }
  out.push({ segment: text.slice(start), offset: start });
  return out;
}

export function parseDeclaratorItems(
  declListText: string,
  baseType: string,
): Array<{ name: string; type: string; arraySuffix: string; semantic: string; relOffset: number }> {
  const items: Array<{ name: string; type: string; arraySuffix: string; semantic: string; relOffset: number }> = [];
  for (const part of splitTopLevelCommas(declListText)) {
    const leadWs = part.segment.length - part.segment.trimStart().length;
    const trimmed = part.segment.trim();
    if (!trimmed) continue;
    const beforeEq = trimmed.split('=')[0].trim();
    const semSplit = beforeEq.split(':');
    const declPart = semSplit[0].trim();
    const semantic = semSplit[1] ? semSplit[1].trim() : '';
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*((?:\[[^\]]*\])+)?$/.exec(declPart);
    if (!m) continue;
    const name = m[1];
    const arraySuffix = m[2] ? m[2].replace(/\s+/g, '') : '';
    const nameInSegment = findIdentifierColumn(part.segment, name, leadWs);
    items.push({
      name,
      type: arraySuffix ? `${baseType}${arraySuffix}` : baseType,
      arraySuffix,
      semantic,
      relOffset: part.offset + (nameInSegment >= 0 ? nameInSegment : leadWs),
    });
  }
  return items;
}

export function findMatchingParen(text: string, openParenIndex: number): number {
  let depth = 0;
  let inString = false;
  for (let i = openParenIndex; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') {
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

export function offsetToLineCol(lineStarts: number[], offset: number): { line: number; column: number } {
  let low = 0;
  let high = lineStarts.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (lineStarts[mid] > offset) high = mid;
    else low = mid + 1;
  }
  const line = Math.max(0, low - 1);
  return { line, column: offset - lineStarts[line] };
}

export function findMatchingBrace(text: string, openBraceIndex: number): number {
  let depth = 0;
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = openBraceIndex; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inString) {
      if (ch === '\\') {
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return text.length - 1;
}

export function parseParameterList(paramStr: string): Array<{ name: string; type: string }> {
  const trimmed = paramStr.trim();
  if (!trimmed || trimmed === 'void') return [];
  const params: Array<{ name: string; type: string }> = [];
  for (const part of splitTopLevelCommas(trimmed)) {
    const withoutDefault = part.segment.split('=')[0].split(':')[0].trim();
    const cleaned = withoutDefault
      .replace(/^(?:in|out|inout|uniform|const)\s+/g, '')
      .trim();
    const m = /^(.+?)\s+([A-Za-z_][A-Za-z0-9_]*(?:(?:\[[^\]]*\])+)?)$/.exec(cleaned);
    if (m) {
      params.push({ type: m[1].trim(), name: m[2].replace(/\[.*$/, '') });
    }
  }
  return params;
}
