import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { normalizePathKey } from '../../../shader-lsp/src/vfs/virtualPathResolver.ts';
import type { ProjectSettingsCache } from '../contracts/index.ts';
import { isUnityEditorRunning, openAssetInUnityEditor } from '../editor/unityEditorIntegration.ts';
import {
  collectCSharpProjectDefines,
  evaluateCSharpInactiveRanges,
  isLineInInactiveCSharpBranch,
} from '../editor/csharpPreprocessorDecorator.ts';
import { maskCSharpCommentsAndStrings } from './unityEventGenerator.ts';
import {
  extractDeclaredAnimatorVars,
  type UiToolkitElementRef,
} from './unityStringCompletionProvider.ts';

export interface UnityCSharpDefinitionOptions {
  projectRoot: string;
  getCache: () => ProjectSettingsCache;
  getUiToolkitElements?: () => readonly UiToolkitElementRef[];
  openInUnityEditor?: (projectRoot: string, assetPath: string) => Promise<boolean>;
}

export type UnityStringNavigationResult =
  | { kind: 'unity'; targetPath: string; label: string }
  | { kind: 'location'; location: vscode.Location };

function unescapeCSharpRegularString(raw: string): string {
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

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function walkFilesFiltered(
  dir: string,
  predicate: (fullPath: string, fileName: string) => boolean,
  out: string[] = [],
): string[] {
  if (!fs.existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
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
      } else if (entry.isFile() && predicate(full, entry.name)) {
        out.push(full);
      }
    }
  }
  return out;
}

function findStringLiteralAtPosition(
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

function findMethodLocationInSource(
  sourceText: string,
  uri: vscode.Uri,
  methodName: string,
): vscode.Location | null {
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
    return new vscode.Location(uri, new vscode.Range(lineIdx, col, lineIdx, col + methodName.length));
  }
  return null;
}

const CSHARP_KEYWORDS = new Set([
  'if', 'else', 'elif', 'endif', 'define', 'undef', 'region', 'endregion', 'pragma',
  'return', 'var', 'new', 'void', 'public', 'private', 'protected', 'internal', 'static',
  'readonly', 'const', 'class', 'struct', 'interface', 'enum', 'record', 'using', 'namespace',
  'true', 'false', 'null', 'this', 'base', 'for', 'foreach', 'while', 'do', 'switch', 'case',
  'default', 'break', 'continue', 'try', 'catch', 'finally', 'throw', 'async', 'await',
  'bool', 'byte', 'sbyte', 'char', 'decimal', 'double', 'float', 'int', 'uint', 'long',
  'ulong', 'short', 'ushort', 'object', 'string', 'in', 'out', 'ref', 'params', 'is', 'as',
  'typeof', 'sizeof', 'nameof', 'override', 'virtual', 'abstract', 'sealed', 'partial',
]);

function getWordSpanAt(
  lineText: string,
  character: number,
): { word: string; start: number; end: number } | null {
  const isWordChar = (ch: string | undefined): boolean =>
    Boolean(ch && /[A-Za-z0-9_]/.test(ch));
  let idx = character;
  if (!isWordChar(lineText[idx]) && idx > 0 && isWordChar(lineText[idx - 1])) {
    idx--;
  }
  if (!isWordChar(lineText[idx])) return null;
  let start = idx;
  while (start > 0 && isWordChar(lineText[start - 1])) start--;
  let end = idx + 1;
  while (end < lineText.length && isWordChar(lineText[end])) end++;
  return { word: lineText.slice(start, end), start, end };
}

function extractReceiverBeforeWord(lineText: string, wordStart: number): string | undefined {
  let i = wordStart - 1;
  while (i >= 0 && /\s/.test(lineText[i])) i--;
  if (i < 0 || lineText[i] !== '.') return undefined;
  i--;
  while (i >= 0 && /\s/.test(lineText[i])) i--;
  const end = i + 1;
  while (i >= 0 && /[A-Za-z0-9_]/.test(lineText[i])) i--;
  const ident = lineText.slice(i + 1, end);
  return ident || undefined;
}

