import {
  isValidShaderLabPropRef,
  VALID_BLEND_FACTORS,
  VALID_BLEND_OPS,
  VALID_CULL_VALUES,
  VALID_STENCIL_OPS,
  VALID_ZTEST_VALUES,
  VALID_ZWRITE_VALUES,
} from './shaderTextUtils.ts';
import type { PureDiagnostic, ShaderDiagnosticContext } from './types.ts';

export function validateShaderLabRenderStates(ctx: ShaderDiagnosticContext): PureDiagnostic[] {
  const { lines, strippedLines, hlslRanges } = ctx;
  const diags: PureDiagnostic[] = [];
  let stencilBlockDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const strippedLine = strippedLines[i] ?? '';
    const inHlsl = hlslRanges.some((r) => i >= r.start && i <= r.end);

    if (inHlsl) {
      const ntMatch = /\[\s*numthreads\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)\s*\]/.exec(
        strippedLine,
      );
      if (ntMatch) {
        const total =
          Number.parseInt(ntMatch[1], 10) *
          Number.parseInt(ntMatch[2], 10) *
          Number.parseInt(ntMatch[3], 10);
        if (total > 1024) {
          diags.push({
            line: i,
            startCol: ntMatch.index,
            endCol: ntMatch.index + ntMatch[0].length,
            message: `[UnitySense] [numthreads(${ntMatch[1]}, ${ntMatch[2]}, ${ntMatch[3]})] 총 스레드 수(${total})가 1024 한도를 초과합니다.`,
            severity: 'error',
          });
        }
      }
      continue;
    }

    if (/\([^)]*\)\s*=/.test(strippedLine)) {
      continue;
    }

    if (/\bStencil\s*\{/.test(strippedLine)) {
      stencilBlockDepth = 1;
    } else if (stencilBlockDepth > 0) {
      for (const ch of strippedLine) {
        if (ch === '{') stencilBlockDepth++;
        else if (ch === '}') {
          stencilBlockDepth--;
          if (stencilBlockDepth <= 0) {
            stencilBlockDepth = 0;
            break;
          }
        }
      }
    }

    const cullM = /(?<![\w\[.])Cull\s+(\[[A-Za-z_][A-Za-z0-9_]*\]|[A-Za-z0-9_]+)/.exec(strippedLine);
    if (cullM && !isValidShaderLabPropRef(cullM[1]) && !VALID_CULL_VALUES.has(cullM[1].toLowerCase())) {
      const col = cullM.index + cullM[0].indexOf(cullM[1]);
      diags.push({
        line: i,
        startCol: col,
        endCol: col + cullM[1].length,
        message: `[UnitySense] 잘못된 ShaderLab Cull 값 '${cullM[1]}'입니다 (Back, Front, Off만 허용).`,
        severity: 'error',
      });
    }

    const zwM = /(?<![\w\[.])ZWrite\s+(\[[A-Za-z_][A-Za-z0-9_]*\]|[A-Za-z0-9_]+)/.exec(strippedLine);
    if (zwM && !isValidShaderLabPropRef(zwM[1]) && !VALID_ZWRITE_VALUES.has(zwM[1].toLowerCase())) {
      const col = zwM.index + zwM[0].indexOf(zwM[1]);
      diags.push({
        line: i,
        startCol: col,
        endCol: col + zwM[1].length,
        message: `[UnitySense] 잘못된 ShaderLab ZWrite 값 '${zwM[1]}'입니다 (On, Off만 허용).`,
        severity: 'error',
      });
    }

    const ztM = /(?<![\w\[.])ZTest\s+(\[[A-Za-z_][A-Za-z0-9_]*\]|[A-Za-z0-9_]+)/.exec(strippedLine);
    if (ztM && !isValidShaderLabPropRef(ztM[1]) && !VALID_ZTEST_VALUES.has(ztM[1].toLowerCase())) {
      const col = ztM.index + ztM[0].indexOf(ztM[1]);
      diags.push({
        line: i,
        startCol: col,
        endCol: col + ztM[1].length,
        message: `[UnitySense] 잘못된 ShaderLab ZTest 값 '${ztM[1]}'입니다.`,
        severity: 'error',
      });
    }

    const atmM = /(?<![\w\[.])AlphaToMask\s+(\[[A-Za-z_][A-Za-z0-9_]*\]|[A-Za-z0-9_]+)/.exec(strippedLine);
    if (atmM && !isValidShaderLabPropRef(atmM[1]) && !VALID_ZWRITE_VALUES.has(atmM[1].toLowerCase())) {
      const col = atmM.index + atmM[0].indexOf(atmM[1]);
      diags.push({
        line: i,
        startCol: col,
        endCol: col + atmM[1].length,
        message: `[UnitySense] 잘못된 ShaderLab AlphaToMask 값 '${atmM[1]}'입니다 (On, Off만 허용).`,
        severity: 'error',
      });
    }

    const cmM = /(?<![\w\[.])ColorMask\s+([A-Za-z0-9_\[\]]+(?:\s+[0-7])?)/.exec(strippedLine);
    if (cmM) {
      const maskTok = cmM[1].trim().split(/\s+/)[0];
      const validMask = isValidShaderLabPropRef(maskTok) || maskTok === '0' || /^[RGBA]+$/i.test(maskTok);
      if (!validMask) {
        const col = cmM.index + cmM[0].indexOf(maskTok);
        diags.push({
          line: i,
          startCol: col,
          endCol: col + maskTok.length,
          message: `[UnitySense] 잘못된 ShaderLab ColorMask 값 '${maskTok}'입니다 (0 또는 R/G/B/A 조합만 허용).`,
          severity: 'error',
        });
      }
    }

    const blendM = /(?<![\w\[.])Blend\s+([^\r\n{};]+)/.exec(strippedLine);
    if (blendM) {
      const rawArgs = blendM[1].trim();
      const argsCol = blendM.index + blendM[0].indexOf(rawArgs);
      if (rawArgs.toLowerCase() !== 'off' && !isValidShaderLabPropRef(rawArgs)) {
        const withoutRt = rawArgs.replace(/^[0-7]\s+/, '');
        const commaParts = withoutRt.split(',').map((p) => p.trim());
        const isFactorValid = (tok: string) =>
          isValidShaderLabPropRef(tok) || VALID_BLEND_FACTORS.has(tok.toLowerCase());
        let blendOk = commaParts.length >= 1 && commaParts.length <= 2;
        if (blendOk) {
          for (const part of commaParts) {
            const toks = part.split(/\s+/).filter(Boolean);
            if (toks.length !== 2 || !isFactorValid(toks[0]) || !isFactorValid(toks[1])) {
              blendOk = false;
              break;
            }
          }
        }
        if (!blendOk) {
          diags.push({
            line: i,
            startCol: argsCol,
            endCol: argsCol + rawArgs.length,
            message: `[UnitySense] 잘못된 ShaderLab Blend 인자 '${rawArgs}'입니다.`,
            severity: 'error',
          });
        }
      }
    }

    const blendOpM = /(?<![\w\[.])BlendOp\s+([^\r\n{};]+)/.exec(strippedLine);
    if (blendOpM) {
      const rawArgs = blendOpM[1].trim();
      const argsCol = blendOpM.index + blendOpM[0].indexOf(rawArgs);
      const withoutRt = rawArgs.replace(/^[0-7]\s+/, '');
      const commaParts = withoutRt.split(',').map((p) => p.trim());
      const isOpValid = (tok: string) =>
        isValidShaderLabPropRef(tok) || VALID_BLEND_OPS.has(tok.toLowerCase());
      const blendOpOk =
        commaParts.length >= 1 &&
        commaParts.length <= 2 &&
        commaParts.every((p) => p.length > 0 && !/\s/.test(p) && isOpValid(p));
      if (!blendOpOk) {
        diags.push({
          line: i,
          startCol: argsCol,
          endCol: argsCol + rawArgs.length,
          message: `[UnitySense] 잘못된 ShaderLab BlendOp 값 '${rawArgs}'입니다.`,
          severity: 'error',
        });
      }
    }

    const stencilCompM = /(?<![\w\[.])Comp(?:Front|Back)?\s+(\[[A-Za-z_][A-Za-z0-9_]*\]|[A-Za-z0-9_]+)/.exec(
      strippedLine,
    );
    if (
      stencilCompM &&
      !isValidShaderLabPropRef(stencilCompM[1]) &&
      !VALID_ZTEST_VALUES.has(stencilCompM[1].toLowerCase())
    ) {
      const col = stencilCompM.index + stencilCompM[0].indexOf(stencilCompM[1]);
      diags.push({
        line: i,
        startCol: col,
        endCol: col + stencilCompM[1].length,
        message: `[UnitySense] 잘못된 ShaderLab Stencil Comp 값 '${stencilCompM[1]}'입니다.`,
        severity: 'error',
      });
    }

    const stencilOpRe =
      /(?<![\w\[.])(?:PassFront|PassBack|FailFront|FailBack|ZFailFront|ZFailBack|Fail|ZFail)\s+(\[[A-Za-z_][A-Za-z0-9_]*\]|[A-Za-z0-9_]+)/g;
    let som: RegExpExecArray | null;
    while ((som = stencilOpRe.exec(strippedLine)) !== null) {
      if (!isValidShaderLabPropRef(som[1]) && !VALID_STENCIL_OPS.has(som[1].toLowerCase())) {
        const col = som.index + som[0].indexOf(som[1]);
        diags.push({
          line: i,
          startCol: col,
          endCol: col + som[1].length,
          message: `[UnitySense] 잘못된 ShaderLab Stencil 연산 값 '${som[1]}'입니다.`,
          severity: 'error',
        });
      }
    }

    if (stencilBlockDepth > 0) {
      const stencilPassM = /(?<![\w\[.])Pass\s+(\[[A-Za-z_][A-Za-z0-9_]*\]|[A-Za-z0-9_]+)/.exec(
        strippedLine,
      );
      if (
        stencilPassM &&
        !isValidShaderLabPropRef(stencilPassM[1]) &&
        !VALID_STENCIL_OPS.has(stencilPassM[1].toLowerCase())
      ) {
        const col = stencilPassM.index + stencilPassM[0].indexOf(stencilPassM[1]);
        diags.push({
          line: i,
          startCol: col,
          endCol: col + stencilPassM[1].length,
          message: `[UnitySense] 잘못된 ShaderLab Stencil Pass 값 '${stencilPassM[1]}'입니다.`,
          severity: 'error',
        });
      }
    }
  }

  return diags;
}
