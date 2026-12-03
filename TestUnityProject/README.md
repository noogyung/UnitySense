# TestUnityProject (UnitySense 기능 검증용 프로젝트)

이 폴더는 Git 저장소 환경에서 **UnitySense**의 모든 핵심 기능을 기능별로 1개씩 바로 테스트할 수 있도록 구성된 표준 Unity 프로젝트(`6000.0.23f1`)입니다.

## 기능별 테스트 항목

| 기능 | 테스트 파일 | 확인 방법 |
| --- | --- | --- |
| **1. 이벤트 함수 생성 & Rider Dark 테마** | `Assets/Scripts/01_EventFunctionsAndTheme.cs` | 클래스 본문에서 `void On` 입력 또는 `UnitySense: 유니티 이벤트 함수 자동 생성...`, Rider Dark 색상(`#C191FF`, `#E1BFFF`, `#3ACC9B`, `#65C3CC`) 확인 |
| **2. C# 문자열 자동완성 & F12 이동** | `Assets/Scripts/02_StringCompletionsAndF12.cs` | Tag(`"Enemy"`), Layer(`"Interactable"`), Input(`"Horizontal"`), Scene(`"MainTestScene"`), Animator(`"MoveSpeed"`), Shader(`"TestUnity/FeatureTestLit"`, `"_BaseColor"`), Resources(`"Prefabs/HeroUnit"`), UI Toolkit(`"btn-start"`), Coroutine(`"RunDemoRoutine"`) 자동완성 및 `F12` 이동 |
| **3. C# 정적 분석기 & QuickFix** | `Assets/Scripts/03_AnalyzersAndQuickFixes.cs` | `UB1002` (`GetComponent`, `Camera.main` → Awake 캐싱), `UB1003` (`SetFloat("MoveSpeed")` → 해시 추출), `UB2003` (`[BurstCompile]` 문자열 보간 경고) |
| **4. 전처리기 비활성 분기 & 자동 줄맞춤** | `Assets/Scripts/04_PreprocessorAndAutoIndent.cs` | `#if TEST_ACTIVE_DEFINE` F12 이동(`ProjectSettings.asset`), `#if UNDEFINED_PLATFORM_DEFINE` 비활성 분기 흐림(`0.45`) 및 내부 심볼 F12 이동 |
| **5. 에셋 참조 CodeLens & 인스펙터 값** | `Assets/Scripts/05_AssetUsageCodeLensTarget.cs`<br>`Assets/Scenes/MainTestScene.unity`<br>`Assets/Resources/Prefabs/HeroUnit.prefab` | `2 asset usages`, `Unity Event`(`OnClick -> MainTestScene`), `showSerializedFieldValues: true` 시 `_moveSpeed`/`_unitName` 오버라이드 값 확인 |
| **6. ShaderLab / HLSL LSP 전체 기능** | `Assets/Shaders/FeatureTestLit.shader`<br>`Assets/Shaders/Include/TestCommon.hlsl`<br>`Assets/Shaders/FallbackBase.shader`<br>`Assets/Editor/TestCustomShaderGUI.cs` | `#include`/`#pragma`/`Fallback`/`CustomEditor` F12, `_RIM_LIGHT_ON` 키워드 토글 및 Hover, `Cull` 등 중간 단어 자동완성, Color Picker, Outline, `testCurrentShader` |
| **7. Assembly Definition (`.asmdef`)** | `Assets/Scripts/TestUnity.Gameplay.asmdef`<br>`Assets/Editor/TestUnity.Editor.asmdef` | `GUID:...` InlayHint(`TestUnity.Gameplay`), F12 이동, 참조 자동완성 및 진단 |
| **8. UI Toolkit (UXML / USS)** | `Assets/UIToolkit/TestHud.uxml`<br>`Assets/UIToolkit/TestHud.uss` | UXML `src="TestHud.uss"` F12 이동, USS 선택자/속성 자동완성 |
| **9. Git Blame & `.meta` 동기화** | Git 추적 파일 전체 | 상태바 Blame 요약/팝업, `toggleGitBlame` 거터 열, 파일 생성·이름변경·삭제 시 `.meta` 자동 동기화 |
