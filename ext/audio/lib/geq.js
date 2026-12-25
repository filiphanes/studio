/**
 * A graphic equaliser: a fader per band, wherever the definitions have parameters named by a frequency (`geq/1000`,
 * `par/a/geq/31`). Like the mixer's faders, a band moves only with the finger that holds it, from where it stands: a touch
 * changes nothing, and any number of bands are held at once.
 */
import { formatDb } from './model.js';

export const GEQ_CSS = `
.wz { padding:0 6px 4px; }
.wz-bands { position:relative; display:flex; height:230px; overflow-x:auto; background:var(--bg-deep); border:1px solid var(--border); }
.wz-band { position:relative; flex:1 0 26px; display:flex; flex-direction:column; touch-action:pan-x; cursor:ns-resize; user-select:none; -webkit-user-select:none; border-right:1px solid var(--panel); }
.wz-band.is-sel { background:var(--header-2); }
.wz-travel { position:relative; flex:1; margin:9px 0; }
.wz-travel::before { content:''; position:absolute; left:0; right:0; bottom:calc(var(--z) * 100%); height:1px; background:var(--border-strong); }
.wz-travel > i { position:absolute; left:30%; right:30%; bottom:calc(min(var(--p), var(--z)) * 100%); height:calc(max(var(--p) - var(--z), var(--z) - var(--p)) * 100%); background:var(--accent); }
.wz-travel > b { position:absolute; left:2px; right:2px; height:16px; bottom:calc(var(--p) * 100% - 8px); background:var(--header-2); border:1px solid var(--border-strong); }
.wz-travel > b::after { content:''; position:absolute; left:0; right:0; top:50%; height:2px; margin-top:-1px; background:var(--text); }
.wz-band.held .wz-travel > b { background:var(--border-strong); }
.wz-band small { flex:none; padding-bottom:3px; text-align:center; font:9px/1 var(--mono); color:var(--text-faint); pointer-events:none; }
.wz-band.is-sel small { color:var(--text); }
.wz-band input { position:absolute; inset:0; width:100%; height:100%; margin:0; opacity:0; pointer-events:none; }
.wz-band:has(:focus-visible) .wz-travel > b { outline:2px solid var(--accent); outline-offset:1px; }
.wz.off .wz-band { cursor:default; }
.wz.off .wz-travel, .wz.bypassed .wz-travel > i, .wz-band.unknown .wz-travel { opacity:.4; }
.wz-foot { display:flex; flex-wrap:wrap; align-items:center; gap:4px; min-height:40px; }
.wz-foot output { min-width:130px; font:600 12px/1 var(--mono); }
.wz-foot .sc-btn { min-height:32px; }
`;

const SLACK_PX = 4;
const APPLY_TIMEOUT_MS = 20_000;

/** The bands under `prefix` (`geq/`), low to high: [{ leaf, hz }]. */
export const geqBands = (def, prefix) =>
  Object.keys(def ?? {})
    .filter((leaf) => leaf.startsWith(prefix) && /^\d+$/.test(leaf.slice(prefix.length)))
    .map((leaf) => ({ leaf, hz: Number(leaf.slice(prefix.length)) }))
    .sort((a, b) => a.hz - b.hz);

/** 1250 as the desks write it: `1k25`. */
export const shortHz = (hz) => (hz < 1000 ? String(hz) : String(hz / 1000).replace(/^(\d+)\.?/, '$1k'));

/**
 * `active()`: whether the desk passes the sound through it now; `behind({ low, high })`: the spectrum to draw behind bands that reach that far (lib/spectrum.js), or null.
 * → { el, leaves, update(), dispose() } or null without bands.
 */
