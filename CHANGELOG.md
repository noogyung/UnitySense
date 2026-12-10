# Changelog

All notable changes to the **UnitySense** extension will be documented in this file.

## [Unreleased]

## [2.0.2] - 2026-12-11

### Fixed
- **Git Blame 자동 줄바꿈 기본 정렬 모드 복원 (`gitBlameConfig.ts`, `package.json`)**:
  - `unitySense.gitBlame.wrapContinuationMode` 기본값을 `'align'`으로 복원해 별도 설정 없이도 자동 줄바꿈된 후속 줄(Visual Row 2+)이 좌측 Blame 열 아래로 침범하지 않고 오른쪽으로 깔끔하게 정렬되며 드래그 선택 하이라이트도 빈틈없이 유지되도록 수정했습니다.

## [2.0.1] - 2026-12-11

### Fixed
- **Git Blame 자동 줄바꿈 드래그 빈 선택 해결 (`gitBlameConfig.ts`, `gitBlameDecorations.ts`, `gitBlameEditorUtils.ts`, `riderGitBlameProvider.ts`)**:
  - `unitySense.gitBlame.wrapContinuationMode` 기본값을 `'native'`로 변경하고, `'align'` 모드에서도 `editor.wordWrap` 활성화 시 선택된 텍스트 스팬에 `editor.selectionBackground`를 직접 렌더링(`buildWrapSelectionHighlightCss`)해 줄바꿈 후속 줄(Visual Row 2+) 드래그 시 끝부분이 검게 비어 보이는 선택 누락 현상을 제거했습니다.
  - `'align'` 모드에서 `editor.wordWrap`이 `'off'`인 편집기에는 불필요한 줄바꿈 정렬/마스크 데코레이션을 적용하지 않으며, `DecoratedSpanTracker`로 이미 버퍼링된 범위 내 드래그·스크롤 시 DOM 데코레이션 재생성을 방지했습니다.
- **정의 미리보기(Peek View) 창 좌측 Git Blame 제외 (`riderGitBlameProvider.ts`, `gitBlameEditorUtils.ts`)**:
  - `isEmbeddedPeekEditor`(`'viewColumn' in editor && editor.viewColumn === undefined`) 판별을 추가해 F12/Alt+F12 정의 미리보기·참조 미리보기 등 임베디드 작은 창에는 좌측 Git Blame 거터 열 및 인라인 데코레이션이 표시되지 않도록 차단했습니다.
- **파일 전환 시 C# 주석 간헐적 회색 표시 방지 (`riderTokenColorPalette.ts`, `csharpPreprocessorDecorator.ts`)**:
  - Rider Dark TextMate 규칙에 `source.cs comment*` 및 `comment.line.documentation.cs` 폴백 스코프와 `xmlDocCommentEntityReference:csharp` / `xmlDocCommentProcessingInstruction:csharp` 시맨틱 규칙을 보강하고, Roslyn `excludedCode` 동기화 재시도를 2회(800ms, 2000ms)로 강화했습니다.

## [2.0.0] - 2026-12-08

### Removed
- **UnitySense Shaders 탐색기 뷰 제거**: 탐색기 사이드바의 `UnitySense Shaders`(`unitySense.shaderExplorer`) 뷰 및 `unitySense.refreshShaderExplorer` 명령을 제거했습니다.

### Added
- **Unity 리임포트 전 셰이더 오류 실시간 사전 진단 강화 (`collectComputeAndShaderLabDiagnostics`)**:
  - `#pragma vertex/fragment/hull/domain/geometry` 엔트리 함수 누락을 `Error`로 상향하고, `CBUFFER_START(...)`/`CBUFFER_END` 짝 불일치 및 `Properties` 블록 문법 오류(중복 프로퍼티, 잘못된 타입, `Range(min, max)` 역전, 텍스처/Color/Vector 기본값 불일치)를 즉시 `Error`로 검출합니다.
  - ShaderLab 렌더 상태(`Cull`, `ZWrite`, `ZTest`, `Blend`, `BlendOp`, `ColorMask`, `AlphaToMask`, `Stencil` `Comp`/`Pass`/`Fail`/`ZFail`) 유효성 검사를 추가했습니다 (`[Prop]` 및 RT 인덱스 허용).
  - HLSL `struct { ... }` 뒤 `;` 누락, 대입문/구조체 변수 선언 끝 `;` 누락, 해석된 구조체 타입에 존재하지 않는 `.member` 접근 오타를 Unity 리임포트 전에 `Error`로 보고합니다.
- **Git Blame 자동 줄바꿈(Word Wrap) 보존 및 상태 표시줄 팝업 UX 개선 (`RiderGitBlameProvider`)**:
  - `unitySense.gitBlame.showGutterColumn` 기본값을 `false`로 변경하고, `unitySense.gitBlame.showStatusBar`(기본값 `true`) 및 `unitySense.showBlamePopup`을 추가해 하단 상태 표시줄 요약·툴팁·팝업으로 비침습적 조회를 지원합니다.
  - 좌측 거터 열 활성화 시에도 `buildWrapContinuationCss`를 통해 자동 줄바꿈된 후속 줄(Visual Row 2+)이 좌측 Blame 열 오른쪽에 일정 칸으로 정렬되도록 유지하고, `isWholeLine` `editor.background` 오버레이 마스킹(`wrapGutterMaskDecorationType`)과 유효한 `background-color` + `background-image` + `border-right` 마스킹을 결합해 비활성 `#if` 분기(`opacity: 0.45`)에서도 선택 하이라이트의 좌측 침범을 완전히 차단했습니다. (`unitySense.gitBlame.wrapContinuationMode`로 `'align'` 기본값 또는 `'native'` 선택 가능)
