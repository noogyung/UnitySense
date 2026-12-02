import {
  type EnclosingClassInfo,
  type PureCodeActionResult,
  type PureTextEdit,
  escapeRegExp,
  hasClassMemberFieldDeclaration,
  offsetToPosition,
} from './csharpFixTypes.ts';
import {
  extractMethodBodyText,
  findEnclosingMethodName,
  findMethodBodyStart,
  sliceLineRange,
} from './csharpMethodNavigator.ts';

const PERF_CRITICAL_METHOD_NAMES = new Set([
  'Update',
  'FixedUpdate',
  'LateUpdate',
  'OnGUI',
  'OnRenderObject',
  'OnAnimatorIK',
]);

function resolveCacheFieldName(
  text: string,
  maskedLines: string[],
  maskedText: string,
  classCtx: EnclosingClassInfo,
  baseName: string,
  callKindSuffix: string,
  initExpression: string,
): string {
  const maskedClassBody = maskedText.slice(classCtx.classOpenBraceOffset + 1, classCtx.classCloseBraceOffset);
  const classStartPos = offsetToPosition(text, classCtx.classOpenBraceOffset);
  const classEndPos = offsetToPosition(text, classCtx.classCloseBraceOffset);
  const awakeBody = findMethodBodyStart(
    maskedLines,
    classStartPos,
    classEndPos,
    'Awake',
  );
  const awakeBodyText =
    awakeBody !== null
      ? extractMethodBodyText(maskedLines, awakeBody, classEndPos)
      : null;
  const normalizedInit = initExpression.replace(/\s+/g, '');

  const canReuse = (candidate: string): boolean => {
    if (!hasClassMemberFieldDeclaration(maskedClassBody, candidate)) {
      return true;
    }
    if (awakeBodyText === null) {
      return true;
    }
    const escaped = escapeRegExp(candidate);
    const anyAssign = new RegExp(`\\b${escaped}\\s*=(?!=)`).test(awakeBodyText);
    if (!anyAssign) {
      return true;
    }
    const sameInit = new RegExp(`\\b${escaped}\\s*=(?!=)\\s*${escapeRegExp(normalizedInit)}`).test(
      awakeBodyText.replace(/\s+/g, ''),
    );
    return sameInit;
  };

  if (canReuse(baseName)) return baseName;
  if (callKindSuffix) {
    const suffixed = `${baseName}${callKindSuffix}`;
    if (canReuse(suffixed)) return suffixed;
    for (let idx = 2; idx < 100; idx++) {
      const numbered = `${suffixed}${idx}`;
      if (canReuse(numbered)) return numbered;
    }
  }
  for (let idx = 2; idx < 100; idx++) {
    const numbered = `${baseName}${idx}`;
    if (canReuse(numbered)) return numbered;
  }
  return baseName;
}

