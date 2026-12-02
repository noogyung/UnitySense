import {
  type EnclosingClassInfo,
  type PureCodeActionResult,
  type PureTextEdit,
  escapeRegExp,
  hasClassMemberFieldDeclaration,
  offsetToPosition,
} from './csharpFixTypes.ts';

function toPascalIdentifier(raw: string, suffix: string): string {
  const cleaned = raw.replace(/^_+/, '').replace(/[^A-Za-z0-9]/g, '');
  if (!cleaned) return `Cached${suffix}`;
  const pascal = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  const safe = /^\d/.test(pascal) ? `_${pascal}` : pascal;
  return `${safe}${suffix}`;
}

function findCallWithStringArg(
  maskedLine: string,
  lineText: string,
  prefixRegex: RegExp,
  requireClosingParen: boolean,
): {
  callee: string;
  replaceStart: number;
  replaceEnd: number;
  keyName: string;
  rawLiteral: string;
} | null {
  let m: RegExpExecArray | null;
  while ((m = prefixRegex.exec(maskedLine)) !== null) {
    const parenEnd = m.index + m[0].length;
    const wsMatch = /^\s*/.exec(lineText.slice(parenEnd));
    const argStart = parenEnd + (wsMatch ? wsMatch[0].length : 0);
    const strMatch = /^"((?:[^"\\]|\\.)+)"/.exec(lineText.slice(argStart));
    if (!strMatch) continue;

    const rawLiteral = strMatch[0];
    const keyName = rawLiteral.slice(1, -1);
    const afterLiteral = maskedLine.slice(argStart + rawLiteral.length);
    if (requireClosingParen) {
      const closeMatch = /^\s*\)/.exec(afterLiteral);
      if (!closeMatch) continue;
      return {
        callee: m[1] ?? '',
        replaceStart: m.index,
        replaceEnd: argStart + rawLiteral.length + closeMatch[0].length,
        keyName,
        rawLiteral,
      };
    }

    return {
      callee: m[1] ?? '',
      replaceStart: argStart,
      replaceEnd: argStart + rawLiteral.length,
      keyName,
      rawLiteral,
    };
  }
  return null;
}

function isStaticReadonlyOrConstInitializerLine(maskedLines: string[], lineIdx: number): boolean {
  const currentMasked = maskedLines[lineIdx] ?? '';
  if (
    /\bstatic\s+readonly\b/.test(currentMasked) ||
    /\breadonly\s+static\b/.test(currentMasked) ||
    /\bconst\b/.test(currentMasked)
  ) {
    return true;
  }

  let prevDeclText = '';
  let checked = 0;
  for (let p = lineIdx - 1; p >= 0 && checked < 2; p--) {
    const prevMasked = (maskedLines[p] ?? '').trim();
    if (!prevMasked) continue;
    checked++;
    prevDeclText = `${prevMasked} ${prevDeclText}`;
    if (
      /=\s*$/.test(prevDeclText.trimEnd()) &&
      (/\bstatic\s+readonly\b/.test(prevDeclText) ||
        /\breadonly\s+static\b/.test(prevDeclText) ||
        /\bconst\b/.test(prevDeclText))
    ) {
      return true;
    }
    if (/[;{}]/.test(prevMasked)) {
      break;
    }
  }
  return false;
}

function stripLeadingAttributes(trimmedLine: string): string {
  let i = 0;
  while (i < trimmedLine.length && trimmedLine[i] === '[') {
    let depth = 0;
    let inStr: string | null = null;
    const start = i;
    while (i < trimmedLine.length) {
      const ch = trimmedLine[i];
      if (inStr) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === inStr) inStr = null;
      } else {
        if (ch === '"' || ch === "'") inStr = ch;
        else if (ch === '[') depth++;
        else if (ch === ']') {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
      }
      i++;
    }
    if (depth !== 0) {
      i = start;
      break;
    }
    while (i < trimmedLine.length && /\s/.test(trimmedLine[i])) i++;
  }
  return trimmedLine.slice(i).trim();
}

/**
 * Computes a QuickFix to extract Shader.PropertyToID / Animator.StringToHash string literals
 * into a `static readonly int` field (UB1003).
 */
