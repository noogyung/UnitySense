import fs from 'node:fs';
import { normalizePathKey } from '../../vfs/virtualPathResolver.ts';
import type { CustomEditorDirective } from './customEditorCache.ts';

const IGNORED_BASE_CLASSES = new Set([
  'ShaderGUI',
  'MaterialEditor',
  'Object',
  'IDisposable',
]);

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strip C/C#/ShaderLab line and block comments while preserving string literals and newlines.
 */
export function stripCommentsPreservingStrings(source: string): string {
  let out = '';
  let i = 0;
  const len = source.length;
  let inLineComment = false;
  let inBlockComment = false;
  let inString = false;
  let inVerbatimString = false;

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    if (inLineComment) {
      if (ch === '\n' || ch === '\r') {
        inLineComment = false;
        out += ch;
      } else {
        out += ' ';
      }
      i++;
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        out += '  ';
        i += 2;
      } else {
        out += ch === '\n' || ch === '\r' ? ch : ' ';
        i++;
      }
      continue;
    }

    if (inVerbatimString) {
      out += ch;
      if (ch === '"') {
        if (next === '"') {
          out += next;
          i += 2;
          continue;
        }
        inVerbatimString = false;
      }
      i++;
      continue;
    }

    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      out += '  ';
      i += 2;
      continue;
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true;
      out += '  ';
      i += 2;
      continue;
    }

    if (ch === '@' && next === '"') {
      inVerbatimString = true;
      out += '@"';
      i += 2;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }

    if (ch === '\'') {
      // Only treat single-line char literals ('x' or '\x') as char literals; leave lone apostrophes inert
      let j = i + 1;
      if (j < len && source[j] === '\\') {
        j += 2;
      } else if (j < len && source[j] !== '\n' && source[j] !== '\r') {
        j += 1;
      }
      if (j < len && source[j] === '\'') {
        out += source.slice(i, j + 1);
        i = j + 1;
        continue;
      }
      out += ch;
      i++;
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

interface CustomEditorDirectiveWithSpan extends CustomEditorDirective {
  directiveStartCol: number;
  directiveEndCol: number;
}

function extractCustomEditorDirectivesWithSpan(
  shaderText: string,
): CustomEditorDirectiveWithSpan[] {
  const withoutComments = stripCommentsPreservingStrings(shaderText);
  const withoutHlslBlocks = withoutComments.replace(
    /\b(?:HLSLPROGRAM|HLSLINCLUDE)[\s\S]*?\bENDHLSL\b|\b(?:CGPROGRAM|CGINCLUDE)[\s\S]*?\bENDCG\b/g,
    (block) => block.replace(/[^\r\n]/g, ' '),
  );

  const directives: CustomEditorDirectiveWithSpan[] = [];
  const editorRe =
    /\b(CustomEditorForRenderPipeline)\s+["']([^"']+)["'](?:\s+["'][^"']*["'])?|\b(CustomEditor)\s+["']([^"']+)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = editorRe.exec(withoutHlslBlocks)) !== null) {
    const kind = match[1] ? 'CustomEditorForRenderPipeline' : 'CustomEditor';
    const rawName = (match[2] ?? match[4] ?? '').trim();
    if (!rawName) continue;

    const fullMatch = match[0];
    const quoteMatch = /["']/.exec(fullMatch);
    const quoteIdx = quoteMatch ? quoteMatch.index : -1;
    const nameOffsetInMatch = fullMatch.indexOf(rawName, quoteIdx + 1);
    if (nameOffsetInMatch < 0) continue;

    const absStart = match.index + nameOffsetInMatch;
    const prefix = withoutHlslBlocks.slice(0, absStart);
    const lastNewline = prefix.lastIndexOf('\n');
    const line = prefix.split('\n').length - 1;
    const startCol = lastNewline < 0 ? absStart : absStart - lastNewline - 1;

    const kwPrefix = withoutHlslBlocks.slice(0, match.index);
    const kwLastNewline = kwPrefix.lastIndexOf('\n');
    const directiveStartCol = kwLastNewline < 0 ? match.index : match.index - kwLastNewline - 1;
    const directiveEndCol = directiveStartCol + fullMatch.length;

    directives.push({
      kind,
      name: rawName,
      line,
      startCol,
      endCol: startCol + rawName.length,
      directiveStartCol,
      directiveEndCol,
    });
  }

  return directives;
}

/**
 * Extract CustomEditor and CustomEditorForRenderPipeline directives with exact 0-based line/column spans.
 * Ignores comments and HLSL/CG program/include blocks while preserving line/column offsets.
 */
export function extractCustomEditorDirectives(shaderText: string): CustomEditorDirective[] {
  return extractCustomEditorDirectivesWithSpan(shaderText).map(
    ({ kind, name, line, startCol, endCol }) => ({
      kind,
      name,
      line,
      startCol,
      endCol,
    }),
  );
}

/**
 * Extract CustomEditor and CustomEditorForRenderPipeline class names from ShaderLab text.
 * Ignores comments and HLSL/CG program/include blocks.
 */
export function extractCustomEditorNames(shaderText: string): string[] {
  const names = new Set<string>();
  for (const d of extractCustomEditorDirectives(shaderText)) {
    names.add(d.name);
  }
  return Array.from(names);
}

/**
 * Returns the 0-based line text without splitting the entire document, used for O(1) F12 pre-checks.
 */
function sliceLineAt(text: string, targetLine: number): string {
  if (targetLine < 0) return '';
  let line = 0;
  let start = 0;
  while (line < targetLine) {
    const nl = text.indexOf('\n', start);
    if (nl < 0) return '';
    start = nl + 1;
    line++;
  }
  const end = text.indexOf('\n', start);
  return end < 0 ? text.slice(start) : text.slice(start, end);
}

/**
 * Find CustomEditor or CustomEditorForRenderPipeline directive at the given 0-based cursor position.
 */
export function findCustomEditorAtPosition(
  shaderText: string,
  line: number,
  character: number,
): CustomEditorDirective | null {
  // Fast-path: avoid 4x full-document comment/HLSL stripping on regular HLSL F12 / Ctrl+Click
  if (!/\bCustomEditor(?:ForRenderPipeline)?\b/i.test(sliceLineAt(shaderText, line))) {
    return null;
  }
  for (const dir of extractCustomEditorDirectivesWithSpan(shaderText)) {
    if (
      dir.line === line &&
      character >= dir.directiveStartCol &&
      character <= dir.directiveEndCol
    ) {
      return {
        kind: dir.kind,
        name: dir.name,
        line: dir.line,
        startCol: dir.startCol,
        endCol: dir.endCol,
      };
    }
  }

  return null;
}

export function splitClassName(fullName: string): { namespacePrefix: string | null; simpleName: string } {
  const trimmed = fullName.trim();
  const lastDot = trimmed.lastIndexOf('.');
  if (lastDot < 0) {
    return { namespacePrefix: null, simpleName: trimmed };
  }
  return {
    namespacePrefix: trimmed.slice(0, lastDot),
    simpleName: trimmed.slice(lastDot + 1),
  };
}

export function hasMatchingNamespace(cleanCsText: string, expectedNamespace: string): boolean {
  const directRe = new RegExp(
    `\\bnamespace\\s+${escapeRegExp(expectedNamespace)}\\s*[\\{;]`,
  );
  if (directRe.test(cleanCsText)) {
    return true;
  }

  const segments = expectedNamespace.split('.');
  if (segments.length <= 1) {
    return false;
  }

  // Check nested namespace declarations: namespace A { ... namespace B {
  let searchFrom = 0;
  for (const seg of segments) {
    const segRe = new RegExp(`\\bnamespace\\s+${escapeRegExp(seg)}\\s*\\{`);
    const slice = cleanCsText.slice(searchFrom);
    const m = segRe.exec(slice);
    if (!m) {
      return false;
    }
    searchFrom += m.index + m[0].length;
  }
  return true;
}

export function matchesClassInCs(
  cleanCsText: string,
  simpleName: string,
  namespacePrefix: string | null,
): boolean {
  const classDeclRe = new RegExp(`\\bclass\\s+${escapeRegExp(simpleName)}\\b`);
  if (!classDeclRe.test(cleanCsText)) {
    return false;
  }
  if (namespacePrefix && !hasMatchingNamespace(cleanCsText, namespacePrefix)) {
    return false;
  }
  return true;
}

export function extractBaseClassName(cleanCsText: string, simpleName: string): string | null {
  const declRe = new RegExp(
    `\\bclass\\s+${escapeRegExp(simpleName)}(?:\\s*<[^>]+>)?\\s*:\\s*([A-Za-z_][A-Za-z0-9_.]*)`,
  );
  const match = declRe.exec(cleanCsText);
  if (!match) return null;

  const baseRaw = match[1].trim();
  const baseSimple = baseRaw.includes('.') ? baseRaw.slice(baseRaw.lastIndexOf('.') + 1) : baseRaw;
  if (IGNORED_BASE_CLASSES.has(baseSimple)) {
    return null;
  }
  if (/^I[A-Z]/.test(baseSimple)) {
    return null;
  }
  return baseRaw;
}

export function extractStaticHelperNames(cleanCsText: string): string[] {
  const helpers = new Set<string>();
  const helperRe =
    /\b((?:[A-Za-z_][A-Za-z0-9_]*)?(?:GUI|Properties|PropertyNames|Property|ShaderProperty|ShaderPropertyId|ShaderUtils|Keywords|UIBlock|Section|Ids|IDs|Constants))\s*\./g;
  let match: RegExpExecArray | null;
  while ((match = helperRe.exec(cleanCsText)) !== null) {
    helpers.add(match[1]);
  }
  const ctorRe = /\bnew\s+([A-Za-z_][A-Za-z0-9_]*(?:UIBlock|Section|GUI))\s*\(/g;
  while ((match = ctorRe.exec(cleanCsText)) !== null) {
    helpers.add(match[1]);
  }
  return Array.from(helpers);
}

export function extractPropertyRefsFromCs(cleanCsText: string, target: Set<string>): void {
  const underscoreStringRe = /"(_[A-Za-z0-9_]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = underscoreStringRe.exec(cleanCsText)) !== null) {
    target.add(match[1]);
  }

  const apiStringRe =
    /\b(?:FindProperty|PropertyToID|HasProperty|(?:Get|Set|Has)(?:Float|Int|Integer|Color|Vector|Texture|Matrix|Buffer))\s*\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g;
  while ((match = apiStringRe.exec(cleanCsText)) !== null) {
    target.add(match[1]);
  }
}

export function readCsCleanText(
  filePath: string,
  textCache: Map<string, string>,
): string | null {
  const key = normalizePathKey(filePath);
  const cached = textCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const clean = stripCommentsPreservingStrings(raw);
    textCache.set(key, clean);
    return clean;
  } catch {
    return null;
  }
}

export function findClassDeclarationSpan(
  cleanCsText: string,
  simpleName: string,
): { line: number; column: number; endColumn: number } {
  const declRe = new RegExp(`\\bclass\\s+(${escapeRegExp(simpleName)})\\b`);
  const match = declRe.exec(cleanCsText);
  if (!match) {
    return { line: 0, column: 0, endColumn: 0 };
  }
  const offset = match.index + match[0].lastIndexOf(match[1]);
  const prefix = cleanCsText.slice(0, offset);
  const lastNewline = prefix.lastIndexOf('\n');
  const line = prefix.split('\n').length - 1;
  const column = lastNewline < 0 ? offset : offset - lastNewline - 1;
  return { line, column, endColumn: column + simpleName.length };
}
