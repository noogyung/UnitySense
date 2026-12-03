import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  UnityApiDatabase,
  UnityApiTypeEntry,
  UnityEventFunction,
} from '../../contracts/index.ts';
import { maskCSharpCommentsAndStrings } from '../../core/csharpLexer.ts';

export interface ClassContextInfo {
  className: string;
  baseTypes: string[];
  classOpenBraceOffset: number;
  classCloseBraceOffset: number;
  isAtMemberDeclarationLevel: boolean;
  existingMethods: Set<string>;
}

export function loadUnityApiDatabase(extensionPath?: string): UnityApiDatabase {
  const candidates: string[] = [];
  if (extensionPath) {
    candidates.push(path.join(extensionPath, 'resources', 'unity-api.json'));
  }
  const here =
    typeof __dirname === 'string'
      ? __dirname
      : import.meta.url
        ? path.dirname(fileURLToPath(import.meta.url))
        : process.cwd();
  candidates.push(path.resolve(here, '../resources/unity-api.json'));
  candidates.push(path.resolve(here, '../../resources/unity-api.json'));
  candidates.push(path.resolve(here, '../../../resources/unity-api.json'));

  for (const cand of candidates) {
    if (!fs.existsSync(cand)) continue;
    try {
      return JSON.parse(fs.readFileSync(cand, 'utf8')) as UnityApiDatabase;
    } catch {
      // Ignore unreadable or malformed candidate and try next
    }
  }
  return { schemaVersion: 1, generatedAt: new Date().toISOString(), types: [] };
}

function parseUnityVersionTuple(ver: string | undefined): [number, number] | null {
  if (!ver) return null;
  const m = /(\d+)\.(\d+)/.exec(ver);
  if (!m) return null;
  return [Number.parseInt(m[1], 10), Number.parseInt(m[2], 10)];
}

export function isVersionCompatible(
  editorVersion: string | undefined,
  minVer?: string,
  maxVer?: string,
): boolean {
  const current = parseUnityVersionTuple(editorVersion);
  if (!current) return true;
  const min = parseUnityVersionTuple(minVer);
  if (min && (current[0] < min[0] || (current[0] === min[0] && current[1] < min[1]))) {
    return false;
  }
  const max = parseUnityVersionTuple(maxVer);
  if (max && (current[0] > max[0] || (current[0] === max[0] && current[1] > max[1]))) {
    return false;
  }
  return true;
}

export function shortenCSharpType(fullType: string): string {
  const map: Record<string, string> = {
    'System.Void': 'void',
    'System.Boolean': 'bool',
    'System.Int32': 'int',
    'System.Single': 'float',
    'System.String': 'string',
    'System.Collections.IEnumerator': 'IEnumerator',
  };
  if (map[fullType]) return map[fullType];
  const lastDot = fullType.lastIndexOf('.');
  return lastDot >= 0 ? fullType.slice(lastDot + 1) : fullType;
}

