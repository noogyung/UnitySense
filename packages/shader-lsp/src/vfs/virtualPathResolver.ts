import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ResolvedPackageEntry,
  UnityProjectContext,
  VirtualPathMapping,
} from '../../../extension/src/contracts/index.ts';
import {
  detectLockPath,
  findPackageCacheFallback,
  getDirectorySignature,
  getFileSignature,
  isDirentDirectory,
  isDirentFile,
  scanPackageMap,
} from './packageCacheScanner.ts';

export interface VirtualDirectoryEntry {
  name: string;
  virtualPath: string;
  isDirectory: boolean;
  physicalPath: string;
}

export const SHADER_FILE_EXTENSIONS = [
  '.shader',
  '.urtshader',
  '.hlsl',
  '.hlsli',
  '.cginc',
  '.cg',
  '.compute',
  '.hlslinc',
  '.raytrace',
  '.fx',
  '.fxh',
] as const;

export const SHADER_HEADER_EXTENSIONS = [
  '.hlsl',
  '.hlsli',
  '.cginc',
  '.cg',
  '.hlslinc',
  '.fxh',
] as const;

export const SHADER_LANGUAGE_IDS = [
  'unity-shaderlab',
  'shaderlab',
  'shader',
  'hlsl',
  'cg',
  'compute',
] as const;

const SHADER_EXTENSIONS = new Set<string>(SHADER_FILE_EXTENSIONS);
const SHADER_HEADER_EXTENSION_SET = new Set<string>(SHADER_HEADER_EXTENSIONS);

