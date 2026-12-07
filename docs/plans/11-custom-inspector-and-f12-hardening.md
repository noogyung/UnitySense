# Plan 11: C# Custom Inspector 연결 우선 표시 · 참조 통합 & 비동기 `.cs` 인덱스 SOLID 설계서

> **Status**: Completed  
> **Scope**: C# `[CustomEditor(typeof(...))]` 우선 표시 / `FindProperty` 참조 통합 / `Library/PackageCache` 비동기 `.cs` 인덱싱 설계 및 구현 완료

---

## 1. 해결 목표 및 제약

1. **C# `[CustomEditor(typeof(TargetClass))]` 우선 연결 표시**:
   - 대상 `MonoBehaviour` / `ScriptableObject` 클래스 상단 CodeLens에 연결된 Custom Inspector(`CustomEditor`)를 최우선으로 표시하고 클릭 시 해당 `Editor` 스크립트로 즉시 이동한다.
2. **Custom Inspector에서 다루는 직렬화 필드의 참조 누락 해소**:
   - `serializedObject.FindProperty("fieldName")` / `FindPropertyRelative(...)` / `nameof(Target.field)`로만 접근되는 직렬화 필드가 Roslyn 기본 `0 references`처럼 보이지 않도록 UnitySense CodeLens 및 `Peek References`에서 Custom Inspector 참조를 함께 노출한다.
3. **`CustomEditor` / `Fallback` `F12` 최초 스캔 비동기화**:
   - 현재 `customEditorFileSearch.ts`의 `collectCsFilesInRoot`가 `Assets/`·`Packages/`·`Library/PackageCache/`를 동기(`fs.readdirSync` + `fs.realpathSync`)로 순회하는 병목을 백그라운드 비동기 인덱스로 대체한다.
4. **불변 제약 (`AGENTS.md` §3 & `verify:invariants`)**:
   - 순수 도메인 모듈은 `vscode` import 금지 (`PureDomain` / `PureTransitive`), 모든 파일 `<= 450`줄 (`LineRatchet`), 순환 참조 금지 (`NoCycles`), 대상 Unity 프로젝트 무오염(`.csproj` 등 생성 금지).

---

## 2. SOLID 모듈 분해 설계

### 2.1 C# Custom Inspector 순수 파서 & 인덱스 (`PureDomain`)

| 모듈 | 책임 (SRP) | 입출력 계약 |
| --- | --- | --- |
| `packages/extension/src/codelens/customInspectorParser.ts` | 단일 `.cs` 파일에서 `[CustomEditor(typeof(T), editorForChildClasses)]` 선언과 `FindProperty` / `FindPropertyRelative` 문자열·`nameof(...)` 참조 추출 (`csharpLexer.ts` 재사용) | `parseCustomInspectorFile(filePath, content): CustomInspectorDescriptor[]` |
| `packages/extension/src/codelens/customInspectorIndex.ts` | `TargetClassName -> CustomInspectorDescriptor[]` 인메모리 인덱스 유지, 파일 단위 증분 갱신(`upsertFile` / `removeFile`), `Assets/Editor` 우선 정렬 | `getInspectorsForTarget(className, namespaceName?): CustomInspectorDescriptor[]` |

#### 인터페이스 분리 & 의존성 역전 (ISP / DIP)
- `UnityAssetUsageCodeLensProvider`는 파일시스템이나 파서를 직접 알지 않고 좁은 조회 인터페이스 `ICustomInspectorLookup`만 주입받는다:
  ```ts
  export interface ICustomInspectorLookup {
    getInspectorsForTarget(targetClassName: string): readonly CustomInspectorSummary[];
    getFieldReferencesForTarget(targetClassName: string, fieldName: string): readonly CustomInspectorFieldRef[];
  }
  ```
- **CodeLens 우선순위 규칙**:
  1. 클래스 선언 줄(`decls.classes`): `Custom Inspector: <EditorClassName>` CodeLens를 **에셋 참조 CodeLens보다 앞에** 배치(`unitySense.openCustomInspector` 명령으로 즉시 이동, 복수 개일 경우 QuickPick 선택).
  2. 필드/프로퍼티 선언 줄(`decls.fields`): `serializedObject.FindProperty("...")`에 매칭되는 경우 `[UnitySense] Custom Inspector 참조 N곳` CodeLens(또는 기존 직렬화 값 CodeLens와 결합) 표시 및 클릭 시 해당 `FindProperty` 줄로 이동.

---

### 2.2 비동기 `.cs` 파일 인덱스 (`DIP` 기반 `ICsFileIndexProvider`)

- **문제**: `packages/unity-core/src/shader/customEditor/customEditorFileSearch.ts`의 `collectCsFilesInRoot`는 순수 패키지(`unity-core`) 내부에 있어 VS Code `WorkspaceFileIndex`나 비동기 워커를 직접 알지 못함.
- **해결 (DIP)**:
  1. `packages/unity-core/src/shader/customEditor/customEditorCache.ts`에 선택적 인덱스 제공자 인터페이스를 정의한다:
     ```ts
     export interface ICsFileIndexProvider {
       getCachedCsFiles(rootDir: string): readonly string[] | null;
       scheduleWarmup?(roots: readonly string[]): void;
     }
     ```
  2. `packages/extension/src/features/shaderLspClientManager.ts` 초기화 시점에 `sharedWorkspaceFileIndex` 기반 어댑터를 주입하고, 활성화 직후 유휴 시간(`setTimeout(..., 50)`)에 `Assets/`, `Packages/`, `Library/PackageCache/` `.cs` 목록을 비동기로 프리워밍한다.
  3. `collectCsFilesInRoot`는 `provider.getCachedCsFiles(rootDir)`가 히트하면 디스크 `readdirSync`/`realpathSync` 없이 즉시 반환하고, 미스 시에만 기존 동기 탐색을 폴백으로 수행해 기존 테스트 및 오프라인 계약을 100% 유지한다.

---

## 3. 단계별 구현 & 검증 계획

1. **Step 1 (비동기 `.cs` 인덱스 DIP)**: `ICsFileIndexProvider` 도입 + `WorkspaceFileIndex` 어댑터 프리워밍 + 단위 테스트(`100ms` 이내 워밍업 캐시 히트 검증).
2. **Step 2 (C# Custom Inspector 파서 & 인덱스)**: `customInspectorParser.ts`, `customInspectorIndex.ts` 구현 + `Editor/` 우선 정렬·`FindProperty` 줄 번호 정확도 테스트.
3. **Step 3 (CodeLens & 명령 통합)**: `UnityAssetUsageCodeLensProvider` 및 `csharpFeature.ts`에 `unitySense.openCustomInspector` 명령 연동 + E2E 검증 (`TestUnityProject/Assets/Scripts/UnitySenseTestScript.cs`).
4. **검증 게이트**: `typecheck`, `verify:invariants` (`LineRatchet <= 450`, `PureDomain`, `NoCycles`), `node tools/cli.mjs test`, `package:vsix:dev`.
