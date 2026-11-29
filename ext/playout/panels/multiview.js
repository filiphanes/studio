/**
 * Playout Multiview panel (GSTREAMER.md §3 T33): the WHEP picture of a multiview channel with hit regions for its
 * cells, and a layout editor that runs `command.playout.grid`.
 *
 * A cell click writes the target layer's `next` (`playout.<target.channel>.layer.<target.layer>.next`) with the
 * cell's producer (the layer's current `producer`, else the producer of the last build kept in `ctx.state`); a
 * double-click runs `playout.cut` for that target layer. The video is muted and object-fit: contain; the hit
 * regions sit exactly on the letterboxed picture, computed from the channel's size, so a click lands on the same
 * cell at any panel size. The engine may be offline: the video stays black and the regions still write KV.
 *
 * `ctx.state` holds `{ channel, layout, target: { channel, layer }, overlay, cells }`; the channel itself is per
 * panel (never shared), and every watch, the WHEP client, the ResizeObserver and the listeners are released on
 * unmount. Cells are 1…n, layer n (the `grid` convention); layer 17 is the overlay page, not a cell.
 */
export const icon = 'grid'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)
import { isLayout, layoutCells, layoutNames, producerLabel } from '../multiview.js';
import { createPreview, frameRect } from '../preview.js';

const CSS = `
.mv { position:relative; display:flex; flex-direction:column; height:100%; min-height:0; background:var(--bg); }
.mv-offline { flex:none; display:none; align-items:center; gap:7px; padding:5px 8px;
  background:color-mix(in srgb, var(--warn) 16%, var(--bg)); border-bottom:1px solid color-mix(in srgb, var(--warn) 55%, transparent);
  color:var(--warn); font:700 11px/1.2 var(--sans); letter-spacing:.04em; }
.mv.offline .mv-offline { display:flex; }
.mv-stage { position:relative; flex:1; min-height:0; }
.mv-hit { position:absolute; z-index:2; pointer-events:none; }
.mv-cell { position:absolute; box-sizing:border-box; border:0; border-radius:0; background:transparent; padding:0;
  pointer-events:auto; cursor:pointer; }
.mv-cell:hover, .mv-cell:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.mv-cell:focus-visible { z-index:1; }
.mv-cell[data-empty] { pointer-events:none; cursor:default; }
.mv-hint { position:absolute; inset:0; display:flex; align-items:center; justify-content:center;
  color:var(--text-dim); font:12px/1.5 var(--sans); pointer-events:none; }
.mv-hint[hidden] { display:none; }
`;

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const integer = (v, fallback) => (Number.isInteger(v) && v >= 1 ? v : fallback);

