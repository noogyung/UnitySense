import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ROOT, countLines, walkFiles } from './fsUtils.mjs';

const MAX_SOLID_MODULE_LINES = 450;

function checkLineRatchet(files, errors) {
  for (const file of files) {
    const lineCount = countLines(file);
    if (lineCount > MAX_SOLID_MODULE_LINES) {
      errors.push(
        `[LineRatchet] ${path.relative(ROOT, file)} has ${lineCount} lines (max ${MAX_SOLID_MODULE_LINES}).`,
      );
    }
  }
}

export function cmdVerifyInvariants() {
  const errors = [];

  // 1. Process Import Boundary: packages/shader-lsp/src/** must NEVER import 'vscode'
  const lspSrcRoot = path.join(ROOT, 'packages', 'shader-lsp', 'src');
  for (const file of walkFiles(lspSrcRoot, (f) => f.endsWith('.ts') || f.endsWith('.mts'))) {
    const src = fs.readFileSync(file, 'utf8');
    if (/(?:from\s+['"]vscode['"]|require\s*\(\s*['"]vscode['"]\s*\))/.test(src)) {
      errors.push(
        `[ProcessBoundary] ${path.relative(ROOT, file)} imports 'vscode' inside out-of-process shader-lsp.`,
      );
    }
  }

  // 1a. Pure Kernel ([PureKernel]): packages/unity-core/src/** must NEVER import 'vscode' or 'vscode-languageserver'
  const unityCoreRoot = path.join(ROOT, 'packages', 'unity-core', 'src');
  if (fs.existsSync(unityCoreRoot)) {
    const forbiddenKernelImportRe =
      /(?:from\s+['"](?:vscode|vscode-languageserver(?:\/[^'"]*)?)['"]|require\s*\(\s*['"](?:vscode|vscode-languageserver(?:\/[^'"]*)?)['"]\s*\))/;
    for (const file of walkFiles(unityCoreRoot, (f) => f.endsWith('.ts') || f.endsWith('.mts'))) {
      const src = fs.readFileSync(file, 'utf8');
      if (forbiddenKernelImportRe.test(src)) {
        errors.push(
          `[PureKernel] ${path.relative(ROOT, file)} must NOT import 'vscode' or 'vscode-languageserver'.`,
        );
      }
    }
  }

  // 1b. Package Boundary ([PackageBoundary]): extension/src <-> shader-lsp/src direct imports forbidden
  const extSrcRoot = path.join(ROOT, 'packages', 'extension', 'src');
  for (const file of walkFiles(extSrcRoot, (f) => f.endsWith('.ts') || f.endsWith('.mts'))) {
    const src = fs.readFileSync(file, 'utf8');
    if (/(?:from|import)\s*\(?['"][^'"]*shader-lsp[^'"]*['"]/.test(src)) {
      errors.push(
        `[PackageBoundary] ${path.relative(ROOT, file)} must NOT import from 'shader-lsp' (use unity-core).`,
      );
    }
  }
  for (const file of walkFiles(lspSrcRoot, (f) => f.endsWith('.ts') || f.endsWith('.mts'))) {
    const src = fs.readFileSync(file, 'utf8');
    if (/(?:from|import)\s*\(?['"][^'"]*extension\/src[^'"]*['"]/.test(src)) {
      errors.push(
        `[PackageBoundary] ${path.relative(ROOT, file)} must NOT import from 'extension/src' (use unity-core).`,
      );
    }
  }
  const coreSrcRoot = path.join(ROOT, 'packages', 'unity-core', 'src');
  for (const file of walkFiles(coreSrcRoot, (f) => f.endsWith('.ts') || f.endsWith('.mts'))) {
    const src = fs.readFileSync(file, 'utf8');
    if (/(?:from|import)\s*\(?['"][^'"]*(?:extension\/src|shader-lsp\/src)[^'"]*['"]/.test(src)) {
      errors.push(
        `[PackageBoundary] ${path.relative(ROOT, file)} must NOT import from 'extension/src' or 'shader-lsp/src'.`,
      );
    }
  }

  // 2. LSP Single Ownership: server.ts must NOT advertise documentSymbolProvider: true
  const serverPath = path.join(ROOT, 'packages', 'shader-lsp', 'src', 'server.ts');
  if (fs.existsSync(serverPath)) {
    const serverSrc = fs.readFileSync(serverPath, 'utf8');
    if (/\bdocumentSymbolProvider\s*:\s*true\b/.test(serverSrc)) {
      errors.push(
        `[SingleOwnership] packages/shader-lsp/src/server.ts advertises documentSymbolProvider: true (conflicts with ShaderDocumentSymbolProvider).`,
      );
    }
  }

  // 3. Pure-Module `vscode` Import Ban & Global File Line-Count Ratchet
  const pureFiles = [
    ...walkFiles(path.join(ROOT, 'packages', 'extension', 'src', 'shader', 'diagnostics'), (f) =>
      f.endsWith('.ts') && !f.endsWith('Adapter.ts'),
    ),
    path.join(ROOT, 'packages', 'extension', 'src', 'shader', 'shaderFallbackParser.ts'),
    ...walkFiles(path.join(ROOT, 'packages', 'extension', 'src', 'editor', 'preprocessor'), (f) =>
      f.endsWith('.ts'),
    ),
    ...walkFiles(path.join(ROOT, 'packages', 'extension', 'src', 'editor', 'indent'), (f) =>
      f.endsWith('.ts'),
    ),
    ...walkFiles(path.join(ROOT, 'packages', 'extension', 'src', 'analyzers', 'rules'), (f) =>
      f.endsWith('.ts'),
    ),
    ...walkFiles(path.join(ROOT, 'packages', 'extension', 'src', 'analyzers', 'fixes'), (f) =>
      f.endsWith('.ts'),
    ),
    ...walkFiles(path.join(ROOT, 'packages', 'extension', 'src', 'completion', 'csharp'), (f) =>
      f.endsWith('.ts'),
    ),
    ...walkFiles(path.join(ROOT, 'packages', 'extension', 'src', 'completion', 'events'), (f) =>
      f.endsWith('.ts'),
    ),
    ...walkFiles(path.join(ROOT, 'packages', 'extension', 'src', 'completion', 'strings'), (f) =>
      f.endsWith('.ts'),
    ),
    path.join(ROOT, 'packages', 'extension', 'src', 'shader', 'keywords', 'shaderKeywordParser.ts'),
    path.join(ROOT, 'packages', 'extension', 'src', 'shader', 'keywords', 'shaderKeywordState.ts'),
    path.join(ROOT, 'packages', 'extension', 'src', 'shader', 'keywords', 'shaderPreprocessorEvaluator.ts'),
    path.join(ROOT, 'packages', 'extension', 'src', 'shader', 'keywords', 'shaderDirectiveContext.ts'),
    path.join(ROOT, 'packages', 'extension', 'src', 'codelens', 'csharpDeclarationParser.ts'),
    path.join(ROOT, 'packages', 'extension', 'src', 'codelens', 'codeLensFormatter.ts'),
    path.join(ROOT, 'packages', 'extension', 'src', 'codelens', 'customInspectorParser.ts'),
    path.join(ROOT, 'packages', 'extension', 'src', 'codelens', 'customInspectorIndex.ts'),
    path.join(ROOT, 'packages', 'extension', 'src', 'theme', 'riderTokenColorPalette.ts'),
    path.join(ROOT, 'packages', 'extension', 'src', 'theme', 'riderThemeDiff.ts'),
    path.join(ROOT, 'packages', 'extension', 'src', 'watchers', 'unityProjectSettingsParser.ts'),
    path.join(ROOT, 'packages', 'extension', 'src', 'meta', 'unityMetaGenerator.ts'),
    path.join(ROOT, 'packages', 'extension', 'src', 'uitoolkit', 'uiToolkitCatalog.ts'),
    path.join(ROOT, 'packages', 'extension', 'src', 'editor', 'unityEditorLauncher.ts'),
    path.join(ROOT, 'packages', 'extension', 'src', 'asmdef', 'asmdefSchemaAnalyzer.ts'),
    path.join(ROOT, 'packages', 'extension', 'src', 'git', 'gitBlameTypes.ts'),
    path.join(ROOT, 'packages', 'extension', 'src', 'git', 'gitBlameParser.ts'),
    path.join(ROOT, 'packages', 'extension', 'src', 'git', 'gitBlameFormatter.ts'),
    path.join(ROOT, 'packages', 'extension', 'src', 'git', 'gitBlameRunner.ts'),
    path.join(ROOT, 'packages', 'extension', 'src', 'core', 'csharpLexer.ts'),
    path.join(ROOT, 'packages', 'extension', 'src', 'core', 'metaGuidReader.ts'),
  ].filter((f) => fs.existsSync(f));
  const pureRelImportRe = /(?:from|export\s+\*\s+from)\s+['"](\.[^'"]+)['"]/g;
  for (const file of pureFiles) {
    const src = fs.readFileSync(file, 'utf8');
    if (/(?:from\s+['"]vscode['"]|require\s*\(\s*['"]vscode['"]\s*\))/.test(src)) {
      errors.push(
        `[PureDomain] ${path.relative(ROOT, file)} must NOT import 'vscode' (pure logic separation).`,
      );
    }
    const dir = path.dirname(file);
    for (const m of src.matchAll(pureRelImportRe)) {
      let target = path.resolve(dir, m[1]);
      if (!fs.existsSync(target) && fs.existsSync(`${target}.ts`)) {
        target = `${target}.ts`;
      }
      if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) continue;
      const targetSrc = fs.readFileSync(target, 'utf8');
      if (/(?:from\s+['"]vscode['"]|require\s*\(\s*['"]vscode['"]\s*\))/.test(targetSrc)) {
        errors.push(
          `[PureTransitive] ${path.relative(ROOT, file)} must NOT import adapter ${path.relative(ROOT, target)} (which imports 'vscode').`,
        );
      }
    }
  }

  const solidDirs = [
    path.join(ROOT, 'packages', 'extension', 'src'),
    path.join(ROOT, 'packages', 'shader-lsp', 'src'),
    path.join(ROOT, 'packages', 'unity-core', 'src'),
  ];
  const allSolidTsFiles = [];
  for (const dir of solidDirs) {
    if (!fs.existsSync(dir)) continue;
    allSolidTsFiles.push(...walkFiles(dir, (f) => f.endsWith('.ts')));
  }
  checkLineRatchet(allSolidTsFiles, errors);

  // 3a. C# Daemon & Tools Line-Count Ratchets
  const daemonCsFiles = walkFiles(path.join(ROOT, 'packages', 'unity-daemon'), (f) => {
    if (!f.endsWith('.cs')) return false;
    const rel = path.relative(ROOT, f).replace(/\\/g, '/');
    return !rel.startsWith('packages/unity-daemon/UnityBrain.Daemon.Tests/');
  });
  checkLineRatchet(daemonCsFiles, errors);

  const toolMjsFiles = [
    path.join(ROOT, 'tools', 'cli.mjs'),
    ...walkFiles(path.join(ROOT, 'tools', 'commands'), (f) => f.endsWith('.mjs')),
  ].filter((f) => fs.existsSync(f));
  checkLineRatchet(toolMjsFiles, errors);

  // 3b. Circular Import Check ([NoCycles])
  const importGraph = new Map();
  const relImportRe = /(?:from|export\s+\*\s+from)\s+['"](\.[^'"]+)['"]/g;
  for (const file of allSolidTsFiles) {
    const dir = path.dirname(file);
    const src = fs.readFileSync(file, 'utf8');
    const deps = [];
    for (const m of src.matchAll(relImportRe)) {
      let target = path.resolve(dir, m[1]);
      if (!fs.existsSync(target) && fs.existsSync(`${target}.ts`)) {
        target = `${target}.ts`;
      }
      deps.push(path.relative(ROOT, target).replace(/\\/g, '/'));
    }
    importGraph.set(path.relative(ROOT, file).replace(/\\/g, '/'), deps);
  }
  const cycleVisited = new Set();
  const cycleStack = new Set();
  const detectCycle = (node, trail) => {
    cycleVisited.add(node);
    cycleStack.add(node);
    for (const dep of importGraph.get(node) || []) {
      if (cycleStack.has(dep)) {
        const idx = trail.indexOf(dep);
        errors.push(`[NoCycles] Circular import detected: ${[...trail.slice(idx), dep].join(' -> ')}`);
      } else if (!cycleVisited.has(dep) && importGraph.has(dep)) {
        detectCycle(dep, [...trail, dep]);
      }
    }
    cycleStack.delete(node);
  };
  for (const node of importGraph.keys()) {
    if (!cycleVisited.has(node)) {
      detectCycle(node, [node]);
    }
  }

  // 4. Bundle Artifact Check (when dist/ exists)
  const extBundle = path.join(ROOT, 'packages', 'extension', 'dist', 'extension.cjs');
  const terminateShDist = path.join(ROOT, 'packages', 'extension', 'dist', 'terminateProcess.sh');
  if (fs.existsSync(extBundle) && !fs.existsSync(terminateShDist)) {
    errors.push(
      `[BundleArtifact] packages/extension/dist/terminateProcess.sh is missing next to extension.cjs (required by vscode-languageclient on macOS/Linux).`,
    );
  }

  // 5. TextMate Scope Coverage & Language Isolation
  const loaderUrl = pathToFileURL(path.join(ROOT, 'tools', 'ts-loader.mjs')).href;
  const checkScript = `
    import fs from 'node:fs';
    import path from 'node:path';
    import { buildRiderTextMateRules } from './packages/extension/src/theme/riderHighlightingManager.ts';

    const grammarPath = path.join(process.cwd(), 'packages', 'extension', 'syntaxes', 'unity-shaderlab.tmLanguage.json');
    const grammar = JSON.parse(fs.readFileSync(grammarPath, 'utf8'));
    const grammarScopes = new Set();
    function collectScopes(node) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach(collectScopes); return; }
      if (typeof node.name === 'string' && node.name.includes('.')) {
        grammarScopes.add(node.name);
      }
      for (const v of Object.values(node)) collectScopes(v);
    }
    collectScopes(grammar.patterns);
    collectScopes(grammar.repository);

    const errs = [];
    const allowedLangSuffixRe = /(?:^|\\.)(?:cs|shaderlab|hlsl|unity)(?:\\.|\\s|$)/;
    for (const distinguish of [false, true]) {
      const rules = buildRiderTextMateRules(distinguish);
      const ruleScopes = [];
      for (const rule of rules) {
        const scopes = Array.isArray(rule.scope) ? rule.scope : [rule.scope];
        for (const s of scopes) {
          ruleScopes.push(s);
          if (!allowedLangSuffixRe.test(s)) {
            errs.push(\`[LanguageIsolation] buildRiderTextMateRules(\${distinguish}) has unscoped rule '\${s}' in '\${rule.name ?? ''}'\`);
          }
        }
      }
      if (!distinguish) {
        for (const gs of grammarScopes) {
          const matched = ruleScopes.some((rs) => gs === rs || gs.startsWith(rs + '.'));
          if (!matched) {
            errs.push(\`[ScopeCoverage] unity-shaderlab.tmLanguage.json scope '\${gs}' is not covered by RIDER_DARK_TEXTMATE_RULES\`);
          }
        }
      }
    }
    if (errs.length > 0) {
      console.error(errs.join('\\n'));
      process.exit(1);
    }
    console.log(\`[ScopeCoverage] Verified \${grammarScopes.size} ShaderLab/HLSL grammar scopes.\`);
  `;
  const scopeRes = spawnSync(
    process.execPath,
    ['--no-warnings', '--import', loaderUrl, '--input-type=module', '-e', checkScript],
    { cwd: ROOT, encoding: 'utf8' },
  );
  if (scopeRes.stdout) process.stdout.write(scopeRes.stdout);
  if (scopeRes.status !== 0) {
    if (scopeRes.stderr) errors.push(scopeRes.stderr.trim());
    else errors.push('TextMate scope coverage check failed.');
  }

  if (errors.length > 0) {
    console.error('Invariant checks failed:\n' + errors.join('\n'));
    process.exit(1);
  }
  console.log('All invariants verified.');
}
