using UnityEngine;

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
    /// 1. Event Functions & Rider Dark Theme 테스트용 스크립트.
    /// - 클래스 본문 빈 줄에서 Ctrl+Space 또는 `void ` 입력 시 Unity 이벤트 함수(Start, Update, OnTriggerEnter 등) 자동완성 확인
    /// - Rider Dark 하이라이팅 옵션 ON 시 class(#C191FF), interface/enum(#E1BFFF), method(#3ACC9B), field(#65C3CC) 확인
    /// </summary>
    public class EventFunctionsAndTheme : MonoBehaviour, IFeatureTestable
    {
        [SerializeField] private float _moveSpeed = 5f;
        private HeroStats _stats;

        private void Awake()
        {
            _stats = new HeroStats { Speed = _moveSpeed, Health = 100 };
        }

        public void RunTest()
        {
            Debug.Log($"Speed={_stats.Speed}, Health={_stats.Health}");
        }

        // 아래 빈 줄에서 `void On` 입력 또는 Ctrl+Shift+P -> "[UnitySense] 유니티 이벤트 함수 자동 생성..." 테스트
    }
}
