import fs from 'node:fs';
import path from 'node:path';
import type { ProjectSettingsCache } from '../../contracts/index.ts';
import { isUnityEditorRunning } from '../../editor/unityEditorIntegration.ts';
import {
  escapeRegex,
  walkFilesFiltered,
  type PureFileLocation,
  type PureLineSpan,
} from './csharpInactiveSymbolParser.ts';

export type PureUnityStringNavigationResult =
  | { kind: 'unity'; targetPath: string; label: string }
  | { kind: 'location'; location: PureFileLocation };

export function unescapeCSharpRegularString(raw: string): string {
  return raw.replace(/\\(.)/g, (_, ch: string) => {
    switch (ch) {
      case '\\':
        return '\\';
      case '"':
        return '"';
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      case '0':
        return '\0';
      default:
        return ch;
    }
  });
}

export function findStringLiteralAtPosition(
  lineText: string,
  character: number,
): { value: string; openQuoteCol: number; closeQuoteCol: number } | null {
  let i = 0;
  while (i < lineText.length) {
    const ch = lineText[i];
    if (ch === '/' && lineText[i + 1] === '/') {
      break;
    }
    // Skip C# char literals such as '"' or '\'' cleanly
    if (ch === "'") {
      let j = i + 1;
      if (j < lineText.length && lineText[j] === '\\') {
        j += 2;
      } else if (j < lineText.length) {
        j += 1;
      }
      if (j < lineText.length && lineText[j] === "'") {
        i = j + 1;
        continue;
      }
      i++;
      continue;
    }
    // Verbatim C# string literal: @"..." (doubled quotes "" escape a quote)
    if (ch === '@' && lineText[i + 1] === '"') {
      const tokenStartCol = i;
      const openQuoteCol = i + 1;
      i += 2;
      while (i < lineText.length) {
        if (lineText[i] === '"') {
          if (lineText[i + 1] === '"') {
            i += 2;
            continue;
          }
          const closeCol = i;
          if (character >= openQuoteCol && character <= closeCol + 1) {
            return {
              value: lineText.slice(openQuoteCol + 1, closeCol).replace(/""/g, '"'),
              openQuoteCol: tokenStartCol,
              closeQuoteCol: closeCol,
            };
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '"') {
      const openCol = i;
      i++;
      while (i < lineText.length) {
        if (lineText[i] === '\\') {
          i += 2;
          continue;
        }
        if (lineText[i] === '"') {
          const closeCol = i;
          if (character >= openCol && character <= closeCol + 1) {
            return {
              value: unescapeCSharpRegularString(lineText.slice(openCol + 1, closeCol)),
              openQuoteCol: openCol,
              closeQuoteCol: closeCol,
            };
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    i++;
  }
  return null;
}

export function findMethodLocationInSourceText(
  sourceText: string,
  methodName: string,
): PureLineSpan | null {
  const escaped = escapeRegex(methodName);
  const declRe = new RegExp(
    `^[ \\t]*(?:(?:public|private|protected|internal|static|virtual|override|async|sealed|new)\\s+)*(?:[A-Za-z_][A-Za-z0-9_<>.?[\\]]*)\\s+(${escaped})\\s*\\(`,
    'gm',
  );
  const skipPrefixes = /^(?:if|for|while|switch|catch|using|lock|return|new)\b/;
  const lines = sourceText.split(/\r?\n/);

  let m: RegExpExecArray | null;
  while ((m = declRe.exec(sourceText)) !== null) {
    const snippet = m[0].trimStart();
    if (skipPrefixes.test(snippet)) continue;
    const beforeMatch = sourceText.slice(0, m.index + m[0].length - 1);
    const lineIdx = beforeMatch.split(/\r?\n/).length - 1;
    const lineStr = lines[lineIdx] ?? '';
    const col = Math.max(0, lineStr.indexOf(methodName));
    return { line: lineIdx, col, length: methodName.length };
  }
  return null;
}

export function findPreprocessorDefineInLines(
  lines: readonly string[],
  word: string,
): PureLineSpan | undefined {
  const escaped = escapeRegex(word);
  const defRe = new RegExp(`^\\s*#\\s*define\\s+(${escaped})\\b`);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const m = defRe.exec(l);
    if (m) {
      const col = l.indexOf(m[1], m.index);
      return { line: i, col, length: word.length };
    }
  }
  return undefined;
}

export function findPreprocessorDefineInProject(
  projectRoot: string,
  word: string,
): PureFileLocation | undefined {
  const wordRe = new RegExp(`\\b${escapeRegex(word)}\\b`);
  const candidateFiles: string[] = [
    path.join(projectRoot, 'ProjectSettings', 'ProjectSettings.asset'),
    path.join(projectRoot, 'Assets', 'csc.rsp'),
    path.join(projectRoot, 'Assets', 'mcs.rsp'),
    ...walkFilesFiltered(path.join(projectRoot, 'Assets'), (_, name) =>
      name.toLowerCase().endsWith('.asmdef'),
    ),
  ];

  for (const filePath of candidateFiles) {
    if (!fs.existsSync(filePath)) continue;
    let content: string;
    try {
      content = fs.readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const m = wordRe.exec(lines[i]);
      if (m) {
        return { filePath, line: i, col: m.index, length: word.length };
      }
    }
  }
  return undefined;
}

function collectAssetAndPackageFiles(projectRoot: string, extLower: string): string[] {
  return [
    ...walkFilesFiltered(path.join(projectRoot, 'Assets'), (_, n) =>
      n.toLowerCase().endsWith(extLower),
    ),
    ...walkFilesFiltered(path.join(projectRoot, 'Packages'), (_, n) =>
      n.toLowerCase().endsWith(extLower),
    ),
  ];
}

export function collectShaderFilesWithPackageCache(projectRoot: string): string[] {
  const baseFiles = collectAssetAndPackageFiles(projectRoot, '.shader');
  const pkgCacheDir = path.join(projectRoot, 'Library', 'PackageCache');
  const cacheFiles = walkFilesFiltered(pkgCacheDir, (_, n) => n.toLowerCase().endsWith('.shader'));
  cacheFiles.sort((a, b) => {
    const aUrp = a.includes('render-pipelines') ? 0 : 1;
    const bUrp = b.includes('render-pipelines') ? 0 : 1;
    return aUrp - bUrp;
  });
  return [...baseFiles, ...cacheFiles];
}

export function findShaderPropertyInProject(
  projectRoot: string,
  target: string,
): PureUnityStringNavigationResult | undefined {
  const propRe = new RegExp(`\\b${escapeRegex(target)}\\s*\\(`, 'm');
  for (const sf of collectShaderFilesWithPackageCache(projectRoot)) {
    try {
      const text = fs.readFileSync(sf, 'utf8');
      const m = propRe.exec(text);
      if (m) {
        const lineIdx = text.slice(0, m.index).split(/\r?\n/).length - 1;
        const lineStr = text.split(/\r?\n/)[lineIdx] ?? '';
        const col = Math.max(0, lineStr.indexOf(target));
        return {
          kind: 'location',
          location: { filePath: sf, line: lineIdx, col, length: target.length },
        };
      }
    } catch {
      // Ignore unreadable shader
    }
  }
  return undefined;
}

export function findInputActionInProject(
  projectRoot: string,
  target: string,
): PureUnityStringNavigationResult | undefined {
  const nameRe = new RegExp(`"name"\\s*:\\s*"(${escapeRegex(target)})"`, 'm');
  for (const iaFile of collectAssetAndPackageFiles(projectRoot, '.inputactions')) {
    try {
      const text = fs.readFileSync(iaFile, 'utf8');
      const m = nameRe.exec(text);
      if (m) {
        const lineIdx = text.slice(0, m.index).split(/\r?\n/).length - 1;
        const lineStr = text.split(/\r?\n/)[lineIdx] ?? '';
        const token = `"${target}"`;
        const nameKeyIdx = lineStr.indexOf('"name"');
        const col = Math.max(0, lineStr.indexOf(token, nameKeyIdx >= 0 ? nameKeyIdx : 0));
        return {
          kind: 'location',
          location: { filePath: iaFile, line: lineIdx, col, length: token.length },
        };
      }
    } catch {
      // Ignore unreadable inputactions file
    }
  }
  return undefined;
}

export function findAnimatorControllerTarget(
  projectRoot: string,
  cache: ProjectSettingsCache,
  target: string,
  includeStates = false,
  preferUnityEditor = true,
): PureUnityStringNavigationResult | undefined {
  const paramRe = new RegExp(`m_Name:\\s*["']?${escapeRegex(target)}["']?\\s*$`, 'm');
  for (const ctrl of cache.animatorControllers) {
    const hasParam = ctrl.parameters.some((p) => p.name === target);
    const hasState = includeStates && ctrl.states.includes(target);
    if (!hasParam && !hasState) continue;

    const absController = path.resolve(projectRoot, ctrl.assetPath);
    if (!fs.existsSync(absController)) continue;

    if (preferUnityEditor && isUnityEditorRunning(projectRoot)) {
      return {
        kind: 'unity',
        targetPath: absController,
        label: `${path.basename(absController)} (${target})`,
      };
    }

    try {
      const text = fs.readFileSync(absController, 'utf8');
      let searchStart = 0;
      if (hasParam) {
        const paramSectionIdx = text.indexOf('m_AnimatorParameters:');
        if (paramSectionIdx >= 0) {
          searchStart = paramSectionIdx;
        }
      }
      const m = paramRe.exec(text.slice(searchStart));
      if (m) {
        const absIdx = searchStart + m.index;
        const lineIdx = text.slice(0, absIdx).split(/\r?\n/).length - 1;
        const lineStr = text.split(/\r?\n/)[lineIdx] ?? '';
        const col = Math.max(0, lineStr.indexOf(target));
        return {
          kind: 'location',
          location: { filePath: absController, line: lineIdx, col, length: target.length },
        };
      }
    } catch {
      // Fallback to line 0 if controller file exists
    }
    return {
      kind: 'location',
      location: { filePath: absController, line: 0, col: 0, length: 0 },
    };
  }
  return undefined;
}