- **설정 그룹화 및 C# 전처리기/탐색 개선**:
  - 확장 설정 30개 항목을 6개 기능 카테고리(`General & Editor`, `C# & Analyzers`, `Rider Highlighting`, `CodeLens`, `ShaderLab / HLSL`, `Git Blame`)로 그룹화했습니다.
  - `unitySense.csharp.inactiveBranchColorRestore`(기본값 `false`) 옵션을 추가해 비활성 `#if` 분기에서 기본 투명도(`0.45`)만 적용하거나 Roslyn `excludedCode` 회색 덮어쓰기를 우회할 수 있습니다.
  - C# `#if`/`#elif`/`#undef` 전처리기 심볼의 단어 중간 자동완성(`UnityCSharpPreprocessorCompletionProvider`)과 `CompareTag`/`NameToLayer`/`Input.GetAxis` F12 이동(`TagManager.asset`/`InputManager.asset`) 및 일반 문자열 `"..."` 내부 `string.cs` 오작동 차단을 추가했습니다.

### Changed
- **Build, Typecheck & Test Infrastructure**:
  - Added real `typescript`, `esbuild`, `vscode-jsonrpc`, `vscode-languageserver`, `vscode-languageclient`, `fast-xml-parser`, `@types/node`, and `@types/vscode` devDependencies with architectural justification in `docs/plans/10-architecture-hardening.md`.
  - Replaced syntax-only typecheck with real `tsc --noEmit` across all workspace `tsconfig.json` projects and bundled `shader-lsp` and `extension` with `esbuild` (externalizing `vscode`, stripping `.map`/`.pdb`/temp artifacts from VSIX).
  - Moved test shims (`vscode`, `vitest`) from `node_modules/` into `tools/test-shims/` and updated CI workflow (`release-vsix.yml`) to run `npm ci`, full test suite, and VSIX unzip verification.
- **Shader LSP & Extension Architecture**:
  - Removed unexecuted `UnityBrain.Analyzers.dll` VSIX bundling and dead Roslyn diagnostic listener glue.
  - Promoted `packages/shader-lsp/src/server.ts` to an out-of-process LSP server wired via `vscode-languageclient/node` (`shaderLspClient.ts`), with per-URI keyword tracking, 200ms validation debounce, and safe built-in include suppression when `cgIncludesPath` is unset.
  - Decomposed `extension.ts` into `shaderFeature.ts`, `csharpFeature.ts`, `assetFeature.ts`, and `ecosystemFeature.ts` with debounced `FileSystemWatcher`s.
  - Added `WorkspaceFileIndex` with symlink-cycle protection (`realpathSync`), `mtimeMs`-snapshot negative caching, single-pass `reachableSymbolMap` diagnostics, keyword map eviction on close, and 500-entry LRU disk cache cap.
  - Migrated all test suites from removed `test-fixtures/` to `TestUnityProject` and self-contained isolated fixtures, and enabled the full `node tools/cli.mjs test` suite in `.github/workflows/release-vsix.yml`.
- **Unity Daemon & RPC Stability**:
  - Hardened `UnityDaemonClient` (`resolveDotnetExecutable()`, graceful shutdown, `usage/findByMethods` batch RPC, non-destructive query timeout handling) and aligned `schemas/daemon-rpc.schema.json`.
  - Hardened `RpcServer.cs` (`ParseContentLength` framing, `IDisposable`, async `index/rebuild`), `Program.cs` (background initial indexing), `UnityYamlStreamParser.cs` (user `m_*` preservation, indented block tracking), and `BinaryIndexCache.cs` (`FormatVersion = 3`, SHA-256 checksum, atomic move retry).

### Fixed
- **Safety & Environment Isolation**:
  - Scoped `RiderHighlightingManager` strictly to `.cs` files with backup restore, serialized sync queue, `ColorThemeKind` detection, and removed `meta.preprocessor.cs` from keyword blue rules so `#if UNITY_EDITOR` blocks preserve normal C# syntax colors.
  - Restored `buildWrapContinuationCss` soft-wrap continuation alignment with opaque `var(--vscode-editor-background)` selection-bleed masking and added `unitySense.gitBlame.wrapContinuationMode` (`'align'` | `'native'`), CSS color sanitization, `visibleRanges` virtualization, async generation guard, 10s timeout, and SHA-256 commit hash support in `gitBlameParser.ts`.
  - Moved `customEditor` pure modules into `packages/unity-core/src/shader/customEditor/` to eliminate reverse `unity-core -> extension` imports, updated `build:daemon` to copy the newest built TFM artifact, and increased Unity Editor UDP ping timeout to `1500ms`.
  - Restricted `MetaFileSyncManager` create-time `.meta` generation to safe asset types with 2500ms Unity delay and per-item error isolation; preserved JSONC comments/properties in `unityEditorIntegration.ts`; gated Unity-only Command Palette entries via `unitySense.isUnityProject`.
