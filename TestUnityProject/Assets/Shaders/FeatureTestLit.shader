Shader "TestUnity/FeatureTestLit"
{
    Properties
    {
        _BaseColor ("Base Color", Color) = (0.2, 0.7, 1.0, 1.0)
        _RimColor ("Rim Color", Color) = (1.0, 0.85, 0.3, 1.0)
        _RimPower ("Rim Power", Range(0.5, 8.0)) = 3.0
    }

    SubShader
    {
        Tags { "RenderType" = "Opaque" "RenderPipeline" = "UniversalPipeline" }

        Pass
        {
            Name "ForwardLit"
            Cull Back
            ZWrite On

            HLSLPROGRAM
            #pragma vertex Vert
            #pragma fragment Frag
            #pragma shader_feature_local _RIM_LIGHT_ON

            #include "Include/TestCommon.hlsl"

            float4 _BaseColor;
            float4 _RimColor;
            float _RimPower;

            struct Attributes
            {
                float4 positionOS : POSITION;
                float3 normalOS : NORMAL;
            };

            struct Varyings
            {
                float4 positionHCS : SV_POSITION;
                float3 normalWS : TEXCOORD0;
                float3 viewDirWS : TEXCOORD1;
            };

            Varyings Vert(Attributes input)
            {
                Varyings output;
                output.positionHCS = input.positionOS;
                output.normalWS = normalize(input.normalOS);
                output.viewDirWS = float3(0.0, 0.0, 1.0);
                return output;
            }

            half4 Frag(Varyings input) : SV_Target
            {
                half3 color = (half3)_BaseColor.rgb;
                #ifdef _RIM_LIGHT_ON
                color = ApplyRimLight(color, (half3)input.normalWS, (half3)input.viewDirWS, (half)_RimPower, (half3)_RimColor.rgb);
                #endif
                return half4(color, _BaseColor.a);
            }
            ENDHLSL
        }
    }

    Fallback "Diffuse"
    CustomEditor "TestUnity.Gameplay.TestCustomShaderGUI"
}
