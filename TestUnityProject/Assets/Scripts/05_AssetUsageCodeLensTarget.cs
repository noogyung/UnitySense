using UnityEngine;

namespace TestUnity.Gameplay
{
    /// <summary>
    /// 5. Unity Asset Usage CodeLens & Inspector 직렬화 값 미리보기 테스트용 스크립트.
    /// - MainTestScene.unity 및 HeroUnit.prefab 에서 이 스크립트(GUID: aaaa0005aaaa0005aaaa0005aaaa0005)를 참조함
    /// - `unitySense.codeLens.showSerializedFieldValues: true` 시 _moveSpeed, _unitName 위에 인스펙터 값 CodeLens 표시
    /// </summary>
    public class AssetUsageCodeLensTarget : MonoBehaviour
    {
        [SerializeField] private float _moveSpeed = 5f;
        [SerializeField] private string _unitName = "DefaultUnit";

        public void OnStartClicked()
        {
            Debug.Log($"{_unitName} moving at {_moveSpeed}");
        }
    }
}
