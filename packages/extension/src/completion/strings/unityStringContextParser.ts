import type { InputActionEntry } from '../../watchers/unityProjectSettingsParser.ts';

export type UnityStringContextKind =
  | 'tag'
  | 'layer'
  | 'sortingLayer'
  | 'input'
  | 'inputAction'
  | 'scene'
  | 'shaderProperty'
  | 'shaderName'
  | 'shaderKeyword'
  | 'resource'
  | 'animator'
  | 'coroutine'
  | 'invoke'
  | 'uiElement';

export type AnimatorFilterKind = 'Float' | 'Int' | 'Bool' | 'Trigger' | 'State';

export interface UiToolkitElementRef {
  name?: string;
  className?: string;
  assetPath: string;
  line: number;
}

export interface UnityStringExtraSources {
  getInputActions?: () => readonly InputActionEntry[];
  getResourcePaths?: () => readonly string[];
  getShaderKeywords?: () => readonly string[];
  getUiToolkitElements?: () => readonly UiToolkitElementRef[];
}

export interface ParsedCSharpMethod {
  name: string;
  returnType: string;
  className: string;
}

function analyzeCursorLexicalState(snippet: string): {
  inLineComment: boolean;
  inBlockComment: boolean;
  inString: boolean;
  isVerbatimString: boolean;
  stringStart: number;
  codeWithoutComments: string;
} {
  let i = 0;
  let inLineComment = false;
  let inBlockComment = false;
  let inString = false;
  let isVerbatimString = false;
  let stringStart = -1;
  const codeChars: string[] = [];

  while (i < snippet.length) {
    const ch = snippet[i];
    const next = snippet[i + 1];

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        codeChars.push('\n');
      }
      i++;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 2;
      } else {
        if (ch === '\n') codeChars.push('\n');
        i++;
      }
      continue;
    }
    if (inString) {
      codeChars.push(ch);
      if (isVerbatimString) {
        if (ch === '"' && next === '"') {
          codeChars.push(next);
          i += 2;
          continue;
        }
        if (ch === '"') {
          inString = false;
          isVerbatimString = false;
          stringStart = -1;
        }
        i++;
        continue;
      }
      if (ch === '\\') {
        if (i + 1 < snippet.length) codeChars.push(snippet[i + 1]);
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
        stringStart = -1;
      }
      i++;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 2;
      continue;
    }
    // Skip C# char literals such as '"' or '\'' so quotes inside char literals don't open strings
    if (ch === "'") {
      codeChars.push(ch);
      let j = i + 1;
      if (j < snippet.length && snippet[j] === '\\') {
        j += 2;
      } else if (j < snippet.length) {
        j += 1;
      }
      if (j < snippet.length && snippet[j] === "'") {
        codeChars.push(snippet.slice(i + 1, j + 1));
        i = j + 1;
        continue;
      }
      i++;
      continue;
    }
    if (ch === '@' && next === '"') {
      inString = true;
      isVerbatimString = true;
      stringStart = i;
      codeChars.push('@', '"');
      i += 2;
      continue;
    }
    if (ch === '"') {
      inString = true;
      isVerbatimString = false;
      stringStart = i;
      codeChars.push(ch);
      i++;
      continue;
    }
    codeChars.push(ch);
    i++;
  }

  return {
    inLineComment,
    inBlockComment,
    inString,
    isVerbatimString,
    stringStart,
    codeWithoutComments: codeChars.join(''),
  };
}

interface ApiMatchResult {
  kind: UnityStringContextKind;
  animatorSubKind?: AnimatorFilterKind;
}

