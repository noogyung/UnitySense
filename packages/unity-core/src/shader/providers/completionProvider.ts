import type { CompletionItem, Position } from './lspTypes.ts';
import type { IncludeDependencyGraph } from '../indexer/hlslIncludeGraph.ts';
import { detectShaderLabContext } from '../parser/shaderLabContext.ts';
import {
  applyMidWordReplacementEdits,
  provideDirectiveCompletions,
  provideGeneralHlslCompletions,
  provideIncludePathCompletions,
  provideMemberChainCompletions,
  providePragmaEntryCompletions,
} from './hlslCompletionHelper.ts';
import { provideShaderLabCompletions } from './shaderLabCompletionHelper.ts';

export {
  computeShaderAutoIncludeEdit,
  detectActiveRenderPipeline,
  resolveAutoIncludePath,
  type ActiveRenderPipeline,
} from './hlslAutoIncludeHelper.ts';

export class ShaderCompletionProvider {
  private readonly graph: IncludeDependencyGraph;

  constructor(graph: IncludeDependencyGraph) {
    this.graph = graph;
  }

  public provideCompletionItems(
    documentUri: string,
    position: Position,
    documentText: string,
  ): CompletionItem[] {
    this.graph.setOpenDocumentContent(documentUri, documentText);
    const filePath = this.graph.normalizeFilePath(documentUri);
    const lines = documentText.split(/\r?\n/);
    const currentLineText = lines[position.line] ?? '';
    const linePrefix = currentLineText.slice(0, position.character);
    const lineSuffix = currentLineText.slice(position.character);

    const finalize = (items: CompletionItem[]): CompletionItem[] => {
      applyMidWordReplacementEdits(items, currentLineText, linePrefix, position);
      return items;
    };

    const directiveItems = provideDirectiveCompletions(linePrefix, lineSuffix);
    if (directiveItems) return finalize(directiveItems);

    const pragmaItems = providePragmaEntryCompletions(this.graph, filePath, position.line, linePrefix);
    if (pragmaItems) return finalize(pragmaItems);

    const includeItems = provideIncludePathCompletions(this.graph, filePath, linePrefix);
    if (includeItems) return finalize(includeItems);

    const memberItems = provideMemberChainCompletions(this.graph, filePath, position.line, linePrefix);
    if (memberItems) return finalize(memberItems);

    const shaderLabCtx = detectShaderLabContext(documentText, position.line, position.character, filePath);
    if (shaderLabCtx !== 'hlsl') {
      const shaderLabItems = provideShaderLabCompletions(shaderLabCtx, linePrefix, lineSuffix);
      if (shaderLabItems) return finalize(shaderLabItems);
    }

    const items = provideGeneralHlslCompletions(
      this.graph,
      filePath,
      position,
      documentText,
      linePrefix,
      lineSuffix,
    );
    return finalize(items);
  }
}
