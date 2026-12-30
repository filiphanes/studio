/**
 * Playout Multiview panel: every input at a glance, and a click to switch.
 *
 * It shows a **multiview channel** (its record has `multiview`): one picture the engine composes, the same one its
 * screens and outputs show, with a hit region over each cell. When there is none, a button makes one
 * (`playout/@command/multiview`). The backend keeps the channel in step with the inputs as they are added, removed,
 * renamed and moved. Only multiview channels are offered, so the picture of a program cannot be replaced from here.
 *
 * A click stages the input on the target `{ channel, layer }` (`playout/<channel>/layer/<layer>/next`), a double-click
 * cuts it. The layout is the channel's, the same for everyone. The engine may be offline: the picture stays black and
 * clicks still write KV.
 *
 * `ctx.state` holds `{ channel, target: { channel, layer } }`; every watch, WHEP client, ResizeObserver and listener is
 * released on unmount. Cell n is layer n; layer 17 is the overlay page, not a cell.
 */
export const icon = 'grid'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'monitor';
import { AUTO_LAYOUT, cellCount, FULL_FRAME, isMultiview, isOverlayPage, layoutCells, layoutNames, OVERLAY_LAYER, producerLabel, resolveLayout } from '../multiview.js';
import { createPreview, frameRect } from '../preview.js';
import { byOrder } from '../common.js';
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
.mv-hint { position:absolute; inset:0; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:8px;
  text-align:center; pointer-events:none; }
