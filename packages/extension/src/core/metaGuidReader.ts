import fs from 'node:fs';

const META_GUID_RE = /^\s*guid:\s*([0-9a-fA-F]{32})\b/m;

/** Extracts the 32-hex GUID from `.meta` file contents, or null if absent. */
function parseMetaGuidContent(content: string): string | null {
  const match = META_GUID_RE.exec(content);
  return match ? match[1].toLowerCase() : null;
}

/** Synchronously reads the 32-hex GUID from the sibling `.meta` file of an asset, or null if absent. */
export function readMetaGuidSync(assetPath: string): string | null {
  const metaPath = `${assetPath}.meta`;
  if (!fs.existsSync(metaPath)) return null;
  try {
    return parseMetaGuidContent(fs.readFileSync(metaPath, 'utf8'));
  } catch {
    return null;
  }
}

/** Asynchronously reads the 32-hex GUID from the sibling `.meta` file of an asset, or null if absent. */
export async function readMetaGuidAsync(assetPath: string): Promise<string | null> {
  const metaPath = `${assetPath}.meta`;
  try {
    return parseMetaGuidContent(await fs.promises.readFile(metaPath, 'utf8'));
  } catch {
    return null;
  }
}