- **C# & Shader Parser/Diagnostic Accuracy**:
  - Added `docs/FEATURE_MAP.md` and `node tools/cli.mjs verify:invariants` (TextMate scope coverage & language isolation, LSP single ownership, process boundary, and `terminateProcess.sh` bundle checks).
  - Restored all `.shaderlab`, `.hlsl`, and `.unity` TextMate scopes in `RiderHighlightingManager` and removed unscoped `entity.name.type.struct` leak.
  - Synchronized Roslyn `excludedCode` semantic tokens (`roslynExcludedCodeSync.ts`), scoped `UB1003` suppression per class (`computeEditorClassLineSet`), triggered SRP Batcher checks on URP/HDRP `RenderPipeline` shaders, prioritized `.uxml` in `.Q<T>` F12 navigation, added `#include` mid-word segment completion (`shaderMidWordEditHelper.ts`), capped Git Blame inline summary width (`64` cols), added O(1) cursor-line fast-path for Shader `F12` (`findCustomEditorAtPosition` / `findFallbackOrUsePassAtPosition`), and included connected `CustomEditor` C# property references in `ShaderReferenceProvider` (`Shift+F12`).
  - `C#` `#if` 전처리기 `.csproj` 탐색 시 Linux/macOS에서도 `*.Player.csproj`보다 기본 어셈블리 `.csproj`가 우선 선택되도록 결정적 정렬을 추가했습니다.
  - Added SOLID architecture design doc `docs/plans/11-custom-inspector-and-f12-hardening.md` and implemented all 3 phases: async background `.cs` index DIP (`AsyncCsFileIndex` / `ICsFileIndexProvider`) for `CustomEditor` F12, pure C# `[CustomEditor(typeof(...))]` parser & incremental index (`customInspectorParser.ts`, `customInspectorIndex.ts`), priority `Custom Inspector` class CodeLens + `FindProperty` field reference CodeLens, and `unitySense.openCustomInspector` navigation command.
  - Enforced Shader LSP single ownership (`publishDiagnostics: false`, removed duplicate `documentSymbolProvider`), added `registerWorkspaceShaderFiles` + watcher `invalidateShaderFiles`, queued pre-ready keywords, fixed Pass isolation in `collectComputeAndShaderLabDiagnostics`, fixed `shaderCustomEditorResolver` directory negative caching, and normalized `activeKeywordsByUri` with `normalizePathKey`.
  - Added Daemon `index/ready` notification + CodeLens auto-refresh, graceful `resetConnectionState` shutdown, YAML sequence `guid:` extraction, PrefabVariant chain resolution (`FormatVersion = 4`), separated `RiderGitBlameProvider` gutter/inline generations, SHA-256 uncommitted `0{64}` detection, `WorkspaceFileIndex.invalidate` path-boundary eviction, and `ProjectSettingsWatcher` cache reset on `updateContext`.
  - Unified `csharpLexer.ts` (`maskCSharpCommentsAndStrings` with `\n` termination for unclosed strings), fixed `ProjectSettings.asset` 2-space YAML section exit, `codeAutoIndent` multi-line `interpHoleDepth`, JSONC comment/URL-safe `launch.json` patching, `csharpDiagnosticsProvider` / `csharpCodeActionProvider` / `unityCSharpDefinitionProvider` / `unityEventGenerator` edge cases, and added real-process `server.cjs` E2E tests.

## [1.2.1] - 2026-11-30

### Added
- **Shader/HLSL 자동완성 시 누락된 `#include` 자동 삽입 (`additionalTextEdits`)**:
  - `GetMainLight`, `SampleSceneDepth`, `SampleSceneColor`, `TransformObjectToHClip`, `TEXTURE2D` 등 URP/CoreRP/Built-in 매크로·헬퍼 함수를 자동완성으로 수락할 때, 현재 셰이더 블록(또는 선행 `HLSLINCLUDE`)에 해당 헤더가 없으면 마지막 `#include`/`#pragma` 아래에 `#include "..."`를 자동으로 추가합니다.
- **C# `#define` 및 비활성 `#if`/`#else` 분기 정의 이동(`F12`) · 구문 색상 보존 흐림 처리 (`CSharpInactiveBranchDecorator`)**:
  - C# `#if` / `#elif` / `#undef` 지시문의 심볼에서 `F12` 시 파일 내 `#define` 또는 `ProjectSettings.asset` / `csc.rsp` / `.asmdef` 정의 위치로 이동합니다.
  - C# 비활성 전처리기 분기(`#if` / `#else` 내부)에서도 `F12`가 동작하도록 동일 파일 선언 탐색 → 활성 분기 Roslyn 프록시(`vscode.executeDefinitionProvider`) → 워크스페이스 `.cs` 선언 탐색을 지원합니다.
  - Rider Dark 하이라이팅에서 비활성 분기(`excludedCode:csharp`)를 단색 회색(`#6E7681`)으로 덮어쓰지 않고, 셰이더와 동일하게 `opacity: 0.45` 데코레이션으로 구문 색상을 유지한 채 흐리게 표시합니다.
- **Shader `#ifdef`/`#ifndef` → `#pragma multi_compile` / `shader_feature` 정의 이동(`F12`)**:
  - `#ifdef _USE_CUSTOM_FOG` 등 전처리기 조건문 키워드에서 `F12`를 누르면 현재 셰이더 및 `#include` 파일의 `#pragma multi_compile` / `shader_feature` 선언 위치로 이동합니다.

### Changed
- **자동 줄맞춤(`unitySense.autoIndent.*`) 기본값 `false`(Off)로 변경**:
  - 협업 환경에서 저장·붙여넣기 시 의도치 않은 코드/들여쓰기 diff가 자동 생성되는 것을 방지하기 위해 `unitySense.autoIndent.enabled`, `unitySense.autoIndent.onPaste`, `unitySense.autoIndent.onSave`의 기본값을 `false`로 변경했습니다. 수동 정렬 명령(`[UnitySense] 코드 줄맞춤 자동 정렬`, `unitySense.autoIndentDocument`)은 설정과 무관하게 언제든 실행할 수 있습니다.