export function computeExtractHashFix(
  text: string,
  maskedLines: string[],
  maskedText: string,
  lineIdx: number,
  lineText: string,
  maskedLine: string,
  classCtx: EnclosingClassInfo,
): PureCodeActionResult | null {
  if (isStaticReadonlyOrConstInitializerLine(maskedLines, lineIdx)) {
    return null;
  }

  const directCall = findCallWithStringArg(
    maskedLine,
    lineText,
    /\b(Shader\.PropertyToID|Animator\.StringToHash)\s*\(/g,
    true,
  );
  const shaderCall = !directCall
    ? findCallWithStringArg(
        maskedLine,
        lineText,
        /(?:mat|material|Material|mpb|block|PropertyBlock)[A-Za-z0-9_]*\.(?:SetFloat|SetInt|SetInteger|SetColor|SetVector|SetTexture|GetFloat|GetInt|HasProperty)\s*\(/g,
        false,
      )
    : null;
  const animCall =
    !directCall && !shaderCall
      ? findCallWithStringArg(
          maskedLine,
          lineText,
          /(?:anim|animator|Animator)[A-Za-z0-9_]*\.(?:SetFloat|SetInteger|SetBool|SetTrigger|ResetTrigger|GetFloat|GetBool|GetInteger|Play|CrossFade)\s*\(/g,
          false,
        )
      : null;

  let literalOrCallStart = -1;
  let literalOrCallEnd = -1;
  let keyName = '';
  let hashFactory = '';
  let suffix = 'Id';

  if (directCall) {
    literalOrCallStart = directCall.replaceStart;
    literalOrCallEnd = directCall.replaceEnd;
    keyName = directCall.keyName;
    hashFactory = `${directCall.callee}(${directCall.rawLiteral})`;
    suffix = directCall.callee.includes('Animator') ? 'Hash' : 'Id';
  } else if (shaderCall) {
    literalOrCallStart = shaderCall.replaceStart;
    literalOrCallEnd = shaderCall.replaceEnd;
    keyName = shaderCall.keyName;
    hashFactory = `Shader.PropertyToID(${shaderCall.rawLiteral})`;
    suffix = 'Id';
  } else if (animCall) {
    literalOrCallStart = animCall.replaceStart;
    literalOrCallEnd = animCall.replaceEnd;
    keyName = animCall.keyName;
    hashFactory = `Animator.StringToHash(${animCall.rawLiteral})`;
    suffix = 'Hash';
  } else {
    return null;
  }

  const baseFieldName = toPascalIdentifier(keyName, suffix);
  const classStartPos = offsetToPosition(text, classCtx.classOpenBraceOffset);
  const classEndPos = offsetToPosition(text, classCtx.classCloseBraceOffset);
  const isSingleLineClass = classStartPos.line === classEndPos.line;
  const maskedClassBody = maskedText.slice(classCtx.classOpenBraceOffset + 1, classCtx.classCloseBraceOffset);
  const rawClassBody = text.slice(classCtx.classOpenBraceOffset + 1, classCtx.classCloseBraceOffset);
  const normalizedFactory = hashFactory.replace(/\s+/g, '');

  let fieldName = baseFieldName;
  let shouldInsertField = !hasClassMemberFieldDeclaration(maskedClassBody, fieldName);
  if (!shouldInsertField) {
    const hasSameFactory = new RegExp(
      `\\b${escapeRegExp(fieldName)}\\s*=\\s*${escapeRegExp(normalizedFactory)}`,
    ).test(rawClassBody.replace(/\s+/g, ''));
    if (!hasSameFactory) {
      for (let idx = 2; idx < 100; idx++) {
        const candidate = `${baseFieldName}${idx}`;
        if (!hasClassMemberFieldDeclaration(maskedClassBody, candidate)) {
          fieldName = candidate;
          shouldInsertField = true;
          break;
        }
        const candidateSame = new RegExp(
          `\\b${escapeRegExp(candidate)}\\s*=\\s*${escapeRegExp(normalizedFactory)}`,
        ).test(rawClassBody.replace(/\s+/g, ''));
        if (candidateSame) {
          fieldName = candidate;
          shouldInsertField = false;
          break;
        }
      }
    }
  }

  const edits: PureTextEdit[] = [];

  if (shouldInsertField) {
    const insertPos = isSingleLineClass
      ? { line: classStartPos.line, character: classStartPos.character + 1 }
      : { line: classStartPos.line + 1, character: 0 };
    const prefix = isSingleLineClass ? '\n' : '';
    edits.push({
      kind: 'insert',
      position: insertPos,
      text: `${prefix}    private static readonly int ${fieldName} = ${hashFactory};\n`,
    });
  }

  edits.push({
    kind: 'replace',
    range: {
      start: { line: lineIdx, character: literalOrCallStart },
      end: { line: lineIdx, character: literalOrCallEnd },
    },
    text: fieldName,
  });

  return {
    title: `[UnitySense] '${keyName}' 해시를 static readonly int ${fieldName} 필드로 추출`,
    kind: 'quickfix',
    edits,
  };
}

/**
 * Computes a Refactor action to add `[FormerlySerializedAs("...")]` above a serialized field.
 */
export function computeFormerlySerializedAsFix(
  lines: string[],
  lineIdx: number,
  lineText: string,
): PureCodeActionResult | null {
  const trimmed = lineText.trim();
  if (!trimmed || trimmed.includes('FormerlySerializedAs')) {
    return null;
  }

  const withoutLeadingAttrs = stripLeadingAttributes(trimmed);
  const declHead = withoutLeadingAttrs.split('=')[0];
  if (!declHead || declHead.includes('(') || /\b(?:static|const|readonly)\b/.test(declHead)) {
    return null;
  }

  const fieldMatch =
    /^(?:(?:public|private|protected|internal|new)\s+)*([A-Za-z_][A-Za-z0-9_<>\[\].,?]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:=|;)/.exec(
      withoutLeadingAttrs,
    );
  if (!fieldMatch) return null;

  const prevLine = lines[lineIdx - 1] ?? '';
  const isSerialized =
    /\bpublic\b/.test(withoutLeadingAttrs) ||
    /SerializeField/.test(trimmed) ||
    /SerializeField/.test(prevLine);
  if (!isSerialized) return null;
  if (/FormerlySerializedAs/.test(prevLine)) return null;

  const indent = /^(\s*)/.exec(lineText)?.[1] ?? '    ';
  const fieldName = fieldMatch[2];
  const hasUsing = lines.some((l) => /^\s*using\s+UnityEngine\.Serialization\s*;/.test(l));
  const attrName = hasUsing ? 'FormerlySerializedAs' : 'UnityEngine.Serialization.FormerlySerializedAs';

  return {
    title: `[UnitySense] '${fieldName}'에 [FormerlySerializedAs("${fieldName}")] 추가`,
    kind: 'refactor',
    edits: [
      {
        kind: 'insert',
        position: { line: lineIdx, character: 0 },
        text: `${indent}[${attrName}("${fieldName}")]\n`,
      },
    ],
  };
}
