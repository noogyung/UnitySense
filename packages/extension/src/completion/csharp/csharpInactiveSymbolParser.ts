import fs from 'node:fs';
import path from 'node:path';
import { normalizePathKey } from '../../../../unity-core/src/vfs/virtualPathResolver.ts';
import { maskCSharpCommentsAndStrings } from '../../core/csharpLexer.ts';
import { evaluateCSharpInactiveRanges } from '../../editor/preprocessor/csharpPreprocessorEvaluator.ts';
import { collectCSharpProjectDefines } from '../../editor/preprocessor/unityDefineResolver.ts';

export interface PureLineSpan {
  line: number;
  col: number;
  length: number;
}

export interface PureFileLocation extends PureLineSpan {
  filePath: string;
}

export const CSHARP_KEYWORDS = new Set([
  'if', 'else', 'elif', 'endif', 'define', 'undef', 'region', 'endregion', 'pragma',
  'return', 'var', 'new', 'void', 'public', 'private', 'protected', 'internal', 'static',
  'readonly', 'const', 'class', 'struct', 'interface', 'enum', 'record', 'using', 'namespace',
  'true', 'false', 'null', 'this', 'base', 'for', 'foreach', 'while', 'do', 'switch', 'case',
  'default', 'break', 'continue', 'try', 'catch', 'finally', 'throw', 'async', 'await',
  'bool', 'byte', 'sbyte', 'char', 'decimal', 'double', 'float', 'int', 'uint', 'long',
  'ulong', 'short', 'ushort', 'object', 'string', 'in', 'out', 'ref', 'params', 'is', 'as',
  'typeof', 'sizeof', 'nameof', 'override', 'virtual', 'abstract', 'sealed', 'partial',
]);

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function walkFilesFiltered(
  dir: string,
  predicate: (fullPath: string, fileName: string) => boolean,
  out: string[] = [],
): string[] {
  if (!fs.existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && predicate(full, entry.name)) {
        out.push(full);
      }
    }
  }
  return out;
}

export function getWordSpanAt(
  lineText: string,
  character: number,
): { word: string; start: number; end: number } | null {
  const isWordChar = (ch: string | undefined): boolean =>
    Boolean(ch && /[A-Za-z0-9_]/.test(ch));
  let idx = character;
  if (!isWordChar(lineText[idx]) && idx > 0 && isWordChar(lineText[idx - 1])) {
    idx--;
  }
  if (!isWordChar(lineText[idx])) return null;
  let start = idx;
  while (start > 0 && isWordChar(lineText[start - 1])) start--;
  let end = idx + 1;
  while (end < lineText.length && isWordChar(lineText[end])) end++;
  return { word: lineText.slice(start, end), start, end };
}

export function extractReceiverBeforeWord(lineText: string, wordStart: number): string | undefined {
  let i = wordStart - 1;
  while (i >= 0 && /\s/.test(lineText[i])) i--;
  if (i < 0 || lineText[i] !== '.') return undefined;
  i--;
  while (i >= 0 && /\s/.test(lineText[i])) i--;
  const end = i + 1;
  while (i >= 0 && /[A-Za-z0-9_]/.test(lineText[i])) i--;
  const ident = lineText.slice(i + 1, end);
  return ident || undefined;
}

