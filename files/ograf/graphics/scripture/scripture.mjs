// ===============================================================
// scripture.mjs — SCRIPTURE (the Scripture window's graphic)
//
// Bible verses and their reference. Layouts: full screen (over the
// background colour, or transparent — a background cue on a lower layer
// shows through), full screen on white, a lower third. A second
// translation sits in a column beside the first. The Scripture window
// fills reference / text (+ reference2 / text2) from the Bible library
// (utils/bible_library.js) — a new passage while on air crossfades in
// place, and a long passage shrinks until it fits its box.
// ===============================================================
import BroadcastGraphic from '../_broadcast.mjs';

const CSS = `
  .sc { position: absolute; inset: 0; }
  .sc-bg { position: absolute; inset: 0; background: var(--sc-bg, transparent); }
  .sc-light .sc-bg { background: var(--sc-bg, #fbfaf7); }
  .sc-lower .sc-bg { display: none; }
  .sc-bg.bc-in { animation: scFade 400ms linear both; }
  .sc-bg.bc-out { animation: scFadeOut 400ms linear both; }
  .sc-frame { align-items: center; justify-content: center; }
  .sc-lower .sc-frame { align-items: flex-end; }
  .sc-box { display: flex; gap: 3vw; width: 100%; max-width: 86vw; max-height: 100%; min-height: 0; box-sizing: border-box; }
  .sc-lower .sc-box { max-width: none; max-height: 36%; padding: 1.2vw 1.8vw; gap: 2vw;
                      background: rgba(10, 14, 20, .88); box-shadow: inset .35vw 0 0 var(--sc-accent, #e8a317); }
  .sc-box.bc-in { animation: scRise 500ms var(--bc-ease) both; }
  .sc-box.bc-out { animation: scFadeOut 400ms linear both; }
  .sc-col { flex: 1 1 0; min-width: 0; min-height: 0; display: flex; flex-direction: column; gap: .8vw; }
  .sc-full .sc-col, .sc-light .sc-col { text-align: center; justify-content: center; }
  .sc-text { flex: 0 1 auto; min-height: 0; overflow: hidden; white-space: pre-line; line-height: 1.32;
             font-size: var(--sc-size, 3.4vw); color: var(--sc-color, #fff); text-shadow: 0 .12vw .5vw rgba(0, 0, 0, .55); }
  .sc-light .sc-text { color: var(--sc-color, #16181c); text-shadow: none; }
  .sc-lower .sc-text { font-size: calc(var(--sc-size, 3.4vw) * .58); }
  .sc-ref { flex: 0 0 auto; font-size: 1.5vw; font-weight: 700; letter-spacing: .02em; color: var(--sc-accent, #e8a317); }
  .sc-lower .sc-ref { font-size: 1.1vw; }
  .sc-ref:empty, .sc-col.sc-none { display: none; }
  .sc-swap { animation: scSwap 360ms ease both; }
  @keyframes scFade { from { opacity: 0; } to { opacity: 1; } }
  @keyframes scFadeOut { from { opacity: 1; } to { opacity: 0; } }
  @keyframes scRise { from { opacity: 0; transform: translateY(1vw); } to { opacity: 1; transform: none; } }
  @keyframes scSwap { from { opacity: 0; } to { opacity: 1; } }
`;

const HTML = `
  <div class="sc sc-full">
    <div class="sc-bg" data-in="0" data-out="200"></div>
    <div class="bc-frame sc-frame">
      <div class="sc-box bc-font" data-in="0" data-out="0">
        <div class="sc-col sc-one"><div class="sc-text"></div><div class="sc-ref"></div></div>
        <div class="sc-col sc-two"><div class="sc-text"></div><div class="sc-ref"></div></div>
      </div>
    </div>
  </div>`;

const LAYOUTS = ['full', 'light', 'lower'];

class Graphic extends BroadcastGraphic {
  constructor() {
    super('scripture', CSS, HTML);
    this.inMs = 900;
    this.outMs = 500;
    this.__shown = '';
  }

  // a long passage shrinks until its box holds it (never below 40 %)
  fit(el, base) {
    el.style.fontSize = '';
    if (!el.clientHeight) return;
    let scale = 1;
    while (el.scrollHeight > el.clientHeight + 1 && scale > 0.4) {
      scale -= 0.06;
      el.style.fontSize = 'calc(' + base + ' * ' + scale.toFixed(2) + ')';
    }
  }

  render() {
    const root = this.q('.sc');
    if (!root) return;
    this.safeArea('safeArea', 5);
    const layout = LAYOUTS.includes(this.str('layout', 'full')) ? this.str('layout', 'full') : 'full';
    LAYOUTS.forEach((l) => root.classList.toggle('sc-' + l, l === layout));
    const set = (name, v) => { if (v) root.style.setProperty(name, v); else root.style.removeProperty(name); };
    set('--sc-bg', this.str('background', ''));
    set('--sc-color', this.str('color', ''));
    set('--sc-accent', this.str('accent', '#e8a317'));
    set('--sc-size', this.num('size', 3.4, 1, 12) + 'vw');
    const font = this.str('font', '');
    const box = this.q('.sc-box');
    if (box) box.style.fontFamily = font || '';

    const one = this.q('.sc-one');
    const two = this.q('.sc-two');
    const ref = this.str('reference', '');
    const text = this.str('text', '');
    const ref2 = this.str('reference2', '');
    const text2 = this.str('text2', '');
    one.querySelector('.sc-text').textContent = text;
    one.querySelector('.sc-ref').textContent = ref;
    two.querySelector('.sc-text').textContent = text2;
    two.querySelector('.sc-ref').textContent = ref2;
    two.classList.toggle('sc-none', !text2);

    // a new passage on air: the columns crossfade in place
    const shown = [ref, text, ref2, text2].join('\u0001');
    if (this.__playing && this.__shown && shown !== this.__shown) {
      [one, two].forEach((c) => { c.classList.remove('sc-swap'); void c.offsetWidth; c.classList.add('sc-swap'); });
    }
    this.__shown = shown;
    const base = layout === 'lower' ? 'calc(var(--sc-size, 3.4vw) * .58)' : 'var(--sc-size, 3.4vw)';
    [one, two].forEach((c) => this.fit(c.querySelector('.sc-text'), base));
  }
}

export default Graphic;
