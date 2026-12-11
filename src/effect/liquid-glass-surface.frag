// Apple Liquid Glass — Layer 2 (replace): Ultra-Clear Translucent Window Veil
// Clips the dragged window smoothly to the exact same iOS superellipse silhouette
// as Layer 1 (`behind`) so sharp rectangular window corners never poke past the
// smooth rounded Liquid Glass lens, while attenuating the window to `window_opacity` (0.10).

uniform float glass_width_px;
uniform float glass_height_px;
uniform float glass_radius_px;
uniform float distortion_depth;
uniform float window_opacity;
uniform float strength;
uniform vec2 light_tilt;

float sdfSuperellipseSmoothPx(vec2 p, vec2 halfSize, float radius, float smoothK) {
    float R = min(radius * 1.528, min(halfSize.x, halfSize.y));
    vec2 inner = max(halfSize - vec2(R), vec2(0.0));
    vec2 d = abs(p) - inner;
    vec2 q = max(d, vec2(0.0));

    float lp = 0.0;
    if (R > 0.001) {
        vec2 qn = q / R;
        vec2 q2 = qn * qn;
        float q4 = dot(q2, q2);
        lp = sqrt(sqrt(q4)) * R;
    } else {
        lp = length(q);
    }

    float k = max(smoothK, 0.001);
    float h = max(k - abs(d.x - d.y), 0.0) / k;
    float smoothMaxD = max(d.x, d.y) + h * h * k * 0.25;
    float inside = min(smoothMaxD, 0.0);

    return inside + lp - R;
}

vec4 shader_main(EffectContext effect) {
    vec4 winSample = texture2D(tex, clamp(effect.texture_uv, vec2(0.0), vec2(1.0)));
    if (strength <= 0.001) {
        return winSample;
    }

    vec2 rect_size = effect.content_rect_phy_px.zw;
    vec2 fragCoord = effect_content_phy_px(effect);
    vec2 glassSize = vec2(
        glass_width_px > 0.0 ? glass_width_px : rect_size.x,
        glass_height_px > 0.0 ? glass_height_px : rect_size.y
    );
    vec2 halfSize = glassSize * 0.5;
    vec2 glassCoord = fragCoord - rect_size * 0.5;

    float glassRadius = glass_radius_px > 0.0
        ? glass_radius_px * effect.scale
        : max(
            effect.frame_radius_phy_px.x > 0.0
                ? effect.frame_radius_phy_px.x
                : (effect.has_clip ? effect.clip_radius_phy_px.x : 22.0 * effect.scale),
            22.0 * effect.scale
        );
    glassRadius = min(glassRadius, min(halfSize.x, halfSize.y) * 0.48);

    float sdfEdge = sdfSuperellipseSmoothPx(glassCoord, halfSize, glassRadius, glassRadius * 0.5);
    float innerDistPx = -sdfEdge;
    float edgeAA = smoothstep(0.0, 1.6 * effect.scale, innerDistPx);
    // Smoothly morph from original window corners (strength=0) to smooth superellipse glass (strength=1)
    float cornerMask = mix(1.0, edgeAA, strength);

    float winScale = mix(1.0, clamp(window_opacity, 0.04, 1.0), strength);
    return winSample * (winScale * cornerMask);
}