export function findMemberInTypeBlock(
  maskedLines: string[],
  typeRe: RegExp,
  memberRe: RegExp | undefined,
): PureLineSpan | undefined {
  for (let i = 0; i < maskedLines.length; i++) {
    const tm = typeRe.exec(maskedLines[i]);
    if (!tm || !tm[1]) continue;
    if (!memberRe) {
      const col = maskedLines[i].indexOf(tm[1], tm.index);
      return { line: i, col, length: tm[1].length };
    }

    // Locate opening brace of this type declaration
    let openLine = -1;
    let openCol = -1;
    for (let k = i; k < maskedLines.length; k++) {
      const ln = maskedLines[k];
      const startCol = k === i ? tm.index + tm[0].length : 0;
      const braceIdx = ln.indexOf('{', startCol);
      if (braceIdx !== -1) {
        openLine = k;
        openCol = braceIdx;
        break;
      }
      if (ln.indexOf(';', startCol) !== -1) break;
    }
    if (openLine === -1) continue;

    let braceDepth = 0;
    for (let j = openLine; j < maskedLines.length; j++) {
      const ln = maskedLines[j];
      if (!/^\s*#/.test(ln)) {
        const mm = memberRe.exec(ln);
        if (mm && mm[1]) {
          const col = ln.indexOf(mm[1], mm.index);
          if (col >= 0) {
            return { line: j, col, length: mm[1].length };
          }
        }
      }
      const scanStart = j === openLine ? openCol : 0;
      for (let c = scanStart; c < ln.length; c++) {
        if (ln[c] === '{') braceDepth++;
        else if (ln[c] === '}') {
          braceDepth--;
          if (braceDepth <= 0) {
            j = maskedLines.length;
            break;
          }
        }
      }
    }
  }
  return undefined;
}

