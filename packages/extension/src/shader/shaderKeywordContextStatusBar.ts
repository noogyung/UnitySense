import * as vscode from 'vscode';
import { isShaderFilePath, SHADER_LANGUAGE_IDS } from '../../../unity-core/src/vfs/virtualPathResolver.ts';
import {
  extractPreprocessorDirectiveKeywordsAtPosition,
  type PreprocessorKeywordContext,
} from './keywords/shaderDirectiveContext.ts';
import {
  analyzeShaderVariants,
  evaluateInactivePreprocessorRanges,
  parsePragmaDirectiveLine,
  type AnalyzeShaderVariantsOptions,
  type InactivePreprocessorRange,
  type PragmaDirectiveInfo,
  type ResolveIncludeTextFn,
  type ResolveIncludeTextResult,
  type ShaderBlockVariantSummary,
  type ShaderVariantAnalysis,
} from './keywords/shaderKeywordParser.ts';
import { ShaderKeywordDecorator } from './keywords/shaderKeywordDecorator.ts';
import {
  buildPreprocessorKeywordCompletionDescriptors,
  buildShaderKeywordQuickPickOptions,
  formatShaderKeywordStatusSummary,
  ShaderKeywordStateStore,
} from './keywords/shaderKeywordState.ts';

export {
  analyzeShaderVariants,
  evaluateInactivePreprocessorRanges,
  extractPreprocessorDirectiveKeywordsAtPosition,
  parsePragmaDirectiveLine,
  type AnalyzeShaderVariantsOptions,
  type InactivePreprocessorRange,
  type PragmaDirectiveInfo,
  type PreprocessorKeywordContext,
  type ResolveIncludeTextFn,
  type ResolveIncludeTextResult,
  type ShaderBlockVariantSummary,
  type ShaderVariantAnalysis,
};

export type DocResolveIncludeTextFn = (
  docUri: vscode.Uri,
  includePath: string,
  fromUri?: string,
) => ResolveIncludeTextResult;

const SHADER_LANG_IDS = new Set<string>(SHADER_LANGUAGE_IDS);

export function isShaderDocument(doc: vscode.TextDocument | undefined): boolean {
  if (!doc) return false;
  if (SHADER_LANG_IDS.has(doc.languageId)) return true;
  return isShaderFilePath(doc.fileName);
}

export class ShaderVariantCodeLensProvider implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeCodeLenses: vscode.Event<void> = this.onDidChangeEmitter.event;
  private readonly resolveIncludeText?: DocResolveIncludeTextFn;

  constructor(options?: {
    resolveIncludeText?: DocResolveIncludeTextFn;
  }) {
    this.resolveIncludeText = options?.resolveIncludeText;
  }

  public refresh(): void {
    this.onDidChangeEmitter.fire();
  }

  public provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const getConfig = (vscode.workspace as unknown as {
      getConfiguration?: (section?: string) => { get: <T>(key: string, def: T) => T };
    }).getConfiguration;
    const enabled =
      typeof getConfig === 'function' ? getConfig('unitySense')?.get<boolean>('codeLens.enabled', true) ?? true : true;
    if (!enabled || !isShaderDocument(document)) {
      return [];
    }

    const analysis = analyzeShaderVariants(
      document.getText(),
      this.resolveIncludeText
        ? { resolveIncludeText: (incPath, fromUri) => this.resolveIncludeText!(document.uri, incPath, fromUri) }
        : undefined,
    );
    if (analysis.blocks.length === 0) {
      return [];
    }

    return analysis.blocks.map((blk) => {
      const warning = blk.variantCount > 128 ? ' (배리언트 과다 주의!)' : '';
      return new vscode.CodeLens(new vscode.Range(blk.anchorLine, 0, blk.anchorLine, 0), {
        title: `$(layers) [UnitySense] 셰이더 배리언트 ${blk.variantCount}개${warning}`,
        command: 'unitySense.switchShaderKeywords',
        tooltip: '[UnitySense] 클릭하여 활성 셰이더 전처리기 키워드 컨텍스트를 전환합니다',
      });
    });
  }

  public dispose(): void {
    this.onDidChangeEmitter.dispose();
  }
}

export interface ShaderKeywordStatusBarOptions {
  onKeywordsChanged?: (uri: vscode.Uri | undefined, keywords: string[]) => void | Promise<void>;
  getDefinedMacros?: (uri: vscode.Uri) => ReadonlySet<string> | undefined;
  resolveIncludeText?: DocResolveIncludeTextFn;
}

