// ===============================================================
// 06-fibers.mjs — OGraf worship background: Fibres of Light
//
// Converted from the standalone canvas page
//   ASSETS/templates/bgs/church-bg-06-fibers.html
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
  "speed": 0.45,
  "count": 1.1,
  "brightness": 1,
  "thickness": 1,
  "warmth": 0.35,
  "colorBack": "#06050A",
  "colorCold": "#96AAE6",
  "colorWarm": "#E6C08A"
};

class Graphic extends CanvasBackground {
  constructor() {
    super('church-bg-fibers', DEFAULTS);
  }

  seed() {
    const { W, H, p } = this;
    this.fibers = [];
    const n = Math.floor(12 + p.count * 14);
    for (let i = 0; i < n; i++) {
      this.fibers.push({
        y: Math.random() * H,
        amp: 20 + Math.random() * 50,
        freq: 0.002 + Math.random() * 0.003,
        spd: (0.3 + Math.random() * 0.6) * (Math.random() > 0.5 ? 1 : -1),
        phase: Math.random() * Math.PI * 2,
        alpha: 0.06 + Math.random() * 0.1,
        variant: i % 4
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

    for (const f of this.fibers) {
      ctx.beginPath();
      for (let x = 0; x <= W; x += 4) {
        const y = f.y
          + Math.sin(x * f.freq + t * f.spd * p.speed + f.phase) * f.amp
          + Math.sin(x * f.freq * 1.5 - t * f.spd * 0.5) * f.amp * 0.3;
        if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = palA(p, f.alpha * p.brightness, f.variant);
      ctx.lineWidth = 1.2 * p.thickness;
      ctx.stroke();
    }
  }
}

export default Graphic;
