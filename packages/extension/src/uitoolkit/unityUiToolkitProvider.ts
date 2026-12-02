import path from 'node:path';
import * as vscode from 'vscode';
import type { UiToolkitElementRef } from '../completion/unityStringCompletionProvider.ts';
import {
  collectUiToolkitElements,
  computeUssBraceDepth,
  extractTokenAtPosition,
  findUssSelectorHit,
  isInsideUnclosedBlockComment,
  rankUiToolkitElements,
  resolveUxmlSrcPath,
  UNITY_USS_PROPERTIES,
  UNITY_USS_PSEUDO_STATES,
} from './uiToolkitCatalog.ts';

export { collectUiToolkitElements };

export class UnityUssCompletionProvider implements vscode.CompletionItemProvider {
  private readonly getElements: () => readonly UiToolkitElementRef[];

  constructor(getElements: () => readonly UiToolkitElementRef[]) {
    this.getElements = getElements;
  }

  public provideCompletionItems(
    doc: vscode.TextDocument,
    position: vscode.Position,
  ): vscode.CompletionItem[] | undefined {
    const fileName = doc.fileName || doc.uri.fsPath || '';
    if (doc.languageId !== 'uss' && !fileName.toLowerCase().endsWith('.uss')) return undefined;
    const lineText = doc.lineAt(position.line).text;
    const lineBefore = lineText.slice(0, position.character);
    const lineAfter = lineText.slice(position.character);

    const textBefore = doc.getText(new vscode.Range(new vscode.Position(0, 0), position));
    if (isInsideUnclosedBlockComment(textBefore)) return undefined;
    const braceDepth = computeUssBraceDepth(textBefore);

    if (/^\s*@(?:import|charset|namespace)\b/i.test(lineBefore)) {
      return undefined;
    }

    // 1. Pseudo-states after `:` at selector level (outside declaration `{}`)
    const pseudoMatch = /:([A-Za-z-]*)$/.exec(lineBefore);
    if (braceDepth === 0 && pseudoMatch && !lineBefore.includes(';')) {
      const trailingLen = /^[A-Za-z-]*/.exec(lineAfter)?.[0].length ?? 0;
      const pseudoRange = new vscode.Range(
        new vscode.Position(position.line, position.character - pseudoMatch[1].length),
        new vscode.Position(position.line, position.character + trailingLen),
      );
      return UNITY_USS_PSEUDO_STATES.map((state) => {
        const item = new vscode.CompletionItem(state, vscode.CompletionItemKind.EnumMember);
        item.detail = '[UnitySense] UI Toolkit USS 의사 상태 (Pseudo-state)';
        item.documentation = `[UnitySense] ':${state}' 상태 선택자입니다.`;
        item.range = pseudoRange;
        return item;
      });
    }

    // 2. Class `.` or `#` ID selectors from UXML at selector level
    const selectorMatch = /(?:^|[\s>,])([.#])([A-Za-z0-9_-]*)$/.exec(lineBefore);
    if (braceDepth === 0 && selectorMatch) {
      const isId = selectorMatch[1] === '#';
      const trailingLen = /^[A-Za-z0-9_-]*/.exec(lineAfter)?.[0].length ?? 0;
      const selectorRange = new vscode.Range(
        new vscode.Position(position.line, position.character - selectorMatch[2].length),
        new vscode.Position(position.line, position.character + trailingLen),
      );
      const docDir = path.dirname(fileName).toLowerCase();
      const sortedElements = rankUiToolkitElements(this.getElements(), docDir);
      const items: vscode.CompletionItem[] = [];
      const seen = new Set<string>();
      for (const el of sortedElements) {
        if (/[\\/](?:Library[\\/])?PackageCache[\\/]/i.test(el.assetPath)) continue;
        const val = isId ? el.name : el.className;
        if (!val || seen.has(val)) continue;
        seen.add(val);
        const item = new vscode.CompletionItem(
          val,
          isId ? vscode.CompletionItemKind.Field : vscode.CompletionItemKind.Class,
        );
        const sameDir = path.dirname(el.assetPath).toLowerCase() === docDir;
        const isUxml = el.assetPath.toLowerCase().endsWith('.uxml');
        const priorityPrefix = sameDir && isUxml ? '0' : sameDir ? '1' : isUxml ? '2' : '3';
        item.detail = `[UnitySense] ${path.basename(el.assetPath)}에서 추출됨`;
        item.filterText = val;
        item.sortText = `${priorityPrefix}_${val.toLowerCase()}`;
        item.range = selectorRange;
        items.push(item);
      }
      return items;
    }

    // 3. USS property names only inside `{ ... }` rule blocks (skip value side after `:`)
    if (braceDepth <= 0) {
      return undefined;
    }
    const declChunk = lineBefore.slice(
      Math.max(lineBefore.lastIndexOf('{'), lineBefore.lastIndexOf(';')) + 1,
    );
    if (declChunk.includes(':')) {
      return undefined;
    }

    const prefixMatch = /([A-Za-z-][A-Za-z0-9-]*)$/.exec(lineBefore);
    const trailingPropLen = /^[A-Za-z0-9-]*/.exec(lineAfter)?.[0].length ?? 0;
    const hasTrailingColon = lineAfter.slice(trailingPropLen).trimStart().startsWith(':');
    const replaceRange =
      prefixMatch || trailingPropLen > 0
        ? new vscode.Range(
            new vscode.Position(position.line, position.character - (prefixMatch?.[1].length ?? 0)),
            new vscode.Position(position.line, position.character + trailingPropLen),
          )
        : undefined;

    return UNITY_USS_PROPERTIES.map((prop) => {
      const item = new vscode.CompletionItem(prop.name, vscode.CompletionItemKind.Property);
      item.detail = prop.name.startsWith('-unity-')
        ? '[UnitySense] Unity USS 전용 스타일 속성'
        : '[UnitySense] Unity UI Toolkit USS 스타일 속성';
      item.documentation = `[UnitySense] ${prop.description}`;
      item.insertText = hasTrailingColon ? prop.name : new vscode.SnippetString(`${prop.name}: $1;`);
      if (replaceRange) {
        item.range = replaceRange;
      }
      return item;
    });
  }
}

export class UnityUxmlDefinitionProvider implements vscode.DefinitionProvider {
  private readonly projectRoot: string;
  private readonly getElements: () => readonly UiToolkitElementRef[];

  constructor(
    projectRoot: string,
    getElements: () => readonly UiToolkitElementRef[],
  ) {
    this.projectRoot = path.resolve(projectRoot);
    this.getElements = getElements;
  }

  public provideDefinition(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): vscode.Location | undefined {
    const fileName = document.fileName || document.uri.fsPath || '';
    if (!fileName.toLowerCase().endsWith('.uxml')) return undefined;

    const lineText = document.lineAt(position.line).text;
    const attrRe = /\b([A-Za-z_:][A-Za-z0-9_.:-]*)\s*=\s*(["'])([^"']*)\2/g;
    let match: RegExpExecArray | null;

    while ((match = attrRe.exec(lineText)) !== null) {
      const attrName = match[1];
      const quoteChar = match[2];
      const attrValue = match[3];
      const openQuoteIdx = match.index + match[0].indexOf(quoteChar);
      const valueStart = openQuoteIdx + 1;
      const valueEnd = valueStart + attrValue.length;

      if (position.character < openQuoteIdx || position.character > valueEnd) {
        continue;
      }

      if (attrName === 'src') {
        const resolved = resolveUxmlSrcPath(
          this.projectRoot,
          attrValue,
          document.uri.fsPath || fileName,
        );
        if (resolved) {
          return new vscode.Location(vscode.Uri.file(resolved), new vscode.Position(0, 0));
        }
        return undefined;
      }

      if (attrName === 'class') {
        const token = extractTokenAtPosition(attrValue, position.character - valueStart);
        if (!token) return undefined;
        const hit = findUssSelectorHit(
          this.getElements(),
          (el) => el.className === token,
          document.uri.fsPath || fileName,
        );
        if (hit) {
          return new vscode.Location(vscode.Uri.file(hit.assetPath), new vscode.Position(hit.line, 0));
        }
        return undefined;
      }

      if (attrName === 'name') {
        const token = attrValue.trim();
        if (!token) return undefined;
        const hit = findUssSelectorHit(
          this.getElements(),
          (el) => el.name === token,
          document.uri.fsPath || fileName,
        );
        if (hit) {
          return new vscode.Location(vscode.Uri.file(hit.assetPath), new vscode.Position(hit.line, 0));
        }
        return undefined;
      }
    }

    return undefined;
  }
}
