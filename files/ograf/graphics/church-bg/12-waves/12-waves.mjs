// ===============================================================
// 12-waves.mjs — OGraf worship background: Layered Waves
//
// Converted from the standalone canvas page
//   ASSETS/templates/bgs/church-background-waves.html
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
  "layers": 1.1,
  "brightness": 0.95,
  "amplitude": 1,
  "warmth": 0.3,
  "colorBack": "#06060C",
  "colorCold": "#5C98D4",
  "colorWarm": "#D2A064"
};

class Graphic extends CanvasBackground {
  constructor() {
    super('church-bg-waves', DEFAULTS);
  }

  drawWaveLayer(t, cfg) {
    const { ctx, W, H, p } = this;
    const amp = cfg.amplitude * p.amplitude;
    const a = cfg.alpha * p.brightness;

    ctx.beginPath();
    ctx.moveTo(0, H + 10);
    for (let x = 0; x <= W + 10; x += 6) {
      const y = cfg.yBase
        + Math.sin(x * cfg.frequency + t * cfg.speed) * amp
        + Math.sin(x * cfg.secondaryFreq - t * cfg.speed * 0.65) * amp * cfg.secondaryAmp
        + Math.sin(x * cfg.frequency * 0.4 + t * cfg.speed * 0.3) * amp * 0.25;
      ctx.lineTo(x, y);
    }

    if (cfg.fillDown) {
      ctx.lineTo(W + 10, H + 10);
      ctx.lineTo(0, H + 10);
      ctx.closePath();
      const vg = ctx.createLinearGradient(0, cfg.yBase - amp * 1.2, 0, H);
      vg.addColorStop(0, palA(p, a, cfg.variant));
      vg.addColorStop(0.45, palA(p, a * 0.35, cfg.variant));
      vg.addColorStop(1, palA(p, 0, cfg.variant));
      ctx.fillStyle = vg;
      ctx.fill();
    } else {
      ctx.strokeStyle = palA(p, a * 1.4, cfg.variant);
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }
  }

  scene(t) {
    const { ctx, W, H, p } = this;
    const bc = hexRgb(p.colorBack);
    const b = p.brightness;

    const g = ctx.createRadialGradient(
      W * 0.5 + Math.sin(t * 0.07) * W * 0.05, H * 0.4, 0,
      W * 0.5, H * 0.5, Math.max(W, H) * 0.9
    );
    g.addColorStop(0, cssRGB(scaleRGB(bc, 2.0 * b)));
    g.addColorStop(0.5, cssRGB(scaleRGB(bc, 0.75 * b)));
    g.addColorStop(1, cssRGB(scaleRGB(bc, 0.4 * b)));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);

    // Subtle moving glow centre.
    const gx = W * 0.5 + Math.sin(t * 0.11) * W * 0.12;
    const gy = H * 0.35 + Math.cos(t * 0.09) * H * 0.08;
    const gr = Math.min(W, H) * 0.45;
    const gg = ctx.createRadialGradient(gx, gy, 0, gx, gy, gr);
    gg.addColorStop(0, palA(p, 0.06 * p.brightness, 0));
    gg.addColorStop(0.5, palA(p, 0.06 * p.brightness * 0.3, 0));
    gg.addColorStop(1, palA(p, 0, 0));
    ctx.beginPath();
    ctx.arc(gx, gy, gr, 0, Math.PI * 2);
    ctx.fillStyle = gg;
    ctx.fill();

    const layerCount = Math.floor(5 + p.layers * 4);
    const baseSpeed = 0.35 * p.speed;

    // Bottom-up filled wave banks.
    for (let i = 0; i < layerCount; i++) {
      const progress = i / (layerCount - 1);
      const freq = 0.0022 + progress * 0.0018 + (i % 2) * 0.0006;
      this.drawWaveLayer(t, {
        yBase: H * (0.25 + progress * 0.65),
        amplitude: 35 + progress * 55 + (i % 3) * 12,
        frequency: freq,
        speed: baseSpeed * (0.7 + progress * 0.8) * (i % 2 === 0 ? 1 : -0.85),
        secondaryFreq: freq * 1.7,
        secondaryAmp: 0.4 + (i % 3) * 0.1,
        variant: i % 5,
        alpha: (0.07 + progress * 0.06) * (1.1 - progress * 0.3),
        fillDown: true
      });
    }

    // Thin elegant highlight lines on top.
    const highlightCount = Math.floor(2 + p.layers * 2);
    for (let i = 0; i < highlightCount; i++) {
      const progress = i / Math.max(highlightCount - 1, 1);
      const freq = 0.0028 + progress * 0.0015;
      this.drawWaveLayer(t, {
        yBase: H * (0.3 + progress * 0.5),
        amplitude: 28 + progress * 40,
        frequency: freq,
        speed: baseSpeed * (0.9 + progress * 0.5) * (i % 2 === 0 ? 1 : -1),
        secondaryFreq: freq * 2.1,
        secondaryAmp: 0.35,
        variant: (i + 2) % 5,
        alpha: 0.11 + progress * 0.04,
        fillDown: false
      });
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
