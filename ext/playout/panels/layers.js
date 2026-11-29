/**
 * Playout Layers panel: one channel's layers, top z-order first.
 *
 * State is the monitor: a layer is its keys (`playout.<c>.layer.<n>.*`, §2.5) plus the backend's read-only
 * `…live` record, and every control writes the key the manifest declares — `on`, `blend`, `volume` and the
 * transport keys. Clicking a row selects the layer for the Inspector (../selection.js), which edits `transform`,
 * `key`, `levels`, `transition` and the audio strip; the panel keeps only operation. Play, stop and clear are
 * the layer commands (`command.playout.*`), clear behind a press-and-hold. A media library item or an output
 * page dropped on a row becomes the layer's `next` (`ctx.ui.cueDrop`), never a local mirror. The red bar is on
 * air (a visible layer of a `tally` channel), the green next line is the preloaded producer. The program
 * picture lives in the shell's Web panel / an output page; the panel itself is the layer list.
 */
export const icon = 'sources'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)
import { formatMediaTime, mediaElapsed, mediaKindOfFile, mediaLimit, mediaTitle } from '@studio/media-channel';
import { schemaFor } from '@studio/schemas';
import { clearSelection, selectLayer as selectShared, selection } from '../selection.js';

const LAYER_KEY = /^playout\.([^.]+)\.layer\.([1-9][0-9]{0,8})\.(.+)$/;
/** Producer type → the one icon that names it (no one-off glyphs). */
const PRODUCER_ICON = { color: 'square', media: 'media', page: 'web', input: 'sources', transport: 'play', route: 'arrowRight' };
/** The fader law: 0 is silence, 1 is +12 dB, 0 dB at 72/78 of the travel. */
const VOL_MIN = -60;
const VOL_MAX = 12;
const SILENT = -200;

const CSS = `
.pl { display:flex; flex-direction:column; height:100%; min-height:0; position:relative; container-type:size; }
.pl-scroll { flex:1; min-height:0; overflow:auto; display:flex; flex-direction:column; gap:1px; }
.pl-row { position:relative; display:flex; flex-wrap:wrap; align-items:stretch; gap:1px; min-height:78px;
  background:var(--panel); border:1px solid var(--border); border-radius:0; cursor:pointer; }
.pl-row::before { content:''; position:absolute; left:0; top:0; bottom:0; width:3px; background:transparent; pointer-events:none; }
.pl-row.air::before { background:var(--tally); }
.pl-row.drop { outline:1px dashed var(--accent); outline-offset:-1px; background:color-mix(in srgb, var(--accent) 10%, var(--panel)); }
.pl-z { flex:none; width:28px; display:flex; align-items:center; justify-content:center; background:var(--panel-2);
  border-right:1px solid var(--border); font:700 12px/1 var(--mono); color:var(--text-dim); font-variant-numeric:tabular-nums; }
.pl-main { flex:1 1 150px; min-width:0; display:flex; flex-direction:column; justify-content:center; gap:2px; padding:4px 6px; }
.pl-line { display:flex; align-items:center; gap:5px; min-width:0; }
.pl-label { font:700 12px/1.2 var(--sans); color:var(--text); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.pl-prod { display:flex; align-items:center; gap:4px; min-width:0; font:11px/1.2 var(--mono); color:var(--text-dim); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.pl-prod .sc-ico { flex:none; color:var(--text-faint); }
.pl-next { display:flex; align-items:center; gap:4px; min-width:0; padding-left:4px; border-left:2px solid transparent;
  font:10.5px/1.2 var(--mono); color:var(--text-faint); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.pl-next.loaded { border-left-color:var(--ok); color:var(--ok); }
.pl-side { flex:0 1 auto; display:flex; flex-wrap:wrap; align-items:center; gap:1px; padding:1px; }
.pl-side sc-toggle { --h:24px; min-width:46px; }
.pl-transport { display:flex; flex-direction:column; gap:1px; width:154px; min-width:0; padding:0 3px; }
.pl-tp-line { display:flex; align-items:center; gap:4px; min-width:0; }
.pl-tp-line .sc-btn { flex:none; }
.pl-seek { flex:1; min-width:44px; height:14px; margin:0; accent-color:var(--accent); cursor:pointer; }
.pl-time { font:10px/1 var(--mono); color:var(--text-dim); font-variant-numeric:tabular-nums; white-space:nowrap; }
.pl-blend { width:104px; height:24px; }
.pl-vol { flex:none; width:46px; display:flex; flex-direction:column; align-items:center; gap:0; padding:1px 0; }
.pl-vol sc-fader { width:40px; height:62px; min-height:0; }
.pl-db { font:9.5px/1 var(--mono); color:var(--text-dim); font-variant-numeric:tabular-nums; white-space:nowrap; }
.pl-acts { flex:none; display:flex; flex-direction:column; gap:1px; width:24px; padding:1px; align-self:stretch; }
.pl-acts .sc-btn { width:22px; min-width:22px; flex:1 1 0; height:auto; padding:0; }
.pl-row.sel { background:var(--select); }
.pl-row:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.pl-hint { padding:10px; font:12px/1.5 var(--sans); color:var(--text-dim); }
.pl-hint b { color:var(--text); font-weight:600; }
.pl-offline { flex:none; display:none; align-items:center; gap:7px; padding:5px 8px;
  background:color-mix(in srgb, var(--warn) 16%, var(--bg)); border-bottom:1px solid color-mix(in srgb, var(--warn) 55%, transparent);
  color:var(--warn); font:700 11px/1.2 var(--sans); letter-spacing:.04em; }
.pl.offline .pl-offline { display:flex; }
.pl.offline .pl-scroll { opacity:.65; }
@container (max-width: 640px) {
  .pl-side { flex-wrap:wrap; }
  .pl-transport { width:132px; }
  .pl-blend { width:88px; }
}
`;

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const clamp01 = (v) => Math.min(1, Math.max(0, v));

