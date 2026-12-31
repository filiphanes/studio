/**
 * Playout Audio panel: the master strip on top and one vertical channel strip (a mixer column) per layer.
 *
 * State is the audio contract: `playout/<c>/master`, `playout/<c>/masterMute`, `playout/<c>/masterProcessor`, and
 * `playout/<c>/layer/<n>/volume|mute|gate|comp|eq`. Every control writes its key; the faders write latest-wins, so
 * nothing here is a local mirror. Meters come from the bus stream `playout/<c>/@meter` (four bytes per element:
 * the layers of `meteredLayers`, then the master) and the loudness readout from `playout/<c>/@loudness` (JSON at 2 Hz). Layers are the
 * union of the keys under `playout/<c>/layer/**` (a layer exists while any of its keys does) and
 * `playout/<c>/live/layers` (what the backend reports as listed), so a strip is usable before its layer is on
 * air and a take never hides it.
 *
 * A strip or the master is selected by clicking it (../selection.js): the Inspector shows the layer's gate,
 * compressor and EQ records, or the master processor, while the panel keeps the faders and meters the operator
 * works with all service. The processor enable toggle stays in the header (channel, processor).
 */
export const icon = 'volume'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { DB_FLOOR, dbToFader, faderToDb, formatDb, METER_FLOOR_DB, meteredLayers, parseMeterFrame } from '../audio.js';
import { defaultsFor } from '@studio/schema-registry';
import { schemaFor } from '@studio/schemas';
import { playoutSelection } from '../selection.js';
import { followHeld } from '@studio/held';
import { isObj, clamp } from '@studio/util';