export function isShaderFilePath(filePath: string): boolean {
  return SHADER_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export function isShaderHeaderPath(filePath: string): boolean {
  return SHADER_HEADER_EXTENSION_SET.has(path.extname(filePath).toLowerCase());
}

export function normalizePathKey(filePathOrUri: string): string {
  let fsPath = filePathOrUri;
  if (filePathOrUri.startsWith('file://')) {
    try {
      fsPath = fileURLToPath(filePathOrUri);
    } catch {
      const stripped = filePathOrUri.replace(/^file:\/\//i, '');
      try {
        fsPath = decodeURIComponent(
          /^\/[A-Za-z]:/.test(stripped) ? stripped.slice(1) : stripped,
        );
      } catch {
        fsPath = /^\/[A-Za-z]:/.test(stripped) ? stripped.slice(1) : stripped;
      }
    }
  }
  const resolved = path.resolve(fsPath);
  return process.platform === 'win32' || process.platform === 'darwin'
    ? resolved.toLowerCase()
    : resolved;
}

const PACKAGE_MAP_TTL_MS = 1500;

export class UnityVirtualPathResolver {
  private context: UnityProjectContext;
  private packageMap: Map<string, ResolvedPackageEntry> = new Map();
  private manifestSignature = '';
  private lockSignature = '';
  private packageCacheSignature = '';
  private lastPackageMapCheckAt = 0;
  private embeddedFolderByPkgName: Map<string, string> = new Map();

  constructor(context: UnityProjectContext) {
    this.context = context;
    this.refreshPackageMap(true);
  }

  public updateContext(newContext: UnityProjectContext): void {
    this.context = newContext;
    this.invalidateCache();
    this.refreshPackageMap(true);
  }

  public getContext(): UnityProjectContext {
    return this.context;
  }

  public invalidateCache(): void {
    this.manifestSignature = '';
    this.lockSignature = '';
    this.packageCacheSignature = '';
    this.lastPackageMapCheckAt = 0;
    this.packageMap.clear();
    this.embeddedFolderByPkgName.clear();
  }

  public getPackageMap(): ReadonlyMap<string, ResolvedPackageEntry> {
    this.refreshPackageMap(false);
    return this.packageMap;
  }

  public refreshPackageMap(force = false): Map<string, ResolvedPackageEntry> {
    const now = Date.now();
    const lockPath = detectLockPath(this.context);
    const curManifestSig = getFileSignature(this.context.manifestPath);
    const curLockSig = getFileSignature(lockPath);
    const shouldCheckCacheDir =
      force ||
      this.lastPackageMapCheckAt === 0 ||
      now - this.lastPackageMapCheckAt >= PACKAGE_MAP_TTL_MS;
    const curCacheSig = shouldCheckCacheDir
      ? getDirectorySignature(
          path.join(this.context.projectRoot, 'Library', 'PackageCache'),
        )
      : this.packageCacheSignature;
    if (shouldCheckCacheDir) {
      this.lastPackageMapCheckAt = now;
    }

    if (
      !force &&
      curManifestSig === this.manifestSignature &&
      curLockSig === this.lockSignature &&
      curCacheSig === this.packageCacheSignature
    ) {
      return this.packageMap;
    }

    this.manifestSignature = curManifestSig;
    this.lockSignature = curLockSig;
    this.packageCacheSignature = curCacheSig;

    const scanned = scanPackageMap(this.context, lockPath);
    this.packageMap = scanned.packageMap;
    this.embeddedFolderByPkgName = scanned.embeddedFolderByPkgName;
    return this.packageMap;
  }

  public resolve(virtualOrIncludePath: string, currentFilePath?: string): VirtualPathMapping {
    const cleaned = this.normalizeVirtualInput(virtualOrIncludePath);
    if (!cleaned) {
      return { virtualPath: cleaned, physicalPath: null, resolvedVia: 'unresolved' };
    }

    if (cleaned.startsWith('Packages/')) {
      return this.resolvePackagesPath(cleaned);
    }

    if (cleaned.startsWith('Assets/')) {
      const fullAssetPath = path.join(this.context.projectRoot, cleaned);
      if (this.isExistingPath(fullAssetPath)) {
        return { virtualPath: cleaned, physicalPath: path.resolve(fullAssetPath), resolvedVia: 'projectAssets' };
      }
      return { virtualPath: cleaned, physicalPath: null, resolvedVia: 'unresolved' };
    }

    if (currentFilePath) {
      const relCandidate = path.resolve(path.dirname(currentFilePath), cleaned);
      if (this.isExistingPath(relCandidate)) {
        return { virtualPath: cleaned, physicalPath: relCandidate, resolvedVia: 'relative' };
      }
    }

    const projectRelativeCandidate = path.resolve(this.context.projectRoot, cleaned);
    if (this.isExistingPath(projectRelativeCandidate)) {
      return { virtualPath: cleaned, physicalPath: projectRelativeCandidate, resolvedVia: 'relative' };
    }

    if (this.context.cgIncludesPath) {
      const cgCandidate = path.resolve(this.context.cgIncludesPath, cleaned);
      if (this.isExistingPath(cgCandidate)) {
        return { virtualPath: cleaned, physicalPath: cgCandidate, resolvedVia: 'cgIncludes' };
      }
    }

    return { virtualPath: cleaned, physicalPath: null, resolvedVia: 'unresolved' };
  }

  private resolvePackagesPath(cleaned: string): VirtualPathMapping {
    this.refreshPackageMap(false);

    const rest = cleaned.slice('Packages/'.length);
    const slashIdx = rest.indexOf('/');
    const pkgName = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
    const subpath = slashIdx === -1 ? '' : rest.slice(slashIdx + 1);

    const mapped = this.packageMap.get(pkgName);
    if (mapped) {
      const candidate = subpath ? path.join(mapped.physicalRoot, subpath) : mapped.physicalRoot;
      if (this.isExistingPath(candidate)) {
        return {
          virtualPath: cleaned,
          physicalPath: path.resolve(candidate),
          resolvedVia: mapped.source,
          packageName: pkgName,
        };
      }
    }

    const fallbackEmbedded = path.join(this.context.projectRoot, 'Packages', pkgName, subpath);
    if (this.isExistingPath(fallbackEmbedded)) {
      return {
        virtualPath: cleaned,
        physicalPath: path.resolve(fallbackEmbedded),
        resolvedVia: 'embedded',
        packageName: pkgName,
      };
    }

    const embeddedMapped = this.embeddedFolderByPkgName.get(pkgName);
    if (embeddedMapped) {
      const cand = subpath ? path.join(embeddedMapped, subpath) : embeddedMapped;
      if (this.isExistingPath(cand)) {
        return {
          virtualPath: cleaned,
          physicalPath: path.resolve(cand),
          resolvedVia: 'embedded',
          packageName: pkgName,
        };
      }
    }

    const cacheFallbackRoot = findPackageCacheFallback(
      path.join(this.context.projectRoot, 'Library', 'PackageCache'),
      pkgName,
    );
    if (cacheFallbackRoot) {
      const cand = subpath ? path.join(cacheFallbackRoot, subpath) : cacheFallbackRoot;
      if (this.isExistingPath(cand)) {
        return {
          virtualPath: cleaned,
          physicalPath: path.resolve(cand),
          resolvedVia: 'packageCacheFallback',
          packageName: pkgName,
        };
      }
    }

    if (this.context.builtInPackagesPath) {
      const cand = path.join(this.context.builtInPackagesPath, pkgName, subpath);
      if (this.isExistingPath(cand)) {
        return {
          virtualPath: cleaned,
          physicalPath: path.resolve(cand),
          resolvedVia: 'builtin',
          packageName: pkgName,
        };
      }
    }

    return {
      virtualPath: cleaned,
      physicalPath: null,
      resolvedVia: 'unresolved',
      packageName: pkgName,
    };
  }

  public listVirtualDirectory(virtualPrefix: string, currentFilePath?: string): VirtualDirectoryEntry[] {
    this.refreshPackageMap(false);
    const cleaned = this.normalizeVirtualInput(virtualPrefix);

    if (cleaned === '' || cleaned === 'Packages' || cleaned === 'Packages/') {
      const results: VirtualDirectoryEntry[] = [];
      for (const [pkgName, entry] of this.packageMap.entries()) {
        results.push({
          name: pkgName,
          virtualPath: `Packages/${pkgName}/`,
          isDirectory: true,
          physicalPath: entry.physicalRoot,
        });
      }
      return results.sort((a, b) => a.name.localeCompare(b.name));
    }

    if (cleaned.startsWith('Packages/') || cleaned.startsWith('Assets/')) {
      const dirLookup = cleaned.replace(/\/$/, '');
      const mapping = this.resolve(dirLookup, currentFilePath);
      if (!mapping.physicalPath || !fs.existsSync(mapping.physicalPath)) {
        return [];
      }
      if (!fs.statSync(mapping.physicalPath).isDirectory()) {
        return [];
      }
      return this.listPhysicalDirectory(mapping.physicalPath, cleaned.endsWith('/') ? cleaned : `${cleaned}/`);
    }

    const entries: VirtualDirectoryEntry[] = [];
    const seen = new Set<string>();
    const addFromDir = (dirPath: string, prefix: string) => {
      if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) return;
      for (const item of this.listPhysicalDirectory(dirPath, prefix)) {
        if (!seen.has(item.name)) {
          seen.add(item.name);
          entries.push(item);
        }
      }
    };

    if (currentFilePath) {
      const relDir = path.resolve(path.dirname(currentFilePath), cleaned);
      addFromDir(relDir, cleaned ? (cleaned.endsWith('/') ? cleaned : `${cleaned}/`) : '');
    }
    if (this.context.cgIncludesPath) {
      const cgDir = path.resolve(this.context.cgIncludesPath, cleaned);
      addFromDir(cgDir, cleaned ? (cleaned.endsWith('/') ? cleaned : `${cleaned}/`) : '');
    }

    return entries.sort((a, b) => a.name.localeCompare(b.name));
  }

  private listPhysicalDirectory(dirPath: string, virtualBase: string): VirtualDirectoryEntry[] {
    const out: VirtualDirectoryEntry[] = [];
    try {
      for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        if (entry.name.endsWith('.meta')) continue;
        if (isDirentDirectory(dirPath, entry)) {
          out.push({
            name: entry.name,
            virtualPath: `${virtualBase}${entry.name}/`,
            isDirectory: true,
            physicalPath: path.join(dirPath, entry.name),
          });
        } else if (isDirentFile(dirPath, entry) && SHADER_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
          out.push({
            name: entry.name,
            virtualPath: `${virtualBase}${entry.name}`,
            isDirectory: false,
            physicalPath: path.join(dirPath, entry.name),
          });
        }
      }
    } catch {
      return [];
    }
    return out.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name));
  }

  private normalizeVirtualInput(raw: string): string {
    return raw
      .trim()
      .replace(/^["'<]+|[">']+$/g, '')
      .replace(/\\/g, '/')
      .replace(/\/+/g, '/');
  }

  private isExistingPath(targetPath: string): boolean {
    try {
      return fs.existsSync(targetPath);
    } catch {
      return false;
    }
  }
}
