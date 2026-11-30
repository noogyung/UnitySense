import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { normalizePathKey } from '../../../shader-lsp/src/vfs/virtualPathResolver.ts';
import { resolveUnityEditorLogPath } from '../editor/unityEditorIntegration.ts';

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

function readLogTailUtf8(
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

export interface UnityShaderLogProviderOptions {
  projectRoot: string;
  logPathOverride?: string;
  onDidUpdate?: () => void;
  enableWatch?: boolean;
}

/**
 * Watches Unity Editor.log (with mtime/size caching) and exposes live Unity shader compiler
 * errors and warnings as VS Code diagnostics for open shader documents.
 */
const UNDECLARED_IDENT_RE = /(?:undeclared|unrecognized)\s+identifier\s+['"]([^'"]+)['"]/i;
const REDEF_IDENT_RE = /redefinition\s+of\s+['"]([^'"]+)['"]/i;
const OPEN_INCLUDE_RE = /(?:couldn't|cannot)\s+open\s+include\s+file[:\s]+['"]([^'"]+)['"]/i;
const KERNEL_NOT_FOUND_RE = /Kernel\s+['"]([^'"]+)['"]\s+not\s+found/i;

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

export class UnityShaderLogDiagnosticsProvider implements vscode.Disposable {
  private readonly projectRoot: string;
  private readonly logPathOverride?: string;
  private readonly onDidUpdate?: () => void;
  private watchedPath: string | null = null;
  private watchListener: ((curr: fs.Stats, prev: fs.Stats) => void) | null = null;
  private cachedLogPath = '';
  private cachedMtimeMs = -1;
  private cachedSize = -1;
  private cachedIndex: UnityShaderLogIndex = {
    byFilePath: new Map(),
    byShaderName: new Map(),
    byFileName: new Map(),
    logLength: 0,
    logEndOffset: 0,
  };
  private readonly dismissedLogOffsetByFile = new Map<string, number>();
  private readonly dismissedForDocMtime = new Map<string, number>();
  private lastLogGrowthWallClockMs = 0;

  constructor(options: UnityShaderLogProviderOptions) {
    this.projectRoot = options.projectRoot;
    this.logPathOverride = options.logPathOverride;
    this.onDidUpdate = options.onDidUpdate;
    if (options.enableWatch) {
      this.startWatch();
    }
  }

  private getLogPath(): string {
    return this.logPathOverride ?? resolveUnityEditorLogPath(this.projectRoot);
  }

  private startWatch(): void {
    const targetPath = this.getLogPath();
    this.watchedPath = targetPath;
    this.watchListener = (curr, prev) => {
      if (curr.mtimeMs !== prev.mtimeMs || curr.size !== prev.size) {
        this.refreshIfNeeded();
        this.onDidUpdate?.();
      }
    };
    try {
      fs.watchFile(targetPath, { interval: 1500, persistent: false }, this.watchListener);
    } catch {
      this.watchListener = null;
    }
  }

  public dispose(): void {
    if (this.watchedPath && this.watchListener) {
      try {
        fs.unwatchFile(this.watchedPath, this.watchListener);
      } catch {
        // Ignore unwatch errors
      }
      this.watchedPath = null;
      this.watchListener = null;
    }
  }

  private refreshIfNeeded(): void {
    const logPath = this.getLogPath();
    if (!logPath || !fs.existsSync(logPath)) {
      this.cachedLogPath = logPath;
      this.cachedMtimeMs = -1;
      this.cachedSize = -1;
      this.cachedIndex = {
        byFilePath: new Map(),
        byShaderName: new Map(),
        byFileName: new Map(),
        logLength: 0,
        logEndOffset: 0,
      };
      this.dismissedLogOffsetByFile.clear();
      this.dismissedForDocMtime.clear();
      this.lastLogGrowthWallClockMs = 0;
      return;
    }

    let st: fs.Stats;
    try {
      st = fs.statSync(logPath);
    } catch {
      return;
    }

    if (
      logPath === this.cachedLogPath &&
      st.mtimeMs === this.cachedMtimeMs &&
      st.size === this.cachedSize
    ) {
      return;
    }

    try {
      if (this.cachedSize > 0 && st.size < this.cachedSize) {
        this.dismissedLogOffsetByFile.clear();
        this.dismissedForDocMtime.clear();
      }
      if (this.cachedSize >= 0 && st.size !== this.cachedSize) {
        this.lastLogGrowthWallClockMs = Date.now();
      }
      const { content, baseOffset } = readLogTailUtf8(logPath, st.size);
      this.cachedIndex = parseUnityShaderLog(content, this.projectRoot, baseOffset);
      this.cachedLogPath = logPath;
      this.cachedMtimeMs = st.mtimeMs;
      this.cachedSize = st.size;
    } catch {
      // Ignore transient read errors while Unity writes to Editor.log
    }
  }

  public markDocumentSaved(doc: vscode.TextDocument): void {
    this.refreshIfNeeded();
    const docPath = doc.uri.fsPath;
    if (!docPath || !fs.existsSync(docPath)) return;
    try {
      const docStat = fs.statSync(docPath);
      const docKey = normalizePathKey(docPath);
      const prevDismissed = this.dismissedLogOffsetByFile.get(docKey) ?? -1;
      this.dismissedLogOffsetByFile.set(
        docKey,
        Math.max(prevDismissed, this.cachedIndex.logEndOffset),
      );
      this.dismissedForDocMtime.set(docKey, docStat.mtimeMs);
    } catch {
      // Ignore stat error
    }
  }

  public getDiagnosticsForDocument(doc: vscode.TextDocument): vscode.Diagnostic[] {
    this.refreshIfNeeded();

    const docPath = doc.uri.fsPath;
    const docKey = normalizePathKey(docPath);
    if (this.cachedMtimeMs > 0 && docPath && fs.existsSync(docPath)) {
      try {
        const docStat = fs.statSync(docPath);
        const effectiveLogMtime = Math.max(this.cachedMtimeMs, this.lastLogGrowthWallClockMs);
        if (
          docStat.mtimeMs > effectiveLogMtime + 500 &&
          this.dismissedForDocMtime.get(docKey) !== docStat.mtimeMs
        ) {
          const prevDismissed = this.dismissedLogOffsetByFile.get(docKey) ?? -1;
          this.dismissedLogOffsetByFile.set(
            docKey,
            Math.max(prevDismissed, this.cachedIndex.logEndOffset),
          );
          this.dismissedForDocMtime.set(docKey, docStat.mtimeMs);
          return [];
        }
      } catch {
        // Ignore stat error
      }
    }

    const docBase = path.basename(docPath).toLowerCase();
    const docText = doc.getText();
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

    addUnique(this.cachedIndex.byFilePath.get(docKey));

    if (declaredShaderName) {
      const byName = this.cachedIndex.byShaderName.get(declaredShaderName);
      if (byName) {
        addUnique(
          byName.filter(
            (item) => !item.filePath || normalizePathKey(item.filePath) === docKey,
          ),
        );
      }
    }

    const byFileName = this.cachedIndex.byFileName.get(docBase);
    if (byFileName) {
      addUnique(
        byFileName.filter(
          (item) => !item.filePath || normalizePathKey(item.filePath) === docKey,
        ),
      );
    }

    if (matched.length === 0) return [];

    const strippedLines = stripShaderCommentsPreservingLines(docText);
    const strippedJoined = strippedLines.join('\n');
    let diskLines: string[] | null = null;
    if (doc.isDirty && docPath && fs.existsSync(docPath)) {
      try {
        diskLines = fs.readFileSync(docPath, 'utf8').split(/\r?\n/);
      } catch {
        diskLines = null;
      }
    }
    const maxLine = Math.max(0, doc.lineCount - 1);
    const diagnostics: vscode.Diagnostic[] = [];

    const dismissedOffset = this.dismissedLogOffsetByFile.get(docKey) ?? -1;

    for (const item of matched) {
      if (item.logOffset < dismissedOffset) {
        continue;
      }
      let targetLine = Math.min(Math.max(0, item.line), maxLine);

      const identMatch =
        UNDECLARED_IDENT_RE.exec(item.message) ?? REDEF_IDENT_RE.exec(item.message);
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
          } else if (diskLines && diskLines[targetLine] !== doc.lineAt(targetLine).text) {
            continue;
          }
        }
      }

      const lineText = doc.lineAt(targetLine).text;
      const startCol = Math.max(0, lineText.search(/\S/));
      const endCol = Math.max(startCol, lineText.trimEnd().length);
      const apiSuffix = item.apis.length > 0 ? ` (${item.apis.join(', ')})` : '';
      const diag = new vscode.Diagnostic(
        new vscode.Range(targetLine, startCol, targetLine, endCol),
        `[Unity] ${item.message}${apiSuffix}`,
        item.severity === 'error'
          ? vscode.DiagnosticSeverity.Error
          : vscode.DiagnosticSeverity.Warning,
      );
      diag.source = 'Unity Shader Compiler';
      diagnostics.push(diag);
    }

    return diagnostics;
  }
}
