using System.Collections;
using UnityEngine;
using UnityEngine.SceneManagement;
using UnityEngine.UIElements;

namespace TestUnity.Gameplay
{
    /// <summary>
    /// 2. C# 문자열 자동완성 & F12 이동 테스트용 스크립트.
    /// </summary>
    public class StringCompletionsAndF12 : MonoBehaviour
    {
        private static readonly int MoveSpeedId = Animator.StringToHash("MoveSpeed");
        private static readonly int AttackHash = Animator.StringToHash("Attack");
        private static readonly int BaseColorId = Shader.PropertyToID("_BaseColor");

        [SerializeField] private Animator _animator;
        [SerializeField] private Material _material;
        [SerializeField] private UIDocument _uiDocument;

        private void Start()
        {
            // Tag / Layer / Input / Scene 자동완성 ("" 안에서 Ctrl+Space) & F12
            bool isEnemy = gameObject.CompareTag("Enemy");
            int interactLayer = LayerMask.NameToLayer("Interactable");
            float moveX = Input.GetAxis("Horizontal");
            SceneManager.LoadScene("MainTestScene");

            // Animator 파라미터 자동완성 & F12 (HeroAnimator.controller)
            _animator.SetFloat(MoveSpeedId, moveX);
            _animator.SetTrigger(AttackHash);

            // Shader & Shader Property 자동완성 & F12 (FeatureTestLit.shader)
            Shader litShader = Shader.Find("TestUnity/FeatureTestLit");
            _material.SetColor(BaseColorId, Color.white);

            // Resources.Load 경로 자동완성 & F12 (Assets/Resources/Prefabs/HeroUnit.prefab)
            GameObject heroPrefab = Resources.Load<GameObject>("Prefabs/HeroUnit");

            // UI Toolkit UXML 요소 이름 자동완성 & F12 (Assets/UIToolkit/TestHud.uxml)
            if (_uiDocument != null)
            {
                Button startBtn = _uiDocument.rootVisualElement.Q<Button>("btn-start");
                startBtn?.SetEnabled(true);
            }

            // Coroutine 이름 자동완성 & F12
            StartCoroutine("RunDemoRoutine");
            Debug.Log($"{isEnemy} {interactLayer} {litShader} {heroPrefab}");
        }

        private IEnumerator RunDemoRoutine()
        {
            yield return null;
        }
    }
}
