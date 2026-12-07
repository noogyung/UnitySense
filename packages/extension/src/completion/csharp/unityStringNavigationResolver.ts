import fs from 'node:fs';
import path from 'node:path';
import { normalizePathKey } from '../../../../unity-core/src/vfs/virtualPathResolver.ts';
import type { ProjectSettingsCache } from '../../contracts/index.ts';
import { isUnityEditorRunning } from '../../editor/unityEditorLauncher.ts';
import {
  extractDeclaredAnimatorVars,
  type UiToolkitElementRef,
} from '../strings/unityStringContextParser.ts';
import { escapeRegex, walkFilesFiltered } from './csharpInactiveSymbolParser.ts';
import {
  collectShaderFilesWithPackageCache,
  findAnimatorControllerTarget,
  findInputActionInProject,
  findMethodLocationInSourceText,
  findShaderPropertyInProject,
  type PureUnityStringNavigationResult,
} from './csharpDefineNavigationParser.ts';

export interface ResolveUnityStringNavigationParams {
  projectRoot: string;
  documentFilePath: string;
  beforeQuote: string;
  target: string;
  getDocumentText: () => string;
  getCache: () => ProjectSettingsCache;
  getUiToolkitElements?: () => readonly UiToolkitElementRef[];
  preferUnityEditor: boolean;
}

function findLineInProjectSettingsAsset(
  projectRoot: string,
  relAssetPath: string,
  patterns: readonly RegExp[],
): PureUnityStringNavigationResult | undefined {
  const fullPath = path.join(projectRoot, relAssetPath);
  if (!fs.existsSync(fullPath)) return undefined;
  try {
    const lines = fs.readFileSync(fullPath, 'utf8').split(/\r?\n/);
    for (const pat of patterns) {
      for (let i = 0; i < lines.length; i++) {
        if (pat.test(lines[i])) {
          return {
            kind: 'location',
            location: { filePath: fullPath, line: i, col: 0, length: 0 },
          };
        }
      }
    }
    return {
      kind: 'location',
      location: { filePath: fullPath, line: 0, col: 0, length: 0 },
    };
  } catch {
    return undefined;
  }
}