### Fixed
- **Windows CRLF(`\r\n`) `Editor.log` 바이트 오프셋 드리프트 수정 (에러 → 수정 → 재발생 사이클)**:
  - `parseUnityShaderLog`가 `\r\n`을 제거하고 줄당 `+ 1`바이트만 더해 10,000줄 기준 10KB 이상 오프셋이 밀리던 버그를 수정해, 실제 개행 포함 바이트 길이를 정확히 누적(`currentOffset === logEndOffset`)함으로써 수정 후 재발생한 Unity 셰이더 에러도 누락 없이 즉시 표시됩니다.
- **Unity 6 `ShaderImporter` 임포트 경계 파싱 · Windows NTFS `Editor.log` `mtimeMs` 지연 보정 · 포커스 복귀 즉시 갱신**:
  - Unity 6의 `Importing 'GUID: ... - Path: ...' with importer (ShaderImporter)` 로그 형식을 임포트 시작 경계로 인식하도록 추가해 이전 재임포트의 좀비 에러가 남지 않고 최신 컴파일 에러(`cannot implicitly convert` 등)만 정확히 표시됩니다.
  - Windows NTFS에서 Unity가 `Editor.log`를 열어 둔 채 버퍼링할 때 파일 `mtimeMs`가 즉시 갱신되지 않아 방금 기록된 새 에러가 다시 숨겨지던 문제를 수정하고(`lastLogGrowthWallClockMs`, `dismissedForDocMtime`), `onDidChangeWindowState` 포커스 복귀 시 즉시 셰이더 진단을 갱신합니다.
- **`Editor.log` `Done importing asset:` 오류 삭제 버그 수정 및 HLSL 세미콜론 누락 검출**:
  - Unity 6가 셰이더 컴파일 에러를 출력한 직후 항상 `Done importing asset:`을 기록할 때 기존 `SHADER_IMPORT_RE`가 방금 출력된 컴파일 에러(`cannot implicitly convert` 등)까지 즉시 삭제하던 문제를 수정하고 `prevMtime` 경쟁 조건을 제거했습니다.
  - HLSL 변수 초기화/반환 문장 끝의 세미콜론 누락(`half4 c2 = _BaseColor * (1.0 - t)`)을 여러 줄 수식 오탐 없이 정적 구문 오류로 검출합니다.
- **4대 아키텍처 통합 개선 (셰이더 통합 진단·구조 구문 검사 / `Editor.log` 대용량 오프셋 / `UB1001`·`UB1002` 비동기 레이스 / 라이트 테마 Rider Dark 자동 일시 중지)**:
  - **셰이더 단일 진단 파이프라인 & HLSL 구조 구문 검사 (`collectUnifiedShaderDiagnostics`)**: `extension.ts`와 `Shader Live Test`가 동일한 진단 파이프라인을 공유하도록 통합해 `UnityCG.cginc` 등 내장 `.cginc` 오탐을 제거하고, `half4 c2 = ;`(빈 우변/연산자 뒤 `;`) 및 `(1.0 - t;`(괄호/대괄호 짝 불일치) 같은 HLSL 구조적 구문 오류를 정적 분석과 `Shader Live Test` 모두에서 즉시 검출합니다.
  - **`Editor.log` 4MB 테일 절대 오프셋 보정 (`UnityShaderLogDiagnosticsProvider`)**: 4MB를 초과하는 대용량 `Editor.log`에서도 절대 파일 오프셋(`logEndOffset`)을 기준으로 `dismissedLogOffsetByFile`을 추적하도록 수정해 저장 이후 새로 발생한 Unity 셰이더 컴파일 에러가 누락되지 않습니다.
  - **C# `UB1001`/`UB1002` 비동기 레이스 중복 제거 (`onDidChangeDiagnostics`)**: Roslyn 분석기가 비동기로 `UB1001`을 발행한 직후에도 `vscode.languages.onDidChangeDiagnostics` 리스너가 동일 줄의 중복 `UB1002` 진단을 즉시 정리합니다.
  - **라이트 테마 임의 팔레트 제거 및 Rider Dark 자동 일시 중지**: 검증되지 않은 임의 라이트 테마 색상 덮어쓰기를 제거하고, VS Code가 라이트/고대비 라이트 테마일 때는 Rider Dark 오버레이를 자동 일시 중지해 VS Code 기본/사용자 라이트 테마를 보존하며 `CSharpInactiveBranchDecorator`도 라이트 테마에서는 `opacity: 0.45`만 적용합니다.
- **USS 자동완성 `Library/PackageCache` 오염 제거 · 하이픈 선택자 치환 · HLSL 내장 함수 대소문자 오타 진단**:
  - `collectUiToolkitElements` 및 USS 선택자 자동완성에서 `Library/PackageCache`(`Searcher.uss` 등) 내부 스타일을 제외하고, 현재 디렉터리 `.uxml` 클래스를 최우선 정렬하며 `filterText`를 지정해 `.my-b|utto` 같은 하이픈 포함 선택자도 중복 없이 치환되도록 수정했습니다.
  - `collectComputeAndShaderLabDiagnostics`와 `Shader Live Test`가 `SmoothStep`, `Lerp` 등 대소문자가 틀린 HLSL 내장 함수 호출을 에러로 검출해 안내합니다.
  - C# 비활성 분기 `F12`가 `Library/PackageCache` 탐색 시 대상 클래스명과 일치하는 파일명(`${TypeName}.cs`)을 최우선 스캔하도록 최적화했습니다.
