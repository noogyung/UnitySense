import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SAFE_CREATE_META_EXTENSIONS = new Set([
  '.cs',
  '.shader',
  '.urtshader',
  '.hlsl',
  '.hlsli',
  '.cginc',
  '.cg',
  '.compute',
  '.hlslinc',
  '.raytrace',
  '.fx',
  '.fxh',
  '.asmdef',
  '.asmref',
  '.uxml',
  '.uss',
  '.txt',
  '.json',
  '.md',
]);

export function isEligibleUnityPath(projectRoot: string, targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  const rel = path.relative(projectRoot, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return false;
  }

  const segments = rel.split(/[\\/]/).filter(Boolean);
  if (segments.length < 2) {
    // Root folders like "Assets" or "Packages" themselves don't carry a peer .meta file.
    return false;
  }

  const top = segments[0].toLowerCase();
  if (top !== 'assets' && top !== 'packages') {
    return false;
  }
  if (top === 'packages' && segments.length < 3) {
    // Packages/manifest.json and Packages/packages-lock.json do not have .meta files
    return false;
  }

  for (const seg of segments) {
    if (seg.startsWith('.') || seg.endsWith('~') || seg.endsWith('.tmp')) {
      return false;
    }
  }

  const leaf = segments[segments.length - 1].toLowerCase();
  if (leaf.endsWith('.meta')) {
    return false;
  }

  return true;
}

export function collectParentDirectoryMetaPaths(assetPath: string, projectRoot: string): string[] {
  const ancestors: string[] = [];
  let current = path.dirname(path.resolve(assetPath));
  while (isEligibleUnityPath(projectRoot, current)) {
    ancestors.push(current);
    const next = path.dirname(current);
    if (next === current) break;
    current = next;
  }
  ancestors.reverse();
  return ancestors;
}

export function collectMissingMetaTargetPaths(entryPath: string, projectRoot: string): string[] {
  const targets: string[] = [entryPath];
  try {
    const stat = fs.statSync(entryPath);
    if (stat.isDirectory()) {
      const visitedRealDirs = new Set<string>();
      const stack = [entryPath];
      while (stack.length > 0) {
        const dir = stack.pop()!;
        let realDir: string;
        try {
          realDir = fs.realpathSync(dir);
        } catch {
          continue;
        }
        const dirKey = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
        if (visitedRealDirs.has(dirKey)) continue;
        visitedRealDirs.add(dirKey);

        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const child of entries) {
          if (child.name.startsWith('.') || child.name.endsWith('.meta')) continue;
          const full = path.join(dir, child.name);
          if (!isEligibleUnityPath(projectRoot, full)) continue;
          if (child.isDirectory()) {
            targets.push(full);
            stack.push(full);
          } else if (child.isSymbolicLink()) {
            try {
              const childStat = fs.statSync(full);
              targets.push(full);
              if (childStat.isDirectory()) {
                stack.push(full);
              }
            } catch {
              // Ignore broken symlinks
            }
          } else {
            targets.push(full);
          }
        }
      }
    }
  } catch {
    // Ignore missing entry
  }
  return targets;
}

export function findOrphanMetaPaths(projectRoot: string): string[] {
  const orphans: string[] = [];
  const scanDirs = [path.join(projectRoot, 'Assets'), path.join(projectRoot, 'Packages')];

  for (const rootDir of scanDirs) {
    if (!fs.existsSync(rootDir)) continue;
    const stack = [rootDir];
    while (stack.length > 0) {
      const dir = stack.pop();
      if (!dir) continue;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if ((entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith('.meta')) {
          if (entry.isSymbolicLink()) {
            try {
              if (fs.statSync(full).isDirectory()) continue;
            } catch {
              // Broken symlink to .meta still counts as file-like orphan candidate
            }
          }
          const peerPath = full.slice(0, -'.meta'.length);
          let peerExists = false;
          try {
            fs.lstatSync(peerPath);
            peerExists = true;
          } catch {
            peerExists = false;
          }
          if (isEligibleUnityPath(projectRoot, peerPath) && !peerExists) {
            orphans.push(full);
          }
        }
      }
    }
  }

  return orphans;
}

export function generateUnityGuid(): string {
  return crypto.randomUUID().replace(/-/g, '').toLowerCase();
}

export function buildMetaContent(assetPath: string, guid: string, isDirectory: boolean): string {
  if (isDirectory) {
    return [
      'fileFormatVersion: 2',
      `guid: ${guid}`,
      'folderAsset: yes',
      'DefaultImporter:',
      '  externalObjects: {}',
      '  userData: ',
      '  assetBundleName: ',
      '  assetBundleVariant: ',
      '',
    ].join('\n');
  }

  const ext = path.extname(assetPath).toLowerCase();
  if (ext === '.cs') {
    return [
      'fileFormatVersion: 2',
      `guid: ${guid}`,
      'MonoImporter:',
      '  externalObjects: {}',
      '  serializedVersion: 2',
      '  defaultReferences: []',
      '  executionOrder: 0',
      '  icon: {instanceID: 0}',
      '  userData: ',
      '  assetBundleName: ',
      '  assetBundleVariant: ',
      '',
    ].join('\n');
  }

  if (ext === '.shader' || ext === '.compute') {
    return [
      'fileFormatVersion: 2',
      `guid: ${guid}`,
      'ShaderImporter:',
      '  externalObjects: {}',
      '  defaultTextures: []',
      '  nonModifiableTextures: []',
      '  userData: ',
      '  assetBundleName: ',
      '  assetBundleVariant: ',
      '',
    ].join('\n');
  }

  if (ext === '.asmdef') {
    return [
      'fileFormatVersion: 2',
      `guid: ${guid}`,
      'AssemblyDefinitionImporter:',
      '  externalObjects: {}',
      '  userData: ',
      '  assetBundleName: ',
      '  assetBundleVariant: ',
      '',
    ].join('\n');
  }

  if (ext === '.asmref') {
    return [
      'fileFormatVersion: 2',
      `guid: ${guid}`,
      'AssemblyDefinitionReferenceImporter:',
      '  externalObjects: {}',
      '  userData: ',
      '  assetBundleName: ',
      '  assetBundleVariant: ',
      '',
    ].join('\n');
  }

  if (ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.tga' || ext === '.psd') {
    return [
      'fileFormatVersion: 2',
      `guid: ${guid}`,
      'TextureImporter:',
      '  fileIDToRecycleName: {}',
      '  externalObjects: {}',
      '  serializedVersion: 13',
      '  userData: ',
      '  assetBundleName: ',
      '  assetBundleVariant: ',
      '',
    ].join('\n');
  }

  if (ext === '.wav' || ext === '.mp3' || ext === '.ogg') {
    return [
      'fileFormatVersion: 2',
      `guid: ${guid}`,
      'AudioImporter:',
      '  externalObjects: {}',
      '  serializedVersion: 4',
      '  userData: ',
      '  assetBundleName: ',
      '  assetBundleVariant: ',
      '',
    ].join('\n');
  }

  return [
    'fileFormatVersion: 2',
    `guid: ${guid}`,
    'DefaultImporter:',
    '  externalObjects: {}',
    '  userData: ',
    '  assetBundleName: ',
    '  assetBundleVariant: ',
    '',
  ].join('\n');
}
