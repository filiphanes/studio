// ===============================================================
// logo_bug.mjs — LOGO BUG (broadcast pack)
//
// The channel's corner logo: a picture and / or a name, an optional
// LIVE tag and an optional clock (the show's clock — the server's when
// the command carried its moment), at an opacity, in a corner of the
// title-safe area.
// ===============================================================
import BroadcastGraphic, { timeText } from '../_broadcast.mjs';

const CORNERS = {
  tl: { v: 'flex-start', h: 'flex-start' },
  tr: { v: 'flex-start', h: 'flex-end' },
  bl: { v: 'flex-end', h: 'flex-start' },
  br: { v: 'flex-end', h: 'flex-end' },
};

const CSS = `
  .lb { display: flex; flex-direction: column; gap: .35vw; align-items: var(--lb-side, flex-end); }
  .lb-in { display: flex; flex-direction: column; gap: .35vw; align-items: inherit; }
  .lb-in.bc-in { animation: lbIn 600ms var(--bc-ease) both; }
  .lb-in.bc-out { animation: lbOut 400ms var(--bc-ease-in) both; }
  .lb-mark { display: flex; align-items: center; gap: .6vw; height: var(--lb-h, 6vh); }
  .lb-img { height: 100%; width: auto; max-width: 30vw; object-fit: contain; display: block; }
  .lb-text { font-weight: 800; font-size: calc(var(--lb-h, 6vh) * .55); line-height: 1;
             color: var(--lb-color, var(--ograf-h1-color, #fff)); letter-spacing: .02em; white-space: nowrap;
             text-shadow: 0 .08vw .3vw rgba(0, 0, 0, .55); }
  .lb-meta { display: flex; align-items: center; gap: .35vw; font-size: calc(var(--lb-h, 6vh) * .3); }
  .lb-live { background: var(--lb-accent, #d71920); color: #fff; font-weight: 800; letter-spacing: .1em;
             padding: .2em .55em; border-radius: .15em; line-height: 1; }
  .lb-live.bc-in { animation: lbPulse 2s ease-in-out infinite; }
  .lb-clock { color: #fff; background: rgba(0, 0, 0, .5); font-weight: 700; padding: .2em .5em;
              border-radius: .15em; line-height: 1; font-variant-numeric: tabular-nums; }
  @keyframes lbIn { from { opacity: 0; transform: scale(.92); } to { opacity: 1; transform: none; } }
  @keyframes lbOut { from { opacity: 1; transform: none; } to { opacity: 0; transform: scale(.96); } }
  @keyframes lbPulse { 0%, 100% { opacity: 1; } 50% { opacity: .55; } }
`;

const HTML = `
  <div class="bc-frame lb-frame">
    <div class="lb bc-font">
      <div class="lb-in" data-in="0" data-out="0">
        <div class="lb-mark"><img class="lb-img" alt=""><div class="lb-text"></div></div>
        <div class="lb-meta"><div class="lb-live" data-in="0" data-loop>LIVE</div><div class="lb-clock"></div></div>
      </div>
    </div>
  </div>`;

class Graphic extends BroadcastGraphic {
  constructor() {
    super('logo_bug', CSS, HTML);
    this.inMs = 600;
    this.outMs = 400;
    this.on(this.q('.lb-img'), 'error', () => this.q('.lb-img').classList.add('bc-hide'));
  }

  render() {
    const root = this.q('.lb');
    if (!root) return;
    this.safeArea();
    const corner = CORNERS[this.str('corner', 'tr')] || CORNERS.tr;
    const frame = this.q('.lb-frame');
    frame.style.alignItems = corner.v;
    frame.style.justifyContent = corner.h;
    root.style.setProperty('--lb-side', corner.h);
    root.style.setProperty('--lb-h', this.num('size', 6, 2, 20) + 'vh');
    root.style.setProperty('--lb-accent', this.str('accent', '#d71920'));
    const color = this.str('color', '');
    if (color) root.style.setProperty('--lb-color', color); else root.style.removeProperty('--lb-color');
    root.style.opacity = String(this.num('opacity', 90, 0, 100) / 100);

    const img = this.q('.lb-img');
    const src = this.url(this.str('image', ''));
    if (img.getAttribute('src') !== src) {
      if (src) img.setAttribute('src', src); else img.removeAttribute('src');
    }
    img.classList.toggle('bc-hide', !src);
    const text = this.str('text', '');
    this.q('.lb-text').textContent = text;
    this.q('.lb-text').classList.toggle('bc-hide', !text);

    const live = this.flag('live', false);
    this.q('.lb-live').classList.toggle('bc-hide', !live);
    this.q('.lb-clock').classList.toggle('bc-hide', this.clockMode() === 'off');
    this.q('.lb-meta').classList.toggle('bc-hide', !live && this.clockMode() === 'off');
    this.paintClock();
    if (this.__playing) this.tickClock();
  }

  clockMode() {
    const m = this.str('clock', 'off');
    return m === 'hhmm' || m === 'hhmmss' ? m : 'off';
  }

  paintClock() {
    const el = this.q('.lb-clock');
    if (!el || this.clockMode() === 'off') return;
    const text = timeText(this.showTime(), this.clockMode() === 'hhmmss').text;
    if (el.textContent !== text) el.textContent = text;
  }

  tickClock() {
    this.clearTicks();
    if (this.clockMode() !== 'off') this.every(100, () => this.paintClock());
  }

  onEnter() {
    this.paintClock();
    this.tickClock();
  }
}

export default Graphic;