function skipBalancedDelimited(text: string, start: number, openCh: string, closeCh: string): number {
  if (text[start] !== openCh) return start;
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === openCh) depth++;
    else if (text[i] === closeCh) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function extractMethodNamesAtTopLevel(classBody: string): Set<string> {
  const names = new Set<string>();
  const lines = classBody.split(/\r?\n/);
  let depth = 0;
  for (const line of lines) {
    if (depth === 0) {
      const m =
        /^\s*(?:(?:public|private|protected|internal|static|virtual|override|async|new)\s+)*(?:[A-Za-z_][A-Za-z0-9_<>.?[\]]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(
          line,
        );
      if (m) {
        names.add(m[1]);
      }
    }
    for (const ch of line) {
      if (ch === '{') depth++;
      else if (ch === '}') depth = Math.max(0, depth - 1);
    }
  }
  return names;
}

export function findEnclosingClassContext(sourceText: string, cursorOffset: number): ClassContextInfo | null {
  const masked = maskCSharpCommentsAndStrings(sourceText);
  const classHeaderRegex = /\bclass\s+([A-Za-z_][A-Za-z0-9_]*)/g;
  let match: RegExpExecArray | null;
  let best: ClassContextInfo | null = null;

  while ((match = classHeaderRegex.exec(masked)) !== null) {
    const className = match[1];
    let pos = match.index + match[0].length;
    while (pos < masked.length && /\s/.test(masked[pos])) pos++;

    // Optional generic type parameters: <T, U>
    if (masked[pos] === '<') {
      const afterGenerics = skipBalancedDelimited(masked, pos, '<', '>');
      if (afterGenerics < 0) continue;
      pos = afterGenerics;
      while (pos < masked.length && /\s/.test(masked[pos])) pos++;
    }

    // Optional C# 12 primary constructor parameter list: (int x, ...)
    if (masked[pos] === '(') {
      const afterParams = skipBalancedDelimited(masked, pos, '(', ')');
      if (afterParams < 0) continue;
      pos = afterParams;
      while (pos < masked.length && /\s/.test(masked[pos])) pos++;
    }

    // Optional base type list `: BaseA, IB` and/or generic `where` constraints
    let baseListRaw = '';
    if (masked[pos] === ':') {
      pos++;
      const baseStart = pos;
      let angleDepth = 0;
      let parenDepth = 0;
      while (pos < masked.length) {
        const c = masked[pos];
        if (c === '<') angleDepth++;
        else if (c === '>') angleDepth = Math.max(0, angleDepth - 1);
        else if (c === '(') parenDepth++;
        else if (c === ')' ) parenDepth = Math.max(0, parenDepth - 1);
        else if (angleDepth === 0 && parenDepth === 0) {
          if (c === '{' || c === ';') break;
          if (
            c === 'w' &&
            masked.slice(pos, pos + 5) === 'where' &&
            (pos === baseStart || /\s/.test(masked[pos - 1])) &&
            /\s/.test(masked[pos + 5] ?? '')
          ) {
            break;
          }
        }
        pos++;
      }
      baseListRaw = masked.slice(baseStart, pos);
    }

    // Skip any `where T : ...` constraints up to `{`
    while (pos < masked.length && masked[pos] !== '{' && masked[pos] !== ';') {
      pos++;
    }
    if (masked[pos] !== '{') continue;

    const openBraceOffset = pos;
    let depth = 0;
    let closeBraceOffset = masked.length - 1;
    for (let i = openBraceOffset; i < masked.length; i++) {
      if (masked[i] === '{') depth++;
      else if (masked[i] === '}') {
        depth--;
        if (depth === 0) {
          closeBraceOffset = i;
          break;
        }
      }
    }

    if (cursorOffset >= openBraceOffset && cursorOffset <= closeBraceOffset) {
      let localDepth = 0;
      for (let i = openBraceOffset; i < cursorOffset; i++) {
        if (masked[i] === '{') localDepth++;
        else if (masked[i] === '}') localDepth--;
      }

      let maskedBody = masked.slice(openBraceOffset + 1, closeBraceOffset);
      if (localDepth === 1) {
        const relCursor = cursorOffset - (openBraceOffset + 1);
        const lineStart = Math.max(0, maskedBody.lastIndexOf('\n', Math.max(0, relCursor - 1)) + 1);
        const rawEnd = maskedBody.indexOf('\n', Math.max(0, relCursor));
        const lineEnd = rawEnd >= 0 ? rawEnd : maskedBody.length;
        const cursorLineText = maskedBody.slice(lineStart, lineEnd);
        const braceIdx = cursorLineText.indexOf('{');
        const blankLen = braceIdx >= 0 ? braceIdx : cursorLineText.length;
        maskedBody =
          maskedBody.slice(0, lineStart) +
          ' '.repeat(blankLen) +
          maskedBody.slice(lineStart + blankLen);
      }
      const existingMethods = extractMethodNamesAtTopLevel(maskedBody);
      const cleanBaseList = baseListRaw.replace(/\bwhere\b[\s\S]*$/, '');
      const baseTypes = cleanBaseList
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);

      best = {
        className,
        baseTypes,
        classOpenBraceOffset: openBraceOffset,
        classCloseBraceOffset: closeBraceOffset,
        isAtMemberDeclarationLevel: localDepth === 1,
        existingMethods,
      };
    }
  }

  return best;
}

const INHERITS_MONOBEHAVIOUR_EVENTS = new Set([
  'Unity.Netcode.NetworkBehaviour',
  'UnityEngine.EventSystems.UIBehaviour',
]);

const IMPLICIT_PARENT_FALLBACKS: Readonly<Record<string, string[]>> = {
  NetworkBehaviour: ['UnityEngine.MonoBehaviour'],
  'Unity.Netcode.NetworkBehaviour': ['UnityEngine.MonoBehaviour'],
  UIBehaviour: ['UnityEngine.MonoBehaviour'],
  'UnityEngine.EventSystems.UIBehaviour': ['UnityEngine.MonoBehaviour'],
};

function mergeMonoBehaviourEvents(
  direct: UnityApiTypeEntry,
  monoBehaviour: UnityApiTypeEntry | undefined,
): UnityApiTypeEntry {
  if (!monoBehaviour || !INHERITS_MONOBEHAVIOUR_EVENTS.has(direct.fullName)) {
    return direct;
  }
  const seen = new Set(direct.events.map((e) => e.name));
  const mergedEvents = [...direct.events];
  for (const ev of monoBehaviour.events) {
    if (!seen.has(ev.name)) {
      seen.add(ev.name);
      mergedEvents.push(ev);
    }
  }
  return {
    ...direct,
    events: mergedEvents,
  };
}