function buildCacheInAwakeEdits(
  text: string,
  lines: string[],
  maskedLines: string[],
  maskedText: string,
  lineIdx: number,
  classCtx: EnclosingClassInfo,
  opts: {
    replacements: Array<{ start: number; end: number }>;
    fieldType: string;
    fieldName: string;
    initExpression: string;
  },
): PureTextEdit[] {
  const { replacements, fieldType, fieldName, initExpression } = opts;
  const classStartPos = offsetToPosition(text, classCtx.classOpenBraceOffset);
  const classEndPos = offsetToPosition(text, classCtx.classCloseBraceOffset);
  const isSingleLineClass = classStartPos.line === classEndPos.line;
  const classBodyInsertPos = isSingleLineClass
    ? { line: classStartPos.line, character: classStartPos.character + 1 }
    : { line: classStartPos.line + 1, character: 0 };
  const classBodyInsertPrefix = isSingleLineClass ? '\n' : '';
  const indent = '    ';
  const edits: PureTextEdit[] = [];

  const maskedClassBody = maskedText.slice(classCtx.classOpenBraceOffset + 1, classCtx.classCloseBraceOffset);
  if (!hasClassMemberFieldDeclaration(maskedClassBody, fieldName)) {
    edits.push({
      kind: 'insert',
      position: classBodyInsertPos,
      text: `${classBodyInsertPrefix}${indent}private ${fieldType} ${fieldName};\n`,
    });
  }

  const awakeBody = findMethodBodyStart(maskedLines, classStartPos, classEndPos, 'Awake');
  if (awakeBody !== null) {
    const awakeBodyText = extractMethodBodyText(maskedLines, awakeBody, classEndPos);
    const alreadyAssigned = new RegExp(`\\b${escapeRegExp(fieldName)}\\s*=(?!=)`).test(awakeBodyText);
    if (!alreadyAssigned) {
      if (awakeBody.kind === 'expression') {
        const rawExpr = sliceLineRange(
          lines,
          awakeBody.arrowLine,
          awakeBody.arrowCol + 2,
          awakeBody.semiLine,
          awakeBody.semiCol,
        ).trim();
        const methodIndent = /^(\s*)/.exec(lines[awakeBody.arrowLine] ?? '')?.[1] ?? indent;
        const stmtPrefix = awakeBody.isNonVoid ? 'return ' : '';
        const exprBlock = rawExpr
          ? `{\n${methodIndent}${indent}${fieldName} = ${initExpression};\n${methodIndent}${indent}${stmtPrefix}${rawExpr};\n${methodIndent}}`
          : `{\n${methodIndent}${indent}${fieldName} = ${initExpression};\n${methodIndent}}`;
        edits.push({
          kind: 'replace',
          range: {
            start: { line: awakeBody.arrowLine, character: awakeBody.arrowCol },
            end: { line: awakeBody.semiLine, character: awakeBody.semiCol + 1 },
          },
          text: exprBlock,
        });
      } else if (awakeBody.sameLineCloseCol !== undefined) {
        const lineStr = lines[awakeBody.openLine] ?? '';
        const inner = lineStr.slice(awakeBody.openCol + 1, awakeBody.sameLineCloseCol).trim();
        const methodIndent = /^(\s*)/.exec(lineStr)?.[1] ?? indent;
        const innerLines = inner
          ? `\n${methodIndent}${indent}${fieldName} = ${initExpression};\n${methodIndent}${indent}${inner}\n${methodIndent}`
          : `\n${methodIndent}${indent}${fieldName} = ${initExpression};\n${methodIndent}`;
        edits.push({
          kind: 'replace',
          range: {
            start: { line: awakeBody.openLine, character: awakeBody.openCol + 1 },
            end: { line: awakeBody.openLine, character: awakeBody.sameLineCloseCol },
          },
          text: innerLines,
        });
      } else {
        edits.push({
          kind: 'insert',
          position: { line: awakeBody.openLine + 1, character: 0 },
          text: `${indent}${indent}${fieldName} = ${initExpression};\n`,
        });
      }
    }
  } else {
    edits.push({
      kind: 'insert',
      position: classBodyInsertPos,
      text: `\n${indent}private void Awake()\n${indent}{\n${indent}${indent}${fieldName} = ${initExpression};\n${indent}}\n`,
    });
  }

  for (const rep of replacements) {
    edits.push({
      kind: 'replace',
      range: {
        start: { line: lineIdx, character: rep.start },
        end: { line: lineIdx, character: rep.end },
      },
      text: fieldName,
    });
  }

  return edits;
}

/**
 * Computes a QuickFix to cache `GetComponent<T>()` / `GetComponentInChildren<T>()` /
 * `GetComponentInParent<T>()` in `Awake()` when called inside a performance-critical lifecycle method.
 */
