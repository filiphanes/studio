// ===============================================================
// 11-ribbons.mjs — OGraf worship background: Flowing Ribbons
//
// Converted from the standalone canvas page
//   ASSETS/templates/bgs/church-background-ribbons.html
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
  "thickness": 1,
  "warmth": 0.4,
  "colorBack": "#07060C",
  "colorCold": "#90A2DE",
  "colorWarm": "#DCB276"
};

class Graphic extends CanvasBackground {
  constructor() {
    super('church-bg-ribbons', DEFAULTS);
  }

  seed() {
    const { W, H, p } = this;
    this.ribbons = [];
    const n = Math.floor(7 + p.count * 6);
    for (let i = 0; i < n; i++) {
      this.ribbons.push({
        yBase: H * (0.15 + (i / n) * 0.7),
        amp: 40 + Math.random() * 70,
        freq: 0.0018 + Math.random() * 0.0025,
        spd: (0.3 + Math.random() * 0.7) * (Math.random() > 0.5 ? 1 : -1),
        phase: Math.random() * Math.PI * 2,
        width: 18 + Math.random() * 45,
        variant: i % 5,
        alpha: 0.06 + Math.random() * 0.1,
        secondary: 0.3 + Math.random() * 0.4
      });
    }
  }

  drawRibbon(t, r) {
    const { ctx, W, p } = this;
    const points = [];
    const step = 8;
    const amp = r.amp * (0.85 + 0.15 * Math.sin(t * 0.4 + r.phase));
    const spd = r.spd * p.speed;

    for (let x = -20; x <= W + 20; x += step) {
      const y = r.yBase
        + Math.sin(x * r.freq + t * spd + r.phase) * amp
        + Math.sin(x * r.freq * 1.6 - t * spd * 0.7 + r.phase) * amp * r.secondary
        + Math.sin(x * r.freq * 0.5 + t * spd * 0.25) * amp * 0.2;
      points.push({ x, y });
    }

    // Soft filled ribbon body (offset normals along the curve).
    const halfW = (r.width * 0.5) * p.thickness;
    ctx.beginPath();
    for (let i = 0; i < points.length; i++) {
      const pt = points[i];
      const next = points[Math.min(i + 1, points.length - 1)];
      const dx = next.x - pt.x;
      const dy = next.y - pt.y;
      const len = Math.sqrt(dx * dx + dy * dy) || 1;
      const nx = -dy / len;
      const ny = dx / len;
      if (i === 0) ctx.moveTo(pt.x + nx * halfW, pt.y + ny * halfW);
      else ctx.lineTo(pt.x + nx * halfW, pt.y + ny * halfW);
    }
    for (let i = points.length - 1; i >= 0; i--) {
      const pt = points[i];
      const next = points[Math.min(i + 1, points.length - 1)];
      const dx = next.x - pt.x;
      const dy = next.y - pt.y;
      const len = Math.sqrt(dx * dx + dy * dy) || 1;
      const nx = -dy / len;
      const ny = dx / len;
      ctx.lineTo(pt.x - nx * halfW, pt.y - ny * halfW);
    }
    ctx.closePath();

    const alpha = r.alpha * p.brightness;
    const vg = ctx.createLinearGradient(0, r.yBase - amp, 0, r.yBase + amp);
    vg.addColorStop(0, palA(p, 0, r.variant));
    vg.addColorStop(0.5, palA(p, alpha, r.variant));
    vg.addColorStop(1, palA(p, 0, r.variant));
    ctx.fillStyle = vg;
    ctx.fill();

    // Thin bright centre line.
    ctx.beginPath();
    for (let i = 0; i < points.length; i++) {
      const pt = points[i];
      if (i === 0) ctx.moveTo(pt.x, pt.y);
      else ctx.lineTo(pt.x, pt.y);
    }
    ctx.strokeStyle = palA(p, alpha * 1.8, r.variant);
    ctx.lineWidth = 1.2 * p.thickness;
    ctx.stroke();
  }

  scene(t) {
    const { ctx, W, H, p } = this;
    const bc = hexRgb(p.colorBack);
    const b = p.brightness;

    const g = ctx.createRadialGradient(
      W * 0.5 + Math.sin(t * 0.06) * 40, H * 0.4, 0,
      W * 0.5, H * 0.5, Math.max(W, H) * 0.85
    );
    g.addColorStop(0, cssRGB(scaleRGB(bc, 2.0 * b)));
    g.addColorStop(0.5, cssRGB(scaleRGB(bc, 0.75 * b)));
    g.addColorStop(1, cssRGB(scaleRGB(bc, 0.4 * b)));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);

    // Soft moving glow.
    const gx = W * 0.5 + Math.sin(t * 0.1) * W * 0.1;
    const gy = H * 0.4 + Math.cos(t * 0.08) * H * 0.06;
    const radius = Math.min(W, H) * 0.4;
    const gg = ctx.createRadialGradient(gx, gy, 0, gx, gy, radius);
    gg.addColorStop(0, palA(p, 0.05 * p.brightness, 0));
    gg.addColorStop(1, palA(p, 0, 0));
    ctx.beginPath();
    ctx.arc(gx, gy, radius, 0, Math.PI * 2);
    ctx.fillStyle = gg;
    ctx.fill();

    const sorted = [...this.ribbons].sort((a, z) => a.yBase - z.yBase);
    for (const r of sorted) this.drawRibbon(t, r);

    this.vignette();
  }

  vignette() {
    const { ctx, W, H } = this;
    const g = ctx.createRadialGradient(W * 0.5, H * 0.5, Math.min(W, H) * 0.32, W * 0.5, H * 0.5, Math.max(W, H) * 0.8);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(1, 'rgba(0,0,0,0.48)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
  }
}

export default Graphic;
