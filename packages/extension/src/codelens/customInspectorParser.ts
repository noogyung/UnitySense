import { maskCSharpCommentsAndStrings } from '../core/csharpLexer.ts';

export interface CustomInspectorFieldRef {
  fieldName: string;
  filePath: string;
  editorClassName: string;
  line: number;
  column: number;
  endColumn: number;
}

export interface CustomInspectorDescriptor {
  targetClassName: string;
  editorClassName: string;
  filePath: string;
  line: number;
  column: number;
  endColumn: number;
  editorForChildClasses: boolean;
  isInEditorFolder: boolean;
  fieldRefs: CustomInspectorFieldRef[];
}

/** Narrow lookup interface (ISP/DIP) consumed by `UnityAssetUsageCodeLensProvider`. */
export interface ICustomInspectorLookup {
  getInspectorsForTarget(targetClassName: string): readonly CustomInspectorDescriptor[];
  getFieldReferencesForTarget(
    targetClassName: string,
    fieldName: string,
  ): readonly CustomInspectorFieldRef[];
}

const CUSTOM_EDITOR_ATTR_RE =
  /\[\s*(?:UnityEditor\s*\.\s*)?CustomEditor(?:Attribute)?\s*\(\s*typeof\s*\(\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\)(?:\s*,\s*(true|false))?\s*\)\s*\]/g;
const CLASS_DECL_RE =
  /\b(?:public|internal|private|protected|sealed|abstract|partial|\s)+class\s+([A-Za-z_][A-Za-z0-9_]*)\b/;
const FIND_PROPERTY_STR_RE =
  /\bFindProperty(?:Relative)?\s*\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g;
const FIND_PROPERTY_NAMEOF_RE =
  /\bFindProperty(?:Relative)?\s*\(\s*nameof\s*\(\s*(?:[A-Za-z_][A-Za-z0-9_]*\s*\.\s*)*([A-Za-z_][A-Za-z0-9_]*)\s*\)/g;

function offsetToLineCol(text: string, offset: number): { line: number; column: number } {
  const prefix = text.slice(0, offset);
  const lastNl = prefix.lastIndexOf('\n');
  const line = prefix.split('\n').length - 1;
  const column = lastNl < 0 ? offset : offset - lastNl - 1;
  return { line, column };
}

function findMatchingBraceEnd(maskedText: string, openBraceIdx: number): number {
  let depth = 1;
  let i = openBraceIdx + 1;
  while (i < maskedText.length && depth > 0) {
    const ch = maskedText[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    i++;
  }
  return i;
}

function collectFieldRefsInRange(
  sourceText: string,
  maskedText: string,
  startOffset: number,
  endOffset: number,
  filePath: string,
  editorClassName: string,
): CustomInspectorFieldRef[] {
  const refs: CustomInspectorFieldRef[] = [];
  const seen = new Set<string>();
  const sliceRaw = sourceText.slice(startOffset, endOffset);
  const sliceMasked = maskedText.slice(startOffset, endOffset);

  const pushRef = (fieldName: string, absOffset: number) => {
    const { line, column } = offsetToLineCol(sourceText, absOffset);
    const key = `${line}:${column}:${fieldName}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({
      fieldName,
      filePath,
      editorClassName,
      line,
      column,
      endColumn: column + fieldName.length,
    });
  };

  // String-literal FindProperty("field"): match on raw slice only when the call itself is not masked (commented out).
  FIND_PROPERTY_STR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FIND_PROPERTY_STR_RE.exec(sliceRaw)) !== null) {
    const maskedHead = sliceMasked.slice(m.index, m.index + 12);
    if (!maskedHead.startsWith('FindProperty')) continue;
    const fieldName = m[1];
    const nameOffsetInMatch = m[0].indexOf(`"${fieldName}"`) + 1;
    pushRef(fieldName, startOffset + m.index + nameOffsetInMatch);
  }

  // nameof(Target.field) / nameof(field): match directly on masked slice (comments/strings already masked).
  FIND_PROPERTY_NAMEOF_RE.lastIndex = 0;
  while ((m = FIND_PROPERTY_NAMEOF_RE.exec(sliceMasked)) !== null) {
    const fieldName = m[1];
    const nameOffsetInMatch = m[0].lastIndexOf(fieldName);
    pushRef(fieldName, startOffset + m.index + nameOffsetInMatch);
  }

  return refs;
}

/**
 * Parses C# source for `[CustomEditor(typeof(TargetClass))]` declarations and
 * extracts `FindProperty("...")` / `FindPropertyRelative("...")` / `nameof(...)` field references.
 */
export function parseCustomInspectorFile(
  filePath: string,
  sourceText: string,
): CustomInspectorDescriptor[] {
  if (!sourceText.includes('CustomEditor')) return [];

  const masked = maskCSharpCommentsAndStrings(sourceText);
  const isInEditorFolder = /[\\/]Editor[\\/]/i.test(filePath);
  const descriptors: CustomInspectorDescriptor[] = [];

  CUSTOM_EDITOR_ATTR_RE.lastIndex = 0;
  let attrMatch: RegExpExecArray | null;
  while ((attrMatch = CUSTOM_EDITOR_ATTR_RE.exec(masked)) !== null) {
    const rawTarget = attrMatch[1].trim();
    const lastDot = rawTarget.lastIndexOf('.');
    const targetClassName = lastDot >= 0 ? rawTarget.slice(lastDot + 1) : rawTarget;
    if (!targetClassName) continue;
    const editorForChildClasses = attrMatch[2] === 'true';

    // Look ahead from the attribute end for the immediately following class declaration
    const lookaheadStart = attrMatch.index + attrMatch[0].length;
    const lookaheadWindow = masked.slice(lookaheadStart, lookaheadStart + 600);
    const classMatch = CLASS_DECL_RE.exec(lookaheadWindow);
    if (!classMatch) continue;

    // Ensure no semicolon or brace separates the attribute from the class declaration
    const between = lookaheadWindow.slice(0, classMatch.index);
    if (between.includes(';') || between.includes('{') || between.includes('}')) continue;

    const editorClassName = classMatch[1];
    const classNameOffset = lookaheadStart + classMatch.index + classMatch[0].lastIndexOf(editorClassName);
    const { line, column } = offsetToLineCol(sourceText, classNameOffset);
    const openBrace = masked.indexOf('{', lookaheadStart + classMatch.index + classMatch[0].length);
    const bodyEnd = openBrace >= 0 ? findMatchingBraceEnd(masked, openBrace) : masked.length;

    const fieldRefs =
      openBrace >= 0
        ? collectFieldRefsInRange(
            sourceText,
            masked,
            openBrace,
            bodyEnd,
            filePath,
            editorClassName,
          )
        : [];

    descriptors.push({
      targetClassName,
      editorClassName,
      filePath,
      line,
      column,
      endColumn: column + editorClassName.length,
      editorForChildClasses,
      isInEditorFolder,
      fieldRefs,
    });
  }

  return descriptors;
}
