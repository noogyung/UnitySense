import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as vscode from 'vscode';
import type { IncludeDependencyGraph } from '../../../../unity-core/src/shader/indexer/hlslIncludeGraph.ts';
import { findBlockIndexAtLine } from '../../../../unity-core/src/shader/indexer/hlslSymbolTable.ts';
import {
  BUILTIN_HLSL_SIGNATURES,
  stripCommentsAndStringsByLine,
} from '../diagnostics/shaderTextUtils.ts';

export class ShaderDocumentSymbolProvider {
  constructor(private readonly shaderGraph: IncludeDependencyGraph) {}

  public provideDocumentSymbols(doc: vscode.TextDocument): vscode.DocumentSymbol[] {
    const text = doc.getText();
    this.shaderGraph.setOpenDocumentContent(doc.uri.toString(), text);
    const filePath = this.shaderGraph.normalizeFilePath(doc.uri.toString());
    const parsed = this.shaderGraph.getOrParseFile(filePath);
    if (!parsed) return [];

    const docLineCount = Math.max(1, doc.lineCount);
    const safeRange = (startLine: number, startCol = 0, endLine = startLine, endCol = 80) => {
      const sl = Math.max(0, Math.min(startLine, docLineCount - 1));
      const el = Math.max(sl, Math.min(endLine, docLineCount - 1));
      const maxEndCol = doc.lineAt(el).text.length;
      return new vscode.Range(sl, Math.max(0, startCol), el, Math.min(maxEndCol, Math.max(startCol, endCol)));
    };

    const topSymbols: vscode.DocumentSymbol[] = [];

    if (parsed.properties.length > 0) {
      const firstPropLine = parsed.properties[0].line ?? 0;
      const lastPropLine = parsed.properties[parsed.properties.length - 1].line ?? firstPropLine;
      const propsGroup = new vscode.DocumentSymbol(
        'Properties',
        `셰이더 프로퍼티 ${parsed.properties.length}개`,
        vscode.SymbolKind.Namespace,
        safeRange(firstPropLine, 0, lastPropLine, doc.lineAt(Math.min(lastPropLine, docLineCount - 1)).text.length),
        safeRange(firstPropLine, 0, firstPropLine, 10),
      );
      for (const prop of parsed.properties) {
        const pLine = prop.line ?? 0;
        const pCol = prop.column ?? 0;
        const lineLen = doc.lineAt(Math.min(pLine, docLineCount - 1)).text.length;
        propsGroup.children.push(
          new vscode.DocumentSymbol(
            prop.name,
            `${prop.displayName} (${prop.type})`,
            vscode.SymbolKind.Property,
            safeRange(pLine, pCol, pLine, lineLen),
            safeRange(pLine, pCol, pLine, pCol + prop.name.length),
          ),
        );
      }
      topSymbols.push(propsGroup);
    }

    const rawLines = text.split(/\r?\n/);
    const subShaderPassRanges: Array<{
      kind: 'SubShader' | 'Pass';
      name: string;
      startLine: number;
      endLine: number;
      node: vscode.DocumentSymbol;
      parentSubShaderIdx?: number;
    }> = [];
    {
      const shaderLabChars = text.split('');
      for (const blk of parsed.blocks ?? []) {
        for (let k = blk.codeStartOffset; k < blk.codeEndOffset && k < shaderLabChars.length; k++) {
          if (shaderLabChars[k] !== '\n' && shaderLabChars[k] !== '\r') {
            shaderLabChars[k] = ' ';
          }
        }
      }
      const shaderLabLines = stripCommentsAndStringsByLine(shaderLabChars.join('').split(/\r?\n/));
      const blockStack: Array<{
        kind: 'SubShader' | 'Pass' | 'Stencil' | 'Other';
        name: string;
        startLine: number;
        parentSubShaderIdx?: number;
      }> = [];
      let pendingKind: 'SubShader' | 'Pass' | 'Stencil' | 'Other' | null = null;
      let pendingStartLine = 0;
      let currentSubShaderIdx = -1;
      let passCounter = 0;
      let subShaderCounter = 0;

      const tokenRe = /\b(SubShader|Pass|Stencil|Category)\b|([{}])/g;
      for (let i = 0; i < shaderLabLines.length; i++) {
        const line = shaderLabLines[i];
        tokenRe.lastIndex = 0;
        let tok: RegExpExecArray | null;
        while ((tok = tokenRe.exec(line)) !== null) {
          const kw = tok[1];
          const brace = tok[2];
          if (kw) {
            if (kw === 'SubShader') {
              pendingKind = 'SubShader';
              pendingStartLine = i;
            } else if (kw === 'Pass') {
              if (blockStack[blockStack.length - 1]?.kind !== 'Stencil') {
                pendingKind = 'Pass';
                pendingStartLine = i;
              }
            } else if (kw === 'Stencil') {
              pendingKind = 'Stencil';
              pendingStartLine = i;
            } else if (kw === 'Category') {
              pendingKind = 'Other';
              pendingStartLine = i;
            }
          } else if (brace === '{') {
            if (pendingKind === 'SubShader') {
              subShaderCounter++;
              blockStack.push({ kind: 'SubShader', name: `SubShader #${subShaderCounter}`, startLine: pendingStartLine });
              currentSubShaderIdx = subShaderPassRanges.length;
              pendingKind = null;
            } else if (pendingKind === 'Pass') {
              passCounter++;
              blockStack.push({
                kind: 'Pass',
                name: `Pass #${passCounter}`,
                startLine: pendingStartLine,
                parentSubShaderIdx: currentSubShaderIdx >= 0 ? currentSubShaderIdx : undefined,
              });
              pendingKind = null;
            } else if (pendingKind === 'Stencil') {
              blockStack.push({ kind: 'Stencil', name: 'Stencil', startLine: pendingStartLine });
              pendingKind = null;
            } else {
              blockStack.push({ kind: 'Other', name: '', startLine: i });
              pendingKind = null;
            }
          } else if (brace === '}' && blockStack.length > 0) {
            const popped = blockStack.pop()!;
            if (popped.kind === 'SubShader' || popped.kind === 'Pass') {
              let displayName = popped.name;
              if (popped.kind === 'Pass') {
                const rawSlice = rawLines.slice(popped.startLine, Math.min(i + 1, popped.startLine + 12)).join('\n');
                const nameMatch = /\bName\s+"([^"]+)"/.exec(rawSlice);
                if (nameMatch) {
                  displayName = `Pass "${nameMatch[1]}"`;
                }
              }
              const r = safeRange(popped.startLine, 0, i, doc.lineAt(Math.min(i, docLineCount - 1)).text.length);
              const sel = safeRange(popped.startLine, 0, popped.startLine, doc.lineAt(Math.min(popped.startLine, docLineCount - 1)).text.length);
              const node = new vscode.DocumentSymbol(
                displayName,
                popped.kind === 'SubShader' ? 'ShaderLab SubShader' : 'ShaderLab Pass',
                popped.kind === 'SubShader' ? vscode.SymbolKind.Module : vscode.SymbolKind.Class,
                r,
                sel,
              );
              subShaderPassRanges.push({
                kind: popped.kind,
                name: displayName,
                startLine: popped.startLine,
                endLine: i,
                node,
                parentSubShaderIdx: popped.parentSubShaderIdx,
              });
              if (popped.kind === 'SubShader') {
                currentSubShaderIdx = -1;
              }
            }
          }
        }
      }
    }

    const passEntries = subShaderPassRanges.filter((e) => e.kind === 'Pass');
    const subShaderEntries = subShaderPassRanges.filter((e) => e.kind === 'SubShader');

    const attachToHierarchy = (symLine: number, node: vscode.DocumentSymbol) => {
      const passHit = passEntries.find((p) => symLine >= p.startLine && symLine <= p.endLine);
      if (passHit) {
        passHit.node.children.push(node);
        return;
      }
      const ssHit = subShaderEntries.find((s) => symLine >= s.startLine && symLine <= s.endLine);
      if (ssHit) {
        ssHit.node.children.push(node);
        return;
      }
      topSymbols.push(node);
    };

    const structNodes = new Map<string, vscode.DocumentSymbol>();
    for (const sym of parsed.symbols) {
      if (sym.kind === 'property') continue;
      if (sym.kind === 'field') continue;

      const symRange = safeRange(
        sym.line,
        sym.column,
        sym.line,
        doc.lineAt(Math.min(sym.line, docLineCount - 1)).text.length,
      );
      const selRange = safeRange(sym.line, sym.column, sym.line, sym.column + sym.name.length);
      const kind =
        sym.kind === 'struct'
          ? vscode.SymbolKind.Struct
          : sym.kind === 'function'
            ? vscode.SymbolKind.Function
            : sym.kind === 'cbuffer'
              ? vscode.SymbolKind.Namespace
              : sym.kind === 'macro'
                ? vscode.SymbolKind.Constant
                : vscode.SymbolKind.Variable;
      const detail = sym.signature ?? sym.returnType ?? sym.kind;
      const node = new vscode.DocumentSymbol(sym.name, detail, kind, symRange, selRange);
      if (sym.kind === 'struct') {
        structNodes.set(`${sym.line}:${sym.name}`, node);
        const symBlockIdx = findBlockIndexAtLine(parsed.blocks, sym.line);
        const scopedGroups = parsed.scopedStructFields?.get(sym.name);
        const matchedGroup = scopedGroups?.find((g) => g.blockIndex === symBlockIdx);
        const fields = matchedGroup?.fields ?? parsed.structFieldsByStruct.get(sym.name) ?? [];
        for (const f of fields) {
          const fRange = safeRange(f.line, f.column, f.line, f.column + f.name.length);
          node.children.push(
            new vscode.DocumentSymbol(f.name, f.returnType ?? 'field', vscode.SymbolKind.Field, fRange, fRange),
          );
        }
      }
      attachToHierarchy(sym.line, node);
    }

    for (const p of passEntries) {
      const parentSs = subShaderEntries.find((s) => p.startLine >= s.startLine && p.endLine <= s.endLine);
      if (parentSs) {
        parentSs.node.children.push(p.node);
      } else {
        topSymbols.push(p.node);
      }
    }
    for (const s of subShaderEntries) {
      topSymbols.push(s.node);
    }

    if (parsed.shaderName) {
      const rootNode = new vscode.DocumentSymbol(
        `Shader "${parsed.shaderName}"`,
        'Unity ShaderLab',
        vscode.SymbolKind.Module,
        safeRange(0, 0, docLineCount - 1, doc.lineAt(docLineCount - 1).text.length),
        safeRange(0, 0, 0, doc.lineAt(0).text.length),
      );
      rootNode.children.push(...topSymbols);
      return [rootNode];
    }

    return topSymbols;
  }
}

