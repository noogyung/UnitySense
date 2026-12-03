Shader "TestUnity/FallbackBase"
{
    Properties
    {
        _Color ("Color", Color) = (1, 1, 1, 1)
    }

    SubShader
    {
        Tags { "RenderType" = "Opaque" }

        Pass
        {
            Name "BaseForward"
            Cull Back
            ZWrite On
        }
    }
}
