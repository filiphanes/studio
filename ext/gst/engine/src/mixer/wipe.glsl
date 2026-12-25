// Wipe masks as one self-animating `glshader` fragment (STROM.md ST06, PLAYOUT §2.4).
//
// Ported from Eyevinn/strom, commit b06d0a99bfad93d633a8fe6e653d124cb55a1209:
//   backend/src/gst/shaders/mod.rs            (PRELUDE, LIB, TIMING, WIPE_DECLS, WIPE_MAIN, per-kind uniforms)
//   backend/src/gst/shaders/glsl/wipe_*.glsl  (the mask bodies; the SMPTE boxes 3–8, 22–24 are new, see below)
//
// Copyright (c) 2025 Eyevinn Technology AB
// Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in
// compliance with the License. A copy is in ext/gst/third_party/strom-LICENSE-APACHE.
//
// The upstream shaders are GLES2 style (varying/texture2D/gl_FragColor). `glshader` compiles this with
// profile NONE, so the ES version header must be in the source (GStreamer prepends none); macOS's GL 4.1
// core context accepts it through GL_ARB_ES2_compatibility, as upstream's comment documents.
//
// One shader, one pattern selected by `u_pattern` (an int uniform): a style change is a uniform write, not
// a shader swap, and `glshader` stays in the graph. The shader computes its own progress from `time`
// (the buffer PTS in seconds) and `u_start`/`u_duration`, so no per-frame KV, timer or controller is
// needed. `u_position` is the static position of a fader-driven wipe (`u_duration` 0).
//
// The mask is written into the incoming source's alpha; the mixer's normal over-blend against the
// outgoing source below it does the rest. p = 0 leaves the source fully transparent (the outgoing picture
// shows), p = 1 fully opaque. The source's own alpha is preserved. A border is a line at the mask's
// moving edge (max(mask, band)), never a second mask.
//
// `u_invert` is `transition-reverse`: it reverses the progress (and the warp's drag), so p = 0 shows the
// outgoing picture and p = 1 the incoming one, like every other style.

// The engine's wipe / fx prop-group handler sets BaseTransform passthrough on the glshader while the wipe
// is identity (u_position >= 1.0 / inactive) or u_fx == 0. GstGLFilter (glshader) then forwards the
// upstream GLMemory buffer in 0 ns without binding an FBO or running the fragment, while the shader stays
// compiled for an instant transition start; glvideomixer itself skips compositing any pad whose alpha is 0.

#version 100
#ifdef GL_ES
precision highp float;
#endif

varying vec2 v_texcoord;
uniform sampler2D tex;
uniform float time;
uniform float width;
uniform float height;

uniform int u_pattern;
uniform float u_softness;
uniform float u_border;
uniform float u_border_color;
uniform float u_start;
uniform float u_duration;
uniform float u_invert;
uniform float u_position;

const float TAU = 6.28318530718;

float luma(vec3 c) {
    return dot(c, vec3(0.2989, 0.5866, 0.1145));
}

float hash12(vec2 p) {
    return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453);
}

// Upstream LIB.reveal: 1 where the ordering value d has been passed by the sweep at progress p, with a
// soft band of width s. At p = 0 nothing is revealed, at p = 1 everything (for any d in 0..1).
float reveal(float d, float p, float s) {
    float edge = mix(-s, 1.0 + s, p);
    return smoothstep(0.0, max(s, 0.0001), edge - d + s);
}

float progress() {
    if (u_duration <= 0.0) {
        float q = clamp(u_position, 0.0, 1.0);
        return u_invert > 0.5 ? 1.0 - q : q;
    }
    float p = clamp((time - u_start) / u_duration, 0.0, 1.0);
    if (u_invert > 0.5) p = 1.0 - p;
    // Upstream's eased wipe progress.
    return p * p * (3.0 - 2.0 * p);
}

// A heart's implicit curve, evaluated at q / s. Negative inside.
float in_heart(vec2 q, float s) {
    q /= max(s, 0.001);
    float a = q.x * q.x + q.y * q.y - 1.0;
    return q.x * q.x * q.y * q.y * q.y - a * a * a;
}

vec2 heart_q(vec2 uv) {
    vec2 q = (uv - 0.5) * vec2(width / height, 1.0) * 1.5;
    q.y = -q.y + 0.1;
    return q;
}

// The smallest scale at which q falls inside the heart (upstream wipe_heart.glsl).
float heart_scale(vec2 q) {
    float lo = 0.01;
    float hi = 3.0;
    if (in_heart(q, hi) < 0.0) return hi;
    for (int i = 0; i < 14; i++) {
        float mid = 0.5 * (lo + hi);
        if (in_heart(q, mid) > 0.0) hi = mid;
        else lo = mid;
    }
    return hi;
}

