import path from 'node:path';
import * as vscode from 'vscode';
import type {
  ProjectSettingsCache,
  ShaderSymbolIndex,
} from '../contracts/index.ts';
import {
  detectApiParenOrStringContext,
  detectApiStringContext,
  extractCSharpClassMethods,
  extractDeclaredAnimatorVars,
  type AnimatorFilterKind,
  type ParsedCSharpMethod,
  type UiToolkitElementRef,
  type UnityStringContextKind,
  type UnityStringExtraSources,
} from './strings/unityStringContextParser.ts';

export {
  detectApiParenOrStringContext,
  detectApiStringContext,
  extractCSharpClassMethods,
  extractDeclaredAnimatorVars,
  type AnimatorFilterKind,
  type ParsedCSharpMethod,
  type UiToolkitElementRef,
  type UnityStringContextKind,
  type UnityStringExtraSources,
};

export class UnityStringCompletionProvider implements vscode.CompletionItemProvider {
  private readonly getCache: () => ProjectSettingsCache;
  private readonly getShaderIndex: () => Promise<ShaderSymbolIndex | null> | ShaderSymbolIndex | null;
  private extraSources?: UnityStringExtraSources;

  constructor(
    getCache: () => ProjectSettingsCache,
    getShaderIndex: () => Promise<ShaderSymbolIndex | null> | ShaderSymbolIndex | null,
    extraSources?: UnityStringExtraSources,
  ) {
    this.getCache = getCache;
    this.getShaderIndex = getShaderIndex;
    this.extraSources = extraSources;
  }

  public setExtraSources(extra: Partial<UnityStringExtraSources>): void {
    this.extraSources = { ...this.extraSources, ...extra };
  }

