import fs from 'node:fs';
import path from 'node:path';
import {
  normalizePathKey,
  type UnityVirtualPathResolver,
} from '../../vfs/virtualPathResolver.ts';
import {
  getCsFileIndexProvider,
  getResolverProjectRoot,
  type ProjectCustomEditorCache,
} from './customEditorCache.ts';
import {
  escapeRegExp,
  matchesClassInCs,
  readCsCleanText,
  splitClassName,
} from './customEditorScanner.ts';

const SKIP_DIRS = new Set([
  'bin',
  'obj',
  '.git',
  'node_modules',
  'Tests',
  'Samples~',
  'Documentation~',
]);

export function collectCsFilesInRoot(rootDir: string, cache: ProjectCustomEditorCache): string[] {
  const rootKey = normalizePathKey(rootDir);
  const cached = cache.rootFilesCache.get(rootKey);
  if (cached) {
    return cached;
  }

  // Prefer externally pre-warmed `.cs` index when available to avoid synchronous disk crawling.
  const externalFiles = getCsFileIndexProvider()?.getCachedCsFiles(rootDir);
  if (externalFiles) {
    const prioritized = [...externalFiles].sort((a, b) => {
      const aEditor = /[\\/]Editor[\\/]/i.test(a) ? 0 : 1;
      const bEditor = /[\\/]Editor[\\/]/i.test(b) ? 0 : 1;
      if (aEditor !== bEditor) return aEditor - bEditor;
      return a.localeCompare(b);
    });
    cache.rootFilesCache.set(rootKey, prioritized);
    return prioritized;
  }

  const results: string[] = [];
  if (!rootDir || !fs.existsSync(rootDir)) {
    cache.rootFilesCache.set(rootKey, results);
    return results;
  }

  const visitedDirs = new Set<string>();
  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let realCurrent: string;
    try {
      realCurrent = fs.realpathSync(current);
    } catch {
      continue;
    }
    const dirKey = process.platform === 'win32' ? realCurrent.toLowerCase() : realCurrent;
    if (visitedDirs.has(dirKey)) continue;
    visitedDirs.add(dirKey);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        if (!SKIP_DIRS.has(entry.name)) {
          const full = path.join(current, entry.name);
          try {
            if (entry.isDirectory() || fs.statSync(full).isDirectory()) {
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

  // Prioritize files under an Editor directory so ShaderGUI lookups hit sooner
  results.sort((a, b) => {
    const aEditor = /[\\/]Editor[\\/]/i.test(a) ? 0 : 1;
    const bEditor = /[\\/]Editor[\\/]/i.test(b) ? 0 : 1;
    if (aEditor !== bEditor) return aEditor - bEditor;
    return a.localeCompare(b);
  });

  cache.rootFilesCache.set(rootKey, results);
  return results;
}

function expandPreferredDirs(preferredDir: string | null): string[] {
  if (!preferredDir) return [];
  const dirs: string[] = [preferredDir];
  const parentDir = path.dirname(preferredDir);
  if (/[\\/]ShaderGUI$/i.test(parentDir) || /[\\/]ShaderGUI[\\/]/i.test(preferredDir)) {
    dirs.push(parentDir);
    dirs.push(path.join(parentDir, 'Sections'));
  }
  dirs.push(path.join(preferredDir, 'Sections'));
  return dirs;
}

export function buildSearchRoots(resolver: UnityVirtualPathResolver, fromFilePath?: string): string[] {
  const projectRoot = getResolverProjectRoot(resolver);
  const searchRoots: string[] = [];
  const seenRoots = new Set<string>();
  const addRoot = (dir: string) => {
    if (!dir) return;
    const key = normalizePathKey(dir);
    if (!seenRoots.has(key)) {
      seenRoots.add(key);
      searchRoots.push(dir);
    }
  };

  const addSubdirs = (baseDir: string) => {
    if (!fs.existsSync(baseDir)) return;
    try {
      for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
        if (entry.isDirectory() || entry.isSymbolicLink()) {
          const full = path.join(baseDir, entry.name);
          try {
            if (entry.isDirectory() || fs.statSync(full).isDirectory()) {
              addRoot(full);
            }
          } catch {
            // Ignore broken symlinks
          }
        }
      }
    } catch {
      // Ignore unreadable directory
    }
  };

  addRoot(path.join(projectRoot, 'Assets'));
  for (const pkgEntry of resolver.getPackageMap().values()) {
    addRoot(pkgEntry.physicalRoot);
  }
  addSubdirs(path.join(projectRoot, 'Packages'));
  addSubdirs(path.join(projectRoot, 'Library', 'PackageCache'));

  if (fromFilePath) {
    let cur = path.dirname(path.resolve(fromFilePath));
    addRoot(cur);
    for (let i = 0; i < 10; i++) {
      const parent = path.dirname(cur);
      const parentBase = path.basename(parent).toLowerCase();
      if (parentBase === 'packagecache' || parentBase === 'packages') {
        addRoot(cur);
      }
      const hasAssets = fs.existsSync(path.join(cur, 'Assets'));
      const hasPkgCache = fs.existsSync(path.join(cur, 'Library', 'PackageCache'));
      if (hasAssets || hasPkgCache) {
        addRoot(path.join(cur, 'Assets'));
        addSubdirs(path.join(cur, 'Packages'));
        addSubdirs(path.join(cur, 'Library', 'PackageCache'));
      }
      if (!parent || parent === cur) break;
      cur = parent;
    }
  }

  return searchRoots;
}

export function findMatchingClassFiles(
  className: string,
  searchRoots: string[],
  preferredDir: string | null,
  cache: ProjectCustomEditorCache,
  textCache: Map<string, string>,
): string[] {
  const { namespacePrefix, simpleName } = splitClassName(className);
  const expectedFileName = `${simpleName}.cs`.toLowerCase();

  // Collect candidate files from preferredDir (same directory) first, then all searchRoots
  const exactNameCandidates: string[] = [];
  const fallbackCandidates: string[] = [];
  const seenPaths = new Set<string>();

  const addCandidate = (filePath: string) => {
    const key = normalizePathKey(filePath);
    if (seenPaths.has(key)) return;
    seenPaths.add(key);
    if (path.basename(filePath).toLowerCase() === expectedFileName) {
      exactNameCandidates.push(filePath);
    } else {
      fallbackCandidates.push(filePath);
    }
  };

  for (const prefDir of expandPreferredDirs(preferredDir)) {
    if (!fs.existsSync(prefDir)) continue;
    try {
      for (const entry of fs.readdirSync(prefDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.toLowerCase().endsWith('.cs')) {
          addCandidate(path.join(prefDir, entry.name));
        }
      }
    } catch {
      // Ignore unreadable directory
    }
  }

  for (const root of searchRoots) {
    for (const filePath of collectCsFilesInRoot(root, cache)) {
      addCandidate(filePath);
    }
  }

  const matched: string[] = [];
  const partialDeclRe = new RegExp(`\\bpartial\\s+class\\s+${escapeRegExp(simpleName)}\\b`);
  let hasPartial = false;
  // Tier 1: Exact filename match + class & namespace match
  for (const filePath of exactNameCandidates) {
    const clean = readCsCleanText(filePath, textCache);
    if (clean && matchesClassInCs(clean, simpleName, namespacePrefix)) {
      matched.push(filePath);
      if (partialDeclRe.test(clean)) {
        hasPartial = true;
      }
    }
  }
  if (matched.length > 0) {
    if (hasPartial) {
      for (const filePath of fallbackCandidates) {
        const clean = readCsCleanText(filePath, textCache);
        if (clean && partialDeclRe.test(clean) && matchesClassInCs(clean, simpleName, namespacePrefix)) {
          matched.push(filePath);
        }
      }
    }
    return matched;
  }

  // Tier 2: Any .cs file + class & namespace match
  for (const filePath of fallbackCandidates) {
    const clean = readCsCleanText(filePath, textCache);
    if (clean && matchesClassInCs(clean, simpleName, namespacePrefix)) {
      matched.push(filePath);
    }
  }
  if (matched.length > 0) {
    return matched;
  }

  // Tier 3: Namespace-relaxed class match, then exact filename fallback
  if (namespacePrefix) {
    for (const filePath of exactNameCandidates) {
      const clean = readCsCleanText(filePath, textCache);
      if (clean && matchesClassInCs(clean, simpleName, null)) {
        matched.push(filePath);
      }
    }
    if (matched.length > 0) {
      return matched;
    }

    for (const filePath of fallbackCandidates) {
      const clean = readCsCleanText(filePath, textCache);
      if (clean && matchesClassInCs(clean, simpleName, null)) {
        matched.push(filePath);
      }
    }
    if (matched.length > 0) {
      return matched;
    }
  }

  if (exactNameCandidates.length > 0) {
    return exactNameCandidates;
  }

  return matched;
}

function findOwningPackageRoot(filePathOrDir: string | null): string | null {
  if (!filePathOrDir) return null;
  let cur = path.resolve(filePathOrDir);
  for (let i = 0; i < 10; i++) {
    const parent = path.dirname(cur);
    const parentBase = path.basename(parent).toLowerCase();
    if (parentBase === 'packagecache' || parentBase === 'packages') {
      return cur;
    }
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return null;
}

export function findHelperFiles(
  helperName: string,
  searchRoots: string[],
  preferredDir: string | null,
  cache: ProjectCustomEditorCache,
  textCache: Map<string, string>,
): string[] {
  const expectedFileName = `${helperName}.cs`.toLowerCase();
  const matched: string[] = [];
  const seen = new Set<string>();
  const preferredScopeFiles: string[] = [];

  const checkFile = (filePath: string, collectIntoScope: boolean) => {
    const key = normalizePathKey(filePath);
    if (seen.has(key)) return;
    seen.add(key);
    if (collectIntoScope) {
      preferredScopeFiles.push(filePath);
    }
    if (path.basename(filePath).toLowerCase() === expectedFileName) {
      matched.push(filePath);
    }
  };

  for (const prefDir of expandPreferredDirs(preferredDir)) {
    if (!fs.existsSync(prefDir)) continue;
    try {
      for (const entry of fs.readdirSync(prefDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.toLowerCase().endsWith('.cs')) {
          checkFile(path.join(prefDir, entry.name), true);
        }
      }
    } catch {
      // Ignore unreadable directory
    }
  }

  for (const root of searchRoots) {
    for (const filePath of collectCsFilesInRoot(root, cache)) {
      checkFile(filePath, false);
    }
  }

  if (matched.length > 0) {
    return matched;
  }

  // Fallback for nested/non-filename helper classes (e.g. `static class Property` inside `BaseShaderGUI.cs` or `ShaderUtils.cs`)
  const declRe = new RegExp(`\\b(?:class|struct)\\s+${escapeRegExp(helperName)}\\b`);
  const scanScope = (files: string[]): string[] => {
    const hits: string[] = [];
    for (const filePath of files) {
      const clean = readCsCleanText(filePath, textCache);
      if (clean && declRe.test(clean)) {
        hits.push(filePath);
      }
    }
    return hits;
  };

  const prefHits = scanScope(preferredScopeFiles);
  if (prefHits.length > 0) {
    return prefHits;
  }

  const owningPkgRoot = findOwningPackageRoot(preferredDir);
  if (owningPkgRoot) {
    const pkgHits = scanScope(collectCsFilesInRoot(owningPkgRoot, cache));
    if (pkgHits.length > 0) {
      return pkgHits;
    }
  }

  for (const root of searchRoots) {
    if (owningPkgRoot && normalizePathKey(root) === normalizePathKey(owningPkgRoot)) {
      continue;
    }
    const rootHits = scanScope(collectCsFilesInRoot(root, cache));
    if (rootHits.length > 0) {
      return rootHits;
    }
  }

  return matched;
}
