import type { ProjectSettingsCache } from '../../contracts/index.ts';

export const PERF_CRITICAL_METHODS = new Set([
  'Update',
  'FixedUpdate',
  'LateUpdate',
  'OnGUI',
  'OnRenderObject',
  'OnAnimatorIK',
]);

export const KNOWN_BLITTABLE_OR_UNMANAGED_TYPES = new Set([
  'bool', 'byte', 'sbyte', 'short', 'ushort', 'int', 'uint', 'long', 'ulong',
  'float', 'double', 'decimal', 'char', 'void', 'var', 'nint', 'nuint',
  'IntPtr', 'UIntPtr', 'Guid', 'DateTime', 'TimeSpan',
  'float2', 'float3', 'float4', 'float2x2', 'float3x3', 'float4x4',
  'double2', 'double3', 'double4', 'int2', 'int3', 'int4', 'uint2', 'uint3', 'uint4',
  'bool2', 'bool3', 'bool4', 'half', 'half2', 'half3', 'half4', 'quaternion', 'math',
  'Vector2', 'Vector3', 'Vector4', 'Vector2Int', 'Vector3Int',
  'Quaternion', 'Matrix4x4', 'Color', 'Color32', 'Rect', 'Bounds', 'Ray', 'Plane',
  'NativeArray', 'NativeList', 'NativeHashMap', 'NativeParallelHashMap', 'NativeMultiHashMap',
  'NativeQueue', 'NativeReference', 'NativeSlice', 'NativeHashSet', 'NativeBitArray',
  'UnsafeList', 'UnsafeHashMap', 'UnsafePtrList', 'UnsafeUtility',
  'FixedString32Bytes', 'FixedString64Bytes', 'FixedString128Bytes',
  'FixedString512Bytes', 'FixedString4096Bytes',
  'Entity', 'BlobAssetReference', 'JobHandle', 'BurstCompile', 'BurstDiscard',
  'ReadOnly', 'WriteOnly', 'NativeDisableParallelForRestriction', 'DeallocateOnJobCompletion',
]);

export const KNOWN_MANAGED_REFERENCE_TYPES = new Set([
  'object', 'Object', 'dynamic', 'List', 'Dictionary', 'HashSet', 'Queue', 'Stack',
  'LinkedList', 'SortedDictionary', 'ConcurrentDictionary', 'StringBuilder', 'Regex',
  'GameObject', 'Transform', 'MonoBehaviour', 'Component', 'ScriptableObject',
  'Behaviour', 'Renderer', 'MeshRenderer', 'Material', 'Shader', 'Texture', 'Texture2D',
  'Camera', 'Rigidbody', 'Collider', 'Animator', 'AudioSource', 'Canvas',
  'Action', 'Func', 'Task', 'Exception', 'Delegate', 'Type', 'Thread',
]);

export const CSHARP_KEYWORDS = new Set([
  'abstract', 'as', 'base', 'break', 'case', 'catch', 'checked', 'class', 'const',
  'continue', 'default', 'delegate', 'do', 'else', 'enum', 'event', 'explicit', 'extern',
  'false', 'finally', 'fixed', 'for', 'foreach', 'goto', 'if', 'implicit', 'in',
  'interface', 'internal', 'is', 'lock', 'namespace', 'new', 'null', 'operator', 'out',
  'override', 'params', 'private', 'protected', 'public', 'readonly', 'ref', 'return',
  'sealed', 'sizeof', 'stackalloc', 'static', 'struct', 'switch', 'this', 'throw',
  'true', 'try', 'typeof', 'unchecked', 'unsafe', 'using', 'virtual', 'volatile', 'while',
  'yield', 'async', 'await', 'nameof', 'where', 'get', 'set', 'init', 'value', 'partial',
]);

export type HoverTypeKind = 'class' | 'struct' | 'interface' | 'enum' | 'delegate' | 'unknown';

export type DiagnosticSeverityKind = 'error' | 'warning' | 'info' | 'hint';

export interface PureDiagnostic {
  line: number;
  col: number;
  length: number;
  message: string;
  severity: DiagnosticSeverityKind;
  code: string;
}

export type PureHoverTypeResolver = (
  line: number,
  col: number,
  typeName: string,
) => Promise<HoverTypeKind>;

export interface CSharpDiagnosticContext {
  fsPath: string;
  text: string;
  lines: string[];
  maskedLines: string[];
  activeMaskedText: string;
  inactiveLineSet: Set<number>;
  isInEditorFolder: boolean;
  isEditorScript: boolean;
  cache: ProjectSettingsCache;
  roslynPerfLines: Set<number>;
  hoverResolver: PureHoverTypeResolver;
}

export interface BraceBlock {
  startLine: number;
  endLine: number;
  headerName: string;
}

/**
 * Classifies a C# type kind from an LSP hover text signature.
 */
export function classifyTypeFromHoverText(hoverText: string): HoverTypeKind {
  if (!hoverText) return 'unknown';
  // Match C# LSP hover signatures such as: "class Foo.Bar", "struct Foo.Bar", "interface Foo.IBar", "(local variable) class ..."
  const match = /\b(class|struct|interface|enum|delegate)\s+[A-Za-z_][A-Za-z0-9_.<>]*/.exec(hoverText);
  if (!match) return 'unknown';
  return match[1] as HoverTypeKind;
}

/**
 * Creates a vscode-free diagnostic record.
 */
export function makePureDiag(
  line: number,
  col: number,
  length: number,
  message: string,
  severity: DiagnosticSeverityKind,
  code: string,
): PureDiagnostic {
  return {
    line,
    col,
    length: Math.max(1, length),
    message,
    severity,
    code,
  };
}

