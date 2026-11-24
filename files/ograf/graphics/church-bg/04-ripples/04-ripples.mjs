// ===============================================================
// 04-ripples.mjs — OGraf worship background: Circular Ripples
//
// Converted from the standalone canvas page
//   ASSETS/templates/bgs/church-bg-04-ripples.html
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
  "count": 1.1,
  "brightness": 1,
  "ringDensity": 1,
  "warmth": 0.3,
  "colorBack": "#06050A",
  "colorCold": "#78A0DC",
  "colorWarm": "#DCB478"
};

class Graphic extends CanvasBackground {
  constructor() {
    super('church-bg-ripples', DEFAULTS);
  }

  seed() {
    const { W, H, p } = this;
    this.sources = [];
    const n = Math.floor(3 + p.count * 3);
    for (let i = 0; i < n; i++) {
      this.sources.push({
        x: W * (0.2 + Math.random() * 0.6),
        y: H * (0.2 + Math.random() * 0.5),
        phase: Math.random() * 10,
        spd: 0.4 + Math.random() * 0.5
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

    const maxR = Math.max(W, H) * 0.7;
    const rings = Math.floor(6 * p.ringDensity);
    for (const s of this.sources) {
      for (let i = 0; i < rings; i++) {
        const life = (((t * s.spd * p.speed + s.phase + i * 1.2) % 4) + 4) % 4 / 4;
        const r = life * maxR;
        const a = (1 - life) * 0.12 * p.brightness;
        ctx.beginPath();
        ctx.arc(s.x, s.y, r, 0, Math.PI * 2);
        ctx.strokeStyle = palA(p, a, 0);
        ctx.lineWidth = 1.5 + (1 - life) * 2;
        ctx.stroke();
      }
    }
  }
}

export default Graphic;
