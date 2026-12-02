export interface PurePosition {
  line: number;
  character: number;
}

export interface PureRange {
  start: PurePosition;
  end: PurePosition;
}

export type PureTextEdit =
  | { kind: 'insert'; position: PurePosition; text: string }
  | { kind: 'replace'; range: PureRange; text: string };

export interface PureCodeActionResult {
  title: string;
  kind: 'quickfix' | 'refactor';
  isPreferred?: boolean;
  edits: PureTextEdit[];
}

export interface EnclosingClassInfo {
  classOpenBraceOffset: number;
  classCloseBraceOffset: number;
}

/**
 * Escapes special regular-expression characters in a literal string.
 */
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Converts a 0-based character offset in `text` to a 0-based `{ line, character }` position.
 */
export function offsetToPosition(text: string, offset: number): PurePosition {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 0;
  let lastLineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10 /* '\n' */) {
      line++;
      lastLineStart = i + 1;
    }
  }
  return { line, character: clamped - lastLineStart };
}

/**
 * Checks whether `fieldName` is already declared at top level of the masked class body.
 */
export function hasClassMemberFieldDeclaration(maskedClassBody: string, fieldName: string): boolean {
  const topLevelChunks: string[] = [];
  let depth = 0;
  for (let i = 0; i < maskedClassBody.length; i++) {
    const ch = maskedClassBody[i];
    if (ch === '{') {
      if (depth === 0) {
        topLevelChunks.push(';');
      }
      depth++;
    } else if (ch === '}') {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0) {
      topLevelChunks.push(ch);
    }
  }
  const topLevelOnly = topLevelChunks.join('');
  const escapedField = escapeRegExp(fieldName);
  const memberFieldRegex = new RegExp(
    `(?:^|[;\\n{}])\\s*(?:\\[[^\\]]*\\]\\s*)*(?:(?:private|public|protected|internal|static|readonly|volatile|new)\\s+)*[A-Za-z_][A-Za-z0-9_.<>?\\[\\],\\s]*\\b${escapedField}\\s*[;=]`,
  );
  return memberFieldRegex.test(topLevelOnly);
}
