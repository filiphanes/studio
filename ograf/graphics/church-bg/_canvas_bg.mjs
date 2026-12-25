// ===============================================================
// _canvas_bg.mjs — shared canvas base for the church-bg pack
//
// The 15 worship backgrounds in this folder are full-stage 2D canvas
// graphics with the same lifecycle: an OGraf instance interface
// (load / updateAction / playAction / stopAction / dispose), one
// DPR-aware resize and a requestAnimationFrame loop that redraws
// through scene(t). That lifecycle, plus the pack's color helpers,
// lives here; each graphic module keeps only its DEFAULTS, its
// optional seed() (per-resize scene state) and its scene(t).
//
// Subclass contract:
//   constructor() { super('<manifest id>', DEFAULTS); }
//   seed()   — rebuild this.parts / this.cells / … (no-op by default)
//   scene(t) — draw one frame on this.ctx (no-op by default)
//
// Everything is per instance; this module holds no mutable state.
// ===============================================================

// ---- shared color helpers --------------------------------------

export function num(v, fallback) {
  const n = parseFloat(v);
  return isNaN(n) ? fallback : n;
}
export function clamp255(v) { return Math.min(255, Math.max(0, v)); }
export function mix(a, b, t) { return a + (b - a) * t; }

// "#abc"/"#aabbcc" -> [r,g,b] (invalid input falls back to a soft blue).
export function hexRgb(hex) {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex == null ? '' : hex).trim());
  if (!m) return [140, 160, 220];
  const h = m[1].length === 3 ? m[1].split('').map((c) => c + c).join('') : m[1];
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

// [r,g,b] scaled by f (clamped) / blended cold->warm / rendered as CSS color.
export function scaleRGB(c, f) {
  return [Math.round(clamp255(c[0] * f)), Math.round(clamp255(c[1] * f)), Math.round(clamp255(c[2] * f))];
}
export function mixRGB(c, w, t) { return [mix(c[0], w[0], t), mix(c[1], w[1], t), mix(c[2], w[2], t)]; }
export function cssRGB(c, a) {
  const s = c[0] + ',' + c[1] + ',' + c[2];
  return a === undefined ? 'rgb(' + s + ')' : 'rgba(' + s + ',' + a + ')';
}

// The scene palette: blend the cool/warm operator colors at the warmth field, then
// add a small deterministic per-variant jitter so stacked layers keep the
// depth of the original fixed palettes.
// `warmthFallback` only matters for a p without a usable warmth; every graphic's
// DEFAULTS carries one, so the per-file default always arrives through p.
export function palRGB(p, variant, warmthFallback = 0.5) {
  const c = hexRgb(p.colorCold);
  const w = hexRgb(p.colorWarm);
  let rgb = mixRGB(c, w, num(p.warmth, warmthFallback));
  if (variant) {
    const k = ((variant * 47) % 13) / 13 - 0.5; // deterministic -0.5..0.5
    rgb = [
      clamp255(rgb[0] + k * 46),
      clamp255(rgb[1] + k * 30),
      clamp255(rgb[2] - k * 38)
    ];
  }
  return [Math.round(rgb[0]), Math.round(rgb[1]), Math.round(rgb[2])];
}
export function palA(p, alpha, variant) { return cssRGB(palRGB(p, variant), alpha); }

// A bright accent derived from the warm end (floating dust / sparkles).
export function paleDot(p, k) {
  const c = palRGB(p, 0);
  const t = k === undefined ? 0.7 : k;
  return [Math.round(mix(c[0], 255, t)), Math.round(mix(c[1], 255, t)), Math.round(mix(c[2], 255, t))];
}

export function hueOf(hex) {
  const c = hexRgb(hex).map((x) => x / 255);
  const max = Math.max(c[0], c[1], c[2]);
  const min = Math.min(c[0], c[1], c[2]);
  if (max === min) return 0;
  const d = max - min;
  let h;
  if (max === c[0]) h = ((c[1] - c[2]) / d) % 6;
  else if (max === c[1]) h = (c[2] - c[0]) / d + 2;
  else h = (c[0] - c[1]) / d + 4;
  return ((h * 60) % 360 + 360) % 360;
}

export function hslCSS(h, s, l, a) {
  h = ((h % 360) + 360) % 360;
  s = Math.min(1, Math.max(0, s));
  l = Math.min(1, Math.max(0, l));
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0, g = 0, b = 0;
  if (h < 60) { r = c; g = x; } else if (h < 120) { r = x; g = c; }
  else if (h < 180) { g = c; b = x; } else if (h < 240) { g = x; b = c; }
  else if (h < 300) { r = x; b = c; } else { r = c; b = x; }
  return cssRGB([Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)], a);
}

// ---- the shared canvas element --------------------------------

