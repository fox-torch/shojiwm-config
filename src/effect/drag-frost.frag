uniform vec2 wobble_px;
uniform float energy;
uniform float strength;

// Frosted-glass backdrop shown behind a window while it is dragged. The
// pipeline input is the already-blurred backdrop (what is under the window),
// so this stage only has to refract it with the same lag profile the jelly
// wobble uses on the window's own texture, lift it toward a pale veil, and
// clip it to the window's rounded-rect silhouette. `strength` follows the
// drag translucency spring (0 at rest, 1 at full drag opacity drop), so the
// frosting fades in and out with the glass becoming see-through.
vec4 shader_main(EffectContext effect) {
    if (strength <= 0.001) {
        return vec4(0.0);
    }
    float cover = effect_frame_coverage(effect);
    if (cover <= 0.0) {
        return vec4(0.0);
    }
    // Refraction: the frosted backdrop trails behind like the jelly.
    vec2 frame_uv = clamp(effect_frame_uv(effect), vec2(0.0), vec2(1.0));
    float bend_x = sin(3.14159265 * frame_uv.y);
    float bend_y = sin(3.14159265 * frame_uv.x);
    vec2 lag_phy_px =
        vec2(wobble_px.x * bend_x, wobble_px.y * bend_y) * effect.scale;
    vec2 uv = clamp(
        effect.texture_uv - lag_phy_px / max(effect.texture_size_phy_px, vec2(1.0)),
        vec2(0.0),
        vec2(1.0)
    );
    vec4 color = texture2D(tex, uv);
    // Frosting veil: slight desaturate + brighten, like ground glass.
    float luma = dot(color.rgb, vec3(0.299, 0.587, 0.114));
    color.rgb = mix(color.rgb, vec3(luma), 0.18);
    color.rgb = color.rgb * 1.06 + 0.02;
    // Faint glassy rim just inside the frame edge.
    float sdf = effect_frame_sdf(effect);
    float rim = smoothstep(-8.0 * effect.scale, 0.0, sdf) * 0.10 * energy;
    color.rgb += rim;
    float a = cover * strength;
    return vec4(color.rgb * a, a);
}
