import { extractMemberChainExpression } from '../../../../shader-lsp/src/indexer/hlslIncludeGraph.ts';
import { isLineVisibleInPass } from '../../../../shader-lsp/src/indexer/hlslSymbolTable.ts';
import { normalizePathKey } from '../../../../shader-lsp/src/vfs/virtualPathResolver.ts';
import { validateHlslCalls } from './hlslCallValidator.ts';
import { stripCommentsAndStringsByLine, SWIZZLE_RE } from './shaderTextUtils.ts';
import type { PureDiagnostic, ShaderDiagnosticContext } from './types.ts';

export function validatePragmaEntryPoints(ctx: ShaderDiagnosticContext): PureDiagnostic[] {
  const { docKey, virtualDoc, currentFile, currentBlocks, reachableSymbolMap } = ctx;
  const diags: PureDiagnostic[] = [];

  for (const ep of virtualDoc.pragmas.entryPoints) {
    const hits = reachableSymbolMap.get(ep.name) ?? [];
    const hasFnOrMacro = hits.some(
      (s) =>
        (s.kind === 'function' || s.kind === 'macro') &&
        ((normalizePathKey(s.uri) !== docKey && s.uri !== currentFile?.uri) ||
          isLineVisibleInPass(currentBlocks, s.line, ep.line)),
    );
    if (!hasFnOrMacro) {
      const msg =
        ep.stage === 'kernel'
          ? `[UnitySense] Compute Shader 커널 함수 '${ep.name}'이(가) 정의되지 않았습니다.`
          : `[UnitySense] #pragma ${ep.stage} 엔트리 함수 '${ep.name}'이(가) 정의되지 않았습니다.`;
      diags.push({
        line: ep.line,
        startCol: ep.column,
        endCol: ep.column + ep.name.length,
        message: msg,
        severity: 'error',
      });
    }
  }

  return diags;
}

export function validateProgramAndBraceBalance(ctx: ShaderDiagnosticContext): PureDiagnostic[] {
  const { strippedLines } = ctx;
  const diags: PureDiagnostic[] = [];
  const programStack: Array<{ tag: string; expectedEnd: string; line: number; col: number }> = [];
  let braceStack: Array<{ line: number; col: number }> = [];
  const preprocBranchStack: Array<{
    entryStack: Array<{ line: number; col: number }>;
    branchEndStacks: Array<Array<{ line: number; col: number }>>;
  }> = [];
  const blockTokRe = /\b(HLSLPROGRAM|HLSLINCLUDE|CGPROGRAM|CGINCLUDE|ENDHLSL|ENDCG)\b/g;

  let inDefineContinuation = false;
  for (let i = 0; i < strippedLines.length; i++) {
    const sLine = strippedLines[i];

    blockTokRe.lastIndex = 0;
    let bm: RegExpExecArray | null;
    while ((bm = blockTokRe.exec(sLine)) !== null) {
      const tok = bm[1];
      if (tok === 'ENDHLSL' || tok === 'ENDCG') {
        const top = programStack[programStack.length - 1];
        if (!top) {
          diags.push({
            line: i,
            startCol: bm.index,
            endCol: bm.index + tok.length,
            message: `[UnitySense] 대응하는 시작 블록 없이 '${tok}'이(가) 닫혔습니다.`,
            severity: 'error',
          });
        } else if (top.expectedEnd !== tok) {
          diags.push({
            line: i,
            startCol: bm.index,
            endCol: bm.index + tok.length,
            message: `[UnitySense] '${top.tag}' 블록은 '${top.expectedEnd}'로 닫아야 합니다 ('${tok}' 사용됨).`,
            severity: 'error',
          });
          programStack.pop();
        } else {
          programStack.pop();
        }
      } else {
        const expectedEnd = tok.startsWith('HLSL') ? 'ENDHLSL' : 'ENDCG';
        programStack.push({ tag: tok, expectedEnd, line: i, col: bm.index });
        if (tok === 'CGPROGRAM' || tok === 'CGINCLUDE') {
          const recommended = tok === 'CGPROGRAM' ? 'HLSLPROGRAM' : 'HLSLINCLUDE';
          diags.push({
            line: i,
            startCol: bm.index,
            endCol: bm.index + tok.length,
            message: `[UnitySense] 레거시 셰이더 블록 '${tok}'을(를) 사용 중입니다. 최신 Unity/SRP 환경에서는 '${recommended}' 사용을 권장합니다.`,
            severity: 'warning',
          });
        }
      }
    }

    if (inDefineContinuation) {
      inDefineContinuation = sLine.trimEnd().endsWith('\\');
      continue;
    }

    const trimmedLine = sLine.trim();
    if (/^#\s*define\b/.test(trimmedLine)) {
      inDefineContinuation = sLine.trimEnd().endsWith('\\');
      continue;
    }

    if (/^#\s*(?:if|ifdef|ifndef)\b/.test(trimmedLine)) {
      preprocBranchStack.push({
        entryStack: [...braceStack],
        branchEndStacks: [],
      });
      continue;
    }
    if (/^#\s*(?:elif|else)\b/.test(trimmedLine) && preprocBranchStack.length > 0) {
      const top = preprocBranchStack[preprocBranchStack.length - 1];
      top.branchEndStacks.push([...braceStack]);
      braceStack = [...top.entryStack];
      continue;
    }
    if (/^#\s*endif\b/.test(trimmedLine) && preprocBranchStack.length > 0) {
      const top = preprocBranchStack.pop()!;
      top.branchEndStacks.push([...braceStack]);
      const unbalanced = top.branchEndStacks.find((s) => s.length !== top.entryStack.length);
      braceStack = [...(unbalanced ?? top.branchEndStacks[0])];
      continue;
    }

    for (let c = 0; c < sLine.length; c++) {
      if (sLine[c] === '{') braceStack.push({ line: i, col: c });
      else if (sLine[c] === '}') {
        if (braceStack.length === 0) {
          diags.push({
            line: i,
            startCol: c,
            endCol: c + 1,
            message: '[UnitySense] 여는 중괄호 "{" 없이 닫는 중괄호 "}"가 있습니다.',
            severity: 'error',
          });
        } else {
          braceStack.pop();
        }
      }
    }
  }

  for (const unclosed of programStack) {
    diags.push({
      line: unclosed.line,
      startCol: unclosed.col,
      endCol: unclosed.col + unclosed.tag.length,
      message: `[UnitySense] '${unclosed.tag}' 블록이 '${unclosed.expectedEnd}'로 닫히지 않았습니다.`,
      severity: 'error',
    });
  }
  for (const unclosedBrace of braceStack) {
    diags.push({
      line: unclosedBrace.line,
      startCol: unclosedBrace.col,
      endCol: unclosedBrace.col + 1,
      message: '[UnitySense] 닫히지 않은 여는 중괄호 "{"가 있습니다.',
      severity: 'error',
    });
  }

  return diags;
}

