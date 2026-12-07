import {
  type CSharpDiagnosticContext,
  type PureDiagnostic,
  findPerfCriticalMethodBlocks,
  makePureDiag,
} from './csharpDiagnosticTypes.ts';

export const EDITOR_CLASS_RE =
  /\bclass\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(?:UnityEditor(?:\.[A-Za-z0-9_]+)*\.)?(ShaderGUI|BaseShaderGUI|Editor|EditorWindow|PropertyDrawer|MaterialPropertyDrawer)\b/;

function isLineGuardedByUnityEditor(maskedLines: string[], targetLine: number): boolean {
  const stack: boolean[] = [];
  for (let i = 0; i <= targetLine && i < maskedLines.length; i++) {
    const trimmed = (maskedLines[i] ?? '').trim();
    if (/^#\s*if\b/.test(trimmed)) {
      const hasPositiveUnityEditor = /\bUNITY_EDITOR\b/.test(trimmed.replace(/!\s*UNITY_EDITOR\b/g, ''));
      stack.push(hasPositiveUnityEditor);
    } else if (/^#\s*elif\b/.test(trimmed)) {
      const hasPositiveUnityEditor = /\bUNITY_EDITOR\b/.test(trimmed.replace(/!\s*UNITY_EDITOR\b/g, ''));
      if (stack.length > 0) {
        stack[stack.length - 1] = hasPositiveUnityEditor;
      }
    } else if (/^#\s*else\b/.test(trimmed)) {
      if (stack.length > 0) {
        stack[stack.length - 1] = false;
      }
    } else if (/^#\s*endif\b/.test(trimmed)) {
      stack.pop();
    }
  }
  return stack.some(Boolean);
}

/** Collects line indices belonging to Editor-only classes (`Editor`, `ShaderGUI`, etc.) so `UB1003` is suppressed per-class rather than file-wide. */
export function computeEditorClassLineSet(activeMaskedText: string): Set<number> {
  const editorLines = new Set<number>();
  const globalRe = new RegExp(EDITOR_CLASS_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = globalRe.exec(activeMaskedText)) !== null) {
    const startOffset = m.index;
    const startLine = activeMaskedText.slice(0, startOffset).split(/\r?\n/).length - 1;
    let braceIdx = activeMaskedText.indexOf('{', startOffset + m[0].length);
    if (braceIdx < 0) continue;
    let depth = 1;
    let i = braceIdx + 1;
    while (i < activeMaskedText.length && depth > 0) {
      const ch = activeMaskedText[i];
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      i++;
    }
    const endLine = activeMaskedText.slice(0, i).split(/\r?\n/).length - 1;
    for (let ln = startLine; ln <= endLine; ln++) {
      editorLines.add(ln);
    }
  }
  return editorLines;
}

/**
 * Collects performance and assembly-placement diagnostics:
 * - UB1004: Editor-only class declared outside an Editor folder without `#if UNITY_EDITOR`
 * - UB1002: Uncached GetComponent / Camera.main / Find* inside performance-critical methods
 * - UB1003: Uncached Shader / Animator string literal property names
 */