export class UnityCSharpDefinitionProvider
  implements vscode.DefinitionProvider, vscode.Disposable
{
  private readonly options: UnityCSharpDefinitionOptions;
  private readonly resolvingInactiveUris = new Set<string>();
  private disposed = false;

  constructor(options: UnityCSharpDefinitionOptions) {
    this.options = options;
  }

  public dispose(): void {
    this.disposed = true;
  }

  public async openUnityNavigationTarget(targetPath: string, label: string): Promise<boolean> {
    if (this.disposed) return false;
    const opener = this.options.openInUnityEditor ?? openAssetInUnityEditor;
    const ok = await opener(this.options.projectRoot, targetPath);
    if (ok) {
      const lowerPath = targetPath.toLowerCase();
      const message = lowerPath.endsWith('.unity')
        ? `[UnitySense] Unity Editor에서 씬 '${label}'을(를) 열도록 요청했습니다.`
        : lowerPath.endsWith('.controller')
          ? `[UnitySense] Unity Editor에서 애니메이터 컨트롤러 '${label}'을(를) 열도록 요청했습니다.`
          : `[UnitySense] Unity Editor에서 에셋 '${label}'을(를) 열도록 요청했습니다.`;
      void vscode.window.showInformationMessage(message);
    }
    return ok;
  }

  public provideDefinition(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): vscode.ProviderResult<vscode.Location> {
    const nav = this.resolveUnityStringNavigationInternal(document, position, false);
    if (nav?.kind === 'location') {
      return nav.location;
    }

    const lineText = document.lineAt(position.line).text;
    if (/^\s*#\s*(?:if|elif|undef)\b/.test(lineText)) {
      return this.findPreprocessorDefineLocation(document, position);
    }

    const text = document.getText();
    const projectDefines = collectCSharpProjectDefines(this.options.projectRoot, document.fileName);
    if (!isLineInInactiveCSharpBranch(text, position.line, projectDefines)) {
      return undefined;
    }

    const uriKey = document.uri.toString();
    if (this.resolvingInactiveUris.has(uriKey)) {
      return undefined;
    }

    const wordSpan = getWordSpanAt(lineText, position.character);
    if (!wordSpan || CSHARP_KEYWORDS.has(wordSpan.word)) {
      return undefined;
    }

    const receiver = extractReceiverBeforeWord(lineText, wordSpan.start);
    const sameFileLoc = this.findSameFileDeclarationLocation(document, text, wordSpan.word, receiver);
    if (sameFileLoc) {
      return sameFileLoc;
    }

    return this.resolveInactiveViaActiveOrWorkspace(document, wordSpan.word, receiver);
  }

  private findPreprocessorDefineLocation(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): vscode.Location | undefined {
    const lineText = document.lineAt(position.line).text;
    const wordSpan = getWordSpanAt(lineText, position.character);
    if (!wordSpan || CSHARP_KEYWORDS.has(wordSpan.word)) {
      return undefined;
    }
    const word = wordSpan.word;
    const escaped = escapeRegex(word);
    const defRe = new RegExp(`^\\s*#\\s*define\\s+(${escaped})\\b`);

    for (let i = 0; i < document.lineCount; i++) {
      const l = document.lineAt(i).text;
      const m = defRe.exec(l);
      if (m) {
        const col = l.indexOf(m[1], m.index);
        return new vscode.Location(
          document.uri,
          new vscode.Range(i, col, i, col + word.length),
        );
      }
    }

    const wordRe = new RegExp(`\\b${escaped}\\b`);
    const candidateFiles: string[] = [
      path.join(this.options.projectRoot, 'ProjectSettings', 'ProjectSettings.asset'),
      path.join(this.options.projectRoot, 'Assets', 'csc.rsp'),
      path.join(this.options.projectRoot, 'Assets', 'mcs.rsp'),
      ...walkFilesFiltered(path.join(this.options.projectRoot, 'Assets'), (_, name) =>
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
          return new vscode.Location(
            vscode.Uri.file(filePath),
            new vscode.Range(i, m.index, i, m.index + word.length),
          );
        }
      }
    }

    return undefined;
  }

  private findMemberInTypeBlock(
    maskedLines: string[],
    uri: vscode.Uri,
    typeRe: RegExp,
    memberRe: RegExp | undefined,
  ): vscode.Location | undefined {
    for (let i = 0; i < maskedLines.length; i++) {
      const tm = typeRe.exec(maskedLines[i]);
      if (!tm || !tm[1]) continue;
      if (!memberRe) {
        const col = maskedLines[i].indexOf(tm[1], tm.index);
        return new vscode.Location(uri, new vscode.Range(i, col, i, col + tm[1].length));
      }

      // Locate opening brace of this type declaration
      let openLine = -1;
      let openCol = -1;
      for (let k = i; k < maskedLines.length; k++) {
        const ln = maskedLines[k];
        const startCol = k === i ? tm.index + tm[0].length : 0;
        const braceIdx = ln.indexOf('{', startCol);
        if (braceIdx !== -1) {
          openLine = k;
          openCol = braceIdx;
          break;
        }
        if (ln.indexOf(';', startCol) !== -1) break;
      }
      if (openLine === -1) continue;

      let braceDepth = 0;
      for (let j = openLine; j < maskedLines.length; j++) {
        const ln = maskedLines[j];
        if (!/^\s*#/.test(ln)) {
          const mm = memberRe.exec(ln);
          if (mm && mm[1]) {
            const col = ln.indexOf(mm[1], mm.index);
            if (col >= 0) {
              return new vscode.Location(uri, new vscode.Range(j, col, j, col + mm[1].length));
            }
          }
        }
        const scanStart = j === openLine ? openCol : 0;
        for (let c = scanStart; c < ln.length; c++) {
          if (ln[c] === '{') braceDepth++;
          else if (ln[c] === '}') {
            braceDepth--;
            if (braceDepth <= 0) {
              j = maskedLines.length;
              break;
            }
          }
        }
      }
    }
    return undefined;
  }

  private findSameFileDeclarationLocation(
    document: vscode.TextDocument,
    text: string,
    word: string,
    receiver?: string,
  ): vscode.Location | undefined {
    const maskedLines = maskCSharpCommentsAndStrings(text).split(/\r?\n/);
    const escaped = escapeRegex(word);

    if (receiver && receiver !== 'this') {
      const typeRe = new RegExp(
        `\\b(?:class|struct|interface|enum|record)\\s+(${escapeRegex(receiver)})\\b`,
      );
      const memberRe = new RegExp(
        `\\b(?:void|bool|byte|sbyte|char|decimal|double|float|int|uint|long|ulong|short|ushort|object|string|var|(?!(?:return|await|new)\\b)[A-Za-z_][A-Za-z0-9_<>,.\\[\\]?]*)\\s+(${escaped})\\s*(?:\\(|=|;|\\{|$)`,
      );
      return this.findMemberInTypeBlock(maskedLines, document.uri, typeRe, memberRe);
    }

    const patterns = [
      new RegExp(`\\b(?:class|struct|interface|enum|record)\\s+(${escaped})\\b`),
      new RegExp(`\\b(?:void|bool|byte|sbyte|char|decimal|double|float|int|uint|long|ulong|short|ushort|object|string|var|(?!(?:return|await|new)\\b)[A-Za-z_][A-Za-z0-9_<>,.\\[\\]?]*)\\s+(${escaped})\\s*(?:\\(|=|;|\\{|$)`),
      new RegExp(`\\b(?:event)\\s+[A-Za-z_][A-Za-z0-9_<>,.\\[\\]?]*\\s+(${escaped})\\b`),
    ];

    for (let i = 0; i < maskedLines.length; i++) {
      const line = maskedLines[i];
      if (!line || /^\s*#/.test(line)) continue;
      for (const re of patterns) {
        const m = re.exec(line);
        if (m && m[1]) {
          const col = line.indexOf(m[1], m.index);
          if (col >= 0) {
            return new vscode.Location(
              document.uri,
              new vscode.Range(i, col, i, col + word.length),
            );
          }
        }
      }
    }
    return undefined;
  }

  private findActiveBranchOccurrence(
    word: string,
    receiver: string | undefined,
    currentDoc: vscode.TextDocument,
  ): { uri: vscode.Uri; position: vscode.Position } | undefined {
    const docs: vscode.TextDocument[] = [currentDoc];
    for (const d of vscode.workspace.textDocuments ?? []) {
      if (d.uri.toString() !== currentDoc.uri.toString() && (d.languageId === 'csharp' || /\.cs$/i.test(d.fileName))) {
        docs.push(d);
      }
    }

    const escaped = escapeRegex(word);
    const pattern = receiver
      ? new RegExp(`\\b${escapeRegex(receiver)}\\s*\\.\\s*(${escaped})\\b`)
      : new RegExp(`(?<!\\.)\\b(${escaped})\\b`);

    for (const doc of docs) {
      const rawText = doc.getText();
      const projectDefines = collectCSharpProjectDefines(this.options.projectRoot, doc.fileName);
      const inactiveRanges = evaluateCSharpInactiveRanges(rawText, projectDefines);
      const maskedLines = maskCSharpCommentsAndStrings(rawText).split(/\r?\n/);

      for (let i = 0; i < maskedLines.length; i++) {
        if (inactiveRanges.some((r) => i >= r.startLine && i <= r.endLine)) continue;
        const line = maskedLines[i];
        if (/^\s*#/.test(line)) continue;
        const m = pattern.exec(line);
        if (m && m[1]) {
          const col = line.indexOf(m[1], m.index);
          if (col >= 0) {
            return { uri: doc.uri, position: new vscode.Position(i, col) };
          }
        }
      }
    }
    return undefined;
  }

  private async findWorkspaceActiveBranchOccurrence(
    word: string,
    receiver: string | undefined,
    currentDoc: vscode.TextDocument,
  ): Promise<{ uri: vscode.Uri; position: vscode.Position } | undefined> {
    if (typeof vscode.workspace.openTextDocument !== 'function') {
      return undefined;
    }
    const currentNorm = normalizePathKey(currentDoc.uri.fsPath);
    const openSet = new Set(
      (vscode.workspace.textDocuments ?? []).map((d) => normalizePathKey(d.uri.fsPath)),
    );
    const escaped = escapeRegex(word);
    const pattern = receiver
      ? new RegExp(`\\b${escapeRegex(receiver)}\\s*\\.\\s*(${escaped})\\b`)
      : new RegExp(`(?<!\\.)\\b(${escaped})\\b`);

    const assetCsFiles = walkFilesFiltered(path.join(this.options.projectRoot, 'Assets'), (_, n) =>
      n.toLowerCase().endsWith('.cs'),
    );

    for (const csFile of assetCsFiles) {
      const norm = normalizePathKey(csFile);
      if (norm === currentNorm || openSet.has(norm)) continue;
      let rawText: string;
      try {
        rawText = fs.readFileSync(csFile, 'utf8');
      } catch {
        continue;
      }
      if (!rawText.includes(word)) continue;
      const projectDefines = collectCSharpProjectDefines(this.options.projectRoot, csFile);
      const inactiveRanges = evaluateCSharpInactiveRanges(rawText, projectDefines);
      const maskedLines = maskCSharpCommentsAndStrings(rawText).split(/\r?\n/);

      for (let i = 0; i < maskedLines.length; i++) {
        if (inactiveRanges.some((r) => i >= r.startLine && i <= r.endLine)) continue;
        const line = maskedLines[i];
        if (/^\s*#/.test(line)) continue;
        const m = pattern.exec(line);
        if (m && m[1]) {
          const col = line.indexOf(m[1], m.index);
          if (col >= 0) {
            try {
              const targetDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(csFile));
              return { uri: targetDoc.uri, position: new vscode.Position(i, col) };
            } catch {
              break;
            }
          }
        }
      }
    }
    return undefined;
  }

  private findWorkspaceCSharpDeclarationLocation(
    word: string,
    receiver?: string,
  ): vscode.Location | undefined {
    const targetType = receiver ?? word;
    const typeRe = new RegExp(
      `\\b(?:class|struct|interface|enum|record)\\s+(${escapeRegex(targetType)})\\b`,
    );
    const memberRe = receiver
      ? new RegExp(
          `\\b(?:void|bool|byte|sbyte|char|decimal|double|float|int|uint|long|ulong|short|ushort|object|string|(?!(?:return|await|new)\\b)[A-Za-z_][A-Za-z0-9_<>,.\\[\\]?]*)\\s+(${escapeRegex(word)})\\s*(?:\\(|=|;|\\{|$)`,
        )
      : undefined;

    const searchInFiles = (csFiles: string[]): vscode.Location | undefined => {
      for (const csFile of csFiles) {
        let content: string;
        try {
          content = fs.readFileSync(csFile, 'utf8');
        } catch {
          continue;
        }
        const maskedLines = maskCSharpCommentsAndStrings(content).split(/\r?\n/);
        const loc = this.findMemberInTypeBlock(
          maskedLines,
          vscode.Uri.file(csFile),
          typeRe,
          memberRe,
        );
        if (loc) return loc;
      }
      return undefined;
    };

    const targetFileBaseLower = `${targetType.toLowerCase()}.cs`;
    const prioritizeByFileName = (files: string[]): string[] =>
      files.sort((a, b) => {
        const aExact = path.basename(a).toLowerCase() === targetFileBaseLower ? 0 : 1;
        const bExact = path.basename(b).toLowerCase() === targetFileBaseLower ? 0 : 1;
        if (aExact !== bExact) return aExact - bExact;
        return a.length - b.length;
      });

    const primaryFiles = prioritizeByFileName([
      ...walkFilesFiltered(path.join(this.options.projectRoot, 'Assets'), (_, n) =>
        n.toLowerCase().endsWith('.cs'),
      ),
      ...walkFilesFiltered(path.join(this.options.projectRoot, 'Packages'), (_, n) =>
        n.toLowerCase().endsWith('.cs'),
      ),
    ]);
    const primaryMatch = searchInFiles(primaryFiles);
    if (primaryMatch) return primaryMatch;

    if (receiver || /^[A-Z]/.test(word)) {
      const packageCacheFiles = prioritizeByFileName(
        walkFilesFiltered(
          path.join(this.options.projectRoot, 'Library', 'PackageCache'),
          (_, n) => n.toLowerCase().endsWith('.cs'),
        ),
      );
      return searchInFiles(packageCacheFiles);
    }

    return undefined;
  }

  private async resolveInactiveViaActiveOrWorkspace(
    document: vscode.TextDocument,
    word: string,
    receiver?: string,
  ): Promise<vscode.Location | undefined> {
    const occurrence =
      this.findActiveBranchOccurrence(word, receiver, document) ??
      (await this.findWorkspaceActiveBranchOccurrence(word, receiver, document));
    if (occurrence) {
      const targetKey = occurrence.uri.toString();
      this.resolvingInactiveUris.add(targetKey);
      try {
        const results = await vscode.commands.executeCommand<
          Array<vscode.Location | vscode.LocationLink>
        >('vscode.executeDefinitionProvider', occurrence.uri, occurrence.position);
        const first = Array.isArray(results) ? results[0] : undefined;
        if (first) {
          if ('targetUri' in first) {
            return new vscode.Location(
              first.targetUri,
              first.targetSelectionRange ?? first.targetRange,
            );
          }
          return first;
        }
      } catch {
        // fallback to workspace scan below
      } finally {
        this.resolvingInactiveUris.delete(targetKey);
      }
    }
    return this.findWorkspaceCSharpDeclarationLocation(word, receiver);
  }

  private collectAssetAndPackageFiles(extLower: string): string[] {
    return [
      ...walkFilesFiltered(path.join(this.options.projectRoot, 'Assets'), (_, n) =>
        n.toLowerCase().endsWith(extLower),
      ),
      ...walkFilesFiltered(path.join(this.options.projectRoot, 'Packages'), (_, n) =>
        n.toLowerCase().endsWith(extLower),
      ),
    ];
  }

  private collectShaderFilesWithPackageCache(): string[] {
    const baseFiles = this.collectAssetAndPackageFiles('.shader');
    const pkgCacheDir = path.join(this.options.projectRoot, 'Library', 'PackageCache');
    const cacheFiles = walkFilesFiltered(pkgCacheDir, (_, n) => n.toLowerCase().endsWith('.shader'));
    cacheFiles.sort((a, b) => {
      const aUrp = a.includes('render-pipelines') ? 0 : 1;
      const bUrp = b.includes('render-pipelines') ? 0 : 1;
      return aUrp - bUrp;
    });
    return [...baseFiles, ...cacheFiles];
  }

  private findShaderPropertyLocation(target: string): UnityStringNavigationResult | undefined {
    const propRe = new RegExp(`\\b${escapeRegex(target)}\\s*\\(`, 'm');
    for (const sf of this.collectShaderFilesWithPackageCache()) {
      try {
        const text = fs.readFileSync(sf, 'utf8');
        const m = propRe.exec(text);
        if (m) {
          const lineIdx = text.slice(0, m.index).split(/\r?\n/).length - 1;
          const lineStr = text.split(/\r?\n/)[lineIdx] ?? '';
          const col = Math.max(0, lineStr.indexOf(target));
          return {
            kind: 'location',
            location: new vscode.Location(
              vscode.Uri.file(sf),
              new vscode.Range(lineIdx, col, lineIdx, col + target.length),
            ),
          };
        }
      } catch {
        // Ignore unreadable shader
      }
    }
    return undefined;
  }

  private findInputActionLocation(target: string): UnityStringNavigationResult | undefined {
    const nameRe = new RegExp(`"name"\\s*:\\s*"(${escapeRegex(target)})"`, 'm');
    for (const iaFile of this.collectAssetAndPackageFiles('.inputactions')) {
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
            location: new vscode.Location(
              vscode.Uri.file(iaFile),
              new vscode.Range(lineIdx, col, lineIdx, col + token.length),
            ),
          };
        }
      } catch {
        // Ignore unreadable inputactions file
      }
    }
    return undefined;
  }

  private findAnimatorControllerLocation(
    target: string,
    includeStates = false,
    preferUnityEditor = true,
  ): UnityStringNavigationResult | undefined {
    const cache = this.options.getCache();
    const paramRe = new RegExp(`m_Name:\\s*["']?${escapeRegex(target)}["']?\\s*$`, 'm');
    for (const ctrl of cache.animatorControllers) {
      const hasParam = ctrl.parameters.some((p) => p.name === target);
      const hasState = includeStates && ctrl.states.includes(target);
      if (!hasParam && !hasState) continue;

      const absController = path.resolve(this.options.projectRoot, ctrl.assetPath);
      if (!fs.existsSync(absController)) continue;

      if (preferUnityEditor && isUnityEditorRunning(this.options.projectRoot)) {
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
            location: new vscode.Location(
              vscode.Uri.file(absController),
              new vscode.Range(lineIdx, col, lineIdx, col + target.length),
            ),
          };
        }
      } catch {
        // Fallback to line 0 if controller file exists
      }
      return {
        kind: 'location',
        location: new vscode.Location(vscode.Uri.file(absController), new vscode.Position(0, 0)),
      };
    }
    return undefined;
  }

  public resolveUnityStringNavigation(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): UnityStringNavigationResult | undefined {
    return this.resolveUnityStringNavigationInternal(document, position, true);
  }

  private resolveUnityStringNavigationInternal(
    document: vscode.TextDocument,
    position: vscode.Position,
    preferUnityEditor: boolean,
  ): UnityStringNavigationResult | undefined {
    const lineText = document.lineAt(position.line).text;
    const lit = findStringLiteralAtPosition(lineText, position.character);
    if (!lit || !lit.value) {
      return undefined;
    }

    const startLine = Math.max(0, position.line - 3);
    const beforeQuote = document.getText(
      new vscode.Range(new vscode.Position(startLine, 0), new vscode.Position(position.line, lit.openQuoteCol)),
    );
    const windowLines = beforeQuote.split(/\r?\n/).slice(-4).join(' ');
    const target = lit.value;

    // 1. StartCoroutine / StopCoroutine / Invoke / InvokeRepeating / CancelInvoke / IsInvoking
    if (
      /(?:StartCoroutine|StopCoroutine|Invoke|InvokeRepeating|CancelInvoke|IsInvoking)\s*\(\s*$/.test(
        windowLines,
      )
    ) {
      const localHit = findMethodLocationInSource(document.getText(), document.uri, target);
      if (localHit) return { kind: 'location', location: localHit };

      const currentDocKey = normalizePathKey(document.uri.fsPath);
      const csFiles = [
        ...walkFilesFiltered(path.join(this.options.projectRoot, 'Assets'), (_, n) => n.endsWith('.cs')),
        ...walkFilesFiltered(path.join(this.options.projectRoot, 'Packages'), (_, n) => n.endsWith('.cs')),
      ];
      for (const csFile of csFiles) {
        if (normalizePathKey(csFile) === currentDocKey) continue;
        try {
          const text = fs.readFileSync(csFile, 'utf8');
          if (!text.includes(target)) continue;
          const hit = findMethodLocationInSource(text, vscode.Uri.file(csFile), target);
          if (hit) return { kind: 'location', location: hit };
        } catch {
          // Ignore unreadable script
        }
      }
      return undefined;
    }

    // 2. SceneManager.LoadScene / LoadSceneAsync / GetSceneByName
    if (/SceneManager\.(?:LoadScene|LoadSceneAsync|GetSceneByName)\s*\(\s*$/.test(windowLines)) {
      const normalizedTarget = target.replace(/\\/g, '/');
      const cache = this.options.getCache();
      let resolvedScenePath: string | null = null;

      for (const scene of cache.buildScenes) {
        const scenePathNorm = scene.path.replace(/\\/g, '/');
        if (
          scene.name === target ||
          scenePathNorm === normalizedTarget ||
          scenePathNorm === `${normalizedTarget}.unity` ||
          scenePathNorm === `Assets/${normalizedTarget}.unity`
        ) {
          const absScene = path.resolve(this.options.projectRoot, scene.path);
          if (fs.existsSync(absScene)) {
            resolvedScenePath = absScene;
            break;
          }
        }
      }

      if (!resolvedScenePath) {
        const unityFiles = walkFilesFiltered(
          path.join(this.options.projectRoot, 'Assets'),
          (_, n) => n.endsWith('.unity'),
        );
        for (const uFile of unityFiles) {
          const rel = path.relative(this.options.projectRoot, uFile).replace(/\\/g, '/');
          const base = path.basename(uFile, '.unity');
          if (
            base === target ||
            rel === normalizedTarget ||
            rel === `${normalizedTarget}.unity` ||
            rel === `Assets/${normalizedTarget}.unity`
          ) {
            resolvedScenePath = uFile;
            break;
          }
        }
      }

      if (resolvedScenePath) {
        if (preferUnityEditor && isUnityEditorRunning(this.options.projectRoot)) {
          return {
            kind: 'unity',
            targetPath: resolvedScenePath,
            label: target,
          };
        }
        return {
          kind: 'location',
          location: new vscode.Location(vscode.Uri.file(resolvedScenePath), new vscode.Position(0, 0)),
        };
      }
      return undefined;
    }

    // 3. Shader.Find
    if (/Shader\.Find\s*\(\s*$/.test(windowLines)) {
      const shaderFiles = this.collectShaderFilesWithPackageCache();
      const escapedShader = escapeRegex(target);
      const shaderDeclRe = new RegExp(`^\\s*Shader\\s+"(${escapedShader})"`, 'm');
      for (const sf of shaderFiles) {
        try {
          const text = fs.readFileSync(sf, 'utf8');
          const m = shaderDeclRe.exec(text);
          if (m) {
            const lineIdx = text.slice(0, m.index).split(/\r?\n/).length - 1;
            const lineStr = text.split(/\r?\n/)[lineIdx] ?? '';
            const col = Math.max(0, lineStr.indexOf(`"${target}"`));
            return {
              kind: 'location',
              location: new vscode.Location(vscode.Uri.file(sf), new vscode.Position(lineIdx, col)),
            };
          }
        } catch {
          // Ignore unreadable shader
        }
      }
      return undefined;
    }

    // 4. Resources.Load / LoadAsync / LoadAll
    if (/Resources\.(?:Load|LoadAsync|LoadAll)(?:<[^>]+>)?\s*\(\s*$/.test(windowLines)) {
      const normalizedRes = target.replace(/\\/g, '/').replace(/^\/+/, '');
      const roots = [
        path.join(this.options.projectRoot, 'Assets'),
        path.join(this.options.projectRoot, 'Packages'),
      ];
      for (const rootDir of roots) {
        const allFiles = walkFilesFiltered(rootDir, (_, n) => !n.endsWith('.meta'));
        for (const f of allFiles) {
          const norm = f.replace(/\\/g, '/');
          const marker = '/Resources/';
          const markerIdx = norm.lastIndexOf(marker);
          if (markerIdx < 0) continue;
          const afterRes = norm.slice(markerIdx + marker.length);
          const ext = path.extname(afterRes);
          const withoutExt = ext ? afterRes.slice(0, -ext.length) : afterRes;
          if (withoutExt === normalizedRes || afterRes === normalizedRes) {
            if (
              preferUnityEditor &&
              /\.(?:prefab|unity|controller|asset|mat|anim|overridecontroller)$/i.test(f) &&
              isUnityEditorRunning(this.options.projectRoot)
            ) {
              return {
                kind: 'unity',
                targetPath: f,
                label: path.basename(f),
              };
            }
            return {
              kind: 'location',
              location: new vscode.Location(vscode.Uri.file(f), new vscode.Position(0, 0)),
            };
          }
        }
      }
      return undefined;
    }

    // 5. UI Toolkit .Q<T>("...") / .Query("...")
    if (/\.(?:Q|Query)(?:<[^>]+>)?\s*\(\s*(?:(?:name|className)\s*:\s*)?$/.test(windowLines)) {
      const elems = this.options.getUiToolkitElements?.() ?? [];
      const matchEl = elems.find((el) => el.name === target || el.className === target);
      if (matchEl && fs.existsSync(matchEl.assetPath)) {
        return {
          kind: 'location',
          location: new vscode.Location(vscode.Uri.file(matchEl.assetPath), new vscode.Position(matchEl.line, 0)),
        };
      }
      return undefined;
    }

    // 6. URP / Material Shader Property (unambiguous shader/material methods)
    if (
      /Shader\.(?:PropertyToID|SetGlobalFloat|SetGlobalInt|SetGlobalInteger|SetGlobalColor|SetGlobalVector|SetGlobalTexture|SetGlobalMatrix|SetGlobalBuffer)\s*\(\s*$/.test(
        windowLines,
      ) ||
      /\.(?:SetColor|GetColor|SetVector|GetVector|SetTexture|GetTexture|SetInt|GetInt|SetBuffer|HasProperty|SetMatrix|GetMatrix)\s*\(\s*$/.test(
        windowLines,
      )
    ) {
      return this.findShaderPropertyLocation(target);
    }

    // 7. New Input System FindAction / FindActionMap / .actions["..."]
    if (
      /(?:FindAction|FindActionMap|SwitchCurrentActionMap)\s*\(\s*$/.test(windowLines) ||
      /\.actions\[\s*$/.test(windowLines)
    ) {
      return this.findInputActionLocation(target);
    }

    // 8. Animator Parameter / State & shared numeric Material/Animator methods
    if (
      /Animator\.StringToHash\s*\(\s*$/.test(windowLines) ||
      /\.(?:SetBool|GetBool|SetTrigger|ResetTrigger)\s*\(\s*$/.test(windowLines)
    ) {
      return this.findAnimatorControllerLocation(
        target,
        /Animator\.StringToHash\s*\(\s*$/.test(windowLines),
        preferUnityEditor,
      );
    }

    if (/\.(?:Play|CrossFade|CrossFadeInFixedTime|IsName)\s*\(\s*$/.test(windowLines)) {
      return this.findAnimatorControllerLocation(target, true, preferUnityEditor);
    }

    const sharedNumericMethod =
      /(?:this\.)?([A-Za-z_][A-Za-z0-9_]*|GetComponent(?:InChildren|InParent)?<\s*(?:UnityEngine\.)?Animator\s*>\s*\(\s*\))\.(?:SetFloat|GetFloat|SetInteger|GetInteger)\s*\(\s*$/.exec(
        windowLines,
      );
    if (
      sharedNumericMethod ||
      /\.(?:SetFloat|GetFloat|SetInteger|GetInteger)\s*\(\s*$/.test(windowLines)
    ) {
      const receiver = sharedNumericMethod?.[1] ?? '';
      const animatorVars = extractDeclaredAnimatorVars(document.getText());
      const looksLikeAnimator =
        animatorVars.has(receiver) ||
        /(?:^_?(?:anim|animator|Animator)[A-Za-z0-9_]*$|Animator\s*>\s*\(\s*\)$)/.test(receiver);
      if (looksLikeAnimator) {
        return (
          this.findAnimatorControllerLocation(target, false, preferUnityEditor) ??
          this.findShaderPropertyLocation(target)
        );
      }
      return (
        this.findShaderPropertyLocation(target) ??
        this.findAnimatorControllerLocation(target, false, preferUnityEditor)
      );
    }

    return undefined;
  }
}

export function registerCSharpGoToDefinitionCommand(
  provider: UnityCSharpDefinitionProvider,
): vscode.Disposable {
  return vscode.commands.registerCommand('unitySense.csharpGoToDefinition', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'csharp') {
      await vscode.commands.executeCommand('editor.action.revealDefinition');
      return;
    }

    const position = editor.selection.active;
    const nav = provider.resolveUnityStringNavigation(editor.document, position);
    if (!nav) {
      await vscode.commands.executeCommand('editor.action.revealDefinition');
      return;
    }

    if (nav.kind === 'unity') {
      const openedInUnity = await provider.openUnityNavigationTarget(nav.targetPath, nav.label);
      if (openedInUnity) {
        return;
      }
      const fallbackLoc =
        (await provider.provideDefinition(editor.document, position)) ??
        new vscode.Location(vscode.Uri.file(nav.targetPath), new vscode.Position(0, 0));
      const fallbackDoc = await vscode.workspace.openTextDocument(fallbackLoc.uri);
      await vscode.window.showTextDocument(fallbackDoc, {
        selection: fallbackLoc.range,
      });
      return;
    }

    const targetDoc = await vscode.workspace.openTextDocument(nav.location.uri);
    await vscode.window.showTextDocument(targetDoc, {
      selection: nav.location.range,
    });
  });
}