const LAYER_KEY = /^playout\/([^\/]+)\/layer\/([1-9][0-9]{0,8})\/(.+)$/;
const CSS = `
.ap { position:relative; container-type:size; }
.ap.offline .ap-body { opacity:.65; }
.ap-body { flex:1; min-height:0; display:flex; flex-direction:column; }

.ap-master { flex:none; display:grid; grid-template-columns:minmax(82px, 1fr) 62px minmax(250px, 1.6fr); gap:1px;
  padding:4px; background:var(--panel-2); border-bottom:1px solid var(--border); min-height:0; cursor:pointer; }
.ap-master.is-sel { background:var(--select); }
.ap-master-id { position:relative; display:flex; flex-direction:column; justify-content:center; gap:3px; padding:0 6px; min-width:0; }
.ap-master-name { font:800 11px/1 var(--sans); letter-spacing:.14em; text-transform:uppercase; color:var(--text); }
.ap-master-db { font:600 12px/1 var(--mono); color:var(--text-dim); font-variant-numeric:tabular-nums; white-space:nowrap; }
.ap-master-faders { display:flex; align-items:stretch; justify-content:center; gap:4px; height:94px; min-height:0; }
.ap-master-faders sc-fader { width:48px; height:100%; min-height:0; }
.ap-master-faders sc-meter { height:100%; min-height:0; }
.ap-master-side { display:flex; flex-direction:row; flex-wrap:wrap; gap:1px; min-width:0; }
.ap-loud { flex:1 1 260px; background:var(--panel); border:1px solid var(--border); padding:4px 6px; min-width:0; }
.ap-loud-head { display:flex; align-items:baseline; justify-content:space-between; gap:6px; min-width:0; }
.ap-loud-title { font:700 9.5px/1 var(--sans); letter-spacing:.1em; text-transform:uppercase; color:var(--text-faint); white-space:nowrap; }
.ap-unit { font:600 9px/1 var(--mono); color:var(--text-faint); white-space:nowrap; }
.ap-loud-grid { display:grid; grid-template-columns:repeat(3, minmax(0, 1fr)); gap:1px; margin-top:3px; }
.ap-loud-cell { display:flex; flex-direction:column; gap:2px; padding:3px 4px; background:var(--panel-2); min-width:0; }
.ap-loud-k { font:600 9px/1 var(--sans); letter-spacing:.08em; color:var(--text-faint); }
.ap-loud-v { font:700 13px/1 var(--mono); color:var(--text); font-variant-numeric:tabular-nums; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.ap-loud-cell.silent .ap-loud-v { color:var(--text-faint); }

/* Layer strips are mixer columns side by side (top layer on the left), each a vertical fader and meter
   over the strip's full height; a channel with many layers scrolls sideways. */
.ap-scroll { display:flex; flex-direction:column; overflow:auto; }
.ap-rows { flex:1 0 auto; display:flex; flex-direction:row; align-items:stretch; gap:1px; min-height:210px; padding:1px; }
.ap-rows:empty { display:none; }
.ap-row { position:relative; flex:none; display:flex; flex-direction:column; align-items:stretch; width:76px; min-height:0;
  background:var(--panel); border:1px solid var(--border); border-radius:0; cursor:pointer; }
.ap-row.is-sel { background:var(--select); }
.ap-row:focus-visible, .ap-master:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
/* On air is the red bar and tint; the selected strip keeps its blue tint under the tally tint. */
.ap-row.is-live { background:color-mix(in srgb, var(--tally) 12%, var(--panel)); }
.ap-row.is-live.is-sel { background:color-mix(in srgb, var(--tally) 12%, var(--select)); }
.ap-row::before { content:''; position:absolute; left:0; right:0; top:0; height:3px; background:transparent; pointer-events:none; }
.ap-row.is-live::before { background:var(--tally); }
.ap-z { flex:none; display:flex; align-items:center; justify-content:center; height:22px; background:var(--panel-2); border-bottom:1px solid var(--border);
  font:700 12px/1 var(--mono); color:var(--text-dim); font-variant-numeric:tabular-nums; }
.ap-main { flex:none; padding:4px 4px 2px; min-width:0; text-align:center; }
.ap-label { display:block; min-height:1.2em; font:700 11.5px/1.2 var(--sans); color:var(--text); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.ap-fader { flex:1; display:flex; align-items:stretch; justify-content:center; gap:4px; min-height:0; padding:2px 0 4px; }
.ap-row sc-fader { width:44px; height:100%; min-height:0; }
.ap-row sc-meter { height:auto; min-height:0; margin:8px 0; } /* level with the fader track (its 8px end padding) */
.ap-db { flex:none; padding:3px 2px 5px; text-align:center; font:600 10.5px/1 var(--mono); color:var(--text-dim); font-variant-numeric:tabular-nums; white-space:nowrap; }
.ap-mute { min-height:30px; padding:0 6px; }
.ap-row .ap-mute { margin:0 4px 2px; }
.ap-master .ap-mute { align-self:flex-start; min-width:76px; }
.ap-mute.on { background:var(--warn); color:var(--on-warn); border-color:var(--warn); }
.ap-empty[hidden] { display:none; }
/* The dB readout lives beside each strip; the fader's own percentage readout would say the same thing twice. */
.ap sc-fader::part(readout) { display:none; }
@container (max-width: 620px) {
  .ap-master { grid-template-columns:minmax(70px, 1fr) 58px; }
  .ap-master-side { grid-column:1 / -1; }
  .ap-loud { flex:1 1 210px; }
}
@container (max-height: 430px) {
  .ap-master-faders { height:66px; }
}
`;


/** Loudness is in LUFS/dBTP; the contract's floor is −200 and must be shown as the number, not NaN. */
const fmtLoud = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  if (n <= DB_FLOOR) return '-200';
  return `${n > 0 ? '+' : ''}${n.toFixed(1)}`;
};
/** A meter dBFS value (byte scale −60..0) as <sc-meter>'s 0..1. */
const meterNorm = (db) => (Number.isFinite(db) ? clamp((db - METER_FLOOR_DB) / -METER_FLOOR_DB) : 0);

