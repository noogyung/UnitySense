import fs from 'node:fs';
import * as vscode from 'vscode';
import { normalizePathKey } from '../../../unity-core/src/vfs/virtualPathResolver.ts';
import { resolveUnityEditorLogPath } from '../editor/unityEditorIntegration.ts';
import {
  matchAndRelocateLogDiagnostics,
  parseUnityShaderLog,
  readLogTailUtf8,
  type UnityShaderLogDiagnostic,
  type UnityShaderLogIndex,
} from './diagnostics/unityShaderLogParser.ts';

export {
  parseUnityShaderLog,
  type UnityShaderLogDiagnostic,
  type UnityShaderLogIndex,
};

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

    let diskLines: string[] | null = null;
    if (doc.isDirty && docPath && fs.existsSync(docPath)) {
      try {
        diskLines = fs.readFileSync(docPath, 'utf8').split(/\r?\n/);
      } catch {
        diskLines = null;
      }
    }

    const resolved = matchAndRelocateLogDiagnostics({
      index: this.cachedIndex,
      docPath,
      docText: doc.getText(),
      lineCount: doc.lineCount,
      getLineText: (line) => doc.lineAt(line).text,
      diskLines,
      dismissedOffset: this.dismissedLogOffsetByFile.get(docKey) ?? -1,
    });

    return resolved.map((item) => {
      const diag = new vscode.Diagnostic(
        new vscode.Range(item.line, item.startCol, item.line, item.endCol),
        item.message,
        item.severity === 'error'
          ? vscode.DiagnosticSeverity.Error
          : vscode.DiagnosticSeverity.Warning,
      );
      diag.source = 'Unity Shader Compiler';
      return diag;
    });
  }
}