- **USS · `.asmdef` · 독립 `shader-lsp` 단어 중간 자동완성 치환 범위 보완**:
  - USS(`:hov|er`, `.my-|btn`, `flex-|direction: row;`), `.asmdef` 따옴표 밖(`Game.Co|re`), 독립 `shader-lsp` 서버(`Smooth|step(...)`)에서도 단어 중간 자동완성 수락 시 뒷부분이 남지 않고 전체 식별자를 치환하도록 보완했습니다.
- **Shader Live Test 진단 보존 & `Editor.log` 저장 전(`isDirty`) `syntax error` 즉시 정리**:
  - `Shader Live Test` 실행 시 기존 `Unity Shader Compiler`(`Editor.log`) 진단을 지우지 않고 함께 유지하며, 미저장(`isDirty`) 상태에서 에러 줄을 수정하면 저장 전에도 오래된 `syntax error`를 즉시 제거합니다.
- **C# 비활성 분기 라이트 테마 대응 · `.csproj`/`ProjectSettings` 감시 · 정적 분석 제외 · `PackageCache` F12**:
  - `CSharpInactiveBranchDecorator`가 라이트/고대비 라이트 테마 팔레트를 자동 전환하고 `ProjectSettings.asset`/`*.rsp`/`*.csproj` 변경 시 비활성 분기를 즉시 재평가합니다.
  - `collectUnityCSharpDiagnostics`가 `#if false` 등 비활성 전처리기 분기 내부를 건너뛰어 오탐을 방지하며, 비활성 분기 `F12`가 `Library/PackageCache/**/*.cs`까지 탐색합니다.
- **Shader/HLSL 단어 중간 자동완성 시 뒷부분 중복 결합 수정 (`computeShaderCompletionReplaceRange`)**:
  - `Smooth|step(...)`처럼 식별자 중간에서 자동완성을 수락할 때 기존 뒷부분(`step`)이 남아 `Smootherstepstep`처럼 합쳐지지 않고 전체 식별자(`Smoothstep`)를 깔끔하게 치환하도록 `CompletionItem.range`를 설정했습니다.
- **오래된 Unity `Editor.log` 셰이더 컴파일 에러 잔존 수정 (`UnityShaderLogDiagnosticsProvider`)**:
  - `Updating` / `Reimporting` / 작은따옴표 `Compiling shader '...'` 로그 패턴도 재임포트 정리 대상으로 인식하도록 확장했습니다.
  - `.shader` 파일이 `Editor.log`보다 최신이거나, `undeclared identifier`·`redefinition`·`cannot open include file`·`Kernel not found` 대상이 이미 수정되어 문서에 더 이상 존재하지 않으면 오래된 `Unity Shader Compiler` 진단을 자동 제거하고, 줄이 밀린 경우 실제 식별자 줄로 재정렬해 무관한 줄(`return pos;` 등)에 잘못 표시되지 않도록 수정했습니다.
- **ShaderLab / HLSL 저장·붙여넣기·포맷 시 `HLSLPROGRAM` 및 `CBUFFER_START` 들여쓰기 어긋남 수정**:
  - `Pass` 내부의 `ZWrite Off`, `Cull Off`, `Blend ...` 등 세미콜론이 없는 ShaderLab 지시문이나 `#include`/`#pragma`, 빈 줄, `UNITY_VERTEX_INPUT_INSTANCE_ID` 같은 대문자 매크로가 다음 줄(`HLSLPROGRAM`, `CBUFFER_START`, 구조체 필드 등)을 연속 구문(continuation)으로 오인해 불필요하게 한 단계씩 더 들여쓰던 문제를 수정했습니다.
  - `CBUFFER_START(...)`~`CBUFFER_END`, `UNITY_INSTANCING_BUFFER_START`~`_END`, `UNITY_DOTS_INSTANCING_START`~`_END` 매크로 블록을 `codeAutoIndent`와 `shaderFormatter` 양쪽에서 일관되게 인식하여 내부 필드는 +1단계 들여쓰고 `CBUFFER_END`는 시작 줄과 같은 깊이로 맞춥니다.

## [1.2.0] - 2026-11-26

### Added
- **레거시 `CGPROGRAM` / `CGINCLUDE` 블록 안내 및 내장 `.cginc` 오탐 완화**:
  - `CGPROGRAM` / `CGINCLUDE` 블록 사용 시 최신 Unity/SRP 환경에 맞춰 `HLSLPROGRAM` / `HLSLINCLUDE` 전환을 권장하는 경고를 표시합니다.
  - Unity 에디터 설치 경로(`cgIncludesPath`)가 감지되지 않은 환경에서 `UnityCG.cginc`, `AutoLight.cginc`, `Lighting.cginc` 등 표준 Built-in `.cginc` 미해석 오류는 조용히 무시합니다.