export function collectUnityPerformanceDiagnostics(ctx: CSharpDiagnosticContext): PureDiagnostic[] {
  const diags: PureDiagnostic[] = [];
  const { fsPath, lines, maskedLines, activeMaskedText, isInEditorFolder, roslynPerfLines } = ctx;

  // UB1004: Editor-only class outside Editor folder
  const editorClassMatch = EDITOR_CLASS_RE.exec(activeMaskedText);
  if (
    /[\\/]Assets[\\/]/i.test(fsPath) &&
    !isInEditorFolder &&
    editorClassMatch !== null
  ) {
    const baseTypeName = editorClassMatch[2];
    const matchIdx = editorClassMatch.index;
    const prefix = activeMaskedText.slice(0, matchIdx);
    const lastNl = prefix.lastIndexOf('\n');
    const lineNum = prefix.split('\n').length - 1;
    if (!isLineGuardedByUnityEditor(maskedLines, lineNum)) {
      const colNum = lastNl < 0 ? matchIdx : matchIdx - lastNl - 1;
      const classNameOffset = editorClassMatch[0].indexOf(editorClassMatch[1]);
      diags.push(
        makePureDiag(
          lineNum,
          colNum + Math.max(0, classNameOffset),
          editorClassMatch[1].length,
          `[UnitySense] Editor 전용 클래스('${baseTypeName}')가 'Editor' 폴더 외부에 선언되어 Player 어셈블리에서 UnityEditor 참조 오류(CS0246)가 발생할 수 있습니다. 'Editor' 폴더로 이동하거나 '#if UNITY_EDITOR'로 감싸세요.`,
          'warning',
          'UB1004',
        ),
      );
    }
  }

  // UB1002: Performance-critical loop uncached lookups (GetComponent / Camera.main / Find*)
  const perfBlocks = findPerfCriticalMethodBlocks(maskedLines);
  const perfApiRe =
    /(?<!\.)\b(?:(?:this\s*\.\s*)?(?:(?:gameObject|transform)\s*\.\s*)?)?(GetComponent(?:InChildren|InParent)?s?(?:\s*<(?:[^<>]|<(?:[^<>]|<[^<>]*>)*>)+>)?\s*\()|\b(FindObject(?:s)?OfType(?:\s*<(?:[^<>]|<(?:[^<>]|<[^<>]*>)*>)+>)?\s*\(|Find(?:First|Any)?Objects?ByType(?:\s*<(?:[^<>]|<(?:[^<>]|<[^<>]*>)*>)+>)?\s*\(|GameObject\.Find\s*\(|Camera\.main\b)/g;

  for (const block of perfBlocks) {
    for (let l = block.startLine; l <= block.endLine; l++) {
      if (roslynPerfLines.has(l)) continue;
      const mLine = maskedLines[l] ?? '';
      perfApiRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = perfApiRe.exec(mLine)) !== null) {
        const rawApi = m[1] ?? m[2] ?? '';
        const apiName = rawApi.replace(/\s*\($/, '').trim();
        const col = m.index + m[0].indexOf(rawApi);
        diags.push(
          makePureDiag(
            l,
            col,
            apiName.length,
            `[UnitySense] 성능 민감 컨텍스트(${block.headerName})에서 캐싱되지 않은 '${apiName}' 호출이 감지되었습니다. Awake()에서 참조를 캐싱하세요.`,
            'warning',
            'UB1002',
          ),
        );
      }
    }
  }

  // UB1003: Uncached Shader / Animator string literal property names
  if (!isInEditorFolder) {
    const editorClassLines = computeEditorClassLineSet(activeMaskedText);
    const shaderOrAnimMethodRe =
      /\b(SetFloat|GetFloat|SetInt|GetInt|SetInteger|GetInteger|SetColor|GetColor|SetVector|GetVector|SetTexture|GetTexture|SetMatrix|GetMatrix|SetBuffer|SetBool|GetBool|SetTrigger|ResetTrigger)\s*\(\s*"([^"]+)"/g;

    for (let l = 0; l < lines.length; l++) {
      if (editorClassLines.has(l)) continue;
      const rawLine = lines[l] ?? '';
      const mLine = maskedLines[l] ?? '';
      if (!rawLine.includes('"')) continue;

      shaderOrAnimMethodRe.lastIndex = 0;
      let sm: RegExpExecArray | null;
      while ((sm = shaderOrAnimMethodRe.exec(rawLine)) !== null) {
        // Ensure the method call itself is not inside a comment/string
        if ((mLine[sm.index] ?? ' ') === ' ') continue;
        const beforeCall = mLine.slice(0, sm.index);
        const recvMatch = /([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*$/.exec(beforeCall);
        const receiver = recvMatch ? recvMatch[1] : '';
        if (
          receiver === 'PlayerPrefs' ||
          receiver === 'EditorPrefs' ||
          receiver === 'AudioMixer' ||
          /mixer/i.test(receiver)
        ) {
          continue;
        }
        const methodName = sm[1];
        const literal = sm[2];
        const isAnim =
          methodName === 'SetTrigger' ||
          methodName === 'ResetTrigger' ||
          methodName === 'SetBool' ||
          methodName === 'GetBool' ||
          methodName === 'SetInteger' ||
          methodName === 'GetInteger' ||
          ((methodName === 'SetFloat' || methodName === 'GetFloat') && /anim/i.test(receiver));
        const helper = isAnim ? 'Animator.StringToHash' : 'Shader.PropertyToID';
        diags.push(
          makePureDiag(
            l,
            sm.index,
            sm[0].length,
            `[UnitySense] ${methodName}에서 문자열 리터럴 "${literal}"이(가) 사용되었습니다. ${helper}로 static readonly int 필드에 캐싱하세요.`,
            'warning',
            'UB1003',
          ),
        );
      }
    }
  }

  return diags;
}
