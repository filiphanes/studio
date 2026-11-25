// ===============================================================
// neon_text.mjs — NEON TEXT (broadcast pack)
//
// Transparent neon capitals ported from
// https://codepen.io/giana/pen/qmKNeE ("CSS-only shimmering neon
// text"). The shimmer and the gradient are painted inside the glyphs
// (background-clip: text), and the tube edge + glow are alpha shadows,
// so the graphic keys over video without a background plate.
//
//   background layers  gradient + two color-dodged spotlight grids
//   -webkit-text-stroke  the white tube edge
//   filter: drop-shadow  the soft coloured glow
//   ntShimmer            the spotlights drifting across the letters
// ===============================================================
import BroadcastGraphic from '../_broadcast.mjs';

const LOOKS = {
  classic: {
    c1: '#ff1a1a', c2: '#7a1aff', c3: '#1a3bff', spark: '#ffffff',
    angle: '45deg', outline: '#ffffff',
  },
  retro: {
    c1: '#00ffa3', c2: '#8e12c7', c3: '#ffe600', spark: 'orange',
    angle: '5deg', outline: '#ffffff',
  },
};

const CSS = `
  .nt { position: absolute; inset: 0; }
  .nt-frame { align-items: center; justify-content: center; }
  .nt-sign { position: relative; max-width: 100%; }
  .nt-sign.bc-in { animation: ntIn 300ms linear both; }
  .nt-flicker .nt-sign.bc-in { animation: ntFlicker 900ms linear both; }
  .nt-text {
    position: relative; margin: 0; max-width: 100%; white-space: pre-line; text-align: center;
    overflow-wrap: anywhere;
    font-size: var(--nt-size, 13vw); font-weight: 900; line-height: 1.08;
    letter-spacing: .01em; color: transparent; -webkit-text-fill-color: transparent;
    background-image:
      radial-gradient(circle, var(--nt-spark, #fff) 0 5%, transparent 24%),
      radial-gradient(circle, var(--nt-spark, #fff) 0 7%, transparent 26%),
      linear-gradient(var(--nt-angle, 45deg), var(--nt-c1, red), var(--nt-c2, blue), var(--nt-c3, blue));
    background-size: 50% 50%, 25% 25%, 100% 100%;
    background-position: 0% 0%, 50% 50%, 0 0;
    background-repeat: repeat, repeat, no-repeat;
    background-blend-mode: color-dodge, color-dodge, normal;
    background-clip: text; -webkit-background-clip: text;
    -webkit-text-stroke: .014em var(--nt-outline, #fff);
    filter:
      drop-shadow(0 0 .03em var(--nt-outline, #fff))
      drop-shadow(0 0 .14em var(--nt-c1, red))
      drop-shadow(0 0 .45em var(--nt-c2, blue));
    animation: ntShimmer var(--nt-speed, 5s) linear infinite;
  }
  .nt-upper .nt-text { text-transform: uppercase; }
  @keyframes ntShimmer {
    to { background-position: 50% 50%, 25% 25%, 0 0; }
  }
  @keyframes ntIn { from { opacity: 0; } to { opacity: 1; } }
  @keyframes ntFlicker {
    0% { opacity: 0; } 8% { opacity: .85; } 13% { opacity: .08; }
    22% { opacity: .9; } 28% { opacity: .15; } 38% { opacity: 1; }
    44% { opacity: .45; } 52% { opacity: 1; } 58% { opacity: .7; } 100% { opacity: 1; }
  }
`;

const HTML = `
  <div class="nt">
    <div class="bc-frame nt-frame">
      <div class="nt-sign bc-font" data-in="0"><h1 class="nt-text"></h1></div>
    </div>
  </div>`;

class Graphic extends BroadcastGraphic {
  constructor() {
    super('neon_text', CSS, HTML);
    this.inMs = 900;    // the tube flicker
    this.outMs = 500;
    this.fadeMs = 500;
  }

  render() {
    const root = this.q('.nt');
    if (!root) return;
    const look = LOOKS[this.str('look', 'classic')] || LOOKS.classic;
    const pick = (key, fallback) => this.str(key, '') || fallback;
    const style = root.style;
    style.setProperty('--nt-c1', pick('color1', look.c1));
    style.setProperty('--nt-c2', pick('color2', look.c2));
    style.setProperty('--nt-c3', pick('color3', look.c3));
    style.setProperty('--nt-spark', pick('glow', look.spark));
    style.setProperty('--nt-angle', look.angle);
    style.setProperty('--nt-outline', look.outline);
    style.setProperty('--nt-size', this.num('fontSize', 13, 4, 22) + 'vw');
    style.setProperty('--nt-speed', this.num('speed', 5, 1, 30) + 's');
    root.classList.toggle('nt-upper', this.flag('uppercase', true));
    root.classList.toggle('nt-flicker', this.flag('flicker', true));
    this.safeArea();
    const text = this.str('text', 'Neon');
    const el = this.q('.nt-text');
    if (el.textContent !== text) el.textContent = text;
  }
}

export default Graphic;