- **ShaderLab `CustomEditor` / `Fallback` / `UsePass` F12 이동 및 미구현 경고 · Unity `Editor.log` 셰이더 진단 연동**:
  - `CustomEditor` 음수 캐싱 및 오래된 `rootFilesCache`를 제거하고 3단계 클래스 탐색 폴백(파일명+네임스페이스 → 전체 스캔 → 네임스페이스 완화)과 에디터 탭 전환 시 즉시 재진단을 추가해, `.cs` 파일을 새로 만들거나 이동한 직후에도 `CustomEditor` F12 및 미사용 프로퍼티 해제가 즉시 동작합니다.
  - `unitySense.shaderGoToDefinition` F12 키바인딩 및 커맨드를 추가하고, `shader`/`compute` 언어 ID 지원과 줄 전체 매칭·작은따옴표 안전 처리·`fromFilePath` 기반 `PackageCache` 탐색을 보강해 `CustomEditor "..."` 및 `Fallback "..."`/`UsePass "..."` 어디서든 `F12`로 바로 이동할 수 있습니다.
  - `CustomEditor` / `CustomEditorForRenderPipeline` 클래스가 프로젝트(`Assets/`) 및 패키지(`Packages/`, `Library/PackageCache/`)에 존재하지 않으면 셰이더 파일 해당 줄에 경고를 표시합니다(Unity 내장 컴파일 GUI `StandardShaderGUI` 등 제외).
  - `CustomEditor "..."`, `CustomEditorForRenderPipeline "..." "..."` 및 `Fallback "..."`, `UsePass "Shader/Pass"`에서 `F12`(정의로 이동)로 외부 UPM 패키지(`UnityEditor.Rendering.Universal.ShaderGUI.LitShader`, `Hidden/Universal Render Pipeline/FallbackError` 등)를 포함한 대상 C# 클래스 또는 셰이더/패스 선언으로 바로 이동할 수 있습니다.
  - Unity `Editor.log`의 실시간 셰이더 컴파일러 에러/경고(`Shader error/warning in '...'`)를 파싱해 열려 있는 셰이더 문서의 문제(Problems) 패널에 자동 표시하고 재임포트/재컴파일 시 오래된 진단을 정리합니다(`unityShaderLogDiagnostics`).
- **ShaderLab 미사용 프로퍼티 및 SRP Batcher 진단 정교화 (`shaderCustomEditorResolver`, `shaderEditorProviders`)**:
  - 셰이더에 선언된 `CustomEditor` / `CustomEditorForRenderPipeline` 클래스를 `Assets/` 뿐 아니라 `Packages/` 및 `Library/PackageCache/`(외부 UPM 패키지 포함)까지 탐색하고, 상속 부모 클래스·`partial class`·중첩 `static class`(`Property`, `UIBlock`, `Section` 등) 및 `*GUI`/`*Properties` 정적 헬퍼까지 추적해 참조되는 프로퍼티(`_Surface`, `_ReceiveShadows`, `_QueueOffset` 등)의 미사용 오탐 경고를 제거합니다.
  - `UNITY_DOTS_INSTANCING_START...END` / `UNITY_DOTS_INSTANCED_PROP*` / `UNITY_ACCESS_DOTS_INSTANCED_PROP*` 등 DOTS/GPU Instancing 매크로, `ShaderLibrary/` 공통 헤더, 구조체 멤버(`._Prop`), 함수 매개변수, 문자열 리터럴 일치에 의한 SRP Batcher 오탐 경고를 제거했습니다.
  - `Packages/packages-lock.json` · `manifest.json` 변경 및 `.cs` 파일 `mtime`/크기 변경을 자동 감지해 패키지 버전 업그레이드나 에디터 스크립트 수정 시 캐시를 자동 무효화하고 진단을 즉시 갱신합니다.
  - `build:extension` 실행 시 `shader-lsp` 컴파일 산출물(`dist/shader-lsp/`)도 함께 재빌드되도록 빌드 파이프라인을 보완했습니다.
- **C# · ShaderLab/HLSL 코드 줄맞춤 자동 정렬 (`CodeAutoIndentManager`)**:
  - 복사/붙여넣기(`unitySense.autoIndent.onPaste`, 기본 `true`) 시 붙여넣은 영역의 들여쓰기를 주변 중괄호·괄호·`switch`/`case` 깊이에 맞게 자동으로 정렬합니다.
  - 파일 저장(`unitySense.autoIndent.onSave`, 기본 `true`) 시 이미 작성된 코드 중 줄맞춤이 어긋난 줄을 자동으로 정렬하며, 우클릭 메뉴 및 명령 팔레트(`[UnitySense] 코드 줄맞춤 자동 정렬`)로도 실행할 수 있습니다.
  - C# 멀티라인 축자 문자열(`@"..."`)과 원시 문자열(`"""..."""`) 내부 줄의 공백은 건드리지 않습니다.

### Fixed
- **외부 패키지(`Library/PackageCache`) 및 `ShaderGUI`/`Editor` 스크립트 C# 진단 오탐 제거 · `Editor` 폴더 외부 배치 경고(`UB1004`)**:
  - `Library/PackageCache` 내부의 읽기 전용 C# 파일(예: URP `LitShader.cs`) 및 `ShaderGUI`/`Editor` 클래스에서 `UB1003`(문자열 리터럴 해시 캐싱 권장) 등 런타임 성능 경고가 발생하지 않도록 TypeScript/Roslyn 분석기 양쪽을 보완했습니다.
  - `ShaderGUI`/`Editor` 등 에디터 전용 클래스가 `Assets/Editor` 외부(예: `Assets/Shaders/`)에 `#if UNITY_EDITOR` 없이 선언되어 `CS0246` 컴파일 오류를 유발하는 경우 경고(`UB1004`)를 표시합니다.
  - Unity 6 `Editor.log`의 `[Worker0]` 접두사 로그, 4MB 로그 tail, 재임포트 시 `at line N` 기반 셰이더명 진단 정리를 보강하고, `ShaderGUI/Sections` 및 `PackageCache/*` 직속 탐색을 추가했습니다.
- **Git Blame 좌측 주석 열 1칸 밀림/어긋남 수정**: 한글 작성자명(`홍길동`), `미커밋`, 말줄임표(`…`), 경계선(`▎`) 등이 폴백 폰트에서 1ch보다 약간 넓거나 좁게 렌더링되어 코드 시작 위치가 1칸씩 어긋나던 문제를 고정 CSS 폭(`width: <columnWidth + 2>ch`, `overflow: clip`, `white-space: pre`, `box-sizing: border-box`) 및 경계선 `width: 1ch` 지정으로 해결했습니다.

