/**
 * Playout Multiview panel (GSTREAMER.md §3 T33): one view for switching.
 *
 * The **Channel** view is the WHEP picture of a multiview channel with hit regions for its cells, and a layout
 * editor that runs `command.playout.grid`; a cell click stages its producer on the target layer, a double-click
 * cuts it. The **Inputs** view is the switching multiview: one live WHEP preview per `playout.input.<i>` (`input/<i>`
 * is a WHEP target of its own), in operator order, with the input's status and a red/green bar for the target
 * layer's program/next. A card click stages the input on the target layer, a double-click cuts it.
 *
 * The target is `{ channel, layer }`: `playout.<target.channel>.layer.<target.layer>.next` is the staged side and
 * `producer` the program side. The channel view's video is muted and object-fit: contain; its hit regions sit
 * exactly on the letterboxed picture. The engine may be offline: previews stay black and clicks still write KV.
 *
 * `ctx.state` holds `{ mode, channel, layout, target: { channel, layer }, overlay, cells }`; every watch, WHEP
 * client, ResizeObserver and listener is released on unmount. Channel cells are 1…n, layer n (the `grid`
 * convention); layer 17 is the overlay page, not a cell.
 */
export const icon = 'grid'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)
import { cellCount, FULL_FRAME, isLayout, isOverlayPage, layoutCells, layoutNames, OVERLAY_LAYER, producerLabel } from '../multiview.js';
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
.mv-cell-label { display:none; position:absolute; left:0; top:0; max-width:calc(100% - 4px); padding:2px 5px;
  overflow:hidden; color:#fff; background:rgba(0,0,0,.64); font:700 10.5px/1.25 var(--sans);
  letter-spacing:.02em; white-space:nowrap; text-overflow:ellipsis; }
.mv-hit.labels .mv-cell { box-shadow:inset 0 0 0 1px rgba(255,255,255,.18); }
.mv-hit.labels .mv-cell.pgm { box-shadow:inset 0 0 0 2px var(--tally); }
.mv-hit.labels .mv-cell.pvw { box-shadow:inset 0 0 0 2px var(--ok); }
.mv-hit.labels .mv-cell-label { display:block; }
.mv-hint { position:absolute; inset:0; display:flex; align-items:center; justify-content:center;
  color:var(--text-dim); font:12px/1.5 var(--sans); pointer-events:none; }
.mv-hint[hidden] { display:none; }
.mv-inputs { flex:1; min-height:0; position:relative; overflow:hidden; }
.mv-inputs[hidden] { display:none; }
.mv-grid { position:absolute; background:#000; }
.mv-note { flex:none; display:none; align-items:center; padding:4px 8px;
  background:color-mix(in srgb, var(--warn) 16%, var(--bg)); border-bottom:1px solid color-mix(in srgb, var(--warn) 55%, transparent);
  color:var(--warn); font:600 10.5px/1.3 var(--sans); }
.mv-note.show { display:flex; }
.mv-in { position:absolute; box-sizing:border-box; overflow:hidden; min-width:0; min-height:0; background:#000;
  outline:none; cursor:pointer; container-type:size; box-shadow:inset 0 0 0 1px var(--border); }
.mv-in::before { content:''; position:absolute; left:0; top:0; bottom:0; width:3px; z-index:3; background:transparent; pointer-events:none; }
.mv-in.pgm::before { background:var(--tally); }
.mv-in.pvw::before { background:var(--ok); }
.mv-in:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; z-index:4; }
.mv-in .plv { position:absolute; inset:0; }
.mv-in-bar { position:absolute; left:0; right:0; bottom:0; z-index:2; display:flex; align-items:center; gap:6px;
  min-width:0; padding:3px 6px; background:var(--bg-deep); border-top:1px solid var(--border); }
