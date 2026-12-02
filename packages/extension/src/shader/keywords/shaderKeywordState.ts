import type { PreprocessorKeywordContext } from './shaderDirectiveContext.ts';
import type { ShaderVariantAnalysis } from './shaderKeywordParser.ts';

export interface ShaderKeywordStatusSummary {
  text: string;
  tooltip: string;
}

export interface ShaderKeywordQuickPickOption {
  label: string;
  picked: boolean;
  description?: string;
}

export interface ShaderKeywordCompletionDescriptor {
  label: string;
  isToggle: boolean;
  detail: string;
  documentationMarkdown: string;
  insertText: string;
  filterText: string;
  sortText: string;
  preselect: boolean;
  keyword: string;
  targetState: boolean;
}

/**
 * Pure state container for per-URI active shader keywords.
 */
export class ShaderKeywordStateStore {
  private readonly keywordsByUri = new Map<string, string[]>();

  public getActiveKeywords(uriKey?: string): string[] {
    if (!uriKey) return [];
    return [...(this.keywordsByUri.get(uriKey) ?? [])];
  }

  public setActiveKeywords(uriKey: string | undefined, keywords: readonly string[]): string[] {
    const cleaned = Array.from(new Set(keywords.map((k) => k.trim()).filter(Boolean)));
    if (uriKey) {
      this.keywordsByUri.set(uriKey, cleaned);
    }
    return cleaned;
  }

  public toggleKeyword(uriKey: string | undefined, keyword: string, enabled?: boolean): string[] {
    const trimmed = keyword.trim();
    if (!trimmed) {
      return this.getActiveKeywords(uriKey);
    }
    const current = new Set(this.getActiveKeywords(uriKey));
    const nextState = enabled !== undefined ? enabled : !current.has(trimmed);
    if (nextState) {
      current.add(trimmed);
    } else {
      current.delete(trimmed);
    }
    return this.setActiveKeywords(uriKey, Array.from(current));
  }

  public deleteUri(uriKey: string): void {
    this.keywordsByUri.delete(uriKey);
  }
}

/**
 * Format StatusBar text and tooltip for active shader keywords and variant analysis.
 */
export function formatShaderKeywordStatusSummary(
  activeKeywords: readonly string[],
  analysis: ShaderVariantAnalysis,
): ShaderKeywordStatusSummary {
  const label = activeKeywords.length > 0 ? activeKeywords.join(', ') : '(기본값)';
  const text = `$(symbol-keyword) [UnitySense] 셰이더 키워드: ${label}`;
  const tooltip = `[UnitySense] 전체 배리언트 ${analysis.totalVariants}개 | 사용 가능 키워드: ${
    analysis.allKeywords.length > 0 ? analysis.allKeywords.join(', ') : '없음'
  }`;
  return { text, tooltip };
}

/**
 * Build QuickPick item descriptors for shader keyword selection.
 */
export function buildShaderKeywordQuickPickOptions(
  allKeywords: readonly string[],
  activeKeywords: readonly string[],
): ShaderKeywordQuickPickOption[] {
  const current = new Set(activeKeywords);
  return allKeywords.map((kw) => ({
    label: kw,
    picked: current.has(kw),
    description: current.has(kw) ? '활성화됨' : undefined,
  }));
}

/**
 * Build pure completion descriptors for toggling/keeping preprocessor keywords at cursor.
 */
export function buildPreprocessorKeywordCompletionDescriptors(
  ctx: PreprocessorKeywordContext,
  activeKeywords: readonly string[],
): ShaderKeywordCompletionDescriptor[] {
  const activeSet = new Set(activeKeywords);
  const descriptors: ShaderKeywordCompletionDescriptor[] = [];

  for (let idx = 0; idx < ctx.keywords.length; idx++) {
    const kw = ctx.keywords[idx];
    const isActive = activeSet.has(kw);
    const filterText = ctx.wordToken.text ? `${ctx.wordToken.text} ${kw} ON OFF` : `${kw} ON OFF`;

    const targetState = !isActive;
    const stateTag = targetState ? 'ON' : 'OFF';
    const currentTag = isActive ? 'ON' : 'OFF';
    descriptors.push({
      label: `[${stateTag}] ${kw} — 셰이더 키워드 ${targetState ? '켜기' : '끄기'} (현재: ${currentTag})`,
      isToggle: true,
      detail: `[UnitySense] ${kw}: ${currentTag} -> ${stateTag} 전환`,
      documentationMarkdown: `[UnitySense] 선택 시 텍스트 변경 없이 **\`${kw}\`** 전처리기 키워드를 **${stateTag}** 상태로 전환합니다.`,
      insertText: ctx.wordToken.text,
      filterText,
      sortText: `\u0000_${String(idx * 2).padStart(2, '0')}_${kw}`,
      preselect: idx === 0,
      keyword: kw,
      targetState,
    });

    const sameTag = isActive ? 'ON' : 'OFF';
    descriptors.push({
      label: `[${sameTag}] ${kw} — 셰이더 키워드 ${isActive ? '켜기' : '끄기'} (현재: ${sameTag} 유지)`,
      isToggle: false,
      detail: `[UnitySense] ${kw}: ${sameTag} 상태 유지`,
      documentationMarkdown: `[UnitySense] 현재 **\`${kw}\`** 키워드 상태를 **${sameTag}**로 명시적으로 설정합니다.`,
      insertText: ctx.wordToken.text,
      filterText,
      sortText: `\u0000_${String(idx * 2 + 1).padStart(2, '0')}_${kw}`,
      preselect: false,
      keyword: kw,
      targetState: isActive,
    });
  }

  return descriptors;
}