export function mount(container, ctx) {
  const { clearSelection, isSelected, selectLayer, selectMaster, selection } = playoutSelection(ctx); // the layout's selection
  const { h, rafThrottle, Banner, Empty } = ctx.ui;
  const { t } = ctx;
  const saved = ctx.state.get() ?? {};
  let channel = typeof saved.channel === 'string' && saved.channel ? saved.channel : null;
  const layers = new Map(); // layer number → Map(prop → value)
  const liveLayers = new Set(); // `playout/<c>/live/layers`: the layers the backend lists
  const rows = new Map(); // layer number → the row's live references
  let lastSig = '';
  let meter = null; // the last parsed `playout/<c>/@meter` frame
  let loudness = null;
  let offs = []; // watches and subscriptions of the selected channel

  const keyOf = (n, prop) => `playout/${channel}/layer/${n}/${prop}`;
  const masterKey = () => `playout/${channel}/master`;
  const masterMuteKey = () => `playout/${channel}/masterMute`;
  const processorKey = () => `playout/${channel}/masterProcessor`;
  const write = (key, value, opts = {}) => ctx.kv.write(key, value, { message: t('audio.writeError'), ...opts });
  const currentProcessor = () => {
    const rec = ctx.kv.get(processorKey());
    return isObj(rec) ? rec : null;
  };
  const writeProcessor = (patch) => {
    // A channel switch subscribes to the record and replays it, but a toggle click can race that replay. When
    // the cache has no record yet, read it from the KV so a merge never drops the channel's preset/gain.
    const defaults = () => {
      const hit = schemaFor(processorKey());
      return hit ? defaultsFor(hit.schema, hit.root) ?? {} : {};
    };
    const merge = (base) => write(processorKey(), { ...(isObj(base) ? base : defaults()), ...patch });
    const base = ctx.kv.get(processorKey());
    return isObj(base) ? merge(base) : ctx.kv.fetch(processorKey()).then(merge, () => ctx.toast(t('audio.writeError'), 'error'));
  };

  /** A mute button: `keyOf()` is the key it shows and turns. It is the sound's alone, so it selects nothing. */
  function muteButton(keyOf, name) {
    const el = h('button', { type: 'button', class: 'sc-btn ap-mute', 'data-audio-mute': '' });
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      if (channel) write(keyOf(), ctx.kv.get(keyOf()) !== true);
    });
    return {
      el,
      update() {
        const on = !!channel && ctx.kv.get(keyOf()) === true;
        el.classList.toggle('on', on);
        el.setAttribute('aria-pressed', String(on));
        el.setAttribute('aria-label', `${name()} · ${t('audio.mute')}`);
        el.textContent = on ? t('audio.muted') : t('audio.mute');
      },
    };
  }

  // ── master strip (top) ──
  const masterFader = h('sc-fader', { format: 'pct', wheel: '', default: '0.8333', 'data-master-fader': '', title: t('schemas.master'), 'aria-label': t('schemas.master') });
  const masterMeter = h('sc-meter', { 'data-master-meter': '', title: t('audio.meter'), 'aria-label': t('audio.meter') });
  const masterDb = h('span', { class: 'ap-master-db' });
  const masterMute = muteButton(masterMuteKey, () => t('audio.master'));
  const held = followHeld(ctx);
  const masterHeld = held.badge(() => [masterKey(), masterMuteKey()]);
  const loud = {};
  const loudCell = (kind, short, titleKey) => {
    const value = h('b', { class: 'ap-loud-v', 'data-loud': kind });
    const cell = h('div', { class: 'ap-loud-cell', title: `${t(titleKey)}` }, h('span', { class: 'ap-loud-k' }, short), value);
    loud[kind] = { cell, value };
    return cell;
  };
  const masterStrip = h(
    'section',
    { class: 'ap-master', 'data-audio-master': '', tabindex: '0', 'aria-label': t('audio.master') },
    h('div', { class: 'ap-master-id' }, h('span', { class: 'ap-master-name' }, t('audio.master')), masterDb, masterMute.el, masterHeld.el),
    h('div', { class: 'ap-master-faders' }, masterFader, masterMeter),
    h(
      'div',
      { class: 'ap-master-side' },
      h(
        'div',
        { class: 'ap-loud' },
        h('div', { class: 'ap-loud-head' }, h('span', { class: 'ap-loud-title' }, t('audio.loudness')), h('span', { class: 'ap-unit' }, 'LUFS · dBTP')),
        h(
          'div',
          { class: 'ap-loud-grid' },
          loudCell('momentary', t('audio.momentaryShort'), 'schemas.loudness.momentary'),
          loudCell('integrated', t('audio.integratedShort'), 'schemas.loudness.integrated'),
          loudCell('truePeak', t('audio.truePeakShort'), 'schemas.loudness.truePeak'),
        ),
      ),
    ),
  );
  const pickMaster = () => {
    if (channel && !isSelected(selection.get(), 'master', channel)) selectMaster(channel);
  };
  masterStrip.addEventListener('click', pickMaster);
  masterStrip.addEventListener('keydown', (e) => {
    if (e.target !== masterStrip || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    pickMaster();
  });

  const rowsEl = h('div', { class: 'ap-rows' });
  const empty = h('div', { class: 'ap-empty' }); // holds the kit's Empty placeholder while it is shown
  const scroll = h('div', { class: 'sc-scroll ap-scroll' }, rowsEl, empty);
  const offline = Banner({ class: 'ap-offline', level: 'warn', hidden: true }, t('common.backendDown'));
  const root = h('div', { class: 'ap sc-view' }, h('style', {}, CSS), offline, h('div', { class: 'ap-body' }, masterStrip, scroll));
  container.append(root);

  // ── header: channel, processor toggle (header order) ──
  const picker = ctx.ui.channelPicker(ctx, { ext: 'playout', value: channel, onChange: (id) => select(id), title: t('layers.channel') });
  const processorToggle = ctx.header.addToggle({
    icon: 'sliders',
    label: t('audio.processor'),
    title: t('audio.processor'),
    value: currentProcessor()?.enabled === true,
    onChange: (on) => writeProcessor({ enabled: on }),
  });

  const scheduleMeter = rafThrottle(applyMeter);

  const setControlsEnabled = (on) => {
    masterFader.toggleAttribute('disabled', !on);
    masterFader.tabIndex = on ? 0 : -1;
    masterMute.el.disabled = !on;
    processorToggle.setDisabled(!on);
  };

  /** Layer numbers in the panel: every keyed layer plus what the backend lists as live. */
  function layerNumbers() {
    return [...new Set([...layers.keys(), ...liveLayers])].sort((a, b) => a - b);
  }

  function updateMaster() {
    const db = channel ? Number(ctx.kv.get(masterKey())) : 0;
    const value = Number.isFinite(db) ? db : 0;
    masterFader.value = dbToFader(value);
    masterFader.setAttribute('aria-valuetext', formatDb(value));
    masterDb.textContent = formatDb(value);
    masterMute.update();
    masterHeld.update();
  }

  /** The processor toggle follows `playout/<c>/masterProcessor`; its form is the Inspector's master item. */
  function updateProcessor() {
    processorToggle.value = currentProcessor()?.enabled === true;
  }

  function updateLoudness() {
    const v = isObj(loudness) ? loudness : {};
    for (const [kind, ref] of Object.entries(loud)) {
      const text = fmtLoud(v[kind]);
      if (ref.value.textContent !== text) ref.value.textContent = text;
      ref.cell.classList.toggle('silent', Number(v[kind]) <= DB_FLOOR);
    }
  }

  function onMeter(frame) {
    const parsed = parseMeterFrame(frame);
    if (!parsed) return;
    meter = parsed;
    scheduleMeter();
  }

  function applyMeter() {
    if (!meter?.length) return;
    // The master is the last element by contract. A frame of another number of layers than there are now is from
    // before a change: which layer is which cannot be told, so only the master is taken from it.
    const metered = meteredLayers([...layers].map(([n, props]) => [n, props.get('live')]));
    const same = metered.length === meter.length - 1;
    const master = meter[meter.length - 1];
    masterMeter.value = meterNorm(Math.max(master.peakL, master.peakR));
    masterMeter.setAttribute('aria-valuetext', formatDb(Math.max(master.peakL, master.peakR)));
    for (const [n, refs] of rows) {
      const i = metered.indexOf(n);
      if (i >= 0 && !same) continue;
      const el = i >= 0 ? meter[i] : null;
      const db = el ? Math.max(el.peakL, el.peakR) : -Infinity;
      refs.meter.value = meterNorm(db);
      refs.meter.setAttribute('aria-valuetext', formatDb(db));
    }
  }

  function onLoudness(value) {
    let v = value;
    if (typeof v === 'string') {
      try {
        v = JSON.parse(v);
      } catch {
        return;
      }
    }
    if (!isObj(v)) return;
    loudness = v;
    updateLoudness();
  }

  function onLayerKey(key, value) {
    const m = LAYER_KEY.exec(key);
    if (!m || m[1] !== channel) return;
    const n = Number(m[2]);
    const prop = m[3];
    let props = layers.get(n);
    if (value === undefined) {
      if (!props) return;
      props.delete(prop);
      if (!props.size) layers.delete(n);
      schedule();
      return;
    }
    if (!props) layers.set(n, (props = new Map()));
    props.set(prop, value);
    schedule();
  }

  const schedule = rafThrottle(render);

  function buildRow(n) {
    const props = layers.get(n) ?? new Map();
    const refs = { n, row: null, label: null, mute: null, db: null, fader: null, meter: null };
    const label = h('span', { class: 'ap-label' });
    const db = h('span', { class: 'ap-db', 'data-audio-db': '' });
    const fader = h('sc-fader', { format: 'pct', wheel: '', default: '0.8333', 'data-audio-volume': '', title: t('schemas.layer.volume'), 'aria-label': t('schemas.layer.volume') });
    const meterEl = h('sc-meter', { 'data-audio-meter': '', title: t('audio.meter'), 'aria-label': t('audio.meter') });
    // A fader is a fast parameter: latest-wins, never a queued write per pixel.
    fader.addEventListener('input', (e) => {
      if (!channel) return;
      const value = faderToDb(e.detail.value);
      db.textContent = formatDb(value);
      fader.setAttribute('aria-valuetext', formatDb(value));
      write(keyOf(n, 'volume'), value, { latest: true });
    });
    refs.label = label;
    refs.mute = muteButton(() => keyOf(n, 'mute'), () => refs.label.textContent || t('layers.layerN', { n }));
    refs.db = db;
    refs.fader = fader;
    refs.meter = meterEl;
    const row = h(
      'div',
      { class: 'ap-row', 'data-layer': n, tabindex: '0' },
      h('div', { class: 'ap-z' }, String(n)),
      h('div', { class: 'ap-main' }, label),
      refs.mute.el,
      h('div', { class: 'ap-fader' }, fader, meterEl),
      db,
      held.badge(() => [keyOf(n, 'volume'), keyOf(n, 'mute')]).el,
    );
    refs.row = row;
    if (liveLayers.has(n)) row.classList.add('is-live');
    // A click anywhere on the strip picks it for the Inspector; the fader keeps its own drag. Picking the
    // strip that is already selected (also when Layers picked it) never resets the Inspector's forms.
    const pick = () => {
      const sel = selection.get();
      if (!channel || (sel.kind === 'layer' && sel.channel === channel && sel.id === n && sel.focus === 'audio')) return;
      selectLayer(channel, n, { focus: 'audio' });
    };
    row.addEventListener('click', pick);
    row.addEventListener('keydown', (e) => {
      if (e.target !== row || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      pick();
    });
    updateRow(refs, props);
    return refs;
  }

  function updateRow(refs, props) {
    const name = props.get('label') || ''; // the number above names a layer without one
    const label = name || t('layers.layerN', { n: refs.n });
    if (refs.label.textContent !== name) refs.label.textContent = name;
    const raw = props.has('volume') ? Number(props.get('volume')) : 0;
    const vol = Number.isFinite(raw) ? raw : 0;
    refs.fader.value = dbToFader(vol);
    refs.fader.setAttribute('aria-valuetext', formatDb(vol));
    refs.fader.setAttribute('aria-label', `${label} · ${t('schemas.layer.volume')}`);
    refs.meter.setAttribute('aria-label', `${label} · ${t('audio.meter')}`);
    refs.db.textContent = formatDb(vol);
    refs.mute.update();

    const onAir = liveLayers.has(refs.n);
    refs.row.classList.toggle('is-live', onAir);
    markSelected(refs);
    if (onAir) refs.row.querySelector('.ap-z').title = t('audio.onAir');
    else refs.row.querySelector('.ap-z').removeAttribute('title');
  }

  /** The strip's picked state, kept out of the fader updates so a selection never snaps a fader back. */
  function markSelected(refs) {
    const selected = !!channel && isSelected(selection.get(), 'layer', channel, refs.n);
    refs.row.classList.toggle('is-sel', selected);
    if (selected) refs.row.setAttribute('aria-current', 'true');
    else refs.row.removeAttribute('aria-current');
  }

  /** Highlight the master strip when the Inspector is on it; a selection-only change patches rows in place. */
  function syncSelection() {
    const selected = !!channel && isSelected(selection.get(), 'master', channel);
    masterStrip.classList.toggle('is-sel', selected);
    if (selected) masterStrip.setAttribute('aria-current', 'true');
    else masterStrip.removeAttribute('aria-current');
    for (const refs of rows.values()) markSelected(refs);
  }

  function render() {
    // A layer cleared under the selection takes the selection with it; a layer picked before its first key
    // arrived is not in `rows` yet and is left alone.
    const picked = selection.get();
    if (picked.kind === 'layer' && picked.channel === channel && !layerNumbers().includes(picked.id) && rows.has(picked.id)) clearSelection();
    const nums = [...layerNumbers()].sort((a, b) => b - a);
    // Rebuild only when the row structure can change; value echoes patch rows in place, so a fader drag is
    // never torn down by its own write.
    const sig = JSON.stringify([channel, nums]);
    if (sig !== lastSig) {
      lastSig = sig;
      const built = nums.map((n) => buildRow(n));
      for (const r of built) rows.set(r.n, r);
      const all = new Set(nums);
      for (const n of [...rows.keys()]) if (!all.has(n)) rows.delete(n);
      rowsEl.replaceChildren(...built.map((r) => r.row));
      scheduleMeter();
    } else {
      for (const [n, refs] of rows) {
        const props = layers.get(n);
        if (props) updateRow(refs, props);
      }
    }
    // The placeholder shows when there is nothing to edit: no channel, or a channel with no layers yet.
    empty.hidden = !!channel && nums.length > 0;
    if (!empty.hidden) empty.replaceChildren(channel ? Empty(t('audio.empty'), t('audio.emptyHint')) : Empty(t('layers.noChannels')));
    syncSelection();
  }

  /** Follow one channel: its layer keys, master, processor, live list and the two streams. */
  function select(id) {
    for (const off of offs.splice(0)) off();
    channel = id ?? null;
    ctx.state.set({ channel });
    layers.clear();
    liveLayers.clear();
    rows.clear();
    meter = null;
    loudness = null;
    lastSig = '';
    rowsEl.replaceChildren();
    picker.setValue(channel);
    setControlsEnabled(!!channel);
    masterFader.value = 0;
    masterDb.textContent = formatDb(0);
    masterMeter.value = 0;
    masterMeter.setAttribute('aria-valuetext', formatDb(-Infinity));
    for (const ref of Object.values(loud)) {
      ref.value.textContent = '—';
      ref.cell.classList.remove('silent');
    }
    updateMaster();
    updateProcessor();
    if (channel) {
      offs.push(
        ctx.kv.watch(`playout/${channel}/layer/**`, onLayerKey),
        ctx.kv.watch(masterKey(), () => updateMaster()),
        ctx.kv.watch(masterMuteKey(), () => masterMute.update()),
        ctx.kv.watch(processorKey(), () => updateProcessor()),
        ctx.kv.watch(`playout/${channel}/live`, (_key, value) => {
          liveLayers.clear();
          for (const n of Array.isArray(value?.layers) ? value.layers : []) if (Number.isInteger(n) && n >= 1) liveLayers.add(n);
          render();
        }),
        ctx.bus.subscribe(`playout/${channel}/@meter`, onMeter),
        ctx.bus.subscribe(`playout/${channel}/@loudness`, onLoudness),
      );
    }
    render();
  }

  masterFader.addEventListener('input', (e) => {
    if (!channel) return;
    const value = faderToDb(e.detail.value);
    masterDb.textContent = formatDb(value);
    masterFader.setAttribute('aria-valuetext', formatDb(value));
    write(masterKey(), value, { latest: true });
  });

  // Channel records feed the picker; a deletion selects the next channel by order.
  ctx.ui.followChannels(ctx, picker, { ext: 'playout', current: () => channel, onSelect: select, onSettle: render });
  ctx.backend.onChange((up) => {
    root.classList.toggle('offline', !up);
    offline.hidden = up;
  });
  const offSelection = selection.on(syncSelection);

  if (channel) select(channel);
  else {
    setControlsEnabled(false);
    render();
  }
  // The scoped ctx releases watches and bus subscriptions too; editing belongs to the Inspector.
  return () => {
    offSelection();
    for (const off of offs.splice(0)) off();
  };
}