export function resolveUnityApiType(
  baseTypes: string[],
  db: UnityApiDatabase,
  inheritanceMap: ReadonlyMap<string, string[]> = new Map(),
): UnityApiTypeEntry | null {
  const typeByShortOrFull = new Map<string, UnityApiTypeEntry>();
  for (const t of db.types) {
    typeByShortOrFull.set(t.fullName, t);
    const shortName = shortenCSharpType(t.fullName);
    typeByShortOrFull.set(shortName, t);
  }
  const monoEntry = typeByShortOrFull.get('UnityEngine.MonoBehaviour');

  const queue = [...baseTypes];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const candidate = queue.shift()!;
    const clean = candidate.replace(/<.*>$/, '').trim();
    if (!clean || visited.has(clean)) continue;
    visited.add(clean);

    const direct = typeByShortOrFull.get(clean);
    if (direct) {
      return mergeMonoBehaviourEvents(direct, monoEntry);
    }

    const parents = inheritanceMap.get(clean) ?? inheritanceMap.get(shortenCSharpType(clean));
    if (parents) {
      for (const p of parents) queue.push(p);
    }
    const implicitParents =
      IMPLICIT_PARENT_FALLBACKS[clean] ?? IMPLICIT_PARENT_FALLBACKS[shortenCSharpType(clean)];
    if (implicitParents) {
      for (const p of implicitParents) queue.push(p);
    }
  }
  return null;
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let angleDepth = 0;
  let parenDepth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '<') angleDepth++;
    else if (ch === '>' && angleDepth > 0) angleDepth--;
    else if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === ',' && angleDepth === 0 && parenDepth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

export function extractClassInheritanceFromSource(
  sourceText: string,
  targetMap: Map<string, string[]>,
): void {
  const masked = maskCSharpCommentsAndStrings(sourceText);
  const classHeaderRegex = /\bclass\s+([A-Za-z_][A-Za-z0-9_]*)/g;
  let m: RegExpExecArray | null;
  while ((m = classHeaderRegex.exec(masked)) !== null) {
    const cls = m[1];
    let pos = m.index + m[0].length;
    while (pos < masked.length && /\s/.test(masked[pos])) pos++;
    if (masked[pos] === '<') {
      const afterGenerics = skipBalancedDelimited(masked, pos, '<', '>');
      if (afterGenerics === -1) continue;
      pos = afterGenerics;
      while (pos < masked.length && /\s/.test(masked[pos])) pos++;
    }
    if (masked[pos] === '(') {
      const afterCtor = skipBalancedDelimited(masked, pos, '(', ')');
      if (afterCtor === -1) continue;
      pos = afterCtor;
      while (pos < masked.length && /\s/.test(masked[pos])) pos++;
    }
    if (masked[pos] !== ':') continue;
    pos++;
    const braceIdx = masked.indexOf('{', pos);
    if (braceIdx === -1) continue;
    const baseSection = masked.slice(pos, braceIdx).replace(/\bwhere\b[\s\S]*$/, '');
    const bases = splitTopLevelCommas(baseSection)
      .map((s) => s.replace(/<[\s\S]*$/, '').replace(/\([\s\S]*$/, '').trim())
      .filter(Boolean);
    if (bases.length > 0) {
      const existing = targetMap.get(cls);
      if (existing) {
        const merged = new Set(existing);
        for (const b of bases) merged.add(b);
        targetMap.set(cls, [...merged]);
      } else {
        targetMap.set(cls, bases);
      }
    }
  }
}

export function scanProjectInheritance(projectRoot: string): Map<string, string[]> {
  const scanned = new Map<string, string[]>();
  const scanRoots = [path.join(projectRoot, 'Assets'), path.join(projectRoot, 'Packages')];
  for (const rootDir of scanRoots) {
    if (!fs.existsSync(rootDir)) continue;
    const stack = [rootDir];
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
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile() && entry.name.endsWith('.cs')) {
          try {
            extractClassInheritanceFromSource(fs.readFileSync(full, 'utf8'), scanned);
          } catch {
            // Ignore unreadable file
          }
        }
      }
    }
  }
  return scanned;
}

export function filterMissingEvents(
  apiType: UnityApiTypeEntry,
  existingMethods: ReadonlySet<string>,
  editorVersion?: string,
): UnityEventFunction[] {
  return apiType.events.filter(
    (ev) =>
      !existingMethods.has(ev.name) &&
      isVersionCompatible(editorVersion, ev.minimumUnityVersion, ev.maximumUnityVersion),
  );
}