/** The fader's 0..1 position of a dB value; the bottom is silence, not −60 dB. */
const volToNorm = (db) => {
  const n = Number(db);
  if (!Number.isFinite(n) || n <= VOL_MIN) return 0;
  return clamp01((Math.min(VOL_MAX, n) - VOL_MIN) / (VOL_MAX - VOL_MIN));
};
const normToVol = (norm) => (norm <= 0.001 ? SILENT : Math.round((VOL_MIN + (VOL_MAX - VOL_MIN) * clamp01(norm)) * 10) / 10);
const formatDb = (db) => (Number(db) <= SILENT ? '−∞' : `${Number(db) > 0 ? '+' : ''}${Number(db).toFixed(1)} dB`);

/** A page or media URL as the producer's `file` path (the media producer takes a path under files/). */
function filePath(url) {
  const s = String(url ?? '');
  const m = /^\/files\/(.+)$/.exec(s);
  if (!m) return s;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

/** A producer in words: type plus the field that names it. */
function producerSummary(p, t) {
  if (!isObj(p)) return t('layers.noProducer');
  switch (p.type) {
    case 'color':
      return `${t('producer.color')} · ${p.color ?? ''}`;
    case 'media':
      return `${t('producer.media')} · ${mediaTitle(p.file)}`;
    case 'page':
      return `${t('producer.page')} · ${String(p.url ?? '')}`;
    case 'input':
      return `${t('producer.input')} · ${p.input ?? ''}`;
    case 'transport':
      return `${t('producer.transport')} · ${p.live ?? ''}`;
    case 'route':
      return Number.isInteger(p.layer) ? t('layers.routeLayer', { channel: p.channel, layer: p.layer }) : t('layers.routeChannel', { channel: p.channel });
    default:
      return String(p.type ?? t('layers.noProducer'));
  }
}

/** The producer a media library item, an output page or a cue payload puts on `next`, or null. */
function producerFromDrop(payload) {
  if (!isObj(payload)) return null;
  const value = payload.value;
  if (isObj(value) && typeof value.type === 'string') return structuredClone(value);
  const fromActions = (Array.isArray(payload.actions) ? payload.actions : [])
    .map((a) => (a && typeof a.address === 'string' && /\.(?:producer|next)$/.test(a.address) ? a.value : undefined))
    .find((v) => isObj(v) && typeof v.type === 'string');
  if (fromActions) return structuredClone(fromActions);
  if (payload.item === 'playout.output') {
    const channel = String(value ?? payload.channel ?? '').trim();
    return channel ? { type: 'route', channel } : null;
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  if (payload.item === 'media.media' || mediaKindOfFile(value)) return { type: 'media', file: filePath(value) };
  const url = value.trim();
  if (/^https?:/i.test(url) || /\.html?(?:[?#]|$)/i.test(url) || url.startsWith('/')) return { type: 'page', url };
  return null;
}

export function mount(container, ctx) {
  const { h, iconEl, rafThrottle } = ctx.ui;
  const { t } = ctx;
  const saved = ctx.state.get() ?? {};
  let channel = typeof saved.channel === 'string' && saved.channel ? saved.channel : null;
  let cfg = null;
  const channels = new Map(); // channel id → its record
  const layers = new Map(); // layer number → Map(prop → value)
  const rows = new Map(); // layer number → the row's live references
  let lastSig = '';
  let ticker = 0;
  let watchOff = null;
  let channelsReady = false; // the channel watch's initial replay is complete

  const scroll = h('div', { class: 'pl-scroll' });
  const root = h(
    'div',
    { class: 'pl' },
    h('style', {}, CSS),
    h('div', { class: 'pl-offline' }, h('sc-led', { state: 'warn', pulse: '' }), t('offline')),
    scroll,
  );
  const empty = h('div', { class: 'pl-hint' });
  scroll.append(empty);
  container.append(root);

  const layerKey = (n, prop) => `playout.${channel}.layer.${n}.${prop}`;
  const write = (key, value, opts = {}) => ctx.kv.write(key, value, { message: t('layers.writeError'), ...opts });
  /** This panel's selected layer, from the selection shared with the Inspector and Audio. */
  const selectedLayer = () => {
    const sel = selection.get();
    return sel.kind === 'layer' && sel.channel === channel && Number.isInteger(sel.id) ? sel.id : null;
  };

  // ── header: channel picker, then the add-layer menu (utilities last) ──
  const picker = ctx.ui.channelPicker(ctx, {
    ext: 'playout',
    value: channel,
    onChange: (id) => select(id),
    title: t('layers.channel'),
  });
  ctx.header.addSpacer();
  ctx.header.addMenu({
    icon: 'plus',
    title: t('layers.add'),
    items: () => [
      { group: t('layers.add') },
      { icon: 'plus', label: t('layers.addLayer'), onClick: () => addLayer(false) },
      { icon: 'square', label: t('layers.addColour'), onClick: () => addLayer(true) },
    ],
  });

  /** Follow one channel: its layers and their live records. Watches are released on a channel change. */
  function select(id) {
    watchOff?.();
    watchOff = null;
    channel = id ?? null;
    ctx.state.set({ channel });
    cfg = channel ? (channels.get(channel) ?? null) : null;
    layers.clear();
    rows.clear();
    lastSig = '';
    scroll.replaceChildren(empty);
    picker.setValue(channel);
    if (channel) watchOff = ctx.kv.watch(`playout.${channel}.layer.>`, onLayerKey);
    render();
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

  /** Pick a layer for the shared selection (Inspector/Audio); the row list shows the selected state. */
  function selectLayer(n) {
    if (!channel) return;
    if (!Number.isInteger(n) || n < 1) {
      if (selectedLayer() != null) clearSelection();
      return;
    }
    if (n === selectedLayer()) {
      // The same layer picked in Audio stays selected, but a picture edit starts from the picture sections.
      if (selection.get().focus !== 'video') selectShared(channel, n);
      return;
    }
    selectShared(channel, n);
  }

  const schedule = rafThrottle(render);

  /** The channel record's tally flag decides whether an on-air row carries the red bar. */
  const tallyChannel = () => cfg?.tally === true;

  function isAir(props) {
    if (!tallyChannel()) return false;
    if (props.get('on') === false) return false;
    const live = props.get('live');
    if (!isObj(live)) return !!props.get('producer');
    // The live record is authoritative once it names a picture; before the backend reports a take,
    // fall back to the producer key so a layer that is visibly on does not lose its bar while it starts.
    const producer = isObj(live.producer) ? live.producer : props.get('producer');
    return live.visible !== false && !!producer;
  }

  function hasMedia(props) {
    const p = props.get('producer');
    return (isObj(p) && (p.type === 'media' || p.type === 'transport')) || !!props.get('live')?.file;
  }

  /** One row's HTML; `refs` are patched by updateRow when only values change. */
  function buildRow(n) {
    const props = layers.get(n) ?? new Map();
    const live = props.get('live');
    const media = hasMedia(props);
    const air = isAir(props);
    const refs = { n, row: null, label: null, prod: null, next: null, on: null, blend: null, fader: null, db: null, pause: null, seek: null, time: null };
    const label = h('span', { class: 'pl-label' });
    const prod = h('span', { class: 'pl-prod' });
    const next = h('span', { class: 'pl-next' });
    refs.label = label;
    refs.prod = prod;
    refs.next = next;

    const onToggle = h('sc-toggle', { 'data-layer-on': '', title: t('schemas.layer.on.description') }, t('layers.on'));
    onToggle.addEventListener('change', (e) => write(layerKey(n, 'on'), !!e.detail.checked));
    refs.on = onToggle;

    const transport = media
      ? (() => {
          const pause = ctx.ui.IconBtn({ size: 'xs', icon: 'pause', title: t('layers.pause'), 'data-playpause': '' });
          const seek = h('input', { type: 'range', class: 'pl-seek', 'data-seek': '', min: '0', max: '1', step: '0.01', value: '0', title: t('schemas.layer.position') });
          const time = h('span', { class: 'pl-time' });
          let dragging = false;
          pause.addEventListener('click', () => {
            const props = layers.get(n);
            const paused = props?.has('paused') ? props.get('paused') === true : props?.get('live')?.paused === true;
            write(layerKey(n, 'paused'), !paused);
          });
          seek.addEventListener('pointerdown', () => (dragging = true));
          const settle = () => setTimeout(() => (dragging = false), 350);
          seek.addEventListener('pointerup', settle);
          seek.addEventListener('pointercancel', settle);
          seek.addEventListener('blur', settle);
          seek.addEventListener('input', () => {
            dragging = true;
            const v = Math.max(0, Number(seek.value) || 0);
            const l = layers.get(n)?.get('live');
            time.textContent = `${formatMediaTime(v)}${Number(l?.duration) > 0 ? ` / ${formatMediaTime(l.duration)}` : ''}`;
            write(layerKey(n, 'position'), v, { latest: true });
          });
          seek.addEventListener('change', () => write(layerKey(n, 'position'), Math.max(0, Number(seek.value) || 0), { latest: true }));
          Object.assign(refs, { pause, seek, time, dragging: () => dragging });
          return h('div', { class: 'pl-transport' }, h('div', { class: 'pl-tp-line' }, pause, seek), h('div', { class: 'pl-time' }, time));
        })()
      : null;

    const blend = h('select', { class: 'sc-select pl-blend', 'data-blend': '', title: t('schemas.layer.blend') });
    const hit = schemaFor(`playout.${channel}.layer.${n}.blend`);
    const blendSchema = hit?.schema;
    if (blendSchema) {
      const labels = blendSchema['x-ui']?.labels ?? {};
      blend.append(...(blendSchema.enum ?? ['normal']).map((v) => h('option', { value: v }, labels[v] ? t(labels[v]) : String(v))));
    } else {
      blend.append(h('option', { value: 'normal' }, 'normal'));
    }
    blend.addEventListener('change', () => write(layerKey(n, 'blend'), blend.value));
    refs.blend = blend;

    const fader = h('sc-fader', { format: 'pct', wheel: '', 'data-volume': '', style: 'height:62px;min-height:0', title: t('schemas.layer.volume') });
    const db = h('span', { class: 'pl-db' });
    fader.addEventListener('input', (e) => {
      const value = normToVol(e.detail.value);
      db.textContent = formatDb(value);
      write(layerKey(n, 'volume'), value, { latest: true });
    });
    refs.fader = fader;
    refs.db = db;

    const play = ctx.ui.IconBtn({ size: 'xs', icon: 'play', title: t('layers.take'), onClick: () => ctx.commands.run('playout.play', { channel, layer: n }) });
    const stop = ctx.ui.IconBtn({ size: 'xs', icon: 'stop', title: t('layers.stop'), onClick: () => ctx.commands.run('playout.stop', { channel, layer: n }) });
    // Clear removes the layer's keys: press-and-hold, like every destructive control.
    const clear = ctx.ui.IconBtn({
      size: 'xs',
      icon: 'trash',
      hold: true,
      title: t('layers.clear'),
      onClick: () => ctx.commands.run('playout.clear', { channel, layer: n }),
    });
    for (const b of [play, stop, clear]) b.classList.add('pl-act');
    play.dataset.layerAction = 'play';
    stop.dataset.layerAction = 'stop';
    clear.dataset.layerAction = 'clear';

    const side = h(
      'div',
      { class: 'pl-side' },
      onToggle,
      transport,
      blend,
      h('div', { class: 'pl-vol' }, fader, db),
      h('div', { class: 'pl-acts' }, play, stop, clear),
    );
    const row = h(
      'div',
      { class: 'pl-row', 'data-layer': n, tabindex: '0' },
      h('div', { class: 'pl-z' }, String(n)),
      h('div', { class: 'pl-main' }, h('div', { class: 'pl-line' }, label, prod), h('div', { class: 'pl-line' }, next)),
      side,
    );
    refs.row = row;
    if (air) row.classList.add('air');
    row.addEventListener('click', (e) => {
      if (e.target.closest('button, select, input, sc-toggle, sc-fader, [data-handle]')) return;
      selectLayer(n);
    });
    row.addEventListener('keydown', (e) => {
      if (e.target !== row || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      selectLayer(n);
    });
    row.addEventListener('dragover', (e) => {
      if (!ctx.ui.hasCueDrop(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      row.classList.add('drop');
    });
    row.addEventListener('dragleave', () => row.classList.remove('drop'));
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      row.classList.remove('drop');
      const producer = producerFromDrop(ctx.ui.cueDrop(e));
      if (!producer) return void ctx.toast(t('layers.dropUnsupported'), 'warn');
      write(layerKey(n, 'next'), producer);
    });
    updateRow(refs, props, live);
    return refs;
  }

  function updateRow(refs, props, live) {
    const n = refs.n;
    const label = props.get('label') || t('layers.layerN', { n });
    if (refs.label.textContent !== label) refs.label.textContent = label;
    const producer = props.get('producer');
    const prodText = producerSummary(producer, t);
    if (refs.prod.dataset.text !== prodText) {
      refs.prod.dataset.text = prodText;
      refs.prod.replaceChildren(iconEl(PRODUCER_ICON[producer?.type] ?? 'circle', { size: 11 }), h('span', {}, prodText));
      refs.prod.title = prodText;
    }
    const next = isObj(live?.next) ? live.next : props.get('next');
    const nextText = next ? `${t('schemas.layer.next')} · ${producerSummary(next, t)}` : '';
    const loaded = !!next;
    if (refs.next.dataset.text !== nextText) {
      refs.next.dataset.text = nextText;
      refs.next.replaceChildren(...(next ? [iconEl(PRODUCER_ICON[next.type] ?? 'circle', { size: 10 }), h('span', {}, nextText)] : []));
      refs.next.title = nextText;
    }
    refs.next.classList.toggle('loaded', loaded);
    refs.row.classList.toggle('air', isAir(props));
    markSelected(refs, label);

    const on = props.get('on') !== false;
    if (refs.on.checked !== on) refs.on.checked = on;
    const blend = props.get('blend') ?? 'normal';
    if (document.activeElement !== refs.blend && refs.blend.value !== blend) refs.blend.value = blend;
    const vol = props.has('volume') ? Number(props.get('volume')) : 0;
    refs.fader.value = volToNorm(vol);
    refs.db.textContent = formatDb(vol);

    if (refs.pause && refs.seek) {
      const mediaLive = isObj(live) ? live : null;
      const playing = !!mediaLive?.file && mediaLive.paused !== true;
      const glyph = playing ? 'pause' : 'play';
      const title = playing ? t('layers.pause') : t('layers.play');
      if (refs.pause.dataset.glyph !== glyph) {
        refs.pause.dataset.glyph = glyph;
        refs.pause.querySelector('.sc-btn-ico')?.replaceChildren(iconEl(glyph, { size: 10 }));
        refs.pause.title = title;
        refs.pause.setAttribute('aria-label', title);
      }
      if (!refs.dragging()) {
        const limit = mediaLimit(mediaLive, Number(mediaLive?.duration) || 0);
        const max = limit > 0 ? limit : Math.max(1, Number(mediaLive?.duration) || 0);
        refs.seek.max = String(max);
        refs.seek.disabled = !mediaLive?.file;
        const pos = mediaLive?.file ? mediaElapsed(mediaLive, ctx.bus.now(), Number(mediaLive.duration) || 0) : 0;
        refs.seek.value = String(Math.min(pos, max));
        refs.time.textContent = mediaLive?.file ? formatMediaTime(pos) : '—';
      }
    }
  }

  /** The row's picked state, kept out of the value updates so a selection never snaps a fader back. */
  function markSelected(refs, label = refs.label?.textContent ?? '') {
    const selected = refs.n === selectedLayer();
    refs.row.classList.toggle('sel', selected);
    if (selected) refs.row.setAttribute('aria-current', 'true');
    else refs.row.removeAttribute('aria-current');
    const layerName = t('layers.layerN', { n: refs.n });
    refs.row.setAttribute('aria-label', label === layerName ? label : `${layerName} · ${label}`);
  }

  function refreshTransports() {
    for (const refs of rows.values()) {
      const props = layers.get(refs.n);
      if (props) updateRow(refs, props, props.get('live'));
    }
  }

  function playingLayers() {
    for (const props of layers.values()) {
      const live = props.get('live');
      if (isObj(live) && live.file && live.paused !== true) return true;
    }
    return false;
  }

  function tick() {
    ticker = 0;
    refreshTransports();
    if (playingLayers()) ticker = requestAnimationFrame(tick);
  }

  const syncTicker = () => {
    if (!ticker && !ctx.suspended && playingLayers()) ticker = requestAnimationFrame(tick);
  };
  ctx.onSuspend((on) => {
    if (on) {
      if (ticker) cancelAnimationFrame(ticker);
      ticker = 0;
    } else {
      syncTicker();
    }
  });
  ctx.addDisposer(() => {
    if (ticker) cancelAnimationFrame(ticker);
  });

  function render() {
    // A layer cleared under the selection takes the selection with it; a layer picked before its first key
    // arrived is not in `rows` yet and is left alone.
    const picked = selectedLayer();
    if (picked != null && !layers.has(picked) && rows.has(picked)) clearSelection();
    const nums = [...layers.keys()].sort((a, b) => b - a);
    // Rebuild only when the row structure can change; value echoes patch the rows in place, so a
    // fader drag or a focused field is never torn down by its own write.
    const sig = JSON.stringify([channel, nums, nums.map((n) => hasMedia(layers.get(n)))]);
    if (sig !== lastSig) {
      lastSig = sig;
      const built = nums.map((n) => buildRow(n));
      for (const r of built) rows.set(r.n, r);
      for (const n of [...rows.keys()]) if (!layers.has(n)) rows.delete(n);
      scroll.replaceChildren(empty, ...built.map((r) => r.row));
    } else {
      for (const [n, refs] of rows) {
        const props = layers.get(n);
        if (props) updateRow(refs, props, props.get('live'));
      }
    }
    const hasChannel = !!channel;
    empty.hidden = hasChannel && nums.length > 0;
    empty.replaceChildren(
      ...(hasChannel
        ? [h('b', {}, t('layers.empty')), h('div', {}, t('layers.emptyHint'))]
        : [h('b', {}, t('layers.noChannels'))]),
    );
    syncTicker();
  }

  // Channel records feed the picker; a deletion selects the next channel by order.
  const channelList = () => [...channels.values()].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0) || String(a.name ?? a.id).localeCompare(String(b.name ?? b.id)));
  const channelsSettled = () => {
    const list = channelList();
    if (!channel && list.length) select(list[0].id);
    else if (channel && !channels.has(channel)) select(list[0]?.id ?? null);
    else render();
  };
  const offChannels = ctx.kv.watch('channel.playout.*', (key, value) => {
    const id = key.slice('channel.playout.'.length);
    if (value === undefined) channels.delete(id);
    else channels.set(id, { ...value, id });
    picker.setChannels(channelList());
    if (id === channel) cfg = channels.get(id) ?? null;
    // The initial replay has no order; wait for its end before choosing the first channel by order.
    if (channelsReady) channelsSettled();
  });
  offChannels.ready.then(() => {
    channelsReady = true;
    channelsSettled();
  });
  ctx.backend.onChange((up) => root.classList.toggle('offline', !up));
  const offSelection = selection.on(() => {
    for (const refs of rows.values()) markSelected(refs);
  });

  /** Ask for a layer number (1…): the first free ten-step slot, like a switcher's bus. */
  async function askLayer(title) {
    let next = 10;
    while (layers.has(next)) next += 10;
    const raw = await ctx.ui.promptDialog({
      title,
      label: t('layers.layerNumber'),
      value: String(next),
      okLabel: t('common.save'),
      cancelLabel: t('common.cancel'),
    });
    if (raw == null) return null;
    const n = Number(String(raw).trim());
    if (!Number.isInteger(n) || n < 1) {
      ctx.toast(t('layers.invalidLayer'), 'warn');
      return null;
    }
    return n;
  }

  async function addLayer(colour) {
    if (!channel) return;
    const n = await askLayer(colour ? t('layers.addColour') : t('layers.addLayer'));
    if (n == null) return;
    if (colour) {
      const raw = await ctx.ui.promptDialog({
        title: t('layers.addColour'),
        label: t('layers.colour'),
        value: '#000000',
        okLabel: t('common.save'),
        cancelLabel: t('common.cancel'),
      });
      if (raw == null) return;
      const value = String(raw).trim();
      if (!/^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/.test(value)) {
        ctx.toast(t('layers.invalidColour'), 'warn');
        return;
      }
      await write(layerKey(n, 'producer'), { type: 'color', color: value });
    } else if (!layers.has(n)) {
      await write(layerKey(n, 'label'), t('layers.layerN', { n }));
    }
    selectShared(channel, n);
    render();
  }

  if (channel) select(channel);
  else render();
  // The ctx releases the scoped watches; editing belongs to the Inspector.
  return () => {
    offSelection();
    watchOff?.();
  };
}