## [1.1.0] - 2026-11-25

### Added
- **Rider 스타일 C# 시맨틱 하이라이팅 오버레이 (옵션 토글)**: 현재 테마의 배경·사이드바·UI(`workbench.colorCustomizations`)는 그대로 두고 C# 코드 하이라이팅만 JetBrains Rider Dark와 같게 적용하는 `unitySense.csharp.riderHighlighting.enabled`(기본 `false`)와 `unitySense.toggleRiderHighlighting` 커맨드를 추가했습니다. 비활성화하면 기존 사용자 설정을 완전히 원복합니다.
  - `JetBrains Rider Dark Theme`의 `tokenColors` 규칙과 시맨틱 토큰 팔레트(`namespace`/`class`/`struct: #C191FF`, `field/property: #65C3CC`, `method: #3ACC9B`, `string: #C8A16D`, `number: #EC94C0`, `comment: #85C46C` 등)를 그대로 적용합니다.
  - Roslyn(`ms-dotnettools.csharp`)과 Open VSX OmniSharp(`muhammad-sammy.csharp`)의 시맨틱 토큰, C# 전용 TextMate 스코프(`keyword.type.cs`, `punctuation.*.cs` 등)를 지원합니다.
  - 활성화 시 `[csharp]` 스코프에 `editor.bracketPairColorization.enabled: false`, `editor.semanticHighlighting.enabled: true`를 적용해 괄호 무지개 색이 Rider 중립 회색을 덮지 않도록 합니다.
  - `unitySense.csharp.riderHighlighting.distinguishStructs`(기본 `false`)를 켜면 `struct`를 별도 색으로 구분합니다.
- **Rider 스타일 경량 Git Blame (Read-Only Annotate)**: 외부 Git 라이브러리 없이 로컬 `git blame --porcelain`만 파싱해 좌측 고정 폭 열에 날짜·작성자를 표시합니다.
  - `unitySense.gitBlame.enabled`, `showGutterColumn`(기본 `true`), `groupConsecutiveCommits`(기본 `false`), `showHeatStrip`(커밋 최신도 컬러 바), `unitySense.toggleGitBlame` 커맨드와 줄 번호 우클릭 메뉴를 제공합니다.
  - `dateFormat`(기본 `YY-MM-DD`, `YYYY`/`YY`/`MM`/`M`/`DD`/`D`/`HH`/`mm`/`ss` 조합 또는 `relative`), `authorDisplay`(`name`/`email`/`emailLocalPart`/`nameAndEmail`/`none`), `columnFormat`(기본 `${date}  ${author}`, `${hash}`/`${summary}` 사용 가능), `columnWidth`(기본 `20`)로 표시 형식을 바꿀 수 있습니다.
  - `foregroundColor`, `uncommittedForegroundColor`, `backgroundColor`, `accentBarColor`(`none`이면 숨김)로 색상을 바꿀 수 있습니다.
  - 현재 커서 줄 끝 인라인 표시(`inlineCurrentLine`, `inlineFormat`, `inlineForegroundColor`)를 지원하며, 좌측 열과 함께 켤 수 있습니다.
  - 미저장 버퍼(`git blame --contents -`), 미커밋 줄, 긴 영문/한글 작성자명 말줄임(`…`), 호버 팝업의 GitFork 검색용 `커밋 해시 복사` 링크를 지원합니다.
  - 자동 줄바꿈(`editor.wordWrap`) 설정은 그대로 두고, 줄바꿈된 2번째 이후 시각 줄은 좌측 열 폭만큼 들여 써서 Blame 열을 침범하지 않습니다.
  - Unity 프로젝트가 아닌 Git 워크스페이스에서도 동작합니다 (`onStartupFinished`, `workspaceContains:.git` 활성화).
- **Antigravity IDE 지원 & Open VSX 배포**: 태그 푸시 시 GitHub Release, VS Code Marketplace(`VSCE_PAT`)와 함께 Open VSX Registry(`OVSX_PAT`)에도 게시합니다.

### Changed
- **직렬화 필드 인스펙터 값 CodeLens 기본 숨김**: `unitySense.codeLens.showSerializedFieldValues`(기본 `false`)를 추가했고, 숨김 상태에서는 `getSerializedValues` RPC 호출도 하지 않습니다.
- **유니티 이벤트 함수 CodeLens 라벨 간소화**: `[UnitySense] 유니티 이벤트 함수 (MonoBehaviour) · 매 프레임 호출`을 `MonoBehaviour` / `MonoBehaviour, 매 프레임 호출`로 줄였습니다.
- **릴리스 버전 관리 정리**: 확장 버전은 정식 릴리스 때만 올립니다. 로컬 테스트는 `node tools/cli.mjs package:vsix:dev`로 `x.y.(z+1)-dev.<시각>` 버전의 VSIX를 `dist/dev/`에 만들고, 릴리스는 `release:prepare <x.y.z>`로 준비합니다. CI는 태그·`package.json`·CHANGELOG 버전이 다르면 게시하지 않습니다(`verify:release-tag`).

## [1.0.2] - 2026-11-24

