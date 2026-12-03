#define LOCAL_TEST_SYMBOL
using UnityEngine;

namespace TestUnity.Gameplay
{
    /// <summary>
    /// 4. C# 전처리기 비활성 분기 디밍, #if 심볼 F12 이동 및 자동 들여쓰기 테스트용 스크립트.
    /// </summary>
    public class PreprocessorAndAutoIndent : MonoBehaviour
    {
        private int _activeValue = 1;

        private void Start()
        {
            // ProjectSettings.asset 의 TEST_ACTIVE_DEFINE 에 F12 이동 테스트
#if TEST_ACTIVE_DEFINE && LOCAL_TEST_SYMBOL
            Debug.Log($"Active branch: {_activeValue}");
#endif

#if UNDEFINED_PLATFORM_DEFINE
            // 비활성 분기: opacity 0.45 흐림 처리 & F12 이동 시 _activeValue 로 이동 테스트
            int inactiveTemp = _activeValue + 10;
            Debug.Log(inactiveTemp);
#endif
        }
    }
}
