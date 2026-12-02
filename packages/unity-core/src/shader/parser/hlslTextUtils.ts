/**
 * Pure text and position helpers shared across ShaderLab/HLSL parser and indexer modules.
 */

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

export function offsetToPosition(lineStarts: number[], offset: number): { line: number; column: number } {
  let low = 0;
  let high = lineStarts.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (lineStarts[mid] > offset) {
      high = mid;
    } else {
      low = mid + 1;
    }
  }
  const line = Math.max(0, low - 1);
  return { line, column: offset - lineStarts[line] };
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
