import * as vscode from 'vscode';
import { normalizePathKey } from '../../../unity-core/src/vfs/virtualPathResolver.ts';
import type { ProjectSettingsCache } from '../contracts/index.ts';
import { openAssetInUnityEditor } from '../editor/unityEditorIntegration.ts';
import {
  collectCSharpProjectDefines,
  isLineInInactiveCSharpBranch,
} from '../editor/csharpPreprocessorDecorator.ts';
import {
  buildActiveBranchOccurrencePattern,
  CSHARP_KEYWORDS,
  extractReceiverBeforeWord,
  findActiveBranchOccurrenceInText,
  findSameFileDeclaration,
  findWorkspaceActiveBranchOccurrenceFile,
  findWorkspaceCSharpDeclaration,
  getWordSpanAt,
  type PureFileLocation,
  type PureLineSpan,
} from './csharp/csharpInactiveSymbolParser.ts';
import {
  findPreprocessorDefineInLines,
  findPreprocessorDefineInProject,
  findStringLiteralAtPosition,
  type PureUnityStringNavigationResult,
} from './csharp/csharpDefineNavigationParser.ts';
import { resolveUnityStringNavigationPure } from './csharp/unityStringNavigationResolver.ts';
import type { UiToolkitElementRef } from './strings/unityStringContextParser.ts';

export interface UnityCSharpDefinitionOptions {
  projectRoot: string;
  getCache: () => ProjectSettingsCache;
  getUiToolkitElements?: () => readonly UiToolkitElementRef[];
  openInUnityEditor?: (projectRoot: string, assetPath: string) => Promise<boolean>;
}

export type UnityStringNavigationResult =
  | { kind: 'unity'; targetPath: string; label: string }
  | { kind: 'location'; location: vscode.Location };

function toVscodeLocation(uri: vscode.Uri, span: PureLineSpan): vscode.Location {
  return new vscode.Location(uri, new vscode.Range(span.line, span.col, span.line, span.col + span.length));
}

function fileLocationToVscodeLocation(loc: PureFileLocation): vscode.Location {
  return toVscodeLocation(vscode.Uri.file(loc.filePath), loc);
}

function toVscodeNavigationResult(
  result: PureUnityStringNavigationResult | undefined,
): UnityStringNavigationResult | undefined {
  if (!result) return undefined;
  if (result.kind === 'unity') return result;
  return { kind: 'location', location: fileLocationToVscodeLocation(result.location) };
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
    const sameFileSpan = findSameFileDeclaration(text, wordSpan.word, receiver);
    if (sameFileSpan) {
      return toVscodeLocation(document.uri, sameFileSpan);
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

    const lines: string[] = [];
    for (let i = 0; i < document.lineCount; i++) {
      lines.push(document.lineAt(i).text);
    }
    const localHit = findPreprocessorDefineInLines(lines, wordSpan.word);
    if (localHit) {
      return toVscodeLocation(document.uri, localHit);
    }

    const projectHit = findPreprocessorDefineInProject(this.options.projectRoot, wordSpan.word);
    return projectHit ? fileLocationToVscodeLocation(projectHit) : undefined;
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

    const pattern = buildActiveBranchOccurrencePattern(word, receiver);
    for (const doc of docs) {
      const rawText = doc.getText();
      const projectDefines = collectCSharpProjectDefines(this.options.projectRoot, doc.fileName);
      const hit = findActiveBranchOccurrenceInText(rawText, projectDefines, pattern);
      if (hit) {
        return { uri: doc.uri, position: new vscode.Position(hit.line, hit.col) };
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
    const hit = findWorkspaceActiveBranchOccurrenceFile(
      this.options.projectRoot,
      currentNorm,
      openSet,
      word,
      receiver,
    );
    if (!hit) return undefined;

    try {
      const targetDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(hit.filePath));
      return { uri: targetDoc.uri, position: new vscode.Position(hit.line, hit.col) };
    } catch {
      return undefined;
    }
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

    const wsHit = findWorkspaceCSharpDeclaration(this.options.projectRoot, word, receiver);
    return wsHit ? fileLocationToVscodeLocation(wsHit) : undefined;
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

    return toVscodeNavigationResult(
      resolveUnityStringNavigationPure({
        projectRoot: this.options.projectRoot,
        documentFilePath: document.uri.fsPath,
        beforeQuote,
        target: lit.value,
        getDocumentText: () => document.getText(),
        getCache: this.options.getCache,
        getUiToolkitElements: this.options.getUiToolkitElements,
        preferUnityEditor,
      }),
    );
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
      const lineText = editor.document.lineAt(position.line).text;
      if (findStringLiteralAtPosition(lineText, position.character)) {
        return;
      }
      await vscode.commands.executeCommand('editor.action.revealDefinition');
      return;
    }

    if (nav.kind === 'unity') {
      const openedInUnity = await provider.openUnityNavigationTarget(nav.targetPath, nav.label);
      if (openedInUnity) {
        return;
      }
      void vscode.window.showWarningMessage(
        `[UnitySense] 실행 중인 Unity Editor와 통신할 수 없어 에셋 '${nav.label}'을(를) 로컬 파일로 엽니다. Unity Editor의 Visual Studio Editor 패키지 활성 상태를 확인해 주세요.`,
      );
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
