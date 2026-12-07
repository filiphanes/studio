/**
 * Playout Layers panel: one channel's layers, top z-order first.
 *
 * State is the monitor: a layer is its keys (`playout/<c>/layer/<n>/*`) plus the backend's read-only
 * `…live` record, and every control writes the key the manifest declares — `on`, `blend`, `volume` and the
 * transport keys. The list is the shared data table (`@studio/table`), so columns can be hidden, resized,
 * reordered and their setup is saved in the workspace layout. Clicking a row selects the layer for the
 * Inspector (../selection.js), which edits `transform`, `transition` and the audio strip;
 * double-clicking the label edits it in place. Play, stop and clear are the layer commands
 * (`command/playout/*`), clear behind a press-and-hold. A media library item or an output page dropped on a
 * row becomes the layer's `next` (`ctx.ui.cueDrop`), never a local mirror. The red bar is on air (a visible
 * layer of a `tally` channel), the green next line is the preloaded producer. The program picture lives in
 * the shell's Web panel / an output page; the panel itself is the layer list.
 */
export const icon = 'sources'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { openColorPicker } from '@studio/color-picker';
import { formatMediaTime, mediaElapsed, mediaKindOfFile, mediaLimit, mediaTitle } from '@studio/media-channel';
import { schemaFor } from '@studio/schemas';
import { createTable } from '@studio/table';
import { valueEdit } from '../fields.js';
import { playoutSelection } from '../selection.js';

const LAYER_KEY = /^playout\/([^\/]+)\/layer\/([1-9][0-9]{0,8})\/(.+)$/;
/** Producer type → the one icon that names it (no one-off glyphs). */
const PRODUCER_ICON = { color: 'square', media: 'media', page: 'web', input: 'sources', transport: 'play', route: 'arrowRight' };
/** The fader law: 0 is silence, 1 is +12 dB, 0 dB at 72/78 of the travel. */
const VOL_MIN = -60;
const VOL_MAX = 12;
const SILENT = -200;

