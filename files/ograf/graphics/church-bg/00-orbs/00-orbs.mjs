// ===============================================================
// 00-orbs.mjs — OGraf worship background: Soft Orbs & Veils
//
// Converted from the standalone canvas page
//   ASSETS/templates/bgs/church-background.html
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

import CanvasBackground, { hexRgb, scaleRGB, cssRGB, palRGB, paleDot } from '../_canvas_bg.mjs';

// --- Parameter defaults (mirror the manifest schema) ---
const DEFAULTS = {
  "speed": 0.45,
  "density": 1,
  "brightness": 0.85,
  "waves": 0.7,
  "warmth": 0.55,
  "colorBack": "#0A0A12",
  "colorCold": "#9BACD2",
  "colorWarm": "#D7C1A0"
};

// Jemný šumový tok (simplex-like approximation) — ported verbatim.
function noise(x, y, t) {
  return Math.sin(x * 0.002 + t * 0.3) * Math.cos(y * 0.0015 + t * 0.25)
    + Math.sin((x + y) * 0.001 + t * 0.2) * 0.5
    + Math.sin(x * 0.0008 - t * 0.15) * 0.3;
}

class Graphic extends CanvasBackground {
  constructor() {
    super('church-bg-orbs', DEFAULTS);
  }

  seed() {
    const { W, H, p } = this;
    this.parts = [];
    const count = Math.floor(55 * p.density);
    for (let i = 0; i < count; i++) {
      this.parts.push({
        x: Math.random() * W,
        y: Math.random() * H,
        r: 40 + Math.random() * 180,
        vx: (Math.random() - 0.5) * 0.15,
        vy: (Math.random() - 0.5) * 0.08,
        phase: Math.random() * Math.PI * 2,
        spd: 0.3 + Math.random() * 0.7,
        variant: Math.floor(Math.random() * 4),
        alpha: 0.08 + Math.random() * 0.18
      });
    }
  }

  scene(t) {
    const { ctx, W, H, p } = this;
    const bc = hexRgb(p.colorBack);
    const b = p.brightness;

    // Backdrop — dark radial with a slowly wandering light source.
    const g = ctx.createRadialGradient(
      W * 0.5 + Math.sin(t * 0.08) * W * 0.08,
      H * 0.35 + Math.cos(t * 0.06) * H * 0.05, 0,
      W * 0.5, H * 0.5, Math.max(W, H) * 0.85
    );
    g.addColorStop(0, cssRGB(scaleRGB(bc, 2.0 * b)));
    g.addColorStop(0.45, cssRGB(scaleRGB(bc, 0.75 * b)));
    g.addColorStop(1, cssRGB(scaleRGB(bc, 0.4 * b)));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);

    // Very soft light rays from above.
    for (let i = 0; i < 5; i++) {
      const angle = -0.4 + i * 0.2 + Math.sin(t * 0.07 + i) * 0.05;
      const x = W * (0.3 + i * 0.1);
      const col = palRGB(p, i % 4);
      const a = 0.03 * p.brightness * (0.7 + 0.3 * Math.sin(t * 0.2 + i));
      ctx.save();
      ctx.translate(x, -20);
      ctx.rotate(angle);
      const rg = ctx.createLinearGradient(0, 0, 0, H * 1.2);
      rg.addColorStop(0, cssRGB(col, a * 1.8));
      rg.addColorStop(0.5, cssRGB(col, a * 0.4));
      rg.addColorStop(1, cssRGB(col, 0));
      ctx.fillStyle = rg;
      ctx.fillRect(-30 - i * 8, 0, 60 + i * 16, H * 1.3);
      ctx.restore();
    }

    // Flowing translucent veils.
    const layers = Math.floor(3 + p.density * 2);
    for (let i = 0; i < layers; i++) {
      const yBase = H * (0.2 + i * 0.22);
      const amp = 40 + i * 25 * p.waves;
      const freq = 0.003 + i * 0.0008;
      const spd = 0.12 + i * 0.04;
      const col = palRGB(p, i % 4);
      const a = (0.04 + i * 0.015) * p.brightness;

      ctx.beginPath();
      ctx.moveTo(0, yBase);
      for (let x = 0; x <= W; x += 8) {
        const y = yBase
          + Math.sin(x * freq + t * spd + i) * amp
          + Math.sin(x * freq * 1.7 - t * spd * 0.7) * amp * 0.4
          + noise(x, yBase, t) * 15 * p.waves;
        ctx.lineTo(x, y);
      }
      ctx.lineTo(W, H + 50);
      ctx.lineTo(0, H + 50);
      ctx.closePath();

      const vg = ctx.createLinearGradient(0, yBase - amp, 0, H);
      vg.addColorStop(0, cssRGB(col, a));
      vg.addColorStop(0.6, cssRGB(col, a * 0.3));
      vg.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = vg;
      ctx.fill();
    }

    // Soft glowing orbs.
    for (const q of this.parts) {
      const n = noise(q.x, q.y, t * q.spd) * p.waves * 25;
      q.x += q.vx * p.speed + Math.sin(t * 0.15 + q.phase) * 0.08 * p.speed;
      q.y += q.vy * p.speed + Math.cos(t * 0.12 + q.phase) * 0.05 * p.speed + n * 0.02;

      if (q.x < -q.r) q.x = W + q.r;
      if (q.x > W + q.r) q.x = -q.r;
      if (q.y < -q.r) q.y = H + q.r;
      if (q.y > H + q.r) q.y = -q.r;

      const col = palRGB(p, q.variant);
      const pulse = 0.7 + 0.3 * Math.sin(t * 0.4 + q.phase);
      const a = q.alpha * p.brightness * pulse;

      const gr = ctx.createRadialGradient(q.x, q.y, 0, q.x, q.y, q.r);
      gr.addColorStop(0, cssRGB(col, a));
      gr.addColorStop(0.4, cssRGB(col, a * 0.35));
      gr.addColorStop(1, cssRGB(col, 0));
      ctx.beginPath();
      ctx.arc(q.x, q.y, q.r, 0, Math.PI * 2);
      ctx.fillStyle = gr;
      ctx.fill();
    }

    // Tiny floating dust motes.
    const dot = paleDot(p);
    const cnt = Math.floor(30 * p.density);
    ctx.fillStyle = cssRGB(dot);
    for (let i = 0; i < cnt; i++) {
      const sd = i * 137.5;
      const x = (sd * 1.3 + t * 8 * p.speed) % (W + 40) - 20;
      const y = (sd * 0.7 + Math.sin(t * 0.1 + i) * 30) % (H + 40) - 20;
      const size = 0.8 + (i % 5) * 0.4;
      ctx.globalAlpha = (0.1 + 0.15 * Math.sin(t * 0.5 + i)) * p.brightness;
      ctx.beginPath();
      ctx.arc(x, y, size, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }
}

export default Graphic;
