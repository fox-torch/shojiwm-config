// Optimized OS-wide Liquid Glass shader for arbitrary layer-shell & popup surfaces
// (Quick Settings, Calendar, Clipboard, Media, Power, OSD, Notifications, Popups).
// Uses an 8-tap silhouette probe (down from 20 taps) + fast interior path for low iGPU power.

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

float sampleMaskAt(EffectContext effect, vec2 contentCoord) {
    vec2 uv = effect_texture_uv_from_content_phy_px(effect, contentCoord);
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
        return 0.0;
    }
    float a = texture2D(layer_mask, uv).a;
    return smoothstep(
        opacity_threshold - mask_feather,
        opacity_threshold + mask_feather,
        a
    );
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

    vec2 fragCoord = effect_content_phy_px(effect);
    float bezel = max(bezel_px * effect.scale, 8.0 * effect.scale);

    // Lightweight 8-tap probe: 4 cardinal taps at mid-bezel + 4 diagonal taps at outer-bezel
    float rCard = bezel * 0.50;
    float rDiag = bezel * 0.85 * 0.7071;

    float mR  = sampleMaskAt(effect, fragCoord + vec2( rCard,  0.0));
    float mL  = sampleMaskAt(effect, fragCoord + vec2(-rCard,  0.0));
    float mD  = sampleMaskAt(effect, fragCoord + vec2( 0.0,  rCard));
    float mU  = sampleMaskAt(effect, fragCoord + vec2( 0.0, -rCard));

    float mRD = sampleMaskAt(effect, fragCoord + vec2( rDiag,  rDiag));
    float mLD = sampleMaskAt(effect, fragCoord + vec2(-rDiag,  rDiag));
    float mLU = sampleMaskAt(effect, fragCoord + vec2(-rDiag, -rDiag));
    float mRU = sampleMaskAt(effect, fragCoord + vec2( rDiag, -rDiag));

    float avgMask = (mR + mL + mD + mU + mRD + mLD + mLU + mRU) * 0.125;
    float omx = clamp(1.0 - avgMask, 0.0, 1.0);

    vec3 tintCol = vec3(tint_r, tint_g, tint_b);
    float tAmt = clamp(tint_opacity, 0.0, 0.92);

    // Deep interior fast path: zero refraction or rim math needed
    if (omx < 0.03) {
        vec3 c = sampleBackdrop(effect, fragCoord);
        float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
        c = clamp(mix(vec3(luma), c, 1.14), 0.0, 1.0);
        c = mix(c, tintCol, tAmt);
        return vec4(c * mask, mask);
    }

    vec2 gradVec =
        vec2( 1.0,  0.0) * (1.0 - mR) +
        vec2(-1.0,  0.0) * (1.0 - mL) +
        vec2( 0.0,  1.0) * (1.0 - mD) +
        vec2( 0.0, -1.0) * (1.0 - mU) +
        vec2( 0.7071,  0.7071) * (1.0 - mRD) +
        vec2(-0.7071,  0.7071) * (1.0 - mLD) +
        vec2(-0.7071, -0.7071) * (1.0 - mLU) +
        vec2( 0.7071, -0.7071) * (1.0 - mRU);

    float gLen = length(gradVec);
    vec2 gradDir = gLen > 0.001 ? (gradVec / gLen) : vec2(0.0, -1.0);

    // 3D convex bezel Snell refraction + fast approximated RGB dispersion
    float thicknessScale = clamp(distortion_strength, 0.0, 2.2);
    float omx2 = omx * omx;
    float slope = clamp(omx * 1.85 * thicknessScale, 0.0, 3.0);
    vec3 N = normalize(vec3(gradDir * slope, 1.0));
    vec3 I = vec3(0.0, 0.0, -1.0);

    float baseIor = 1.50;
    float rayHeightPx = bezel * thicknessScale * (0.45 + 0.55 * (1.0 - omx));
    vec3 Rg = refract(I, N, 1.0 / baseIor);
    vec2 offG = (Rg.xy / max(-Rg.z, 0.18)) * rayHeightPx;

    float disp = 0.15 * clamp(chromatic_shift_px, 0.0, 2.5) * (0.25 + 0.75 * omx);
    vec3 glassColor;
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

    float luma = dot(glassColor, vec3(0.2126, 0.7152, 0.0722));
    glassColor = mix(vec3(luma), glassColor, 1.14);
    glassColor = mix(glassColor, tintCol, tAmt * mix(1.0, 0.75, omx));

    // Directional top-left / bottom-right specular glass glare + rim
    vec2 lightDir2D = vec2(-0.7071, -0.7071);
    float nearSide = max(dot(gradDir, lightDir2D), 0.0);
    float farSide = max(dot(gradDir, -lightDir2D), 0.0);
    float rimScale = clamp(rim_strength, 0.0, 2.0);
    float rimGlare = (nearSide * nearSide * 0.85 + farSide * farSide * 0.45) * omx2;
    glassColor = clamp(glassColor + (glassColor * 0.45 + vec3(0.55)) * rimGlare * 0.34 * rimScale, 0.0, 1.0);

    float edgeRim = smoothstep(0.42, 0.78, omx);
    float rimIntensity = edgeRim * (0.28 + 0.54 * nearSide + 0.24 * farSide) * rimScale;
    vec3 rimTint = clamp(glassColor * 0.42 + vec3(0.58), 0.0, 1.0);
    glassColor = mix(glassColor, rimTint, clamp(rimIntensity, 0.0, 0.82));

    return vec4(glassColor * mask, mask);
}
