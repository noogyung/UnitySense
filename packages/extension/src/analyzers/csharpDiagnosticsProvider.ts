import * as vscode from 'vscode';
import type { ProjectSettingsCache } from '../contracts/index.ts';
import { maskCSharpCommentsAndStrings } from '../completion/unityEventGenerator.ts';
import {
  collectCSharpProjectDefines,
  evaluateCSharpInactiveRanges,
} from '../editor/csharpPreprocessorDecorator.ts';
import {
  type CSharpDiagnosticContext,
  type DiagnosticSeverityKind,
  type HoverTypeKind,
  type PureDiagnostic,
  classifyTypeFromHoverText,
} from './rules/csharpDiagnosticTypes.ts';
import {
  EDITOR_CLASS_RE,
  collectUnityPerformanceDiagnostics,
} from './rules/unityPerformanceRules.ts';
import {
  collectUnityBurstDiagnostics,
  collectUnitySerializationAndSceneDiagnostics,
} from './rules/unityBurstAndSerializationRules.ts';

export type { HoverTypeKind };
export { classifyTypeFromHoverText };

export type HoverTypeResolver = (
  doc: vscode.TextDocument,
  position: vscode.Position,
  typeName: string,
) => Promise<HoverTypeKind>;

function extractHoverText(hovers: vscode.Hover[] | undefined): string {
  if (!hovers || hovers.length === 0) return '';
  const chunks: string[] = [];
  for (const h of hovers) {
    for (const c of h.contents) {
      if (typeof c === 'string') {
        chunks.push(c);
      } else if (c && typeof c === 'object' && 'value' in c && typeof c.value === 'string') {
        chunks.push(c.value);
      }
    }
  }
  return chunks.join('\n');
}

export async function defaultHoverTypeResolver(
  doc: vscode.TextDocument,
  position: vscode.Position,
): Promise<HoverTypeKind> {
  if (typeof vscode.commands?.executeCommand !== 'function') {
    return 'unknown';
  }
  try {
    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
      'vscode.executeHoverProvider',
      doc.uri,
      position,
    );
    return classifyTypeFromHoverText(extractHoverText(hovers));
  } catch {
    return 'unknown';
  }
}

function toVscodeSeverity(severity: DiagnosticSeverityKind): vscode.DiagnosticSeverity {
  switch (severity) {
    case 'error':
      return vscode.DiagnosticSeverity.Error;
    case 'warning':
      return vscode.DiagnosticSeverity.Warning;
    case 'info':
      return vscode.DiagnosticSeverity.Information;
    case 'hint':
      return vscode.DiagnosticSeverity.Hint;
  }
}

function toVscodeDiagnostic(pure: PureDiagnostic): vscode.Diagnostic {
  const diag = new vscode.Diagnostic(
    new vscode.Range(pure.line, pure.col, pure.line, pure.col + Math.max(1, pure.length)),
    pure.message,
    toVscodeSeverity(pure.severity),
  );
  diag.code = pure.code;
  diag.source = 'UnitySense';
  return diag;
}

function collectRoslynPerfLines(uri: vscode.Uri): Set<number> {
  const roslynPerfLines = new Set<number>();
  const getDiags = (
    vscode.languages as unknown as {
      getDiagnostics?: (u: vscode.Uri) => readonly vscode.Diagnostic[];
    }
  ).getDiagnostics;
  if (typeof getDiags === 'function') {
    for (const existing of getDiags(uri) ?? []) {
      if (existing.source === 'UnitySense') continue;
      const codeStr =
        typeof existing.code === 'object' && existing.code !== null && 'value' in existing.code
          ? String(existing.code.value)
          : String(existing.code ?? '');
      if (codeStr === 'UB1001' || codeStr === 'UB1002') {
        roslynPerfLines.add(existing.range.start.line);
      }
    }
  }
  return roslynPerfLines;
}

export async function collectUnityCSharpDiagnostics(
  doc: vscode.TextDocument,
  cache: ProjectSettingsCache,
  hoverResolver: HoverTypeResolver = defaultHoverTypeResolver,
  projectRoot = '',
): Promise<vscode.Diagnostic[]> {
  if (doc.languageId !== 'csharp') return [];

  const fsPath = doc.uri.fsPath ?? '';
  if (/[\\/](?:Library[\\/])?PackageCache[\\/]/i.test(fsPath)) {
    return [];
  }

  const text = doc.getText();
  const lines = text.split(/\r?\n/);
  const maskedText = maskCSharpCommentsAndStrings(text);
  const maskedLines = maskedText.split(/\r?\n/);
  const projectDefines = projectRoot ? collectCSharpProjectDefines(projectRoot, fsPath) : undefined;
  const inactiveRanges = evaluateCSharpInactiveRanges(text, projectDefines);
  const inactiveLineSet = new Set<number>();
  for (const r of inactiveRanges) {
    for (let ln = r.startLine; ln <= r.endLine && ln < maskedLines.length; ln++) {
      maskedLines[ln] = ' '.repeat(maskedLines[ln].length);
      inactiveLineSet.add(ln);
    }
  }
  const activeMaskedText = maskedLines.join('\n');

  const isInEditorFolder = /[\\/]Editor[\\/]/i.test(fsPath);
  const editorClassMatch = EDITOR_CLASS_RE.exec(activeMaskedText);
  const isEditorScript = isInEditorFolder || editorClassMatch !== null;

  const ctx: CSharpDiagnosticContext = {
    fsPath,
    text,
    lines,
    maskedLines,
    activeMaskedText,
    inactiveLineSet,
    isInEditorFolder,
    isEditorScript,
    cache,
    roslynPerfLines: collectRoslynPerfLines(doc.uri),
    hoverResolver: (line, col, typeName) =>
      hoverResolver(doc, new vscode.Position(line, col), typeName),
  };

  const pureDiags: PureDiagnostic[] = [
    ...collectUnityPerformanceDiagnostics(ctx),
    ...collectUnitySerializationAndSceneDiagnostics(ctx),
    ...(await collectUnityBurstDiagnostics(ctx)),
  ];

  return pureDiags.map(toVscodeDiagnostic);
}
