/**
 * Playout Multiview panel: every input at a glance, and a click to switch.
 *
 * The view select says what is looked at. **Inputs** is this panel's own grid: one WHEP preview per
 * `playout/input/<i>`, with its status and a red/green frame for the target layer's program/next. A **multiview
 * channel** (its record has `multiview`) is one picture the engine composes, the same one its screens and outputs
 * show, with a hit region over each cell. Choosing "Multiview" when there is none makes one
 * (`playout/@command/multiview`). Nothing is built by hand in either view: both follow the inputs as they are added,
 * removed, renamed and moved, the channel in the backend. Only multiview channels are offered, so the picture of a
 * program cannot be replaced by a grid from here.
 *
 * A click stages the input on the target `{ channel, layer }` (`playout/<channel>/layer/<layer>/next`), a double-click
 * cuts it. The layout of the Inputs view is this panel's; that of a multiview is its channel's, the same for everyone.
 * The engine may be offline: previews stay black and clicks still write KV.
 *
 * `ctx.state` holds `{ mode, previews, channel, layout, target: { channel, layer } }` (`mode` only once the operator
 * chose a view: until then the panel opens on a multiview when there is one); every watch, WHEP client,
 * ResizeObserver and listener is released on unmount. Cell n is layer n; layer 17 is the overlay page, not a cell.
 */
export const icon = 'grid'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'monitor';
import { AUTO_LAYOUT, cellCount, FULL_FRAME, isLayout, isMultiview, isOverlayPage, layoutCells, layoutNames, OVERLAY_LAYER, producerLabel, resolveLayout } from '../multiview.js';
import { createPreview, frameRect } from '../preview.js';
import { byOrder, kindLabel, inputStateLabel } from '../common.js';
import { sourceAspect as aspectOf } from '../source-aspect.js';
import { watchNode } from '../node.js';
import { byOrderThenName, isObj, clone } from '@studio/util';

