import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ROOT, walkFiles } from './fsUtils.mjs';

export function cmdInstall() {
  const required = [
    'package.json',
    'pnpm-workspace.yaml',
    'tsconfig.base.json',
    'UnityBrain.sln',
    'packages/extension/src/contracts/index.ts',
    'tools/test-shims/vitest/index.mjs',
    'tools/test-shims/vscode/index.mjs',
    'node_modules/typescript/bin/tsc',
    'node_modules/esbuild/package.json',
    'node_modules/fast-xml-parser/package.json',
    'node_modules/vscode-jsonrpc/package.json',
    'node_modules/vscode-languageserver/package.json',
    'node_modules/vscode-languageserver-textdocument/package.json',
    'node_modules/vscode-languageclient/package.json',
  ];
  const missing = required.filter((rel) => !fs.existsSync(path.join(ROOT, rel)));
  if (missing.length > 0) {
    console.error('Missing workspace files (run npm install first):', missing.join(', '));
    process.exit(1);
  }
  const dotnetVer = execFileSync('dotnet', ['--version'], { encoding: 'utf8' }).trim();
  console.log(`Workspace ready. Node ${process.version}, .NET SDK ${dotnetVer}`);
}

export function cmdExtractApi() {
  const loaderUrl = pathToFileURL(path.join(ROOT, 'tools', 'ts-loader.mjs')).href;
  const scriptPath = path.join(ROOT, 'tools', 'api-extractor', 'src', 'index.ts');
  const res = spawnSync(
    process.execPath,
    ['--no-warnings', '--import', loaderUrl, scriptPath],
    { cwd: ROOT, stdio: 'inherit' },
  );
  process.exit(res.status ?? 1);
}

export function cmdTypecheck() {
  const tsFiles = [
    ...walkFiles(path.join(ROOT, 'packages'), (f) => f.endsWith('.ts') || f.endsWith('.mts')),
    ...walkFiles(path.join(ROOT, 'tools'), (f) => f.endsWith('.ts') || f.endsWith('.mts')),
  ];
  const unityCoreSrc = path.join(ROOT, 'packages', 'unity-core', 'src');
  if (fs.existsSync(unityCoreSrc)) {
    const coreFiles = walkFiles(unityCoreSrc, (f) => f.endsWith('.ts') || f.endsWith('.mts'));
    for (const cf of coreFiles) {
      if (!tsFiles.includes(cf)) tsFiles.push(cf);
    }
  }

  const jsonFiles = [
    ...walkFiles(path.join(ROOT, 'schemas'), (f) => f.endsWith('.json')),
    path.join(ROOT, 'package.json'),
    path.join(ROOT, 'packages', 'extension', 'package.json'),
    path.join(ROOT, 'packages', 'extension', 'language-configuration.json'),
    path.join(ROOT, 'packages', 'extension', 'resources', 'unity-api.json'),
    ...walkFiles(path.join(ROOT, 'packages', 'extension', 'syntaxes'), (f) => f.endsWith('.json')),
    ...walkFiles(path.join(ROOT, 'packages', 'extension', 'snippets'), (f) => f.endsWith('.json')),
  ].filter((jf) => fs.existsSync(jf));

  const errors = [];
  for (const jf of jsonFiles) {
    try {
      JSON.parse(fs.readFileSync(jf, 'utf8'));
    } catch (err) {
      errors.push(`${path.relative(ROOT, jf)}: JSON parse error: ${err.message}`);
    }
  }

  const tscBin = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  if (!fs.existsSync(tscBin)) {
    console.error('Typecheck failed: node_modules/typescript/bin/tsc not found. Run npm install.');
    process.exit(1);
  }

  const tsConfigs = [
    'packages/extension/tsconfig.json',
    'packages/shader-lsp/tsconfig.json',
    'tools/api-extractor/tsconfig.json',
  ];
  if (fs.existsSync(path.join(ROOT, 'packages', 'unity-core', 'tsconfig.json'))) {
    tsConfigs.push('packages/unity-core/tsconfig.json');
  }

  for (const cfg of tsConfigs) {
    const res = spawnSync(process.execPath, [tscBin, '-p', cfg, '--noEmit'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    if (res.status !== 0) {
      errors.push(`tsc -p ${cfg} failed:\n${res.stdout}\n${res.stderr}`);
    }
  }

  if (errors.length > 0) {
    console.error('Typecheck failed:\n' + errors.join('\n'));
    process.exit(1);
  }
  console.log(`Typecheck passed (tsc --noEmit): ${tsFiles.length} TypeScript files, ${jsonFiles.length} JSON files.`);
}

export function cmdTest(filterArg) {
  const searchRoots = [];
  if (!filterArg || filterArg === 'all') {
    searchRoots.push(path.join(ROOT, 'packages'), path.join(ROOT, 'tools'));
  } else if (filterArg === 'api-extractor') {
    searchRoots.push(path.join(ROOT, 'tools', 'api-extractor'));
  } else {
    searchRoots.push(path.join(ROOT, 'packages', filterArg));
  }

  const testFiles = searchRoots.flatMap((dir) =>
    walkFiles(dir, (_full, name) => name.endsWith('.test.ts')),
  );

  if (testFiles.length === 0) {
    console.error(`No test files found for filter '${filterArg ?? 'all'}'.`);
    process.exit(1);
  }

  const loaderUrl = pathToFileURL(path.join(ROOT, 'tools', 'ts-loader.mjs')).href;
  const res = spawnSync(
    process.execPath,
    ['--no-warnings', '--import', loaderUrl, '--test', '--test-force-exit', ...testFiles],
    { cwd: ROOT, stdio: 'inherit' },
  );
  process.exit(res.status ?? 1);
}
