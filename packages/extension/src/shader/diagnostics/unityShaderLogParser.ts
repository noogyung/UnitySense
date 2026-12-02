import fs from 'node:fs';
import path from 'node:path';
import { normalizePathKey } from '../../../../shader-lsp/src/vfs/virtualPathResolver.ts';

export interface UnityShaderLogDiagnostic {
  severity: 'error' | 'warning';
  shaderName: string;
  filePath: string | null;
  line: number;
  message: string;
  apis: string[];
  logOffset: number;
}

export interface UnityShaderLogIndex {
  byFilePath: Map<string, UnityShaderLogDiagnostic[]>;
  byShaderName: Map<string, UnityShaderLogDiagnostic[]>;
  byFileName: Map<string, UnityShaderLogDiagnostic[]>;
  logLength: number;
  logEndOffset: number;
}

export interface ResolvedLogDiagnostic {
  line: number;
  startCol: number;
  endCol: number;
  message: string;
  severity: 'error' | 'warning';
}

const MAX_LOG_TAIL_BYTES = 4 * 1024 * 1024; // 4 MB
const SHADER_IMPORT_RE =
  /(?:Start importing|Updating|Reimporting|ImportAsset:)\s*['"]?([^'"\r\n]+?\.(?:shader|urtshader|compute|hlsl|hlsli|cginc))/i;
const UNITY6_SHADER_IMPORT_RE =
  /\bImporting\s+'GUID:\s*[0-9a-f]+\s*-\s*Path:\s*([^'\r\n]+?\.(?:shader|urtshader|compute|hlsl|hlsli|cginc))'\s+with\s+importer\s+\((?:ShaderImporter|ComputeShaderImporter)\)/i;
const COMPILING_SHADER_RE = /Compiling shader\s+["']([^"']+)["']/i;
const SHADER_LOG_LINE_RE = /(?:^|[\s|\]])Shader\s+(error|warning)\s+in\s+'([^']+)':\s*(.+)$/i;
const AT_FILE_LINE_RE = /\bat\s+([^(\r\n]+?)\((\d+)\)/;
const AT_LINE_ONLY_RE = /\bat\s+line\s+(\d+)\b/i;
const ON_API_SUFFIX_RE = /\s*\(on\s+([^)]+)\)\s*$/i;
const SHADER_FILE_EXT_RE = /\.(?:shader|urtshader|compute|hlsl|hlsli|cginc)$/i;

