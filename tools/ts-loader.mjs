import fs from 'node:fs';
import path from 'node:path';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');

const TEST_SHIMS = new Map([
  ['vscode', path.join(ROOT, 'tools', 'test-shims', 'vscode', 'index.mjs')],
  ['vitest', path.join(ROOT, 'tools', 'test-shims', 'vitest', 'index.mjs')],
]);

function stripQueryAndHash(specifier) {
  return specifier.split('?')[0].split('#')[0];
}

function tryResolveTsFile(candidatePath) {
  if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
    return candidatePath;
  }
  if (candidatePath.endsWith('.js')) {
    const tsPath = candidatePath.slice(0, -3) + '.ts';
    if (fs.existsSync(tsPath) && fs.statSync(tsPath).isFile()) {
      return tsPath;
    }
  }
  if (candidatePath.endsWith('.mjs')) {
    const mtsPath = candidatePath.slice(0, -4) + '.mts';
    if (fs.existsSync(mtsPath) && fs.statSync(mtsPath).isFile()) {
      return mtsPath;
    }
  }
  for (const ext of ['.ts', '.mts', '.js', '.mjs']) {
    const withExt = candidatePath + ext;
    if (fs.existsSync(withExt) && fs.statSync(withExt).isFile()) {
      return withExt;
    }
  }
  if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isDirectory()) {
    for (const indexFile of ['index.ts', 'index.mts', 'index.js', 'index.mjs']) {
      const idx = path.join(candidatePath, indexFile);
      if (fs.existsSync(idx) && fs.statSync(idx).isFile()) {
        return idx;
      }
    }
  }
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const shimTarget = TEST_SHIMS.get(specifier);
    if (shimTarget && fs.existsSync(shimTarget)) {
      return {
        url: pathToFileURL(shimTarget).href,
        shortCircuit: true,
      };
    }

    const cleanSpec = stripQueryAndHash(specifier);
    if (
      cleanSpec.startsWith('./') ||
      cleanSpec.startsWith('../') ||
      cleanSpec.startsWith('file://')
    ) {
      const parentPath = context.parentURL
        ? fileURLToPath(context.parentURL)
        : path.join(process.cwd(), 'index.js');
      const targetPath = cleanSpec.startsWith('file://')
        ? fileURLToPath(cleanSpec)
        : path.resolve(path.dirname(parentPath), cleanSpec);
      const resolved = tryResolveTsFile(targetPath);
      if (resolved) {
        return {
          url: pathToFileURL(resolved).href,
          shortCircuit: true,
        };
      }
    }
    return nextResolve(specifier, context);
  },

  load(url, context, nextLoad) {
    let pathname = url;
    try {
      pathname = new URL(url).pathname;
    } catch {
      pathname = stripQueryAndHash(url);
    }
    if (pathname.endsWith('.ts') || pathname.endsWith('.mts')) {
      const filePath = fileURLToPath(url);
      const rawSource = fs.readFileSync(filePath, 'utf8');
      const transformed = stripTypeScriptTypes(rawSource, {
        mode: 'transform',
        sourceUrl: url,
      });
      return {
        format: 'module',
        source: transformed,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});