const CSS = `
.pl { position:relative; }
.pl.offline .pl-tbl { opacity:.65; }
.pl-tbl { flex:1; min-height:0; height:auto; }
.pl-tbl .sc-cell { min-height:28px; }
.pl-row { position:relative; }
.pl-tbl .sc-tbl-body > .sc-tbl-row.is-live { background:color-mix(in srgb, var(--tally) 12%, var(--panel)); }
.pl-row.is-live::before { content:''; position:absolute; left:0; top:0; bottom:0; width:3px; z-index:1; pointer-events:none; background:var(--tally); }
.pl-row.drop { outline:1px dashed var(--accent); outline-offset:-1px; background:color-mix(in srgb, var(--accent) 10%, var(--panel)); }
.pl-z { font:700 12px/1 var(--mono); color:var(--text-dim); font-variant-numeric:tabular-nums; }
.pl-label { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font:700 12px/1.2 var(--sans); color:var(--text); }
.pl-prod, .pl-next { display:flex; align-items:center; gap:4px; min-width:0; font:11px/1.2 var(--mono); color:var(--text-dim); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.pl-prod .sc-ico, .pl-next .sc-ico { flex:none; color:var(--text-faint); }
.pl-next.loaded { color:var(--ok); }
.pl-next.loaded .sc-ico { color:var(--ok); }
.pl-transport { display:flex; flex-direction:column; gap:1px; width:100%; min-width:0; }
.pl-tp-line { display:flex; align-items:center; gap:4px; min-width:0; }
.pl-tp-line .sc-btn { flex:none; }
.pl-seek { flex:1; min-width:44px; height:14px; margin:0; accent-color:var(--accent); cursor:pointer; }
.pl-time { font:10px/1 var(--mono); color:var(--text-dim); font-variant-numeric:tabular-nums; white-space:nowrap; }
.pl-blend { width:100%; height:24px; }
.pl-vol { display:flex; align-items:center; gap:6px; width:100%; min-width:0; }
.pl-vol-slider { flex:1; min-width:32px; height:14px; margin:0; accent-color:var(--accent); cursor:pointer; }
.pl-db { flex:none; width:50px; text-align:right; font:9.5px/1 var(--mono); color:var(--text-dim); font-variant-numeric:tabular-nums; white-space:nowrap; }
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
  const { clearSelection, selectLayer: selectShared, selection } = playoutSelection(ctx); // the layout's selection
  const { h, iconEl, rafThrottle } = ctx.ui;
  const { t } = ctx;
  const cx = ctx.ui.cx;
  const saved = ctx.state.get() ?? {};
  let channel = typeof saved.channel === 'string' && saved.channel ? saved.channel : null;
  let cfg = null;
  const channels = new Map(); // channel id → its record
  const layers = new Map(); // layer number → Map(prop → value)
  const rendered = new Set(); // layer numbers currently in the table (to clear a selection when one goes)
  const transportRefs = new Map(); // layer number → its transport controls (live updates without a rebuild)
  const volumeRefs = new Map(); // layer number → its horizontal fader
  const volumeDragging = new Set();
  let ticker = 0;
  let watchOff = null;
  let channelsReady = false; // the channel watch's initial replay is complete

  const layerKey = (n, prop) => `playout/${channel}/layer/${n}/${prop}`;
  const write = (key, value, opts = {}) => ctx.kv.write(key, value, { message: t('layers.writeError'), ...opts });
  /** This panel's selected layer, from the selection shared with the Inspector and Audio. */
  const selectedLayer = () => {
    const sel = selection.get();
    return sel.kind === 'layer' && sel.channel === channel && Number.isInteger(sel.id) ? sel.id : null;
  };

  // ── table ──
  const table = createTable({
    className: 'pl-tbl',
    label: t('panels.layers'),
    rowKey: (r) => r.n,
    rowVersion: (r) => String(r.n),
    rowSelected: (r) => r.n === selectedLayer(),
    onRowClick: (r) => selectLayer(r.n),
    rowClass: (r) => cx('pl-row', r.air && 'is-live'),
    rowAttrs: (r) => ({ 'data-layer': r.n }),
    state: ctx.state,
    store: 'layerCols',
    empty: t('layers.empty'),
    columns: [
      {
        id: 'z',
        title: '#',
        width: '34px',
        align: 'right',
        mono: true,
        value: (r) => r.n,
        cell: (r) => h('span', { class: 'pl-z', 'data-layer-z': r.n }, String(r.n)),
        version: (r) => String(r.n),
      },
      {
        id: 'label',
        title: t('schemas.layer.label'),
        width: 'minmax(110px, 1fr)',
        value: (r) => r.label,
        cell: (r) => h('span', { class: 'pl-label', title: r.label }, r.label),
        version: (r) => r.label,
        edit: (r) => valueEdit(ctx, { key: layerKey(r.n, 'label'), value: r.label, message: t('layers.writeError') }),
      },
      {
        id: 'producer',
        title: t('schemas.layer.producer'),
        width: 'minmax(120px, 1.4fr)',
        value: (r) => r.producerText,
        cell: (r) =>
          h(
            'span',
            { class: 'pl-prod', title: r.producerText },
            iconEl(PRODUCER_ICON[r.producerType] ?? 'circle', { size: 11 }),
            h('span', {}, r.producerText),
          ),
        version: (r) => r.producerText,
      },
      {
        id: 'next',
        title: t('schemas.layer.next'),
        width: 'minmax(120px, 1.2fr)',
        value: (r) => r.nextText,
        cell: (r) =>
          h(
            'span',
            { class: cx('pl-next', r.nextText && 'loaded'), title: r.nextText },
            ...(r.nextText ? [iconEl(PRODUCER_ICON[r.nextType] ?? 'circle', { size: 10 }), h('span', {}, r.nextText)] : []),
          ),
        version: (r) => r.nextText,
      },
      {
        id: 'on',
        title: t('schemas.layer.on'),
        width: '54px',
        value: (r) => r.on,
        cell: (r) => onCell(r),
        version: (r) => String(r.on),
      },
      {
        id: 'transport',
        title: t('layers.transport'),
        width: '160px',
        cell: (r) => transportCell(r),
        version: (r) => (r.media ? 'media' : ''),
      },
      {
        id: 'blend',
        title: t('schemas.layer.blend'),
        width: '104px',
        value: (r) => r.blend,
        cell: (r) => blendCell(r),
        version: (r) => r.blend,
      },
      {
        id: 'volume',
        title: t('schemas.layer.volume'),
        width: '112px',
        value: (r) => r.volume,
        cell: (r) => volumeCell(r),
        version: () => 'volume',
      },
    ],
    actions: {
      width: '70px',
      title: '',
      version: (r) => String(r.n),
      cell: (r) => [
        { icon: 'play', title: t('layers.take'), data: { layerAction: 'play' }, onClick: () => ctx.commands.run('playout.play', { channel, layer: r.n }) },
        { icon: 'stop', title: t('layers.stop'), data: { layerAction: 'stop' }, onClick: () => ctx.commands.run('playout.stop', { channel, layer: r.n }) },
        {
          icon: 'stop',
          title: t('layers.clear'),
          danger: true,
          hold: true,
          data: { layerAction: 'clear' },
          onClick: () => ctx.commands.run('playout.clear', { channel, layer: r.n }),
        },
      ],
    },
  });

  const offline = ctx.ui.Banner({ class: 'pl-offline', level: 'warn', hidden: true }, t('common.backendDown'));
  const root = h('div', { class: 'pl sc-view' }, h('style', {}, CSS), offline, table.el);
  container.append(root);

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
    rendered.clear();
    transportRefs.clear();
    volumeRefs.clear();
    volumeDragging.clear();
    table.clear();
    picker.setValue(channel);
    if (channel) watchOff = ctx.kv.watch(`playout/${channel}/layer/**`, onLayerKey);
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
    return (isObj(p) && p.type === 'media') || !!props.get('live')?.file;
  }

  function rowOf(n) {
    const props = layers.get(n) ?? new Map();
    const live = props.get('live');
    const producer = props.get('producer');
    const next = isObj(live?.next) ? live.next : props.get('next');
    return {
      n,
      props,
      live,
      producer,
      producerType: producer?.type,
      producerText: producerSummary(producer, t),
      next,
      nextType: next?.type,
      nextText: next ? `${t('schemas.layer.next')} · ${producerSummary(next, t)}` : '',
      label: props.get('label') || t('layers.layerN', { n }),
      on: props.get('on') !== false,
      blend: props.get('blend') ?? 'normal',
      volume: props.has('volume') ? Number(props.get('volume')) : 0,
      media: hasMedia(props),
      air: isAir(props),
    };
  }

  function onCell(r) {
    const toggle = h('sc-toggle', { 'data-layer-on': '', title: t('schemas.layer.on.description') }, t('layers.on'));
    toggle.checked = r.on;
    toggle.addEventListener('change', (e) => write(layerKey(r.n, 'on'), !!e.detail.checked));
    return toggle;
  }

  function blendCell(r) {
    const select = h('select', { class: 'sc-select pl-blend', 'data-blend': '', title: t('schemas.layer.blend') });
    const hit = schemaFor(layerKey(r.n, 'blend'));
    const schema = hit?.schema;
    const labels = schema?.['x-ui']?.labels ?? {};
    for (const value of schema?.enum ?? ['normal']) {
      select.append(h('option', { value }, labels[value] ? t(labels[value]) : String(value)));
    }
    select.value = r.blend;
    select.addEventListener('change', () => write(layerKey(r.n, 'blend'), select.value));
    return select;
  }

  /** Compact transport: pause/play, the seek rail and the playhead time for media layers. */
  function transportCell(r) {
    if (!r.media) {
      transportRefs.delete(r.n);
      return h('span', { class: 'pl-time' }, '—');
    }
    const n = r.n;
    const pause = ctx.ui.IconBtn({ size: 'xs', icon: 'pause', title: t('layers.pause') });
    pause.dataset.playpause = '';
    const seek = h('input', { type: 'range', class: 'pl-seek', 'data-seek': '', min: '0', max: '1', step: '0.01', value: '0', title: t('schemas.layer.position') });
    const time = h('span', { class: 'pl-time' });
    let dragging = false;
    const settle = () => setTimeout(() => {
      dragging = false;
      syncTransports();
    }, 350);
    pause.addEventListener('click', () => {
      const props = layers.get(n);
      const paused = props?.has('paused') ? props.get('paused') === true : props?.get('live')?.paused === true;
      write(layerKey(n, 'paused'), !paused);
    });
    seek.addEventListener('pointerdown', () => (dragging = true));
    seek.addEventListener('pointerup', settle);
    seek.addEventListener('pointercancel', settle);
    seek.addEventListener('blur', settle);
    seek.addEventListener('input', () => {
      dragging = true;
      const v = Math.max(0, Number(seek.value) || 0);
      const live = layers.get(n)?.get('live');
      time.textContent = `${formatMediaTime(v)}${Number(live?.duration) > 0 ? ` / ${formatMediaTime(live.duration)}` : ''}`;
      write(layerKey(n, 'position'), v, { latest: true });
    });
    seek.addEventListener('change', () => write(layerKey(n, 'position'), Math.max(0, Number(seek.value) || 0), { latest: true }));
    transportRefs.set(n, { pause, seek, time, dragging: () => dragging });
    syncTransports();
    return h('div', { class: 'pl-transport' }, h('div', { class: 'pl-tp-line' }, pause, seek), h('div', { class: 'pl-time' }, time));
  }

  /** Compact horizontal volume fader with its dB readout. */
  function volumeCell(r) {
    const n = r.n;
    const slider = h('input', {
      type: 'range',
      class: 'pl-vol-slider',
      'data-volume': '',
      min: '0',
      max: '1',
      step: '0.01',
      value: String(volToNorm(r.volume)),
      title: t('schemas.layer.volume'),
    });
    const db = h('span', { class: 'pl-db' }, formatDb(r.volume));
    const settle = () =>
      setTimeout(() => {
        volumeDragging.delete(n);
        syncVolumes();
      }, 350);
    slider.addEventListener('pointerdown', () => volumeDragging.add(n));
    slider.addEventListener('pointerup', settle);
    slider.addEventListener('pointercancel', settle);
    slider.addEventListener('blur', settle);
    slider.addEventListener('input', (e) => {
      volumeDragging.add(n);
      const norm = Number.isFinite(Number(e.detail?.value)) && e.detail?.value != null ? Number(e.detail.value) : Number(slider.value);
      slider.value = String(clamp01(norm));
      const value = normToVol(norm);
      db.textContent = formatDb(value);
      write(layerKey(n, 'volume'), value, { latest: true });
    });
    slider.addEventListener('change', () => {
      write(layerKey(n, 'volume'), normToVol(Number(slider.value)), { latest: true });
      settle();
    });
    volumeRefs.set(n, { slider, db, dragging: () => volumeDragging.has(n) });
    return h('div', { class: 'pl-vol' }, slider, db);
  }

  /** Update only the live transport internals, so a seek drag survives the KV echoes. */
  function syncTransports() {
    for (const [n, refs] of transportRefs) {
      const props = layers.get(n);
      if (!props) {
        transportRefs.delete(n);
        continue;
      }
      const live = props.get('live');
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
      if (refs.dragging()) continue;
      const limit = mediaLimit(mediaLive, Number(mediaLive?.duration) || 0);
      const max = limit > 0 ? limit : Math.max(1, Number(mediaLive?.duration) || 0);
      refs.seek.max = String(max);
      refs.seek.disabled = !mediaLive?.file;
      const pos = mediaLive?.file ? mediaElapsed(mediaLive, ctx.bus.now(), Number(mediaLive.duration) || 0) : 0;
      refs.seek.value = String(Math.min(pos, max));
      refs.time.textContent = mediaLive?.file ? formatMediaTime(pos) : '—';
    }
  }

  /** Update the horizontal faders from the record, never while the operator is dragging one. */
  function syncVolumes() {
    for (const [n, refs] of volumeRefs) {
      const props = layers.get(n);
      if (!props) {
        volumeRefs.delete(n);
        continue;
      }
      if (refs.dragging()) continue;
      const volume = props.has('volume') ? Number(props.get('volume')) : 0;
      refs.slider.value = String(volToNorm(volume));
      refs.db.textContent = formatDb(volume);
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
    syncTransports();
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
    // arrived is not in the list yet and is left alone.
    const picked = selectedLayer();
    const nums = [...layers.keys()].sort((a, b) => b - a);
    const next = new Set(nums);
    if (picked != null && !next.has(picked) && rendered.has(picked)) clearSelection();
    for (const n of rendered) if (!next.has(n)) {
      transportRefs.delete(n);
      volumeRefs.delete(n);
      volumeDragging.delete(n);
    }
    rendered.clear();
    for (const n of nums) rendered.add(n);
    table.setRows(nums.map(rowOf));
    syncTransports();
    syncVolumes();
    syncTicker();
  }

  // A cue item dropped on a row becomes its `next`; the table row carries the layer number.
  const rowAt = (e) => e.target.closest?.('.sc-tbl-row[data-layer]') ?? null;
  const clearDrop = () => {
    for (const el of table.el.querySelectorAll('.pl-row.drop')) el.classList.remove('drop');
  };
  table.el.addEventListener('dragover', (e) => {
    const rowEl = rowAt(e);
    if (!rowEl || !ctx.ui.hasCueDrop(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    clearDrop();
    rowEl.classList.add('drop');
  });
  table.el.addEventListener('dragleave', (e) => {
    const rowEl = rowAt(e);
    if (rowEl && !rowEl.contains(e.relatedTarget)) rowEl.classList.remove('drop');
  });
  table.el.addEventListener('drop', (e) => {
    const rowEl = rowAt(e);
    if (!rowEl) return;
    e.preventDefault();
    rowEl.classList.remove('drop');
    const n = Number(rowEl.dataset.layer);
    if (!Number.isInteger(n)) return;
    const producer = producerFromDrop(ctx.ui.cueDrop(e));
    if (!producer) return void ctx.toast(t('layers.dropUnsupported'), 'warn');
    write(layerKey(n, 'next'), producer);
  });

  // Channel records feed the picker; a deletion selects the next channel by order.
  const channelList = () => [...channels.values()].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0) || String(a.name ?? a.id).localeCompare(String(b.name ?? b.id)));
  const channelsSettled = () => {
    const list = channelList();
    if (!channel && list.length) select(list[0].id);
    else if (channel && !channels.has(channel)) select(list[0]?.id ?? null);
    else render();
  };
  const offChannels = ctx.kv.watch('channel/playout/*', (key, value) => {
    const id = key.slice('channel/playout/'.length);
    if (value === undefined) channels.delete(id);
    else channels.set(id, { ...value, id });
    picker.setChannels(channelList(), { notify: false, keep: !channelsReady });
    if (id === channel) cfg = channels.get(id) ?? null;
    // The initial replay has no order; wait for its end before choosing the first channel by order.
    if (channelsReady) channelsSettled();
  });
  offChannels.ready.then(() => {
    channelsReady = true;
    channelsSettled();
  });
  ctx.backend.onChange((up) => {
    root.classList.toggle('offline', !up);
    offline.hidden = up;
  });
  const offSelection = selection.on(() => render());

  /** Edit a layer number in place: a header input until Enter/Escape (no dialog). */
  let inlineField = null;
  function askLayer(title, value, onCommit) {
    if (inlineField) return;
    const field = ctx.header.addInput({ value: String(value), title, grow: false });
    field.el.style.width = '64px';
    field.el.setAttribute('aria-label', title);
    inlineField = field;
    let done = false;
    const finish = (commit) => {
      if (done) return;
      done = true;
      inlineField = null;
      const raw = field.value;
      field.remove();
      if (commit) onCommit(Number(String(raw).trim()));
    };
    field.el.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          finish(true);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          finish(false);
        }
      },
      true,
    );
    field.el.addEventListener('blur', () => finish(true));
    field.focus();
    field.el.select();
  }

  const nextLayer = () => {
    let next = 10;
    while (layers.has(next)) next += 10;
    return next;
  };

  /** Add a layer at the first free ten-step slot; a colour layer takes its colour from the shared colour picker. */
  function addLayer(colour) {
    if (!channel) return;
    askLayer(colour ? t('layers.addColour') : t('layers.addLayer'), nextLayer(), async (n) => {
      if (!Number.isInteger(n) || n < 1) return void ctx.toast(t('layers.invalidLayer'), 'warn');
      if (colour) {
        // A colour layer is created black at once; its colour comes from the shared picker (palette, recent
        // colours, alpha) anchored in the header, applied live while picking and closed by light dismiss or Esc.
        const anchor = h('span', { class: 'px-colour-anchor', 'aria-hidden': 'true' });
        Object.assign(anchor.style, { display: 'inline-block', width: '1px', height: '22px' });
        const applyColour = ctx.ui.debounce((color) => write(layerKey(n, 'producer'), { type: 'color', color }), 120);
        await write(layerKey(n, 'producer'), { type: 'color', color: '#000000' });
        ctx.header.add(anchor);
        openColorPicker(anchor, {
          value: '#000000',
          alpha: true, // a colour layer may be translucent (the producer takes #RRGGBBAA)
          t,
          onInput: (color) => applyColour(color),
          onClose: () => {
            anchor.remove();
            selectShared(channel, n);
            render();
          },
        });
        return;
      }
      if (!layers.has(n)) await write(layerKey(n, 'label'), t('layers.layerN', { n }));
      selectShared(channel, n);
      render();
    });
  }

  if (channel) select(channel);
  else render();
  // The ctx releases the scoped watches; the Inspector edits the layer forms.
  return () => {
    offSelection();
    watchOff?.();
  };
}
