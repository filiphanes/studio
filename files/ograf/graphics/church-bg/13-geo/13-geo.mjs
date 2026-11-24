// ===============================================================
// 13-geo.mjs — OGraf worship background: Drifting Shapes
//
// Converted from the standalone canvas page
//   ASSETS/templates/bgs/church-background-small-geo.html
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
  "count": 1.2,
  "brightness": 1,
  "size": 1,
  "warmth": 0.3,
  "colorBack": "#06050A",
  "colorCold": "#90A6E6",
  "colorWarm": "#EBBE88"
};

class Graphic extends CanvasBackground {
  constructor() {
    super('church-bg-geo', DEFAULTS);
  }

  seed() {
    const { W, H, p } = this;
    this.shapes = [];
    const n = Math.floor(55 * p.count);
    const types = ['triangle', 'square', 'hexagon', 'diamond', 'circle', 'pentagon'];
    for (let i = 0; i < n; i++) {
      this.shapes.push({
        x: Math.random() * W,
        y: Math.random() * H,
        size: 6 + Math.random() * 18,
        type: types[Math.floor(Math.random() * types.length)],
        rot: Math.random() * Math.PI * 2,
        rotSpd: (Math.random() - 0.5) * 0.4,
        vx: (Math.random() - 0.5) * 0.35,
        vy: (Math.random() - 0.5) * 0.28,
        phase: Math.random() * Math.PI * 2,
        pulseSpd: 0.4 + Math.random() * 0.9,
        variant: Math.floor(Math.random() * 5),
        alpha: 0.12 + Math.random() * 0.22,
        filled: Math.random() > 0.45
      });
    }
  }

  polygonPath(sides, radius, rot) {
    const { ctx } = this;
    ctx.beginPath();
    for (let i = 0; i <= sides; i++) {
      const a = rot + (i / sides) * Math.PI * 2 - Math.PI / 2;
      const x = Math.cos(a) * radius;
      const y = Math.sin(a) * radius;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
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

    for (const s of this.shapes) {
      s.x += s.vx * p.speed;
      s.y += s.vy * p.speed;
      s.x += Math.sin(t * 0.25 + s.phase) * 0.12 * p.speed;
      s.y += Math.cos(t * 0.2 + s.phase) * 0.08 * p.speed;

      const margin = 30;
      if (s.x < -margin) s.x = W + margin;
      if (s.x > W + margin) s.x = -margin;
      if (s.y < -margin) s.y = H + margin;
      if (s.y > H + margin) s.y = -margin;

      const pulse = 0.75 + 0.25 * Math.sin(t * s.pulseSpd + s.phase);
      const size = s.size * p.size * pulse;
      const alpha = s.alpha * p.brightness * pulse;
      const rot = s.rot + t * s.rotSpd * p.speed;

      ctx.save();
      ctx.translate(s.x, s.y);
      ctx.rotate(rot);

      // Soft glow behind the shape.
      const glowR = size * 2.8;
      const gg = ctx.createRadialGradient(0, 0, 0, 0, 0, glowR);
      gg.addColorStop(0, palA(p, alpha * 0.35, s.variant));
      gg.addColorStop(1, palA(p, 0, s.variant));
      ctx.beginPath();
      ctx.arc(0, 0, glowR, 0, Math.PI * 2);
      ctx.fillStyle = gg;
      ctx.fill();

      ctx.strokeStyle = palA(p, alpha * 1.3, s.variant);
      ctx.fillStyle = palA(p, alpha * 0.55, s.variant);
      ctx.lineWidth = 1.1;

      if (s.type === 'circle') {
        ctx.beginPath();
        ctx.arc(0, 0, size, 0, Math.PI * 2);
        if (s.filled) ctx.fill();
        ctx.stroke();
      } else if (s.type === 'triangle') {
        this.polygonPath(3, size, 0);
        if (s.filled) ctx.fill();
        ctx.stroke();
      } else if (s.type === 'square') {
        this.polygonPath(4, size, Math.PI / 4);
        if (s.filled) ctx.fill();
        ctx.stroke();
      } else if (s.type === 'diamond') {
        this.polygonPath(4, size, 0);
        if (s.filled) ctx.fill();
        ctx.stroke();
      } else if (s.type === 'pentagon') {
        this.polygonPath(5, size, 0);
        if (s.filled) ctx.fill();
        ctx.stroke();
      } else if (s.type === 'hexagon') {
        this.polygonPath(6, size, 0);
        if (s.filled) ctx.fill();
        ctx.stroke();
      }

      ctx.restore();
    }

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