const UNDECLARED_IDENT_RE = /(?:undeclared|unrecognized)\s+identifier\s+['"]([^'"]+)['"]/i;
const REDEF_IDENT_RE = /redefinition\s+of\s+['"]([^'"]+)['"]/i;
const OPEN_INCLUDE_RE = /(?:couldn't|cannot)\s+open\s+include\s+file[:\s]+['"]([^'"]+)['"]/i;
const KERNEL_NOT_FOUND_RE = /Kernel\s+['"]([^'"]+)['"]\s+not\s+found/i;

function resolveLoggedFilePath(rawPath: string, projectRoot: string): string {
  const cleaned = rawPath.trim().replace(/^["']|["']$/g, '');
  if (path.isAbsolute(cleaned)) {
    return path.resolve(cleaned);
  }
  return path.resolve(projectRoot, cleaned);
}

/**
 * Parse Unity Editor.log content into an indexed map of active shader compiler errors/warnings.
 * Automatically clears earlier diagnostics for a file or shader when a newer import/compile begins.
 */
export function parseUnityShaderLog(
  logContent: string,
  projectRoot: string,
  baseOffset = 0,
): UnityShaderLogIndex {
  const entries = new Map<string, UnityShaderLogDiagnostic>();

  const deleteByFile = (normFileKey: string, baseLower: string) => {
    for (const [key, item] of entries.entries()) {
      if (item.filePath && normalizePathKey(item.filePath) === normFileKey) {
        entries.delete(key);
        continue;
      }
      if (!item.filePath && item.shaderName.toLowerCase() === baseLower) {
        entries.delete(key);
      }
    }
  };

  const deleteByShaderName = (shaderName: string) => {
    for (const [key, item] of entries.entries()) {
      if (item.shaderName === shaderName) {
        entries.delete(key);
      }
    }
  };

  let pos = 0;
  let currentOffset = baseOffset;
  while (pos < logContent.length) {
    const nlIdx = logContent.indexOf('\n', pos);
    const rawSegment = nlIdx >= 0 ? logContent.slice(pos, nlIdx + 1) : logContent.slice(pos);
    pos = nlIdx >= 0 ? nlIdx + 1 : logContent.length;
    const lineOffset = currentOffset;
    currentOffset += Buffer.byteLength(rawSegment, 'utf8');
    const trimmed = rawSegment.trim();
    if (!trimmed) continue;

    const importMatch = SHADER_IMPORT_RE.exec(trimmed) ?? UNITY6_SHADER_IMPORT_RE.exec(trimmed);
    if (importMatch) {
      const resolved = resolveLoggedFilePath(importMatch[1], projectRoot);
      deleteByFile(normalizePathKey(resolved), path.basename(resolved).toLowerCase());
      if (/\.(?:shader|urtshader)$/i.test(resolved) && fs.existsSync(resolved)) {
        try {
          const shaderSrc = fs.readFileSync(resolved, 'utf8');
          const declMatch = /^\s*Shader\s+"([^"]+)"/m.exec(shaderSrc);
          if (declMatch) {
            deleteByShaderName(declMatch[1].trim());
          }
        } catch {
          // Ignore unreadable shader file
        }
      }
      continue;
    }

    const compileMatch = COMPILING_SHADER_RE.exec(trimmed);
    if (compileMatch) {
      deleteByShaderName(compileMatch[1]);
      continue;
    }

    const diagMatch = SHADER_LOG_LINE_RE.exec(trimmed);
    if (!diagMatch) continue;

    const severity = diagMatch[1].toLowerCase() === 'error' ? 'error' : 'warning';
    const shaderName = diagMatch[2].trim();
    let rest = diagMatch[3].trim();

    const apis: string[] = [];
    const apiMatch = ON_API_SUFFIX_RE.exec(rest);
    if (apiMatch) {
      for (const api of apiMatch[1].split(',')) {
        const cleanApi = api.trim();
        if (cleanApi && !apis.includes(cleanApi)) {
          apis.push(cleanApi);
        }
      }
      rest = rest.slice(0, apiMatch.index).trim();
    }

    let filePath: string | null = null;
    let line = 0;
    const atFileMatch = AT_FILE_LINE_RE.exec(rest);
    if (atFileMatch) {
      filePath = resolveLoggedFilePath(atFileMatch[1], projectRoot);
      const parsedLine = Number.parseInt(atFileMatch[2], 10);
      line = Number.isFinite(parsedLine) && parsedLine > 0 ? parsedLine - 1 : 0;
    } else {
      const atLineMatch = AT_LINE_ONLY_RE.exec(rest);
      if (atLineMatch) {
        const parsedLine = Number.parseInt(atLineMatch[1], 10);
        line = Number.isFinite(parsedLine) && parsedLine > 0 ? parsedLine - 1 : 0;
      }
    }

    const fileKey = filePath ? normalizePathKey(filePath) : '';
    const dedupeKey = `${severity}|${shaderName}|${fileKey}|${line}|${rest}`;
    const existing = entries.get(dedupeKey);
    if (existing) {
      if (lineOffset > existing.logOffset) {
        existing.logOffset = lineOffset;
      }
      for (const api of apis) {
        if (!existing.apis.includes(api)) {
          existing.apis.push(api);
        }
      }
    } else {
      entries.set(dedupeKey, {
        severity,
        shaderName,
        filePath,
        line,
        message: rest,
        apis,
        logOffset: lineOffset,
      });
    }
  }

  const byFilePath = new Map<string, UnityShaderLogDiagnostic[]>();
  const byShaderName = new Map<string, UnityShaderLogDiagnostic[]>();
  const byFileName = new Map<string, UnityShaderLogDiagnostic[]>();

  const pushTo = (map: Map<string, UnityShaderLogDiagnostic[]>, key: string, item: UnityShaderLogDiagnostic) => {
    const arr = map.get(key);
    if (arr) {
      arr.push(item);
    } else {
      map.set(key, [item]);
    }
  };

  for (const item of entries.values()) {
    if (item.filePath) {
      pushTo(byFilePath, normalizePathKey(item.filePath), item);
    }
    pushTo(byShaderName, item.shaderName, item);
    if (SHADER_FILE_EXT_RE.test(item.shaderName)) {
      pushTo(byFileName, path.basename(item.shaderName).toLowerCase(), item);
    }
  }

  const logEndOffset = baseOffset + Buffer.byteLength(logContent, 'utf8');
  return { byFilePath, byShaderName, byFileName, logLength: logContent.length, logEndOffset };
}

/**
 * Read the tail (up to 4 MB) of a UTF-8 log file, aligning to a newline boundary.
 */
export function readLogTailUtf8(
  logPath: string,
  size: number,
): { content: string; baseOffset: number } {
  if (size <= MAX_LOG_TAIL_BYTES) {
    return { content: fs.readFileSync(logPath, 'utf8'), baseOffset: 0 };
  }

  const fd = fs.openSync(logPath, 'r');
  try {
    const startOffset = size - MAX_LOG_TAIL_BYTES;
    const buffer = Buffer.allocUnsafe(MAX_LOG_TAIL_BYTES);
    const bytesRead = fs.readSync(fd, buffer, 0, MAX_LOG_TAIL_BYTES, startOffset);
    const chunk = buffer.subarray(0, bytesRead).toString('utf8');
    const firstNewline = chunk.indexOf('\n');
    if (firstNewline >= 0) {
      const skippedBytes = Buffer.byteLength(chunk.slice(0, firstNewline + 1), 'utf8');
      return {
        content: chunk.slice(firstNewline + 1),
        baseOffset: startOffset + skippedBytes,
      };
    }
    return { content: chunk, baseOffset: startOffset };
  } finally {
    fs.closeSync(fd);
  }
}

function stripShaderCommentsPreservingLines(text: string): string[] {
  const withoutBlock = text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\r\n]/g, ' '));
  return withoutBlock.split(/\r?\n/).map((line) => line.replace(/\/\/.*$/, ''));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findClosestLineWithIdentifier(
  strippedLines: readonly string[],
  ident: string,
  preferredLine: number,
): number | null {
  const re = new RegExp(`\\b${escapeRegExp(ident)}\\b`);
  if (preferredLine >= 0 && preferredLine < strippedLines.length && re.test(strippedLines[preferredLine])) {
    return preferredLine;
  }
  let bestLine: number | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < strippedLines.length; i++) {
    if (re.test(strippedLines[i])) {
      const dist = Math.abs(i - preferredLine);
      if (dist < bestDist) {
        bestDist = dist;
        bestLine = i;
      }
    }
  }
  return bestLine;
}

