import * as vscode from 'vscode';
import { findEnclosingClassContext } from '../completion/events/unityEventCatalog.ts';
import { maskCSharpCommentsAndStrings } from '../core/csharpLexer.ts';
import type { PureCodeActionResult } from './fixes/csharpFixTypes.ts';
import {
  computeCacheCameraMainFix,
  computeCacheComponentFix,
} from './fixes/awakeCachingFix.ts';
import {
  computeExtractHashFix,
  computeFormerlySerializedAsFix,
} from './fixes/hashExtractionAndSerializationFix.ts';

function hasDiagnosticCodeOnLine(
  context: vscode.CodeActionContext | undefined,
  lineIdx: number,
  targetCode: string,
): boolean {
  if (!context?.diagnostics) return false;
  return context.diagnostics.some((diag) => {
    if (diag.range.start.line > lineIdx || diag.range.end.line < lineIdx) {
      return false;
    }
    const rawCode =
      typeof diag.code === 'object' && diag.code !== null
        ? String(diag.code.value)
        : diag.code !== undefined
          ? String(diag.code)
          : '';
    return rawCode.includes(targetCode);
  });
}

function toVscodeCodeAction(
  document: vscode.TextDocument,
  pure: PureCodeActionResult,
): vscode.CodeAction {
  const kind =
    pure.kind === 'quickfix' ? vscode.CodeActionKind.QuickFix : vscode.CodeActionKind.Refactor;
  const action = new vscode.CodeAction(pure.title, kind);
  if (pure.isPreferred !== undefined) {
    action.isPreferred = pure.isPreferred;
  }
  const edit = new vscode.WorkspaceEdit();
  for (const e of pure.edits) {
    if (e.kind === 'insert') {
      edit.insert(
        document.uri,
        new vscode.Position(e.position.line, e.position.character),
        e.text,
      );
    } else {
      edit.replace(
        document.uri,
        new vscode.Range(
          e.range.start.line,
          e.range.start.character,
          e.range.end.line,
          e.range.end.character,
        ),
        e.text,
      );
    }
  }
  action.edit = edit;
  return action;
}

export class UnityCSharpCodeActionProvider implements vscode.CodeActionProvider {
  public static readonly providedCodeActionKinds = [
    vscode.CodeActionKind.QuickFix,
    vscode.CodeActionKind.Refactor,
    vscode.CodeActionKind.Source,
  ];

  public provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range | vscode.Selection,
    context?: vscode.CodeActionContext,
  ): vscode.CodeAction[] {
    if (document.languageId !== 'csharp') return [];
    const actions: vscode.CodeAction[] = [];
    const text = document.getText();
    const lines = text.split(/\r?\n/);
    const maskedText = maskCSharpCommentsAndStrings(text);
    const maskedLines = maskedText.split(/\r?\n/);
    const targetLineIdx = range.start.line;
    const lineText = lines[targetLineIdx] ?? '';
    const maskedLine = maskedLines[targetLineIdx] ?? '';
    const offset = document.offsetAt(range.start);
    const classCtx = findEnclosingClassContext(text, offset);

    if (classCtx) {
      const targetCharIdx = range.start.character;

      const cacheAction = computeCacheComponentFix(
        text,
        lines,
        maskedLines,
        maskedText,
        targetLineIdx,
        targetCharIdx,
        maskedLine,
        classCtx,
      );
      if (cacheAction) actions.push(toVscodeCodeAction(document, cacheAction));

      const hasUb1001Diag = hasDiagnosticCodeOnLine(context, targetLineIdx, 'UB1001');
      const cameraMainAction = computeCacheCameraMainFix(
        text,
        lines,
        maskedLines,
        maskedText,
        targetLineIdx,
        targetCharIdx,
        maskedLine,
        classCtx,
        hasUb1001Diag,
      );
      if (cameraMainAction) actions.push(toVscodeCodeAction(document, cameraMainAction));

      const hashAction = computeExtractHashFix(
        text,
        maskedLines,
        maskedText,
        targetLineIdx,
        lineText,
        maskedLine,
        classCtx,
      );
      if (hashAction) actions.push(toVscodeCodeAction(document, hashAction));

      const fsaAction = computeFormerlySerializedAsFix(lines, targetLineIdx, lineText);
      if (fsaAction) actions.push(toVscodeCodeAction(document, fsaAction));

      const genEventAction = new vscode.CodeAction(
        '[UnitySense] 유니티 이벤트 함수 생성...',
        vscode.CodeActionKind.Source,
      );
      genEventAction.command = {
        title: '[UnitySense] 유니티 이벤트 함수 생성',
        command: 'unitySense.generateEventFunctions',
      };
      actions.push(genEventAction);
    }

    return actions;
  }
}
