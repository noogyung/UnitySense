using Unity.Burst;
using UnityEngine;

namespace TestUnity.Gameplay
{
    /// <summary>
    /// 3. C# 정적 분석기(UB1002, UB1003, UB1004, UB2003) & QuickFix(전구) 테스트용 스크립트.
    /// </summary>
    public class AnalyzersAndQuickFixes : MonoBehaviour
    {
        [SerializeField] private Animator _animator;

        private void Update()
        {
            // UB1002: Update() 내 캐싱되지 않은 GetComponent / Camera.main 호출 (QuickFix: Awake 캐싱)
            var rb = GetComponent<Rigidbody>();
            var cam = Camera.main;

            // UB1003: 문자열 기반 Animator 파라미터 호출 (QuickFix: static readonly int 해시 추출)
            _animator.SetFloat("MoveSpeed", 1.0f);

            if (rb != null && cam != null)
            {
                rb.WakeUp();
            }
        }

        [BurstCompile]
        public static void BurstJobSample(int value)
        {
            // UB2003: BurstCompile 메서드 내 문자열 보간(관리되는 할당) 경고
            string msg = $"Value: {value}";
            Debug.Log(msg);
        }
    }
}