export function validateHlslStructuralSyntax(ctx: ShaderDiagnosticContext): PureDiagnostic[] {
  const { text, filePath, virtualDoc, reachableWalk, hasAllIncludesResolved, shaderGraph } = ctx;
  const diags: PureDiagnostic[] = [];

  const hlslTargetText = virtualDoc.isShaderLab ? virtualDoc.virtualHlsl : text;
  const hlslStrippedLines = stripCommentsAndStringsByLine(hlslTargetText.split(/\r?\n/));

  const syntaxBlockRanges = virtualDoc.isShaderLab
    ? virtualDoc.blocks.map((b) => ({ start: b.startLine, end: b.endLine }))
    : [{ start: 0, end: Math.max(0, hlslStrippedLines.length - 1) }];

  const structFieldsMap = new Map<string, Set<string>>();
  for (const rf of reachableWalk.files) {
    for (const sym of rf.symbols) {
      if (sym.kind !== 'field' || !sym.containerName) continue;
      let fields = structFieldsMap.get(sym.containerName);
      if (!fields) {
        fields = new Set<string>();
        structFieldsMap.set(sym.containerName, fields);
      }
      fields.add(sym.name);
    }
  }

  const emptyRhsOrDanglingOpRe = /(?:(?<![=!<>+\-*/%&|^])=|(?:[+\-*/%&|^]=)|(?<!\+)\+|(?<!-)-|[*/%]|&&|\|\|)\s*;/g;
  const varInitStmtRe =
    /^\s*(?:const\s+|static\s+)?(?:float|half|fixed|real|int|uint|bool|double|min16float)[1-4]?(?:x[1-4])?\s+[A-Za-z_][A-Za-z0-9_]*\s*=/;
  const userTypeVarInitRe =
    /^\s*(?:const\s+|static\s+)?[A-Za-z_][A-Za-z0-9_]*(?:<[A-Za-z0-9_,\s]+>)?\s+[A-Za-z_][A-Za-z0-9_]*(?:\s*\[[^\]]*\])?\s*=/;
  const assignStmtRe =
    /^\s*[A-Za-z_][A-Za-z0-9_.\[\]]*\s*(?:[+\-*/%&|^]?=)(?!=)/;
  const returnStmtRe = /^\s*return\b/;
  const lineIncompleteEndRe = /[;,{}[(\+\-*/%?:=&|^<>.\\]$/;
  const nextLineContinuationRe = /^[+\-*/%?:=&|^<>.,)\];{]/;
  const memberAccessRe = /([A-Za-z0-9_\)\]])\.([A-Za-z_][A-Za-z0-9_]*)\b(?!\s*\()/g;

  for (const blk of syntaxBlockRanges) {
    type ParenEntry = { ch: '(' | '['; line: number; col: number; isForHeader: boolean };
    let parenStack: ParenEntry[] = [];
    const parenBranchStack: Array<{
      entryStack: ParenEntry[];
      branchEndStacks: ParenEntry[][];
    }> = [];
    const cbufferStack: Array<{ line: number; col: number }> = [];
    let hlslBraceDepth = 0;
    let pendingStructDecl = false;
    let activeStructBodyDepth = -1;
    let inPreprocCont = false;

    for (let ln = blk.start; ln <= blk.end && ln < hlslStrippedLines.length; ln++) {
      const hlslLine = hlslStrippedLines[ln] ?? '';
      if (inPreprocCont) {
        inPreprocCont = hlslLine.trimEnd().endsWith('\\');
        continue;
      }
      if (/^\s*#/.test(hlslLine)) {
        inPreprocCont = hlslLine.trimEnd().endsWith('\\');
        const trimmedPreproc = hlslLine.trim();
        if (!/^#\s*define\b/.test(trimmedPreproc)) {
          if (/^#\s*(?:if|ifdef|ifndef)\b/.test(trimmedPreproc)) {
            parenBranchStack.push({ entryStack: [...parenStack], branchEndStacks: [] });
          } else if (/^#\s*(?:elif|else)\b/.test(trimmedPreproc) && parenBranchStack.length > 0) {
            const top = parenBranchStack[parenBranchStack.length - 1];
            top.branchEndStacks.push([...parenStack]);
            parenStack = [...top.entryStack];
          } else if (/^#\s*endif\b/.test(trimmedPreproc) && parenBranchStack.length > 0) {
            const top = parenBranchStack.pop()!;
            top.branchEndStacks.push([...parenStack]);
            const unbalanced = top.branchEndStacks.find((s) => s.length !== top.entryStack.length);
            parenStack = [...(unbalanced ?? top.branchEndStacks[0])];
          }
        }
        continue;
      }

      const cbStartM = /\bCBUFFER_START\b/.exec(hlslLine);
      if (cbStartM) {
        cbufferStack.push({ line: ln, col: cbStartM.index });
      }
      const cbEndM = /\bCBUFFER_END\b/.exec(hlslLine);
      if (cbEndM) {
        if (cbufferStack.length === 0) {
          diags.push({
            line: ln,
            startCol: cbEndM.index,
            endCol: cbEndM.index + cbEndM[0].length,
            message: `[UnitySense] 대응하는 CBUFFER_START 없이 CBUFFER_END가 사용되었습니다.`,
            severity: 'error',
          });
        } else {
          cbufferStack.pop();
        }
      }

      if (hlslBraceDepth === 0 && /^\s*(?:struct|cbuffer|tbuffer)\b/.test(hlslLine)) {
        pendingStructDecl = true;
      }

      emptyRhsOrDanglingOpRe.lastIndex = 0;
      let em: RegExpExecArray | null;
      while ((em = emptyRhsOrDanglingOpRe.exec(hlslLine)) !== null) {
        diags.push({
          line: ln,
          startCol: em.index,
          endCol: em.index + em[0].length,
          message: `[UnitySense] 구문 오류: ';' 앞에 표현식(피연산자)이 비어 있습니다.`,
          severity: 'error',
        });
      }

      for (let col = 0; col < hlslLine.length; col++) {
        const ch = hlslLine[col];
        if (ch === '{') {
          if (pendingStructDecl && hlslBraceDepth === 0) {
            activeStructBodyDepth = 1;
            pendingStructDecl = false;
          }
          hlslBraceDepth++;
        } else if (ch === '}') {
          if (hlslBraceDepth > 0) {
            if (activeStructBodyDepth === hlslBraceDepth) {
              activeStructBodyDepth = -1;
              const afterCloseBrace = hlslLine.slice(col + 1).trim();
              let nextToken = afterCloseBrace;
              if (!nextToken) {
                for (let look = ln + 1; look <= blk.end && look < hlslStrippedLines.length; look++) {
                  const candidate = (hlslStrippedLines[look] ?? '').trim();
                  if (!candidate || candidate.startsWith('#')) continue;
                  nextToken = candidate;
                  break;
                }
              }
              if (
                !nextToken ||
                (!nextToken.startsWith(';') &&
                  !/^[A-Za-z_][A-Za-z0-9_]*(?:\s*\[[^\]]*\])?\s*(?:=|;|,)/.test(nextToken))
              ) {
                diags.push({
                  line: ln,
                  startCol: col,
                  endCol: col + 1,
                  message: `[UnitySense] 구문 오류: struct/cbuffer 정의 끝('}')에 세미콜론(';')이 누락되었습니다.`,
                  severity: 'error',
                });
              }
            }
            hlslBraceDepth--;
          }
        } else if (ch === '(' || ch === '[') {
          const isForHeader = ch === '(' && /\bfor\s*$/.test(hlslLine.slice(0, col));
          parenStack.push({ ch, line: ln, col, isForHeader });
        } else if (ch === ')' || ch === ']') {
          const expectedOpen: '(' | '[' = ch === ')' ? '(' : '[';
          const top = parenStack[parenStack.length - 1];
          if (!top || top.ch !== expectedOpen) {
            diags.push({
              line: ln,
              startCol: col,
              endCol: col + 1,
              message: `[UnitySense] 구문 오류: 짝이 맞지 않는 '${ch}'가 발견되었습니다.`,
              severity: 'error',
            });
          } else {
            parenStack.pop();
          }
        } else if (ch === ';') {
          pendingStructDecl = false;
          const top = parenStack[parenStack.length - 1];
          if (top && !top.isForHeader) {
            diags.push({
              line: top.line,
              startCol: top.col,
              endCol: top.col + 1,
              message: `[UnitySense] 구문 오류: 세미콜론(';') 전에 닫히지 않은 '${top.ch}'가 있습니다.`,
              severity: 'error',
            });
            while (parenStack.length > 0 && !parenStack[parenStack.length - 1].isForHeader) {
              parenStack.pop();
            }
          }
        }
      }

      const trimmedEnd = hlslLine.trimEnd();
      if (
        parenStack.length === 0 &&
        trimmedEnd.length > 0 &&
        (varInitStmtRe.test(trimmedEnd) ||
          userTypeVarInitRe.test(trimmedEnd) ||
          assignStmtRe.test(trimmedEnd) ||
          returnStmtRe.test(trimmedEnd)) &&
        !lineIncompleteEndRe.test(trimmedEnd)
      ) {
        let nextNonEmpty = '';
        for (let look = ln + 1; look <= blk.end && look < hlslStrippedLines.length; look++) {
          const candidate = (hlslStrippedLines[look] ?? '').trim();
          if (!candidate || candidate.startsWith('#')) continue;
          nextNonEmpty = candidate;
          break;
        }
        if (!nextNonEmpty || !nextLineContinuationRe.test(nextNonEmpty)) {
          const endCol = trimmedEnd.length;
          diags.push({
            line: ln,
            startCol: Math.max(0, endCol - 1),
            endCol,
            message: `[UnitySense] 구문 오류: 문장 끝에 세미콜론(';')이 누락되었습니다.`,
            severity: 'error',
          });
        }
      }

      if (hasAllIncludesResolved && structFieldsMap.size > 0) {
        memberAccessRe.lastIndex = 0;
        let mam: RegExpExecArray | null;
        while ((mam = memberAccessRe.exec(hlslLine)) !== null) {
          const memberName = mam[2];
          if (SWIZZLE_RE.test(memberName)) continue;
          const dotIdx = mam.index + mam[1].length;
          const receiverExpr = extractMemberChainExpression(hlslLine.slice(0, dotIdx));
          if (!receiverExpr) continue;
          const resolved = shaderGraph.resolveExpressionChain(filePath, receiverExpr, ln);
          if (!resolved.type) continue;
          const baseType = resolved.type.replace(/\[.*$/, '').trim();
          const fields = structFieldsMap.get(baseType);
          if (fields && fields.size > 0 && !fields.has(memberName)) {
            const memberCol = dotIdx + 1;
            diags.push({
              line: ln,
              startCol: memberCol,
              endCol: memberCol + memberName.length,
              message: `[UnitySense] 구조체 '${baseType}'에 멤버 '${memberName}'이(가) 정의되어 있지 않습니다.`,
              severity: 'error',
            });
          }
        }
      }
    }

    for (const unclosedCb of cbufferStack) {
      diags.push({
        line: unclosedCb.line,
        startCol: unclosedCb.col,
        endCol: unclosedCb.col + 'CBUFFER_START'.length,
        message: `[UnitySense] CBUFFER_START 블록이 CBUFFER_END로 닫히지 않았습니다.`,
        severity: 'error',
      });
    }

    for (const unclosed of parenStack) {
      diags.push({
        line: unclosed.line,
        startCol: unclosed.col,
        endCol: unclosed.col + 1,
        message: `[UnitySense] 구문 오류: 닫히지 않은 '${unclosed.ch}'가 있습니다.`,
        severity: 'error',
      });
    }
  }

  return diags;
}

export function validateHlslSyntaxAndCalls(ctx: ShaderDiagnosticContext): PureDiagnostic[] {
  return [...validateHlslStructuralSyntax(ctx), ...validateHlslCalls(ctx)];
}
