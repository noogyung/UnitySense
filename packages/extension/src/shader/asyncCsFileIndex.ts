import fs from 'node:fs';
import path from 'node:path';
import type { ICsFileIndexProvider } from '../../../unity-core/src/shader/customEditor/customEditorCache.ts';
import { normalizePathKey } from '../../../unity-core/src/vfs/virtualPathResolver.ts';

const SKIP_DIRS = new Set([
  'bin',
  'obj',
  '.git',
  'node_modules',
  'Tests',
  'Samples~',
  'Documentation~',
]);

async function walkCsFilesAsync(rootDir: string, signal: { cancelled: boolean }): Promise<string[]> {
  const results: string[] = [];
  if (!rootDir || !fs.existsSync(rootDir)) return results;

  const visited = new Set<string>();
  const stack: string[] = [rootDir];
  while (stack.length > 0 && !signal.cancelled) {
    const current = stack.pop()!;
    let realCurrent: string;
    try {
      realCurrent = await fs.promises.realpath(current);
    } catch {
      continue;
    }
    const dirKey = normalizePathKey(realCurrent);
    if (visited.has(dirKey)) continue;
    visited.add(dirKey);

    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (signal.cancelled) break;
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        if (!SKIP_DIRS.has(entry.name)) {
          const full = path.join(current, entry.name);
          try {
            if (entry.isDirectory() || (await fs.promises.stat(full)).isDirectory()) {
              stack.push(full);
            }
          } catch {
            // Ignore broken symlinks
          }
        }
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.cs')) {
        results.push(path.join(current, entry.name));
      }
    }
  }
  return results;
}

/**
 * Non-blocking background `.cs` file index implementing `ICsFileIndexProvider` (DIP)
 * so `CustomEditor` F12 lookups avoid synchronous directory walks on large `PackageCache` trees.
 */
export class AsyncCsFileIndex implements ICsFileIndexProvider {
  private readonly cache = new Map<string, string[]>();
  private warmupTimer: ReturnType<typeof setTimeout> | undefined;
  private signal = { cancelled: false };

  public getCachedCsFiles(rootDir: string): readonly string[] | null {
    return this.cache.get(normalizePathKey(rootDir)) ?? null;
  }

  public scheduleWarmup(roots: readonly string[], delayMs = 50): void {
    this.cancelPending();
    this.signal = { cancelled: false };
    const currentSignal = this.signal;
    this.warmupTimer = setTimeout(() => {
      this.warmupTimer = undefined;
      void this.warmRoots(roots, currentSignal);
    }, delayMs);
  }

  private async warmRoots(roots: readonly string[], signal: { cancelled: boolean }): Promise<void> {
    for (const root of roots) {
      if (signal.cancelled) return;
      const files = await walkCsFilesAsync(root, signal);
      if (!signal.cancelled) {
        this.cache.set(normalizePathKey(root), files);
      }
    }
  }

  public invalidate(rootOrFile?: string): void {
    if (!rootOrFile) {
      this.cache.clear();
      return;
    }
    const norm = normalizePathKey(rootOrFile);
    for (const key of this.cache.keys()) {
      if (norm === key || norm.startsWith(key + '/') || key.startsWith(norm + '/')) {
        this.cache.delete(key);
      }
    }
  }

  private cancelPending(): void {
    this.signal.cancelled = true;
    if (this.warmupTimer) {
      clearTimeout(this.warmupTimer);
      this.warmupTimer = undefined;
    }
  }

  public dispose(): void {
    this.cancelPending();
    this.cache.clear();
  }
}
