import fs from 'node:fs';
import path from 'node:path';
import { normalizePathKey } from '../../../shader-lsp/src/vfs/virtualPathResolver.ts';

export interface AsmdefRecord {
  name: string;
  guid: string | null;
  filePath: string;
  isAsmref: boolean;
  references: string[];
  rawReference?: string;
}

export interface AsmdefInlayHintInfo {
  offset: number;
  label: string;
}

export interface AsmdefDiagnosticInfo {
  startOffset: number;
  endOffset: number;
  message: string;
  severity: 'warning' | 'error';
}

export const UNITY_ASMDEF_PLATFORMS = [
  'Editor',
  'WindowsStandalone32',
  'WindowsStandalone64',
  'OSXUniversal',
  'LinuxStandalone64',
  'Android',
  'iOS',
  'WebGL',
  'PS4',
  'PS5',
  'XboxOne',
  'GameCoreXboxOne',
  'GameCoreScarlett',
  'Switch',
  'tvOS',
  'VisionOS',
];

/** Recursively collects `.asmdef` and `.asmref` files while avoiding symlink cycles. */
export function walkAsmdefFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  const stack = [path.resolve(dir)];
  const visitedRealDirs = new Set<string>();
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    let realCurrent: string;
    try {
      realCurrent = fs.realpathSync(current);
    } catch {
      continue;
    }
    const dirKey = process.platform === 'win32' ? realCurrent.toLowerCase() : realCurrent;
    if (visitedRealDirs.has(dirKey)) continue;
    visitedRealDirs.add(dirKey);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isSymbolicLink()) {
        try {
          const st = fs.statSync(full);
          if (st.isDirectory()) {
            stack.push(full);
          } else if (st.isFile() && /\.(?:asmdef|asmref)$/i.test(entry.name)) {
            out.push(full);
          }
        } catch {
          // Ignore broken symlinks
        }
      } else if (entry.isFile() && /\.(?:asmdef|asmref)$/i.test(entry.name)) {
        out.push(full);
      }
    }
  }
  return out;
}

