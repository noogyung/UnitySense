import fs from 'node:fs';
import path from 'node:path';

export interface WorkspaceFileIndexOptions {
  ttlMs?: number;
}

/**
 * Cached, symlink-cycle-safe workspace file index to prevent repeated
 * synchronous full-tree directory walks across extension providers.
 */
export class WorkspaceFileIndex {
  private readonly cache = new Map<string, { files: string[]; expiresAt: number }>();
  private readonly ttlMs: number;
  private generation = 0;

  constructor(options: WorkspaceFileIndexOptions = {}) {
    this.ttlMs = options.ttlMs ?? 10_000;
  }

  public getGeneration(): number {
    return this.generation;
  }

  public invalidate(rootPrefix?: string): void {
    this.generation++;
    if (!rootPrefix) {
      this.cache.clear();
      return;
    }
    const normPrefix = path.resolve(rootPrefix).toLowerCase();
    for (const key of this.cache.keys()) {
      if (key.toLowerCase().startsWith(normPrefix)) {
        this.cache.delete(key);
      }
    }
  }

  public getFiles(rootDir: string, extensions: readonly string[]): string[] {
    const absRoot = path.resolve(rootDir);
    const extKey = extensions.map((e) => e.toLowerCase()).sort().join(',');
    const cacheKey = `${absRoot}|${extKey}`;
    const now = Date.now();
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.files;
    }

    const extSet = new Set(extensions.map((e) => e.toLowerCase()));
    const files = walkDirectorySafe(absRoot, extSet);
    this.cache.set(cacheKey, { files, expiresAt: now + this.ttlMs });
    return files;
  }
}

export function walkDirectorySafe(rootDir: string, extSet?: ReadonlySet<string>): string[] {
  const out: string[] = [];
  if (!fs.existsSync(rootDir)) return out;

  const visitedDirs = new Set<string>();
  const stack: string[] = [rootDir];

  while (stack.length > 0) {
    const dir = stack.pop()!;
    let realDir: string;
    try {
      realDir = fs.realpathSync(dir);
    } catch {
      continue;
    }
    const dirKey = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
    if (visitedDirs.has(dirKey)) continue;
    visitedDirs.add(dirKey);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isSymbolicLink()) {
        try {
          if (fs.statSync(full).isDirectory()) {
            stack.push(full);
            continue;
          }
        } catch {
          continue;
        }
        if (!extSet || extSet.has(path.extname(entry.name).toLowerCase())) {
          out.push(full);
        }
      } else if (entry.isFile()) {
        if (!extSet || extSet.has(path.extname(entry.name).toLowerCase())) {
          out.push(full);
        }
      }
    }
  }

  return out;
}

export const sharedWorkspaceFileIndex = new WorkspaceFileIndex();
