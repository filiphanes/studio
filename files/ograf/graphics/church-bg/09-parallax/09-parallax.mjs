// ===============================================================
// 09-parallax.mjs — OGraf worship background: Parallax Depth
//
// Converted from the standalone canvas page
//   ASSETS/templates/bgs/church-bg-09-parallax.html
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

import CanvasBackground, { hexRgb, scaleRGB, cssRGB, palA } from '../_canvas_bg.mjs';

// --- Parameter defaults (mirror the manifest schema) ---
const DEFAULTS = {
  "speed": 0.5,
  "layers": 1.1,
  "brightness": 1,
  "depth": 1,
  "warmth": 0.35,
  "colorBack": "#06050A",
  "colorCold": "#8CA0DC",
  "colorWarm": "#E6BE82"
};

class Graphic extends CanvasBackground {
  constructor() {
    super('church-bg-parallax', DEFAULTS);
  }

  seed() {
    const { W, H, p } = this;
    this.layersArr = [];
    const n = Math.floor(4 + p.layers * 3);
    for (let i = 0; i < n; i++) {
      const depth = 0.2 + i / (n - 1) * 0.8;
      const count = Math.floor(8 + depth * 20);
      const items = [];
      for (let j = 0; j < count; j++) {
        items.push({
          x: Math.random() * W,
          y: Math.random() * H,
          r: 8 + Math.random() * 25 * (0.5 + depth),
          phase: Math.random() * Math.PI * 2
        });
      }
      this.layersArr.push({ depth, items, spd: 0.1 + depth * 0.4 });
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

    for (const L of this.layersArr) {
      const a = 0.08 * p.brightness * (0.4 + L.depth * 0.6);
      for (const it of L.items) {
        const x = it.x + Math.sin(t * L.spd * p.speed + it.phase) * 30 * L.depth * p.depth;
        const y = it.y + Math.cos(t * L.spd * 0.7 * p.speed + it.phase) * 20 * L.depth * p.depth;
        const ig = ctx.createRadialGradient(x, y, 0, x, y, it.r * p.depth);
        ig.addColorStop(0, palA(p, a, 0));
        ig.addColorStop(1, palA(p, 0, 0));
        ctx.beginPath();
        ctx.arc(x, y, it.r * p.depth, 0, Math.PI * 2);
        ctx.fillStyle = ig;
        ctx.fill();
      }
    }
  }
}

export default Graphic;
