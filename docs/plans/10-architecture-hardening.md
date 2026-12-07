# UnitySense (UnityBrain) Architecture Hardening Plan & ADR (`refactor/architecture-hardening`)

> **Date**: 2026-11-30  
> **Branch**: `refactor/architecture-hardening` (branched from `master` `664603b`)  
> **Status**: Completed (Verification & Test Fixture Hardening Complete)

---

## 1. Engineering Justification (ADR): Adopting `typescript` + `esbuild` + `vscode-jsonrpc` / LSP Packages

Per the `vscode-extension-generate` skill (§1), external npm dependencies are avoided **unless an external native binary or LSP protocol genuinely requires it**. UnityBrain meets **both** exception criteria and additionally suffers from structural verification failures under the previous zero-dependency shim setup:

### 1.1 External Native Binary Protocol (`UnityBrain.Daemon` ↔ `vscode-jsonrpc`)
- **Fact**: `packages/unity-daemon` is a separate `.NET` binary communicating with the VS Code Extension Host over stdio using `Content-Length` JSON-RPC 2.0 framing (`packages/unity-daemon/RpcServer.cs`, `packages/extension/src/codelens/unityAssetUsageCodeLensProvider.ts`).
- **Defect in Custom Shim**: The checked-in `node_modules/vscode-jsonrpc/index.mjs` (525 lines) was copied into production VSIX packages (`tools/cli.mjs:982-989`). At `node_modules/vscode-jsonrpc/index.mjs:175`, `StreamMessageReader._drainMessages()` emits `'message'` synchronously in a loop without serializing async handlers (`handleMessage` at lines 346–416), allowing pipelined responses/notifications in the same chunk to execute out-of-order.
- **Resolution**: Adopt official `vscode-jsonrpc` for spec-compliant FIFO framing, cancellation, and error propagation.

### 1.2 Dedicated Out-of-Process LSP (`packages/shader-lsp` ↔ `vscode-languageserver` / `vscode-languageclient`)
- **Fact**: ShaderLab/HLSL parsing, include-graph traversal, and symbol indexing (`packages/shader-lsp`) are CPU- and I/O-heavy operations. Previously, `packages/shader-lsp/src/server.ts` was compiled and packaged into the VSIX (`tools/cli.mjs:995`) yet never spawned; `extension.ts:5-8` imported `shader-lsp` internals directly in-process on the VS Code Extension Host thread, freezing the UI on large URP/HDRP projects.
- **Incompatible Shim**: `packages/shader-lsp/src/server.ts:9` imported `TextDocument` from `'vscode-languageserver'`, which is invalid in real `vscode-languageserver@9` (where `TextDocument` lives in `vscode-languageserver-textdocument`).
- **Resolution**: Adopt official `vscode-languageserver`, `vscode-languageserver-textdocument`, and `vscode-languageclient` so `packages/shader-lsp` runs as a genuine out-of-process Language Server isolated from the Extension Host.

### 1.3 Real Type Checking (`typescript`) & Reliable Bundling (`esbuild`)
- **Typecheck Mirage**: `tools/cli.mjs:289-392` (`cmdTypecheck`) previously ran Node's `stripTypeScriptTypes` (which strips type annotations with **zero** type checking) and gated `tsc --noEmit` behind `if (fs.existsSync(tscBin))`. Because `typescript` was not installed, `tsc` never ran locally or in CI (`.github/workflows/release-vsix.yml:51-52`), allowing type errors, wrong `vscode` API signatures, and invalid casts to pass undetected.
- **Fragile Regex Bundler**: `tools/cli.mjs:428-465` (`rewriteVscodeImportsSync`) and `522-529` (`rewriteJsImports`) used regexes over unmasked JS:
  - Trailing inline comments (`import * as vscode from 'vscode'; // note`) fail `$` anchoring and leave raw ESM `import ... from 'vscode'` in `dist/*.js`, crashing real VS Code.
  - String/template literals containing import-like text can be corrupted.
  - Prepending 2 lines without source maps shifts all production stack-trace line numbers by `+2`.
- **Resolution**: Adopt `typescript` (`@types/vscode`, `@types/node`) so `cmdTypecheck` enforces real `tsc --noEmit`, and `esbuild` (`platform: 'node'`, `format: 'cjs'`, `sourcemap: true`, `external: ['vscode']`) to produce clean single-file CJS bundles (`dist/extension.cjs` and `dist/shader-lsp/server.cjs`) with accurate source maps and zero `node_modules/` bloat inside the `.vsix`.

---

## 2. Hardening Roadmap (Phases A–D)

