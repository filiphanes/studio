// ===============================================================
// metallic_text.mjs — METALLIC TEXT (broadcast pack)
//
// Big metallic capitals on a transparent overlay, ported from
// https://codepen.io/TajShireen/pen/LYyOzJL ("Metallic Bordered Text
// with CSS"). Two identical text layers sit exactly on top of each other:
//   .mt-back   metal gradient clipped to the glyphs, slightly taller,
//              with a soft drop shadow: the gold bevel and depth
//   .mt-front  the face: dark (the pen's look) or the metal gradient
//              again (a solid metal face)
// A transparent text stroke on both layers lets the back layer show as
// the thin metal border. No images, no scripts, no external font.
// ===============================================================
import BroadcastGraphic from '../_broadcast.mjs';

const METALS = {
  gold: { metal: '#ffb338', light: '#77571d', dark: '#3e2904', face: '#1e2127' },
  silver: { metal: '#e8eef5', light: '#8d99a8', dark: '#4a5563', face: '#1b222b' },
  bronze: { metal: '#e0975a', light: '#7c4a26', dark: '#43230d', face: '#241a12' },
};

const CSS = `
  .mt { position: absolute; inset: 0; }
  .mt-frame { align-items: center; justify-content: center; }
  .mt-stack {
    display: grid; grid-template-areas: 'overlap'; place-items: center;
    width: max-content; max-width: 100%; text-align: center; white-space: pre-line;
  }
  .mt-stack.bc-in { animation: mtRise 700ms var(--bc-ease) both; }
  .mt-stack.bc-out { animation: mtFadeOut 400ms linear both; }
  .mt-layer {
    position: relative; grid-area: overlap; margin: 0; max-width: 100%;
    overflow-wrap: anywhere;
    font-size: var(--mt-size, 13vw); font-weight: 900; line-height: 1.08;
    letter-spacing: .004em; text-align: center;
    background-clip: text; -webkit-background-clip: text;
    -webkit-text-stroke: .018em transparent;
  }
  .mt-back {
    z-index: 0;
    background-image: repeating-linear-gradient(105deg,
      var(--mt-metal, #ffb338) 0%, var(--mt-dark, #3e2904) 5%, var(--mt-metal, #ffb338) 12%);
    color: transparent;
    filter: drop-shadow(.02em .06em .06em rgba(0, 0, 0, .85));
    transform: scaleY(1.05); transform-origin: top;
  }
  .mt-front {
    z-index: 1;
    background-image: repeating-linear-gradient(5deg,
      var(--mt-metal, #ffb338) 0%, var(--mt-light, #77571d) 23%, var(--mt-metal, #ffb338) 31%);
    color: var(--mt-face, #1e2127);
  }
  .mt-filled .mt-front { color: transparent; }
  .mt-upper .mt-layer { text-transform: uppercase; }
  @keyframes mtFadeOut { from { opacity: 1; } to { opacity: 0; } }
  @keyframes mtRise { from { opacity: 0; transform: translateY(1vw); } to { opacity: 1; transform: none; } }
`;

const HTML = `
  <div class="mt">
    <div class="bc-frame mt-frame">
      <div class="mt-stack bc-font" data-in="0" data-out="0">
        <div class="mt-back mt-layer" aria-hidden="true"></div>
        <h1 class="mt-front mt-layer"></h1>
      </div>
    </div>
  </div>`;

class Graphic extends BroadcastGraphic {
  constructor() {
    super('metallic_text', CSS, HTML);
    this.inMs = 700;
    this.outMs = 500;
    this.fadeMs = 200;
  }

  render() {
    const root = this.q('.mt');
    if (!root) return;
    const metal = METALS[this.str('metal', 'gold')] || METALS.gold;
    const pick = (key, fallback) => this.str(key, '') || fallback;
    const style = root.style;
    style.setProperty('--mt-metal', pick('metalColor', metal.metal));
    style.setProperty('--mt-light', pick('lightColor', metal.light));
    style.setProperty('--mt-dark', pick('darkColor', metal.dark));
    style.setProperty('--mt-face', pick('faceColor', metal.face));
    style.setProperty('--mt-size', this.num('fontSize', 13, 4, 22) + 'vw');
    root.classList.toggle('mt-filled', this.str('face', 'bordered') === 'filled');
    root.classList.toggle('mt-upper', this.flag('uppercase', true));
    this.safeArea();
    const text = this.str('text', 'Gold');
    const back = this.q('.mt-back');
    const front = this.q('.mt-front');
    if (back.textContent !== text) {
      back.textContent = text;
      front.textContent = text;
    }
  }
}

export default Graphic;
