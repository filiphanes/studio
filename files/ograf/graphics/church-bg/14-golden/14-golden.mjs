// ===============================================================
// 14-golden.mjs — OGraf worship background: Golden Sparkle
//
// Converted from the standalone canvas page
//   ASSETS/templates/bgs/church-background-vesele.html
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
  "speed": 0.55,
  "density": 1.15,
  "brightness": 1.05,
  "waves": 0.85,
  "warmth": 0.85,
  "colorBack": "#1A1208",
  "colorCold": "#F5D3A4",
  "colorWarm": "#FFCA84"
};

// Jemný šumový tok (simplex-like approximation) — ported verbatim.
function noise(x, y, t) {
  return Math.sin(x * 0.0022 + t * 0.35) * Math.cos(y * 0.0016 + t * 0.28)
    + Math.sin((x + y) * 0.0011 + t * 0.22) * 0.55
    + Math.sin(x * 0.0009 - t * 0.18) * 0.35;
}

class Graphic extends CanvasBackground {
  constructor() {
    super('church-bg-golden', DEFAULTS);
  }

  seed() {
    const { W, H, p } = this;
    this.parts = [];
    const count = Math.floor(68 * p.density);
    for (let i = 0; i < count; i++) {
      this.parts.push({
        x: Math.random() * W,
        y: Math.random() * H,
        r: 50 + Math.random() * 200,
        vx: (Math.random() - 0.5) * 0.18,
        vy: (Math.random() - 0.5) * 0.1,
        phase: Math.random() * Math.PI * 2,
        spd: 0.35 + Math.random() * 0.65,
        variant: Math.floor(Math.random() * 4),
        alpha: 0.12 + Math.random() * 0.22
      });
    }
    this.sparks = [];
    const scount = Math.floor(45 * p.density);
    for (let i = 0; i < scount; i++) {
      this.sparks.push({
        x: Math.random() * W,
        y: Math.random() * H,
        size: 1.2 + Math.random() * 2.8,
        phase: Math.random() * Math.PI * 2,
        spd: 0.4 + Math.random() * 0.9,
        twinkle: 0.5 + Math.random() * 1.5
      });
    }
  }

  scene(t) {
    const { ctx, W, H, p } = this;
    const bc = hexRgb(p.colorBack);
    const b = p.brightness;

    // Warmer, brighter gradient than the calm set.
    const cx = W * 0.5 + Math.sin(t * 0.09) * W * 0.1;
    const cy = H * 0.32 + Math.cos(t * 0.07) * H * 0.06;
    const g = ctx.createRadialGradient(cx, cy, 0, W * 0.5, H * 0.5, Math.max(W, H) * 0.9);
    g.addColorStop(0, cssRGB(scaleRGB(bc, 1.9 * b)));
    g.addColorStop(0.4, cssRGB(scaleRGB(bc, 1.15 * b)));
    g.addColorStop(1, cssRGB(scaleRGB(bc, 0.55 * b)));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);

    // Light rays.
    for (let i = 0; i < 7; i++) {
      const angle = -0.55 + i * 0.18 + Math.sin(t * 0.08 + i) * 0.06;
      const x = W * (0.18 + i * 0.11);
      const col = palRGB(p, i % 4);
      const a = 0.045 * p.brightness * (0.75 + 0.25 * Math.sin(t * 0.25 + i));
      ctx.save();
      ctx.translate(x, -30);
      ctx.rotate(angle);
      const rg = ctx.createLinearGradient(0, 0, 0, H * 1.25);
      rg.addColorStop(0, cssRGB(col, a * 2.2));
      rg.addColorStop(0.4, cssRGB(col, a * 0.5));
      rg.addColorStop(1, cssRGB(col, 0));
      ctx.fillStyle = rg;
      ctx.fillRect(-40 - i * 10, 0, 80 + i * 20, H * 1.35);
      ctx.restore();
    }

