// ===============================================================
// 03-gradients.mjs — OGraf worship background: Gradient Blobs
//
// Converted from the standalone canvas page
//   ASSETS/templates/bgs/church-bg-03-gradients.html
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
  "speed": 0.35,
  "brightness": 1,
  "saturation": 0.8,
  "contrast": 0.9,
  "warmth": 0.4,
  "colorBack": "#08070C",
  "colorCold": "#5860C0",
  "colorWarm": "#C07848"
};

class Graphic extends CanvasBackground {
  constructor() {
    super('church-bg-gradients', DEFAULTS);
  }

  scene(t) {
    const { ctx, W, H, p } = this;
    const bc = hexRgb(p.colorBack);
    const b = p.brightness;
    const s = p.saturation;
    const w = p.warmth;
    const c = p.contrast;

    const cx1 = W * (0.3 + Math.sin(t * 0.08 * p.speed) * 0.2);
    const cy1 = H * (0.3 + Math.cos(t * 0.06 * p.speed) * 0.15);
    const cx2 = W * (0.7 + Math.cos(t * 0.07 * p.speed) * 0.2);
    const cy2 = H * (0.6 + Math.sin(t * 0.09 * p.speed) * 0.15);

    // Main blob takes the blended palette color.
    const blend = palRGB(p, 0);
    const g = ctx.createRadialGradient(cx1, cy1, 0, W * 0.5, H * 0.5, Math.max(W, H) * 0.9);
    g.addColorStop(0, cssRGB(scaleRGB(blend, 0.42 * s * c * b)));
    g.addColorStop(0.45, cssRGB(scaleRGB(blend, 0.24 * s * b)));
    g.addColorStop(1, cssRGB(scaleRGB(bc, b)));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);

    // Second, softer blob.
    const g2 = ctx.createRadialGradient(cx2, cy2, 0, cx2, cy2, Math.min(W, H) * 0.5);
    const a = 0.12 * b * s;
    g2.addColorStop(0, cssRGB(blend, a));
    g2.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g2;
    ctx.beginPath();
    ctx.arc(cx2, cy2, Math.min(W, H) * 0.5, 0, Math.PI * 2);
    ctx.fill();
  }
}

export default Graphic;
