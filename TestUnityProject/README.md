# TestUnityProject (UnitySense 기능 검증용 프로젝트)

이 폴더는 Git 저장소 환경에서 **UnitySense**의 기능을 **파일 종류별 1개씩**만 배치해 테스트할 수 있도록 구성된 표준 Unity 프로젝트(`6000.0.23f1`)입니다.

## 파일 종류별 구성

| 파일 종류 | 파일 경로 | 테스트 가능한 기능 |
| --- | --- | --- |
| **`.cs` (C# 스크립트)** | `Assets/Scripts/UnitySenseTestScript.cs` | Rider Dark 하이라이팅, 이벤트 함수 생성, 문자열 자동완성 & F12(Tag/Layer/Input/Scene/Animator/Shader/Resources/UIToolkit/Coroutine), 정적 분석(`UB1002`/`UB1003`/`UB2003`) & QuickFix, 전처리기(`#if`) 디밍 & F12, 에셋 참조/직렬화 값 CodeLens, UnityEvent 콜백, `CustomEditor` |
| **`.shader` (ShaderLab)** | `Assets/Shaders/FeatureTestLit.shader` | `#include`/`#pragma`/`CustomEditor` F12, `_RIM_LIGHT_ON` 키워드 토글 & Hover, 중간 단어 자동완성, Color Picker, Outline, `testCurrentShader`, SRP Batcher/구문 진단 |
| **`.hlsl` (HLSL Include)** | `Assets/Shaders/Include/TestCommon.hlsl` | `#include` 역참조 F12, HLSL 함수 시그니처/Hover, 스코프 진단 |
| **`.asmdef` (Assembly Def)** | `Assets/Scripts/TestUnity.Gameplay.asmdef` | `.asmdef` JSON 스키마 검증, 참조 자동완성, InlayHint |
| **`.unity` (Scene)** | `Assets/Scenes/MainTestScene.unity` | 씬 내 스크립트 참조 CodeLens, `_moveSpeed: 12.5` / `_unitName: SceneHero` 인스펙터 값 미리보기, `OnStartClicked` UnityEvent |
| **`.prefab` (Prefab)** | `Assets/Resources/Prefabs/HeroUnit.prefab` | 프리팹 참조 CodeLens, `_moveSpeed: 8` / `_unitName: PrefabHero` 인스펙터 값 미리보기, `Resources.Load` F12 |
| **`.controller` (Animator)** | `Assets/Animations/HeroAnimator.controller` | `MoveSpeed`, `Attack`, `IsGrounded` 파라미터 자동완성 & F12 |
| **`.uxml` (UI Toolkit)** | `Assets/UIToolkit/TestHud.uxml` | `btn-start` 요소 자동완성 & F12, `src="TestHud.uss"` F12 |
| **`.uss` (UI Toolkit Style)** | `Assets/UIToolkit/TestHud.uss` | USS 선택자/속성 자동완성 |
| **Git / `.meta`** | `.gitignore` + 각 `.meta` 파일 | 상태바 Git Blame/거터 열, 파일 생성·이름변경·삭제 시 `.meta` 자동 동기화 |