### Changed
- **`Directory.Build.props` 자동 생성 완전 제거 & 경량 C# 진단기 전환**: 대상 Unity 프로젝트에 어떤 파일도 생성하지 않도록 `MsbuildAnalyzerInjector`를 제거하고, 기존 `ProjectSettingsWatcher` 및 VS Code C# 확장의 LSP(`executeHoverProvider`)를 재활용하는 경량 `unitysense-csharp` 진단기(`UB1002`, `UB1003`, `UB2001`~`UB2004`, `UB3002`, `UB3003`)로 전환했습니다.
- **Shader 프로퍼티 사용처 및 `#include` 기반 검사 정밀화**: `[Toggle]`, `[ToggleOff]`, `[KeywordEnum]` 키워드 전용 프로퍼티와 ShaderLab 렌더 상태(`Cull [_Cull]` 등) 참조 프로퍼티의 SRP Batcher 오탐을 제거하고, `#include` 파일을 포함해 HLSL 변수로 실제 참조되는 경우에만 `CBUFFER_START(UnityPerMaterial)` 경고를, 어디에도 사용되지 않는 경우 미사용 프로퍼티 경고를 표시하도록 개선했습니다.

## [1.0.1] - 2026-11-22

### Changed
- **VS Code Marketplace Publisher ID 정규화 & 자동 게시 파이프라인 연동**: `publisher`를 소문자 Marketplace ID(`noogkim`)로 일치시키고 GitHub Actions 태그(`v*`) 푸시 시 `VSCE_PAT`를 통해 VS Code Marketplace 자동 게시가 실행되도록 연동했습니다.

## [1.0.0] - 2026-11-21

### Added
- **Core & Virtual VFS**: `UnityProjectContextManager`, `UnityVirtualPathResolver` (Embedded/Local/Registry/Git/Built-in/Unity 6 PackageCache SemVer 폴백 및 `CGIncludes` 지원), `unity-api.json` API 데이터베이스.
- **ShaderLab / HLSL / Compute / Raytrace LSP & Omni Shader Tools**:
  - `.shader`, `.urtshader`, `.hlsl`, `.hlsli`, `.cginc`, `.cg`, `.compute`, `.hlslinc`, `.raytrace`, `.fx`, `.fxh` 지원.
  - 1:1 UTF-16 오프셋 보존 가상 HLSL 추출, URP/HDRP/Built-in 매크로 프리패스(`TEXTURE2D_X_*`, `RW_TEXTURE2D`), 다단계 `#include` 및 Unity 6 `#include_with_pragmas` 의존성 그래프.
  - 구조체별 동일 필드명(`containerName` & 표현식 체인) 구별 기반 Definition(`F12`), Hover, References, Rename, DocumentHighlight, Semantic Tokens, Outline, SignatureHelp, Color 미리보기, Formatting(문서/범위/On-Type).
  - **UnitySense Shaders** 탐색기 뷰(`unitySense.shaderExplorer`), **Shader Live Profiler(`unitySense.testCurrentShader`)**, `#pragma` 배리언트 수 CodeLens, 키워드 컨텍스트 상태 표시줄 전환 및 `#if`/`#elif`/`#if 0`/`#define FOO 0` 비활성 분기 Dimming.
- **C# Smart Domain Completion & F12 Definition**:
  - Tag, Layer, SortingLayer, Input Axis, Build Scene, Shader Property, Animator Parameter, `Resources.Load`, `InputActions`, `.Q<T>` 컨텍스트 문자열 자동완성 및 순수 Location Hover + Live Unity Editor UDP / 로컬 파일 `F12` 정의 이동.
  - `MonoBehaviour`, `NetworkBehaviour`, `UIBehaviour`, `ScriptableObject`, `Editor`, `StateMachineBehaviour` 이벤트/코루틴/Unity 6 `async Awaitable` 자동 생성 및 일괄 생성 커맨드.
- **Roslyn Static Analyzers (`UB1xxx`~`UB4xxx`) & CodeFixes**:
  - `Directory.Build.props` 비침습 MSBuild 주입기, `netstandard2.0` 호환 API 및 `SequentialFixAllProvider`(단건 + `Fix All` + `partial class` 타 파일 `Awake()` 지원).
  - `UB1001`/`UB1002`: 콜그래프 기반 `Camera.main`, `GetComponent<T>()`, `FindObjectOfType` 탐지 및 `Awake()` 자동 캐싱 Quick-Fix/CodeFix (`Awake() => ...;` 블록 변환 포함).
  - `UB1003`: `Shader.PropertyToID` / `Animator.StringToHash` 정적 필드 추출 Quick-Fix/CodeFix.
  - `UB2001`~`UB2004`: `[BurstCompile]` 관리형 타입/박싱/문자열/예외 검사.
  - `UB3001`~`UB3003`: Tag/Layer/Scene/`Invoke`/`StartCoroutine` 문자열 정합성 검사.
  - `UB4001`: `[FormerlySerializedAs]` 리팩토링 및 Unity 직렬화 필드(`CS0649`/`CS0169`/`IDE0051`) 경고 억제.
- **YAML Asset Indexer & CodeLens (`UnityBrain.Daemon`)**:
  - `.unity`, `.prefab`(Nested Prefab / Prefab Variant), `.asset`, `.controller` 무할당 스트리밍 파싱 및 증분 `UBIX` 바이너리 캐시, Content-Length JSON-RPC 데몬, 사용처·인스펙터 값·`UnityEvent` 콜백 CodeLens.
- **Ecosystem Integration**:
  - `.meta`/GUID 4사분면 생명주기 자동 동기화 및 고아 `.meta` 정리, `.asmdef` InlayHint/F12/순환 참조 진단, UI Toolkit(`.uxml`, `.uss`) 지원, `.vscode/launch.json` JSONC 안전 병합 및 `Editor.log` 열기.
- **Release Packaging & CI**: `.vscodeignore`, VS Code Marketplace 호환 매니페스트, `netstandard2.0` + `.NET 8.0+` 범용 빌드 프로파일, GitHub Actions VSIX 릴리스 워크플로 및 `unitysense-1.0.0.vsix`.
