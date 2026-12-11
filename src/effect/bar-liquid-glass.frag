// Ultra-lightweight 0-tap analytical Liquid Glass shader for the Taskbar (shoji-bar-4-bar).
// Computes top/bottom curved glass bezel, subtle Snell refraction, unified tint, and
// crisp luminous specular rim directly from fragment coordinates (zero neighbor mask taps).

uniform sampler2D layer_mask;
uniform float opacity_threshold;
uniform float mask_feather;

uniform float bezel_px;
uniform float distortion_strength;
uniform float chromatic_shift_px;
uniform float rim_strength;
uniform float tint_r;
uniform float tint_g;
uniform float tint_b;
uniform float tint_opacity;

vec3 sampleBackdrop(EffectContext effect, vec2 contentCoord) {
    vec2 uv = clamp(
        effect_texture_uv_from_content_phy_px(effect, contentCoord),
        vec2(0.0),
        vec2(1.0)
    );
    return texture2D(tex, uv).rgb;
}

vec4 shader_main(EffectContext effect) {
    float layer_alpha = texture2D(layer_mask, effect.texture_uv).a;
    float mask = smoothstep(
        opacity_threshold - mask_feather,
        opacity_threshold + mask_feather,
        layer_alpha
    );
    if (mask <= 0.001) {
        return vec4(0.0);
    }

    vec2 rectSize = effect.content_rect_phy_px.zw;
    vec2 fragCoord = effect_content_phy_px(effect);
    float bezel = max(bezel_px * effect.scale, 6.0 * effect.scale);

    // Distance to nearest bar edge (top/bottom for horizontal bar, left/right for vertical bar)
    bool horizontal = rectSize.x >= rectSize.y;
    float dNear = horizontal ? fragCoord.y : fragCoord.x;
    float dFar = horizontal ? (rectSize.y - fragCoord.y) : (rectSize.x - fragCoord.x);
    float edgeDist = min(dNear, dFar);

    float omx = clamp(1.0 - edgeDist / bezel, 0.0, 1.0);
    vec2 gradDir = horizontal
        ? vec2(0.0, dNear <= dFar ? -1.0 : 1.0)
        : vec2(dNear <= dFar ? -1.0 : 1.0, 0.0);

    vec3 tintCol = vec3(tint_r, tint_g, tint_b);
    float tAmt = clamp(tint_opacity, 0.0, 0.92);

    vec3 glassColor;
    if (omx < 0.02) {
        glassColor = sampleBackdrop(effect, fragCoord);
    } else {
        float thicknessScale = clamp(distortion_strength, 0.0, 1.8);
        float slope = clamp(omx * 1.45 * thicknessScale, 0.0, 2.4);
        vec3 N = normalize(vec3(gradDir * slope, 1.0));
        vec3 I = vec3(0.0, 0.0, -1.0);
        float baseIor = 1.48;
        float rayHeightPx = bezel * thicknessScale * 0.65;
        vec3 Rg = refract(I, N, 1.0 / baseIor);
        vec2 offG = (Rg.xy / max(-Rg.z, 0.22)) * rayHeightPx;
        float disp = 0.12 * clamp(chromatic_shift_px, 0.0, 2.0) * omx;
        if (disp > 0.015) {
            vec2 offR = offG * (1.0 - disp * 0.55);
            vec2 offB = offG * (1.0 + disp * 0.55);
            glassColor = vec3(
                sampleBackdrop(effect, fragCoord + offR).r,
                sampleBackdrop(effect, fragCoord + offG).g,
                sampleBackdrop(effect, fragCoord + offB).b
            );
        } else {
            glassColor = sampleBackdrop(effect, fragCoord + offG);
        }
    }

    // Subtle vibrancy + unified glass tint
    float luma = dot(glassColor, vec3(0.2126, 0.7152, 0.0722));
    glassColor = mix(vec3(luma), glassColor, 1.12);
    glassColor = mix(glassColor, tintCol, tAmt * mix(1.0, 0.78, omx));

    // Crisp luminous top/left glass bevel rim
    float rimScale = clamp(rim_strength, 0.0, 2.0);
    float rimPx = 1.8 * effect.scale;
    float edgeRim = 1.0 - smoothstep(0.0, rimPx, edgeDist);
    float sideBoost = dNear <= dFar ? 0.85 : 0.35;
    float rimIntensity = edgeRim * sideBoost * rimScale;
    vec3 rimTint = clamp(glassColor * 0.42 + vec3(0.58), 0.0, 1.0);
    glassColor = mix(glassColor, rimTint, clamp(rimIntensity, 0.0, 0.78));

    return vec4(glassColor * mask, mask);
}
