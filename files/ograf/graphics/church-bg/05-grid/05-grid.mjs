// ===============================================================
// 05-grid.mjs — OGraf worship background: Wavy Grid
//
// Converted from the standalone canvas page
//   ASSETS/templates/bgs/church-bg-05-grid.html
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
  "density": 1,
  "brightness": 0.9,
  "wave": 0.7,
  "warmth": 0.3,
  "colorBack": "#06050A",
  "colorCold": "#8CA0DC",
  "colorWarm": "#DCBE8C"
};

class Graphic extends CanvasBackground {
  constructor() {
    super('church-bg-grid', DEFAULTS);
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

    const spacing = 50 / p.density;
    const a = 0.08 * p.brightness;
    ctx.strokeStyle = palA(p, a, 0);
    ctx.lineWidth = 0.8;
    const off = t * 20 * p.speed;

    for (let x = -spacing; x < W + spacing; x += spacing) {
      ctx.beginPath();
      for (let y = 0; y <= H; y += 4) {
        const dx = Math.sin(y * 0.01 + t * p.speed + x * 0.005) * 12 * p.wave;
        const px = x + dx + (off % spacing);
        if (y === 0) ctx.moveTo(px, y); else ctx.lineTo(px, y);
      }
      ctx.stroke();
    }
    for (let y = -spacing; y < H + spacing; y += spacing) {
      ctx.beginPath();
      for (let x = 0; x <= W; x += 4) {
        const dy = Math.sin(x * 0.01 + t * p.speed + y * 0.005) * 10 * p.wave;
        const py = y + dy + ((off * 0.7) % spacing);
        if (x === 0) ctx.moveTo(x, py); else ctx.lineTo(x, py);
      }
      ctx.stroke();
    }
  }
}

export default Graphic;