export function resolveUnityStringNavigationPure(
  params: ResolveUnityStringNavigationParams,
): PureUnityStringNavigationResult | undefined {
  const { projectRoot, documentFilePath, beforeQuote, target, preferUnityEditor } = params;
  const windowLines = beforeQuote.split(/\r?\n/).slice(-4).join(' ');

  // 1. StartCoroutine / StopCoroutine / Invoke / InvokeRepeating / CancelInvoke / IsInvoking
  if (
    /(?:StartCoroutine|StopCoroutine|Invoke|InvokeRepeating|CancelInvoke|IsInvoking)\s*\(\s*$/.test(
      windowLines,
    )
  ) {
    const localHit = findMethodLocationInSourceText(params.getDocumentText(), target);
    if (localHit) {
      return { kind: 'location', location: { filePath: documentFilePath, ...localHit } };
    }

    const currentDocKey = normalizePathKey(documentFilePath);
    const csFiles = [
      ...walkFilesFiltered(path.join(projectRoot, 'Assets'), (_, n) => n.endsWith('.cs')),
      ...walkFilesFiltered(path.join(projectRoot, 'Packages'), (_, n) => n.endsWith('.cs')),
    ];
    for (const csFile of csFiles) {
      if (normalizePathKey(csFile) === currentDocKey) continue;
      try {
        const text = fs.readFileSync(csFile, 'utf8');
        if (!text.includes(target)) continue;
        const hit = findMethodLocationInSourceText(text, target);
        if (hit) {
          return { kind: 'location', location: { filePath: csFile, ...hit } };
        }
      } catch {
        // Ignore unreadable script
      }
    }
    return undefined;
  }

  // 2. SceneManager.LoadScene / LoadSceneAsync / GetSceneByName
  if (/SceneManager\.(?:LoadScene|LoadSceneAsync|GetSceneByName)\s*\(\s*$/.test(windowLines)) {
    const normalizedTarget = target.replace(/\\/g, '/');
    const cache = params.getCache();
    let resolvedScenePath: string | null = null;

    for (const scene of cache.buildScenes) {
      const scenePathNorm = scene.path.replace(/\\/g, '/');
      if (
        scene.name === target ||
        scenePathNorm === normalizedTarget ||
        scenePathNorm === `${normalizedTarget}.unity` ||
        scenePathNorm === `Assets/${normalizedTarget}.unity`
      ) {
        const absScene = path.resolve(projectRoot, scene.path);
        if (fs.existsSync(absScene)) {
          resolvedScenePath = absScene;
          break;
        }
      }
    }

    if (!resolvedScenePath) {
      const unityFiles = walkFilesFiltered(
        path.join(projectRoot, 'Assets'),
        (_, n) => n.endsWith('.unity'),
      );
      for (const uFile of unityFiles) {
        const rel = path.relative(projectRoot, uFile).replace(/\\/g, '/');
        const base = path.basename(uFile, '.unity');
        if (
          base === target ||
          rel === normalizedTarget ||
          rel === `${normalizedTarget}.unity` ||
          rel === `Assets/${normalizedTarget}.unity`
        ) {
          resolvedScenePath = uFile;
          break;
        }
      }
    }

    if (resolvedScenePath) {
      if (preferUnityEditor && isUnityEditorRunning(projectRoot)) {
        return { kind: 'unity', targetPath: resolvedScenePath, label: target };
      }
      return {
        kind: 'location',
        location: { filePath: resolvedScenePath, line: 0, col: 0, length: 0 },
      };
    }
    return undefined;
  }

  // 3. Shader.Find
  if (/Shader\.Find\s*\(\s*$/.test(windowLines)) {
    const shaderFiles = collectShaderFilesWithPackageCache(projectRoot);
    const shaderDeclRe = new RegExp(`^\\s*Shader\\s+"(${escapeRegex(target)})"`, 'm');
    for (const sf of shaderFiles) {
      try {
        const text = fs.readFileSync(sf, 'utf8');
        const m = shaderDeclRe.exec(text);
        if (m) {
          const lineIdx = text.slice(0, m.index).split(/\r?\n/).length - 1;
          const lineStr = text.split(/\r?\n/)[lineIdx] ?? '';
          const col = Math.max(0, lineStr.indexOf(`"${target}"`));
          return {
            kind: 'location',
            location: { filePath: sf, line: lineIdx, col, length: 0 },
          };
        }
      } catch {
        // Ignore unreadable shader
      }
    }
    return undefined;
  }

  // 4. Resources.Load / LoadAsync / LoadAll
  if (/Resources\.(?:Load|LoadAsync|LoadAll)(?:<[^>]+>)?\s*\(\s*$/.test(windowLines)) {
    const normalizedRes = target.replace(/\\/g, '/').replace(/^\/+/, '');
    const roots = [path.join(projectRoot, 'Assets'), path.join(projectRoot, 'Packages')];
    for (const rootDir of roots) {
      const allFiles = walkFilesFiltered(rootDir, (_, n) => !n.endsWith('.meta'));
      for (const f of allFiles) {
        const norm = f.replace(/\\/g, '/');
        const marker = '/Resources/';
        const markerIdx = norm.lastIndexOf(marker);
        if (markerIdx < 0) continue;
        const afterRes = norm.slice(markerIdx + marker.length);
        const ext = path.extname(afterRes);
        const withoutExt = ext ? afterRes.slice(0, -ext.length) : afterRes;
        if (withoutExt === normalizedRes || afterRes === normalizedRes) {
          if (
            preferUnityEditor &&
            /\.(?:prefab|unity|controller|asset|mat|anim|overridecontroller|png|jpg|jpeg|tga|psd|fbx|obj|wav|mp3|ogg|mixer|ttf|otf|spriteatlas|rendertexture|physicmaterial|physicsmaterial2d)$/i.test(f) &&
            isUnityEditorRunning(projectRoot)
          ) {
            return { kind: 'unity', targetPath: f, label: path.basename(f) };
          }
          return {
            kind: 'location',
            location: { filePath: f, line: 0, col: 0, length: 0 },
          };
        }
      }
    }
    return undefined;
  }

  // 5. UI Toolkit .Q<T>("...") / .Query("...")
  if (/\.(?:Q|Query)(?:<[^>]+>)?\s*\(\s*(?:(?:name|className)\s*:\s*)?$/.test(windowLines)) {
    const allElems = params.getUiToolkitElements?.() ?? [];
    const workspaceElems = allElems.filter(
      (el) => !/[\\/](?:Library[\\/])?PackageCache[\\/]/i.test(el.assetPath),
    );
    const elems = workspaceElems.length > 0 ? workspaceElems : allElems;
    const preferClass = /\bclassName\s*:\s*$/.test(windowLines);
    const isUxml = (el: UiToolkitElementRef) => el.assetPath.toLowerCase().endsWith('.uxml');
    const matchEl =
      (preferClass
        ? elems.find((el) => el.className === target && isUxml(el)) ??
          elems.find((el) => el.className === target)
        : elems.find((el) => el.name === target && isUxml(el)) ??
          elems.find((el) => el.name === target) ??
          elems.find((el) => el.className === target && isUxml(el)) ??
          elems.find((el) => el.className === target));
    if (matchEl && fs.existsSync(matchEl.assetPath)) {
      return {
        kind: 'location',
        location: { filePath: matchEl.assetPath, line: matchEl.line, col: 0, length: 0 },
      };
    }
    return undefined;
  }

  // 6. URP / Material Shader Property (unambiguous shader/material methods)
  if (
    /Shader\.(?:PropertyToID|SetGlobalFloat|SetGlobalInt|SetGlobalInteger|SetGlobalColor|SetGlobalVector|SetGlobalTexture|SetGlobalMatrix|SetGlobalBuffer)\s*\(\s*$/.test(
      windowLines,
    ) ||
    /\.(?:SetColor|GetColor|SetVector|GetVector|SetTexture|GetTexture|SetInt|GetInt|SetBuffer|HasProperty|SetMatrix|GetMatrix)\s*\(\s*$/.test(
      windowLines,
    )
  ) {
    return findShaderPropertyInProject(projectRoot, target);
  }

  // 7. New Input System FindAction / FindActionMap / .actions["..."]
  if (
    /(?:FindAction|FindActionMap|SwitchCurrentActionMap)\s*\(\s*$/.test(windowLines) ||
    /\.actions\[\s*$/.test(windowLines)
  ) {
    return findInputActionInProject(projectRoot, target);
  }

  // 8. Animator Parameter / State & shared numeric Material/Animator methods
  if (
    /Animator\.StringToHash\s*\(\s*$/.test(windowLines) ||
    /\.(?:SetBool|GetBool|SetTrigger|ResetTrigger)\s*\(\s*$/.test(windowLines)
  ) {
    return findAnimatorControllerTarget(
      projectRoot,
      params.getCache(),
      target,
      /Animator\.StringToHash\s*\(\s*$/.test(windowLines),
      preferUnityEditor,
    );
  }

  if (/\.(?:Play|CrossFade|CrossFadeInFixedTime|IsName)\s*\(\s*$/.test(windowLines)) {
    return findAnimatorControllerTarget(projectRoot, params.getCache(), target, true, preferUnityEditor);
  }

  const sharedNumericMethod =
    /(?:this\.)?([A-Za-z_][A-Za-z0-9_]*|GetComponent(?:InChildren|InParent)?<\s*(?:UnityEngine\.)?Animator\s*>\s*\(\s*\))\.(?:SetFloat|GetFloat|SetInteger|GetInteger)\s*\(\s*$/.exec(
      windowLines,
    );
  if (sharedNumericMethod || /\.(?:SetFloat|GetFloat|SetInteger|GetInteger)\s*\(\s*$/.test(windowLines)) {
    const receiver = sharedNumericMethod?.[1] ?? '';
    const animatorVars = extractDeclaredAnimatorVars(params.getDocumentText());
    const looksLikeAnimator =
      animatorVars.has(receiver) ||
      /(?:^_?(?:anim|animator|Animator)[A-Za-z0-9_]*$|Animator\s*>\s*\(\s*\)$)/.test(receiver);
    if (looksLikeAnimator) {
      return (
        findAnimatorControllerTarget(projectRoot, params.getCache(), target, false, preferUnityEditor) ??
        findShaderPropertyInProject(projectRoot, target)
      );
    }
    return (
      findShaderPropertyInProject(projectRoot, target) ??
      findAnimatorControllerTarget(projectRoot, params.getCache(), target, false, preferUnityEditor)
    );
  }

  // 9. Tag / Layer / SortingLayer / Legacy Input
  if (
    /(?:CompareTag|FindGameObjectWithTag|FindGameObjectsWithTag|FindWithTag)\s*\(\s*$/.test(windowLines) ||
    /\.tag\s*(?:==|!=|=)\s*$/.test(windowLines)
  ) {
    return findLineInProjectSettingsAsset(projectRoot, path.join('ProjectSettings', 'TagManager.asset'), [
      new RegExp(`^\\s*-\\s*${escapeRegex(target)}\\s*$`),
      /^\s*tags\s*:/,
    ]);
  }

  if (/(?:LayerMask\.(?:NameToLayer|GetMask)|SortingLayer\.NameToID)\s*\(\s*$/.test(windowLines)) {
    return findLineInProjectSettingsAsset(projectRoot, path.join('ProjectSettings', 'TagManager.asset'), [
      new RegExp(`^\\s*-\\s*${escapeRegex(target)}\\s*$`),
      new RegExp(`^\\s*(?:-\\s*)?name:\\s*${escapeRegex(target)}\\s*$`),
      /^\s*layers\s*:/,
    ]);
  }

  if (/Input\.(?:GetAxis|GetAxisRaw|GetButton|GetButtonDown|GetButtonUp)\s*\(\s*$/.test(windowLines)) {
    return findLineInProjectSettingsAsset(projectRoot, path.join('ProjectSettings', 'InputManager.asset'), [
      new RegExp(`^\\s*m_Name:\\s*${escapeRegex(target)}\\s*$`),
    ]);
  }

  return undefined;
}