float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = hash12(i + 0.5);
    float b = hash12(i + vec2(1.5, 0.5));
    float c = hash12(i + vec2(0.5, 1.5));
    float d = hash12(i + vec2(1.5, 1.5));
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

// The ordering value of a pixel: the sweep passes a pixel when d <= p. Patterns that reveal in a local,
// non-sweep order (checker, hex) override `wipe_mask` below instead.
float wipe_order(vec2 uv) {
    float aspect = width / height;
    // 1, 2, 101, 102: the four linear directions (SMPTE 1 is left to right, 2 top to bottom).
    if (u_pattern == 1) return uv.x;
    if (u_pattern == 2) return uv.y;
    if (u_pattern == 101) return 1.0 - uv.x;
    if (u_pattern == 102) return 1.0 - uv.y;
    // 3–6: a box expanding from a corner to the opposite one (SMPTE box wipes).
    if (u_pattern == 3) return max(uv.x, uv.y);
    if (u_pattern == 4) return max(1.0 - uv.x, uv.y);
    if (u_pattern == 5) return max(1.0 - uv.x, 1.0 - uv.y);
    if (u_pattern == 6) return max(uv.x, 1.0 - uv.y);
    // 7: four boxes, one from each corner toward the centre (SMPTE four-box wipe).
    if (u_pattern == 7) {
        float tl = max(uv.x, uv.y);
        float tr = max(1.0 - uv.x, uv.y);
        float bl = max(uv.x, 1.0 - uv.y);
        float br = max(1.0 - uv.x, 1.0 - uv.y);
        return min(min(tl, tr), min(bl, br));
    }
    // 8: four boxes, each from a quadrant's centre toward its corner (SMPTE four squares).
    if (u_pattern == 8) {
        vec2 q = uv * 2.0;
        vec2 c = floor(q) + 0.5;
        vec2 dq = abs(q - c);
        return max(dq.x, dq.y) * 2.0;
    }
    // 21, 22: barn doors from the centre seam out.
    if (u_pattern == 21) return abs(uv.x - 0.5) * 2.0;
    if (u_pattern == 22) return abs(uv.y - 0.5) * 2.0;
    // 23, 24: a box from an edge's midpoint to the opposite corners.
    if (u_pattern == 23) return max(abs(uv.x - 0.5) * 2.0, uv.y);
    if (u_pattern == 24) return max(abs(uv.y - 0.5) * 2.0, 1.0 - uv.x);
    // 103: venetian blinds, each slat top to bottom.
    if (u_pattern == 103) return fract(uv.y * 12.0);
    // 105: a radial sweep from 12 o'clock, clockwise.
    if (u_pattern == 105) {
        vec2 d = uv - 0.5;
        return atan(d.x, -d.y) / TAU + 0.5;
    }
    // 106, 107: a screen-round iris, opening or closing.
    if (u_pattern == 106 || u_pattern == 107) {
        vec2 d = (uv - 0.5) * vec2(aspect, 1.0);
        float maxr = length(vec2(0.5 * aspect, 0.5));
        float r = length(d) / maxr;
        return u_pattern == 107 ? 1.0 - r : r;
    }
    // 108: luma wipe, darkest areas first.
    if (u_pattern == 108) return luma(texture2D(tex, uv).rgb);
    // 109: melt, narrow columns with a random head start (the upright, b-side branch of wipe_melt.glsl).
    if (u_pattern == 109) {
        float off = hash12(vec2(floor(uv.x * 48.0), 7.0));
        return uv.y * 0.7 + off * 0.3;
    }
    // 110: noise dissolve, ordered by two-octave value noise.
    if (u_pattern == 110) {
        vec2 q = uv * vec2(width, height) / 90.0;
        return 0.65 * vnoise(q) + 0.35 * vnoise(q * 2.7 + 13.1);
    }
    // 111: heart iris, a growing heart normalised by its hardest corner.
    if (u_pattern == 111) {
        float s = heart_scale(heart_q(uv));
        float smax = heart_scale(heart_q(vec2(0.0, 0.0)));
        smax = max(smax, heart_scale(heart_q(vec2(1.0, 0.0))));
        smax = max(smax, heart_scale(heart_q(vec2(0.0, 1.0))));
        smax = max(smax, heart_scale(heart_q(vec2(1.0, 1.0))));
        return clamp(s / max(smax, 0.001), 0.0, 1.0);
    }
    // 112: star iris, a five-point star normalised by the frame corners.
    if (u_pattern == 112) {
        vec2 q = (uv - 0.5) * vec2(aspect, 1.0);
        float seg = TAU / 5.0;
        float a = atan(q.x, -q.y) + seg * 0.5;
        float k = abs(mod(a, seg) - seg * 0.5) / (seg * 0.5);
        float rr = mix(1.0, 0.42, k);
        float corner = length(vec2(0.5 * aspect, 0.5));
        return (length(q) / rr) * 0.42 / corner;
    }
    // 113: pinwheel, six radial blades sweeping together.
    if (u_pattern == 113) {
        vec2 q = (uv - 0.5) * vec2(aspect, 1.0);
        float a = atan(q.x, -q.y) / TAU + 0.5;
        return fract(a * 6.0);
    }
    // 114: crosshatch dissolve, diagonal strokes mixed with grain.
    if (u_pattern == 114) {
        vec2 px = uv * vec2(width, height);
        float diag1 = 0.5 + 0.5 * sin((px.x + px.y) * 0.12);
        float diag2 = 0.5 + 0.5 * sin((px.x - px.y) * 0.12);
        float grain = hash12(floor(px / 3.0) + 0.5);
        return 0.4 * grain + 0.3 * diag1 + 0.3 * diag2;
    }
    // 116: warp, a linear sweep with the drag in `main`.
    if (u_pattern == 116) return uv.x;
    // Unknown: the first linear wipe.
    return uv.x;
}

