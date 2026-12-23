/**
 * Monitor mix: one musician's own mix and nothing else. Which layer of which desk it is stands in the panel's state, so in the
 * address of the page a musician opens (`panel.html?panel=audio/mix&channel=<desk>&layer=<id>&kiosk=true`; the Mixer's layers menu
 * makes it).
 *
 * Only two kinds of things can be set here: the layer's strips' sends to its bus, and that bus's own level and mute. No solo,
 * because that is the engineer's headphones; no scenes, no other mix, no setting of the desk. What the engineer has linked stays where it is. A layer that has gone, or that no longer
 * feeds a bus, leaves the panel empty: it never falls back to faders of something else.
 */
export const icon = 'headphones'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { followLayers, isMonitor } from '../lib/layers.js';
import { hasStrip, sendOf, stripLabel } from '../lib/model.js';
import { createStrip, injectStripCss } from '../lib/strip.js';
import { createWriter, followDesk, stripColour, stripName, watchMeters } from '../lib/ui.js';

const MIX_CSS = `
.wx-body { flex:1; min-height:0; }
.wx-body:empty { display:none; }
.wx-head { flex:none; display:flex; align-items:baseline; gap:8px; padding:8px 10px; border-left:4px solid var(--wm-to); background:var(--header-2); }
.wx-head b { font:700 15px/1.2 var(--sans); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.wx-head small { font:11px/1 var(--mono); color:var(--text-dim); white-space:nowrap; }
`;

export function mount(container, ctx) {
  const { h, Empty, Btn } = ctx.ui;
  const { t } = ctx;
  injectStripCss(ctx);
  ctx.ui.injectCss('audio-mix', MIX_CSS);

  let mixes = null; // not read yet
  let view = null; // of the desk the mix is on: { desk, show(layer), dispose() }
  const names = new Map(); // desk → what it is called
  const body = h('div', { class: 'wx-body' });
  const note = h('div');
  container.append(h('div', { class: 'wg sc-view' }, body, note));

  const idOf = (layer) => `${layer.desk}/${layer.id}`;
  const select = ctx.header.addSelect({ title: t('mix.choose'), options: [], value: '', onChange: (id) => choose(mixes.find((l) => idOf(l) === id)) });
  const choose = (layer) => {
    ctx.state.set({ channel: layer?.desk ?? '', layer: layer?.id ?? '' });
    update();
  };
  const labelOf = (layer) => (new Set(mixes.map((l) => l.desk)).size > 1 ? `${layer.label} · ${names.get(layer.desk) ?? layer.desk}` : layer.label);

  function update() {
    if (!mixes) return;
    const { channel, layer: id } = ctx.state.get() ?? {};
    const layer = mixes.find((l) => l.desk === channel && l.id === id);
    select.setOptions([{ value: '', label: '—' }, ...mixes.map((l) => ({ value: idOf(l), label: labelOf(l) }))]);
    select.value = layer ? idOf(layer) : '';
    if (view && view.desk !== layer?.desk) {
      view.dispose();
      view = null;
    }
    if (layer) (view ??= openMix(ctx, body, layer.desk)).show(layer);
    const text = layer ? '' : id ? t('mix.gone') : mixes.length ? t('mix.choose') : t('mix.none');
    note.hidden = !text;
    note.replaceChildren(...(text ? [Empty(text)] : []), ...(id || !text ? [] : mixes.map((l) => Btn({ label: labelOf(l), onClick: () => choose(l) }))));
  }

  ctx.commands.context(() => ({ channel: ctx.state.get()?.channel }));
  ctx.kv.watch('channel/audio/*', (key, value) => {
    names.set(key.slice('channel/audio/'.length), value?.name);
    update();
  });
  followLayers(ctx, (list) => {
    mixes = list.filter(isMonitor);
    update();
  });
}

/** The faders of the mixes of one desk: `show(layer)` the one that is chosen, or what it has become. */
function openMix(host, body, deskId) {
  let show;
  const { dispose } = host.openView(body, (el, ctx) => {
    show = mixView(el, ctx, deskId);
  });
  return { desk: deskId, show, dispose };
}

function mixView(container, ctx, deskId) {
  const { h, Empty, rafThrottle } = ctx.ui;
  const { t } = ctx;
  let layer = null;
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
  const desk = followDesk(ctx, deskId, () => render(), () => build());
  const writer = createWriter(ctx, desk, () => views.forEach((v) => v.update()), { alone: true });
  container.append(h('div', { class: 'wg sc-view' }, desk.el, head, mixer, note));

  /** The strips, made again only when they are others: a fader somebody holds stays held while an unrelated layer changes. */
  function build() {
    if (!layer) return;
    name.textContent = layer.label;
    const there = hasStrip(desk.about, ...layer.to);
    const list = there ? layer.strips.filter(([kind, n]) => hasStrip(desk.about, kind, n) && sendOf(desk.about, kind, n, ...layer.to)?.includes('level')) : [];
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
    note.replaceChildren(...(to ? [] : [Empty(desk.about ? t('mix.noBus', { bus: stripLabel(...layer.to) }) : t('mix.waiting'))]));
    render();
  }

  function render() {
    head.hidden = mixer.hidden = !to;
    note.hidden = !!to;
    if (to) {
      where.textContent = stripName(desk, ...to);
      for (const el of [head, mixer]) el.style.setProperty('--wm-to', stripColour(desk, ...to));
    }
    for (const v of views) v.update();
  }

  const draw = rafThrottle(render);
  desk.watch('**', (param) => (to && param === `${to.join('/')}/name`) || views.some((v) => v.keys.includes(param)) ? draw() : undefined);
  watchMeters(ctx, desk, (levelsOf) => {
    for (const v of views) v.fader.meter(desk.online ? levelsOf(v.kind, v.n) : null);
  });
  render();
  return (next) => {
    layer = next;
    build();
  };
}
