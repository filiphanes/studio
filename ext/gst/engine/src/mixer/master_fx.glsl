// Master FX pass of the channel mixer (STROM.md ST07), ported from Eyevinn/strom at
// b06d0a99bfad93d633a8fe6e653d124cb55a1209, backend/src/gst/shaders/glsl/master_*.glsl.
//
// Copyright (c) 2025 Eyevinn Technology. Licensed MIT OR Apache-2.0; the license texts and the
// source map are in ext/gst/THIRD_PARTY.md and ext/gst/third_party/strom/.
//
// One fragment for every effect: `u_fx` picks the body, so a take changes uniforms instead of
// recompiling a shader. The timing envelope is Strom's: `fx_linear_p()` is the take's progress,
// `envelope()` is 4·p·(1−p), exactly 0 at both ends, so `none` and a finished take are identity
// passes. When the group carries a duration the pass animates itself from the buffer PTS and the
// first-buffer start latch (`u_start`); a group without one is a manual fader and uses
// `u_progress` directly.
//
// `#version 100` is required: GStreamer compiles a glshader fragment with profile NONE and prepends
// no version header; macOS's GL 4.1 core context accepts the ES header through GL_ARB_ES2_compatibility
// (the same rule as the wipe pass).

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

uniform int u_fx;
uniform float u_progress;
uniform float u_start;
uniform float u_duration;
uniform float u_intensity;
uniform float u_dir_x;
uniform float u_dir_y;

float luma(vec3 c) {
    return dot(c, vec3(0.2989, 0.5866, 0.1145));
}

float hash12(vec2 p) {
    return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453);
}

// The take's progress: 0 at the start, 1 at the end. A manual group has no duration and uses the
// fader's position; an animated one is measured on the branch's own PTS, latched from its first
// buffer (a preloaded clip starts at 0 whenever it starts, not at the channel's running time).
float fx_linear_p() {
    if (u_duration <= 0.0) return clamp(u_progress, 0.0, 1.0);
    return clamp((time - u_start) / u_duration, 0.0, 1.0);
}

// Strom's master envelope: a parabola peaking at the cut point. It is exactly 0 at p = 0 and p = 1
// (a sin(pi·p) leaves a float residual that effects with a fractional power turn into block
// artifacts that never clear).
float envelope() {
    if (u_duration <= 0.0 && u_progress <= 0.0) return 0.0;
    float p = fx_linear_p();
    return 4.0 * p * (1.0 - p);
}

// A take-relative frame counter for the hashed effects. Absolute PTS grows to ~1e8 after a day,
// where float32 ULP exceeds the per-frame step and the hashes freeze; a manual take has no clock,
// so its frame is the clamped progress.
float fx_frame(float fps) {
    if (u_duration <= 0.0) return floor(u_progress * 30.0);
    return floor((time - u_start) * fps);
}

// 1: glitch. RGB split, block displacement and line tearing, gated by a wide-topped envelope so
// the frame is fully shredded well before the cut at the midpoint.
vec4 fx_glitch(vec2 uv) {
    float e = pow(envelope(), 0.4) * u_intensity;
    float t = fx_frame(30.0);
    float band = floor(uv.y * 24.0);
    float shift = (hash12(vec2(band, t)) - 0.5) * 0.55 * e
        * step(0.35, hash12(vec2(band, t + 13.0)));
    uv.x = fract(uv.x + shift);
    float vband = floor(uv.x * 16.0);
    uv.y = fract(uv.y + (hash12(vec2(vband, t + 29.0)) - 0.5) * 0.25 * e
        * step(0.55, hash12(vec2(vband, t + 31.0))));
    float row = floor(uv.y * height);
    uv.x = fract(uv.x + (hash12(vec2(row, t)) - 0.5) * 0.05 * e
        * step(0.8, hash12(vec2(row, t + 7.0))));
    float ca = 0.03 * e;
    float r = texture2D(tex, fract(uv + vec2(ca, 0.0))).r;
    vec4 c = texture2D(tex, uv);
    float b = texture2D(tex, fract(uv - vec2(ca, 0.0))).b;
    vec3 rgb = vec3(r, c.g, b);
    rgb += (hash12(uv * vec2(width, height) + vec2(t)) - 0.5) * 0.4 * e;
    return vec4(rgb, c.a);
}

// 2: flash. A white flash riding on top of a crossfade.
vec4 fx_flash(vec2 uv) {
    vec4 src = texture2D(tex, uv);
    float e = envelope() * u_intensity;
    return vec4(mix(src.rgb, vec3(1.0), e), src.a);
}

// 3: whip-pan, in the direction the group names (left or right). Composed with a push transition
// it reads as a fast camera whip.
vec4 fx_whip(vec2 uv) {
    float e = envelope() * u_intensity;
    vec2 step_uv = vec2(u_dir_x, u_dir_y) * e * 0.05;
    vec4 sum = vec4(0.0);
    for (int i = -4; i <= 4; i++) {
        sum += texture2D(tex, clamp(uv + step_uv * float(i), 0.0, 1.0));
    }
    return sum / 9.0;
}

