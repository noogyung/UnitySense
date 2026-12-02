import {
  CSHARP_KEYWORDS,
  type CSharpDiagnosticContext,
  type HoverTypeKind,
  KNOWN_BLITTABLE_OR_UNMANAGED_TYPES,
  KNOWN_MANAGED_REFERENCE_TYPES,
  type PureDiagnostic,
  findAttributedBlocks,
  makePureDiag,
} from './csharpDiagnosticTypes.ts';
import { findInterpolatedStringStarts } from './interpolatedStringScanner.ts';

/**
 * Collects Tag, Layer, and Build Scene validation diagnostics (UB3002, UB3003).
 */
export function collectUnitySerializationAndSceneDiagnostics(ctx: CSharpDiagnosticContext): PureDiagnostic[] {
  const diags: PureDiagnostic[] = [];
  const { lines, maskedLines, cache } = ctx;

  const tagCallRe = /\bCompareTag\s*\(\s*"([^"]+)"\s*\)|\.tag\s*(?:==|!=|=)\s*"([^"]+)"/g;
  const layerCallRe = /\bLayerMask\.(?:NameToLayer|GetMask)\s*\(\s*"([^"]+)"/g;
  const sceneCallRe = /\bSceneManager\.(?:LoadScene|LoadSceneAsync)\s*\(\s*"([^"]+)"/g;

  const validTags = new Set(cache.tags);
  const validLayers = new Set(cache.layers.map((l) => l.name));
  const enabledSceneNames = new Set<string>();
  const enabledScenePaths = new Set<string>();
  for (const sc of cache.buildScenes) {
    if (!sc.enabled) continue;
    enabledSceneNames.add(sc.name);
    enabledScenePaths.add(sc.path);
    enabledScenePaths.add(sc.path.replace(/^Assets\//i, '').replace(/\.unity$/i, ''));
  }

  for (let l = 0; l < lines.length; l++) {
    const rawLine = lines[l] ?? '';
    const mLine = maskedLines[l] ?? '';
    if (!rawLine.includes('"')) continue;

    // UB3002: Tag
    if (validTags.size > 0) {
      tagCallRe.lastIndex = 0;
      let tm: RegExpExecArray | null;
      while ((tm = tagCallRe.exec(rawLine)) !== null) {
        if ((mLine[tm.index] ?? ' ') === ' ') continue;
        const tagVal = tm[1] ?? tm[2];
        if (tagVal && !validTags.has(tagVal)) {
          diags.push(
            makePureDiag(
              l,
              tm.index,
              tm[0].length,
              `[UnitySense] 태그 '${tagVal}'은(는) ProjectSettings/TagManager.asset에 등록되어 있지 않습니다.`,
              'warning',
              'UB3002',
            ),
          );
        }
      }
    }

    // UB3002: Layer
    if (validLayers.size > 0) {
      layerCallRe.lastIndex = 0;
      let lm: RegExpExecArray | null;
      while ((lm = layerCallRe.exec(rawLine)) !== null) {
        if ((mLine[lm.index] ?? ' ') === ' ') continue;
        const layerVal = lm[1];
        if (layerVal && !validLayers.has(layerVal)) {
          diags.push(
            makePureDiag(
              l,
              lm.index,
              lm[0].length,
              `[UnitySense] 레이어 '${layerVal}'은(는) ProjectSettings/TagManager.asset에 등록되어 있지 않습니다.`,
              'warning',
              'UB3002',
            ),
          );
        }
      }
    }

    // UB3003: Scene
    if (enabledSceneNames.size > 0) {
      sceneCallRe.lastIndex = 0;
      let scm: RegExpExecArray | null;
      while ((scm = sceneCallRe.exec(rawLine)) !== null) {
        if ((mLine[scm.index] ?? ' ') === ' ') continue;
        const sceneVal = scm[1];
        if (
          sceneVal &&
          !enabledSceneNames.has(sceneVal) &&
          !enabledScenePaths.has(sceneVal) &&
          !enabledScenePaths.has(sceneVal.replace(/\.unity$/i, ''))
        ) {
          diags.push(
            makePureDiag(
              l,
              scm.index,
              scm[0].length,
              `[UnitySense] 씬 '${sceneVal}'은(는) EditorBuildSettings.asset의 활성화된 빌드 씬 목록에 없습니다.`,
              'warning',
              'UB3003',
            ),
          );
        }
      }
    }
  }

  return diags;
}

/**
 * Collects [BurstCompile] diagnostics (UB2001~UB2004).
 */
export async function collectUnityBurstDiagnostics(
  ctx: CSharpDiagnosticContext,
): Promise<PureDiagnostic[]> {
  const { text, maskedLines, activeMaskedText, inactiveLineSet, hoverResolver } = ctx;
  if (!/\[\s*BurstCompile\b/.test(activeMaskedText)) {
    return [];
  }

  const diags: PureDiagnostic[] = [];
  const burstBlocks = findAttributedBlocks(maskedLines, /\[\s*BurstCompile\b/, true);
  const discardBlocks = findAttributedBlocks(maskedLines, /\[\s*BurstDiscard\b/, false);
  const interpolatedStarts = findInterpolatedStringStarts(text);
  const isInDiscard = (line: number) =>
    discardBlocks.some((db) => line >= db.startLine && line <= db.endLine);

  const typeKindCache = new Map<string, HoverTypeKind>();
  const resolveType = async (
    line: number,
    col: number,
    typeName: string,
  ): Promise<HoverTypeKind> => {
    if (KNOWN_BLITTABLE_OR_UNMANAGED_TYPES.has(typeName)) return 'struct';
    if (KNOWN_MANAGED_REFERENCE_TYPES.has(typeName)) return 'class';
    const cached = typeKindCache.get(typeName);
    if (cached) return cached;
    const resolved = await hoverResolver(line, col, typeName);
    typeKindCache.set(typeName, resolved);
    return resolved;
  };

  const exceptionRe = /\b(try|catch|throw)\b/g;
  const managedStringRe = /\bstring\b|\bString\b/g;
  const newTypeRe = /\bnew\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<(?:[^<>]|<(?:[^<>]|<[^<>]*>)*>)+>)?\s*(\(|\{|\[)/g;
  const castTypeRe = /\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*[A-Za-z_(]/g;
  const declTypeRe = /^\s*(?:(?:public|private|protected|internal|readonly|static)\s+)*([A-Za-z_][A-Za-z0-9_]*)(?:<[^>]+>)?\s+[A-Za-z_][A-Za-z0-9_]*\s*[;=,)]/;

  for (const block of burstBlocks) {
    for (let l = block.startLine; l <= block.endLine; l++) {
      if (isInDiscard(l) || inactiveLineSet.has(l)) continue;
      const mLine = maskedLines[l] ?? '';

      // UB2004: try/catch/throw
      exceptionRe.lastIndex = 0;
      let em: RegExpExecArray | null;
      while ((em = exceptionRe.exec(mLine)) !== null) {
        diags.push(
          makePureDiag(
            l,
            em.index,
            em[1].length,
            `[UnitySense] [BurstCompile] 컨텍스트 내부에서 예외 처리 구문 '${em[1]}'은(는) 지원되지 않습니다.`,
            'warning',
            'UB2004',
          ),
        );
      }

      // UB2003: managed string type or interpolated string
      managedStringRe.lastIndex = 0;
      let stm: RegExpExecArray | null;
      while ((stm = managedStringRe.exec(mLine)) !== null) {
        diags.push(
          makePureDiag(
            l,
            stm.index,
            stm[0].length,
            `[UnitySense] [BurstCompile] 컨텍스트 내부에서 관리 문자열('${stm[0]}')은 허용되지 않습니다. FixedString을 사용하세요.`,
            'error',
            'UB2003',
          ),
        );
      }
      for (const interp of interpolatedStarts.get(l) ?? []) {
        diags.push(
          makePureDiag(
            l,
            interp.col,
            interp.length,
            `[UnitySense] [BurstCompile] 컨텍스트 내부에서 문자열 보간($"...")은 허용되지 않습니다.`,
            'error',
            'UB2003',
          ),
        );
      }

      // UB2001 / UB2002: `new Type(...)` or `new Type[...]`
      newTypeRe.lastIndex = 0;
      let nm: RegExpExecArray | null;
      while ((nm = newTypeRe.exec(mLine)) !== null) {
        const typeName = nm[1];
        const openDelim = nm[2];
        const typeCol = nm.index + nm[0].indexOf(typeName);
        if (openDelim === '[') {
          diags.push(
            makePureDiag(
              l,
              typeCol,
              typeName.length,
              `[UnitySense] [BurstCompile] 컨텍스트 내부에서 관리 배열('new ${typeName}[]') 할당은 사용할 수 없습니다.`,
              'error',
              'UB2001',
            ),
          );
          continue;
        }
        if (CSHARP_KEYWORDS.has(typeName)) continue;
        const kind = await resolveType(l, typeCol, typeName);
        if (kind === 'class' || kind === 'delegate') {
          diags.push(
            makePureDiag(
              l,
              typeCol,
              typeName.length,
              `[UnitySense] [BurstCompile] 컨텍스트 내부에서 참조 타입 '${typeName}'은(는) 사용할 수 없습니다.`,
              'error',
              'UB2001',
            ),
          );
        }
      }

      // UB2002: explicit cast to object/interface (boxing)
      castTypeRe.lastIndex = 0;
      let cm: RegExpExecArray | null;
      while ((cm = castTypeRe.exec(mLine)) !== null) {
        const typeName = cm[1];
        if (CSHARP_KEYWORDS.has(typeName) && typeName !== 'object') continue;
        const typeCol = cm.index + cm[0].indexOf(typeName);
        if (typeName === 'object' || typeName === 'Object') {
          diags.push(
            makePureDiag(
              l,
              typeCol,
              typeName.length,
              `[UnitySense] [BurstCompile] 컨텍스트 내부에서 '${typeName}'(으)로의 박싱(Boxing)은 금지됩니다.`,
              'error',
              'UB2002',
            ),
          );
        } else {
          const kind = await resolveType(l, typeCol, typeName);
          if (kind === 'interface') {
            diags.push(
              makePureDiag(
                l,
                typeCol,
                typeName.length,
                `[UnitySense] [BurstCompile] 컨텍스트 내부에서 인터페이스 '${typeName}'(으)로의 박싱(Boxing)은 금지됩니다.`,
                'error',
                'UB2002',
              ),
            );
          }
        }
      }

      // UB2001: field / local variable declaration with reference type
      const dm = declTypeRe.exec(mLine);
      if (dm) {
        const typeName = dm[1];
        if (typeName !== 'string' && typeName !== 'String' && !CSHARP_KEYWORDS.has(typeName)) {
          const typeCol = dm.index + dm[0].indexOf(typeName);
          const kind = await resolveType(l, typeCol, typeName);
          if (kind === 'class' || kind === 'delegate') {
            diags.push(
              makePureDiag(
                l,
                typeCol,
                typeName.length,
                `[UnitySense] [BurstCompile] 컨텍스트 내부에서 참조 타입 '${typeName}'은(는) 사용할 수 없습니다.`,
                'error',
                'UB2001',
              ),
            );
          } else if (kind === 'interface') {
            diags.push(
              makePureDiag(
                l,
                typeCol,
                typeName.length,
                `[UnitySense] [BurstCompile] 컨텍스트 내부에서 인터페이스 '${typeName}' 사용(박싱 위험)은 금지됩니다.`,
                'error',
                'UB2002',
              ),
            );
          }
        }
      }
    }
  }

  return diags;
}
