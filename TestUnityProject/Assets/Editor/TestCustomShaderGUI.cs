using UnityEditor;

namespace TestUnity.Editor
{
    /// <summary>
    /// FeatureTestLit.shader 의 CustomEditor "TestUnity.Editor.TestCustomShaderGUI" F12 이동 및 프로퍼티 참조 테스트용.
    /// </summary>
    public class TestCustomShaderGUI : ShaderGUI
    {
        public override void OnGUI(MaterialEditor materialEditor, MaterialProperty[] properties)
        {
            FindProperty("_RimPower", properties, false);
            base.OnGUI(materialEditor, properties);
        }
    }
}