/**
 * Match indexed Unity shader log diagnostics against a shader document and relocate lines
 * when identifiers or edits have shifted.
 */
export function matchAndRelocateLogDiagnostics(params: {
  index: UnityShaderLogIndex;
  docPath: string;
  docText: string;
  lineCount: number;
  getLineText: (line: number) => string;
  diskLines: readonly string[] | null;
  dismissedOffset: number;
}): ResolvedLogDiagnostic[] {
  const { index, docPath, docText, lineCount, getLineText, diskLines, dismissedOffset } = params;
  const docKey = normalizePathKey(docPath);
  const docBase = path.basename(docPath).toLowerCase();
  const shaderDeclMatch = /^\s*Shader\s+"([^"]+)"/m.exec(docText);
  const declaredShaderName = shaderDeclMatch ? shaderDeclMatch[1].trim() : null;

  const matched: UnityShaderLogDiagnostic[] = [];
  const seen = new Set<string>();
  const addUnique = (items: UnityShaderLogDiagnostic[] | undefined) => {
    if (!items) return;
    for (const item of items) {
      const key = `${item.severity}|${item.shaderName}|${item.filePath ?? ''}|${item.line}|${item.message}`;
      if (!seen.has(key)) {
        seen.add(key);
        matched.push(item);
      }
    }
  };

  addUnique(index.byFilePath.get(docKey));

  if (declaredShaderName) {
    const byName = index.byShaderName.get(declaredShaderName);
    if (byName) {
      addUnique(
        byName.filter((item) => !item.filePath || normalizePathKey(item.filePath) === docKey),
      );
    }
  }

  const byFileName = index.byFileName.get(docBase);
  if (byFileName) {
    addUnique(
      byFileName.filter((item) => !item.filePath || normalizePathKey(item.filePath) === docKey),
    );
  }

  if (matched.length === 0) return [];

  const strippedLines = stripShaderCommentsPreservingLines(docText);
  const strippedJoined = strippedLines.join('\n');
  const maxLine = Math.max(0, lineCount - 1);
  const resolved: ResolvedLogDiagnostic[] = [];

  for (const item of matched) {
    if (item.logOffset < dismissedOffset) {
      continue;
    }
    let targetLine = Math.min(Math.max(0, item.line), maxLine);

    const identMatch = UNDECLARED_IDENT_RE.exec(item.message) ?? REDEF_IDENT_RE.exec(item.message);
    if (identMatch?.[1]) {
      const relocated = findClosestLineWithIdentifier(strippedLines, identMatch[1], targetLine);
      if (relocated === null) {
        continue;
      }
      targetLine = relocated;
    } else {
      const incMatch = OPEN_INCLUDE_RE.exec(item.message);
      if (incMatch?.[1]) {
        const incRe = new RegExp(`^\\s*#\\s*include\\b[^\\r\\n]*${escapeRegExp(incMatch[1])}`, 'm');
        if (!incRe.test(strippedJoined)) {
          continue;
        }
      } else {
        const kernelMatch = KERNEL_NOT_FOUND_RE.exec(item.message);
        if (kernelMatch?.[1]) {
          const kernelRe = new RegExp(`\\b${escapeRegExp(kernelMatch[1])}\\s*\\(`);
          if (kernelRe.test(strippedJoined)) {
            continue;
          }
        } else if (diskLines && diskLines[targetLine] !== getLineText(targetLine)) {
          continue;
        }
      }
    }

    const lineText = getLineText(targetLine);
    const startCol = Math.max(0, lineText.search(/\S/));
    const endCol = Math.max(startCol, lineText.trimEnd().length);
    const apiSuffix = item.apis.length > 0 ? ` (${item.apis.join(', ')})` : '';
    resolved.push({
      line: targetLine,
      startCol,
      endCol,
      message: `[Unity] ${item.message}${apiSuffix}`,
      severity: item.severity,
    });
  }

  return resolved;
}
