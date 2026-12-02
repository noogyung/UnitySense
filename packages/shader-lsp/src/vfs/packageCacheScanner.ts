import fs from 'node:fs';
import path from 'node:path';
import type {
  PackageResolutionSource,
  ResolvedPackageEntry,
  UnityProjectContext,
} from '../../../extension/src/contracts/index.ts';

interface ManifestJson {
  dependencies?: Record<string, string>;
}

interface PackagesLockJson {
  dependencies?: Record<
    string,
    {
      version?: string;
      source?: string;
    }
  >;
}

export function compareSemverDesc(a: string, b: string): number {
  const parse = (ver: string) => {
    const [core, pre = ''] = ver.split('-', 2);
    const nums = core.split('.').map((part) => {
      const n = Number.parseInt(part, 10);
      return Number.isFinite(n) ? n : -1;
    });
    return { nums, pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < len; i++) {
    const va = pa.nums[i] ?? 0;
    const vb = pb.nums[i] ?? 0;
    if (va !== vb) return vb - va;
  }
  // Stable release outranks prerelease
  if (pa.pre === '' && pb.pre !== '') return -1;
  if (pa.pre !== '' && pb.pre === '') return 1;
  return pb.pre.localeCompare(pa.pre);
}

export function getFileSignature(filePath: string | null): string {
  if (!filePath || !fs.existsSync(filePath)) {
    return 'missing';
  }
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}:${st.ctimeMs}`;
  } catch {
    return 'error';
  }
}

export function getDirectorySignature(dirPath: string): string {
  if (!dirPath || !fs.existsSync(dirPath)) {
    return 'missing';
  }
  try {
    const st = fs.statSync(dirPath);
    const count = fs.readdirSync(dirPath).length;
    return `${st.mtimeMs}:${count}`;
  } catch {
    return 'error';
  }
}

export function isDirentDirectory(dirPath: string, entry: fs.Dirent): boolean {
  if (entry.isDirectory()) return true;
  if (entry.isSymbolicLink()) {
    try {
      return fs.statSync(path.join(dirPath, entry.name)).isDirectory();
    } catch {
      return false;
    }
  }
  return false;
}

export function isDirentFile(dirPath: string, entry: fs.Dirent): boolean {
  if (entry.isFile()) return true;
  if (entry.isSymbolicLink()) {
    try {
      return fs.statSync(path.join(dirPath, entry.name)).isFile();
    } catch {
      return false;
    }
  }
  return false;
}

export function detectLockPath(context: UnityProjectContext): string | null {
  if (context.packagesLockPath && fs.existsSync(context.packagesLockPath)) {
    return context.packagesLockPath;
  }
  const candidate = path.join(context.projectRoot, 'Packages', 'packages-lock.json');
  if (fs.existsSync(candidate)) {
    context.packagesLockPath = candidate;
    return candidate;
  }
  return null;
}

export function scanEmbeddedPackages(projectRoot: string): Map<string, string> {
  const embedded = new Map<string, string>();
  const packagesDir = path.join(projectRoot, 'Packages');
  if (!fs.existsSync(packagesDir)) return embedded;
  try {
    for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      if (!isDirentDirectory(packagesDir, entry)) continue;
      const candidateDir = path.join(packagesDir, entry.name);
      const pkgJsonPath = path.join(candidateDir, 'package.json');
      let pkgName = entry.name;
      if (fs.existsSync(pkgJsonPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as { name?: string };
          if (parsed.name) {
            pkgName = parsed.name;
          }
        } catch {
          // Keep folder name fallback
        }
      }
      embedded.set(pkgName, candidateDir);
    }
  } catch {
    // Ignore scan failure
  }
  return embedded;
}

export function findPackageCacheFallback(cacheRoot: string, pkgName: string): string | null {
  if (!fs.existsSync(cacheRoot)) return null;
  const prefix = `${pkgName}@`;
  try {
    const entries = fs.readdirSync(cacheRoot, { withFileTypes: true });
    const matches = entries
      .filter((e) => isDirentDirectory(cacheRoot, e) && e.name.startsWith(prefix))
      .map((e) => e.name)
      .sort((a, b) => compareSemverDesc(a.slice(prefix.length), b.slice(prefix.length)));
    if (matches.length > 0) {
      return path.join(cacheRoot, matches[0]);
    }
  } catch {
    return null;
  }
  return null;
}

export function resolvePackageEntryRoot(
  context: UnityProjectContext,
  embeddedFolderByPkgName: ReadonlyMap<string, string>,
  pkgName: string,
  version: string,
  rawSource: string,
): ResolvedPackageEntry | null {
  const packagesDir = path.join(context.projectRoot, 'Packages');

  if (rawSource === 'embedded') {
    const direct = path.join(packagesDir, pkgName);
    if (fs.existsSync(direct)) {
      return { packageName: pkgName, version, source: 'embedded', physicalRoot: direct };
    }
    const mapped = embeddedFolderByPkgName.get(pkgName);
    if (mapped && fs.existsSync(mapped)) {
      return { packageName: pkgName, version, source: 'embedded', physicalRoot: mapped };
    }
    return null;
  }

  if (rawSource === 'local') {
    const cleanSpec = version.replace(/^file:/i, '').trim();
    const target = path.isAbsolute(cleanSpec)
      ? cleanSpec
      : path.resolve(packagesDir, cleanSpec);
    if (fs.existsSync(target)) {
      return { packageName: pkgName, version, source: 'local', physicalRoot: target };
    }
    return null;
  }

  const cacheRoot = path.join(context.projectRoot, 'Library', 'PackageCache');

  if (rawSource === 'builtin') {
    if (context.builtInPackagesPath) {
      const target = path.join(context.builtInPackagesPath, pkgName);
      if (fs.existsSync(target)) {
        return { packageName: pkgName, version, source: 'builtin', physicalRoot: target };
      }
    }
    if (version) {
      const exactDir = path.join(cacheRoot, `${pkgName}@${version}`);
      if (fs.existsSync(exactDir)) {
        return { packageName: pkgName, version, source: 'builtin', physicalRoot: exactDir };
      }
    }
    const fallbackDir = findPackageCacheFallback(cacheRoot, pkgName);
    if (fallbackDir) {
      return {
        packageName: pkgName,
        version: version || 'cached',
        source: 'packageCacheFallback',
        physicalRoot: fallbackDir,
      };
    }
    const directCacheDir = path.join(cacheRoot, pkgName);
    if (fs.existsSync(directCacheDir)) {
      return { packageName: pkgName, version, source: 'builtin', physicalRoot: directCacheDir };
    }
    return null;
  }

  const source: PackageResolutionSource = rawSource === 'git' ? 'git' : 'registry';
  if (version) {
    const exactDir = path.join(cacheRoot, `${pkgName}@${version}`);
    if (fs.existsSync(exactDir)) {
      return { packageName: pkgName, version, source, physicalRoot: exactDir };
    }
  }

  const fallbackDir = findPackageCacheFallback(cacheRoot, pkgName);
  if (fallbackDir) {
    return {
      packageName: pkgName,
      version: version || 'cached',
      source: 'packageCacheFallback',
      physicalRoot: fallbackDir,
    };
  }

  return null;
}

export function scanPackageMap(
  context: UnityProjectContext,
  lockPath: string | null,
): {
  packageMap: Map<string, ResolvedPackageEntry>;
  embeddedFolderByPkgName: Map<string, string>;
} {
  const packageMap = new Map<string, ResolvedPackageEntry>();
  const embeddedFolderByPkgName = scanEmbeddedPackages(context.projectRoot);

  let manifestDeps: Record<string, string> = {};
  if (fs.existsSync(context.manifestPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(context.manifestPath, 'utf8')) as ManifestJson;
      manifestDeps = parsed.dependencies ?? {};
    } catch {
      manifestDeps = {};
    }
  }

  if (lockPath && fs.existsSync(lockPath)) {
    try {
      const lockParsed = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as PackagesLockJson;
      const deps = lockParsed.dependencies ?? {};
      for (const [pkgName, info] of Object.entries(deps)) {
        const rawSource = info.source ?? 'registry';
        const version = info.version ?? manifestDeps[pkgName] ?? '';
        const resolved = resolvePackageEntryRoot(
          context,
          embeddedFolderByPkgName,
          pkgName,
          version,
          rawSource,
        );
        if (resolved) {
          packageMap.set(pkgName, resolved);
        }
      }
    } catch {
      // Fall through to manifest/disk discovery
    }
  }

  for (const [pkgName, spec] of Object.entries(manifestDeps)) {
    if (packageMap.has(pkgName)) continue;
    const rawSource = spec.startsWith('file:') ? 'local' : 'registry';
    const resolved = resolvePackageEntryRoot(
      context,
      embeddedFolderByPkgName,
      pkgName,
      spec,
      rawSource,
    );
    if (resolved) {
      packageMap.set(pkgName, resolved);
    }
  }

  for (const [pkgName, folderPath] of embeddedFolderByPkgName.entries()) {
    if (!packageMap.has(pkgName)) {
      packageMap.set(pkgName, {
        packageName: pkgName,
        version: 'embedded',
        source: 'embedded',
        physicalRoot: folderPath,
      });
    }
  }

  return { packageMap, embeddedFolderByPkgName };
}