export function extractDeclaredAnimatorVars(documentText?: string): ReadonlySet<string> {
  const vars = new Set<string>();
  if (!documentText) return vars;

  const declRe = /\b(?:UnityEngine\.)?Animator\s+([A-Za-z_][A-Za-z0-9_]*)(?!\s*\()/g;
  let m: RegExpExecArray | null;
  while ((m = declRe.exec(documentText)) !== null) {
    vars.add(m[1]);
  }

  const getCompRe =
    /\b([A-Za-z_][A-Za-z0-9_]*)\s*=\s*[^;\n]*(?:GetComponent(?:InChildren|InParent)?|AddComponent)<\s*(?:UnityEngine\.)?Animator\s*>/g;
  while ((m = getCompRe.exec(documentText)) !== null) {
    vars.add(m[1]);
  }

  return vars;
}

function matchUnityStringApiBeforeArg(
  beforeArg: string,
  allowAssignment: boolean,
  animatorVars?: ReadonlySet<string>,
): ApiMatchResult | null {
  const windowLines = beforeArg.split(/\r?\n/).slice(-4).join(' ');

  if (/(?:CompareTag|FindWithTag|FindGameObjects?WithTag)\s*\(\s*$/.test(windowLines)) {
    return { kind: 'tag' };
  }
  if (allowAssignment && /\.tag\s*(?:==|!=|=)\s*$/.test(windowLines)) {
    return { kind: 'tag' };
  }

  if (/LayerMask\.NameToLayer\s*\(\s*$/.test(windowLines)) {
    return { kind: 'layer' };
  }
  if (/LayerMask\.GetMask\s*\(\s*(?:(?:[^;()"']|"(?:\\.|[^"\\])*")*,\s*)?$/.test(windowLines)) {
    return { kind: 'layer' };
  }

  if (/SortingLayer\.NameToID\s*\(\s*$/.test(windowLines)) {
    return { kind: 'sortingLayer' };
  }

  if (/Input\.(?:GetAxis|GetAxisRaw|GetButton|GetButtonDown|GetButtonUp)\s*\(\s*$/.test(windowLines)) {
    return { kind: 'input' };
  }

  if (/(?:FindAction|FindActionMap|SwitchCurrentActionMap)\s*\(\s*$/.test(windowLines) || /\.actions\[\s*$/.test(windowLines)) {
    return { kind: 'inputAction' };
  }

  if (/SceneManager\.(?:LoadScene|LoadSceneAsync|GetSceneByName)\s*\(\s*$/.test(windowLines)) {
    return { kind: 'scene' };
  }

  if (/Resources\.(?:Load|LoadAsync|LoadAll)(?:<[^>]+>)?\s*\(\s*$/.test(windowLines)) {
    return { kind: 'resource' };
  }

  if (/Shader\.Find\s*\(\s*$/.test(windowLines)) {
    return { kind: 'shaderName' };
  }

  if (
    /(?:Shader|mat|material|Material)[A-Za-z0-9_]*\.(?:EnableKeyword|DisableKeyword|IsKeywordEnabled)\s*\(\s*$/.test(
      windowLines,
    )
  ) {
    return { kind: 'shaderKeyword' };
  }

  if (/\.(?:Q|Query)(?:<[^>]+>)?\s*\(\s*(?:(?:name|className)\s*:\s*)?$/.test(windowLines)) {
    return { kind: 'uiElement' };
  }

  if (/Animator\.StringToHash\s*\(\s*$/.test(windowLines)) {
    return { kind: 'animator' };
  }

  const receiverMethodMatch =
    /\b(?:this\.)?([A-Za-z_][A-Za-z0-9_]*)\.(SetFloat|GetFloat|SetInteger|GetInteger|SetBool|GetBool|SetTrigger|ResetTrigger|Play|CrossFade|CrossFadeInFixedTime|IsName)\s*\(\s*$/.exec(
      windowLines,
    );
  const animMethodMatch =
    (receiverMethodMatch && animatorVars?.has(receiverMethodMatch[1]) ? receiverMethodMatch : null) ??
    /(?:GetComponent(?:InChildren|InParent)?<\s*(?:UnityEngine\.)?Animator\s*>\s*\(\s*\)|(?<![A-Za-z])_?(?:anim|animator|Animator)[A-Za-z0-9_]*)\.(SetFloat|GetFloat|SetInteger|GetInteger|SetBool|GetBool|SetTrigger|ResetTrigger|Play|CrossFade|CrossFadeInFixedTime|IsName)\s*\(\s*$/.exec(
      windowLines,
    ) ??
    /\.(SetTrigger|ResetTrigger|SetBool|GetBool|CrossFade|CrossFadeInFixedTime)\s*\(\s*$/.exec(windowLines);
  if (animMethodMatch) {
    const mName = animMethodMatch === receiverMethodMatch ? receiverMethodMatch[2] : animMethodMatch[1];
    let sub: AnimatorFilterKind | undefined;
    if (mName.includes('Float')) sub = 'Float';
    else if (mName.includes('Integer')) sub = 'Int';
    else if (mName.includes('Bool')) sub = 'Bool';
    else if (mName.includes('Trigger')) sub = 'Trigger';
    else if (mName === 'Play' || mName.startsWith('CrossFade') || mName === 'IsName') sub = 'State';
    return { kind: 'animator', animatorSubKind: sub };
  }

  if (
    /Shader\.(?:PropertyToID|SetGlobalFloat|SetGlobalInt|SetGlobalInteger|SetGlobalColor|SetGlobalVector|SetGlobalTexture|SetGlobalMatrix|SetGlobalBuffer)\s*\(\s*$/.test(
      windowLines,
    ) ||
    /(?<![A-Za-z])_?(?:mat|material|Material|mpb|block|PropertyBlock)[A-Za-z0-9_]*\.(?:SetFloat|SetInt|SetInteger|SetColor|SetVector|SetTexture|SetMatrix|SetBuffer|GetFloat|GetInt|GetInteger|GetColor|GetVector|GetTexture|GetMatrix|HasProperty)\s*\(\s*$/.test(
      windowLines,
    ) ||
    /\.(?:HasProperty|SetColor|SetTexture|GetColor|GetTexture|SetVector|GetVector)\s*\(\s*$/.test(
      windowLines,
    )
  ) {
    return { kind: 'shaderProperty' };
  }

  // Fallback for `.SetFloat("` when receiver is unrecognized: still differentiate animator vs material
  if (/\.(?:SetFloat|GetFloat|SetInt|GetInt|SetInteger|GetInteger)\s*\(\s*$/.test(windowLines)) {
    return { kind: 'shaderProperty' };
  }

  if (/(?:StartCoroutine|StopCoroutine)\s*\(\s*$/.test(windowLines)) {
    return { kind: 'coroutine' };
  }

  if (/(?:Invoke|InvokeRepeating|CancelInvoke|IsInvoking)\s*\(\s*$/.test(windowLines)) {
    return { kind: 'invoke' };
  }

  return null;
}

export function detectApiStringContext(textBeforeCursor: string, documentText?: string): UnityStringContextKind | null {
  const state = analyzeCursorLexicalState(textBeforeCursor);
  if (!state.inString || state.stringStart === -1) return null;

  const beforeQuote = textBeforeCursor.slice(0, state.stringStart);
  const animatorVars = extractDeclaredAnimatorVars(documentText);
  return matchUnityStringApiBeforeArg(beforeQuote, true, animatorVars)?.kind ?? null;
}

export function detectApiParenOrStringContext(
  textBeforeCursor: string,
  documentText?: string,
): {
  kind: UnityStringContextKind;
  animatorSubKind?: AnimatorFilterKind;
  insideQuotes: boolean;
  quoteStartIdx: number;
  partialIdent: string;
} | null {
  const state = analyzeCursorLexicalState(textBeforeCursor);
  if (state.inLineComment || state.inBlockComment) {
    return null;
  }

  const animatorVars = extractDeclaredAnimatorVars(documentText);

  if (state.inString && state.stringStart !== -1) {
    const beforeQuote = textBeforeCursor.slice(0, state.stringStart);
    const hit = matchUnityStringApiBeforeArg(beforeQuote, true, animatorVars);
    return hit
      ? {
          kind: hit.kind,
          animatorSubKind: hit.animatorSubKind,
          insideQuotes: true,
          quoteStartIdx: state.stringStart,
          partialIdent: '',
        }
      : null;
  }

  // Allow right after opening `(` / comma OR when unquoted identifier prefix was started (`CompareTag(Pl`)
  const partialMatch = /([A-Za-z_][A-Za-z0-9_]*)$/.exec(state.codeWithoutComments);
  const partialIdent = partialMatch ? partialMatch[1] : '';
  const beforeIdent = partialIdent
    ? state.codeWithoutComments.slice(0, state.codeWithoutComments.length - partialIdent.length)
    : state.codeWithoutComments;

  const hit = matchUnityStringApiBeforeArg(beforeIdent, false, animatorVars);
  return hit
    ? {
        kind: hit.kind,
        animatorSubKind: hit.animatorSubKind,
        insideQuotes: false,
        quoteStartIdx: -1,
        partialIdent,
      }
    : null;
}

export function extractCSharpClassMethods(sourceText: string): ParsedCSharpMethod[] {
  const classMatch = /\bclass\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(sourceText);
  const className = classMatch ? classMatch[1] : 'Script';
  const methodRegex =
    /^[ \t]*(?:(?:public|private|protected|internal|static|virtual|override|async|sealed|new)\s+)*([A-Za-z_][A-Za-z0-9_<>.?[\]]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)/gm;

  const methods: ParsedCSharpMethod[] = [];
  const skipNames = new Set(['if', 'for', 'while', 'switch', 'catch', 'using', 'lock', 'class']);
  let m: RegExpExecArray | null;
  while ((m = methodRegex.exec(sourceText)) !== null) {
    const returnType = m[1];
    const name = m[2];
    if (skipNames.has(returnType) || skipNames.has(name) || returnType === 'class') continue;
    methods.push({ name, returnType, className });
  }
  return methods;
}