const CSS = `
.mv { position:relative; background:var(--bg); }
.mv-stage { position:relative; flex:1; min-height:0; }
.mv-hit { position:absolute; z-index:2; pointer-events:none; }
.mv-cell { position:absolute; box-sizing:border-box; border:0; border-radius:0; background:transparent; padding:0;
  pointer-events:auto; cursor:pointer; }
.mv-cell:hover, .mv-cell:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.mv-cell:focus-visible { z-index:1; }
.mv-cell:disabled { pointer-events:none; }
.mv-cell-label { display:none; position:absolute; left:0; top:0; max-width:calc(100% - 4px); padding:2px 5px;
  overflow:hidden; color:var(--text); background:color-mix(in srgb, var(--bg-deep) 64%, transparent); font:700 10.5px/1.25 var(--sans);
  letter-spacing:.02em; white-space:nowrap; text-overflow:ellipsis; }
.mv-hit.labels .mv-cell { box-shadow:inset 0 0 0 1px var(--border-strong); }
.mv-hit.labels .mv-cell.pgm { box-shadow:inset 0 0 0 2px var(--tally); }
.mv-hit.labels .mv-cell.pvw { box-shadow:inset 0 0 0 2px var(--ok); }
.mv-hit.labels .mv-cell:enabled .mv-cell-label { display:block; }
.mv-hint { position:absolute; inset:0; display:flex; align-items:center; justify-content:center; text-align:center; pointer-events:none; }
.mv-hint[hidden] { display:none; }
.mv-inputs { flex:1; min-height:0; position:relative; overflow:hidden; }
.mv-inputs[hidden] { display:none; }
.mv-grid { position:absolute; background:var(--bg-deep); }
.mv-in { position:absolute; box-sizing:border-box; overflow:hidden; min-width:0; min-height:0; background:var(--bg-deep);
  outline:none; cursor:pointer; container-type:size; box-shadow:inset 0 0 0 1px var(--border); }
/* The tally is a frame inside the cell: a bar on one side reads as its neighbour's. */
.mv-in::before { content:''; position:absolute; inset:0; z-index:3; border:3px solid transparent; pointer-events:none; }
.mv-in.pvw::before { border-color:var(--ok); }
.mv-in.pgm::before { border-color:var(--tally); }
.mv-in.pgm.pvw::before { border-bottom-color:var(--ok); } /* on both, like the Switcher's button */
.mv-in:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; z-index:4; }
.mv-in .plv { position:absolute; inset:0; }
.mv-in-bar { position:absolute; left:0; right:0; bottom:0; z-index:2; display:flex; align-items:center; gap:6px;
  min-width:0; padding:3px 8px 5px; background:var(--bg-deep); border-top:1px solid var(--border); }
.mv-in-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font:700 11px/1.2 var(--sans); color:var(--text); }
.mv-in-kind { flex:none; font:600 9px/1 var(--sans); letter-spacing:.08em; text-transform:uppercase; color:var(--text-faint); }
.mv-in-state { flex:none; margin-left:auto; font:10px/1.2 var(--mono); color:var(--text-dim); white-space:nowrap; }
.mv-in-state.error { color:var(--err-text); }
.mv-in[hidden] { display:none; }
.mv-in-empty { position:absolute; inset:0; display:flex; align-items:center; justify-content:center; text-align:center; }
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

const integer = (v, fallback) => (Number.isInteger(v) && v >= 1 ? v : fallback);
const INPUT_KEY = /^playout\/input\/([^\/]+)(?:\/(status|tally))?$/;

export function mount(el, ctx) {
  const { h, rafThrottle, Banner, Empty } = ctx.ui;
  const { t } = ctx;
  const saved = ctx.state.get() ?? {};
  const model = {
    mode: saved.mode === 'channel' || saved.mode === 'inputs' ? saved.mode : null, // null: not chosen yet
    previews: saved.previews === true,
    channel: typeof saved.channel === 'string' && saved.channel ? saved.channel : null,
    layout: isLayout(saved.layout) ? saved.layout : AUTO_LAYOUT, // of the Inputs view
    target: {
      channel: typeof saved.target?.channel === 'string' && saved.target.channel ? saved.target.channel : null,
      layer: integer(saved.target?.layer, 10),
    },
  };
  const channels = new Map(); // channel id → record
  const inputs = new Map(); // input id → record
  const statuses = new Map(); // input id → playout/input/<i>/status
  const tallies = new Map(); // input id → playout/input/<i>/tally
  const layers = new Map(); // layer number → Map(prop → value)
  const targetValues = new Map(); // the target layer's prop → value (producer, next, live, …)
  const regions = []; // cell index → { el, label } over the multiview picture
  const cards = new Map(); // input id → { el, preview, name, kind, state, led }
  let cardsSig = '';
  let channelsReady = false;
  let opening = null; // the multiview just asked for, shown once its record is here
  let devices = []; // the engine's capture devices, used for source-aspect fitting
  let engineBrowser = false; // the engine can composite overlay.html itself (its browser source is installed)
  let layersOff = null;
  let targetOff = null;

  const root = h('div', { class: 'mv sc-view' }, h('style', {}, CSS));
  const offline = Banner({ class: 'mv-offline', level: 'warn', hidden: true }, t('common.backendDown'));
  // The channel view's shared WHEP preview: its stage, video and letterboxed frame; its own
  // ResizeObserver starts the session once the pane is visible and releases it on a hidden tab or unmount.
  const preview = createPreview(ctx, { label: t('panels.multiview') });
  const stage = preview.stage;
  stage.classList.add('mv-stage');
  const hit = h('div', { class: 'mv-hit' });
  preview.overlay.append(hit);
  const hint = Empty(t('multiview.inputsEmpty'), null, { class: 'mv-hint' });
  stage.append(hint);
  // The inputs view: one WHEP preview per `playout/input/<i>` (the `input/<i>` target), arranged in the
  // selected layout's cells (the same `multiview.js` rectangles as the channel grid).
  const inputNoteText = h('span', {});
  const inputNote = Banner({ class: 'mv-note', level: 'warn', hidden: true }, inputNoteText);
  const inputView = h('div', { class: 'mv-inputs' });
  const inputGrid = h('div', { class: 'mv-grid', role: 'group', 'aria-label': t('multiview.viewInputs') });
  const inputEmpty = Empty(t('multiview.inputsEmpty'), null, { class: 'mv-in-empty' });
  inputGrid.append(inputEmpty);
  inputView.append(inputGrid);
  inputView.hidden = true;
  root.append(offline, inputNote, stage, inputView);
  el.append(root);

  const channelName = (id) => String(channels.get(id)?.name || id || '');
  const inputName = (id) => (isObj(inputs.get(id)) ? String(inputs.get(id).name || id) : null);
  const targetKey = (prop) => `playout/${model.target.channel}/layer/${model.target.layer}/${prop}`;

  const persist = () =>
    ctx.state.set({
      mode: model.mode,
      previews: model.previews,
      channel: model.channel,
      layout: model.layout,
      target: { channel: model.target.channel, layer: model.target.layer },
    });

  // ── what is looked at ──
  const showsChannel = () => model.mode === 'channel';
  const multiviews = () => channelList().filter(isMultiview);
  /** The layout setting of the view (`auto` or a name) and the one that is drawn for the inputs there are. */
  const layoutSetting = () => (showsChannel() ? channels.get(model.channel)?.multiview : model.layout) ?? AUTO_LAYOUT;
  const drawnLayout = () => resolveLayout(layoutSetting(), inputList().length);

  /** A change of the multiview itself is the backend's: it makes the channel, and keeps it. */
  async function askMultiview(arg) {
    try {
      return await ctx.commands.request('playout.multiview', arg, { timeout: 10_000 });
    } catch (err) {
      ctx.toast(err?.message ?? t('multiview.notRunning'), 'error');
      return null;
    }
  }

  // ── header: the view, its layout, where a click goes, then the view's toggle ──
  const viewSel = ctx.header.addSelect({ title: t('multiview.view'), onChange: (view) => selectView(view) });
  const layoutSel = ctx.header.addSelect({
    title: t('multiview.layout'),
    onChange: async (name) => {
      if (showsChannel()) {
        if (!(await askMultiview({ channel: model.channel, layout: name }))) syncHeader();
        return;
      }
      model.layout = name;
      persist();
      renderInputs();
    },
  });
  const sendsTo = ctx.header.addText(t('multiview.sendsTo'), { title: t('multiview.sendsTo.title') });
  sendsTo.el.style.paddingInline = '10px 4px';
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
    onChange: async (on) => {
      if (!(await askMultiview({ channel: model.channel, overlay: !!on }))) syncHeader();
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
  const optionsMenu = ctx.header.addMenu({
    icon: 'more',
    title: t('multiview.options'),
    items: () => [
      { icon: 'frame', label: t('multiview.resetTarget'), title: t('multiview.resetTarget.title'), onClick: resetTargetTransform },
      { icon: 'fit', label: t('multiview.fitTarget'), title: t('multiview.fitTarget.title'), onClick: fitTargetToSource },
    ],
  });
  // Stable handles for the browser test and DevTools; the header has no other way to address a control.
  viewSel.el.dataset.mvView = '';
  layoutSel.el.dataset.mvLayout = '';
  targetSel.el.dataset.mvTargetChannel = '';
  targetLayer.el.dataset.mvTargetLayer = '';
  overlayToggle.el.dataset.mvOverlay = '';
  previewsToggle.el.dataset.mvPreviews = '';
  optionsMenu.el.dataset.mvOptions = '';

  /** The options of a select, replaced only when they changed: an open list must not close under the pointer. */
  const drawnOptions = new Map(); // select → its options, as text
  function setOptions(sel, options, value) {
    const text = JSON.stringify(options);
    if (drawnOptions.get(sel) !== text) {
      sel.setOptions(options);
      drawnOptions.set(sel, text);
    }
    if (sel.value !== value) sel.value = value;
  }

  /** The view, layout and toggles as the records say. */
  function syncHeader() {
    const list = multiviews();
    setOptions(
      viewSel,
      [
        { value: 'inputs', label: t('multiview.viewInputs') },
        ...(list.length ? list.map((c) => ({ value: `channel/${c.id}`, label: channelName(c.id) })) : [{ value: 'new', label: t('panels.multiview') }]),
      ],
      opening && !list.length ? 'new' : showsChannel() ? `channel/${model.channel}` : 'inputs',
    );
    setOptions(
      layoutSel,
      [
        { value: AUTO_LAYOUT, label: t('multiview.layoutAuto', { layout: resolveLayout(AUTO_LAYOUT, inputList().length) }) },
        ...layoutNames.map((name) => ({ value: name, label: `${name} (${cellCount(name)})` })),
      ],
      layoutSetting(),
    );
    overlayToggle.value = channels.get(model.channel)?.overlay === true;
  }

  function selectView(view) {
    opening = null;
    if (view === 'new') return void makeMultiview();
    model.mode = view === 'inputs' ? 'inputs' : 'channel';
    if (view.startsWith('channel/')) showChannel(view.slice('channel/'.length));
    persist();
    applyMode();
  }

  /** The first multiview: the backend makes it, and the panel turns to it once its record has come. */
  async function makeMultiview() {
    const wanted = (opening = {});
    const reply = await askMultiview({});
    if (opening !== wanted) return; // another view was chosen meanwhile
    opening = reply?.channel ? { id: reply.channel } : null;
    if (opening) openMade();
    else syncHeader();
  }
  function openMade() {
    if (!opening?.id || !isMultiview(channels.get(opening.id))) return;
    selectView(`channel/${opening.id}`);
  }

  // ── the multiview channel: its layer records drive the cells ──
  function onLayerKey(key, value) {
    const m = /^playout\/([^\/]+)\/layer\/([1-9][0-9]{0,8})\/(.+)$/.exec(key);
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
    if (model.channel) layersOff = ctx.kv.watch(`playout/${model.channel}/layer/**`, onLayerKey);
  }

  function showChannel(id) {
    if (id === model.channel && layersOff) return;
    model.channel = id;
    watchLayers();
    preview.setTarget(id);
    renderCells();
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

  const channelList = () => [...channels.values()].sort(byOrderThenName);

  /** Where a click can go: any mix but a multiview, whose layers are its own. */
  function syncTargetOptions() {
    const mixes = channelList().filter((c) => !isMultiview(c));
    if (!mixes.some((c) => c.id === model.target.channel)) setTargetChannel(mixes[0]?.id ?? null);
    setOptions(targetSel, mixes.map((c) => ({ value: c.id, label: channelName(c.id) })), model.target.channel ?? '');
    targetSel.el.disabled = mixes.length === 0;
    if (document.activeElement !== targetLayer.el) targetLayer.value = String(model.target.layer);
  }

  // ── cells: the video's letterboxed picture, with one region per layout cell ──
  function cellProducer(i) {
    const producer = layers.get(i + 1)?.get('producer');
    return isObj(producer) ? producer : null;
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
    return aspectOf(producer, {
      channel: (id) => channels.get(id),
      input: (id) => inputs.get(id),
      status: (id) => statuses.get(id),
      devices,
    });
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

  /**
   * The region over cell i. It is kept while the records change: the first click of a double-click already changes the
   * tally, and a region replaced under the pointer would lose the second one, and the keyboard's focus.
   */
  function cellRegion(i) {
    const label = h('span', { class: 'mv-cell-label' });
    const button = h('button', { type: 'button', class: 'mv-cell', 'data-cell': i + 1 }, label);
    button.addEventListener('click', () => {
      const producer = cellProducer(i);
      if (producer) take(producer);
    });
    button.addEventListener('dblclick', cut);
    return { el: button, label };
  }

  function renderCells() {
    const rects = layoutCells(drawnLayout());
    while (regions.length > rects.length) regions.pop().el.remove();
    while (regions.length < rects.length) {
      const region = cellRegion(regions.length);
      regions.push(region);
      hit.append(region.el);
    }
    rects.forEach((rect, i) => {
      const { el, label } = regions[i];
      const producer = cellProducer(i);
      const name = producer ? cellLabel(i, producer) : '';
      Object.assign(el.style, { left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.width * 100}%`, height: `${rect.height * 100}%` });
      el.disabled = !producer;
      label.textContent = name;
      el.title = producer ? t('multiview.inputTake', { name }) : '';
      el.setAttribute('aria-label', name);
      const tally = producer?.type === 'input' ? tallies.get(producer.input) : null;
      const program = Array.isArray(tally?.program) && tally.program.length > 0;
      el.classList.toggle('pgm', program);
      el.classList.toggle('pvw', !program && Array.isArray(tally?.preview) && tally.preview.length > 0);
    });
    // overlay.html needs the engine's browser source and its own page layer. Without both, draw
    // the same labels and tally borders here over the WHEP picture, so the multiview stays usable.
    const overlayPage = layers.get(OVERLAY_LAYER);
    const engineOverlay = engineBrowser && isOverlayPage(overlayPage?.get('producer')) && overlayPage.get('on') !== false;
    hit.classList.toggle('labels', channels.get(model.channel)?.overlay === true && !engineOverlay);
    hint.hidden = inputs.size > 0;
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
    return [...inputs.entries()].filter(([, rec]) => isObj(rec)).sort(byOrder);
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
    const prefix = `playout/${model.target.channel}/layer/${model.target.layer}/`;
    targetOff = ctx.kv.watch(`${prefix}**`, (key, value) => {
      const prop = key.slice(prefix.length);
      if (!prop || prop.includes('/')) return;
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
    card.kind.textContent = kindLabel(t, rec);
    card.state.textContent = inputStateLabel(t, state);
    card.state.classList.toggle('error', state === 'error' || state === 'lost');
    const led = ctx.ui.healthLevel(state);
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
    const layout = drawnLayout();
    const rects = layoutCells(layout);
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
      const previewOn = !showsChannel() && model.previews && !!rect;
      card.preview.setEnabled(previewOn);
      card.off.hidden = previewOn || !rect;
    }
    const extra = Math.max(0, list.length - rects.length);
    inputNoteText.textContent = extra ? t(layoutSetting() === AUTO_LAYOUT || layout === '4x4' ? 'multiview.overflowMost' : 'multiview.overflow', { n: extra }) : '';
    inputNote.hidden = !extra;
    inputEmpty.hidden = list.length > 0;
    syncHeader();
  }

  const scheduleInputs = rafThrottle(renderInputs);

  /** Show the selected view: a multiview channel (one WHEP of the mix with cell hits) or the inputs (one WHEP each). */
  function applyMode() {
    const channelMode = showsChannel();
    stage.hidden = !channelMode;
    inputView.hidden = channelMode;
    overlayToggle.el.style.display = channelMode ? '' : 'none';
    previewsToggle.el.style.display = channelMode ? 'none' : '';
    preview.setEnabled(channelMode);
    if (channelMode) renderCells();
    else layoutInputs();
    renderInputs(); // positions, the overflow note, the header and the previews the view allows
  }

  // ── watches: channels, inputs, then the selected channel's layers ──
  /** The view for the channels there are: the multiview that was shown, else the first one, else the inputs. */
  const settleChannels = () => {
    const list = multiviews();
    const kept = list.some((c) => c.id === model.channel);
    model.mode ??= list.length ? 'channel' : 'inputs';
    if (showsChannel() && !kept) {
      if (list.length) showChannel(list[0].id);
      else model.mode = 'inputs';
    } else if (showsChannel()) showChannel(model.channel);
    syncTargetOptions();
    applyMode();
  };
  const offChannels = ctx.kv.watch('channel/playout/*', (key, value) => {
    const id = key.slice('channel/playout/'.length);
    if (value === undefined) channels.delete(id);
    else channels.set(id, { ...value, id });
    if (!channelsReady) return; // the replay arrives one channel at a time
    openMade();
    settleChannels();
  });
  offChannels.ready.then(() => {
    channelsReady = true;
    settleChannels();
  });

  ctx.kv.watch('playout/input/**', (key, value) => {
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

  watchNode(ctx.kv, 'devices', (value) => {
    devices = Array.isArray(value) ? value : [];
  });

  // The GStreamer overlay page (overlay.html) needs an engine browser source. Without one, the panel draws
  // the labels and tally borders itself over the channel WHEP.
  watchNode(ctx.kv, 'status', (value) => {
    const next = isObj(value) && typeof value.browser === 'string' && value.browser.length > 0;
    if (next === engineBrowser) return;
    engineBrowser = next;
    scheduleRender();
  });

  ctx.backend.onChange((up) => {
    offline.hidden = up;
  });
  ctx.addDisposer(() => {
    layersOff?.();
    targetOff?.();
    for (const card of cards.values()) card.preview.dispose();
    resizeObserver?.disconnect();
    window.removeEventListener('resize', resize);
  });

  watchTarget();
  applyMode();
}