export function findMatchingBraceEndLine(maskedLines: string[], openLine: number, openCol: number): number {
  let depth = 0;
  for (let l = openLine; l < maskedLines.length; l++) {
    const line = maskedLines[l] ?? '';
    const startCol = l === openLine ? openCol : 0;
    for (let c = startCol; c < line.length; c++) {
      if (line[c] === '{') depth++;
      else if (line[c] === '}') {
        depth--;
        if (depth === 0) return l;
      }
    }
  }
  return maskedLines.length - 1;
}

export function findExpressionBodySemiLine(
  maskedLines: string[],
  arrowLine: number,
  arrowCol: number,
): number {
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  for (let l = arrowLine; l < maskedLines.length; l++) {
    const ln = maskedLines[l] ?? '';
    const startCol = l === arrowLine ? arrowCol + 2 : 0;
    for (let c = startCol; c < ln.length; c++) {
      const ch = ln[c];
      if (ch === '(') parenDepth++;
      else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
      else if (ch === '{') braceDepth++;
      else if (ch === '}') {
        if (braceDepth === 0) return l;
        braceDepth--;
      } else if (ch === '[') bracketDepth++;
      else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
      else if (ch === ';' && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
        return l;
      }
    }
  }
  return arrowLine;
}

export function findPerfCriticalMethodBlocks(maskedLines: string[]): BraceBlock[] {
  const blocks: BraceBlock[] = [];
  const methodRe = /(?<!\.)\b(Update|FixedUpdate|LateUpdate|OnGUI|OnRenderObject|OnAnimatorIK)\s*\(\s*(?:int\s+\w+\s*)?\)/;

  for (let i = 0; i < maskedLines.length; i++) {
    const line = maskedLines[i] ?? '';
    const m = methodRe.exec(line);
    if (!m || !PERF_CRITICAL_METHODS.has(m[1])) continue;

    // Locate opening brace or expression-body arrow (`=>`), allowing only whitespace in between
    let openLine = -1;
    let openCol = -1;
    let arrowLine = -1;
    let arrowCol = -1;
    let aborted = false;
    for (let look = i; look <= Math.min(maskedLines.length - 1, i + 2) && !aborted; look++) {
      const ln = maskedLines[look] ?? '';
      let c = look === i ? m.index + m[0].length : 0;
      while (c < ln.length) {
        const ch = ln[c];
        if (/\s/.test(ch)) {
          c++;
          continue;
        }
        if (ch === '{') {
          openLine = look;
          openCol = c;
          break;
        }
        if (ch === '=' && ln[c + 1] === '>') {
          arrowLine = look;
          arrowCol = c;
          break;
        }
        aborted = true;
        break;
      }
      if (openLine !== -1 || arrowLine !== -1) break;
    }

    if (openLine !== -1) {
      const endLine = findMatchingBraceEndLine(maskedLines, openLine, openCol);
      blocks.push({ startLine: openLine, endLine, headerName: m[1] });
      i = endLine;
    } else if (arrowLine !== -1) {
      const endLine = findExpressionBodySemiLine(maskedLines, arrowLine, arrowCol);
      blocks.push({ startLine: arrowLine, endLine, headerName: m[1] });
      i = endLine;
    }
  }
  return blocks;
}

export function findAttributedBlocks(
  maskedLines: string[],
  attrPattern: RegExp,
  skipClassDeclarations = false,
): BraceBlock[] {
  const blocks: BraceBlock[] = [];
  for (let i = 0; i < maskedLines.length; i++) {
    const line = maskedLines[i] ?? '';
    const attrMatch = attrPattern.exec(line);
    if (!attrMatch) continue;

    let openLine = -1;
    let openCol = -1;
    let arrowLine = -1;
    let arrowCol = -1;
    let aborted = false;
    let bracketDepth = 0;
    for (let look = i; look <= Math.min(maskedLines.length - 1, i + 5) && !aborted; look++) {
      const ln = maskedLines[look] ?? '';
      const startCol = look === i ? attrMatch.index : 0;
      for (let c = startCol; c < ln.length; c++) {
        const ch = ln[c];
        if (ch === '[') {
          bracketDepth++;
        } else if (ch === ']' && bracketDepth > 0) {
          bracketDepth--;
        } else if (bracketDepth === 0) {
          if (ch === '{') {
            openLine = look;
            openCol = c;
            break;
          }
          if (ch === '=' && ln[c + 1] === '>') {
            arrowLine = look;
            arrowCol = c;
            break;
          }
          if (ch === ';') {
            aborted = true;
            break;
          }
        }
      }
      if (openLine !== -1 || arrowLine !== -1) break;
    }

    if (openLine !== -1) {
      if (skipClassDeclarations) {
        const headerChunks: string[] = [];
        for (let h = i; h <= openLine; h++) {
          const ln = maskedLines[h] ?? '';
          headerChunks.push(h === openLine ? ln.slice(0, openCol) : ln);
        }
        if (/\bclass\s+[A-Za-z_]/.test(headerChunks.join(' '))) {
          continue;
        }
      }
      const endLine = findMatchingBraceEndLine(maskedLines, openLine, openCol);
      blocks.push({ startLine: openLine, endLine, headerName: 'BurstCompile' });
      i = endLine;
    } else if (arrowLine !== -1) {
      const endLine = findExpressionBodySemiLine(maskedLines, arrowLine, arrowCol);
      blocks.push({ startLine: arrowLine, endLine, headerName: 'BurstCompile' });
      i = endLine;
    }
  }
  return blocks;
}