export function findSameFileDeclaration(
  text: string,
  word: string,
  receiver?: string,
): PureLineSpan | undefined {
  const maskedLines = maskCSharpCommentsAndStrings(text).split(/\r?\n/);
  const escaped = escapeRegex(word);

  if (receiver && receiver !== 'this') {
    const typeRe = new RegExp(
      `\\b(?:class|struct|interface|enum|record)\\s+(${escapeRegex(receiver)})\\b`,
    );
    const memberRe = new RegExp(
      `\\b(?:void|bool|byte|sbyte|char|decimal|double|float|int|uint|long|ulong|short|ushort|object|string|var|(?!(?:return|await|new)\\b)[A-Za-z_][A-Za-z0-9_<>,.\\[\\]?]*)\\s+(${escaped})\\s*(?:\\(|=|;|\\{|$)`,
    );
    return findMemberInTypeBlock(maskedLines, typeRe, memberRe);
  }

  const patterns = [
    new RegExp(`\\b(?:class|struct|interface|enum|record)\\s+(${escaped})\\b`),
    new RegExp(
      `\\b(?:void|bool|byte|sbyte|char|decimal|double|float|int|uint|long|ulong|short|ushort|object|string|var|(?!(?:return|await|new)\\b)[A-Za-z_][A-Za-z0-9_<>,.\\[\\]?]*)\\s+(${escaped})\\s*(?:\\(|=|;|\\{|$)`,
    ),
    new RegExp(`\\b(?:event)\\s+[A-Za-z_][A-Za-z0-9_<>,.\\[\\]?]*\\s+(${escaped})\\b`),
  ];

  for (let i = 0; i < maskedLines.length; i++) {
    const line = maskedLines[i];
    if (!line || /^\s*#/.test(line)) continue;
    for (const re of patterns) {
      const m = re.exec(line);
      if (m && m[1]) {
        const col = line.indexOf(m[1], m.index);
        if (col >= 0) {
          return { line: i, col, length: word.length };
        }
      }
    }
  }
  return undefined;
}

export function buildActiveBranchOccurrencePattern(word: string, receiver?: string): RegExp {
  const escaped = escapeRegex(word);
  return receiver
    ? new RegExp(`\\b${escapeRegex(receiver)}\\s*\\.\\s*(${escaped})\\b`)
    : new RegExp(`(?<!\\.)\\b(${escaped})\\b`);
}

export function findActiveBranchOccurrenceInText(
  rawText: string,
  projectDefines: ReadonlySet<string>,
  pattern: RegExp,
): { line: number; col: number } | undefined {
  const inactiveRanges = evaluateCSharpInactiveRanges(rawText, projectDefines);
  const maskedLines = maskCSharpCommentsAndStrings(rawText).split(/\r?\n/);

  for (let i = 0; i < maskedLines.length; i++) {
    if (inactiveRanges.some((r) => i >= r.startLine && i <= r.endLine)) continue;
    const line = maskedLines[i];
    if (/^\s*#/.test(line)) continue;
    const m = pattern.exec(line);
    if (m && m[1]) {
      const col = line.indexOf(m[1], m.index);
      if (col >= 0) {
        return { line: i, col };
      }
    }
  }
  return undefined;
}

export function findWorkspaceActiveBranchOccurrenceFile(
  projectRoot: string,
  currentNorm: string,
  openSet: ReadonlySet<string>,
  word: string,
  receiver?: string,
): { filePath: string; line: number; col: number } | undefined {
  const pattern = buildActiveBranchOccurrencePattern(word, receiver);
  const assetCsFiles = walkFilesFiltered(path.join(projectRoot, 'Assets'), (_, n) =>
    n.toLowerCase().endsWith('.cs'),
  );

  for (const csFile of assetCsFiles) {
    const norm = normalizePathKey(csFile);
    if (norm === currentNorm || openSet.has(norm)) continue;
    let rawText: string;
    try {
      rawText = fs.readFileSync(csFile, 'utf8');
    } catch {
      continue;
    }
    if (!rawText.includes(word)) continue;
    const projectDefines = collectCSharpProjectDefines(projectRoot, csFile);
    const hit = findActiveBranchOccurrenceInText(rawText, projectDefines, pattern);
    if (hit) {
      return { filePath: csFile, line: hit.line, col: hit.col };
    }
  }
  return undefined;
}

export function findWorkspaceCSharpDeclaration(
  projectRoot: string,
  word: string,
  receiver?: string,
): PureFileLocation | undefined {
  const targetType = receiver ?? word;
  const typeRe = new RegExp(
    `\\b(?:class|struct|interface|enum|record)\\s+(${escapeRegex(targetType)})\\b`,
  );
  const memberRe = receiver
    ? new RegExp(
        `\\b(?:void|bool|byte|sbyte|char|decimal|double|float|int|uint|long|ulong|short|ushort|object|string|(?!(?:return|await|new)\\b)[A-Za-z_][A-Za-z0-9_<>,.\\[\\]?]*)\\s+(${escapeRegex(word)})\\s*(?:\\(|=|;|\\{|$)`,
      )
    : undefined;

  const searchInFiles = (csFiles: string[]): PureFileLocation | undefined => {
    for (const csFile of csFiles) {
      let content: string;
      try {
        content = fs.readFileSync(csFile, 'utf8');
      } catch {
        continue;
      }
      const maskedLines = maskCSharpCommentsAndStrings(content).split(/\r?\n/);
      const loc = findMemberInTypeBlock(maskedLines, typeRe, memberRe);
      if (loc) {
        return { filePath: csFile, ...loc };
      }
    }
    return undefined;
  };

  const targetFileBaseLower = `${targetType.toLowerCase()}.cs`;
  const prioritizeByFileName = (files: string[]): string[] =>
    files.sort((a, b) => {
      const aExact = path.basename(a).toLowerCase() === targetFileBaseLower ? 0 : 1;
      const bExact = path.basename(b).toLowerCase() === targetFileBaseLower ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      return a.length - b.length;
    });

  const primaryFiles = prioritizeByFileName([
    ...walkFilesFiltered(path.join(projectRoot, 'Assets'), (_, n) =>
      n.toLowerCase().endsWith('.cs'),
    ),
    ...walkFilesFiltered(path.join(projectRoot, 'Packages'), (_, n) =>
      n.toLowerCase().endsWith('.cs'),
    ),
  ]);
  const primaryMatch = searchInFiles(primaryFiles);
  if (primaryMatch) return primaryMatch;

  if (receiver || /^[A-Z]/.test(word)) {
    const packageCacheFiles = prioritizeByFileName(
      walkFilesFiltered(path.join(projectRoot, 'Library', 'PackageCache'), (_, n) =>
        n.toLowerCase().endsWith('.cs'),
      ),
    );
    return searchInFiles(packageCacheFiles);
  }

  return undefined;
}