export class ShaderKeywordContextStatusBar implements vscode.Disposable {
  private readonly statusBarItem: vscode.StatusBarItem;
  private readonly decorator = new ShaderKeywordDecorator();
  private readonly stateStore = new ShaderKeywordStateStore();
  private readonly onKeywordsChanged?: (
    uri: vscode.Uri | undefined,
    keywords: string[],
  ) => void | Promise<void>;
  private readonly getDefinedMacros?: (uri: vscode.Uri) => ReadonlySet<string> | undefined;
  private readonly resolveIncludeText?: DocResolveIncludeTextFn;
  private readonly disposables: vscode.Disposable[] = [];
  private changeDebounceTimer?: ReturnType<typeof setTimeout>;

  constructor(options: ShaderKeywordStatusBarOptions = {}) {
    this.onKeywordsChanged = options.onKeywordsChanged;
    this.getDefinedMacros = options.getDefinedMacros;
    this.resolveIncludeText = options.resolveIncludeText;
    this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.statusBarItem.command = 'unitySense.switchShaderKeywords';

    this.disposables.push(
      this.decorator,
      this.statusBarItem,
      vscode.commands.registerCommand('unitySense.switchShaderKeywords', (explicitKeywords?: unknown) =>
        this.switchKeywordsCommand(Array.isArray(explicitKeywords) ? (explicitKeywords as string[]) : undefined),
      ),
      vscode.commands.registerCommand(
        'unitySense.toggleShaderKeyword',
        (uri?: unknown, keyword?: unknown, enabled?: unknown) => {
          const targetUri =
            uri && typeof uri === 'object' && 'scheme' in uri ? (uri as vscode.Uri) : undefined;
          if (typeof keyword === 'string' && keyword.length > 0) {
            return this.setKeywordState(
              targetUri,
              keyword,
              typeof enabled === 'boolean' ? enabled : undefined,
            );
          }
          const editor = vscode.window.activeTextEditor;
          if (editor && isShaderDocument(editor.document)) {
            const ctx = extractPreprocessorDirectiveKeywordsAtPosition(
              editor.document.getText(),
              editor.selection.active,
            );
            if (ctx.isPreprocessorKeywordLine && ctx.keywords.length > 0) {
              return this.setKeywordState(targetUri ?? editor.document.uri, ctx.keywords[0]);
            }
          }
          return this.switchKeywordsCommand();
        },
      ),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        this.updateForDocument(editor?.document);
        this.applyInactiveDecorations(editor);
        if (editor && isShaderDocument(editor.document)) {
          void this.onKeywordsChanged?.(
            editor.document.uri,
            this.getActiveKeywords(editor.document.uri),
          );
        }
      }),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (vscode.window.activeTextEditor?.document.uri.toString() === e.document.uri.toString()) {
          if (this.changeDebounceTimer) {
            clearTimeout(this.changeDebounceTimer);
          }
          this.changeDebounceTimer = setTimeout(() => {
            this.changeDebounceTimer = undefined;
            const activeEditor = vscode.window.activeTextEditor;
            if (activeEditor?.document.uri.toString() === e.document.uri.toString()) {
              this.updateForDocument(activeEditor.document);
              this.applyInactiveDecorations(activeEditor);
            }
          }, 200);
        }
      }),
      ...(typeof vscode.workspace.onDidCloseTextDocument === 'function'
        ? [
            vscode.workspace.onDidCloseTextDocument((doc) => {
              this.stateStore.deleteUri(doc.uri.toString());
            }),
          ]
        : []),
    );

    this.updateForDocument(vscode.window.activeTextEditor?.document);
    this.applyInactiveDecorations(vscode.window.activeTextEditor);
  }

  public applyInactiveDecorations(editor: vscode.TextEditor | undefined): void {
    const isShader = Boolean(editor && isShaderDocument(editor.document));
    const active = editor ? this.getActiveKeywords(editor.document.uri) : [];
    const crossMacros = editor ? this.getDefinedMacros?.(editor.document.uri) : undefined;
    this.decorator.applyInactiveDecorations(editor, isShader, active, crossMacros);
  }

  public getStatusBarItem(): vscode.StatusBarItem {
    return this.statusBarItem;
  }

  public getActiveKeywords(uri?: vscode.Uri): string[] {
    return this.stateStore.getActiveKeywords(uri?.toString());
  }

  public async setKeywordState(
    uri: vscode.Uri | undefined,
    keyword: string,
    enabled?: boolean,
  ): Promise<string[]> {
    const targetUri = uri ?? vscode.window.activeTextEditor?.document.uri;
    const next = this.stateStore.toggleKeyword(targetUri?.toString(), keyword, enabled);
    return this.applyUpdatedKeywords(targetUri, next);
  }

  public async setActiveKeywords(uri: vscode.Uri | undefined, keywords: string[]): Promise<string[]> {
    const cleaned = this.stateStore.setActiveKeywords(uri?.toString(), keywords);
    return this.applyUpdatedKeywords(uri, cleaned);
  }

  private async applyUpdatedKeywords(uri: vscode.Uri | undefined, cleaned: string[]): Promise<string[]> {
    const activeEditor = vscode.window.activeTextEditor;
    if (activeEditor && (!uri || activeEditor.document.uri.toString() === uri.toString())) {
      this.updateForDocument(activeEditor.document, cleaned);
      this.applyInactiveDecorations(activeEditor);
    }
    if (this.onKeywordsChanged) {
      await this.onKeywordsChanged(uri, cleaned);
    }
    return cleaned;
  }

  private analyzeDocVariants(doc: vscode.TextDocument): ShaderVariantAnalysis {
    return analyzeShaderVariants(
      doc.getText(),
      this.resolveIncludeText
        ? { resolveIncludeText: (incPath, fromUri) => this.resolveIncludeText!(doc.uri, incPath, fromUri) }
        : undefined,
    );
  }

  public updateForDocument(doc: vscode.TextDocument | undefined, overrideKeywords?: string[]): void {
    if (!isShaderDocument(doc)) {
      this.statusBarItem.hide();
      return;
    }

    const active = overrideKeywords ?? this.getActiveKeywords(doc!.uri);
    const analysis = this.analyzeDocVariants(doc!);
    const summary = formatShaderKeywordStatusSummary(active, analysis);
    this.statusBarItem.text = summary.text;
    this.statusBarItem.tooltip = summary.tooltip;
    this.statusBarItem.show();
  }

  private async switchKeywordsCommand(explicitKeywords?: string[]): Promise<string[]> {
    const doc = vscode.window.activeTextEditor?.document;
    const uri = doc?.uri;
    if (explicitKeywords) {
      return this.setActiveKeywords(uri, explicitKeywords);
    }

    const analysis = doc ? this.analyzeDocVariants(doc) : { allKeywords: [], blocks: [], totalVariants: 0 };
    if (analysis.allKeywords.length === 0) {
      await vscode.window.showInformationMessage(
        '[UnitySense] 현재 셰이더에서 multi_compile 또는 shader_feature 키워드를 찾지 못했습니다.',
      );
      return [];
    }

    const items: vscode.QuickPickItem[] = buildShaderKeywordQuickPickOptions(
      analysis.allKeywords,
      this.getActiveKeywords(uri),
    );

    const picked = await vscode.window.showQuickPick(items, {
      canPickMany: true,
      placeHolder: '[UnitySense] HLSL 전처리기 컨텍스트에 활성화할 셰이더 키워드를 선택하세요',
    });

    if (!picked) {
      return this.getActiveKeywords(uri);
    }

    const pickedArray = Array.isArray(picked) ? picked : [picked];
    const nextKeywords = pickedArray.map((item) => item.label);
    return this.setActiveKeywords(uri, nextKeywords);
  }

  public dispose(): void {
    if (this.changeDebounceTimer) {
      clearTimeout(this.changeDebounceTimer);
      this.changeDebounceTimer = undefined;
    }
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }
}

