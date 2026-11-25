// ===============================================================
// bullet_list.mjs — BULLET LIST side panel (broadcast pack)
//
// A heading and points, one per line. Reveal "step": GO shows the
// heading and the first point, each CONTINUE (or delta / goto) reveals
// the next — "stepHeading" starts with the heading alone; "all" shows
// every point at once, staggered. The panel's height never changes while
// it reveals: points not yet shown keep their place, invisible.
// ===============================================================
import BroadcastGraphic from '../_broadcast.mjs';

const CSS = `
  .bl-frame { align-items: center; justify-content: flex-start; }
  .bl-frame.bl-right { justify-content: flex-end; }
  .bl { width: var(--bl-w, 36vw); box-sizing: border-box; padding: 1.6vw 1.8vw 1.2vw;
        background: var(--ograf-bg-color, #111); box-shadow: inset .35vw 0 0 var(--bl-accent, #3d9be9); }
  .bl-right .bl { box-shadow: inset -.35vw 0 0 var(--bl-accent, #3d9be9); }
  .bl.bc-in { animation: blPanel 500ms var(--bc-ease) both; }
  .bl.bc-out { animation: blPanelOut 400ms var(--bc-ease-in) both; }
  .bl-right .bl.bc-in { animation: blPanelR 500ms var(--bc-ease) both; }
  .bl-right .bl.bc-out { animation: blPanelOutR 400ms var(--bc-ease-in) both; }
  .bl-head { font-size: 2.3vw; font-weight: 800; line-height: 1.1; color: var(--ograf-h1-color, #fff); margin-bottom: 1.1vw; }
  .bl-head.bc-in { animation: blRise 500ms var(--bc-ease) both; }
  .bl-item { display: flex; align-items: baseline; gap: .9vw; margin-bottom: .75vw; font-size: 1.65vw;
             line-height: 1.25; color: var(--ograf-h2-color, #ccc); }
  .bl-mark { flex: 0 0 .7vw; width: .7vw; height: .7vw; background: var(--bl-accent, #3d9be9); transform: translateY(-.15vw); }
  .bl-item.bl-wait { visibility: hidden; }
  .bl-item.st-in { animation: blRise 500ms var(--bc-ease) both; }
  .bl-item.st-out { animation: blSink 300ms var(--bc-ease-in) both; }
  @keyframes blPanel { from { opacity: 0; transform: translateX(-3vw); } to { opacity: 1; transform: none; } }
  @keyframes blPanelR { from { opacity: 0; transform: translateX(3vw); } to { opacity: 1; transform: none; } }
  @keyframes blPanelOut { from { opacity: 1; transform: none; } to { opacity: 0; transform: translateX(-3vw); } }
  @keyframes blPanelOutR { from { opacity: 1; transform: none; } to { opacity: 0; transform: translateX(3vw); } }
  @keyframes blRise { from { opacity: 0; transform: translateY(.8vw); } to { opacity: 1; transform: none; } }
  @keyframes blSink { from { opacity: 1; transform: none; } to { opacity: 0; transform: translateY(.4vw); } }
`;

const HTML = `
  <div class="bc-frame bl-frame">
    <div class="bl bc-font" data-in="0" data-out="0">
      <div class="bl-head" data-in="200"></div>
      <div class="bl-items"></div>
    </div>
  </div>`;

const STAGGER = 200;

class Graphic extends BroadcastGraphic {
  constructor() {
    super('bullet_list', CSS, HTML);
    this.inMs = 900;
    this.outMs = 400;
    this.stepMs = 500;
    this.__shown = 0;
    this.__items = [];
  }

  mode() {
    const m = this.str('reveal', 'step');
    return m === 'all' || m === 'stepHeading' ? m : 'step';
  }

  render() {
    if (!this.q('.bl')) return;
    this.safeArea('safeArea', 5);
    this.q('.bl-frame').classList.toggle('bl-right', this.str('side', 'left') === 'right');
    const panel = this.q('.bl');
    panel.style.setProperty('--bl-w', this.num('width', 36, 20, 90) + 'vw');
    panel.style.setProperty('--bl-accent', this.str('accent', '#3d9be9'));
    this.q('.bl-head').textContent = this.str('heading', '');
    this.q('.bl-head').classList.toggle('bc-hide', !this.str('heading', ''));
    this.__items = this.lines('bullets');
    this.inMs = 900 + (this.mode() === 'all' ? Math.max(0, this.__items.length - 1) * STAGGER : 0);
    if (!this.__playing) this.__shown = 0;
    this.__shown = Math.min(this.__shown, this.__items.length);
    // rebuilt points show their state at once — an update never replays a reveal
    this.q('.bl-items').replaceChildren(...this.__items.map((text, i) => {
      const row = document.createElement('div');
      row.className = 'bl-item' + (i < this.__shown ? '' : ' bl-wait');
      const mark = document.createElement('span');
      mark.className = 'bl-mark';
      const body = document.createElement('span');
      body.textContent = text;
      row.append(mark, body);
      return row;
    }));
  }

  rows() { return this.all('.bl-item'); }

  stepIndex() { return this.__shown - 1; }

  // show the first `count` points; newly shown ones rise in from `delay`
  reveal(count, delay, opts, stagger = 0) {
    const rows = this.rows();
    const target = Math.max(0, Math.min(rows.length, count));
    rows.forEach((row, i) => {
      const was = i < this.__shown;
      const now = i < target;
      if (now && !was) {
        row.classList.remove('bl-wait');
        row.setAttribute('data-step', String((i - this.__shown) * stagger));
        this.motion([row], 'st-in', ['st-out'], delay, { skip: opts.skip, cut: opts.cut, attr: 'data-step' });
      } else if (!now && was) {
        this.motion([row], 'st-out', ['st-in'], delay, { skip: opts.skip, cut: opts.cut });
      }
    });
    this.__shown = target;
  }

  onEnter(delay, opts) {
    this.rows().forEach((row) => { row.classList.remove('st-in', 'st-out'); row.classList.add('bl-wait'); });
    this.__shown = 0;
    const m = this.mode();
    const count = m === 'all' ? this.rows().length : (m === 'step' ? 1 : 0);
    this.reveal(count, delay + 400, opts, STAGGER);
  }

  step(target, delay, opts) {
    if (opts.first && this.mode() === 'all') return;
    this.reveal(target + 1, opts.first ? delay + 400 : delay, opts, 0);
  }
}

export default Graphic;