.mv-hint[hidden] { display:none; }
.mv-hint .sc-btn { pointer-events:auto; }
`;

const integer = (v, fallback) => (Number.isInteger(v) && v >= 1 ? v : fallback);
const INPUT_KEY = /^playout\/input\/([^\/]+)(?:\/(status|tally))?$/;

export function mount(el, ctx) {
  const { h, rafThrottle, Banner, Btn, Empty } = ctx.ui;
  const { t } = ctx;
  const saved = ctx.state.get() ?? {};
  const model = {
    channel: typeof saved.channel === 'string' && saved.channel ? saved.channel : null,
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
  const regions = []; // cell index → { el, label } over the multiview picture
  let channelsReady = false;
  let devices = []; // the engine's capture devices, used for source-aspect fitting
  let engineBrowser = false; // the engine can composite overlay.html itself (its browser source is installed)
  let layersOff = null;

  const root = h('div', { class: 'mv sc-view' }, h('style', {}, CSS));
  const offline = Banner({ class: 'mv-offline', level: 'warn', hidden: true }, t('common.backendDown'));
  // The channel's WHEP preview: its stage, video and letterboxed frame; its own
  // ResizeObserver starts the session once the pane is visible and releases it on a hidden tab or unmount.
  const preview = createPreview(ctx, { label: t('panels.multiview') });
  const stage = preview.stage;
  stage.classList.add('mv-stage');
  const hit = h('div', { class: 'mv-hit' });
  preview.overlay.append(hit);
  const noInputs = Empty(t('multiview.inputsEmpty'), null, { class: 'mv-hint', hidden: true });
  const noChannel = Empty(t('multiview.none'), Btn({ label: t('multiview.make'), icon: 'plus', onClick: () => askMultiview({}) }), { class: 'mv-hint', hidden: true });
  stage.append(noInputs, noChannel);
  const noteText = h('span', {});
  const note = Banner({ class: 'mv-note', level: 'warn', hidden: true }, noteText);
  root.append(offline, note, stage);
  el.append(root);

  const channelName = (id) => String(channels.get(id)?.name || id || '');
  const inputName = (id) => (isObj(inputs.get(id)) ? String(inputs.get(id).name || id) : null);
  const targetKey = (prop) => `playout/${model.target.channel}/layer/${model.target.layer}/${prop}`;

  const persist = () => ctx.state.set({ channel: model.channel, target: { channel: model.target.channel, layer: model.target.layer } });

  const channelList = () => [...channels.values()].sort(byOrderThenName);
  const multiviews = () => channelList().filter(isMultiview);
  /** The inputs in their operator order: `[id, record]`. */
  const inputList = () => [...inputs.entries()].filter(([, rec]) => isObj(rec)).sort(byOrder);
  /** The layout setting of the multiview (`auto` or a name) and the one that is drawn for the inputs there are. */
  const layoutSetting = () => channels.get(model.channel)?.multiview ?? AUTO_LAYOUT;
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

  // ── header: which multiview (when there are several), its layout, where a click goes, then its overlay ──
  const viewSel = ctx.header.addSelect({
    title: t('panels.multiview'),
    onChange: (id) => {
      showChannel(id);
      persist();
    },
  });
  const layoutSel = ctx.header.addSelect({
    title: t('multiview.layout'),
    onChange: async (name) => {
      if (!(await askMultiview({ channel: model.channel, layout: name }))) syncHeader();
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
      const n = Number(raw.trim());
      if (!Number.isInteger(n) || n < 1) return;
      model.target.layer = n;
      persist();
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

  /** The channel, layout and overlay as the records say. */
  function syncHeader() {
    const list = multiviews();
    setOptions(viewSel, list.map((c) => ({ value: c.id, label: channelName(c.id) })), model.channel ?? '');
    viewSel.el.style.display = list.length > 1 ? '' : 'none';
    setOptions(
      layoutSel,
      [
        { value: AUTO_LAYOUT, label: t('multiview.layoutAuto', { layout: resolveLayout(AUTO_LAYOUT, inputList().length) }) },
        ...layoutNames.map((name) => ({ value: name, label: `${name} (${cellCount(name)})` })),
      ],
      layoutSetting(),
    );
    overlayToggle.value = channels.get(model.channel)?.overlay === true;
    for (const control of [layoutSel, overlayToggle]) control.el.style.display = model.channel ? '' : 'none';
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
    scheduleRender();
  }

  function setTargetChannel(id, { save = true } = {}) {
    const next = typeof id === 'string' && channels.has(id) ? id : null;
    if (next === model.target.channel) return;
    model.target.channel = next;
    if (targetSel.value !== (next ?? '')) targetSel.value = next ?? '';
    if (save) persist();
  }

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
    return producerLabel(producer, { inputName });
  }

  function take(producer) {
    if (!model.target.channel) return;
    ctx.kv.write(targetKey('next'), clone(producer), { message: t('multiview.writeError') });
  }

  function cut() {
    if (!model.target.channel) return;
    const ok = ctx.commands.run('playout.cut', { channel: model.target.channel, layer: model.target.layer });
    if (!ok) ctx.toast(t('multiview.notRunning'), 'warn');
  }

  /**
   * A take changes the producer, not the layer's transform. A layer that was used for something else can still carry
   * a scale, rotation or crop, which makes a switched input small or deformed; this restores full frame.
   */
  function resetTargetTransform() {
    if (!model.target.channel) return;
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
  async function fitTargetToSource() {
    if (!model.target.channel) return;
    const key = targetKey('transform');
    const aspect = sourceAspect(await ctx.kv.fetch(targetKey('producer')).catch(() => null));
    if (!aspect) return void ctx.toast(t('multiview.noAspect'), 'warn');
    const channel = channels.get(model.target.channel);
    const frame = (Number.isFinite(channel?.width) ? channel.width : 1920) / (Number.isFinite(channel?.height) ? channel.height : 1080);
    let width = 1;
    let height = 1;
    if (aspect > frame) height = frame / aspect;
    else width = aspect / frame;
    ctx.kv.write(key, { x: (1 - width) / 2, y: (1 - height) / 2, width, height, opacity: 1 }, {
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

  function render() {
    const count = inputList().length;
    const rects = model.channel ? layoutCells(drawnLayout()) : [];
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
    noChannel.hidden = !channelsReady || model.channel !== null;
    noInputs.hidden = model.channel === null || count > 0;
    const extra = model.channel ? Math.max(0, count - rects.length) : 0;
    noteText.textContent = extra ? t(rects.length === cellCount('4x4') || layoutSetting() === AUTO_LAYOUT ? 'multiview.overflowMost' : 'multiview.overflow', { n: extra }) : '';
    note.hidden = !extra;
    syncHeader();
    layoutHit();
  }

  const scheduleRender = rafThrottle(render);

  /** The video's letterboxed picture area (`frameRect` is the same contain geometry the preview uses). */
  function layoutHit() {
    const channel = channels.get(model.channel);
    const width = Number(channel?.width);
    const height = Number(channel?.height);
    const cw = width > 0 ? width : 16;
    const ch = height > 0 ? height : 9;
    const rect = frameRect(stage, cw / ch);
    hit.style.left = `${rect.x}px`;
    hit.style.top = `${rect.y}px`;
    hit.style.width = `${rect.w}px`;
    hit.style.height = `${rect.h}px`;
  }

  const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(layoutHit) : null;
  resizeObserver?.observe(stage);
  window.addEventListener('resize', layoutHit);

  // ── watches: channels, inputs, then the selected channel's layers ──
  /** The multiview that was shown, else the first one there is. */
  const settleChannels = () => {
    const list = multiviews();
    showChannel(list.some((c) => c.id === model.channel) ? model.channel : (list[0]?.id ?? null));
    syncTargetOptions();
    scheduleRender();
  };
  const offChannels = ctx.kv.watch('channel/playout/*', (key, value) => {
    const id = key.slice('channel/playout/'.length);
    if (value === undefined) channels.delete(id);
    else channels.set(id, { ...value, id });
    if (!channelsReady) return; // the replay arrives one channel at a time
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
    resizeObserver?.disconnect();
    window.removeEventListener('resize', layoutHit);
  });
}
