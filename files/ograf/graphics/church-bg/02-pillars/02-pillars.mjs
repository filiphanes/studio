// ===============================================================
// 02-pillars.mjs — OGraf worship background: Light Pillars
//
// Converted from the standalone canvas page
//   ASSETS/templates/bgs/church-bg-02-pillars.html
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
  "count": 1,
  "brightness": 1.05,
  "pillarWidth": 1,
  "warmth": 0.7,
  "colorBack": "#06050A",
  "colorCold": "#B4C8F0",
  "colorWarm": "#F0CC88"
};

class Graphic extends CanvasBackground {
  constructor() {
    super('church-bg-pillars', DEFAULTS);
  }

  seed() {
    const { W, p } = this;
    this.pillars = [];
    const n = Math.floor(6 + p.count * 6);
    for (let i = 0; i < n; i++) {
      this.pillars.push({
        x: Math.random() * W,
        w: 30 + Math.random() * 70,
        phase: Math.random() * Math.PI * 2,
        spd: 0.1 + Math.random() * 0.2,
        variant: i % 4
      });
    }
  }

  scene(t) {
    const { ctx, W, H, p } = this;
    const bc = hexRgb(p.colorBack);
    const b = p.brightness;

    const g = ctx.createRadialGradient(W * 0.5, H * 0.2, 0, W * 0.5, H * 0.5, Math.max(W, H) * 0.9);
    g.addColorStop(0, cssRGB(scaleRGB(bc, 2.2 * b)));
    g.addColorStop(1, cssRGB(scaleRGB(bc, 0.6 * b)));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);

    for (const q of this.pillars) {
      q.x += Math.sin(t * q.spd * p.speed + q.phase) * 0.3;
      if (q.x < -100) q.x = W + 100;
      if (q.x > W + 100) q.x = -100;

      const a = (0.04 + 0.03 * Math.sin(t * 0.5 + q.phase)) * p.brightness;
      const w = q.w * p.pillarWidth;
      const col = palRGB(p, q.variant);

      ctx.save();
      ctx.translate(q.x, -20);
      const pg = ctx.createLinearGradient(0, 0, 0, H * 1.3);
      pg.addColorStop(0, cssRGB(col, a * 2.5));
      pg.addColorStop(0.4, cssRGB(col, a * 0.7));
      pg.addColorStop(1, cssRGB(col, 0));
      ctx.fillStyle = pg;
      ctx.fillRect(-w / 2, 0, w, H * 1.4);
      ctx.restore();
    }
  }
}

export default Graphic;