/** Reads the 32-hex GUID from the sibling `.meta` file of an asset, or null if absent. */
export function readMetaGuid(assetPath: string): string | null {
  const metaPath = `${assetPath}.meta`;
  if (!fs.existsSync(metaPath)) return null;
  try {
    const content = fs.readFileSync(metaPath, 'utf8');
    const match = /^\s*guid:\s*([0-9a-fA-F]{32})\b/m.exec(content);
    return match ? match[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

/** Pure (`vscode`-free) `.asmdef`/`.asmref` indexer, reference resolver, and cycle validator. */
export class AsmdefSchemaAnalyzer {
  public readonly projectRoot: string;
  private byName = new Map<string, AsmdefRecord>();
  private byGuid = new Map<string, AsmdefRecord>();
  private byPath = new Map<string, AsmdefRecord>();
  private dirty = true;

  constructor(projectRoot: string) {
    this.projectRoot = path.resolve(projectRoot);
  }

  public invalidate(): void {
    this.dirty = true;
  }

  public ensureIndex(): void {
    if (!this.dirty) return;
    this.byName.clear();
    this.byGuid.clear();
    this.byPath.clear();

    // Scan workspace Assets/ and embedded Packages/ before Library/PackageCache
    // so workspace/embedded definitions always override cached package versions.
    const files = [
      ...walkAsmdefFiles(path.join(this.projectRoot, 'Assets')),
      ...walkAsmdefFiles(path.join(this.projectRoot, 'Packages')),
      ...walkAsmdefFiles(path.join(this.projectRoot, 'Library', 'PackageCache')),
    ];

    for (const filePath of files) {
      try {
        const raw = fs.readFileSync(filePath, 'utf8');
        const parsed = JSON.parse(raw) as {
          name?: string;
          references?: string[];
          reference?: string;
        };
        const isAsmref = filePath.toLowerCase().endsWith('.asmref');
        const guid = readMetaGuid(filePath);
        const name = parsed.name ?? path.basename(filePath, path.extname(filePath));
        const references = Array.isArray(parsed.references)
          ? parsed.references.filter((r): r is string => typeof r === 'string')
          : typeof parsed.reference === 'string'
            ? [parsed.reference]
            : [];
        const rec: AsmdefRecord = {
          name,
          guid,
          filePath,
          isAsmref,
          references,
          rawReference: parsed.reference,
        };
        const normPath = path.resolve(filePath).toLowerCase();
        if (!this.byPath.has(normPath)) {
          this.byPath.set(normPath, rec);
        }
        if (!isAsmref && parsed.name) {
          if (this.byName.has(parsed.name)) {
            continue;
          }
          this.byName.set(parsed.name, rec);
        }
        if (guid && !this.byGuid.has(guid)) {
          this.byGuid.set(guid, rec);
        }
      } catch {
        // Ignore malformed asmdef JSON
      }
    }
    this.dirty = false;
  }

  public getNamedRecords(): IterableIterator<AsmdefRecord> {
    this.ensureIndex();
    return this.byName.values();
  }

  public resolveReference(refValue: string, overrideRecord?: AsmdefRecord): AsmdefRecord | undefined {
    this.ensureIndex();
    const trimmed = refValue.trim();
    const guidMatch = /^GUID:([0-9a-fA-F]{32})$/i.exec(trimmed);
    if (guidMatch) {
      const targetGuid = guidMatch[1].toLowerCase();
      if (overrideRecord?.guid && overrideRecord.guid.toLowerCase() === targetGuid) {
        return overrideRecord;
      }
      return this.byGuid.get(targetGuid);
    }
    if (overrideRecord && overrideRecord.name === trimmed) {
      return overrideRecord;
    }
    return this.byName.get(trimmed);
  }

  public findGuidInlayHints(text: string): AsmdefInlayHintInfo[] {
    this.ensureIndex();
    const hints: AsmdefInlayHintInfo[] = [];
    const guidRe = /"GUID:([0-9a-fA-F]{32})"/gi;
    let m: RegExpExecArray | null;
    while ((m = guidRe.exec(text)) !== null) {
      const target = this.byGuid.get(m[1].toLowerCase());
      if (!target) continue;
      hints.push({
        offset: m.index + m[0].length,
        label: ` → ${target.name}`,
      });
    }
    return hints;
  }

  public findDefinitionPathAtLine(lineText: string, character: number): string | undefined {
    const quoteRe = /"([^"]+)"/g;
    let m: RegExpExecArray | null;
    while ((m = quoteRe.exec(lineText)) !== null) {
      const start = m.index;
      const end = m.index + m[0].length;
      if (character >= start && character <= end) {
        const resolved = this.resolveReference(m[1]);
        if (resolved && fs.existsSync(resolved.filePath)) {
          return resolved.filePath;
        }
      }
    }
    return undefined;
  }

  public validateDocumentText(filePath: string, text: string): AsmdefDiagnosticInfo[] {
    this.ensureIndex();
    const diags: AsmdefDiagnosticInfo[] = [];
    let parsed: { name?: string; references?: string[]; reference?: string };
    try {
      parsed = JSON.parse(text) as { name?: string; references?: string[]; reference?: string };
    } catch {
      return [];
    }

    const refs = Array.isArray(parsed.references)
      ? parsed.references
      : typeof parsed.reference === 'string'
        ? [parsed.reference]
        : [];

    const isAsmref = filePath.toLowerCase().endsWith('.asmref');
    const selfName = parsed.name ?? path.basename(filePath, path.extname(filePath));
    const existingByPath =
      this.byPath.get(normalizePathKey(filePath)) ??
      this.byPath.get(path.resolve(filePath).toLowerCase());
    const overrideRec: AsmdefRecord | undefined =
      !isAsmref && parsed.name
        ? {
            name: selfName,
            guid: existingByPath?.guid ?? readMetaGuid(filePath),
            filePath,
            isAsmref: false,
            references: refs.filter((r): r is string => typeof r === 'string'),
          }
        : undefined;

    const refsKeyIdx = text.indexOf('"references"');
    const searchStart = refsKeyIdx >= 0 ? refsKeyIdx : 0;
    const findRefOffsets = (refStr: string): { startOffset: number; endOffset: number } => {
      const idx = text.indexOf(`"${refStr}"`, searchStart);
      if (idx < 0) return { startOffset: 0, endOffset: 1 };
      return { startOffset: idx + 1, endOffset: idx + 1 + refStr.length };
    };

    for (const refStr of refs) {
      if (typeof refStr !== 'string') continue;
      if (/^GUID:/i.test(refStr) && !this.resolveReference(refStr, overrideRec)) {
        const { startOffset, endOffset } = findRefOffsets(refStr);
        diags.push({
          startOffset,
          endOffset,
          message: `[UnitySense] 어셈블리 GUID 참조 '${refStr}'에 해당하는 .asmdef를 찾을 수 없습니다.`,
          severity: 'warning',
        });
      }
    }

    // Check cycle starting from this assembly with in-memory dirty JSON overlay
    if (overrideRec) {
      const currentCycle = this.detectCycle(selfName, overrideRec);
      if (currentCycle) {
        const firstHopName = currentCycle[1];
        const offendingRef =
          refs.find(
            (r) =>
              typeof r === 'string' &&
              this.resolveReference(r, overrideRec)?.name === firstHopName,
          ) ??
          refs[0] ??
          '';
        const { startOffset, endOffset } = findRefOffsets(offendingRef);
        diags.push({
          startOffset,
          endOffset,
          message: `[UnitySense] 순환 어셈블리 참조가 감지되었습니다: ${currentCycle.join(' -> ')}`,
          severity: 'error',
        });
      }
    }

    return diags;
  }

  private detectCycle(startName: string, overrideRec: AsmdefRecord): string[] | null {
    const stack: string[] = [startName];
    const visiting = new Set<string>([startName]);
    const completed = new Set<string>();

    const getRefsFor = (name: string): string[] => {
      if (name === overrideRec.name) return overrideRec.references;
      return this.byName.get(name)?.references ?? [];
    };

    const dfs = (current: string): string[] | null => {
      for (const ref of getRefsFor(current)) {
        const target = this.resolveReference(ref, overrideRec);
        if (!target) continue;
        if (target.name === startName) {
          return [...stack, target.name];
        }
        if (visiting.has(target.name) || completed.has(target.name)) continue;
        visiting.add(target.name);
        stack.push(target.name);
        const found = dfs(target.name);
        if (found) return found;
        stack.pop();
        visiting.delete(target.name);
      }
      completed.add(current);
      return null;
    };

    return dfs(startName);
  }
}
