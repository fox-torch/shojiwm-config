// Unified Liquid Glass tint & vibrancy pass for window frames / titlebars
uniform float tint_r;
uniform float tint_g;
uniform float tint_b;
uniform float tint_opacity;

vec4 shader_main(EffectContext effect) {
    vec4 src = texture2D(tex, effect.texture_uv);
    vec3 c = src.rgb;
    float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
    c = clamp(mix(vec3(luma), c, 1.14), 0.0, 1.0);
    vec3 tintCol = vec3(tint_r, tint_g, tint_b);
    float tAmt = clamp(tint_opacity, 0.0, 0.85);
    c = mix(c, tintCol, tAmt);
    return vec4(c, src.a);
}