export function buildShaderPreprocessorKeywordCompletions(
  document: vscode.TextDocument,
  position: vscode.Position,
  statusBar: ShaderKeywordContextStatusBar,
): vscode.CompletionItem[] | null {
  const ctx = extractPreprocessorDirectiveKeywordsAtPosition(document.getText(), position);
  if (!ctx.isPreprocessorKeywordLine || ctx.keywords.length === 0) {
    return null;
  }

  const descriptors = buildPreprocessorKeywordCompletionDescriptors(
    ctx,
    statusBar.getActiveKeywords(document.uri),
  );
  const replaceRange = new vscode.Range(
    position.line,
    ctx.wordToken.startCol,
    position.line,
    ctx.wordToken.endCol,
  );

  return descriptors.map((desc) => {
    const item = new vscode.CompletionItem(
      desc.label,
      desc.isToggle ? vscode.CompletionItemKind.Event : vscode.CompletionItemKind.Keyword,
    );
    item.detail = desc.detail;
    item.documentation = new vscode.MarkdownString(desc.documentationMarkdown);
    item.range = replaceRange;
    item.insertText = desc.insertText;
    item.filterText = desc.filterText;
    item.sortText = desc.sortText;
    item.preselect = desc.preselect;
    item.command = {
      command: 'unitySense.toggleShaderKeyword',
      title: '[UnitySense] 셰이더 키워드 On/Off 전환',
      arguments: [document.uri, desc.keyword, desc.targetState],
    };
    return item;
  });
}