.mv-in-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font:700 11px/1.2 var(--sans); color:var(--text); }
.mv-in-kind { flex:none; font:600 9px/1 var(--sans); letter-spacing:.08em; text-transform:uppercase; color:var(--text-faint); }
.mv-in-state { flex:none; margin-left:auto; font:10px/1.2 var(--mono); color:var(--text-dim); white-space:nowrap; }
.mv-in-state.error { color:var(--err-text); }
.mv-in[hidden] { display:none; }
.mv-in-empty { position:absolute; inset:0; display:flex; align-items:center; justify-content:center; padding:12px;
  color:var(--text-dim); font:12px/1.5 var(--sans); }
.mv-in-empty[hidden] { display:none; }
.mv-in-off { position:absolute; inset:0; z-index:1; display:flex; align-items:center; justify-content:center;
  color:var(--text-faint); opacity:.6; pointer-events:none; }
.mv-in-off[hidden] { display:none; }
@container (max-width: 170px) {
  .mv-in-kind, .mv-in-state { display:none; }
}
@container (max-height: 90px) {
  .mv-in-bar { padding:2px 4px; }
}
`;

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const integer = (v, fallback) => (Number.isInteger(v) && v >= 1 ? v : fallback);
const INPUT_KEY = /^playout\.input\.([^.]+)(?:\.(status|tally))?$/;
const STATE_LED = { idle: '', starting: 'warn', connecting: 'warn', live: 'ok', retry: 'warn', lost: 'warn', error: 'err', unavailable: 'warn' };

/** A status state in the panel's language; an unknown state falls back to its token, not a locale key. */
function stateLabel(t, state) {
  const key = `state.${state}`;
  const text = t(key);
  return text === key ? String(state ?? 'idle') : text;
}

export function mount(el, ctx) {
  const { h, rafThrottle } = ctx.ui;
  const { t } = ctx;
  const saved = ctx.state.get() ?? {};
  const model = {
    mode: saved.mode === 'channel' ? 'channel' : 'inputs',
    previews: saved.previews === true,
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
  const statuses = new Map(); // input id → playout.input.<i>.status
  const tallies = new Map(); // input id → playout.input.<i>.tally
  const layers = new Map(); // layer number → Map(prop → value)
  const targetValues = new Map(); // the target layer's prop → value (producer, next, live, …)
  const cards = new Map(); // input id → { el, preview, name, kind, state, led }
  let cardsSig = '';
  let channelsReady = false;
  let engineBrowser = false; // the engine can composite overlay.html itself (cefsrc/wpesrc)
  let layersOff = null;
  let targetOff = null;

  const root = h('div', { class: 'mv' }, h('style', {}, CSS));
  const offline = h('div', { class: 'mv-offline' }, h('sc-led', { state: 'warn', pulse: '' }), t('offline'));
  // The channel view's shared WHEP preview (T31): its stage, video and letterboxed frame; its own
  // ResizeObserver starts the session once the pane is visible and releases it on a hidden tab or unmount.
  const preview = createPreview(ctx, { label: t('panels.multiview') });
  const stage = preview.stage;
  stage.classList.add('mv-stage');
  const hit = h('div', { class: 'mv-hit' });
  preview.overlay.append(hit);
  const hint = h('div', { class: 'mv-hint' }, t('multiview.noChannel'));
  stage.append(hint);
  // The inputs view: one WHEP preview per `playout.input.<i>` (the `input/<i>` target), arranged in the
  // selected layout's cells (the same `multiview.js` rectangles as the channel grid).
  const inputNote = h('div', { class: 'mv-note', role: 'status' });
  const inputView = h('div', { class: 'mv-inputs' });
  const inputGrid = h('div', { class: 'mv-grid', role: 'group', 'aria-label': t('multiview.modeInputs') });
  const inputEmpty = h('div', { class: 'mv-in-empty' }, t('multiview.inputsEmpty'));
  inputGrid.append(inputEmpty);
  inputView.append(inputGrid);
  inputView.hidden = true;
  root.append(offline, stage, inputNote, inputView);
  el.append(root);

  const channelName = (id) => String(channels.get(id)?.name || id || '');
  const inputName = (id) => (isObj(inputs.get(id)) ? String(inputs.get(id).name || id) : null);
  const targetKey = (prop) => `playout.${model.target.channel}.layer.${model.target.layer}.${prop}`;

  const persist = () =>
    ctx.state.set({
      mode: model.mode,
      previews: model.previews,
      channel: model.channel,
      layout: model.layout,
      target: { channel: model.target.channel, layer: model.target.layer },
      overlay: model.overlay,
      cells: model.cells,
    });

  // ── header: view, channel, layout, the target bus, the overlay view toggle, then Build ──
  const modeSel = ctx.header.addSelect({
    title: t('multiview.mode'),
    options: [
      { value: 'channel', label: t('multiview.modeChannel') },
      { value: 'inputs', label: t('multiview.modeInputs') },
    ],
    value: model.mode,
    onChange: (mode) => {
      if (mode !== 'channel' && mode !== 'inputs') return;
      model.mode = mode;
      persist();
      applyMode();
    },
  });
  const picker = ctx.ui.channelPicker(ctx, {
    ext: 'playout',
    value: model.channel,
    onChange: (id) => applyChannel(id),
    title: t('multiview.channel'),
  });
  picker.el.dataset.mvChannel = '';
  const layoutSel = ctx.header.addSelect({
    title: t('multiview.layout'),
    options: layoutNames.map((name) => ({ value: name, label: `${name} (${cellCount(name)})` })),
    value: model.layout,
    onChange: (name) => {
      if (!isLayout(name) || name === model.layout) return;
      model.layout = name;
      persist();
      renderCells();
      renderInputs();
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
      watchTarget();
      scheduleInputs();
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
  const previewsToggle = ctx.header.addToggle({
    icon: 'preview',
    title: t('multiview.previews.title'),
    value: model.previews,
    onChange: (on) => {
      model.previews = !!on;
      persist();
      renderInputs();
    },
  });
  ctx.header.addSpacer();
  const buildButton = ctx.header.addButton({
    icon: 'grid',
    label: t('multiview.build'),
    title: t('multiview.build.title'),
    onClick: () => (model.mode === 'inputs' ? composeInputs() : buildGrid()),
  });
  const optionsMenu = ctx.header.addMenu({
    icon: 'more',
    title: t('multiview.options'),
    items: () => [
      { icon: 'frame', label: t('multiview.resetTarget'), title: t('multiview.resetTarget.title'), onClick: resetTargetTransform },
      { icon: 'fit', label: t('multiview.fitTarget'), title: t('multiview.fitTarget.title'), onClick: fitTargetToSource },
      '-',
      { icon: 'trash', label: t('multiview.clearGrid'), title: t('multiview.clearGrid.title'), onClick: clearGrid },
    ],
  });
  // Stable handles for the browser test and DevTools; the header has no other way to address a control.
  modeSel.el.dataset.mvMode = '';
  layoutSel.el.dataset.mvLayout = '';
  targetSel.el.dataset.mvTargetChannel = '';
  targetLayer.el.dataset.mvTargetLayer = '';
  overlayToggle.el.dataset.mvOverlay = '';
  previewsToggle.el.dataset.mvPreviews = '';
  buildButton.el.dataset.mvBuild = '';
  optionsMenu.el.dataset.mvOptions = '';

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
    watchTarget();
    layoutInputs();
    scheduleInputs();
  }

  const channelList = () =>
    [...channels.values()].sort(
      (a, b) => (Number(a.order) || 0) - (Number(b.order) || 0) || channelName(a.id).localeCompare(channelName(b.id)),
    );

  /** A fresh panel opens on a channel that is named for a multiview, not on the program channel. */
  const defaultChannel = () => {
    const list = channelList();
    const named = list.find((c) => /multi|^mv$/i.test(c.id) || /multiview/i.test(channelName(c.id)));
    return (named ?? list[0])?.id ?? null;
  };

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

  /**
   * A take changes the producer, not the layer's transform. A layer reused after a grid build can still carry
   * a cell's scale, rotation or crop, which makes a switched input small or deformed; this restores full frame.
   */
  function resetTargetTransform() {
    if (!model.target.channel) return void ctx.toast(t('multiview.noTarget'), 'warn');
    ctx.kv.write(targetKey('transform'), clone(FULL_FRAME), { message: t('multiview.writeError') });
  }

  /** The producer's source aspect (width / height), from its record/status (page producers carry their size). */
  function sourceAspect(producer) {
    if (!isObj(producer)) return null;
    if (producer.type === 'page') {
      return Number.isInteger(producer.width) && Number.isInteger(producer.height) && producer.width > 0 && producer.height > 0
        ? producer.width / producer.height
        : null;
    }
    if (producer.type === 'route') {
      const channel = channels.get(producer.channel);
      return isObj(channel) && Number.isInteger(channel.width) && Number.isInteger(channel.height) && channel.width > 0 && channel.height > 0
        ? channel.width / channel.height
        : null;
    }
    if (producer.type !== 'input') return null;
    const record = inputs.get(producer.input);
    if (!isObj(record)) return null;
    const video = isObj(statuses.get(producer.input)?.video) ? statuses.get(producer.input).video : null;
    if (Number.isFinite(video?.width) && Number.isFinite(video?.height) && video.width > 0 && video.height > 0) {
      return video.width / video.height;
    }
    // The capture mode is the explicit source shape; a stale aspect hint must not override it.
    if (record.kind === 'device') {
      const mode = /^(\d{2,4})x(\d{2,4})(?:@\d{1,3})?$/.exec(String(record.deviceMode ?? '').trim());
      if (mode) return Number(mode[1]) / Number(mode[2]);
    }
    if (Number.isFinite(record.aspect) && record.aspect > 0) return record.aspect;
    // A colour input is a 16:9 frame (the graph's capsfilter), live or not.
    if (record.kind === 'color') return 16 / 9;
    return record.kind === 'page' && Number.isInteger(record.width) && Number.isInteger(record.height) && record.width > 0 && record.height > 0
      ? record.width / record.height
      : null;
  }

  /** Contain the target producer in the whole target frame, preserving its aspect (pillarbox/letterbox). */
  function fitTargetToSource() {
    if (!model.target.channel) return void ctx.toast(t('multiview.noTarget'), 'warn');
    const aspect = sourceAspect(targetValues.get('producer'));
    if (!aspect) return void ctx.toast(t('multiview.noAspect'), 'warn');
    const channel = channels.get(model.target.channel);
    const frame = (Number.isFinite(channel?.width) ? channel.width : 1920) / (Number.isFinite(channel?.height) ? channel.height : 1080);
    let width = 1;
    let height = 1;
    if (aspect > frame) height = frame / aspect;
    else width = aspect / frame;
    ctx.kv.write(targetKey('transform'), { x: (1 - width) / 2, y: (1 - height) / 2, width, height, opacity: 1 }, {
      message: t('multiview.writeError'),
    });
  }

  /** Remove the channel's grid cells (the current and last built layout counts) and its own overlay page. */
  async function clearGrid() {
    if (!model.channel) return void ctx.toast(t('multiview.noChannel'), 'warn');
    const count = Math.max(layoutCells(model.layout).length, model.cells.length);
    const ok = await ctx.ui.confirmDialog({
      title: t('multiview.clearGrid'),
      message: t('multiview.clearGrid.message', { n: count, channel: channelName(model.channel) }),
      okLabel: t('multiview.clearGrid.ok'),
      cancelLabel: t('multiview.cancel'),
      danger: true,
    });
    if (!ok) return;
    let sent = false;
    for (let layer = 1; layer <= count; layer += 1) sent = ctx.commands.run('playout.clear', { channel: model.channel, layer }) || sent;
    if (isOverlayPage(layers.get(OVERLAY_LAYER)?.get('producer'))) {
      sent = ctx.commands.run('playout.clear', { channel: model.channel, layer: OVERLAY_LAYER }) || sent;
    }
    if (!sent) return void ctx.toast(t('multiview.notRunning'), 'warn');
    model.cells = [];
    persist();
    renderCells();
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
      button.append(h('span', { class: 'mv-cell-label' }, label));
      const tally = producer.type === 'input' ? tallies.get(producer.input) : null;
      const program = isObj(tally) && Array.isArray(tally.program) && tally.program.length > 0;
      const preview = isObj(tally) && Array.isArray(tally.preview) && tally.preview.length > 0;
      if (program) button.classList.add('pgm');
      else if (preview) button.classList.add('pvw');
      button.addEventListener('click', () => take(producer));
      button.addEventListener('dblclick', () => cut());
      return button;
    });
    hit.replaceChildren(...nodes);
    // overlay.html needs an engine browser source (cefsrc/wpesrc) and its own page layer. Without both, draw
    // the same labels and tally borders here over the WHEP picture, so the multiview stays usable.
    const overlayPage = layers.get(OVERLAY_LAYER);
    const engineOverlay = engineBrowser && isOverlayPage(overlayPage?.get('producer')) && overlayPage.get('on') !== false;
    hit.classList.toggle('labels', model.overlay && !engineOverlay && !!model.channel);
    hint.hidden = !!model.channel;
    hit.hidden = !model.channel;
    if (model.mode !== 'inputs') buildButton.setDisabled(!model.channel);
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

  /** The input grid's 16:9 (or the target channel's aspect) letterboxed frame. */
  function layoutInputs() {
    const target = channels.get(model.target.channel);
    const w = Number(target?.width) > 0 ? Number(target.width) : 16;
    const h = Number(target?.height) > 0 ? Number(target.height) : 9;
    const rect = frameRect(inputView, w / h);
    inputGrid.style.left = `${rect.x}px`;
    inputGrid.style.top = `${rect.y}px`;
    inputGrid.style.width = `${rect.w}px`;
    inputGrid.style.height = `${rect.h}px`;
  }

  const resize = () => {
    layoutHit();
    layoutInputs();
  };
  const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null;
  resizeObserver?.observe(stage);
  resizeObserver?.observe(inputView);
  window.addEventListener('resize', resize);

  /** The inputs in their operator order: `[id, record]`. */
  function inputList() {
    return [...inputs.entries()]
      .filter(([, rec]) => isObj(rec))
      .sort(
        ([a, ra], [b, rb]) =>
          (Number(ra.order) || 0) - (Number(rb.order) || 0) || String(ra.name ?? a).localeCompare(String(rb.name ?? b)) || a.localeCompare(b),
      );
  }

  /** The inputs in their operator order, as producers. */
  function inputProducers() {
    return inputList().map(([id]) => ({ type: 'input', input: id }));
  }

  const producerInput = (producer) =>
    isObj(producer) && producer.type === 'input' && typeof producer.input === 'string' ? producer.input : null;

  /** The target layer's program side is this input and the layer is on. */
  const onProgram = (id) => targetValues.get('on') !== false && producerInput(targetValues.get('producer')) === id;

  /** The target layer's staged (next) side is this input. */
  const onPreview = (id) => producerInput(targetValues.get('next')) === id;

  /** Follow the target layer's own keys so the input cards mark program and next. */
  function watchTarget() {
    targetOff?.();
    targetOff = null;
    targetValues.clear();
    if (!model.target.channel) {
      scheduleInputs();
      return;
    }
    const prefix = `playout.${model.target.channel}.layer.${model.target.layer}.`;
    targetOff = ctx.kv.watch(`${prefix}>`, (key, value) => {
      const prop = key.slice(prefix.length);
      if (!prop || prop.includes('.')) return;
      if (value === undefined) targetValues.delete(prop);
      else targetValues.set(prop, value);
      scheduleInputs();
    });
  }

  function createInputCard(id) {
    const preview = createPreview(ctx, { target: `input/${id}`, label: inputName(id) ?? id });
    // The card is the control; the preview is its picture, not a second tab stop.
    preview.stage.tabIndex = -1;
    preview.stage.setAttribute('aria-hidden', 'true');
    const led = h('sc-led');
    const name = h('span', { class: 'mv-in-name' });
    const kind = h('span', { class: 'mv-in-kind' });
    const state = h('span', { class: 'mv-in-state' });
    const bar = h('div', { class: 'mv-in-bar' }, led, name, kind, state);
    const off = h('span', { class: 'mv-in-off', 'aria-hidden': 'true' }, ctx.ui.iconEl('preview', { size: 18 }));
    const cardEl = h('div', { class: 'mv-in', role: 'button', tabindex: '0', 'data-mv-input': id }, preview.stage, off, bar);
    const takeIt = () => take({ type: 'input', input: id });
    cardEl.addEventListener('click', takeIt);
    cardEl.addEventListener('dblclick', cut);
    cardEl.addEventListener('keydown', (e) => {
      if (e.target !== cardEl || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      takeIt();
    });
    return { el: cardEl, preview, led, name, kind, state, off };
  }

  function updateInputCard(card, id, rec) {
    const name = String(rec.name || id);
    const status = isObj(statuses.get(id)) ? statuses.get(id) : null;
    const state = typeof status?.state === 'string' ? status.state : 'idle';
    card.name.textContent = name;
    card.kind.textContent = rec.kind ? t(`kind.${rec.kind}`) : '';
    card.state.textContent = stateLabel(t, state);
    card.state.classList.toggle('error', state === 'error' || state === 'lost');
    const led = STATE_LED[state] ?? '';
    if (led) card.led.setAttribute('state', led);
    else card.led.removeAttribute('state');
    if (state === 'connecting') card.led.setAttribute('pulse', '');
    else card.led.removeAttribute('pulse');
    const program = onProgram(id);
    const preview = onPreview(id);
    card.el.classList.toggle('pgm', program);
    card.el.classList.toggle('pvw', preview);
    card.state.title = isObj(status) && status.error ? String(status.error) : '';
    card.el.title = t('multiview.inputTake', { name });
    card.el.setAttribute('aria-label', [name, program ? t('switcher.program') : null, preview ? t('switcher.preview') : null, card.el.title].filter(Boolean).join(' · '));
    if (isObj(status) && status.error) card.el.dataset.error = String(status.error);
    else delete card.el.dataset.error;
  }

  /** The inputs view: one card per layout cell, created once and updated in place (its WHEP session survives). */
  function renderInputs() {
    const list = inputList();
    const rects = layoutCells(model.layout);
    const sig = list.map(([id]) => id).join('|');
    if (sig !== cardsSig) {
      for (const [id, card] of cards) {
        if (inputs.has(id)) continue;
        card.preview.dispose();
        card.el.remove();
        cards.delete(id);
      }
      for (const [id] of list) if (!cards.has(id)) cards.set(id, createInputCard(id));
      cardsSig = sig;
      inputGrid.replaceChildren(...list.map(([id]) => cards.get(id).el), inputEmpty);
    }
    for (let i = 0; i < list.length; i += 1) {
      const [id, rec] = list[i];
      const card = cards.get(id);
      const rect = rects[i] ?? null;
      card.el.hidden = !rect;
      if (rect) {
        card.el.style.left = `${rect.x * 100}%`;
        card.el.style.top = `${rect.y * 100}%`;
        card.el.style.width = `${rect.width * 100}%`;
        card.el.style.height = `${rect.height * 100}%`;
      }
      updateInputCard(card, id, rec);
      const previewOn = model.mode === 'inputs' && model.previews && !!rect;
      card.preview.setEnabled(previewOn);
      card.off.hidden = previewOn || !rect;
    }
    const extra = Math.max(0, list.length - rects.length);
    inputNote.textContent = extra ? t('multiview.overflowHint', { n: extra, layout: model.layout }) : '';
    inputNote.classList.toggle('show', model.mode === 'inputs' && extra > 0);
    inputEmpty.hidden = list.length > 0;
    if (model.mode === 'inputs') buildButton.setDisabled(list.length === 0);
  }

  const scheduleInputs = rafThrottle(renderInputs);

  /** Show the selected view: channel (one WHEP of the mix with cell hits) or inputs (one WHEP per input). */
  function applyMode() {
    const inputsMode = model.mode === 'inputs';
    stage.hidden = inputsMode;
    inputView.hidden = !inputsMode;
    // Both views use the layout and overlay settings; the channel picker only applies to the composed view.
    picker.el.style.display = inputsMode ? 'none' : '';
    previewsToggle.el.style.display = inputsMode ? '' : 'none';
    buildButton.setLabel(inputsMode ? t('multiview.compose') : t('multiview.build'));
    buildButton.setTitle(inputsMode ? t('multiview.compose.title') : t('multiview.build.title'));
    preview.setEnabled(!inputsMode);
    if (!inputsMode) layoutHit();
    else layoutInputs();
    renderInputs(); // positions, the overflow note, the compose state and the previews the view allows
  }

  /**
   * The layout's cells: the channel's own layers first, then the unused inputs in the empty cells, in their
   * operator order. A fresh multiview channel therefore builds with every input that fits, not an empty grid.
   */
  function buildCells(rects) {
    const cells = rects.map((_, i) => {
      const producer = cellProducer(i);
      return isObj(producer) ? clone(producer) : null;
    });
    const used = new Set();
    for (const cell of cells) if (cell?.type === 'input' && typeof cell.input === 'string') used.add(cell.input);
    const spare = inputProducers().filter((p) => !used.has(p.input));
    let next = 0;
    for (let i = 0; i < cells.length && next < spare.length; i += 1) {
      if (cells[i] === null) cells[i] = spare[next++];
    }
    return { cells, unused: spare.length - next };
  }

  /**
   * Layers above the grid that are on and carry a producer: they would cover the multiview. The overlay page
   * is part of the grid, and the stinger layer (2000+) is above it on purpose, so neither is a warning.
   */
  function layersAbove(rects) {
    return [...layers.entries()]
      .filter(([n, props]) => n > rects.length && n !== OVERLAY_LAYER && n < 2000 && props.get('on') !== false && isObj(props.get('producer')))
      .map(([n]) => n)
      .sort((a, b) => a - b);
  }

  /**
   * Compose every input into the dedicated GStreamer multiview channel (`command.playout.multiview`), then show
   * that channel: its `view` page, a screen output or any stream output all carry the same one composed picture.
   */
  async function composeInputs() {
    const list = inputList();
    if (!list.length) return void ctx.toast(t('multiview.noInputs'), 'warn');
    // A selected layout that fits is kept; one that does not lets the command choose a fitting layout.
    const fits = layoutCells(model.layout).length >= list.length;
    const dedicated = channelList().find((c) => /multi|^mv$/i.test(c.id) || /multiview/i.test(channelName(c.id)));
    let reply;
    try {
      reply = await ctx.bus.request(
        'command.playout.multiview',
        {
          ...(dedicated ? { channel: dedicated.id } : {}),
          ...(fits ? { layout: model.layout } : {}),
          overlay: model.overlay && engineBrowser,
        },
        { timeout: 10_000 },
      );
    } catch (err) {
      return void ctx.toast(err?.message ?? t('multiview.notRunning'), 'error');
    }
    if (Number.isInteger(reply?.inputs) && reply.inputs < list.length) {
      ctx.toast(t('multiview.overflow', { n: list.length - reply.inputs, layout: reply.layout ?? model.layout }), 'warn');
    }
    const id = typeof reply?.channel === 'string' && reply.channel ? reply.channel : 'multiview';
    let record = await ctx.kv.fetch(`channel.playout.${id}`).catch(() => null);
    if (!isObj(record)) {
      await new Promise((resolve) => setTimeout(resolve, 120)); // the command's channel write may still be in flight
      record = await ctx.kv.fetch(`channel.playout.${id}`).catch(() => null);
    }
    if (isObj(record)) channels.set(id, { ...record, id });
    if (isLayout(reply?.layout)) {
      model.layout = reply.layout;
      layoutSel.value = reply.layout;
    }
    model.channel = id;
    model.mode = 'channel';
    modeSel.value = 'channel';
    persist();
    picker.setChannels(channelList(), { notify: false });
    applyChannel(id);
    applyMode();
    ctx.toast(t('multiview.composed', { channel: channelName(id) }), 'ok');
  }

  async function buildGrid() {
    if (!model.channel) return void ctx.toast(t('multiview.noChannel'), 'warn');
    const rects = layoutCells(model.layout);
    const { cells, unused } = buildCells(rects);
    // Building into the program channel is a common mistake: its program, key and black layers sit above the
    // grid (layers 1…n), so the multiview would be hidden behind them.
    const above = layersAbove(rects);
    if (above.length) {
      const ok = await ctx.ui.confirmDialog({
        title: t('multiview.coveredTitle'),
        message: t('multiview.covered', { layers: above.join(', ') }),
        okLabel: t('multiview.buildAnyway'),
        cancelLabel: t('multiview.cancel'),
        danger: true,
      });
      if (!ok) return;
    }
    model.cells = cells;
    persist();
    // A failed grid request is reported by the command bridge; a missing handler (the backend is down) is not.
    const overlay = model.overlay && engineBrowser;
    if (!ctx.commands.run('playout.grid', { channel: model.channel, layout: model.layout, cells, overlay })) {
      ctx.toast(t('multiview.notRunning'), 'warn');
      return;
    }
    if (unused > 0) ctx.toast(t('multiview.overflow', { n: unused, layout: model.layout }), 'warn');
  }

  // ── watches: channels, inputs, then the selected channel's layers ──
  const settleChannels = () => {
    const valid = model.channel && channels.has(model.channel) ? model.channel : null;
    if (valid) applyChannel(valid);
    else applyChannel(defaultChannel());
    syncTargetOptions();
  };
  const offChannels = ctx.kv.watch('channel.playout.*', (key, value) => {
    const id = key.slice('channel.playout.'.length);
    if (value === undefined) channels.delete(id);
    else channels.set(id, { ...value, id });
    // The initial replay arrives one channel at a time; the picker must not auto-select the first one before the
    // saved channel is in the map (the panel's own settle step below picks the channel).
    picker.setChannels(channelList(), { notify: false, keep: !channelsReady });
    if (channelsReady) {
      if (model.channel && !channels.has(model.channel)) applyChannel(defaultChannel());
      syncTargetOptions();
    }
    scheduleRender();
  });
  offChannels.ready.then(() => {
    channelsReady = true;
    settleChannels();
  });

  ctx.kv.watch('playout.input.>', (key, value) => {
    const m = INPUT_KEY.exec(key);
    if (!m) return;
    const id = m[1];
    const prop = m[2] ?? null;
    if (!prop) {
      if (value === undefined) inputs.delete(id);
      else inputs.set(id, value);
      scheduleRender();
    } else if (prop === 'status') {
      if (value === undefined) statuses.delete(id);
      else statuses.set(id, value);
    } else if (prop === 'tally') {
      if (value === undefined) tallies.delete(id);
      else tallies.set(id, value);
      scheduleRender();
    }
    scheduleInputs();
  });

  // The GStreamer overlay page (overlay.html) needs an engine browser source. Without one, the panel draws
  // the labels and tally borders itself over the channel WHEP.
  ctx.kv.watch('playout.engine', (_key, value) => {
    const next = isObj(value) && typeof value.browser === 'string' && value.browser.length > 0;
    overlayToggle.setTitle(next ? t('multiview.overlay') : t('multiview.overlay.panel'));
    if (next === engineBrowser) return;
    engineBrowser = next;
    scheduleRender();
  });

  ctx.backend.onChange((up) => root.classList.toggle('offline', !up));
  ctx.addDisposer(() => {
    layersOff?.();
    targetOff?.();
    for (const card of cards.values()) card.preview.dispose();
    resizeObserver?.disconnect();
    window.removeEventListener('resize', resize);
  });

  persist();
  renderCells();
  renderInputs();
  watchTarget();
  if (model.channel && channels.has(model.channel)) applyChannel(model.channel);
  preview.setTarget(model.channel);
  applyMode();
  return () => layersOff?.();
}
