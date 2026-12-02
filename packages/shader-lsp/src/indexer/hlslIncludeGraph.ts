import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import type {
  HlslSymbolEntry,
  ShaderPropertyEntry,
  ShaderSymbolIndex,
  UnityProjectContext,
} from '../../../extension/src/contracts/index.ts';
import {
  isShaderFilePath,
  isShaderHeaderPath,
  normalizePathKey,
  UnityVirtualPathResolver,
} from '../vfs/virtualPathResolver.ts';
import { UnityHlslMacroPrepass } from '../parser/unityHlslMacroPrepass.ts';
import { parseHlslSymbols, type ParsedHlslFile } from './hlslSymbolTable.ts';
import {
  findAllVisibleSymbolsInWalk,
  findStructFieldsInWalk,
  findSymbolsVisibleInWalk,
  inferVariableTypeInWalk,
  resolveExpressionChainInWalk,
  type IncludeGraphWalkResult,
  type UnresolvedIncludeDiagnostic,
} from './hlslIncludeParser.ts';

export {
  extractMemberChainExpression,
  type IncludeGraphWalkResult,
  type UnresolvedIncludeDiagnostic,
} from './hlslIncludeParser.ts';

interface CacheRecord {
  mtimeMs: number;
  size: number;
  parsed: ParsedHlslFile;
}

export class IncludeDependencyGraph {
  private context: UnityProjectContext;
  private resolver: UnityVirtualPathResolver;
  private readonly prepass = new UnityHlslMacroPrepass();
  private readonly diskCache = new Map<string, CacheRecord>();
  private readonly memoryOverrides = new Map<string, { content: string; parsed: ParsedHlslFile }>();
  private readonly reverseDependencies = new Map<string, Set<string>>();
  private readonly forwardDependencies = new Map<string, Set<string>>();
  private readonly canonicalPaths = new Map<string, string>();
  private reverseIndexBuilt = false;
  private registeredWorkspaceFiles: string[] = [];

  constructor(context: UnityProjectContext) {
    this.context = context;
    this.resolver = new UnityVirtualPathResolver(context);
  }

  public updateContext(newContext: UnityProjectContext): void {
    this.context = newContext;
    this.resolver.updateContext(newContext);
    this.clearCache();
  }

  public getContext(): UnityProjectContext {
    return this.context;
  }

  public getResolver(): UnityVirtualPathResolver {
    return this.resolver;
  }

  public clearCache(): void {
    this.diskCache.clear();
    this.memoryOverrides.clear();
    this.reverseDependencies.clear();
    this.forwardDependencies.clear();
    this.canonicalPaths.clear();
    this.reverseIndexBuilt = false;
  }