// The mask at `p`, in 0..1. Checker and hex do their own staggered local reveal (upstream
// wipe_checker.glsl / wipe_hex.glsl); every other pattern is a sweep over `wipe_order`.
float wipe_mask(vec2 uv, float p, float d) {
    if (u_pattern == 104) {
        vec2 cell = floor(uv * vec2(20.0, 11.0));
        float offset = hash12(cell + 0.5) * 0.75;
        return clamp((p - offset) * 4.0, 0.0, 1.0);
    }
    if (u_pattern == 115) {
        vec2 px = uv * vec2(width, height) / 48.0;
        vec2 r = vec2(1.0, 1.7320508);
        vec2 h = r * 0.5;
        vec2 a = mod(px, r) - h;
        vec2 b = mod(px + h, r) - h;
        vec2 g = dot(a, a) < dot(b, b) ? a : b;
        vec2 id = px - g;
        float offset = hash12(floor(id * 8.0) / 8.0 + 0.5) * 0.75;
        return clamp((p - offset) * 4.0, 0.0, 1.0);
    }
    return reveal(clamp(d, 0.0, 1.0), p, u_softness);
}

vec3 border_color() {
    // `u_border_color` is 0xRRGGBB / 2^24: a float carries the 24 bits exactly.
    float c = u_border_color * 16777216.0;
    float r = floor(c / 65536.0) / 255.0;
    float g = floor(mod(c, 65536.0) / 256.0) / 255.0;
    float b = mod(c, 256.0) / 255.0;
    return vec3(r, g, b);
}

void main() {
    float p = progress();
    float d = clamp(wipe_order(v_texcoord), 0.0, 1.0);
    float m = wipe_mask(v_texcoord, p, d);
    vec4 src = texture2D(tex, v_texcoord);

    // 116: warp. The picture smears along the sweep near the moving edge (upstream wipe_warp.glsl),
    // eased out over a wider band than the alpha so the drag reads deep into the picture.
    if (u_pattern == 116) {
        float band = reveal(d, p, u_softness * 10.0);
        float smear = 1.0 - band;
        if (smear > 0.002) {
            float dir = (u_invert > 0.5) ? -1.0 : 1.0;
            vec2 step_uv = vec2(dir, 0.0) * smear * 0.045;
            vec4 sum = vec4(0.0);
            for (int i = 0; i <= 8; i++) {
                sum += texture2D(tex, clamp(v_texcoord + step_uv * float(i), 0.0, 1.0));
            }
            src = sum / 9.0;
        }
    }

    // A border is a line at the moving edge, not a second mask. It shows only while the edge is inside
    // the frame (a static 0 or 1 has no edge to draw).
    float border = 0.0;
    if (u_border > 0.0) {
        float active = step(0.0001, p) * step(p, 0.9999);
        border = (1.0 - smoothstep(0.0, u_border, abs(d - p))) * active;
    }
    vec3 rgb = mix(src.rgb, border_color(), border);
    float alpha = src.a * max(m, border);
    gl_FragColor = vec4(rgb, alpha);
}
