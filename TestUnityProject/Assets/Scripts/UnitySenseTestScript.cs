#define LOCAL_TEST_SYMBOL
using System.Collections;
using Unity.Burst;
using UnityEngine;
using UnityEngine.SceneManagement;
using UnityEngine.UIElements;

namespace TestUnity.Gameplay
{
    public interface IFeatureTestable
    {
        void RunTest();
    }

    public struct HeroStats
    {
        public float Speed;
        public int Health;
    }

    /// <summary>
    /// UnitySense C# 기능 통합 테스트 스크립트 (파일 종류별 1개 구성).
    /// - Rider Dark 하이라이팅, 이벤트 함수 생성, 문자열 자동완성 & F12, 정적 분석기(UB1002/UB1003/UB2003) & QuickFix,
    ///   전처리기(#if) 디밍 & F12, 에셋 참조/인스펙터 직렬화 값 CodeLens, UnityEvent 콜백을 한 파일에서 검증
    /// </summary>
    public class UnitySenseTestScript : MonoBehaviour, IFeatureTestable
    {
        private static readonly int MoveSpeedId = Animator.StringToHash("MoveSpeed");
        private static readonly int AttackHash = Animator.StringToHash("Attack");
        private static readonly int BaseColorId = Shader.PropertyToID("_BaseColor");

        [SerializeField] private float _moveSpeed = 5f;
        [SerializeField] private string _unitName = "DefaultUnit";
        [SerializeField] private Animator _animator;
        [SerializeField] private Material _material;
        [SerializeField] private UIDocument _uiDocument;

        private HeroStats _stats;
        private int _activeValue = 1;

        private void Awake()
        {
            _stats = new HeroStats { Speed = _moveSpeed, Health = 100 };
        }

        private void Start()
        {
            // 1. Tag / Layer / Input / Scene 문자열 자동완성 & F12
            bool isEnemy = gameObject.CompareTag("Enemy");
            int interactLayer = LayerMask.NameToLayer("Interactable");
            float moveX = Input.GetAxis("Horizontal");
            SceneManager.LoadScene("MainTestScene");

            // 2. Animator / Shader / Resources / UI Toolkit / Coroutine 자동완성 & F12
            _animator.SetFloat(MoveSpeedId, moveX);
            _animator.SetTrigger(AttackHash);

            Shader litShader = Shader.Find("TestUnity/FeatureTestLit");
            _material.SetColor(BaseColorId, Color.white);

            GameObject heroPrefab = Resources.Load<GameObject>("Prefabs/HeroUnit");
            if (_uiDocument != null)
            {
                Button startBtn = _uiDocument.rootVisualElement.Q<Button>("btn-start");
                startBtn?.SetEnabled(true);
            }

            StartCoroutine("RunDemoRoutine");

            // 3. 전처리기 활성/비활성 분기 & F12 이동
#if TEST_ACTIVE_DEFINE && LOCAL_TEST_SYMBOL
            Debug.Log($"{_unitName} {_stats.Speed} {isEnemy} {interactLayer} {litShader} {heroPrefab}");
#endif

#if UNDEFINED_PLATFORM_DEFINE
            int inactiveTemp = _activeValue + 10;
            Debug.Log(inactiveTemp);
#endif
        }

        private void Update()
        {
            // UB1002: Update() 내 캐싱되지 않은 GetComponent / Camera.main (QuickFix: Awake 캐싱)
            var rb = GetComponent<Rigidbody>();
            var cam = Camera.main;

            // UB1003: 문자열 기반 Animator 파라미터 (QuickFix: static readonly int 해시 추출)
            _animator.SetFloat("MoveSpeed", 1.0f);

            if (rb != null && cam != null)
            {
                rb.WakeUp();
            }
        }

        public void RunTest()
        {
            Debug.Log($"Speed={_stats.Speed}, Health={_stats.Health}");
        }

        public void OnStartClicked()
        {
            Debug.Log($"{_unitName} moving at {_moveSpeed}");
        }

        private IEnumerator RunDemoRoutine()
        {
            yield return null;
        }

        // [BurstCompile]
        // public static void BurstJobSample(int value)
        // {
        //     // UB2003: BurstCompile 메서드 내 문자열 보간 경고
        //     // string msg = $"Value: {value}";
        //     Debug.Log(msg);
        // }
    }

#if UNITY_EDITOR
    /// <summary>
    /// FeatureTestLit.shader 의 CustomEditor F12 이동 및 프로퍼티 참조 테스트용.
    /// </summary>
    public class TestCustomShaderGUI : UnityEditor.ShaderGUI
    {
        public override void OnGUI(UnityEditor.MaterialEditor materialEditor, UnityEditor.MaterialProperty[] properties)
        {
            FindProperty("_RimPower", properties, false);
            base.OnGUI(materialEditor, properties);
        }
    }
#else
    public class TestCustomShaderGUI : MonoBehaviour
    {
        // Editor 전용 클래스이므로, 빌드 시 제거됨.
    }   
#endif
}
