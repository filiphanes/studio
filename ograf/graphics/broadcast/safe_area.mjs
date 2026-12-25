// ===============================================================
// safe_area.mjs — SAFE AREA engineering overlay (broadcast pack)
//
// For preview and multiviewer checks: the action-safe (solid) and
// title-safe (dashed) rectangles, a centre cross and optional 4:3
// markers (the 4:3 picture inside a 16:9 frame: 75 % of its width).
// No motion: it cuts on and off on the command's moment.
// ===============================================================
import BroadcastGraphic from '../_broadcast.mjs';

const CSS = `
  .sa { position: absolute; inset: 0; --sa-c: #00e5ff; --sa-w: .185vh; }
  .sa-box { position: absolute; box-sizing: border-box; border: var(--sa-w) solid var(--sa-c); }
  .sa-title { border-style: dashed; }
  .sa-tag { position: absolute; top: .4vh; left: .4vw; font-size: .7vw; font-weight: 700; letter-spacing: .12em;
            color: var(--sa-c); text-transform: uppercase; line-height: 1; }
  .sa-43 { position: absolute; top: 0; bottom: 0; width: 0; border-left: var(--sa-w) dotted var(--sa-c); }
  .sa-43l { left: 12.5%; }
  .sa-43r { left: 87.5%; }
  .sa-cross { position: absolute; left: 50%; top: 50%; width: 0; height: 0; }
  .sa-h, .sa-v { position: absolute; background: var(--sa-c); }
  .sa-h { width: 4vw; height: var(--sa-w); left: -2vw; top: calc(var(--sa-w) / -2); }
  .sa-v { height: 4vw; width: var(--sa-w); top: -2vw; left: calc(var(--sa-w) / -2); }
  .sa-nolabels .sa-tag { display: none; }
`;

const HTML = `
  <div class="sa bc-font">
    <div class="sa-box sa-action"><span class="sa-tag">Action safe</span></div>
    <div class="sa-box sa-title"><span class="sa-tag">Title safe</span></div>
    <div class="sa-43 sa-43l"></div><div class="sa-43 sa-43r"></div>
    <div class="sa-cross"><div class="sa-h"></div><div class="sa-v"></div></div>
  </div>`;

class Graphic extends BroadcastGraphic {
  constructor() {
    super('safe_area', CSS, HTML);
    this.cut = true;
    this.inMs = 0;
    this.outMs = 0;
    this.fadeMs = 0;
  }

  inset(el, percentOfFrame) {
    const edge = ((100 - percentOfFrame) / 2) + '%';
    Object.assign(el.style, { top: edge, bottom: edge, left: edge, right: edge });
  }

  render() {
    const root = this.q('.sa');
    if (!root) return;
    root.style.setProperty('--sa-c', this.str('lineColor', '#00e5ff'));
    root.style.setProperty('--sa-w', (this.num('lineWidth', 2, 1, 8) / 10.8).toFixed(3) + 'vh');
    this.inset(this.q('.sa-title'), this.num('titleSafe', 90, 50, 100));
    this.inset(this.q('.sa-action'), this.num('actionSafe', 93, 50, 100));
    this.all('.sa-43').forEach((el) => el.classList.toggle('bc-hide', !this.flag('show43', false)));
    this.q('.sa-cross').classList.toggle('bc-hide', !this.flag('cross', true));
    root.classList.toggle('sa-nolabels', !this.flag('labels', true));
  }
}

export default Graphic;
