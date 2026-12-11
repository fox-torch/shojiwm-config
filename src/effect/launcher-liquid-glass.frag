// Heavy Apple Liquid Glass for centered layer-shell panels (e.g. Win-key Launcher)
// Uses the same 3D Convex Squircle Snell Refraction + RGB Dispersion + Rim Light as window drag,
// tuned stronger and clipped cleanly via layer_mask so open/close animations blend smoothly.

uniform sampler2D layer_mask;
uniform float opacity_threshold;
uniform float mask_feather;

uniform float glass_width_px;
uniform float glass_height_px;
uniform float glass_radius_px;
uniform float distortion_depth;
uniform float distortion_strength;
uniform float chromatic_shift_px;
uniform float glass_zoom;
uniform float strength;
uniform float rim_strength;
uniform float tint_r;
uniform float tint_g;
uniform float tint_b;
uniform float tint_opacity;

float sdfSuperellipseSmoothPx(vec2 p, vec2 halfSize, float radius, float smoothK) {
    float R = min(radius * 1.528, min(halfSize.x, halfSize.y));
    vec2 inner = max(halfSize - vec2(R), vec2(0.0));
    vec2 d = abs(p) - inner;
    vec2 q = max(d, vec2(0.0));

    float lp = 0.0;
    if (R > 0.001) {
        vec2 qn = q / R;
        vec2 q2 = qn * qn;
        lp = sqrt(sqrt(dot(q2, q2))) * R;
    } else {
        lp = length(q);
    }

    float k = max(smoothK, 0.001);
    float h = max(k - abs(d.x - d.y), 0.0) / k;
    float smoothMaxD = max(d.x, d.y) + h * h * k * 0.25;
    return min(smoothMaxD, 0.0) + lp - R;
}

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
    if (mask <= 0.001 || strength <= 0.001) {
        return vec4(0.0);
    }

    vec2 rect_size = effect.content_rect_phy_px.zw;
    vec2 fragCoord = effect_content_phy_px(effect);
    vec2 rectCenter = rect_size * 0.5;
    vec2 glassSize = vec2(
        glass_width_px > 0.0 ? glass_width_px * effect.scale : rect_size.x,
        glass_height_px > 0.0 ? glass_height_px * effect.scale : rect_size.y
    );
    vec2 halfSize = glassSize * 0.5;
    vec2 glassCoord = fragCoord - rectCenter;

    float minDim = max(min(glassSize.x, glassSize.y), 1.0);
    float bezelPx = clamp(minDim * clamp(distortion_depth, 0.06, 0.35), 36.0 * effect.scale, 130.0 * effect.scale);

    float glassRadius = glass_radius_px > 0.0
        ? glass_radius_px * effect.scale
        : 22.0 * effect.scale;
    glassRadius = min(glassRadius, min(halfSize.x, halfSize.y) * 0.48);

    float optSmoothK = bezelPx * 0.58;
    float sdfEdge = sdfSuperellipseSmoothPx(glassCoord, halfSize, glassRadius, optSmoothK);
    float innerDistPx = -sdfEdge;
    if (innerDistPx < 0.0) {
        return vec4(0.0);
    }

    float targetZoom = clamp(glass_zoom > 0.5 ? glass_zoom : 1.08, 1.0, 1.25);
    float zoom = mix(1.0, targetZoom, strength);
    vec2 baseSampleCoord = rectCenter + glassCoord / zoom;

    vec3 tintCol = vec3(tint_r, tint_g, tint_b);
    float tAmt = clamp(tint_opacity, 0.0, 0.92) * strength;

    // Crystal interior: crisp magnified backdrop with subtle vibrancy boost + configurable glass tint
    if (innerDistPx >= bezelPx) {
        vec3 c = sampleBackdrop(effect, baseSampleCoord);
        float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
        c = clamp(mix(vec3(luma), c, 1.0 + 0.18 * strength), 0.0, 1.0);
        c = mix(c, tintCol, tAmt);
        float a = mask * strength;
        return vec4(c * a, a);
    }

    // Heavy 3D Convex Squircle Snell Refraction + Vivid RGB Dispersion + Specular Rim Light
    float edgeAA = smoothstep(0.0, 1.6 * effect.scale, innerDistPx);

    float eps = max(2.0 * effect.scale, 2.0);
    vec2 rawGrad = vec2(
        sdfSuperellipseSmoothPx(glassCoord + vec2(eps, 0.0), halfSize, glassRadius, optSmoothK) - sdfEdge,
        sdfSuperellipseSmoothPx(glassCoord + vec2(0.0, eps), halfSize, glassRadius, optSmoothK) - sdfEdge
    );
    float gLen = length(rawGrad);
    vec2 gradSdf = gLen > 0.0001 ? rawGrad / gLen : vec2(0.0, -1.0);

    float thicknessScale = clamp(distortion_strength, 0.2, 2.5);
    float thicknessPx = bezelPx * thicknessScale * 1.35;
    float baseElevationPx = bezelPx * thicknessScale * 0.32;

    float x = innerDistPx / bezelPx;
    float omx = 1.0 - x;
    float omx2 = omx * omx;
    float omx4 = omx2 * omx2;

    float oneMinusOmx4 = max(1.0 - omx4, 0.002);
    float h = sqrt(sqrt(oneMinusOmx4));
    float denom = max(1.0 - omx4, 0.03);
    float dhdx = ((omx2 * omx) / (sqrt(denom) * sqrt(sqrt(denom)))) * (0.35 + 0.65 * smoothstep(1.0, 0.05, x));

    float slope = clamp(dhdx * (thicknessPx / bezelPx), 0.0, 4.0);
    vec3 N = normalize(vec3(gradSdf * slope, 1.0));

    vec3 I = vec3(0.0, 0.0, -1.0);
    float baseIor = 1.54;
    float disp = 0.20 * clamp(chromatic_shift_px, 0.0, 3.0) * (0.28 + 0.72 * omx);
    float rayHeightPx = (h * thicknessPx + baseElevationPx) * strength;

    vec3 Rg = refract(I, N, 1.0 / baseIor);
    vec2 offG = (Rg.xy / max(-Rg.z, 0.14)) * rayHeightPx;
    vec3 glassColor;

    if (disp > 0.004) {
        vec3 Rr = refract(I, N, 1.0 / (baseIor - disp * 0.5));
        vec3 Rb = refract(I, N, 1.0 / (baseIor + disp * 0.5));
        glassColor = vec3(
            sampleBackdrop(effect, baseSampleCoord + (Rr.xy / max(-Rr.z, 0.14)) * rayHeightPx).r,
            sampleBackdrop(effect, baseSampleCoord + offG).g,
            sampleBackdrop(effect, baseSampleCoord + (Rb.xy / max(-Rb.z, 0.14)) * rayHeightPx).b
        );
    } else {
        glassColor = sampleBackdrop(effect, baseSampleCoord + offG);
    }

    // Stronger internal depth band & specular glass glare
    float contactBand = smoothstep(0.03, 0.22, x) * (1.0 - smoothstep(0.22, 0.62, x));
    glassColor *= (1.0 - contactBand * 0.16 * strength);

    vec2 lightDir2D = vec2(-0.7071, -0.7071);
    float nearSide = max(dot(gradSdf, lightDir2D), 0.0);
    float farSide = max(dot(gradSdf, -lightDir2D), 0.0);
    float rimGlare = (nearSide * nearSide * 0.95 + farSide * farSide * 0.55) * omx2;

    float rimScale = clamp(rim_strength, 0.0, 2.0);
    float luma = dot(glassColor, vec3(0.2126, 0.7152, 0.0722));
    glassColor = mix(vec3(luma), glassColor, 1.0 + 0.18 * strength);
    float bezelTint = tAmt * mix(0.70, 1.0, smoothstep(0.0, 0.65, x));
    glassColor = mix(glassColor, tintCol, bezelTint);
    glassColor = clamp(glassColor + (glassColor * 0.50 + vec3(0.50)) * rimGlare * 0.42 * rimScale * strength, 0.0, 1.0);

    // Crisp luminous glass bevel rim
    float rimPx = 2.4 * effect.scale;
    float edgeMask = (1.0 - smoothstep(0.0, rimPx, innerDistPx)) * edgeAA;
    float rimIntensity = edgeMask * (0.34 + 0.60 * nearSide + 0.30 * farSide) * rimScale * strength;
    vec3 rimTint = clamp(glassColor * 0.38 + vec3(0.62), 0.0, 1.0);
    glassColor = mix(glassColor, rimTint, clamp(rimIntensity, 0.0, 0.92));

    float a = mask * edgeAA * strength;
    return vec4(glassColor * a, a);
}
