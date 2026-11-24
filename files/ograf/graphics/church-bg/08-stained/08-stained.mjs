// ===============================================================
// 08-stained.mjs — OGraf worship background: Stained Glass
//
// Converted from the standalone canvas page
//   ASSETS/templates/bgs/church-bg-08-stained.html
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

import CanvasBackground, { hexRgb, scaleRGB, cssRGB, hueOf, hslCSS } from '../_canvas_bg.mjs';

// --- Parameter defaults (mirror the manifest schema) ---
const DEFAULTS = {
  "speed": 0.35,
  "brightness": 1,
  "saturation": 0.9,
  "size": 1,
  "motion": 0.7,
  "warmth": 0.5,
  "colorBack": "#08060A",
  "colorCold": "#4060C0",
  "colorWarm": "#E0A03C"
};

// Stained-glass cell color: hue spreads from the cool anchor to the warm
// anchor (the long way around the wheel, through magenta/red/gold).
function glassCol(p, u, a) {
  const h0 = hueOf(p.colorCold);
  let span = (((hueOf(p.colorWarm) - h0) % 360) + 360) % 360;
  if (!span) span = 360;
  return hslCSS(h0 + span * u, 0.6 * p.saturation, 0.55, a);
}

class Graphic extends CanvasBackground {
  constructor() {
    super('church-bg-stained', DEFAULTS);
  }

  seed() {
    this.cells = [];
    const cols = 8;
    const rows = 5;
    for (let i = 0; i < cols; i++) {
      for (let j = 0; j < rows; j++) {
        this.cells.push({
          x: (i + 0.5) / cols,
          y: (j + 0.5) / rows,
          u: Math.random(),
          phase: Math.random() * Math.PI * 2,
          scl: 0.6 + Math.random() * 0.5
        });
      }
    }
  }

  scene(t) {
    const { ctx, W, H, p } = this;
    const bc = hexRgb(p.colorBack);
    const b = p.brightness;

    const g = ctx.createRadialGradient(W * 0.5, H * 0.4, 0, W * 0.5, H * 0.5, Math.max(W, H) * 0.9);
    g.addColorStop(0, cssRGB(scaleRGB(bc, 2.2 * b)));
    g.addColorStop(1, cssRGB(scaleRGB(bc, 0.5 * b)));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);

    for (const c of this.cells) {
      const px = c.x * W + Math.sin(t * p.speed + c.phase) * 30 * p.motion;
      const py = c.y * H + Math.cos(t * p.speed * 0.8 + c.phase) * 20 * p.motion;
      const r = 80 * c.scl * p.size;
      const a = 0.1 * p.brightness;

      const cg = ctx.createRadialGradient(px, py, 0, px, py, r);
      cg.addColorStop(0, glassCol(p, c.u, a));
      cg.addColorStop(0.6, glassCol(p, c.u, a * 0.4));
      cg.addColorStop(1, glassCol(p, c.u, 0));
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fillStyle = cg;
      ctx.fill();
    }
  }
}

export default Graphic;