export default class CanvasBackground extends HTMLElement {
  constructor(type, defaults) {
    super();
    this.type = type;               // manifest id, informational
    this.defaults = defaults;       // field types for apply()
    this.p = Object.assign({}, defaults);
    this.playing = false;
    this.raf = null;
    this.rafIsNative = false;
    this.t0 = 0;
    this.W = 1920;
    this.H = 1080;
    this.ro = null;
    this.onWinResize = () => this.resize();
    this.attachShadow({ mode: 'open' });
    this.shadowRoot.innerHTML =
      '<style>:host{display:block;width:100%;height:100%;overflow:hidden}' +
      'canvas{display:block;width:100%;height:100%;opacity:0;transition:opacity .6s ease}</style>' +
      '<canvas></canvas>';
    this.canvas = this.shadowRoot.querySelector('canvas');
    this.canvas.style.background = this.p.colorBack;
    this.ctx = null;
    try { this.ctx = this.canvas.getContext('2d', { alpha: false }); } catch (e) { /* headless */ }
    if (typeof ResizeObserver === 'function') {
      try {
        this.ro = new ResizeObserver(() => this.resize());
        this.ro.observe(this);
      } catch (e) { /* not connected yet */ }
    }
    window.addEventListener('resize', this.onWinResize);
  }

  // ---- OGraf instance interface --------------------------------

  async load(params) {
    this.apply((params && params.data) || {});
    this.resize();
    this.paint(0);
    return { statusCode: 200 };
  }

  async updateAction(params) {
    this.apply((params && params.data) || {});
    if (!this.playing) this.paint(this.elapsed());
    return { statusCode: 200 };
  }

  async playAction() {
    this.playing = true;
    this.t0 = performance.now();
    this.canvas.style.opacity = '1';
    this.loop();
    return { statusCode: 200 };
  }

  async stopAction() {
    this.playing = false;
    this.unschedule();
    this.canvas.style.opacity = '0';
    return { statusCode: 200 };
  }

  async dispose() {
    this.playing = false;
    this.unschedule();
    if (this.ro) { try { this.ro.disconnect(); } catch (e) { /* ignore */ } this.ro = null; }
    window.removeEventListener('resize', this.onWinResize);
    if (this.shadowRoot) this.shadowRoot.innerHTML = '';
    return { statusCode: 200 };
  }

  // ---- internals ------------------------------------------------

  // Field values arrive as strings from the item editor; coerce to the
  // DEFAULTS types and ignore blanks.
  apply(data) {
    let touchedBack = false;
    for (const k of Object.keys(this.defaults)) {
      const v = data[k];
      if (v === undefined || v === null || v === '') continue;
      if (typeof this.defaults[k] === 'number') {
        const n = parseFloat(v);
        if (!isNaN(n)) this.p[k] = n;
      } else {
        this.p[k] = String(v);
        if (k === 'colorBack') touchedBack = true;
      }
    }
    if (touchedBack) this.canvas.style.background = this.p.colorBack;
  }

  elapsed() { return this.t0 ? (performance.now() - this.t0) / 1000 : 0; }

  schedule(fn) {
    if (typeof requestAnimationFrame === 'function') {
      this.rafIsNative = true;
      return requestAnimationFrame(fn);
    }
    this.rafIsNative = false;
    return setTimeout(() => fn(performance.now()), 16);
  }

  unschedule() {
    if (this.raf == null) return;
    if (this.rafIsNative && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.raf);
    else clearTimeout(this.raf);
    this.raf = null;
  }

  loop() {
    this.unschedule();
    const tick = (ts) => {
      this.raf = null;
      if (!this.playing) return;
      this.paint(ts / 1000);
      if (this.playing) this.raf = this.schedule(tick);
    };
    this.raf = this.schedule(tick);
  }

  resize() {
    let w = 0;
    let h = 0;
    try {
      const r = this.getBoundingClientRect();
      w = Math.round(r.width);
      h = Math.round(r.height);
    } catch (e) { /* detached */ }
    if (!w) w = 1920;
    if (!h) h = 1080;
    this.W = w;
    this.H = h;
    this.seed();
    if (!this.ctx) return;
    const dpr = Math.min((typeof devicePixelRatio !== 'undefined' ? devicePixelRatio : 1) || 1, 2);
    this.canvas.width = w * dpr;
    this.canvas.height = h * dpr;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.seed();
    if (!this.playing) this.paint(this.elapsed());
  }

  // Guarded entry — headless DOM (jsdom) has no 2d context.
  paint(t) {
    if (!this.ctx) return;
    this.scene(t);
  }

  // ---- subclass hooks -------------------------------------------

  // Per-resize scene state (particles, cells, …): rebuild it here.
  seed() { /* stateless by default */ }

  // Draw one frame; subclasses own all drawing.
  scene(t) { /* drawing only in subclasses */ }
}
