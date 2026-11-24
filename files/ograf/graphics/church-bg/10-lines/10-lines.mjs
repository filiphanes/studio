// ===============================================================
// 10-lines.mjs — OGraf worship background: Minimal Lines
//
// Converted from the standalone canvas page
//   ASSETS/templates/bgs/church-bg-10-lines.html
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
  "speed": 0.4,
  "count": 1,
  "brightness": 0.95,
  "amplitude": 1,
  "warmth": 0.3,
  "colorBack": "#06050A",
  "colorCold": "#96AAE6",
  "colorWarm": "#E6BE82"
};

class Graphic extends CanvasBackground {
  constructor() {
    super('church-bg-lines', DEFAULTS);
  }

  seed() {
    const { W, H, p } = this;
    this.lines = [];
    const n = Math.floor(5 + p.count * 6);
    for (let i = 0; i < n; i++) {
      this.lines.push({
        y: H * (0.15 + i / (n - 1 || 1) * 0.7),
        amp: 30 + Math.random() * 50,
        freq: 0.0015 + Math.random() * 0.002,
        spd: (0.25 + Math.random() * 0.4) * (Math.random() > 0.5 ? 1 : -1),
        phase: Math.random() * Math.PI * 2,
        alpha: 0.1 + Math.random() * 0.08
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

    for (const l of this.lines) {
      ctx.beginPath();
      for (let x = 0; x <= W; x += 3) {
        const y = l.y
          + Math.sin(x * l.freq + t * l.spd * p.speed + l.phase) * l.amp * p.amplitude
          + Math.sin(x * l.freq * 1.6 - t * l.spd * 0.5) * l.amp * 0.3 * p.amplitude;
        if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = palA(p, l.alpha * p.brightness, 0);
      ctx.lineWidth = 1.4;
      ctx.stroke();
    }
  }
}

export default Graphic;
