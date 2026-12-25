// ===============================================================
// locator.mjs — LOCATOR caption (broadcast pack)
//
// Where the pictures come from: a label (LIVE), the place and the local
// time there — an IANA time zone through Intl.DateTimeFormat; a zone the
// engine does not know shows this renderer's own time instead. The time
// is the show clock (the server's when the command carried its moment).
// ===============================================================
import BroadcastGraphic, { timeText } from '../_broadcast.mjs';

const CORNERS = {
  tl: { v: 'flex-start', h: 'flex-start' },
  tr: { v: 'flex-start', h: 'flex-end' },
  bl: { v: 'flex-end', h: 'flex-start' },
  br: { v: 'flex-end', h: 'flex-end' },
};

const CSS = `
  .lo { display: flex; align-items: stretch; font-size: 1.45vw; line-height: 1; text-transform: uppercase; }
  .lo > div { display: flex; align-items: center; padding: .55vw .9vw; white-space: nowrap; }
  .lo-label { background: var(--lo-accent, #d0021b); color: #fff; font-weight: 900; letter-spacing: .08em; }
  .lo-place { background: var(--ograf-bg-color, #111); color: var(--ograf-h1-color, #fff); font-weight: 800; letter-spacing: .03em; }
  .lo-time { background: rgba(0, 0, 0, .72); color: var(--ograf-h2-color, #ccc); font-weight: 700;
             font-variant-numeric: tabular-nums; }
  .lo .bc-in { animation: loWipe 400ms var(--bc-ease) both; }
  .lo .bc-out { animation: loUnwipe 300ms var(--bc-ease-in) both; }
  @keyframes loWipe { from { clip-path: inset(0 100% 0 0); } to { clip-path: inset(0 0 0 0); } }
  @keyframes loUnwipe { from { clip-path: inset(0 0 0 0); } to { clip-path: inset(0 0 0 100%); } }
`;

const HTML = `
  <div class="bc-frame lo-frame">
    <div class="lo bc-font">
      <div class="lo-label" data-in="0" data-out="200"></div>
      <div class="lo-place" data-in="120" data-out="100"></div>
      <div class="lo-time" data-in="240" data-out="0"></div>
    </div>
  </div>`;

class Graphic extends BroadcastGraphic {
  constructor() {
    super('locator', CSS, HTML);
    this.inMs = 640;
    this.outMs = 500;
  }

  render() {
    if (!this.q('.lo')) return;
    this.safeArea();
    const corner = CORNERS[this.str('corner', 'tl')] || CORNERS.tl;
    const frame = this.q('.lo-frame');
    frame.style.alignItems = corner.v;
    frame.style.justifyContent = corner.h;
    this.q('.lo').style.setProperty('--lo-accent', this.str('accent', '#d0021b'));
    const label = this.str('label', '');
    this.q('.lo-label').textContent = label;
    this.q('.lo-label').classList.toggle('bc-hide', !label);
    this.q('.lo-place').textContent = this.str('place', '');
    this.q('.lo-time').classList.toggle('bc-hide', this.clockMode() === 'off');
    this.paintClock();
    if (this.__playing) this.tickClock();
  }

  clockMode() {
    const m = this.str('clock', 'hhmm');
    return m === 'hhmm' || m === 'hhmmss' ? m : 'off';
  }

  paintClock() {
    const el = this.q('.lo-time');
    if (!el || this.clockMode() === 'off') return;
    const t = timeText(this.showTime(), this.clockMode() === 'hhmmss', this.str('timeZone', ''));
    if (el.textContent !== t.text) el.textContent = t.text;
    el.setAttribute('data-zone', t.zone);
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