export function graphicEq(ctx, unit, prefix, { active = () => true, behind = () => null } = {}) {
  const { h, Btn, confirmable } = ctx.ui;
  const { t } = ctx;
  const { def } = unit;
  const bands = geqBands(def, prefix);
  if (!bands.length) return null;
  const live = new Map(); // leaf → the value on its way, so the band follows the finger and not the network
  const value = (leaf) => live.get(leaf) ?? unit.get(leaf);
  let chosen = bands.find(({ hz }) => hz >= 1000) ?? bands[0];
  let before = null; // what the bands held before they were all set to zero
  let busy = false;

  const move = ({ leaf }, db) => {
    const { minimum, maximum } = def[leaf];
    const next = Math.round(Math.min(maximum, Math.max(minimum, db)) * 10) / 10;
    if (next === value(leaf)) return;
    live.set(leaf, next);
    before = null;
    unit.send(leaf, next);
    update();
  };
  const choose = (band) => {
    chosen = band;
    update();
  };

  const columns = bands.map((band) => {
    const { minimum, maximum } = def[band.leaf];
    const span = maximum - minimum;
    const step = def[band.leaf]['x-ui']?.step ?? 0.5;
    const keys = h('input', { type: 'range', min: minimum, max: maximum, step: 'any', 'aria-orientation': 'vertical', 'aria-label': t('geq.band', { hz: shortHz(band.hz) }) });
    const travel = h('div', { class: 'wz-travel' }, h('i'), h('b'));
    const el = h('div', { class: 'wz-band', 'data-hz': band.hz }, keys, travel, h('small', {}, shortHz(band.hz)));
    travel.style.setProperty('--z', ((Math.min(maximum, Math.max(minimum, 0)) - minimum) / span).toFixed(4));
    let hold = null; // { pointerId, y, db, moved }
    const letGo = () => {
      hold = null;
      el.classList.remove('held');
    };
    keys.addEventListener('focus', () => choose(band));
    keys.addEventListener('input', () => update()); // only its keys below move a band
    el.addEventListener('pointerdown', (e) => {
      if (hold || e.button !== 0 || !unit.usable || value(band.leaf) === undefined) return;
      e.preventDefault();
      keys.focus({ preventScroll: true, focusVisible: false });
      el.setPointerCapture(e.pointerId);
      hold = { pointerId: e.pointerId, y: e.clientY, db: value(band.leaf), moved: false };
      el.classList.add('held');
      choose(band);
    });
    el.addEventListener('pointermove', (e) => {
      if (e.pointerId !== hold?.pointerId) return;
      const dy = hold.y - e.clientY;
      if (!hold.moved && Math.abs(dy) < SLACK_PX) return;
      hold.y = e.clientY;
      if (!hold.moved) return void (hold.moved = true);
      if (!unit.usable) return letGo();
      hold.db = Math.min(maximum, Math.max(minimum, hold.db + (dy / travel.clientHeight) * span * (e.shiftKey ? 0.1 : 1)));
      move(band, Math.round(hold.db / step) * step);
    });
    for (const end of ['pointerup', 'pointercancel', 'lostpointercapture']) el.addEventListener(end, (e) => e.pointerId === hold?.pointerId && letGo());
    keys.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const beside = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      const by = { ArrowUp: 1, ArrowDown: -1, PageUp: 6, PageDown: -6 }[e.key];
      if (beside || by || e.key === 'Home' || e.key === 'End') e.preventDefault(); // the input's own steps, and its jumps to a limit
      if (beside) columns[bands.indexOf(band) + beside]?.keys.focus();
      if (by && unit.usable && !hold && value(band.leaf) !== undefined) move(band, value(band.leaf) + by * step);
    });
    return { band, el, keys, travel, minimum, span };
  });

  // The bands are even steps, half of one on either side: there the spectrum's frequencies stand under theirs.
  const half = (bands.at(-1).hz / bands[0].hz) ** (0.5 / Math.max(1, bands.length - 1));
  const layer = bands.length > 1 ? behind({ low: bands[0].hz / half, high: bands.at(-1).hz * half }) : null;
  if (layer) layer.el.style.width = `max(100%, ${bands.length * 26}px)`; // as wide as the bands, which scroll

  const readout = h('output');
  const zero = Btn({ label: '0 dB', title: t('geq.zero'), onClick: () => move(chosen, 0) });
  const flat = confirmable(h('button', { type: 'button', class: 'sc-btn', 'data-flat': '' }, t('geq.flat')), { onConfirm: () => apply(Object.fromEntries(bands.map(({ leaf }) => [leaf, 0])), true) });
  const back = confirmable(h('button', { type: 'button', class: 'sc-btn', 'data-back': '' }, t('geq.back')), { onConfirm: () => apply(before, false) });
  const el = h('div', { class: 'wz' }, h('div', { class: 'wz-bands', role: 'group', 'aria-label': t('geq.bands') }, layer?.el, ...columns.map((c) => c.el)), h('div', { class: 'wz-foot' }, readout, zero, h('span', { class: 'sc-grow' }), layer?.button, back, flat));

  /** All bands in one request, which answers with what they held. */
  async function apply(values, keep) {
    if (busy || !values) return;
    busy = true;
    update();
    const held = Object.fromEntries(bands.map(({ leaf }) => [leaf, unit.get(leaf)]).filter(([, db]) => db !== undefined));
    try {
      const { refused } = await ctx.bus.request(unit.desk.key('@apply'), { strip: unit.at.join('/'), values }, { timeout: APPLY_TIMEOUT_MS });
      if (refused.length) ctx.toast(t('refused', { error: refused.join(', ') }), 'error');
      before = keep ? held : null;
    } catch (err) {
      ctx.toast(t('refused', { error: err.message }), 'error');
    }
    busy = false;
    update();
  }

  function update() {
    for (const leaf of live.keys()) if (!unit.busy(leaf)) live.delete(leaf);
    el.classList.toggle('off', !unit.usable);
    el.classList.toggle('bypassed', !active());
    for (const { band, el: column, keys, travel, minimum, span } of columns) {
      const db = value(band.leaf);
      column.classList.toggle('unknown', db === undefined);
      column.classList.toggle('is-sel', band === chosen);
      travel.style.setProperty('--p', (((db ?? 0) - minimum) / span).toFixed(4));
      keys.value = db ?? 0;
      keys.disabled = !unit.usable;
      keys.setAttribute('aria-valuetext', `${formatDb(db)} dB`);
    }
    const text = `${shortHz(chosen.hz)} Hz ${formatDb(value(chosen.leaf))} dB`.replace(/k(\d*) Hz/, (_, rest) => `${rest ? `.${rest}` : ''} kHz`);
    if (readout.textContent !== text) readout.textContent = text;
    zero.disabled = !unit.usable || !value(chosen.leaf);
    flat.disabled = !unit.usable || busy || bands.every(({ leaf }) => !value(leaf));
    back.hidden = !before;
    back.disabled = !unit.usable || busy;
  }
  update();
  return { el, leaves: bands.map(({ leaf }) => leaf), update, dispose: () => layer?.dispose() };
}