export function mount(el, ctx) {
  const { h, rafThrottle } = ctx.ui;
  const { t } = ctx;
  const saved = ctx.state.get() ?? {};
  const model = {
    channel: typeof saved.channel === 'string' && saved.channel ? saved.channel : null,
    layout: isLayout(saved.layout) ? saved.layout : '2x2',
    target: {
      channel: typeof saved.target?.channel === 'string' && saved.target.channel ? saved.target.channel : null,
      layer: integer(saved.target?.layer, 10),
    },
    overlay: saved.overlay !== false,
    cells: Array.isArray(saved.cells) ? saved.cells.map((p) => (isObj(p) ? clone(p) : null)) : [],
  };
  const channels = new Map(); // channel id → record
  const inputs = new Map(); // input id → record
  const layers = new Map(); // layer number → Map(prop → value)
  let channelsReady = false;
  let layersOff = null;

  const root = h('div', { class: 'mv' }, h('style', {}, CSS));
  const offline = h('div', { class: 'mv-offline' }, h('sc-led', { state: 'warn', pulse: '' }), t('offline'));
  // The shared WHEP preview (T31): its stage, video and letterboxed frame; its own ResizeObserver starts the
  // session once the pane is visible and releases it on a hidden tab, a backend stop or unmount.
  const preview = createPreview(ctx, { label: t('panels.multiview') });
  const stage = preview.stage;
  stage.classList.add('mv-stage');
  const hit = h('div', { class: 'mv-hit' });
  preview.overlay.append(hit);
  const hint = h('div', { class: 'mv-hint' }, t('multiview.noChannel'));
  stage.append(hint);
  root.append(offline, stage);
  el.append(root);

  const channelName = (id) => String(channels.get(id)?.name || id || '');
  const inputName = (id) => (isObj(inputs.get(id)) ? String(inputs.get(id).name || id) : null);
  const targetKey = (prop) => `playout.${model.target.channel}.layer.${model.target.layer}.${prop}`;

  const persist = () =>
    ctx.state.set({
      channel: model.channel,
      layout: model.layout,
      target: { channel: model.target.channel, layer: model.target.layer },
      overlay: model.overlay,
      cells: model.cells,
    });

  // ── header: channel, layout, the target bus, the overlay view toggle, then Build ──
  const picker = ctx.ui.channelPicker(ctx, {
    ext: 'playout',
    value: model.channel,
    onChange: (id) => applyChannel(id),
    title: t('multiview.channel'),
  });
  picker.el.dataset.mvChannel = '';
  const layoutSel = ctx.header.addSelect({
    title: t('multiview.layout'),
    options: layoutNames.map((name) => ({ value: name, label: name })),
    value: model.layout,
    onChange: (name) => {
      if (!isLayout(name) || name === model.layout) return;
      model.layout = name;
      persist();
      renderCells();
    },
  });
  const targetSel = ctx.header.addSelect({ title: t('multiview.targetChannel'), onChange: (id) => setTargetChannel(id) });
  const targetLayer = ctx.header.addInput({
    type: 'number',
    grow: false,
    title: t('multiview.targetLayer'),
    value: String(model.target.layer),
    onInput: (raw) => {
      const n = Number(String(raw).trim());
      if (!Number.isInteger(n) || n < 1) return;
      model.target.layer = n;
      persist();
    },
  });
  targetLayer.el.style.width = '64px';
  const overlayToggle = ctx.header.addToggle({
    icon: 'labels',
    title: t('multiview.overlay'),
    value: model.overlay,
    onChange: (on) => {
      model.overlay = !!on;
      persist();
    },
  });
  ctx.header.addSpacer();
  const buildButton = ctx.header.addButton({
    icon: 'grid',
    label: t('multiview.build'),
    title: t('multiview.build.title'),
    onClick: buildGrid,
  });
  // Stable handles for the browser test and DevTools; the header has no other way to address a control.
  layoutSel.el.dataset.mvLayout = '';
  targetSel.el.dataset.mvTargetChannel = '';
  targetLayer.el.dataset.mvTargetLayer = '';
  overlayToggle.el.dataset.mvOverlay = '';
  buildButton.el.dataset.mvBuild = '';

  // ── the selected channel: its layer records drive the cells ──
  function onLayerKey(key, value) {
    const m = /^playout\.([^.]+)\.layer\.([1-9][0-9]{0,8})\.(.+)$/.exec(key);
    if (!m || m[1] !== model.channel) return;
    const n = Number(m[2]);
    let props = layers.get(n);
    if (value === undefined) {
      if (!props) return;
      props.delete(m[3]);
      if (!props.size) layers.delete(n);
    } else {
      if (!props) layers.set(n, (props = new Map()));
      props.set(m[3], value);
    }
    scheduleRender();
  }

  function watchLayers() {
    layersOff?.();
    layersOff = null;
    layers.clear();
    if (model.channel) layersOff = ctx.kv.watch(`playout.${model.channel}.layer.>`, onLayerKey);
  }

  function applyChannel(id) {
    const next = typeof id === 'string' && channels.has(id) ? id : null;
    const changed = next !== model.channel;
    model.channel = next;
    picker.setValue(next);
    // The target defaults to the first channel by order (the program), not necessarily the multiview itself;
    // before the channel replay the saved target is kept as it is.
    if (channels.size && (!model.target.channel || !channels.has(model.target.channel))) {
      setTargetChannel(channelList()[0]?.id ?? next, { save: false });
    }
    // The saved cells belong to the saved channel; a switch starts from the new channel's own layers.
    if (changed) model.cells = [];
    persist();
    if (changed || !layersOff) watchLayers();
    if (changed) preview.setTarget(next);
    renderCells();
    layoutHit();
  }

  function setTargetChannel(id, { save = true } = {}) {
    const next = typeof id === 'string' && channels.has(id) ? id : null;
    if (next === model.target.channel) return;
    model.target.channel = next;
    if (targetSel.value !== (next ?? '')) targetSel.value = next ?? '';
    if (save) persist();
  }

  const channelList = () =>
    [...channels.values()].sort(
      (a, b) => (Number(a.order) || 0) - (Number(b.order) || 0) || channelName(a.id).localeCompare(channelName(b.id)),
    );

  function syncTargetOptions() {
    const list = channelList();
    targetSel.setOptions(list.map((c) => ({ value: c.id, label: channelName(c.id) })));
    if (!model.target.channel || !channels.has(model.target.channel)) setTargetChannel(list[0]?.id ?? model.channel);
    targetSel.value = model.target.channel ?? '';
    targetSel.el.disabled = list.length === 0;
    if (document.activeElement !== targetLayer.el) targetLayer.value = String(model.target.layer);
  }

  // ── cells: the video's letterboxed picture, with one region per layout cell ──
  function cellProducer(i) {
    const current = layers.get(i + 1)?.get('producer');
    if (isObj(current)) return current;
    const savedCell = model.cells[i];
    return isObj(savedCell) ? savedCell : null;
  }

  function cellLabel(i, producer) {
    const label = layers.get(i + 1)?.get('label');
    if (typeof label === 'string' && label) return label;
    return producerLabel(producer, { inputName, channelName });
  }

  function take(producer) {
    if (!model.target.channel) return void ctx.toast(t('multiview.noTarget'), 'warn');
    ctx.kv.write(targetKey('next'), clone(producer), { message: t('multiview.writeError') });
  }

  function cut() {
    if (!model.target.channel) return void ctx.toast(t('multiview.noTarget'), 'warn');
    const ok = ctx.commands.run('playout.cut', { channel: model.target.channel, layer: model.target.layer });
    if (!ok) ctx.toast(t('multiview.notRunning'), 'warn');
  }

  function renderCells() {
    const rects = layoutCells(model.layout);
    const nodes = rects.map((rect, i) => {
      const producer = cellProducer(i);
      const style = `left:${rect.x * 100}%;top:${rect.y * 100}%;width:${rect.width * 100}%;height:${rect.height * 100}%`;
      if (!isObj(producer)) return h('div', { class: 'mv-cell', style, 'data-cell': i + 1, 'data-empty': '', 'aria-hidden': 'true' });
      const label = cellLabel(i, producer);
      const button = h('button', {
        type: 'button',
        class: 'mv-cell',
        style,
        'data-cell': i + 1,
        'data-producer': producer.type ?? '',
        title: label,
        'aria-label': label,
      });
      button.addEventListener('click', () => take(producer));
      button.addEventListener('dblclick', () => cut());
      return button;
    });
    hit.replaceChildren(...nodes);
    hint.hidden = !!model.channel;
    hit.hidden = !model.channel;
    buildButton.setDisabled(!model.channel);
    layoutHit();
  }

  const scheduleRender = rafThrottle(renderCells);

  /** The video's letterboxed picture area (`frameRect` is the same contain geometry the preview uses). */
  function layoutHit() {
    const channel = channels.get(model.channel);
    const cw = Number(channel?.width) > 0 ? Number(channel.width) : 16;
    const ch = Number(channel?.height) > 0 ? Number(channel.height) : 9;
    const rect = frameRect(stage, cw / ch);
    hit.style.left = `${rect.x}px`;
    hit.style.top = `${rect.y}px`;
    hit.style.width = `${rect.w}px`;
    hit.style.height = `${rect.h}px`;
  }

  const resize = () => layoutHit();
  const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null;
  resizeObserver?.observe(stage);
  window.addEventListener('resize', resize);

  function buildGrid() {
    if (!model.channel) return void ctx.toast(t('multiview.noChannel'), 'warn');
    const rects = layoutCells(model.layout);
    const cells = rects.map((_, i) => {
      const producer = cellProducer(i);
      return isObj(producer) ? clone(producer) : null;
    });
    model.cells = cells;
    persist();
    // A failed grid request is reported by the command bridge; a missing handler (the backend is down) is not.
    if (!ctx.commands.run('playout.grid', { channel: model.channel, layout: model.layout, cells, overlay: model.overlay })) {
      ctx.toast(t('multiview.notRunning'), 'warn');
    }
  }

  // ── watches: channels, inputs, then the selected channel's layers ──
  const settleChannels = () => {
    const list = channelList();
    const valid = model.channel && channels.has(model.channel) ? model.channel : null;
    if (valid) applyChannel(valid);
    else applyChannel(list[0]?.id ?? null);
    syncTargetOptions();
  };
  const offChannels = ctx.kv.watch('channel.playout.*', (key, value) => {
    const id = key.slice('channel.playout.'.length);
    if (value === undefined) channels.delete(id);
    else channels.set(id, { ...value, id });
    // The initial replay arrives one channel at a time; the picker must not auto-select the first one before the
    // saved channel is in the map (the panel's own settle step below picks the channel).
    picker.setChannels(channelList(), { notify: false });
    if (channelsReady) {
      if (model.channel && !channels.has(model.channel)) applyChannel(channelList()[0]?.id ?? null);
      syncTargetOptions();
    }
    scheduleRender();
  });
  offChannels.ready.then(() => {
    channelsReady = true;
    settleChannels();
  });

  ctx.kv.watch('playout.input.*', (key, value) => {
    const id = key.slice('playout.input.'.length);
    if (value === undefined) inputs.delete(id);
    else inputs.set(id, value);
    scheduleRender();
  });

  ctx.backend.onChange((up) => root.classList.toggle('offline', !up));
  ctx.addDisposer(() => {
    layersOff?.();
    resizeObserver?.disconnect();
    window.removeEventListener('resize', resize);
  });

  persist();
  renderCells();
  if (model.channel && channels.has(model.channel)) applyChannel(model.channel);
  preview.setTarget(model.channel);
  return () => layersOff?.();
}
