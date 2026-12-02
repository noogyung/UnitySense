import { isLineVisibleInPass } from '../../../../shader-lsp/src/indexer/hlslSymbolTable.ts';
import { normalizePathKey } from '../../../../shader-lsp/src/vfs/virtualPathResolver.ts';
import {
  HLSL_INTRINSIC_CANONICAL_MAP,
  HLSL_KNOWN_CALLABLE_NAMES,
  stripCommentsAndStringsByLine,
} from './shaderTextUtils.ts';
import type { PureDiagnostic, ShaderDiagnosticContext } from './types.ts';

export function validateHlslCalls(ctx: ShaderDiagnosticContext): PureDiagnostic[] {
  const {
    text,
    docUriStr,
    docKey,
    virtualDoc,
    currentFile,
    currentBlocks,
    reachableSymbolMap,
    hasAllIncludesResolved,
    shaderGraph,
  } = ctx;
  const diags: PureDiagnostic[] = [];

  const hlslTargetText = virtualDoc.isShaderLab ? virtualDoc.virtualHlsl : text;
  const hlslStrippedLines = stripCommentsAndStringsByLine(hlslTargetText.split(/\r?\n/));

  const localDeclaredLines = new Map<string, number[]>();
  const addLocalDecl = (name: string, declLine: number): void => {
    let arr = localDeclaredLines.get(name);
    if (!arr) {
      arr = [];
      localDeclaredLines.set(name, arr);
    }
    arr.push(declLine);
  };
  const localDeclRe =
    /(?:^|\s)(?:void|bool|int|uint|float|half|real|double|fixed|min16float|struct|[A-Za-z_][A-Za-z0-9_]*(?:<[A-Za-z0-9_,\s]+>)?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/;
  const defineDeclRe = /^\s*#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)/;
  for (let declLineIdx = 0; declLineIdx < hlslStrippedLines.length; declLineIdx++) {
    const hlslLine = hlslStrippedLines[declLineIdx];
    const dm = defineDeclRe.exec(hlslLine);
    if (dm) {
      addLocalDecl(dm[1], declLineIdx);
      continue;
    }
    const fm = localDeclRe.exec(hlslLine);
    if (fm && fm[1]) {
      addLocalDecl(fm[1], declLineIdx);
    }
  }

  const callRe = /(?<![.\w])([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  for (let lineIdx = 0; lineIdx < hlslStrippedLines.length; lineIdx++) {
    const hlslLine = hlslStrippedLines[lineIdx];
    if (!hlslLine || /^\s*#/.test(hlslLine)) continue;
    callRe.lastIndex = 0;
    let cm: RegExpExecArray | null;
    while ((cm = callRe.exec(hlslLine)) !== null) {
      const fnName = cm[1];
      const beforeCall = hlslLine.slice(0, cm.index);
      if (/\[\s*$/.test(beforeCall)) continue;
      if (/(?:^|\s)(?:[A-Za-z_][A-Za-z0-9_<>]*|\])\s+$/.test(beforeCall)) {
        const prevWordMatch = /([A-Za-z_][A-Za-z0-9_]*)\s+$/.exec(beforeCall);
        if (prevWordMatch && prevWordMatch[1] !== 'return') {
          continue;
        }
      }

      const canonical = HLSL_INTRINSIC_CANONICAL_MAP.get(fnName.toLowerCase());
      if (canonical && fnName !== canonical) {
        const visibleMatches = shaderGraph?.findSymbolsVisibleFrom(docUriStr, fnName, lineIdx) ?? [];
        if (visibleMatches.some((s) => s.name === fnName)) continue;
        diags.push({
          line: lineIdx,
          startCol: cm.index,
          endCol: cm.index + fnName.length,
          message: `[UnitySense] HLSL 내장 함수는 대소문자를 구분합니다: '${fnName}'은(는) 선언되지 않은 식별자입니다. '${canonical}'을(를) 사용하세요.`,
          severity: 'error',
        });
        continue;
      }

      const isLocallyDeclaredInPass = (localDeclaredLines.get(fnName) ?? []).some((declLine) =>
        isLineVisibleInPass(currentBlocks, declLine, lineIdx),
      );
      if (
        hasAllIncludesResolved &&
        !HLSL_KNOWN_CALLABLE_NAMES.has(fnName) &&
        !isLocallyDeclaredInPass
      ) {
        const rawMatches = reachableSymbolMap.get(fnName) ?? [];
        const visibleMatches = rawMatches.filter(
          (sym) =>
            (sym.kind === 'function' || sym.kind === 'macro' || sym.kind === 'struct') &&
            ((normalizePathKey(sym.uri) !== docKey && sym.uri !== currentFile?.uri) ||
              isLineVisibleInPass(currentBlocks, sym.line, lineIdx)),
        );
        if (visibleMatches.length === 0) {
          diags.push({
            line: lineIdx,
            startCol: cm.index,
            endCol: cm.index + fnName.length,
            message: `[UnitySense] 선언되지 않은 HLSL 함수 또는 매크로 '${fnName}'입니다. 철자 또는 누락된 #include를 확인하세요.`,
            severity: 'error',
          });
        }
      }
    }
  }

  return diags;
}
