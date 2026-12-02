import path from 'node:path';
import * as vscode from 'vscode';
import { normalizePathKey } from '../../../shader-lsp/src/vfs/virtualPathResolver.ts';
import {
  type AsmdefRecord,
  AsmdefSchemaAnalyzer,
  UNITY_ASMDEF_PLATFORMS,
} from './asmdefSchemaAnalyzer.ts';

export type { AsmdefRecord };

/** VS Code adapter providing InlayHints, Definition, Completion, and Diagnostics for `.asmdef`/`.asmref`. */
export class UnityAsmdefProvider implements vscode.Disposable {
  private readonly analyzer: AsmdefSchemaAnalyzer;
  private readonly onDidChangeInlayHintsEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeInlayHints: vscode.Event<void> =
    this.onDidChangeInlayHintsEmitter.event;

  constructor(projectRoot: string) {
    this.analyzer = new AsmdefSchemaAnalyzer(projectRoot);
  }

  public invalidate(): void {
    this.analyzer.invalidate();
    this.onDidChangeInlayHintsEmitter.fire();
  }

  public dispose(): void {
    this.onDidChangeInlayHintsEmitter.dispose();
  }

  public resolveReference(refValue: string, overrideRecord?: AsmdefRecord): AsmdefRecord | undefined {
    return this.analyzer.resolveReference(refValue, overrideRecord);
  }

  public provideInlayHints(doc: vscode.TextDocument): vscode.InlayHint[] {
    if (!/\.(?:asmdef|asmref)$/i.test(doc.fileName)) return [];
    return this.analyzer
      .findGuidInlayHints(doc.getText())
      .map(
        (h) =>
          new vscode.InlayHint(
            doc.positionAt(h.offset),
            h.label,
            vscode.InlayHintKind.Type,
          ),
      );
  }

  public provideDefinition(
    doc: vscode.TextDocument,
    position: vscode.Position,
  ): vscode.Location | undefined {
    if (!/\.(?:asmdef|asmref)$/i.test(doc.fileName)) return undefined;
    const lineText = doc.lineAt(position.line).text;
    const resolvedPath = this.analyzer.findDefinitionPathAtLine(lineText, position.character);
    if (!resolvedPath) return undefined;
    return new vscode.Location(vscode.Uri.file(resolvedPath), new vscode.Position(0, 0));
  }

  public provideCompletionItems(
    doc: vscode.TextDocument,
    position: vscode.Position,
  ): vscode.CompletionItem[] | undefined {
    if (!/\.(?:asmdef|asmref)$/i.test(doc.fileName)) return undefined;
    this.analyzer.ensureIndex();

    const textBefore = doc.getText(new vscode.Range(new vscode.Position(0, 0), position));
    const lastKeyMatch = /"([A-Za-z_]+)"\s*:\s*(?:\[[^\]]*)?(?:"[^"]*)?$/.exec(textBefore);
    if (!lastKeyMatch) return undefined;
    const key = lastKeyMatch[1];

    // Inspect quote state on current line to emit valid JSON string literals
    const lineText = doc.lineAt(position.line).text;
    const lineBefore = lineText.slice(0, position.character);
    const lineAfter = lineText.slice(position.character);
    let inString = false;
    let openQuoteCol = -1;
    for (let i = 0; i < lineBefore.length; i++) {
      if (lineBefore[i] === '\\') {
        i++;
        continue;
      }
      if (lineBefore[i] === '"') {
        inString = !inString;
        openQuoteCol = inString ? i : -1;
      }
    }

