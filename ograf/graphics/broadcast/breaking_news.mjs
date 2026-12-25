// ===============================================================
// breaking_news.mjs — BREAKING NEWS strap (broadcast pack)
//
// A full-width strap: a pulsing label, the headline and an optional
// second line. The headlines are a deck — the first from the Headline /
// Second line fields, the rest one per line ("Headline | second line");
// CONTINUE (playAction with no goto / delta, or delta / goto) steps it.
// Two text slots cross over on each step, both on the step's moment.
// ===============================================================
import BroadcastGraphic from '../_broadcast.mjs';

const CSS = `
  .bn-frame { align-items: flex-end; }
  .bn-frame.bn-top { align-items: flex-start; }
  .bn { width: 100%; display: flex; align-items: stretch; min-height: 6vw; }
  .bn-label { position: relative; flex: 0 0 auto; display: flex; align-items: center; gap: .6vw;
              padding: 0 1.4vw; background: var(--bn-accent, #d0021b); color: #fff; overflow: hidden;
              font-size: 1.8vw; font-weight: 900; letter-spacing: .06em; text-transform: uppercase; }
  .bn-label.bc-in { animation: bnWipe 400ms var(--bc-ease) both; }
  .bn-label.bc-out { animation: bnUnwipe 300ms var(--bc-ease-in) both; }
  .bn-glow { position: absolute; inset: 0; background: #fff; opacity: 0; pointer-events: none; }
  .bn-glow.bc-in { animation: bnPulse 1400ms ease-in-out infinite; }
  .bn-dot { position: relative; width: .8vw; height: .8vw; border-radius: 50%; background: #fff; }
  .bn-panel { flex: 1 1 auto; min-width: 0; display: grid; align-items: center; overflow: hidden;
              background: var(--ograf-bg-color, #111); box-shadow: inset 0 .25vw 0 var(--bn-accent, #d0021b);
              padding: .9vw 1.6vw .7vw; }
  .bn-panel.bc-in { animation: bnWipe 500ms var(--bc-ease) both; }
  .bn-panel.bc-out { animation: bnUnwipe 400ms var(--bc-ease-in) both; }
  .bn-slot { grid-area: 1 / 1; min-width: 0; }
  .bn-slot.bn-off { opacity: 0; }
  .bn-slot.st-in { animation: bnSlotIn 500ms var(--bc-ease) both; }
  .bn-slot.st-out { animation: bnSlotOut 400ms var(--bc-ease-in) both; }
  .bn-head { font-size: 2.5vw; font-weight: 800; line-height: 1.15; color: var(--ograf-h1-color, #fff);
             white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .bn-sub { font-size: 1.5vw; line-height: 1.25; margin-top: .2vw; color: var(--ograf-h2-color, #ccc);
            white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .bn-sub:empty { display: none; }
  @keyframes bnWipe { from { clip-path: inset(0 100% 0 0); } to { clip-path: inset(0 0 0 0); } }
  @keyframes bnUnwipe { from { clip-path: inset(0 0 0 0); } to { clip-path: inset(0 0 0 100%); } }
  @keyframes bnPulse { 0%, 100% { opacity: 0; } 50% { opacity: .22; } }
  @keyframes bnSlotIn { from { opacity: 0; transform: translateY(70%); } to { opacity: 1; transform: none; } }
  @keyframes bnSlotOut { from { opacity: 1; transform: none; } to { opacity: 0; transform: translateY(-70%); } }
`;

const SLOT = '<div class="bn-head"></div><div class="bn-sub"></div>';
const HTML = `
  <div class="bc-frame bn-frame">
    <div class="bn bc-font">
      <div class="bn-label" data-in="0" data-out="250">
        <div class="bn-glow" data-in="0" data-loop></div><span class="bn-dot"></span><span class="bn-label-text"></span>
      </div>
      <div class="bn-panel" data-in="150" data-out="0">
        <div class="bn-slot bn-a">${SLOT}</div>
        <div class="bn-slot bn-b bn-off">${SLOT}</div>
      </div>
    </div>
  </div>`;

class Graphic extends BroadcastGraphic {
  constructor() {
    super('breaking_news', CSS, HTML);
    this.inMs = 900;     // panel 150 + 500; first headline 400 + 500
    this.outMs = 550;
    this.stepMs = 500;
    this.__deck = [];
    this.__active = 'a';
  }

  deck() {
    const first = { head: this.str('headline', ''), sub: this.str('line2', '') };
    const more = this.lines('headlines').map((line) => {
      const [head, ...rest] = line.split('|');
      return { head: head.trim(), sub: rest.join('|').trim() };
    });
    return [first, ...more].filter((h) => h.head);
  }

  slot(which) { return this.q('.bn-' + which); }

  fill(slot, item) {
    slot.querySelector('.bn-head').textContent = (item && item.head) || '';
    slot.querySelector('.bn-sub').textContent = (item && item.sub) || '';
  }

  wrap(i) {
    const n = this.__deck.length;
    if (!n) return 0;
    return this.flag('loop', true) ? ((i % n) + n) % n : Math.max(0, Math.min(n - 1, i));
  }

  render() {
    if (!this.q('.bn')) return;
    this.safeArea();
    this.q('.bn-frame').classList.toggle('bn-top', this.str('placement', 'bottom') === 'top');
    this.q('.bn').style.setProperty('--bn-accent', this.str('accent', '#d0021b'));
    this.q('.bn-label-text').textContent = this.str('label', 'BREAKING');
    this.__deck = this.deck();
    this.__index = this.wrap(this.__index);
    this.fill(this.slot(this.__active), this.__deck[this.__index]);
  }

  onEnter(delay, opts) {
    // the headline lands after the panel has wiped in
    const on = this.slot(this.__active);
    const off = this.slot(this.__active === 'a' ? 'b' : 'a');
    off.classList.remove('st-in', 'st-out');
    off.classList.add('bn-off');
    this.fill(on, this.__deck[this.__index]);
    this.motion([on], 'st-in', ['st-out', 'bn-off'], delay + 400, opts);
  }

  step(target, delay, opts) {
    const next = this.wrap(target);
    if (opts.first) {
      // a take that names its step: the first headline shown is that one
      this.__index = next;
      this.fill(this.slot(this.__active), this.__deck[next]);
      return;
    }
    if (next === this.__index || !this.__deck.length) return;
    const from = this.slot(this.__active);
    this.__active = this.__active === 'a' ? 'b' : 'a';
    const to = this.slot(this.__active);
    this.__index = next;
    this.fill(to, this.__deck[next]);
    this.motion([from], 'st-out', ['st-in'], delay, { skip: opts.skip, attr: 'data-step' });
    this.motion([to], 'st-in', ['st-out', 'bn-off'], delay, { skip: opts.skip, attr: 'data-step' });
  }
}

export default Graphic;
