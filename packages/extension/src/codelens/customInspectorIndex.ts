import fs from 'node:fs';
import path from 'node:path';
import {
  type CustomInspectorDescriptor,
  type CustomInspectorFieldRef,
  type ICustomInspectorLookup,
  parseCustomInspectorFile,
} from './customInspectorParser.ts';

const SKIP_DIRS = new Set(['bin', 'obj', '.git', 'node_modules', 'Library', 'Temp', 'Logs']);

function normalizeKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' || process.platform === 'darwin'
    ? resolved.toLowerCase()
    : resolved;
}

function walkCsFilesSync(roots: readonly string[]): string[] {
  const results: string[] = [];
  const visited = new Set<string>();
  const stack = [...roots];

  while (stack.length > 0) {
    const dir = stack.pop()!;
    if (!fs.existsSync(dir)) continue;
    let realDir: string;
    try {
      realDir = fs.realpathSync(dir);
    } catch {
      continue;
    }
    const dirKey = normalizeKey(realDir);
    if (visited.has(dirKey)) continue;
    visited.add(dirKey);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        if (!SKIP_DIRS.has(entry.name)) {
          const full = path.join(dir, entry.name);
          try {
            if (entry.isDirectory() || fs.statSync(full).isDirectory()) {
              stack.push(full);
            }
          } catch {
            // Ignore broken symlinks
          }
        }
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.cs')) {
        results.push(path.join(dir, entry.name));
      }
    }
  }
  return results;
}

function compareInspectors(a: CustomInspectorDescriptor, b: CustomInspectorDescriptor): number {
  // Prioritize Assets/Editor/ first, then Assets/, then Packages/
  const aInAssets = /[\\/]Assets[\\/]/i.test(a.filePath);
  const bInAssets = /[\\/]Assets[\\/]/i.test(b.filePath);
  if (aInAssets !== bInAssets) {
    return aInAssets ? -1 : 1;
  }
  if (a.isInEditorFolder !== b.isInEditorFolder) {
    return a.isInEditorFolder ? -1 : 1;
  }
  return a.editorClassName.localeCompare(b.editorClassName);
}

/**
 * Incremental pure-domain index mapping Unity target component classes to their
 * `[CustomEditor(typeof(...))]` inspector classes and `FindProperty` field references.
 */
export class CustomInspectorIndex implements ICustomInspectorLookup {
  private readonly projectRoot: string;
  private readonly fileLister: () => string[];
  private readonly byTarget = new Map<string, CustomInspectorDescriptor[]>();
  private readonly byFile = new Map<string, CustomInspectorDescriptor[]>();
  private built = false;

  constructor(projectRoot: string, fileLister?: () => string[]) {
    this.projectRoot = path.resolve(projectRoot);
    this.fileLister =
      fileLister ??
      (() =>
        walkCsFilesSync([
          path.join(this.projectRoot, 'Assets'),
          path.join(this.projectRoot, 'Packages'),
        ]));
  }

  private ensureBuilt(): void {
    if (this.built) return;
    this.built = true;
    this.byTarget.clear();
    this.byFile.clear();
    for (const filePath of this.fileLister()) {
      this.indexFileInternal(filePath);
    }
  }

  private indexFileInternal(filePath: string, overrideText?: string): void {
    let text = overrideText;
    if (text === undefined) {
      try {
        text = fs.readFileSync(filePath, 'utf8');
      } catch {
        return;
      }
    }
    const descriptors = parseCustomInspectorFile(filePath, text);
    if (descriptors.length === 0) return;

    const fileKey = normalizeKey(filePath);
    this.byFile.set(fileKey, descriptors);
    for (const desc of descriptors) {
      const list = this.byTarget.get(desc.targetClassName) ?? [];
      list.push(desc);
      list.sort(compareInspectors);
      this.byTarget.set(desc.targetClassName, list);
    }
  }

  public upsertFile(filePath: string, overrideText?: string): void {
    if (!this.built) {
      this.ensureBuilt();
      if (overrideText === undefined) return;
    }
    this.removeFile(filePath);
    this.indexFileInternal(filePath, overrideText);
  }

  public removeFile(filePath: string): void {
    if (!this.built) return;
    const fileKey = normalizeKey(filePath);
    const existing = this.byFile.get(fileKey);
    if (!existing) return;
    this.byFile.delete(fileKey);
    for (const desc of existing) {
      const list = this.byTarget.get(desc.targetClassName);
      if (!list) continue;
      const filtered = list.filter((item) => normalizeKey(item.filePath) !== fileKey);
      if (filtered.length > 0) {
        this.byTarget.set(desc.targetClassName, filtered);
      } else {
        this.byTarget.delete(desc.targetClassName);
      }
    }
  }

  public invalidate(): void {
    this.built = false;
    this.byTarget.clear();
    this.byFile.clear();
  }

  public getInspectorsForTarget(targetClassName: string): readonly CustomInspectorDescriptor[] {
    this.ensureBuilt();
    return this.byTarget.get(targetClassName) ?? [];
  }

  public getFieldReferencesForTarget(
    targetClassName: string,
    fieldName: string,
  ): readonly CustomInspectorFieldRef[] {
    this.ensureBuilt();
    const inspectors = this.byTarget.get(targetClassName);
    if (!inspectors || inspectors.length === 0) return [];
    const refs: CustomInspectorFieldRef[] = [];
    for (const insp of inspectors) {
      for (const ref of insp.fieldRefs) {
        if (ref.fieldName === fieldName) {
          refs.push(ref);
        }
      }
    }
    return refs;
  }
}
