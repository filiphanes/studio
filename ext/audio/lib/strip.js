/**
 * One channel strip: name, solo, pan, mute, fader with meters, level. The Mixer shows a bank of them, the Channel panel one.
 * What the desk does not have (a solo, a pan) is left out, its place kept so the faders stand in line.
 * It renders from KV and writes through the panel's writer; `update()` draws what KV holds now, `keys` are the desk's parameters it
 * shows, and the panel calls the first when one of the second changes.
 */
import { followHeld } from '@studio/held';
import { paramSlider } from '@studio/schema-form';
import { FADER_CSS, createFader } from './fader.js';
import { VCA, deskKey, has, sendOf, stripLabel } from './model.js';
import { CSS, levelButton, stateButton, stripColor, stripTitle } from './ui.js';
import { LINKS, vcasOf } from './vca.js';

const STRIP_CSS = `
.wm { flex:1; min-height:0; display:flex; gap:1px; background:var(--border); }
.wm-bank { flex:1; min-width:0; display:flex; background:var(--panel); overflow-x:auto; overscroll-behavior-x:contain; }
.wm-bank .wm-strip { border-right:1px solid var(--border); }
.wm-pinned { flex:0 0 84px; display:flex; margin-left:3px; }
.wm-pinned .wm-strip { max-width:none; }
.wm.sending .wm-bank .wf-cap { background:color-mix(in srgb, var(--wm-to) 55%, var(--header-2)); }
.wm-strip { --wf-bg:var(--panel); flex:1 0 72px; max-width:120px; display:flex; flex-direction:column; gap:1px; padding:0 3px 3px; background:var(--panel); min-height:0; }
.wm-strip.is-sel { --wf-bg:var(--select); background:var(--select); }
.wm-strip.none { opacity:.35; }
.wm-name { display:flex; flex-direction:column; justify-content:center; gap:3px; height:44px; margin:0 -3px; padding:4px 2px 0; border:0; border-top:4px solid var(--wm-c); background:transparent; color:var(--text); cursor:pointer; overflow:hidden; }
div.wm-name { cursor:default; text-align:center; }
.wm-name:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.wm-name b { font:700 12px/1.1 var(--sans); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:100%; }
.wm-name small { min-height:9.5px; font:9.5px/1 var(--mono); color:var(--text-faint); white-space:nowrap; }
.wm-name small i { margin-left:4px; font-style:normal; color:var(--text-dim); }
.wm-name small i.linked { color:var(--text); }
.wm-name small i.held { color:var(--warn); }
.wm-name small svg { display:inline-block; margin-right:1px; vertical-align:-1px; }
.wm-pan { height:22px; }
.wm-pan .sf-slider { --cell-h:22px; }
.wm-strip .wg-mute { height:38px; }
.wm-picks { display:grid; grid-template-columns:repeat(auto-fill, minmax(92px, 1fr)); gap:2px; }
.wm-pick { position:relative; min-height:44px; padding:4px 6px; border:0; border-left:4px solid var(--wm-c); background:var(--header-2); color:var(--text); text-align:left; cursor:pointer; overflow:hidden; }
.wm-pick:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.wm-pick b { display:block; font:700 12px/1.2 var(--sans); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.wm-pick small { font:9.5px/1 var(--mono); color:var(--text-dim); }
.wm-pick.on { background:var(--accent-fill); }
.wm-pick i { position:absolute; right:5px; bottom:5px; font:700 11px/1 var(--mono); font-style:normal; }
.wg-db { height:26px; border:0; background:var(--bg-deep); color:var(--text); font:600 12px/1 var(--mono); font-variant-numeric:tabular-nums; cursor:pointer; }
.wg-db:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.wg-db:disabled { color:var(--text-dim); cursor:default; }
`;

export const injectStripCss = (ctx) => ctx.ui.injectCss('audio-kit', CSS + FADER_CSS + STRIP_CSS);

/**
 * One strip of `view` ({ ctx, desk, writer }). `send` ([kind, n]): its fader and button are its send to that bus or matrix. `own`: a
 * musician's, so only level and mute; solo and pan are the engineer's, and nothing is selected. `onVca(n)` runs when the name of a
 * VCA is pressed, which has nothing to select but its members.
 */
