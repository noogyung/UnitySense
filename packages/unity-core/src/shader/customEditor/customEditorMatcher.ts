import fs from 'node:fs';
import path from 'node:path';
import {
  normalizePathKey,
  type UnityVirtualPathResolver,
} from '../../vfs/virtualPathResolver.ts';
import {
  areFileStatsValid,
  buildPackageMapSignature,
  type CustomEditorDefinitionLocation,
  type CustomEditorResolution,
  type FileStatSnapshot,
  getOrCreateProjectCache,
  getResolverProjectRoot,
  snapshotFileStats,
} from './customEditorCache.ts';
import {
  buildSearchRoots,
  findHelperFiles,
  findMatchingClassFiles,
} from './customEditorFileSearch.ts';
import {
  escapeRegExp,
  extractBaseClassName,
  extractCustomEditorDirectives,
  extractPropertyRefsFromCs,
  extractStaticHelperNames,
  findClassDeclarationSpan,
  readCsCleanText,
  splitClassName,
} from './customEditorScanner.ts';

const MAX_TRAVERSAL_DEPTH = 6;
const MAX_INSPECTED_FILES = 40;

/**
 * Resolve C# CustomEditor class (including base classes and GUI helpers) across Assets/,
 * Packages/, and Library/PackageCache/, and extract referenced shader property names.
 */
export function resolveCustomEditorProperties(
  resolver: UnityVirtualPathResolver,
  editorClassName: string,
  fromFilePath?: string,
): CustomEditorResolution {
  const projectRoot = getResolverProjectRoot(resolver);
  const cache = getOrCreateProjectCache(projectRoot);
  const packageMapSignature = buildPackageMapSignature(resolver);

  if (cache.packageMapSignature !== packageMapSignature) {
    cache.packageMapSignature = packageMapSignature;
    cache.entries.clear();
    cache.rootFilesCache.clear();
  }

  const trimmedEditorName = editorClassName.trim();
  const cachedEntry = cache.entries.get(trimmedEditorName);
  if (
    cachedEntry &&
    cachedEntry.packageMapSignature === packageMapSignature &&
    cachedEntry.csGeneration === cache.csGeneration &&
    areFileStatsValid(cachedEntry.fileStats)
  ) {
    return cachedEntry.result;
  }

  // Clear directory listing cache on any miss so newly created/moved .cs files are discovered immediately
  cache.rootFilesCache.clear();

  // Build deduplicated ordered search roots: Assets/ first, then resolved packages and PackageCache
  const searchRoots = buildSearchRoots(resolver, fromFilePath);

  const textCache = new Map<string, string>();
  const inspectedFiles: string[] = [];
  const inspectedKeySet = new Set<string>();
  const referencedProperties = new Set<string>();
  const visitedClasses = new Set<string>();
  const visitedHelpers = new Set<string>();

  const inspectFile = (filePath: string): string | null => {
    const key = normalizePathKey(filePath);
    if (inspectedKeySet.has(key) || inspectedFiles.length >= MAX_INSPECTED_FILES) {
      return textCache.get(key) ?? null;
    }
    const clean = readCsCleanText(filePath, textCache);
    if (!clean) return null;
    inspectedKeySet.add(key);
    inspectedFiles.push(filePath);
    extractPropertyRefsFromCs(clean, referencedProperties);
    return clean;
  };

  const traverseClass = (
    targetClassName: string,
    preferredDir: string | null,
    depth: number,
  ): boolean => {
    if (depth > MAX_TRAVERSAL_DEPTH || inspectedFiles.length >= MAX_INSPECTED_FILES) {
      return false;
    }
    const normClassKey = targetClassName.trim();
    if (!normClassKey || visitedClasses.has(normClassKey)) {
      return false;
    }
    visitedClasses.add(normClassKey);

    const matchedFiles = findMatchingClassFiles(
      normClassKey,
      searchRoots,
      preferredDir,
      cache,
      textCache,
    );
    if (matchedFiles.length === 0) {
      return false;
    }

    const { simpleName } = splitClassName(normClassKey);
    const pendingHelpers: Array<{ name: string; dir: string }> = [];
    const pendingBaseClasses: Array<{ name: string; dir: string }> = [];

    for (const filePath of matchedFiles) {
      if (inspectedFiles.length >= MAX_INSPECTED_FILES) break;
      const clean = inspectFile(filePath);
      if (!clean) continue;

      const fileDir = path.dirname(filePath);
      const baseClass = extractBaseClassName(clean, simpleName);
      if (baseClass) {
        pendingBaseClasses.push({ name: baseClass, dir: fileDir });
      }
      for (const helper of extractStaticHelperNames(clean)) {
        if (helper !== simpleName && !visitedHelpers.has(helper)) {
          pendingHelpers.push({ name: helper, dir: fileDir });
        }
      }
    }

    for (const helper of pendingHelpers) {
      if (inspectedFiles.length >= MAX_INSPECTED_FILES) break;
      if (visitedHelpers.has(helper.name)) continue;
      visitedHelpers.add(helper.name);
      const helperFiles = findHelperFiles(helper.name, searchRoots, helper.dir, cache, textCache);
      for (const hf of helperFiles) {
        if (inspectedFiles.length >= MAX_INSPECTED_FILES) break;
        inspectFile(hf);
      }
    }

    for (const base of pendingBaseClasses) {
      if (inspectedFiles.length >= MAX_INSPECTED_FILES) break;
      traverseClass(base.name, base.dir, depth + 1);
    }

    return true;
  };

  const resolved = traverseClass(trimmedEditorName, null, 0);
  const result: CustomEditorResolution = {
    editorName: trimmedEditorName,
    resolved,
    inspectedFiles,
    referencedProperties,
  };

  const snapshotNegativeDirStats = (): FileStatSnapshot[] => {
    const root = getResolverProjectRoot(resolver);
    const dirs = [
      path.join(root, 'Assets'),
      path.join(root, 'Assets', 'Editor'),
      path.join(root, 'Packages'),
    ];
    return snapshotFileStats(dirs);
  };

  cache.entries.set(trimmedEditorName, {
    packageMapSignature,
    fileStats: resolved ? snapshotFileStats(inspectedFiles) : snapshotNegativeDirStats(),
    csGeneration: cache.csGeneration,
    result,
  });

  return result;
}

