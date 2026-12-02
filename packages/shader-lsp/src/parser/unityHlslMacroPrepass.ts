import type { HlslSymbolEntry } from '../../../extension/src/contracts/index.ts';
import {
  UNITY_BUILTIN_MACROS,
  normalizeMacroCodeSegment,
  type UnityMacroSpec,
} from './unityHlslMacroRules.ts';

export { UNITY_BUILTIN_MACROS, type UnityMacroSpec };

export interface MacroPrepassResult {
  normalizedText: string;
  synthesizedSymbols: HlslSymbolEntry[];
  lineMap: number[];
}

function transformCodeSegments(
  line: string,
  inBlockComment: boolean,
  transform: (codeSegment: string, segmentStartCol: number) => string,
): { result: string; inBlockComment: boolean } {
  let out = '';
  let i = 0;
  let codeStart = 0;
  let inString = false;

  const flushCode = (end: number): void => {
    if (end > codeStart) {
      out += transform(line.slice(codeStart, end), codeStart);
    }
  };

  while (i < line.length) {
    const ch = line[i];
    const next = line[i + 1];

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        out += '*/';
        i += 2;
        inBlockComment = false;
        codeStart = i;
      } else {
        out += ch;
        i++;
      }
      continue;
    }

    if (inString) {
      if (ch === '\\' && i + 1 < line.length) {
        out += line.slice(i, i + 2);
        i += 2;
        continue;
      }
      out += ch;
      if (ch === '"') {
        inString = false;
        codeStart = i + 1;
      }
      i++;
      continue;
    }

    if (ch === '/' && next === '/') {
      flushCode(i);
      out += line.slice(i);
      codeStart = line.length;
      break;
    }

    if (ch === '/' && next === '*') {
      flushCode(i);
      out += '/*';
      i += 2;
      inBlockComment = true;
      continue;
    }

    if (ch === '"') {
      flushCode(i);
      out += '"';
      i++;
      inString = true;
      continue;
    }

    i++;
  }

  if (!inBlockComment && !inString && codeStart < line.length) {
    flushCode(line.length);
  }

  return { result: out, inBlockComment };
}

export class UnityHlslMacroPrepass {
  public getBuiltinMacro(name: string): UnityMacroSpec | undefined {
    return UNITY_BUILTIN_MACROS.find((m) => m.name === name);
  }

  public preprocess(sourceText: string, fileUri = ''): MacroPrepassResult {
    const rawLines = sourceText.split('\n');
    const outLines: string[] = [];
    const lineMap: number[] = [];
    const synthesizedSymbols: HlslSymbolEntry[] = [];
    let inBlockComment = false;
    let inDefineContinuation = false;

    for (let i = 0; i < rawLines.length; i++) {
      const rawLine = rawLines[i];
      const hasCr = rawLine.endsWith('\r');
      const line = hasCr ? rawLine.slice(0, -1) : rawLine;
      lineMap.push(i);

      const isPreprocLine = /^\s*#/.test(line);
      const isDefineLine = /^\s*#\s*define\b/.test(line);
      const skipPrepass = isPreprocLine || inDefineContinuation;
      const transformed = transformCodeSegments(line, inBlockComment, (codeSegment, segmentStartCol) => {
        if (skipPrepass) {
          return codeSegment;
        }
        return normalizeMacroCodeSegment(
          codeSegment,
          line,
          i,
          segmentStartCol,
          fileUri,
          synthesizedSymbols,
        );
      });

      inBlockComment = transformed.inBlockComment;
      if (isDefineLine || inDefineContinuation) {
        inDefineContinuation = line.trimEnd().endsWith('\\');
      } else {
        inDefineContinuation = false;
      }
      outLines.push(hasCr ? `${transformed.result}\r` : transformed.result);
    }

    return {
      normalizedText: outLines.join('\n'),
      synthesizedSymbols,
      lineMap,
    };
  }
}