  public normalizeFilePath(uriOrPath: string): string {
    if (uriOrPath.startsWith('file://')) {
      try {
        return path.resolve(fileURLToPath(uriOrPath));
      } catch {
        const stripped = uriOrPath.replace(/^file:\/\//i, '');
        const clean = /^\/[A-Za-z]:/.test(stripped) ? stripped.slice(1) : stripped;
        try {
          return path.resolve(decodeURIComponent(clean));
        } catch {
          return path.resolve(clean);
        }
      }
    }
    return path.resolve(uriOrPath);
  }

  private pathKey(uriOrPath: string): string {
    return normalizePathKey(uriOrPath);
  }

  public toUri(filePath: string): string {
    return pathToFileURL(path.resolve(filePath)).toString();
  }

  public setOpenDocumentContent(uriOrPath: string, content: string): ParsedHlslFile {
    const norm = this.normalizeFilePath(uriOrPath);
    const key = this.pathKey(norm);
    this.canonicalPaths.set(key, norm);
    const existing = this.memoryOverrides.get(key);
    if (existing && existing.content === content) {
      return existing.parsed;
    }
    const uri = uriOrPath.startsWith('file://') ? uriOrPath : this.toUri(norm);
    const parsed = parseHlslSymbols(content, norm, uri, this.prepass);
    this.memoryOverrides.set(key, { content, parsed });
    this.recordReverseEdges(norm, parsed);
    return parsed;
  }

  public closeOpenDocument(uriOrPath: string): void {
    const norm = this.normalizeFilePath(uriOrPath);
    const key = this.pathKey(norm);
    this.memoryOverrides.delete(key);
    this.pruneForwardEdges(key);
    const diskParsed = this.getOrParseFile(norm);
    if (diskParsed) {
      this.recordReverseEdges(norm, diskParsed);
    }
  }

  public invalidateFile(uriOrPath: string): void {
    const norm = this.normalizeFilePath(uriOrPath);
    const key = this.pathKey(norm);
    this.diskCache.delete(key);
    this.memoryOverrides.delete(key);
    this.pruneForwardEdges(key);
    this.reverseIndexBuilt = false;
  }

  public invalidateAll(): void {
    this.clearCache();
  }

  public registerWorkspaceShaderFiles(shaderFilePaths: string[]): void {
    this.registeredWorkspaceFiles = shaderFilePaths.map((p) => this.normalizeFilePath(p));
    for (const filePath of shaderFilePaths) {
      const parsed = this.getOrParseFile(filePath);
      if (parsed) {
        this.recordReverseEdges(this.normalizeFilePath(filePath), parsed);
      }
    }
    this.reverseIndexBuilt = true;
  }

  public getWorkspaceShaderFiles(): readonly string[] {
    return this.registeredWorkspaceFiles;
  }

  private pruneForwardEdges(parentKey: string): void {
    const prevChildren = this.forwardDependencies.get(parentKey);
    if (!prevChildren) return;
    for (const childKey of prevChildren) {
      const parents = this.reverseDependencies.get(childKey);
      if (parents) {
        parents.delete(parentKey);
        if (parents.size === 0) {
          this.reverseDependencies.delete(childKey);
        }
      }
    }
    this.forwardDependencies.delete(parentKey);
  }

  private recordReverseEdges(parentNorm: string, parsed: ParsedHlslFile): void {
    const parentKey = this.pathKey(parentNorm);
    this.canonicalPaths.set(parentKey, parentNorm);
    this.pruneForwardEdges(parentKey);

    if (parentNorm.replace(/\\/g, '/').toLowerCase().includes('/library/packagecache/')) {
      return;
    }

    const nextChildren = new Set<string>();
    for (const inc of parsed.includes) {
      const mapped = this.resolver.resolve(inc.rawPath, parentNorm);
      if (mapped.physicalPath) {
        const childNorm = this.normalizeFilePath(mapped.physicalPath);
        const childKey = this.pathKey(childNorm);
        this.canonicalPaths.set(childKey, childNorm);
        nextChildren.add(childKey);
        let parents = this.reverseDependencies.get(childKey);
        if (!parents) {
          parents = new Set<string>();
          this.reverseDependencies.set(childKey, parents);
        }
        parents.add(parentKey);
      }
    }
    if (nextChildren.size > 0) {
      this.forwardDependencies.set(parentKey, nextChildren);
    }
  }

  private ensureReverseIndexPopulated(): void {
    if (this.reverseIndexBuilt) return;
    this.reverseIndexBuilt = true;

    const scanRoots = [
      path.join(this.context.projectRoot, 'Assets'),
      path.join(this.context.projectRoot, 'Packages'),
    ];
    const stack = scanRoots.filter((d) => fs.existsSync(d));
    while (stack.length > 0) {
      const dir = stack.pop();
      if (!dir) continue;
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
        } else if (entry.isFile() && isShaderFilePath(entry.name)) {
          const parsed = this.getOrParseFile(full);
          if (parsed) {
            this.recordReverseEdges(this.normalizeFilePath(full), parsed);
          }
        }
      }
    }
  }

  public findParentIncludeFiles(entryUriOrPath: string): ParsedHlslFile[] {
    const entryKey = this.pathKey(entryUriOrPath);
    this.ensureReverseIndexPopulated();

    const parentFiles: ParsedHlslFile[] = [];
    const seenParents = new Set<string>();
    const queue = [entryKey];
    while (queue.length > 0) {
      const currentKey = queue.shift();
      if (!currentKey) continue;
      const parents = this.reverseDependencies.get(currentKey);
      if (!parents) continue;
      for (const parentKey of parents) {
        if (seenParents.has(parentKey)) continue;
        seenParents.add(parentKey);
        const parentPath = this.canonicalPaths.get(parentKey) ?? parentKey;
        const parsed = this.getOrParseFile(parentPath);
        if (parsed) {
          parentFiles.push(parsed);
          queue.push(parentKey);
        }
      }
    }
    return parentFiles;
  }

  public getOrParseFile(uriOrPath: string): ParsedHlslFile | null {
    const norm = this.normalizeFilePath(uriOrPath);
    const key = this.pathKey(norm);
    const canon = this.canonicalPaths.get(key) ?? norm;
    if (!this.canonicalPaths.has(key)) {
      this.canonicalPaths.set(key, canon);
    }

    const override = this.memoryOverrides.get(key);
    if (override) {
      return override.parsed;
    }

    if (!fs.existsSync(canon)) {
      return null;
    }

    const st = fs.statSync(canon);
    const cached = this.diskCache.get(key);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      this.diskCache.delete(key);
      this.diskCache.set(key, cached);
      return cached.parsed;
    }

    const content = fs.readFileSync(canon, 'utf8');
    const uri = this.toUri(canon);
    const parsed = parseHlslSymbols(content, canon, uri, this.prepass);
    if (this.diskCache.size >= 500) {
      const oldestKey = this.diskCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.diskCache.delete(oldestKey);
      }
    }
    this.diskCache.set(key, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      parsed,
    });
    return parsed;
  }

  public collectReachableFiles(entryUriOrPath: string): IncludeGraphWalkResult {
    const entryNorm = this.normalizeFilePath(entryUriOrPath);
    const entryKey = this.pathKey(entryNorm);
    const visited = new Set<string>();
    const files: ParsedHlslFile[] = [];
    const unresolvedIncludes: UnresolvedIncludeDiagnostic[] = [];

    const visit = (filePath: string, collectUnresolved: boolean) => {
      const norm = this.normalizeFilePath(filePath);
      const key = this.pathKey(norm);
      if (visited.has(key)) return;
      visited.add(key);

      const parsed = this.getOrParseFile(norm);
      if (!parsed) return;
      files.push(parsed);
      this.recordReverseEdges(parsed.filePath, parsed);

      for (const inc of parsed.includes) {
        const mapped = this.resolver.resolve(inc.rawPath, parsed.filePath);
        if (mapped.physicalPath) {
          visit(mapped.physicalPath, collectUnresolved);
        } else if (collectUnresolved) {
          const isInsidePackageCache = norm.replace(/\\/g, '/').toLowerCase().includes('/library/packagecache/');
          if (key === entryKey || !isInsidePackageCache) {
            unresolvedIncludes.push({
              includePath: inc.rawPath,
              fromFile: parsed.filePath,
              fromUri: parsed.uri,
              line: inc.line,
              column: inc.column,
              startCol: inc.pathStartColumn,
              endCol: inc.pathEndColumn,
            });
          }
        }
      }
    };

    visit(entryNorm, true);

    const isHeaderFile = isShaderHeaderPath(entryNorm);
    const isInsidePackageCache = entryNorm.replace(/\\/g, '/').toLowerCase().includes('/library/packagecache/');
    if (isHeaderFile && !isInsidePackageCache) {
      const parentFiles = this.findParentIncludeFiles(entryNorm);
      for (const parent of parentFiles) {
        visit(parent.filePath, false);
      }
    }

    return { files, unresolvedIncludes };
  }

  public findSymbolsVisibleFrom(
    entryUriOrPath: string,
    symbolName: string,
    cursorLine?: number,
  ): HlslSymbolEntry[] {
    const { files } = this.collectReachableFiles(entryUriOrPath);
    return findSymbolsVisibleInWalk(files, symbolName, cursorLine);
  }

  public findAllVisibleSymbols(entryUriOrPath: string, cursorLine?: number): HlslSymbolEntry[] {
    const { files } = this.collectReachableFiles(entryUriOrPath);
    return findAllVisibleSymbolsInWalk(files, cursorLine);
  }

  public findStructFields(
    entryUriOrPath: string,
    structName: string,
    cursorLine?: number,
  ): HlslSymbolEntry[] {
    const { files } = this.collectReachableFiles(entryUriOrPath);
    return findStructFieldsInWalk(files, structName, cursorLine);
  }

  public inferVariableType(entryUriOrPath: string, varName: string, line: number): string | null {
    const { files } = this.collectReachableFiles(entryUriOrPath);
    return inferVariableTypeInWalk(files, varName, line);
  }

  public resolveExpressionChain(
    entryUriOrPath: string,
    expression: string,
    line: number,
  ): {
    type: string | null;
    field: HlslSymbolEntry | null;
    ownerType: string | null;
    rootSymbol: HlslSymbolEntry | null;
  } {
    const { files } = this.collectReachableFiles(entryUriOrPath);
    return resolveExpressionChainInWalk(files, expression, line);
  }

  public buildShaderSymbolIndex(entryPaths: string[]): ShaderSymbolIndex {
    const shaderNames = new Set<string>();
    const properties: ShaderPropertyEntry[] = [];
    const symbolsByFile: Record<string, HlslSymbolEntry[]> = {};
    const seenPropKeys = new Set<string>();

    for (const filePath of entryPaths) {
      const walk = this.collectReachableFiles(filePath);
      for (const parsed of walk.files) {
        if (parsed.shaderName) {
          shaderNames.add(parsed.shaderName);
        }
        for (const prop of parsed.properties) {
          const key = `${prop.shaderFile}:${prop.name}`;
          if (!seenPropKeys.has(key)) {
            seenPropKeys.add(key);
            properties.push(prop);
          }
        }
        symbolsByFile[parsed.uri] = parsed.symbols;
      }
    }

    return {
      schemaVersion: 1,
      shaderNames: Array.from(shaderNames),
      properties,
      symbolsByFile,
    };
  }
}
