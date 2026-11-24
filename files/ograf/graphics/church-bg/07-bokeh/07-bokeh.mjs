// ===============================================================
// 07-bokeh.mjs — OGraf worship background: Bokeh Orbs
//
// Converted from the standalone canvas page
//   ASSETS/templates/bgs/church-bg-07-bokeh.html
// into an OGraf custom element. Every runtime knob moved into the
// manifest schema (operator-editable item fields); the hidden "P"
// parameter panel, its "Stlac P pre parametre" hint overlay and the
// fullscreen hotkey are gone. Shared color params:
//   colorBack — backdrop base color
//   colorCold — cool end of the scene palette
//   colorWarm — warm end of the scene palette
// (the warmth field blends between them; layered elements get a
// small deterministic jitter so the scene keeps its depth)
//
// OGraf instance interface (load / updateAction / playAction /
// stopAction / dispose) and the canvas lifecycle come from the shared
// ../_canvas_bg.mjs base; this module keeps only its DEFAULTS and
// the scene-specific seed()/drawing methods.
// ===============================================================

import CanvasBackground, { hexRgb, scaleRGB, cssRGB, palRGB } from '../_canvas_bg.mjs';

// --- Parameter defaults (mirror the manifest schema) ---
const DEFAULTS = {
  "speed": 0.4,
  "count": 1.15,
  "brightness": 1,
  "size": 1,
  "warmth": 0.55,
  "colorBack": "#06050A",
  "colorCold": "#9CB0E6",
  "colorWarm": "#F0CE96"
};

class Graphic extends CanvasBackground {
  constructor() {
    super('church-bg-bokeh', DEFAULTS);
  }

  seed() {
    const { W, H, p } = this;
    this.orbs = [];
    const n = Math.floor(25 * p.count);
    for (let i = 0; i < n; i++) {
      this.orbs.push({
        x: Math.random() * W,
        y: Math.random() * H,
        r: 30 + Math.random() * 100,
        vx: (Math.random() - 0.5) * 0.15,
        vy: (Math.random() - 0.5) * 0.1,
        phase: Math.random() * Math.PI * 2,
        spd: 0.3 + Math.random() * 0.5,
        variant: i % 4,
        alpha: 0.05 + Math.random() * 0.08
      });
    }
  }

  scene(t) {
    const { ctx, W, H, p } = this;
    const bc = hexRgb(p.colorBack);
    const b = p.brightness;

    const g = ctx.createRadialGradient(W * 0.5, H * 0.4, 0, W * 0.5, H * 0.5, Math.max(W, H) * 0.9);
    g.addColorStop(0, cssRGB(scaleRGB(bc, 2.2 * b)));
    g.addColorStop(1, cssRGB(scaleRGB(bc, 0.6 * b)));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);

    for (const o of this.orbs) {
      o.x += o.vx * p.speed;
      o.y += o.vy * p.speed;
      if (o.x < -o.r) o.x = W + o.r;
      if (o.x > W + o.r) o.x = -o.r;
      if (o.y < -o.r) o.y = H + o.r;
      if (o.y > H + o.r) o.y = -o.r;

      const pulse = 0.8 + 0.2 * Math.sin(t * o.spd + o.phase);
      const r = o.r * p.size * pulse;
      const a = o.alpha * p.brightness * pulse;
      const col = palRGB(p, o.variant);

      const og = ctx.createRadialGradient(o.x, o.y, 0, o.x, o.y, r);
      og.addColorStop(0, cssRGB(col, a));
      og.addColorStop(0.5, cssRGB(col, a * 0.3));
      og.addColorStop(1, cssRGB(col, 0));
      ctx.beginPath();
      ctx.arc(o.x, o.y, r, 0, Math.PI * 2);
      ctx.fillStyle = og;
      ctx.fill();
    }
  }
}

export default Graphic;
