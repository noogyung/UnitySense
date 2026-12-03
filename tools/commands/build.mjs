import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { ROOT } from './fsUtils.mjs';

const rootRequire = createRequire(import.meta.url);

function loadEsbuild() {
  try {
    return rootRequire('esbuild');
  } catch (err) {
    console.error('esbuild not found. Run npm install first.', err);
    process.exit(1);
  }
}

export function cmdBuildAnalyzers() {
  const csproj = path.join(ROOT, 'analyzers', 'UnityBrain.Analyzers', 'UnityBrain.Analyzers.csproj');
  const buildArgs = ['build', csproj, '-c', 'Release', '-nodeReuse:false', '-p:UseSharedCompilation=false'];
  if (process.env.UseNuGetNetStandard === 'true') {
    buildArgs.push('-p:UseNuGetNetStandard=true');
  } else {
    buildArgs.push('--no-restore');
  }
  const res = spawnSync('dotnet', buildArgs, { cwd: ROOT, stdio: 'inherit' });
  if (res.status !== 0) process.exit(res.status ?? 1);

  const releaseRoot = path.join(ROOT, 'analyzers', 'UnityBrain.Analyzers', 'bin', 'Release');
  const preferred =
    process.env.UseNuGetNetStandard === 'true'
      ? path.join(releaseRoot, 'netstandard2.0', 'UnityBrain.Analyzers.dll')
      : null;
  const tfmDirs = fs.existsSync(releaseRoot)
    ? fs
        .readdirSync(releaseRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => path.join(releaseRoot, e.name, 'UnityBrain.Analyzers.dll'))
        .filter((p) => fs.existsSync(p))
    : [];
  tfmDirs.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  const dll = preferred && fs.existsSync(preferred) ? preferred : tfmDirs[0];
  if (!dll) {
    console.error('Analyzer DLL not found after build in:', releaseRoot);
    process.exit(1);
  }
  const destDir = path.join(ROOT, 'packages', 'extension', 'analyzers');
  fs.mkdirSync(destDir, { recursive: true });
  fs.copyFileSync(dll, path.join(destDir, 'UnityBrain.Analyzers.dll'));
  console.log(`Copied ${path.relative(ROOT, dll)} to packages/extension/analyzers/`);
}

export function cmdBuildDaemon() {
  const csproj = path.join(ROOT, 'packages', 'unity-daemon', 'UnityBrain.Daemon.csproj');
  const buildArgs = ['build', csproj, '-c', 'Release', '-nodeReuse:false', '-p:UseSharedCompilation=false'];
  if (process.env.UseNet8Release === 'true') {
    buildArgs.push('-p:UseNet8Release=true');
  } else if (process.env.UseNuGetNetStandard !== 'true') {
    buildArgs.push('--no-restore');
  }
  const res = spawnSync('dotnet', buildArgs, { cwd: ROOT, stdio: 'inherit' });
  if (res.status !== 0) process.exit(res.status ?? 1);

  const releaseRoot = path.join(ROOT, 'packages', 'unity-daemon', 'bin', 'Release');
  const net8Exists = fs.existsSync(path.join(releaseRoot, 'net8.0', 'UnityBrain.Daemon.dll'));
  const tfmCandidates = fs.existsSync(releaseRoot)
    ? fs
        .readdirSync(releaseRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory() && fs.existsSync(path.join(releaseRoot, e.name, 'UnityBrain.Daemon.dll')))
        .map((e) => ({
          tfm: e.name,
          mtimeMs: fs.statSync(path.join(releaseRoot, e.name, 'UnityBrain.Daemon.dll')).mtimeMs,
        }))
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
    : [];
  const chosenTfm =
    process.env.UseNet8Release === 'true' && net8Exists
      ? 'net8.0'
      : tfmCandidates[0]?.tfm;
  if (!chosenTfm) {
    console.error('No Release TFM directory containing UnityBrain.Daemon.dll found.');
    process.exit(1);
  }
  const sourceDir = path.join(releaseRoot, chosenTfm);
  const destDir = path.join(ROOT, 'packages', 'extension', 'bin', 'daemon');
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });

  const allowedFiles = ['UnityBrain.Daemon.dll', 'UnityBrain.Daemon.runtimeconfig.json'];
  for (const name of allowedFiles) {
    const src = path.join(sourceDir, name);
    if (!fs.existsSync(src)) {
      console.error('Missing daemon artifact:', src);
      process.exit(1);
    }
    fs.copyFileSync(src, path.join(destDir, name));
  }
  console.log(`Copied daemon artifacts (${chosenTfm}: ${allowedFiles.join(', ')}) to packages/extension/bin/daemon/`);
}

export function cmdBuildLsp() {
  const esbuild = loadEsbuild();
  const entry = path.join(ROOT, 'packages', 'shader-lsp', 'src', 'server.ts');
  const distDir = path.join(ROOT, 'packages', 'extension', 'dist', 'shader-lsp');
  fs.rmSync(distDir, { recursive: true, force: true });
  fs.mkdirSync(distDir, { recursive: true });
  const outfile = path.join(distDir, 'server.cjs');
  esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    sourcemap: true,
    define: { 'import.meta.url': 'undefined' },
    outfile,
    logLevel: 'warning',
  });
  console.log('Built shader-lsp (esbuild CJS bundle) -> packages/extension/dist/shader-lsp/server.cjs');
}

export function cmdBuildExtension() {
  cmdBuildLsp();
  const esbuild = loadEsbuild();
  const entry = path.join(ROOT, 'packages', 'extension', 'src', 'extension.ts');
  const distRoot = path.join(ROOT, 'packages', 'extension', 'dist');
  if (fs.existsSync(distRoot)) {
    for (const item of fs.readdirSync(distRoot)) {
      if (item !== 'shader-lsp') {
        fs.rmSync(path.join(distRoot, item), { recursive: true, force: true });
      }
    }
  }
  fs.mkdirSync(distRoot, { recursive: true });
  const outfile = path.join(distRoot, 'extension.cjs');
  esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    sourcemap: true,
    define: { 'import.meta.url': 'undefined' },
    external: ['vscode'],
    outfile,
    logLevel: 'warning',
  });
  const terminateSh = path.join(
    ROOT,
    'node_modules',
    'vscode-languageclient',
    'lib',
    'node',
    'terminateProcess.sh',
  );
  if (fs.existsSync(terminateSh)) {
    fs.copyFileSync(terminateSh, path.join(distRoot, 'terminateProcess.sh'));
  }
  console.log('Built extension (esbuild CJS bundle) -> packages/extension/dist/extension.cjs');
}

export function cmdBuildAll() {
  cmdBuildDaemon();
  cmdBuildExtension();
}
