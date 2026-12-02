import type { HlslSymbolEntry } from '../../../extension/src/contracts/index.ts';
import { findIdentifierColumn } from './hlslLexicalUtils.ts';
import type { HlslIncludeDirective } from './hlslScopeResolver.ts';

function isDeadZeroCondition(condText: string): boolean {
  return /^\(*\s*(?:0|false)\s*\)*$/i.test(condText.trim());
}

export function extractDefines(lines: string[], rawLines: string[], uri: string): HlslSymbolEntry[] {
  const out: HlslSymbolEntry[] = [];
  const preprocStack: Array<{ parentDead: boolean; isDead: boolean; knownFalseOnly: boolean }> = [];

  for (let i = 0; i < lines.length; i++) {
    let joined = lines[i];
    if (!/^\s*#/.test(joined)) continue;
    const startLine = i;
    while (joined.trimEnd().endsWith('\\') && i + 1 < lines.length) {
      joined = joined.replace(/\\\s*$/, '').trimEnd() + ' ' + lines[++i].trim();
    }

    const ifMatch = /^\s*#\s*if\s+(.+)$/.exec(joined);
    if (ifMatch) {
      const parentDead = preprocStack.length > 0 && preprocStack[preprocStack.length - 1].isDead;
      if (isDeadZeroCondition(ifMatch[1])) {
        preprocStack.push({ parentDead, isDead: true, knownFalseOnly: true });
      } else {
        preprocStack.push({ parentDead, isDead: parentDead, knownFalseOnly: false });
      }
      continue;
    }

    if (/^\s*#\s*(?:ifdef|ifndef)\b/.test(joined)) {
      const parentDead = preprocStack.length > 0 && preprocStack[preprocStack.length - 1].isDead;
      preprocStack.push({ parentDead, isDead: parentDead, knownFalseOnly: false });
      continue;
    }

    const elifMatch = /^\s*#\s*elif\s+(.+)$/.exec(joined);
    if (elifMatch) {
      if (preprocStack.length > 0) {
        const top = preprocStack[preprocStack.length - 1];
        if (isDeadZeroCondition(elifMatch[1])) {
          top.isDead = true;
        } else {
          top.isDead = top.parentDead;
          top.knownFalseOnly = false;
        }
      }
      continue;
    }

    if (/^\s*#\s*else\b/.test(joined)) {
      if (preprocStack.length > 0) {
        const top = preprocStack[preprocStack.length - 1];
        top.isDead = top.parentDead;
      }
      continue;
    }

    if (/^\s*#\s*endif\b/.test(joined)) {
      if (preprocStack.length > 0) {
        preprocStack.pop();
      }
      continue;
    }

    if (preprocStack.length > 0 && preprocStack[preprocStack.length - 1].isDead) {
      continue;
    }

    if (!/^\s*#\s*define\b/.test(joined)) continue;
    const m = /^\s*#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)(\([^)]*\))?(?:\s+(.*))?$/.exec(joined);
    if (!m) continue;
    const name = m[1];
    const params = m[2] ?? '';
    const body = (m[3] ?? '').trim();
    const origLine = rawLines[startLine] ?? lines[startLine];
    const cleanLine = lines[startLine] ?? origLine;
    const defPrefix = /^\s*#\s*define\s+/.exec(cleanLine);
    const col = findIdentifierColumn(cleanLine, name, defPrefix ? defPrefix[0].length : 0);
    out.push({
      name,
      kind: 'macro',
      signature: `#define ${name}${params}${body ? ' ' + body : ''}`,
      documentation: body ? `Expands to \`${body}\`` : `Preprocessor macro \`${name}\``,
      uri,
      line: startLine,
      column: col >= 0 ? col : 0,
    });
  }
  return out;
}

export function extractIncludes(lines: string[], rawLines: string[]): HlslIncludeDirective[] {
  const out: HlslIncludeDirective[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = /^\s*#\s*include(?:_with_pragmas)?\s*(["<])([^">]+)([">])/.exec(line);
    if (!m) continue;
    const origLine = rawLines[i] ?? line;
    const rawPath = m[2].trim();
    const pathStartColumn = origLine.indexOf(rawPath);
    out.push({
      rawPath,
      isAngleBracket: m[1] === '<',
      line: i,
      column: origLine.indexOf('#'),
      pathStartColumn: pathStartColumn >= 0 ? pathStartColumn : 0,
      pathEndColumn: pathStartColumn >= 0 ? pathStartColumn + rawPath.length : rawPath.length,
    });
  }
  return out;
}
