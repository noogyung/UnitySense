import { maskCSharpCommentsAndStrings } from '../core/csharpLexer.ts';

export interface CSharpCodeDeclarations {
  classes: Array<{ className: string; line: number }>;
  serializedFields: Array<{ fieldName: string; line: number; className?: string }>;
  methods: Array<{ methodName: string; line: number; className?: string }>;
}

const SERIALIZE_FIELD_ATTR_REGEX = /\b(?:field\s*:\s*)?(?:UnityEngine\.)?SerializeField\b/;
const CSHARP_TYPE_PATTERN =
  '[A-Za-z_][A-Za-z0-9_.?\\[\\]]*(?:\\s*<[^<>]*(?:<[^<>]*>[^<>]*)*>)?(?:\\[\\]|\\?)*';
const CSHARP_METHOD_REGEX = new RegExp(
  `^(?:(?:public|private|protected|internal|virtual|override|async|static|sealed|new|unsafe|extern|partial)\\s+)*(${CSHARP_TYPE_PATTERN})\\s+([A-Za-z_][A-Za-z0-9_]*)(?:\\s*<[^<>]+>)?\\s*\\(`,
);
const CSHARP_FIELD_REGEX = new RegExp(
  `^(?:(?:public|private|protected|internal|readonly|volatile|new)\\s+)*(${CSHARP_TYPE_PATTERN})\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*(?:=|;)`,
);
const CSHARP_AUTOPROP_REGEX = new RegExp(
  `^(?:(?:public|private|protected|internal|virtual|override|new)\\s+)*${CSHARP_TYPE_PATTERN}\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*\\{\\s*get\\b`,
);
const CSHARP_ALLMAN_AUTOPROP_HEADER_REGEX = new RegExp(
  `^(?:(?:public|private|protected|internal|virtual|override|new)\\s+)*(${CSHARP_TYPE_PATTERN})\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*(\\{)?$`,
);

const NON_METHOD_KEYWORDS = new Set([
  'if', 'for', 'foreach', 'while', 'switch', 'catch', 'using', 'lock', 'return', 'throw',
  'else', 'new', 'class', 'struct', 'interface', 'enum', 'namespace', 'get', 'set', 'add', 'remove',
]);

interface PendingAutoProp {
  fieldName: string;
  line: number;
  className: string;
  openedBrace: boolean;
}

interface ClassScope {
  className: string;
  memberBraceDepth: number;
}

function consumeAttributesOnLine(
  trimmedLine: string,
  initialBracketDepth: number,
): {
  rest: string;
  hasSerializeField: boolean;
  bracketDepth: number;
} {
  let i = 0;
  let depth = initialBracketDepth;
  let hasSerializeField = false;
  let attrStart = depth > 0 ? 0 : -1;

  while (i < trimmedLine.length) {
    if (depth === 0) {
      while (i < trimmedLine.length && /\s/.test(trimmedLine[i])) i++;
      if (i >= trimmedLine.length || trimmedLine[i] !== '[') {
        break;
      }
      attrStart = i;
      depth = 1;
      i++;
    } else {
      const ch = trimmedLine[i];
      if (ch === '[') {
        depth++;
      } else if (ch === ']') {
        depth--;
        if (depth === 0) {
          const attrSegment = trimmedLine.slice(attrStart, i + 1);
          if (SERIALIZE_FIELD_ATTR_REGEX.test(attrSegment)) {
            hasSerializeField = true;
          }
          attrStart = -1;
        }
      }
      i++;
    }
  }

  if (depth > 0 && attrStart >= 0) {
    const partialAttr = trimmedLine.slice(attrStart);
    if (SERIALIZE_FIELD_ATTR_REGEX.test(partialAttr)) {
      hasSerializeField = true;
    }
    return {
      rest: '',
      hasSerializeField,
      bracketDepth: depth,
    };
  }

  return {
    rest: trimmedLine.slice(i).trim(),
    hasSerializeField,
    bracketDepth: 0,
  };
}

