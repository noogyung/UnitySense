import fs from 'node:fs';
import {
  normalizePathKey,
  type UnityVirtualPathResolver,
} from '../../vfs/virtualPathResolver.ts';

export interface CustomEditorResolution {
  editorName: string;
  resolved: boolean;
  inspectedFiles: string[];
  referencedProperties: ReadonlySet<string>;
}

export interface CustomEditorDirective {
  kind: 'CustomEditor' | 'CustomEditorForRenderPipeline';
  name: string;
  line: number;
  startCol: number;
  endCol: number;
}

export interface CustomEditorDefinitionLocation {
  filePath: string;
  line: number;
  column: number;
  endColumn: number;
}

export interface FileStatSnapshot {
  filePath: string;
  mtimeMs: number;
  size: number;
  isDirectory: boolean;
}

export interface CachedResolutionEntry {
  packageMapSignature: string;
  fileStats: FileStatSnapshot[];
  csGeneration: number;
  result: CustomEditorResolution;
}

export interface ProjectCustomEditorCache {
  packageMapSignature: string;
  csGeneration: number;
  entries: Map<string, CachedResolutionEntry>;
  rootFilesCache: Map<string, string[]>;
}

/**
 * Dependency-inversion interface allowing the Extension Host to supply a pre-warmed
 * `.cs` file list so `unity-core` avoids synchronous directory crawls on large PackageCache trees.
 */
export interface ICsFileIndexProvider {
  getCachedCsFiles(rootDir: string): readonly string[] | null;
}

let csFileIndexProvider: ICsFileIndexProvider | null = null;

/** Registers (or clears with `null`) the external `.cs` file index provider. */
export function setCsFileIndexProvider(provider: ICsFileIndexProvider | null): void {
  csFileIndexProvider = provider;
}

/** Returns the currently registered external `.cs` file index provider, if any. */
export function getCsFileIndexProvider(): ICsFileIndexProvider | null {
  return csFileIndexProvider;
}

const BUILTIN_COMPILED_SHADER_GUIS = new Set([
  'StandardShaderGUI',
  'StandardParticlesShaderGUI',
  'StandardTerrainShaderGUI',
  'TerrainLitShaderGUI',
  'SpeedTreeMaterialInspector',
  'SpeedTree8MaterialInspector',
  'SpritesDefaultShaderGUI',
  'DefaultMaterialEditor',
  'UnityEditor.StandardShaderGUI',
  'UnityEditor.StandardParticlesShaderGUI',
  'UnityEditor.ShaderGUI',
  'UnityEditor.MaterialEditor',
]);

export function isBuiltInCompiledShaderGui(name: string): boolean {
  return BUILTIN_COMPILED_SHADER_GUIS.has(name.trim());
}

const projectCaches = new Map<string, ProjectCustomEditorCache>();

export function getOrCreateProjectCache(projectRoot: string): ProjectCustomEditorCache {
  const key = normalizePathKey(projectRoot);
  let cache = projectCaches.get(key);
  if (!cache) {
    cache = {
      packageMapSignature: '',
      csGeneration: 0,
      entries: new Map(),
      rootFilesCache: new Map(),
    };
    projectCaches.set(key, cache);
  }
  return cache;
}

export function buildPackageMapSignature(resolver: UnityVirtualPathResolver): string {
  const pkgMap = resolver.getPackageMap();
  return Array.from(pkgMap.values())
    .sort((a, b) => a.packageName.localeCompare(b.packageName))
    .map((e) => `${e.packageName}@${e.version}:${e.physicalRoot}`)
    .join('|');
}

export function getResolverProjectRoot(resolver: UnityVirtualPathResolver): string {
  if (typeof resolver.getContext === 'function') {
    return resolver.getContext().projectRoot;
  }
  return (resolver as unknown as { context: { projectRoot: string } }).context.projectRoot;
}

export function areFileStatsValid(fileStats: FileStatSnapshot[]): boolean {
  for (const snap of fileStats) {
    try {
      const st = fs.statSync(snap.filePath);
      const kindMatches = snap.isDirectory ? st.isDirectory() : st.isFile();
      if (!kindMatches || st.mtimeMs !== snap.mtimeMs || st.size !== snap.size) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

export function snapshotFileStats(filePaths: string[]): FileStatSnapshot[] {
  const snaps: FileStatSnapshot[] = [];
  for (const filePath of filePaths) {
    try {
      const st = fs.statSync(filePath);
      snaps.push({
        filePath,
        mtimeMs: st.mtimeMs,
        size: st.size,
        isDirectory: st.isDirectory(),
      });
    } catch {
      // Skip unstatable file
    }
  }
  return snaps;
}

/**
 * Invalidate cached CustomEditor resolutions for a project (or all projects).
 * When changedCsPath is provided, only entries referencing that file (or unresolved entries) are purged.
 */
export function invalidateCustomEditorCache(projectRoot?: string, changedCsPath?: string): void {
  if (!projectRoot) {
    projectCaches.clear();
    return;
  }

  const projectKey = normalizePathKey(projectRoot);
  const cache = projectCaches.get(projectKey);
  if (!cache) {
    return;
  }

  if (!changedCsPath) {
    cache.entries.clear();
    cache.rootFilesCache.clear();
    cache.csGeneration++;
    return;
  }

  cache.csGeneration++;
  cache.rootFilesCache.clear();
  const changedKey = normalizePathKey(changedCsPath);
  for (const [editorKey, entry] of cache.entries.entries()) {
    if (
      !entry.result.resolved ||
      entry.fileStats.some((snap) => normalizePathKey(snap.filePath) === changedKey)
    ) {
      cache.entries.delete(editorKey);
    }
  }
}
