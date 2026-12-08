/**
 * Keypad: the command line as desk keys. Object and verb keys append their word, the numpad digits, ⏎ runs the
 * line through the same parser and history as the Programmer's input (lib/command.js), so a touch screen drives
 * the whole command language: "Fixture 1 Thru 6 At 50 ⏎", "Group 2 Full", "Store Cue ⏎", "Cuelist 1 Go ⏎".
 * BLACKOUT writes `dmx/blackout` (instant, a panic control); the header shows the grand master.
 */
export const icon = 'grid'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { useShow } from '../lib/store.js';
import { commandLine, dmxSelection, injectStyles, pct, playback } from '../lib/ui.js';

const CSS = `
.dmx-kp { flex:1; min-height:0; display:grid; grid-template-columns:repeat(4, minmax(0, 1fr)) 1px repeat(4, minmax(0, 1fr)); gap:1px; background:var(--border); overflow:auto; }
.dmx-kp-gap { background:var(--bg-deep); }
.dmx-kp .sc-tile { min-height:40px; font-size:13px; }
.dmx-kp .sc-tile.num { font:700 16px var(--mono); }
.dmx-kp .sc-tile.word { color:var(--text-dim); }
.dmx-kp .sc-tile.enter { background:var(--accent); color:#fff; }
.dmx-kp .sc-tile.enter:hover { background:color-mix(in srgb, var(--accent) 80%, #fff); }
.dmx-kp .sc-tile.bo { color:var(--err); }
.dmx-kp .sc-tile.bo.on { background:var(--err); color:#fff; }
`;

// Words stay the console's language (see lib/command.js); the keys only append them.
const WORDS = [
  ['Fixture', 'Group', 'Preset', 'Cuelist'],
  ['Cue', 'All', 'At', 'Full'],
  ['Thru', '+', '-', 'Off'],
  ['Store', 'Update', 'Delete', 'Release'],
  ['Go', 'Back', 'Clear', 'If'],
];
const PAD = [
  ['7', '8', '9', 'bs'],
  ['4', '5', '6', 'clr'],
  ['1', '2', '3', 'prev'],
  ['0', '.', 'next', 'enter'],
  ['bo', 'bo', 'bo', 'bo'],
];

export function mount(el, ctx) {
  const { h } = ctx.ui;
  const t = ctx.t;
  injectStyles(ctx);
  const show = useShow(ctx);
  const sel = dmxSelection(ctx, show);
  const pb = playback(ctx, show);
  const cmd = commandLine(ctx, show, sel, { placeholder: t('cmd.placeholder') });

  const gm = ctx.header.addText('', { mono: true, title: t('playback.gm') });

  const key = (text, cls, onClick, title = text) => {
    const b = h('button', { type: 'button', class: `sc-tile ${cls}`, title }, text);
    b.addEventListener('click', () => {
      onClick();
      if (cls !== 'bo' && matchMedia('(pointer: fine)').matches) cmd.input.focus();
    });
    return b;
  };
  const special = {
    bs: () => key('⌫', 'word', () => cmd.backspace(), t('keypad.backspace')),
    clr: () => key('C', 'word', () => cmd.clear(), t('keypad.clear')),
    prev: () => key('↑', 'word', () => cmd.nav(-1), t('keypad.prev')),
    next: () => key('↓', 'word', () => cmd.nav(1), t('keypad.next')),
    enter: () => key('⏎', 'enter', () => cmd.run(), t('keypad.enter')),
  };
  const grid = h('div', { class: 'dmx-kp' });
  let bo = null;
  for (let r = 0; r < WORDS.length; r++) {
    for (const w of WORDS[r]) grid.append(key(w, 'word', () => cmd.type(w)));
    grid.append(h('div', { class: 'dmx-kp-gap' }));
    if (PAD[r][0] === 'bo') {
      bo = key(t('playback.blackout'), 'bo', () => pb.blackout(!show.model.live.blackout), t('playback.blackoutTitle'));
      bo.style.gridColumn = 'span 4';
      grid.append(bo);
      continue;
    }
    for (const p of PAD[r]) grid.append(special[p] ? special[p]() : key(p, 'num', () => cmd.chars(p)));
  }
  el.append(h('div', { class: 'sc-view' }, h('style', {}, CSS), cmd.el, grid));

  const render = () => {
    const L = show.model.live;
    gm.set(`${t('playback.gm')} ${pct(L.gm)}`);
    bo.classList.toggle('on', L.blackout);
    bo.setAttribute('aria-pressed', String(L.blackout));
  };
  show.on(render);
  render();
}
