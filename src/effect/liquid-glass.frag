// Apple Liquid Glass — Layer 1 (behind): Ultra-Fast 3D Curved Liquid Glass
// Performance-engineered for smooth 60–120 FPS dragging on full-screen windows:
//   - Interior fast-path (75-80% of pixels): 1 SDF + 1 texture tap + 0 refract() calls
//   - Curved bezel (outer 20-25%): C2-smooth superellipse SDF, 2-tap forward gradient,
//     3-tap physical RGB Snell refraction (1-tap when chromaticShift == 0), contact shadow & rim light
//   - Zero pow() / exp() calls anywhere in the shader

uniform float glass_width_px;
uniform float glass_height_px;
uniform float glass_radius_px;
uniform float distortion_depth;
uniform float distortion_strength;
uniform float chromatic_shift_px;
uniform float glass_zoom;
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
    float cover = effect_frame_coverage(effect);
    if (cover <= 0.0 || strength <= 0.001) {
        return vec4(0.0);
    }

    vec2 rect_size = effect.content_rect_phy_px.zw;
    vec2 fragCoord = effect_content_phy_px(effect);
    vec2 rectCenter = rect_size * 0.5;
    vec2 glassSize = vec2(
        glass_width_px > 0.0 ? glass_width_px : rect_size.x,
        glass_height_px > 0.0 ? glass_height_px : rect_size.y
    );
    vec2 halfSize = glassSize * 0.5;
    vec2 glassCoord = fragCoord - rectCenter;

    float minDim = max(min(glassSize.x, glassSize.y), 1.0);
    float bezelPx = clamp(minDim * clamp(distortion_depth, 0.05, 0.30), 28.0, 96.0);

    float glassRadius = glass_radius_px > 0.0
        ? glass_radius_px * effect.scale
        : max(
            effect.frame_radius_phy_px.x > 0.0
                ? effect.frame_radius_phy_px.x
                : (effect.has_clip ? effect.clip_radius_phy_px.x : 22.0 * effect.scale),
            22.0 * effect.scale
        );
    glassRadius = min(glassRadius, min(halfSize.x, halfSize.y) * 0.48);

    float optSmoothK = bezelPx * 0.60;
    float sdfEdge = sdfSuperellipseSmoothPx(glassCoord, halfSize, glassRadius, optSmoothK);
    float innerDistPx = -sdfEdge;
    if (innerDistPx < 0.0) {
        return vec4(0.0);
    }

    float targetZoom = clamp(glass_zoom > 0.5 ? glass_zoom : 1.05, 1.0, 1.25);
    float zoom = mix(1.0, targetZoom, strength);
    vec2 baseSampleCoord = rectCenter + glassCoord / zoom;

    // FAST PATH: flat crystal interior (~75-80% of pixels) -> 1 single texture tap, 0 refract, 0 extra SDFs
    if (innerDistPx >= bezelPx) {
        vec3 c = sampleBackdrop(effect, baseSampleCoord);
        float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
        c = clamp(mix(vec3(luma), c, 1.0 + 0.12 * strength), 0.0, 1.0);
        float a = cover * strength;
        return vec4(c * a, a);
    }

    // CURVED BEZEL PATH: full 3D Convex Squircle Snell refraction + RGB dispersion + rim light
    float edgeAA = smoothstep(0.0, 1.6 * effect.scale, innerDistPx);

    float eps = max(2.0 * effect.scale, 2.0);
    vec2 rawGrad = vec2(
        sdfSuperellipseSmoothPx(glassCoord + vec2(eps, 0.0), halfSize, glassRadius, optSmoothK) - sdfEdge,
        sdfSuperellipseSmoothPx(glassCoord + vec2(0.0, eps), halfSize, glassRadius, optSmoothK) - sdfEdge
    );
    float gLen = length(rawGrad);
    vec2 gradSdf = gLen > 0.0001 ? rawGrad / gLen : vec2(0.0, -1.0);

    float thicknessScale = clamp(distortion_strength, 0.15, 2.0);
    float thicknessPx = bezelPx * thicknessScale * 1.25;
    float baseElevationPx = bezelPx * thicknessScale * 0.28;

    float x = innerDistPx / bezelPx;
    float omx = 1.0 - x;
    float omx2 = omx * omx;
    float omx4 = omx2 * omx2;

    float oneMinusOmx4 = max(1.0 - omx4, 0.002);
    float h = sqrt(sqrt(oneMinusOmx4));
    float denom = max(1.0 - omx4, 0.03);
    float dhdx = ((omx2 * omx) / (sqrt(denom) * sqrt(sqrt(denom)))) * (0.35 + 0.65 * smoothstep(1.0, 0.05, x));

    float slope = clamp(dhdx * (thicknessPx / bezelPx), 0.0, 3.6);
    vec3 N = normalize(vec3(gradSdf * slope, 1.0));

    vec3 I = vec3(0.0, 0.0, -1.0);
    float baseIor = 1.50;
    float disp = 0.18 * clamp(chromatic_shift_px, 0.0, 2.5) * (0.25 + 0.75 * omx);
    float rayHeightPx = (h * thicknessPx + baseElevationPx) * strength;

    vec3 Rg = refract(I, N, 1.0 / baseIor);
    vec2 offG = (Rg.xy / max(-Rg.z, 0.15)) * rayHeightPx;
    vec3 glassColor;

    if (disp > 0.004) {
        vec3 Rr = refract(I, N, 1.0 / (baseIor - disp * 0.5));
        vec3 Rb = refract(I, N, 1.0 / (baseIor + disp * 0.5));
        glassColor = vec3(
            sampleBackdrop(effect, baseSampleCoord + (Rr.xy / max(-Rr.z, 0.15)) * rayHeightPx).r,
            sampleBackdrop(effect, baseSampleCoord + offG).g,
            sampleBackdrop(effect, baseSampleCoord + (Rb.xy / max(-Rb.z, 0.15)) * rayHeightPx).b
        );
    } else {
        glassColor = sampleBackdrop(effect, baseSampleCoord + offG);
    }

    float contactBand = smoothstep(0.03, 0.22, x) * (1.0 - smoothstep(0.22, 0.60, x));
    glassColor *= (1.0 - contactBand * 0.12 * strength);

    vec2 lightDir2D = vec2(-0.7071, -0.7071);
    float nearSide = max(dot(gradSdf, lightDir2D), 0.0);
    float farSide = max(dot(gradSdf, -lightDir2D), 0.0);
    float rimGlare = (nearSide * nearSide * 0.85 + farSide * farSide * 0.45) * omx2;

    float luma = dot(glassColor, vec3(0.2126, 0.7152, 0.0722));
    glassColor = mix(vec3(luma), glassColor, 1.0 + 0.12 * strength);
    glassColor = clamp(glassColor + (glassColor * 0.55 + vec3(0.45)) * rimGlare * 0.24 * strength, 0.0, 1.0);

    float rimPx = 2.0 * effect.scale;
    float edgeMask = (1.0 - smoothstep(0.0, rimPx, innerDistPx)) * edgeAA;
    float rimIntensity = edgeMask * (0.24 + 0.54 * nearSide + 0.24 * farSide) * strength;
    vec3 rimTint = clamp(glassColor * 0.45 + vec3(0.55), 0.0, 1.0);
    glassColor = mix(glassColor, rimTint, clamp(rimIntensity, 0.0, 0.78));

    float a = cover * edgeAA * strength;
    return vec4(glassColor * a, a);
}