// 4: punch-zoom. A hard zoom kick with camera shake, wide-topped so the picture is fully punched
// in before the cut lands at the midpoint. The shake is gated on e so the post-take state is an
// exact identity pass (and a NaN hash can never poison uv once the take is over).
vec4 fx_punch(vec2 uv) {
    float e = pow(envelope(), 0.5) * u_intensity;
    float zoom = 1.0 - 0.35 * e;
    vec2 shake = vec2(0.0);
    if (e > 0.0) {
        float t = fx_frame(60.0);
        shake = (vec2(hash12(vec2(t, 1.0)), hash12(vec2(t, 2.0))) - 0.5) * 0.04 * e;
    }
    vec2 q = (uv - 0.5) * zoom + 0.5 + shake;
    return texture2D(tex, clamp(q, 0.0, 1.0));
}

// 5: pixelate-through. The image dissolves into very coarse blocks across the cut and resolves
// back.
vec4 fx_pixelate(vec2 uv) {
    float e = pow(envelope(), 0.5);
    float block = max(1.0, e * 160.0);
    vec2 res = vec2(width, height);
    vec2 b = vec2(block) / res;
    vec2 q = (floor(uv / b) + 0.5) * b;
    return texture2D(tex, q);
}

// 6: zoom blur. Radial streak blur toward the centre, peaking at the cut point.
vec4 fx_zoom_blur(vec2 uv) {
    float e = envelope() * u_intensity;
    vec2 d = uv - 0.5;
    vec4 sum = vec4(0.0);
    for (int i = 0; i < 8; i++) {
        float t = float(i) / 7.0;
        sum += texture2D(tex, uv - d * t * 0.3 * e);
    }
    return sum / 8.0;
}

// 7: spin. The frame twists around the centre through the cut, with a slight zoom-in to keep the
// corners covered.
vec4 fx_spin(vec2 uv) {
    float e = envelope() * u_intensity;
    float ang = e * 0.45;
    float ca = cos(ang);
    float sa = sin(ang);
    vec2 asp = vec2(width / height, 1.0);
    vec2 q = (uv - 0.5) * asp;
    q = vec2(q.x * ca - q.y * sa, q.x * sa + q.y * ca);
    vec2 out_uv = q / asp * (1.0 - 0.18 * e) + 0.5;
    return texture2D(tex, clamp(out_uv, 0.0, 1.0));
}

// 8: TV roll. A vertical sync-loss roll through the cut: a slow roll accelerates into a fast,
// motion-blurred smear of wrapping frames that hides the delayed cut, then decelerates and locks
// back to sync, with a blanking bar and a horizontal tear riding the wrap seam.
vec4 fx_roll(vec2 uv) {
    float p = fx_linear_p();
    float n = 10.0;
    float s = p * p * p * (p * (p * 6.0 - 15.0) + 10.0);
    float roll = n * s;
    float vel = n * 30.0 * p * p * (1.0 - p) * (1.0 - p);
    float blur = clamp(vel * 0.015, 0.0, 0.45) * u_intensity;
    float yc = fract(uv.y + roll);
    float seam = min(yc, 1.0 - yc);
    float tear = (1.0 - smoothstep(0.0, 0.12, seam))
        * clamp(vel * 0.03, 0.0, 1.0) * u_intensity;
    float xoff = tear * 0.06 * sign(0.5 - yc);
    vec3 acc = vec3(0.0);
    for (int i = 0; i < 7; i++) {
        float o = (float(i) / 6.0 - 0.5) * blur;
        float yy = fract(uv.y + roll + o);
        acc += texture2D(tex, vec2(uv.x + xoff, yy)).rgb;
    }
    vec3 rgb = acc / 7.0;
    float bar = (1.0 - smoothstep(0.0, 0.05, seam))
        * clamp(vel * 0.05, 0.0, 1.0) * u_intensity;
    rgb *= 1.0 - 0.85 * bar;
    return vec4(rgb, texture2D(tex, vec2(uv.x, yc)).a);
}

// 9: negative flash. The frame inverts through the crossfade peak.
vec4 fx_negative(vec2 uv) {
    vec4 src = texture2D(tex, uv);
    float e = envelope() * u_intensity;
    return vec4(mix(src.rgb, 1.0 - src.rgb, e), src.a);
}

// 10: ripple. An expanding water ring distorts the whole composite while the crossfade runs
// underneath, so both pictures ripple through the change.
vec4 fx_ripple(vec2 uv) {
    float e = envelope() * u_intensity;
    vec2 d = uv - 0.5;
    float r = length(d);
    float wave = sin(r * 50.0 - fx_linear_p() * 32.0) * 0.045 * e;
    vec2 q = uv + (d / max(r, 0.001)) * wave;
    return texture2D(tex, clamp(q, 0.0, 1.0));
}

void main() {
    if (u_fx == 1) {
        gl_FragColor = fx_glitch(v_texcoord);
    } else if (u_fx == 2) {
        gl_FragColor = fx_flash(v_texcoord);
    } else if (u_fx == 3) {
        gl_FragColor = fx_whip(v_texcoord);
    } else if (u_fx == 4) {
        gl_FragColor = fx_punch(v_texcoord);
    } else if (u_fx == 5) {
        gl_FragColor = fx_pixelate(v_texcoord);
    } else if (u_fx == 6) {
        gl_FragColor = fx_zoom_blur(v_texcoord);
    } else if (u_fx == 7) {
        gl_FragColor = fx_spin(v_texcoord);
    } else if (u_fx == 8) {
        gl_FragColor = fx_roll(v_texcoord);
    } else if (u_fx == 9) {
        gl_FragColor = fx_negative(v_texcoord);
    } else if (u_fx == 10) {
        gl_FragColor = fx_ripple(v_texcoord);
    } else {
        gl_FragColor = texture2D(tex, v_texcoord);
    }
}