function resolvePendingAutoProp(
  pendingAutoProp: PendingAutoProp,
  rest: string,
  serializedFields: CSharpCodeDeclarations['serializedFields'],
): { nextPending: PendingAutoProp | null; handled: boolean } {
  if (!pendingAutoProp.openedBrace) {
    if (/^\{\s*get\b/.test(rest)) {
      serializedFields.push({
        fieldName: pendingAutoProp.fieldName,
        line: pendingAutoProp.line,
        className: pendingAutoProp.className,
      });
      return { nextPending: null, handled: true };
    }
    if (rest === '{') {
      return {
        nextPending: { ...pendingAutoProp, openedBrace: true },
        handled: true,
      };
    }
    return { nextPending: null, handled: false };
  }

  if (/^get\b/.test(rest)) {
    serializedFields.push({
      fieldName: pendingAutoProp.fieldName,
      line: pendingAutoProp.line,
      className: pendingAutoProp.className,
    });
    return { nextPending: null, handled: true };
  }
  return { nextPending: null, handled: false };
}

export function parseCSharpDeclarations(sourceText: string): CSharpCodeDeclarations {
  const classes: CSharpCodeDeclarations['classes'] = [];
  const serializedFields: CSharpCodeDeclarations['serializedFields'] = [];
  const methods: CSharpCodeDeclarations['methods'] = [];

  const lines = maskCSharpCommentsAndStrings(sourceText).split(/\r?\n/);
  let pendingSerializeField = false;
  let attrBracketDepth = 0;
  let pendingAutoProp: PendingAutoProp | null = null;
  let braceDepth = 0;
  let pendingClass: ClassScope | null = null;
  const classStack: ClassScope[] = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      continue;
    }

    const { rest, hasSerializeField, bracketDepth: nextAttrDepth } = consumeAttributesOnLine(
      trimmed,
      attrBracketDepth,
    );
    attrBracketDepth = nextAttrDepth;
    if (hasSerializeField) {
      pendingSerializeField = true;
    }

    if (attrBracketDepth > 0) {
      continue;
    }

    let handledAutoProp = false;
    if (pendingAutoProp && rest.length > 0) {
      const resolved = resolvePendingAutoProp(pendingAutoProp, rest, serializedFields);
      pendingAutoProp = resolved.nextPending;
      handledAutoProp = resolved.handled;
    }

    if (!handledAutoProp && rest.length > 0) {
      const classMatch =
        /^(?:public|internal|private|protected|abstract|sealed|static|partial|\s)*\bclass\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(
          rest,
        );
      const currentClass = classStack[classStack.length - 1];
      if (classMatch) {
        classes.push({ className: classMatch[1], line: i });
        pendingSerializeField = false;
        pendingClass = { className: classMatch[1], memberBraceDepth: -1 };
      } else if (currentClass && braceDepth === currentClass.memberBraceDepth) {
        const methodMatch = CSHARP_METHOD_REGEX.exec(rest);
        if (
          methodMatch &&
          !NON_METHOD_KEYWORDS.has(methodMatch[1]) &&
          !NON_METHOD_KEYWORDS.has(methodMatch[2])
        ) {
          methods.push({ methodName: methodMatch[2], line: i, className: currentClass.className });
          pendingSerializeField = false;
        } else {
          const isPublicField =
            /\bpublic\b/.test(rest) && !/\b(?:static|const|readonly)\b/.test(rest);
          const fieldMatch = CSHARP_FIELD_REGEX.exec(rest);
          const autoPropMatch = pendingSerializeField ? CSHARP_AUTOPROP_REGEX.exec(rest) : null;
          const allmanPropMatch =
            pendingSerializeField && !rest.includes('(') && !rest.includes('=') && !rest.includes(';')
              ? CSHARP_ALLMAN_AUTOPROP_HEADER_REGEX.exec(rest)
              : null;

          if (
            fieldMatch &&
            !NON_METHOD_KEYWORDS.has(fieldMatch[1]) &&
            !NON_METHOD_KEYWORDS.has(fieldMatch[2]) &&
            (pendingSerializeField || isPublicField) &&
            !rest.split('=')[0].includes('(')
          ) {
            serializedFields.push({
              fieldName: fieldMatch[2],
              line: i,
              className: currentClass.className,
            });
            pendingSerializeField = false;
          } else if (autoPropMatch && !rest.includes('(')) {
            serializedFields.push({
              fieldName: autoPropMatch[1],
              line: i,
              className: currentClass.className,
            });
            pendingSerializeField = false;
          } else if (
            allmanPropMatch &&
            !NON_METHOD_KEYWORDS.has(allmanPropMatch[1]) &&
            !NON_METHOD_KEYWORDS.has(allmanPropMatch[2])
          ) {
            pendingAutoProp = {
              fieldName: allmanPropMatch[2],
              line: i,
              className: currentClass.className,
              openedBrace: Boolean(allmanPropMatch[3]),
            };
            pendingSerializeField = false;
          } else {
            pendingSerializeField = false;
          }
        }
      }
    }

    for (const ch of trimmed) {
      if (ch === '{') {
        braceDepth++;
        if (pendingClass) {
          pendingClass.memberBraceDepth = braceDepth;
          classStack.push(pendingClass);
          pendingClass = null;
        }
      } else if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
        while (
          classStack.length > 0 &&
          braceDepth < classStack[classStack.length - 1].memberBraceDepth
        ) {
          classStack.pop();
        }
      }
    }
  }

  return { classes, serializedFields, methods };
}