    let replaceRange: vscode.Range | undefined;
    let hasClosingQuote = true;
    let unquotedPrefix = '';
    if (inString && openQuoteCol >= 0) {
      let closingOffset = -1;
      for (let k = 0; k < lineAfter.length; k++) {
        if (lineAfter[k] === '\\') {
          k++;
          continue;
        }
        if (lineAfter[k] === '"') {
          closingOffset = k;
          break;
        }
      }
      hasClosingQuote = closingOffset >= 0;
      const endCol = hasClosingQuote ? position.character + closingOffset : position.character;
      replaceRange = new vscode.Range(
        new vscode.Position(position.line, openQuoteCol + 1),
        new vscode.Position(position.line, endCol),
      );
    } else {
      const mPrefix = /([A-Za-z0-9_.:-]+)$/.exec(lineBefore);
      const trailingLen = /^[A-Za-z0-9_.:-]*/.exec(lineAfter)?.[0].length ?? 0;
      if (mPrefix || trailingLen > 0) {
        unquotedPrefix = mPrefix?.[1] ?? '';
        replaceRange = new vscode.Range(
          new vscode.Position(position.line, position.character - unquotedPrefix.length),
          new vscode.Position(position.line, position.character + trailingLen),
        );
      }
    }

    const formatJsonItem = (item: vscode.CompletionItem) => {
      const label = String(item.label);
      if (!inString) {
        const unquotedLower = unquotedPrefix.toLowerCase();
        const matchesUnquoted =
          unquotedLower.length > 0 && label.toLowerCase().includes(unquotedLower);
        item.insertText = `"${label}"`;
        item.filterText =
          unquotedPrefix && matchesUnquoted
            ? `${unquotedPrefix} "${label}" ${label}`
            : `"${label}" ${label}`;
      } else if (!hasClosingQuote) {
        item.insertText = `${label}"`;
        item.filterText = label;
      }
      if (replaceRange) {
        item.range = replaceRange;
      }
      return item;
    };

    if (key === 'references' || key === 'reference') {
      const currentDocKey = normalizePathKey(doc.fileName);
      const items: vscode.CompletionItem[] = [];
      for (const rec of this.analyzer.getNamedRecords()) {
        if (normalizePathKey(rec.filePath) === currentDocKey) continue;
        const rel = path.relative(this.analyzer.projectRoot, rec.filePath).replace(/\\/g, '/');
        const nameItem = new vscode.CompletionItem(rec.name, vscode.CompletionItemKind.Module);
        nameItem.detail = `[UnitySense] 어셈블리 참조 (${rel})`;
        nameItem.documentation = `[UnitySense] ${rel} 어셈블리를 이름으로 참조합니다.`;
        items.push(formatJsonItem(nameItem));

        if (rec.guid) {
          const guidLabel = `GUID:${rec.guid}`;
          const guidItem = new vscode.CompletionItem(guidLabel, vscode.CompletionItemKind.Reference);
          guidItem.detail = `[UnitySense] ${rec.name} (GUID 참조 · ${rel})`;
          guidItem.documentation = `[UnitySense] ${rec.name} 어셈블리의 .meta GUID 참조입니다.`;
          items.push(formatJsonItem(guidItem));
        }
      }
      return items;
    }

    if (key === 'includePlatforms' || key === 'excludePlatforms') {
      return UNITY_ASMDEF_PLATFORMS.map((p) => {
        const item = new vscode.CompletionItem(p, vscode.CompletionItemKind.EnumMember);
        item.detail = '[UnitySense] Unity 빌드 타겟 플랫폼';
        return formatJsonItem(item);
      });
    }

    return undefined;
  }

  public validateDocument(doc: vscode.TextDocument): vscode.Diagnostic[] {
    if (!/\.(?:asmdef|asmref)$/i.test(doc.fileName)) return [];
    return this.analyzer.validateDocumentText(doc.fileName, doc.getText()).map(
      (d) =>
        new vscode.Diagnostic(
          new vscode.Range(doc.positionAt(d.startOffset), doc.positionAt(d.endOffset)),
          d.message,
          d.severity === 'error'
            ? vscode.DiagnosticSeverity.Error
            : vscode.DiagnosticSeverity.Warning,
        ),
    );
  }
}