/**
 * Resolve Go-to-Definition locations for a CustomEditor / CustomEditorForRenderPipeline C# class
 * across Assets/, Packages/, and Library/PackageCache/.
 */
export function resolveCustomEditorDefinition(
  resolver: UnityVirtualPathResolver,
  editorClassName: string,
  fromFilePath?: string,
): CustomEditorDefinitionLocation[] {
  const projectRoot = getResolverProjectRoot(resolver);
  const cache = getOrCreateProjectCache(projectRoot);
  const packageMapSignature = buildPackageMapSignature(resolver);
  if (cache.packageMapSignature !== packageMapSignature) {
    cache.packageMapSignature = packageMapSignature;
    cache.entries.clear();
    cache.rootFilesCache.clear();
  }

  const trimmed = editorClassName.trim();
  if (!trimmed) return [];

  const searchRoots = buildSearchRoots(resolver, fromFilePath);
  const textCache = new Map<string, string>();
  let matchedFiles = findMatchingClassFiles(trimmed, searchRoots, null, cache, textCache).filter((fp) =>
    fs.existsSync(fp),
  );
  if (matchedFiles.length === 0) {
    cache.rootFilesCache.clear();
    const refreshedRoots = buildSearchRoots(resolver, fromFilePath);
    matchedFiles = findMatchingClassFiles(trimmed, refreshedRoots, null, cache, textCache).filter((fp) =>
      fs.existsSync(fp),
    );
  }
  const { simpleName } = splitClassName(trimmed);
  const locations: CustomEditorDefinitionLocation[] = [];

  for (const filePath of matchedFiles) {
    const clean = readCsCleanText(filePath, textCache);
    if (!clean) continue;
    const span = findClassDeclarationSpan(clean, simpleName);
    locations.push({
      filePath,
      line: span.line,
      column: span.column,
      endColumn: span.endColumn,
    });
  }

  return locations;
}

export interface CustomEditorPropertyOccurrence {
  filePath: string;
  line: number;
  col: number;
  endCol: number;
}

/**
 * Finds exact `"<propName>"` string-literal spans inside connected `CustomEditor` /
 * `CustomEditorForRenderPipeline` C# files (base classes, partial classes, and static helpers)
 * so `Shift+F12` on ShaderLab properties includes CustomEditor usages while ignoring comments.
 */
export function findCustomEditorPropertyOccurrences(
  resolver: UnityVirtualPathResolver,
  shaderText: string,
  shaderFilePath: string,
  propName: string,
): CustomEditorPropertyOccurrence[] {
  const directives = extractCustomEditorDirectives(shaderText);
  if (directives.length === 0 || !propName) return [];

  const textCache = new Map<string, string>();
  const seenFiles = new Set<string>();
  const seenLocs = new Set<string>();
  const results: CustomEditorPropertyOccurrence[] = [];
  const propLiteralRe = new RegExp(`"(${escapeRegExp(propName)})"`, 'g');

  for (const dir of directives) {
    const resolution = resolveCustomEditorProperties(resolver, dir.name, shaderFilePath);
    if (!resolution.resolved || !resolution.referencedProperties.has(propName)) continue;

    for (const csPath of resolution.inspectedFiles) {
      const fileKey = normalizePathKey(csPath);
      if (seenFiles.has(fileKey)) continue;
      seenFiles.add(fileKey);

      const clean = readCsCleanText(csPath, textCache);
      if (!clean) continue;

      const lines = clean.split(/\r?\n/);
      for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
        const lineText = lines[lineIdx];
        if (!lineText.includes(propName)) continue;
        propLiteralRe.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = propLiteralRe.exec(lineText)) !== null) {
          const col = m.index + 1;
          const locKey = `${fileKey}:${lineIdx}:${col}`;
          if (seenLocs.has(locKey)) continue;
          seenLocs.add(locKey);
          results.push({
            filePath: csPath,
            line: lineIdx,
            col,
            endCol: col + propName.length,
          });
        }
      }
    }
  }

  return results;
}