export function createStrip({ ctx, desk, writer, onVca = () => {} }, kind, n, send = null, { own = false } = {}) {
  const { h, iconEl } = ctx.ui;
  const { t } = ctx;
  const { get } = desk;
  const isVca = kind === VCA;
  /** The VCAs the strip is in, or of a send those that link it; not a musician's, whose moves follow no link. */
  const count = isVca || own ? 0 : (desk.about?.strips[VCA]?.count ?? 0);
  const base = `${kind}/${n}`;
  const at = send ? `${base}/send/${send.join('/')}` : base;
  const level = send ? `${at}/level` : `${at}/fader`;
  const mute = send ? `${at}/on` : `${at}/mute`;
  const way = send && sendOf(desk.about, kind, n, ...send);
  const reachable = send ? !!way?.includes('level') : has(desk.about, kind, 'fader');
  const code = stripLabel(kind, n);

  const name = h('b');
  const small = h('span'); // the code under a name; a strip without one is already called by it
  const marks = h('span');
  let marked = '';
  const head = h(own ? 'div' : 'button', { ...(!own && { type: 'button', title: t(isVca ? 'vca.edit' : 'mixer.select') }), class: 'wm-name' }, name, h('small', {}, small, marks));
  if (!own) head.addEventListener('click', () => (isVca ? onVca(n) : ctx.selection.set({ kind: 'audio.strip', channel: desk.id, id: base })));
  const solo = h('button', { type: 'button', class: 'wg-solo', title: t('strip.solo'), 'aria-label': `${code} ${t('strip.solo')}` }, t('strip.solo'));
  solo.addEventListener('click', () => writer.send(`${base}/solo`, get(`${base}/solo`) !== true));
  const labels = send ? { on: t('send.on'), off: t('send.off') } : { on: t('strip.muted'), off: t('strip.on'), by: t(desk.about?.strips[kind]?.silencedBy === 'layer' ? 'strip.layerOff' : 'strip.mutedBy') };
  const button = stateButton(ctx, { labels, title: send ? t('send.title') : t('strip.mute.title'), tone: send ? 'send' : '', onPress: (on) => writer.send(mute, on) });
  const fader = createFader({ label: send ? t('send.fader', { strip: code }) : t('strip.fader', { strip: code }), meterTitles: [t('meter.in'), t('meter.out')], onInput: (db) => (writer.send(level, db), readout.set(db)), onHeld: () => update() });
  const readout = levelButton(ctx, { title: t('strip.level', { strip: code }), onLevel: (db) => writer.send(level, db) });
  const el = h('div', { class: 'wm-strip', 'data-strip': base }, head, own ? null : solo, button.el, fader.el, readout.el);
  // A level or a mute that goes back when what holds it is over: a mark, and what to do about it. The musician's own page has none.
  const held = own ? null : followHeld(ctx);
  const heldKeys = [level, mute].map((param) => deskKey(desk.id, param));
  if (held) {
    held.on(() => update(), el);
    ctx.ui.contextMenu(el, () => heldKeys.map((key) => held.menu(key)).find((items) => items.length) ?? []);
  }
  const pan = has(desk.about, kind, 'pan') && !send && !own ? panBar({ ctx, desk, writer }, base, code) : null;
  if (pan) solo.after(pan.el);
  if (!has(desk.about, kind, 'solo')) solo.style.visibility = 'hidden';
  if (send && !way?.includes('on')) button.el.style.visibility = 'hidden';

  function update() {
    const usable = desk.usable && reachable;
    const title = isVca && !get(`${base}/strips`)?.length ? t('vca.choose') : stripTitle(desk, kind, n);
    const groups = vcasOf(get, count).filter((v) => v.strips.includes(base) && (!send || v.linkSends)).map((v) => ({ n: v.n, linked: send ? v.linkSends : v.link }));
    const holds = held ? heldKeys.map((key) => held.title(key)).find(Boolean) : '';
    if (JSON.stringify([groups, holds]) !== marked) {
      marked = JSON.stringify([groups, holds]);
      marks.replaceChildren(...(holds ? [h('i', { class: 'held', title: holds }, iconEl('undo', { size: 9 }))] : []), ...groups.map((v) => h('i', { class: v.linked ? 'linked' : '', title: t(v.linked ? 'vca.linkedIn' : 'vca.in', { vca: stripTitle(desk, VCA, v.n) }) }, v.linked ? iconEl('link', { size: 9 }) : null, `V${v.n}`)));
    }
    if (name.textContent !== title) {
      name.textContent = title;
      small.textContent = title === code ? '' : code;
    }
    el.style.setProperty('--wm-c', stripColor(desk, kind, n));
    el.classList.toggle('none', !reachable);
    el.classList.toggle('is-sel', ctx.selection.is(ctx.selection.get('audio'), 'audio.strip', desk.id, base));
    const on = get(`${base}/solo`) === true;
    solo.classList.toggle('on', on);
    solo.setAttribute('aria-pressed', String(on));
    solo.disabled = !usable;
    button.set({ on: get(mute) === true, by: !send && get(`${base}/silenced`) === true, disabled: !usable || get(mute) === undefined || writer.busy(mute) });
    fader.enable(usable && get(level) !== undefined);
    if (!desk.online) fader.meter(null); // the last level of a desk that is gone is no signal
    if (!fader.held && !writer.busy(level)) {
      const db = reachable ? (get(level) ?? null) : null;
      fader.set(db);
      readout.set(db, !usable);
    }
    pan?.update(usable);
  }
  return { el, kind, n, fader, update, keys: [level, mute, ...['solo', 'silenced', 'pan', 'name', 'color', ...(isVca ? ['strips'] : [])].map((leaf) => `${base}/${leaf}`), ...vcasOf(get, count).flatMap((v) => ['strips', ...LINKS].map((leaf) => `${VCA}/${v.n}/${leaf}`))] };
}

/** A strip's pan, dragged from where it stands (a double-click centres it). */
function panBar({ ctx, desk, writer }, base, code) {
  const { t } = ctx;
  const param = `${base}/pan`;
  const slider = paramSlider({ min: -100, max: 100, step: 1, defaultValue: 0, label: `${code} ${t('strip.pan')}`, formatValue: (v) => (Math.round(v) === 0 ? 'C' : `${v < 0 ? 'L' : 'R'}${Math.abs(Math.round(v))}`), onChange: (v) => writer.send(param, v) });
  const el = ctx.ui.h('div', { class: 'wm-pan', title: t('strip.pan') }, slider.el);
  let shown = null;
  return {
    el,
    update(usable) {
      slider.input.disabled = !usable;
      if (writer.busy(param) || desk.get(param) === shown) return;
      shown = desk.get(param);
      slider.set(shown ?? null);
    },
  };
}