function splitTopLevelParams(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let inString = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\' && i + 1 < text.length) {
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '(' || ch === '[' || ch === '<' || ch === '{') {
      depth++;
    } else if ((ch === ')' || ch === ']' || ch === '>' || ch === '}') && depth > 0) {
      depth--;
    } else if (ch === ',' && depth === 0) {
      const seg = text.slice(start, i).trim();
      if (seg) out.push(seg);
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function formatReadableUriLocation(uriStr: string): string {
  try {
    const fsPath = uriStr.startsWith('file://') ? fileURLToPath(uriStr) : uriStr;
    const slashNorm = fsPath.replace(/\\/g, '/');
    const pkgIdx = slashNorm.toLowerCase().indexOf('/library/packagecache/');
    if (pkgIdx >= 0) {
      return `Packages/${slashNorm.slice(pkgIdx + '/library/packagecache/'.length)}`;
    }
    const assetsIdx = slashNorm.toLowerCase().indexOf('/assets/');
    if (assetsIdx >= 0) {
      return slashNorm.slice(assetsIdx + 1);
    }
    return path.basename(fsPath);
  } catch {
    return uriStr;
  }
}

export class ShaderSignatureHelpProvider {
  constructor(private readonly shaderGraph: IncludeDependencyGraph) {}

  public provideSignatureHelp(doc: vscode.TextDocument, position: vscode.Position): vscode.SignatureHelp | undefined {
    const startLine = Math.max(0, position.line - 40);
    const rawSnippet = doc.getText(new vscode.Range(new vscode.Position(startLine, 0), position));
    const snippet = stripCommentsAndStringsByLine(rawSnippet.split(/\r?\n/)).join('\n');
    const callContext = this.findEnclosingCall(snippet);
    if (!callContext) return undefined;

    this.shaderGraph.setOpenDocumentContent(doc.uri.toString(), doc.getText());
    const visible = this.shaderGraph.findSymbolsVisibleFrom(
      doc.uri.toString(),
      callContext.funcName,
      position.line,
    );
    const candidates: Array<{ label: string; doc: string; params: string[] }> = [];

    for (const sym of visible) {
      if ((sym.kind === 'function' || sym.kind === 'macro') && sym.signature) {
        const params = this.extractParamList(sym.signature);
        candidates.push({
          label: sym.signature,
          doc: `[UnitySense] 선언 위치: ${formatReadableUriLocation(sym.uri)}:${sym.line + 1}`,
          params,
        });
      }
    }

    const builtins = BUILTIN_HLSL_SIGNATURES[callContext.funcName] ?? [];
    for (const b of builtins) {
      if (!candidates.some((c) => c.label === b.label)) {
        candidates.push({
          label: b.label,
          doc: b.doc,
          params: this.extractParamList(b.label),
        });
      }
    }

    if (candidates.length === 0) return undefined;

    let bestSigIdx = 0;
    let bestParamDelta = Number.POSITIVE_INFINITY;
    let fallbackMaxIdx = 0;
    let maxParams = -1;
    for (let idx = 0; idx < candidates.length; idx++) {
      const len = candidates[idx].params.length;
      if (len > maxParams) {
        maxParams = len;
        fallbackMaxIdx = idx;
      }
      if (len > callContext.argIndex) {
        const delta = len - callContext.argIndex;
        if (delta < bestParamDelta) {
          bestParamDelta = delta;
          bestSigIdx = idx;
        }
      }
    }
    if (!Number.isFinite(bestParamDelta)) {
      bestSigIdx = fallbackMaxIdx;
    }

    const help = new vscode.SignatureHelp();
    help.signatures = candidates.map((cand) => {
      const sigInfo = new vscode.SignatureInformation(cand.label, cand.doc);
      sigInfo.parameters = cand.params.map((p) => new vscode.ParameterInformation(p));
      return sigInfo;
    });
    help.activeSignature = bestSigIdx;
    const paramCount = candidates[bestSigIdx].params.length;
    help.activeParameter = paramCount > 0 ? Math.min(callContext.argIndex, paramCount - 1) : 0;
    return help;
  }

  private findEnclosingCall(snippet: string): { funcName: string; argIndex: number } | null {
    let depth = 0;
    let commas = 0;
    for (let i = snippet.length - 1; i >= 0; i--) {
      const ch = snippet[i];
      if (ch === ')') {
        depth++;
      } else if (ch === '(') {
        if (depth === 0) {
          const before = snippet.slice(0, i);
          const match = /([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(before);
          if (!match) return null;
          return { funcName: match[1], argIndex: commas };
        }
        depth--;
      } else if (ch === ',' && depth === 0) {
        commas++;
      }
    }
    return null;
  }

  private extractParamList(signature: string): string[] {
    const open = signature.indexOf('(');
    const close = signature.lastIndexOf(')');
    if (open < 0 || close <= open) return [];
    const inner = signature.slice(open + 1, close).trim();
    if (!inner || inner === 'void') return [];
    return splitTopLevelParams(inner);
  }
}
