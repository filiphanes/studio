/**
 * Monitor mix: one musician's own mix and nothing else. Which layer it is stands in the panel's state (`layer`), so in the
 * address of the page a musician opens (`panel.html?panel=audio/mix&layer=<id>&kiosk=true`; the Mixer's layers menu makes it).
 *
 * Only two kinds of things can be set here: the layer's strips' sends to its bus, and that bus's own level and mute. No solo,
 * because that is the engineer's headphones; no scenes, no other mix, no other desk. What the engineer has linked stays where it is. A layer that has gone, or that no longer
 * feeds a bus, leaves the panel empty: it never falls back to faders of something else.
 */
export const icon = 'headphones'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { followLayers, isMonitor } from '../lib/layers.js';
import { sendOf, stripLabel } from '../lib/model.js';
import { createStrip, injectStripCss } from '../lib/strip.js';
import { createWriter, followDesk, stripColour, stripTitle, watchMeters } from '../lib/ui.js';

const MIX_CSS = `
.wx-head { flex:none; display:flex; align-items:baseline; gap:8px; padding:8px 10px; border-left:4px solid var(--wm-to); background:var(--header-2); }
.wx-head b { font:700 15px/1.2 var(--sans); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.wx-head small { font:11px/1 var(--mono); color:var(--text-dim); white-space:nowrap; }
`;

export function mount(container, ctx) {
  const { h, Empty, rafThrottle } = ctx.ui;
  const { t } = ctx;
  injectStripCss(ctx);
  ctx.ui.injectCss('audio-mix', MIX_CSS);

  let layers = null; // not read yet
  let shown = ''; // what the strips were made for
  let to = null;
  let views = [];
  const name = h('b');
  const where = h('small');
  const head = h('div', { class: 'wx-head' }, name, where);
  const strips = h('div', { class: 'wm-bank' });
  const pinned = h('div', { class: 'wm-pinned' });
  const mixer = h('div', { class: 'wm sending' }, strips, pinned);
  const note = h('div');
  const desk = followDesk(ctx, () => render(), () => build());
  container.append(h('div', { class: 'wg sc-view' }, desk.el, head, mixer, note));

  const select = ctx.header.addSelect({ title: t('mix.choose'), options: [], value: '', onChange: (id) => choose(id) });
  const choose = (id) => {
    ctx.state.set({ layer: id });
    build();
  };
  const writer = createWriter(ctx, () => views.forEach((v) => v.update()), { alone: true });

  /** The strips, made again only when they are others: a fader somebody holds stays held while an unrelated layer changes. */
  function build() {
    if (!layers) return;
    const mixes = layers.filter(isMonitor);
    const id = ctx.state.get()?.layer;
    const layer = mixes.find((l) => l.id === id);
    select.setOptions([{ value: '', label: '—' }, ...mixes.map((l) => ({ value: l.id, label: l.label }))]);
    select.value = layer?.id ?? '';
    name.textContent = layer?.label ?? '';
    const there = layer && layer.to[1] <= (desk.about?.strips.bus?.count ?? 0);
    const list = there ? layer.strips.filter(([kind, n]) => n <= (desk.about.strips[kind]?.count ?? 0) && sendOf(desk.about, kind, n, ...layer.to)?.includes('level')) : [];
    const next = JSON.stringify([there && layer.to, list, desk.about]);
    if (next !== shown) {
      for (const v of views) v.fader.release();
      shown = next;
      to = there ? layer.to : null;
      const view = { ctx, desk, writer };
      const sends = list.map(([kind, n]) => createStrip(view, kind, n, to, { own: true }));
      const master = to ? [createStrip(view, ...to, null, { own: true })] : [];
      views = [...sends, ...master];
      strips.replaceChildren(...(sends.length ? sends.map((v) => v.el) : [Empty(t('mix.empty'))]));
      pinned.replaceChildren(...master.map((v) => v.el));
    }
    const text = to ? '' : id && !layer ? t('mix.gone') : id && desk.about ? t('mix.noBus', { bus: stripLabel(...layer.to) }) : id ? t('mix.waiting') : mixes.length ? t('mix.choose') : t('mix.none');
    note.replaceChildren(...(text ? [Empty(text)] : []), ...(id || !text ? [] : mixes.map((l) => ctx.ui.Btn({ label: l.label, onClick: () => choose(l.id) }))));
    render();
  }

  function render() {
    head.hidden = mixer.hidden = !to;
    note.hidden = !!to;
    if (to) {
      where.textContent = `${stripLabel(...to)} · ${stripTitle(ctx, ...to)}`;
      for (const el of [head, mixer]) el.style.setProperty('--wm-to', stripColour(ctx, ...to));
    }
    for (const v of views) v.update();
  }

  followLayers(ctx, (list) => {
    layers = list;
    build();
  });
  const draw = rafThrottle(render);
  ctx.kv.watch('audio/**', (key) => (to && key === `audio/${to.join('/')}/name`) || views.some((v) => v.keys.includes(key)) ? draw() : undefined);
  watchMeters(ctx, desk, (levelsOf) => {
    for (const v of views) v.fader.meter(desk.online ? levelsOf(v.kind, v.n) : null);
  });
  render();
}
