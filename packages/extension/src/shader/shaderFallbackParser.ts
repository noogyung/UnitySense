export interface ShaderDirectiveTarget {
  kind: 'Fallback' | 'UsePass';
  shaderName: string;
  passName?: string;
  line: number;
  startCol: number;
  endCol: number;
}

export function stripCommentsAndHlslBlocksPreservingLayout(shaderText: string): string {
  let out = '';
  let i = 0;
  const len = shaderText.length;
  let inLineComment = false;
  let inBlockComment = false;
  let inString = false;

  while (i < len) {
    const ch = shaderText[i];
    const next = i + 1 < len ? shaderText[i + 1] : '';

    if (inLineComment) {
      if (ch === '\n' || ch === '\r') {
        inLineComment = false;
        out += ch;
      } else {
        out += ' ';
      }
      i++;
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        out += '  ';
        i += 2;
      } else {
        out += ch === '\n' || ch === '\r' ? ch : ' ';
        i++;
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      out += '  ';
      i += 2;
      continue;
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true;
      out += '  ';
      i += 2;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }

    out += ch;
    i++;
  }

  return out.replace(
    /\b(?:HLSLPROGRAM|HLSLINCLUDE)[\s\S]*?\bENDHLSL\b|\b(?:CGPROGRAM|CGINCLUDE)[\s\S]*?\bENDCG\b/g,
    (block) => block.replace(/[^\r\n]/g, ' '),
  );
}

/**
 * Find Fallback "..." or UsePass "ShaderName/PassName" directive at the given 0-based cursor position.
 */
export function findFallbackOrUsePassAtPosition(
  shaderText: string,
  line: number,
  character: number,
): ShaderDirectiveTarget | null {
  const clean = stripCommentsAndHlslBlocksPreservingLayout(shaderText);

  const fallbackRe = /\bFallback\s+"([^"]+)"/gi;
  let match: RegExpExecArray | null;
  while ((match = fallbackRe.exec(clean)) !== null) {
    const rawName = match[1].trim();
    if (!rawName || rawName.toLowerCase() === 'off') continue;

    const fullMatch = match[0];
    const quoteIdx = fullMatch.indexOf('"');
    const nameOffset = fullMatch.indexOf(match[1], quoteIdx + 1);
    if (nameOffset < 0) continue;

    const absStart = match.index + nameOffset;
    const prefix = clean.slice(0, absStart);
    const lastNewline = prefix.lastIndexOf('\n');
    const matchLine = prefix.split('\n').length - 1;
    const startCol = lastNewline < 0 ? absStart : absStart - lastNewline - 1;
    const endCol = startCol + match[1].length;

    const kwPrefix = clean.slice(0, match.index);
    const kwLastNewline = kwPrefix.lastIndexOf('\n');
    const directiveStartCol = kwLastNewline < 0 ? match.index : match.index - kwLastNewline - 1;
    const directiveEndCol = directiveStartCol + fullMatch.length;

    if (matchLine === line && character >= directiveStartCol && character <= directiveEndCol) {
      return {
        kind: 'Fallback',
        shaderName: rawName,
        line: matchLine,
        startCol,
        endCol,
      };
    }
  }

  const usePassRe = /\bUsePass\s+"([^"]+)\/([^"\/]+)"/gi;
  while ((match = usePassRe.exec(clean)) !== null) {
    const shaderName = match[1].trim();
    const passName = match[2].trim();
    if (!shaderName || !passName) continue;

    const fullMatch = match[0];
    const quoteIdx = fullMatch.indexOf('"');
    const innerStart = quoteIdx + 1;
    const absStart = match.index + innerStart;
    const innerLen = match[1].length + 1 + match[2].length;
    const prefix = clean.slice(0, absStart);
    const lastNewline = prefix.lastIndexOf('\n');
    const matchLine = prefix.split('\n').length - 1;
    const startCol = lastNewline < 0 ? absStart : absStart - lastNewline - 1;
    const endCol = startCol + innerLen;

    const kwPrefix = clean.slice(0, match.index);
    const kwLastNewline = kwPrefix.lastIndexOf('\n');
    const directiveStartCol = kwLastNewline < 0 ? match.index : match.index - kwLastNewline - 1;
    const directiveEndCol = directiveStartCol + fullMatch.length;

    if (matchLine === line && character >= directiveStartCol && character <= directiveEndCol) {
      return {
        kind: 'UsePass',
        shaderName,
        passName,
        line: matchLine,
        startCol,
        endCol,
      };
    }
  }

  return null;
}