export function computeCacheComponentFix(
  text: string,
  lines: string[],
  maskedLines: string[],
  maskedText: string,
  lineIdx: number,
  charIdx: number,
  maskedLine: string,
  classCtx: EnclosingClassInfo,
): PureCodeActionResult | null {
  const enclosingMethod = findEnclosingMethodName(maskedLines, lineIdx, charIdx);
  if (!enclosingMethod || !PERF_CRITICAL_METHOD_NAMES.has(enclosingMethod)) {
    return null;
  }

  const gcMatch =
    /\b(?:(?:this\s*\.\s*)?(?:gameObject|transform)\s*\.\s*|this\s*\.\s*)?(GetComponent(?:InChildren|InParent)?)\s*<\s*([A-Za-z_][A-Za-z0-9_.]*)\s*>\s*\(\s*\)/.exec(
      maskedLine,
    );
  if (!gcMatch) return null;

  // Skip external receivers like `other.GetComponent<T>()` or `other.gameObject.GetComponent<T>()`
  const beforeCall = maskedLine.slice(0, gcMatch.index);
  if (/\.\s*$/.test(beforeCall)) return null;

  const callMethod = gcMatch[1];
  const typeName = gcMatch[2];
  const shortType = typeName.includes('.') ? typeName.slice(typeName.lastIndexOf('.') + 1) : typeName;
  const baseFieldName = `_cached${shortType}`;
  const initExpression = `${callMethod}<${typeName}>()`;
  const callKindSuffix = callMethod.startsWith('GetComponentIn')
    ? callMethod.slice('GetComponent'.length)
    : '';
  const fieldName = resolveCacheFieldName(
    text,
    maskedLines,
    maskedText,
    classCtx,
    baseFieldName,
    callKindSuffix,
    initExpression,
  );

  const edits = buildCacheInAwakeEdits(text, lines, maskedLines, maskedText, lineIdx, classCtx, {
    replacements: [{ start: gcMatch.index, end: gcMatch.index + gcMatch[0].length }],
    fieldType: typeName,
    fieldName,
    initExpression,
  });

  return {
    title: `[UnitySense] Awake()에 '${shortType}' 컴포넌트 캐싱 (${fieldName})`,
    kind: 'quickfix',
    isPreferred: true,
    edits,
  };
}

/**
 * Computes a QuickFix to cache `Camera.main` in `Awake()` (UB1001 / performance-critical methods).
 */
export function computeCacheCameraMainFix(
  text: string,
  lines: string[],
  maskedLines: string[],
  maskedText: string,
  lineIdx: number,
  charIdx: number,
  maskedLine: string,
  classCtx: EnclosingClassInfo,
  hasUb1001Diag: boolean,
): PureCodeActionResult | null {
  const enclosingMethod = findEnclosingMethodName(maskedLines, lineIdx, charIdx);
  if (enclosingMethod === 'Awake') {
    return null;
  }
  const isPerfCriticalMethod = Boolean(enclosingMethod && PERF_CRITICAL_METHOD_NAMES.has(enclosingMethod));
  if (!isPerfCriticalMethod && !hasUb1001Diag) {
    return null;
  }

  const camRegex = /(?<![A-Za-z0-9_.])(?:UnityEngine\s*\.\s*)?Camera\s*\.\s*main\b/g;
  const matches: Array<{ start: number; end: number; text: string }> = [];
  let camMatch: RegExpExecArray | null;
  while ((camMatch = camRegex.exec(maskedLine)) !== null) {
    matches.push({
      start: camMatch.index,
      end: camMatch.index + camMatch[0].length,
      text: camMatch[0],
    });
  }
  if (matches.length === 0) return null;

  const firstMatch = matches[0];
  const fieldType =
    firstMatch.text.startsWith('UnityEngine') && !/\busing\s+UnityEngine\s*;/.test(maskedText)
      ? 'UnityEngine.Camera'
      : 'Camera';
  const fieldName = '_cachedMainCamera';
  const initExpression = firstMatch.text.replace(/\s+/g, '');

  const edits = buildCacheInAwakeEdits(text, lines, maskedLines, maskedText, lineIdx, classCtx, {
    replacements: matches.map(({ start, end }) => ({ start, end })),
    fieldType,
    fieldName,
    initExpression,
  });

  return {
    title: `[UnitySense] Awake()에 'Camera.main' 캐싱 (${fieldName})`,
    kind: 'quickfix',
    isPreferred: true,
    edits,
  };
}