### Phase A: Verification Pipeline, Toolchain & User-Environment Safety (P0)
- **A1 Toolchain**: Move test-only shims (`vscode`, `vitest`) to `tools/test-shims/`, untrack `node_modules/`, install real npm packages (`typescript`, `esbuild`, `@types/node`, `@types/vscode`, `fast-xml-parser`, `vscode-jsonrpc`, `vscode-languageserver`, `vscode-languageserver-textdocument`, `vscode-languageclient`), enforce `tsc --noEmit` in `cmdTypecheck`, bundle via `esbuild` in `cmdBuildExtension`/`cmdBuildLsp`, respect `.vscodeignore` in `cmdPackageVsix`, and harden `.github/workflows/release-vsix.yml`.
- **A2 Safety**:
  - `RiderHighlightingManager`: scope all TextMate rules strictly to `.cs`, restore settings *before* clearing backup, queue concurrent syncs, use `ColorThemeKind` enums.
  - `RiderGitBlameProvider` & `gitBlameParser.ts`: remove `ced-*` CSS breakout hack, validate color settings, virtualize decorations to `editor.visibleRanges`, add async cancellation + 10s timeout + in-flight dedup, support SHA-256 hashes.
  - `MetaFileSyncManager`: sync `.meta` on rename/move/delete; on create, only emit `.meta` for safe simple types (never `DefaultImporter:` for `.fbx`/`.mat`/`.prefab`/`.unity`/`.dll`/textures/audio).
  - `unityEditorIntegration.ts`: preserve JSONC comments and existing `vstuc` properties in `.vscode/launch.json`.
  - `package.json`: add `menus.commandPalette` `when: "unitySense.isUnityProject"` to all 12 Unity-only commands; ensure `deactivate()` disposes fallback disposables.

### Phase B: Eliminate Split-Brain, Dead Code & God File (P1)
- Remove dead `UnityBrain.Analyzers.dll` VSIX packaging (while retaining `Roslyn`/`TS` `UB1001`–`UB1002` line deduplication sync when an external Roslyn analyzer is active).
- Promote `packages/shader-lsp/src/server.ts` to a real out-of-process LSP server connected via `packages/extension/src/features/shaderLspClient.ts` (with Windows `isMainEntry` case fix, `workspaceFolders` support, 200ms validation debounce, per-URI hover keywords, and built-in `.cginc` suppression).
- Decompose `packages/extension/src/extension.ts` (1,395 lines) into `features/shaderFeature.ts`, `features/csharpFeature.ts`, `features/assetFeature.ts`, `features/ecosystemFeature.ts`; fix `asmdefDiagCollection` TDZ; debounce all `FileSystemWatcher` handlers.
- Align contracts across `contracts/index.ts`, `schemas/daemon-rpc.schema.json`, and `RpcServer.cs`.

### Phase C: Async Workspace Indexer & Daemon Hardening (P2)
- Introduce `WorkspaceFileIndex` (`packages/extension/src/core/workspaceFileIndex.ts`) to eliminate scattered synchronous full-workspace disk crawls, add symlink cycle detection, negative caching in `shaderCustomEditorResolver.ts`, single-pass symbol map in `collectUnifiedShaderDiagnostics`, `keywordsByUri` eviction, and `diskCache` LRU cap.
- Migrate all test suites from removed `test-fixtures/` to `TestUnityProject` and self-contained isolated fixtures, and run the full `node tools/cli.mjs test` suite in CI.
- Harden `packages/unity-daemon`: fix `RpcServer.cs` framing desync, dispose `_writeLock`, add `usage/findByMethods` batch RPC, start `RpcServer.RunAsync` before initial indexing, preserve user `m_*` serialized fields and indented `m_Calls`/`m_Modifications` in `UnityYamlStreamParser.cs`, fix `_metaMap` torn reads and atomic cache writes in `BinaryIndexCache.cs`, default `UnityBrain.Daemon.csproj` to `net8.0`, and fix `UnityDaemonClient` `Promise.race` rejections/mass-kill cascade.

### Phase D: Parser & Static Analysis Accuracy Hardening (P3)
- Fix `maskCSharpCommentsAndStrings` (`#region` apostrophe bug), `UB1003` (`PlayerPrefs`/`EditorPrefs` false positives), `UB2003` (dead interpolated string check), `[BurstCompile]` on classes, `UB1002`/`UB1004` edge cases, `csharpCodeActionProvider.ts` (`==` regex bug, hash/field collisions, `OnRenderObject`), and `csharpPreprocessorDecorator.ts`.
- Consolidate ShaderLab/HLSL comment strippers into `packages/shader-lsp/src/parser/shaderLexer.ts`, fix `unityHlslMacroPrepass.ts` same-line macros/`DOTS` macros/identifier-safe type normalization, fix `completionProvider.ts` pipeline-aware `#include` insertion (URP vs HDRP vs Built-in), fix `shaderEditorProviders.ts` false `Error`s on valid HLSL/DXR/SM6 & `#if`/`#else` parens, fix `shaderFallbackResolver.ts`/`shaderCustomEditorResolver.ts` comment-block bypass, fix `hlslSymbolTable.ts` ReDoS & loop-var scoping, and fix `codeAutoIndent.ts` nested quotes/`switch` parens.
- Add comprehensive regression tests for all fixes.

---

## 3. Acceptance Criteria
- `node tools/cli.mjs typecheck` executes real `tsc --noEmit` across all TS packages with 0 errors.
- `node tools/cli.mjs build` bundles `extension.cjs` and `shader-lsp/server.cjs` cleanly with source maps via `esbuild`, and builds `UnityBrain.Daemon` targeting `net8.0`.
- `node tools/cli.mjs test` passes 100% of suites (including new regression tests).
- `dotnet test UnityBrain.sln --no-restore -nodeReuse:false -p:UseSharedCompilation=false -m:1` passes 100%.
- `node tools/cli.mjs package:vsix:dev` produces a valid `.vsix` without `node_modules/` shim bloat or `.map` leaks.
- `master` branch remains untouched at `664603b`.
