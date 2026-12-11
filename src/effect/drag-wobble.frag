uniform vec2 wobble_px;
uniform float energy;

// Jelly-glass drag wobble, applied to the window's own texture while it
// is being moved. The middle of the window lags behind its motion (a
// sine profile across the window, so the grabbed edges stay put), the
// surface is magnified a touch like a lens, and brightened slightly.
// The silhouette (alpha) always comes from the undisplaced sample, so
// the window's outline and rounded corners never tear. At rest
// (energy 0, no wobble) this is an exact identity pass.
vec4 shader_main(EffectContext effect) {
    vec4 base = texture2D(tex, effect.texture_uv);
    if (energy <= 0.001 && abs(wobble_px.x) < 0.01 && abs(wobble_px.y) < 0.01) {
        return base;
    }
    vec2 frame_uv = clamp(effect_frame_uv(effect), vec2(0.0), vec2(1.0));
    float bend_x = sin(3.14159265 * frame_uv.y);
    float bend_y = sin(3.14159265 * frame_uv.x);
    vec2 lag_px = vec2(wobble_px.x * bend_x, wobble_px.y * bend_y);
    vec2 pos = effect_content_phy_px(effect);
    vec2 center = effect.content_rect_phy_px.zw * 0.5;
    vec2 sample = center + (pos - center) * (1.0 - 0.03 * energy);
    sample += lag_px * effect.scale;
    vec2 uv = effect_texture_uv_from_content_phy_px(effect, sample);
    vec4 color = texture2D(tex, clamp(uv, vec2(0.0), vec2(1.0)));
    color.rgb *= 1.0 + 0.06 * energy;
    return vec4(color.rgb, base.a);
}