    // Flowing veils.
    const layers = Math.floor(4 + p.density * 2.2);
    for (let i = 0; i < layers; i++) {
      const yBase = H * (0.15 + i * 0.18);
      const amp = 50 + i * 28 * p.waves;
      const freq = 0.0028 + i * 0.0007;
      const spd = 0.14 + i * 0.045;
      const col = palRGB(p, i % 4);
      const a = (0.055 + i * 0.018) * p.brightness;

      ctx.beginPath();
      ctx.moveTo(0, yBase);
      for (let x = 0; x <= W; x += 7) {
        const y = yBase
          + Math.sin(x * freq + t * spd + i * 0.7) * amp
          + Math.sin(x * freq * 1.6 - t * spd * 0.65) * amp * 0.45
          + noise(x, yBase, t) * 18 * p.waves;
        ctx.lineTo(x, y);
      }
      ctx.lineTo(W, H + 60);
      ctx.lineTo(0, H + 60);
      ctx.closePath();

      const vg = ctx.createLinearGradient(0, yBase - amp, 0, H);
      vg.addColorStop(0, cssRGB(col, a));
      vg.addColorStop(0.55, cssRGB(col, a * 0.35));
      vg.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = vg;
      ctx.fill();
    }

    // Soft golden orbs.
    for (const q of this.parts) {
      const n = noise(q.x, q.y, t * q.spd) * p.waves * 28;
      q.x += q.vx * p.speed + Math.sin(t * 0.18 + q.phase) * 0.1 * p.speed;
      q.y += q.vy * p.speed + Math.cos(t * 0.14 + q.phase) * 0.06 * p.speed + n * 0.025;

      if (q.x < -q.r) q.x = W + q.r;
      if (q.x > W + q.r) q.x = -q.r;
      if (q.y < -q.r) q.y = H + q.r;
      if (q.y > H + q.r) q.y = -q.r;

      const col = palRGB(p, q.variant);
      const pulse = 0.75 + 0.25 * Math.sin(t * 0.5 + q.phase);
      const a = q.alpha * p.brightness * pulse;

      const gr = ctx.createRadialGradient(q.x, q.y, 0, q.x, q.y, q.r);
      gr.addColorStop(0, cssRGB(col, a));
      gr.addColorStop(0.35, cssRGB(col, a * 0.4));
      gr.addColorStop(1, cssRGB(col, 0));
      ctx.beginPath();
      ctx.arc(q.x, q.y, q.r, 0, Math.PI * 2);
      ctx.fillStyle = gr;
      ctx.fill();
    }

    // Drifting dust.
    const dot = paleDot(p, 0.75);
    const dcount = Math.floor(35 * p.density);
    ctx.fillStyle = cssRGB(dot);
    for (let i = 0; i < dcount; i++) {
      const sd = i * 137.5;
      const x = (sd * 1.4 + t * 12 * p.speed) % (W + 50) - 25;
      const y = (sd * 0.65 + Math.sin(t * 0.12 + i) * 40) % (H + 50) - 25;
      const size = 1.0 + (i % 4) * 0.5;
      ctx.globalAlpha = (0.18 + 0.22 * Math.sin(t * 0.6 + i)) * p.brightness;
      ctx.beginPath();
      ctx.arc(x, y, size, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // Twinkling sparkles with a cross glint.
    const spark = paleDot(p, 0.55);
    for (const s of this.sparks) {
      s.x += Math.sin(t * 0.3 + s.phase) * 0.15 * p.speed;
      s.y += Math.cos(t * 0.25 + s.phase) * 0.1 * p.speed;

      if (s.x < -10) s.x = W + 10;
      if (s.x > W + 10) s.x = -10;
      if (s.y < -10) s.y = H + 10;
      if (s.y > H + 10) s.y = -10;

      const tw = 0.3 + 0.7 * Math.abs(Math.sin(t * s.twinkle + s.phase));
      const a = tw * 0.55 * p.brightness;

      ctx.save();
      ctx.translate(s.x, s.y);
      ctx.globalAlpha = a;
      ctx.fillStyle = cssRGB(spark);
      ctx.beginPath();
      ctx.arc(0, 0, s.size * 0.6, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = cssRGB(spark, a * 0.8);
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.moveTo(-s.size * 1.8, 0);
      ctx.lineTo(s.size * 1.8, 0);
      ctx.moveTo(0, -s.size * 1.8);
      ctx.lineTo(0, s.size * 1.8);
      ctx.stroke();
      ctx.restore();
    }
    ctx.globalAlpha = 1;
  }
}

export default Graphic;
