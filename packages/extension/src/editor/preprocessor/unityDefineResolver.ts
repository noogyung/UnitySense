import fs from 'node:fs';
import path from 'node:path';

interface CachedProjectDefines {
  defines: Set<string>;
  expiresAt: number;
}

const CACHE_TTL_MS = 5000;
const MAX_PROJECT_DEFINES_CACHE_ENTRIES = 100;
const projectDefinesCache = new Map<string, CachedProjectDefines>();

export function invalidateCSharpProjectDefinesCache(): void {
  projectDefinesCache.clear();
}

function splitDefineList(raw: string, out: Set<string>): void {
  for (const part of raw.split(/[;,\s]+/)) {
    const trimmed = part.trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
      out.add(trimmed);
    }
  }
}

function readTextSafe(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function parseCsprojDefines(csprojContent: string, out: Set<string>): void {
  const re = /<DefineConstants>([\s\S]*?)<\/DefineConstants>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(csprojContent)) !== null) {
    splitDefineList(m[1], out);
  }
}

function parseProjectSettingsDefines(assetContent: string, out: Set<string>): void {
  const lines = assetContent.split(/\r?\n/);
  let inSection = false;
  let sectionIndent = 0;
  for (const line of lines) {
    if (!inSection) {
      const sectionMatch = /^(\s*)scriptingDefineSymbols\s*:/.exec(line);
      if (sectionMatch) {
        inSection = true;
        sectionIndent = sectionMatch[1].length;
      }
      continue;
    }

    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }

    const indent = line.length - line.trimStart().length;
    if (indent <= sectionIndent) {
      break;
    }

    const entryMatch = /^\s+(?:[0-9]+|[A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(line);
    if (entryMatch) {
      splitDefineList(entryMatch[1], out);
    }
  }
}

function parseRspDefines(rspContent: string, out: Set<string>): void {
  const re = /(?:^|\s)[-/]define:([^\s]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rspContent)) !== null) {
    splitDefineList(m[1], out);
  }
}

export function collectCSharpProjectDefines(projectRoot: string, filePath?: string): Set<string> {
  if (!projectRoot) return new Set<string>();

  const cacheKey = `${projectRoot}::${filePath ?? ''}`;
  const now = Date.now();
  const cached = projectDefinesCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    // Refresh LRU order
    projectDefinesCache.delete(cacheKey);
    projectDefinesCache.set(cacheKey, cached);
    return new Set(cached.defines);
  }

  const defines = new Set<string>();
  let hasCsprojDefines = false;

  // 1. Root .csproj files
  try {
    const entries = fs.readdirSync(projectRoot, { withFileTypes: true });
    const csprojFiles = entries
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.csproj'))
      .map((e) => path.join(projectRoot, e.name))
      // Sort deterministically (non-Player assemblies before *.Player.csproj) because readdirSync order varies on Linux/macOS.
      .sort((a, b) => {
        const aPlayer = /\.player\.csproj$/i.test(a) ? 1 : 0;
        const bPlayer = /\.player\.csproj$/i.test(b) ? 1 : 0;
        if (aPlayer !== bPlayer) return aPlayer - bPlayer;
        return path.basename(a).localeCompare(path.basename(b));
      });

    let matchedCsprojContent: string | null = null;
    if (filePath) {
      const rel = path.relative(projectRoot, filePath);
      const relBackslash = rel.replace(/\//g, '\\').toLowerCase();
      const relForward = rel.replace(/\\/g, '/').toLowerCase();
      for (const csproj of csprojFiles) {
        const content = readTextSafe(csproj);
        if (content) {
          const lower = content.toLowerCase();
          if (lower.includes(relBackslash) || lower.includes(relForward)) {
            matchedCsprojContent = content;
            break;
          }
        }
      }
    }

    if (matchedCsprojContent) {
      parseCsprojDefines(matchedCsprojContent, defines);
      hasCsprojDefines = defines.size > 0;
    } else {
      for (const csproj of csprojFiles) {
        const content = readTextSafe(csproj);
        if (content) parseCsprojDefines(content, defines);
      }
      hasCsprojDefines = defines.size > 0;
    }
  } catch {
    // ignore missing projectRoot
  }

  // 2. ProjectSettings/ProjectSettings.asset (fallback only when no .csproj defines exist,
  //    to avoid merging conflicting multi-platform defines such as UNITY_ANDROID + UNITY_IOS)
  if (!hasCsprojDefines) {
    const psPath = path.join(projectRoot, 'ProjectSettings', 'ProjectSettings.asset');
    const psContent = readTextSafe(psPath);
    if (psContent) {
      defines.add('UNITY_EDITOR');
      parseProjectSettingsDefines(psContent, defines);
    }
  }

  // 3. Assets/csc.rsp & Assets/mcs.rsp
  for (const rspName of ['csc.rsp', 'mcs.rsp']) {
    const rspContent = readTextSafe(path.join(projectRoot, 'Assets', rspName));
    if (rspContent) {
      parseRspDefines(rspContent, defines);
    }
  }

  if (projectDefinesCache.has(cacheKey)) {
    projectDefinesCache.delete(cacheKey);
  } else if (projectDefinesCache.size >= MAX_PROJECT_DEFINES_CACHE_ENTRIES) {
    const oldestKey = projectDefinesCache.keys().next().value;
    if (oldestKey !== undefined) {
      projectDefinesCache.delete(oldestKey);
    }
  }
  projectDefinesCache.set(cacheKey, { defines: new Set(defines), expiresAt: now + CACHE_TTL_MS });
  return defines;
}
