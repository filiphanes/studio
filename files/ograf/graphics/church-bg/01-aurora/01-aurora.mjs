// ===============================================================
// 01-aurora.mjs — OGraf worship background: Aurora
//
// Converted from the standalone canvas page
//   ASSETS/templates/bgs/church-bg-01-aurora.html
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

import CanvasBackground, { mix, hexRgb, scaleRGB, cssRGB } from '../_canvas_bg.mjs';

// --- Parameter defaults (mirror the manifest schema) ---
const DEFAULTS = {
  "speed": 0.45,
  "intensity": 1,
  "brightness": 1,
  "layers": 1.1,
  "warmth": 0.6,
  "colorBack": "#04060A",
  "colorCold": "#50DCB4",
  "colorWarm": "#A078DC"
};

class Graphic extends CanvasBackground {
  constructor() {
    super('church-bg-aurora', DEFAULTS);
  }

  scene(t) {
    const { ctx, W, H, p } = this;
    const bc = hexRgb(p.colorBack);
    const b = p.brightness;

    const g = ctx.createRadialGradient(W * 0.5, H * 0.3, 0, W * 0.5, H * 0.5, Math.max(W, H) * 0.9);
    g.addColorStop(0, cssRGB(scaleRGB(bc, 2.2 * b)));
    g.addColorStop(1, cssRGB(scaleRGB(bc, 0.5 * b)));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);

    // Bands drift around the palette: cool -> warm -> cool.
    const cC = hexRgb(p.colorCold);
    const cW = hexRgb(p.colorWarm);
    const bandCol = (k, a) => {
      const u = ((k % 1) + 1) % 1;
      const m = 0.5 - 0.5 * Math.cos(u * Math.PI * 2);
      return cssRGB([Math.round(mix(cC[0], cW[0], m)), Math.round(mix(cC[1], cW[1], m)), Math.round(mix(cC[2], cW[2], m))], a);
    };

    const n = Math.floor(5 + p.layers * 5);
    for (let i = 0; i < n; i++) {
      const yBase = H * (0.15 + i * 0.12);
      const amp = 50 + i * 25 * p.intensity;
      const freq = 0.0015 + i * 0.0004;
      const spd = 0.2 + i * 0.06;
      const a = (0.06 + i * 0.015) * p.brightness * p.intensity;

      ctx.beginPath();
      ctx.moveTo(0, H);
      for (let x = 0; x <= W; x += 5) {
        const y = yBase
          + Math.sin(x * freq + t * spd * p.speed + i) * amp
          + Math.sin(x * freq * 1.7 - t * spd * 0.6) * amp * 0.4;
        ctx.lineTo(x, y);
      }
      ctx.lineTo(W, H);
      ctx.closePath();

      const k = i * 0.18 + p.warmth * 0.5;
      const vg = ctx.createLinearGradient(0, yBase - amp, 0, H);
      vg.addColorStop(0, bandCol(k, a));
      vg.addColorStop(0.5, bandCol(k, a * 0.3));
      vg.addColorStop(1, bandCol(k, 0));
      ctx.fillStyle = vg;
      ctx.fill();
    }
  }
}

export default Graphic;
