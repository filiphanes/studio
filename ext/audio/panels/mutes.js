/**
 * Desk mutes: the desk's mute groups and DCAs, and the VCAs made here, as buttons large enough to hit without looking twice.
 *
 * A button says the state, in words and in fill, and a press asks the desk for the opposite of what it says; until the desk
 * has answered it takes no second press. A group without a name still works and shows its number.
 */
export const icon = 'volumeOff'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { VCA, formatDb, stripLabel, stripsOf } from '../lib/model.js';
import { CSS, createWriter, deskMenu, deskSetup, followDesk, sceneMenu, stripColour } from '../lib/ui.js';

const MUTES_CSS = `
.wu { flex:1; min-height:0; overflow:auto; display:flex; flex-direction:column; }
.wu .sc-sec-h { margin:0; padding:8px 6px 4px; }
.wu-grid { flex:1 1 auto; display:grid; grid-template-columns:repeat(auto-fit, minmax(110px, 1fr)); grid-auto-rows:minmax(72px, 1fr); gap:2px; padding:0 2px 2px; }
.wu-btn { display:grid; grid-template-rows:auto 1fr auto; gap:4px; padding:7px 8px; border:0; border-left:4px solid var(--wm-c); background:var(--header-2); color:var(--text); text-align:left; cursor:pointer; touch-action:manipulation; user-select:none; -webkit-user-select:none; }
.wu-btn:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.wu-btn:disabled { opacity:.45; cursor:default; }
.wu-btn small { display:flex; justify-content:space-between; font:10px/1 var(--mono); color:var(--text-dim); }
.wu-btn b { align-self:center; font:700 15px/1.15 var(--sans); overflow:hidden; text-overflow:ellipsis; }
.wu-btn span.state { font:700 11px/1 var(--sans); letter-spacing:.06em; text-transform:uppercase; color:var(--text-dim); }
.wu-btn.on { background:var(--warn); color:var(--on-warn); }
.wu-btn.on small, .wu-btn.on span.state { color:var(--on-warn); }
`;

export function mount(container, ctx) {
  const { h, rafThrottle } = ctx.ui;
  const { t } = ctx;
  ctx.ui.injectCss('audio-ui', CSS);
  ctx.ui.injectCss('audio-mutes', MUTES_CSS);

  const createButton = (kind, n) => {
    const key = `audio/${kind}/${n}/mute`;
    const name = h('b');
    const level = h('span');
    const state = h('span', { class: 'state' });
    const el = h('button', { type: 'button', class: 'wu-btn', 'data-strip': `${kind}/${n}` }, h('small', {}, stripLabel(kind, n), level), name, state);
    el.addEventListener('click', () => writer.send(key, ctx.kv.get(key) !== true));
    const update = () => {
      const muted = ctx.kv.get(key);
      const db = ctx.kv.get(`audio/${kind}/${n}/fader`);
      name.textContent = ctx.kv.get(`audio/${kind}/${n}/name`) || '';
      level.textContent = kind === 'mgrp' ? '' : formatDb(db);
      state.textContent = muted === undefined ? '—' : muted ? t('strip.muted') : t('mutes.open');
      el.style.setProperty('--wm-c', kind === 'dca' ? stripColour(ctx, kind, n) : 'var(--border-strong)');
      el.classList.toggle('on', muted === true);
      el.setAttribute('aria-pressed', String(muted === true));
      el.disabled = !desk.usable || muted === undefined || writer.busy(key);
    };
    return { el, update };
  };
  let buttons = [];
  const section = (title, list) => (list.length ? [h('div', { class: 'sc-sec-h' }, title), h('div', { class: 'wu-grid' }, ...list.map((b) => b.el))] : []);
  const body = h('div', { class: 'wu' });
  const filled = (n) => ctx.kv.get(`audio/${VCA}/${n}/strips`)?.length > 0;
  /** The groups of the desk there is now, and the VCAs that have strips. */
  const build = () => {
    const [groups, dcas, vcas] = ['mgrp', 'dca', VCA].map((kind) => stripsOf(desk.about).filter(([k, n]) => k === kind && (k !== VCA || filled(n))).map(([, n]) => createButton(kind, n)));
    buttons = [...groups, ...dcas, ...vcas];
    body.replaceChildren(...section(t('mutes.groups'), groups), ...section(t('mutes.dcas'), dcas), ...section(t('mutes.vcas'), vcas));
  };

  const render = rafThrottle(() => {
    body.hidden = setup.shown;
    for (const b of buttons) b.update();
  });
  const writer = createWriter(ctx, render);
  const desk = followDesk(ctx, render, build);
  const setup = deskSetup(ctx, () => desk, render);
  container.append(h('div', { class: 'wg sc-view' }, desk.el, body, setup.el));

  ctx.header.addSpacer();
  sceneMenu(ctx, desk);
  deskMenu(ctx, setup.edit);

  for (const kind of ['mgrp', 'dca', VCA])
    ctx.kv.watch(`audio/${kind}/**`, (key) => {
      if (key.endsWith('/strips')) build();
      render();
    });
  render();
}
