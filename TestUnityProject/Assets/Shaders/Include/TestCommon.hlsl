#ifndef TEST_COMMON_HLSL_INCLUDED
#define TEST_COMMON_HLSL_INCLUDED

inline half3 ApplyRimLight(half3 baseColor, half3 normalWS, half3 viewDirWS, half rimPower, half3 rimColor)
{
    half ndotv = saturate(dot(normalWS, viewDirWS));
    half fresnel = pow(1.0h - ndotv, rimPower);
    return baseColor + rimColor * fresnel;
}

#endif
