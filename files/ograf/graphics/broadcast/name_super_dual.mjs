// ===============================================================
// name_super_dual.mjs — NAME SUPER DUAL (broadcast pack)
//
// The two-person interview strap: a name + title on the left and on the
// right of the title-safe area, each on its own accent bar. An empty
// side is hidden but keeps its place, so the other side never moves.
// ===============================================================
import BroadcastGraphic from '../_broadcast.mjs';

const CSS = `
  .nd-frame { align-items: flex-end; justify-content: space-between; gap: 4vw; }
  .nd-side { display: flex; align-items: stretch; max-width: 44%; }
  .nd-side.nd-empty { visibility: hidden; }
  .nd-right { flex-direction: row-reverse; text-align: right; }
  .nd-bar { flex: 0 0 .45vw; background: var(--nd-accent, #e8a317); transform-origin: 50% 100%; }
  .nd-bar.bc-in { animation: ndBar 300ms var(--bc-ease) both; }
  .nd-bar.bc-out { animation: ndBarOut 250ms var(--bc-ease-in) both; }
  .nd-box { min-width: 0; padding: .8vw 1.4vw .75vw; background: var(--ograf-bg-color, #111); }
  .nd-left .nd-box.bc-in { animation: ndWipeL 500ms var(--bc-ease) both; }
  .nd-right .nd-box.bc-in { animation: ndWipeR 500ms var(--bc-ease) both; }
  .nd-left .nd-box.bc-out { animation: ndUnwipeL 350ms var(--bc-ease-in) both; }
  .nd-right .nd-box.bc-out { animation: ndUnwipeR 350ms var(--bc-ease-in) both; }
  .nd-name { font-size: 2.1vw; font-weight: 800; line-height: 1.15; color: var(--ograf-h1-color, #fff);
             white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .nd-title { font-size: 1.35vw; line-height: 1.25; margin-top: .15vw; color: var(--ograf-h2-color, #ccc);
              white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .nd-title:empty { display: none; }
  @keyframes ndBar { from { transform: scaleY(0); } to { transform: none; } }
  @keyframes ndBarOut { from { transform: none; } to { transform: scaleY(0); } }
  @keyframes ndWipeL { from { clip-path: inset(0 100% 0 0); } to { clip-path: inset(0 0 0 0); } }
  @keyframes ndWipeR { from { clip-path: inset(0 0 0 100%); } to { clip-path: inset(0 0 0 0); } }
  @keyframes ndUnwipeL { from { clip-path: inset(0 0 0 0); } to { clip-path: inset(0 100% 0 0); } }
  @keyframes ndUnwipeR { from { clip-path: inset(0 0 0 0); } to { clip-path: inset(0 0 0 100%); } }
`;

const SIDE = (side) => `
  <div class="nd-side nd-${side}">
    <div class="nd-bar" data-in="0" data-out="350"></div>
    <div class="nd-box" data-in="150" data-out="0"><div class="nd-name"></div><div class="nd-title"></div></div>
  </div>`;

const HTML = `<div class="bc-frame nd-frame bc-font">${SIDE('left')}${SIDE('right')}</div>`;

class Graphic extends BroadcastGraphic {
  constructor() {
    super('name_super_dual', CSS, HTML);
    this.inMs = 650;
    this.outMs = 600;
  }

  render() {
    if (!this.q('.nd-frame')) return;
    this.safeArea();
    this.q('.nd-frame').style.setProperty('--nd-accent', this.str('accent', '#e8a317'));
    for (const side of ['left', 'right']) {
      const el = this.q('.nd-' + side);
      const name = this.str(side + '_name', '');
      const title = this.str(side + '_title', '');
      el.querySelector('.nd-name').textContent = name;
      el.querySelector('.nd-title').textContent = title;
      el.classList.toggle('nd-empty', !name && !title);
    }
  }
}

export default Graphic;