  public async provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): Promise<vscode.CompletionItem[] | undefined> {
    const startLine = Math.max(0, position.line - 3);
    const textBeforeCursor = document.getText(
      new vscode.Range(new vscode.Position(startLine, 0), position),
    );

    const fullDocumentText = document.getText();
    const detected = detectApiParenOrStringContext(textBeforeCursor, fullDocumentText);
    if (!detected) {
      return undefined;
    }

    const contextKind = detected.kind;
    const cache = this.getCache();
    const items: vscode.CompletionItem[] = [];

    switch (contextKind) {
      case 'tag': {
        for (const tag of cache.tags) {
          const item = new vscode.CompletionItem(tag, vscode.CompletionItemKind.EnumMember);
          item.detail = '[UnitySense] 유니티 태그 (Unity Tag)';
          item.documentation = '[UnitySense] ProjectSettings/TagManager.asset에서 불러온 프로젝트 태그입니다.';
          items.push(item);
        }
        break;
      }
      case 'layer': {
        for (const layer of cache.layers) {
          const item = new vscode.CompletionItem(layer.name, vscode.CompletionItemKind.EnumMember);
          item.detail = `[UnitySense] 유니티 레이어 ${layer.index} (Layer ${layer.index})`;
          item.documentation = '[UnitySense] ProjectSettings/TagManager.asset에 등록된 레이어입니다.';
          items.push(item);
        }
        break;
      }
      case 'sortingLayer': {
        for (const sl of cache.sortingLayers) {
          const item = new vscode.CompletionItem(sl.name, vscode.CompletionItemKind.EnumMember);
          item.detail = '[UnitySense] 정렬 레이어 (Sorting Layer)';
          item.documentation = '[UnitySense] ProjectSettings/TagManager.asset에 등록된 정렬 레이어입니다.';
          items.push(item);
        }
        break;
      }
      case 'input': {
        for (const axis of cache.inputAxes) {
          const item = new vscode.CompletionItem(axis.name, vscode.CompletionItemKind.Constant);
          item.detail = '[UnitySense] 입력 축 (Input Axis)';
          item.documentation = axis.descriptiveName
            ? `[UnitySense] ${axis.descriptiveName}`
            : '[UnitySense] ProjectSettings/InputManager.asset 입력 축입니다.';
          items.push(item);
        }
        break;
      }
      case 'inputAction': {
        const actions = this.extraSources?.getInputActions?.() ?? [];
        const seen = new Set<string>();
        for (const act of actions) {
          if (!seen.has(act.name)) {
            seen.add(act.name);
            const item = new vscode.CompletionItem(act.name, vscode.CompletionItemKind.Event);
            item.detail = `[UnitySense] InputAction (${act.actionMap} · ${act.assetName})`;
            item.documentation = `[UnitySense] '.inputactions' 에셋의 액션 '${act.actionMap}/${act.name}'입니다.`;
            items.push(item);
          }
          if (!seen.has(act.actionMap)) {
            seen.add(act.actionMap);
            const mapItem = new vscode.CompletionItem(act.actionMap, vscode.CompletionItemKind.Module);
            mapItem.detail = `[UnitySense] InputActionMap (${act.assetName})`;
            mapItem.documentation = `[UnitySense] '.inputactions' 에셋의 액션 맵입니다.`;
            items.push(mapItem);
          }
        }
        break;
      }
      case 'scene': {
        for (const scene of cache.buildScenes) {
          const item = new vscode.CompletionItem(scene.name, vscode.CompletionItemKind.File);
          item.detail = `[UnitySense] 빌드 씬 #${scene.buildIndex} (Build Index ${scene.buildIndex} · ${scene.path})`;
          item.documentation = `[UnitySense] EditorBuildSettings.asset 빌드 인덱스 ${scene.buildIndex}번 씬입니다.`;
          items.push(item);
        }
        break;
      }
      case 'resource': {
        const resPaths = this.extraSources?.getResourcePaths?.() ?? [];
        for (const rPath of resPaths) {
          const item = new vscode.CompletionItem(rPath, vscode.CompletionItemKind.File);
          item.detail = '[UnitySense] Resources 리소스 경로';
          item.documentation = `[UnitySense] Assets/.../Resources/${rPath} 에셋입니다.`;
          items.push(item);
        }
        break;
      }
      case 'shaderName': {
        const shaderIndex = await this.getShaderIndex();
        if (!shaderIndex) return [];
        for (const sName of shaderIndex.shaderNames) {
          const item = new vscode.CompletionItem(sName, vscode.CompletionItemKind.Class);
          item.detail = '[UnitySense] 유니티 셰이더 이름 (Shader.Find)';
          item.documentation = `[UnitySense] 프로젝트에 정의된 셰이더 '${sName}'입니다.`;
          items.push(item);
        }
        break;
      }
      case 'shaderKeyword': {
        const keywords = this.extraSources?.getShaderKeywords?.() ?? [];
        for (const kw of keywords) {
          const item = new vscode.CompletionItem(kw, vscode.CompletionItemKind.Constant);
          item.detail = '[UnitySense] 셰이더 키워드 (#pragma keyword)';
          item.documentation = `[UnitySense] 프로젝트 셰이더에 선언된 배리언트 키워드 '${kw}'입니다.`;
          items.push(item);
        }
        break;
      }
      case 'shaderProperty': {
        const shaderIndex = await this.getShaderIndex();
        if (!shaderIndex) return [];
        const seen = new Set<string>();
        for (const prop of shaderIndex.properties) {
          if (seen.has(prop.name)) continue;
          seen.add(prop.name);
          const item = new vscode.CompletionItem(prop.name, vscode.CompletionItemKind.Property);
          const shaderLabel = prop.shaderName ?? path.basename(prop.shaderFile);
          item.detail = `[UnitySense] 셰이더 프로퍼티 (${prop.type} in ${shaderLabel})`;
          item.documentation = `[UnitySense] 셰이더 '${shaderLabel}'에 선언된 ${prop.type} 프로퍼티입니다.`;
          items.push(item);
        }
        break;
      }
      case 'animator': {
        const subFilter = detected.animatorSubKind;
        const primaryItems: vscode.CompletionItem[] = [];
        const secondaryItems: vscode.CompletionItem[] = [];
        for (const ctrl of cache.animatorControllers) {
          const ctrlName = path.basename(ctrl.assetPath, path.extname(ctrl.assetPath));
          if (subFilter !== 'State') {
            for (const param of ctrl.parameters) {
              if (subFilter && param.type !== subFilter) continue;
              const item = new vscode.CompletionItem(param.name, vscode.CompletionItemKind.Variable);
              item.detail = `[UnitySense] 애니메이터 파라미터 (${param.type} · ${ctrlName})`;
              item.documentation = `[UnitySense] '${ctrl.assetPath}' 컨트롤러의 파라미터입니다.`;
              item.sortText = `0_${param.name}`;
              primaryItems.push(item);
            }
          }
          if (!subFilter || subFilter === 'State') {
            for (const state of ctrl.states) {
              const item = new vscode.CompletionItem(state, vscode.CompletionItemKind.Enum);
              item.detail = `[UnitySense] 애니메이터 상태 (State · ${ctrlName})`;
              item.documentation = `[UnitySense] '${ctrl.assetPath}' 컨트롤러의 스테이트입니다.`;
              item.sortText = `0_${state}`;
              primaryItems.push(item);
            }
          } else {
            for (const state of ctrl.states) {
              const item = new vscode.CompletionItem(state, vscode.CompletionItemKind.Enum);
              item.detail = `[UnitySense] 애니메이터 상태 (State · ${ctrlName})`;
              item.documentation = `[UnitySense] '${ctrl.assetPath}' 컨트롤러의 스테이트입니다.`;
              item.sortText = `2_${state}`;
              secondaryItems.push(item);
            }
          }
        }
        items.push(...primaryItems, ...secondaryItems);
        break;
      }
      case 'coroutine':
      case 'invoke': {
        const methods = extractCSharpClassMethods(fullDocumentText);
        for (const method of methods) {
          const isCoroutine = method.returnType.includes('IEnumerator');
          if (contextKind === 'coroutine' && !isCoroutine) {
            continue;
          }
          const item = new vscode.CompletionItem(method.name, vscode.CompletionItemKind.Method);
          item.detail = `[UnitySense] ${method.className} 메서드 (${method.returnType})`;
          item.documentation = `[UnitySense] ${method.className} 클래스에 선언된 메서드입니다.`;
          item.sortText = isCoroutine ? `0_${method.name}` : `1_${method.name}`;
          items.push(item);
        }
        break;
      }
      case 'uiElement': {
        const uiElems = this.extraSources?.getUiToolkitElements?.() ?? [];
        const seenNames = new Set<string>();
        const seenClasses = new Set<string>();
        for (const el of uiElems) {
          if (/[\\/](?:Library[\\/])?PackageCache[\\/]/i.test(el.assetPath)) continue;
          const assetName = path.basename(el.assetPath);
          const prio = el.assetPath.toLowerCase().endsWith('.uxml') ? '0' : '1';
          if (el.name && !seenNames.has(el.name)) {
            seenNames.add(el.name);
            const item = new vscode.CompletionItem(el.name, vscode.CompletionItemKind.Field);
            item.detail = `[UnitySense] UI Toolkit 요소 이름 (${assetName})`;
            item.documentation = `[UnitySense] ${el.assetPath}:${el.line + 1}에 선언된 name="${el.name}" 요소입니다.`;
            item.sortText = `${prio}_name_${el.name}`;
            items.push(item);
          }
          if (el.className && !seenClasses.has(el.className)) {
            seenClasses.add(el.className);
            const item = new vscode.CompletionItem(el.className, vscode.CompletionItemKind.Class);
            item.detail = `[UnitySense] UI Toolkit USS 클래스 (${assetName})`;
            item.documentation = `[UnitySense] ${el.assetPath}:${el.line + 1}에 정의된 USS 클래스 '.${el.className}'입니다.`;
            item.sortText = `${prio}_class_${el.className}`;
            items.push(item);
          }
        }
        break;
      }
    }

    let replaceRange: vscode.Range | undefined;
    let hasClosingQuote = true;
    const fullLineText = document.lineAt(position.line).text;
    if (detected.insideQuotes) {
      const lastNewline = textBeforeCursor.lastIndexOf('\n');
      const lineStartOffset = lastNewline >= 0 ? lastNewline + 1 : 0;
      const isVerbatim = textBeforeCursor[detected.quoteStartIdx] === '@';
      const openQuoteOffsetInSnippet = isVerbatim
        ? detected.quoteStartIdx + 1
        : detected.quoteStartIdx;
      const openQuoteCol =
        openQuoteOffsetInSnippet >= lineStartOffset
          ? openQuoteOffsetInSnippet - lineStartOffset
          : -1;
      let closingOffset = -1;
      const afterCursor = fullLineText.slice(position.character);
      for (let k = 0; k < afterCursor.length; k++) {
        if (isVerbatim) {
          if (afterCursor[k] === '"' && afterCursor[k + 1] === '"') {
            k++;
            continue;
          }
        } else if (afterCursor[k] === '\\') {
          k++;
          continue;
        }
        if (afterCursor[k] === '"') {
          closingOffset = k;
          break;
        }
      }
      hasClosingQuote = closingOffset >= 0;
      const startCol = openQuoteCol >= 0 ? openQuoteCol + 1 : 0;
      const endCol = hasClosingQuote ? position.character + closingOffset : position.character;
      replaceRange = new vscode.Range(
        new vscode.Position(position.line, startCol),
        new vscode.Position(position.line, endCol),
      );
    } else if (detected.partialIdent) {
      const trailingIdent = /^[A-Za-z0-9_]*/.exec(fullLineText.slice(position.character))?.[0] ?? '';
      replaceRange = new vscode.Range(
        new vscode.Position(position.line, position.character - detected.partialIdent.length),
        new vscode.Position(position.line, position.character + trailingIdent.length),
      );
    }

    const partialLower = detected.partialIdent.toLowerCase();
    const firstMatchingIdx =
      partialLower.length > 0
        ? items.findIndex((candidate) => String(candidate.label).toLowerCase().includes(partialLower))
        : 0;

    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      const labelStr = String(item.label);
      const matchesPartial =
        partialLower.length === 0 || labelStr.toLowerCase().includes(partialLower);
      if (!detected.insideQuotes) {
        item.insertText = `"${labelStr}"`;
        item.filterText =
          detected.partialIdent && matchesPartial
            ? `${detected.partialIdent} "${labelStr}" ${labelStr}`
            : `"${labelStr}" ${labelStr}`;
      } else if (!hasClosingQuote) {
        item.insertText = `${labelStr}"`;
        item.filterText = labelStr;
      }
      if (replaceRange) {
        item.range = replaceRange;
      }
      item.sortText = item.sortText
        ? `\u0000_${item.sortText}`
        : `\u0000_${String(idx).padStart(3, '0')}_${labelStr}`;
      (item as vscode.CompletionItem & { preselect?: boolean }).preselect =
        idx === firstMatchingIdx;
    }

    return items;
  }
}
