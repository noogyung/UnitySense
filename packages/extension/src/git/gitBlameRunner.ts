import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { type GitBlameLineInfo, parseGitBlamePorcelain } from './gitBlameParser.ts';

const execFileAsync = promisify(execFile);

const GIT_BLAME_TIMEOUT_MS = 10_000;
const MAX_BLAME_OUTPUT_BYTES = 16 * 1024 * 1024;

export type GitBlameRunner = (filePath: string, unsavedContent?: string) => Promise<string | null>;

export interface BlameDocumentInput {
  key: string;
  filePath: string;
  isDirty: boolean;
  docVersion: number;
  getText: () => string;
}

interface CachedBlameEntry {
  mtimeMs: number;
  docVersion: number;
  isDirty: boolean;
  linesByNumber: Map<number, GitBlameLineInfo>;
}

/** Resolves the git executable path, falling back to 'git' when unconfigured. */
export function resolveGitExecutable(configuredPath?: string): string {
  if (typeof configuredPath === 'string' && configuredPath.trim().length > 0) {
    return configuredPath.trim();
  }
  return 'git';
}

/** Runs `git blame --porcelain --contents -` by streaming unsaved buffer content to stdin. */
export function runGitBlameWithStdin(
  gitBin: string,
  cwd: string,
  baseName: string,
  stdinContent: string,
): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const finish = (val: string | null) => {
      if (!settled) {
        settled = true;
        if (timeoutHandle) clearTimeout(timeoutHandle);
        resolve(val);
      }
    };

    try {
      const child = spawn(
        gitBin,
        ['blame', '--porcelain', '--contents', '-', '--', baseName],
        {
          cwd,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'ignore'],
        },
      );
      timeoutHandle = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // Ignore kill failure
        }
        finish(null);
      }, GIT_BLAME_TIMEOUT_MS);

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      child.stdout?.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes <= MAX_BLAME_OUTPUT_BYTES) {
          chunks.push(chunk);
        }
      });
      child.on('error', () => finish(null));
      child.on('close', (code) => {
        if (code === 0 && chunks.length > 0) {
          finish(Buffer.concat(chunks).toString('utf8'));
        } else {
          finish(null);
        }
      });

      child.stdin?.on('error', () => {
        // Ignore broken pipe when file is untracked
      });
      child.stdin?.end(stdinContent, 'utf8');
    } catch {
      finish(null);
    }
  });
}

/** Executes git blame on disk or against unsaved content via stdin. */
export async function defaultGitBlameRunner(
  filePath: string,
  unsavedContent?: string,
  configuredGitPath?: string,
): Promise<string | null> {
  const cwd = path.dirname(filePath);
  const baseName = path.basename(filePath);
  const gitBin = resolveGitExecutable(configuredGitPath);

  if (unsavedContent !== undefined) {
    const stdinOutput = await runGitBlameWithStdin(gitBin, cwd, baseName, unsavedContent);
    if (stdinOutput !== null) return stdinOutput;
  }

  try {
    const { stdout } = await execFileAsync(
      gitBin,
      ['blame', '--porcelain', '--', baseName],
      {
        cwd,
        maxBuffer: MAX_BLAME_OUTPUT_BYTES,
        timeout: GIT_BLAME_TIMEOUT_MS,
        windowsHide: true,
      },
    );
    return stdout;
  } catch {
    return null;
  }
}

/** Caches parsed git blame maps by file mtime and document dirty version, deduplicating concurrent loads. */
export class GitBlameCache {
  private readonly runner: GitBlameRunner;
  private readonly cache = new Map<string, CachedBlameEntry>();
  private readonly pendingLoads = new Map<string, Promise<Map<number, GitBlameLineInfo> | null>>();
  private readonly closedDocs = new Set<string>();
  private disposed = false;

  constructor(runner: GitBlameRunner) {
    this.runner = runner;
  }

  public async load(input: BlameDocumentInput): Promise<Map<number, GitBlameLineInfo> | null> {
    if (this.disposed) return null;

    let mtimeMs = 0;
    try {
      mtimeMs = (await fs.promises.stat(input.filePath)).mtimeMs;
    } catch {
      return null;
    }

    const { key, isDirty, docVersion } = input;
    this.closedDocs.delete(key);
    const cached = this.cache.get(key);
    if (
      cached &&
      cached.mtimeMs === mtimeMs &&
      cached.isDirty === isDirty &&
      (!isDirty || cached.docVersion === docVersion)
    ) {
      return cached.linesByNumber;
    }

    const inFlightKey = `${key}|${mtimeMs}|${isDirty ? docVersion : 'clean'}`;
    const existingLoad = this.pendingLoads.get(inFlightKey);
    if (existingLoad) {
      return existingLoad;
    }

    const loadPromise = (async (): Promise<Map<number, GitBlameLineInfo> | null> => {
      const output = await this.runner(input.filePath, isDirty ? input.getText() : undefined);
      if (!output || this.disposed || this.closedDocs.has(key)) {
        return null;
      }

      const parsed = parseGitBlamePorcelain(output);
      const linesByNumber = new Map<number, GitBlameLineInfo>();
      for (const item of parsed) {
        linesByNumber.set(item.lineNumber, item);
      }

      if (!this.disposed && !this.closedDocs.has(key)) {
        this.cache.set(key, { mtimeMs, docVersion, isDirty, linesByNumber });
      }
      return linesByNumber;
    })().finally(() => {
      this.pendingLoads.delete(inFlightKey);
    });

    this.pendingLoads.set(inFlightKey, loadPromise);
    return loadPromise;
  }

  public invalidate(key: string): void {
    this.cache.delete(key);
  }

  public markClosed(key: string): void {
    this.closedDocs.add(key);
    this.cache.delete(key);
    for (const inFlightKey of this.pendingLoads.keys()) {
      if (inFlightKey.startsWith(`${key}|`)) {
        this.pendingLoads.delete(inFlightKey);
      }
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.cache.clear();
    this.pendingLoads.clear();
    this.closedDocs.clear();
  }
}
