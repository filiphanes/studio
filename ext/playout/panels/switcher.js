/**
 * Playout Switcher panel: a program/preview switcher over one layer of a channel.
 *
 * There is no switcher state of its own: program is the bus layer's `producer`, preview its `next`. One row of
 * input buttons serves both buses (red program, green preview): click loads preview, double-click or Shift+click
 * cuts to program. CUT/AUTO
 * are `command/playout/cut|play` with `{ channel, layer: bus }`, the T-bar writes `…layer/<bus>/mix` and the
 * transition controls write `…layer/<bus>/transition` with `swap: true` (the old program goes to preview).
 * The key layers and the black layer above the bus are ordinary layers toggled with `on`; the black layer's
 * colour producer is created on demand. Layout of the panel — bus, keys, black — is `ctx.state`, edited from
 * the header menu; the number keys 1–9 are a panel-local command that loads preview. The two previews above the
 * buses are WHEP: program is the channel mix, preview is the bus layer's back side (`<c>/<bus>/next`); the
 * preview toggle is `ctx.state.showPreview`.
 */
export const icon = 'arrowLeftRight'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { deref } from '@studio/schema-registry';
import { schemaFor } from '@studio/schemas';
import { ease } from '../easing.js';
import { createPreview } from '../preview.js';
import { canon } from '../server/canon.js';

const PREVIEW_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
const DEFAULT_TRANSITION = { style: 'mix', duration: 500, easing: 'linear' };
const BLACK = '#000000';

const CSS = `
.sw { position:relative; container-type:size; }
.sw-previews { flex:none; display:grid; grid-template-columns:1fr 1fr; gap:1px; height:min(34%, 300px); min-height:96px;
  background:var(--border); border-bottom:1px solid var(--border); }
.sw-previews[hidden] { display:none; }
.sw-pvw { display:flex; flex-direction:column; min-width:0; min-height:0; background:var(--panel-2); }
.sw-pvw .sw-bus-label { flex:none; height:18px; justify-content:flex-start; padding:0 6px; }
.sw-pvw.program .sw-bus-label { color:var(--tally); }
.sw-pvw.preview .sw-bus-label { color:var(--ok); }
.sw-pvw .plv { flex:1 1 auto; }
.sw-scroll { display:flex; flex-direction:column; gap:1px; }
.sw-bus-label { display:flex; align-items:center; justify-content:center; background:var(--panel-2);
  font:800 10.5px/1 var(--sans); letter-spacing:.14em; color:var(--text-faint); }
.sw-srcs { display:flex; flex-wrap:wrap; align-content:flex-start; gap:1px; padding:1px; background:var(--panel); min-height:34px; }
.sw-src { display:flex; align-items:center; gap:5px; min-width:96px; max-width:220px; min-height:32px; padding:0 8px;
  border:0; border-radius:0; background:var(--header-2); color:var(--text); cursor:pointer;
  font:600 11.5px/1.15 var(--sans); text-align:left; overflow:hidden; }
.sw-src:hover { background:var(--border); }
.sw-src:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.sw-src .sw-src-t { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.sw-swatch { flex:none; width:9px; height:9px; border:1px solid rgba(255,255,255,.35); }
.sw-src.is-next { background:var(--ok); color:var(--bg-deep); }
.sw-src.on-air { background:var(--tally); color:var(--text); }
/* the same input on program and preview: red, with preview's green along the bottom */
.sw-src.on-air.is-next { box-shadow:inset 0 -4px 0 var(--ok); }
.sw-tbar { flex:none; display:flex; align-items:center; padding:4px 8px; background:var(--panel-2); border-bottom:1px solid var(--border); }
.sw-tbar sc-fader { flex:1; --fader-color:var(--accent); }
.sw-keys { flex:none; display:flex; flex-wrap:wrap; gap:1px; }
.sw-keys sc-toggle { flex:1 1 92px; --h:32px; }
.sw.offline .sw-scroll { opacity:.65; }
/* The previews are a view, not a control: a small pane keeps the buttons and hides them. */
@container (max-width: 460px) { .sw-previews { display:none; } }
@container (max-height: 420px) { .sw-previews { display:none; } }
`;

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const clamp01 = (v) => Math.min(1, Math.max(0, v));
const integer = (v, fallback, min = 1) => (Number.isInteger(v) && v >= min ? v : fallback);

/** A stable text for a producer without its take-only fields, so equal sources compare equal. */
function producerKey(p) {
  if (!isObj(p)) return '';
  const { transition: _t, auto: _a, ...rest } = p;
  return canon(rest);
}
const sameProducer = (a, b) => !!producerKey(a) && producerKey(a) === producerKey(b);
const isBlack = (p) => isObj(p) && p.type === 'color' && /^#000000(?:ff)?$/i.test(String(p.color ?? ''));

function normalizeKeys(value, fallback) {
  if (!Array.isArray(value)) return fallback;
  return [...new Set(value.filter((n) => Number.isInteger(n) && n >= 1))].sort((a, b) => a - b);
}

export function mount(el, ctx) {
  const { h, rafThrottle } = ctx.ui;
  const { t } = ctx;
  const saved = ctx.state.get() ?? {};
  const model = {
    channel: typeof saved.channel === 'string' && saved.channel ? saved.channel : null,
    bus: integer(saved.bus, 10),
    keys: normalizeKeys(saved.keys, [20, 30]),
    black: integer(saved.black, 1000),
    showPreview: saved.showPreview !== false,
  };
  const channels = new Map(); // channel id → record
  const inputs = new Map(); // input id → record
  const layers = new Map(); // layer number → Map(prop → value)
  const keyRefs = new Map(); // key layer → { el, label }
  let watchOff = null;
  let channelsReady = false; // the channel watch's initial replay is complete
  let sourceList = []; // [{ id, label, producer, colour? }]
  let sourceRefs = []; // [{ source, program, preview }]
  let transitionValue = { ...DEFAULT_TRANSITION };
  let transitionSeeded = false;
  let transitionTimer = null;
  let blackToggle = null;
  let ticker = 0;
  let tbarDragging = false;

  const root = h('div', { class: 'sw sc-view' }, h('style', {}, CSS));
  const offline = ctx.ui.Banner({ class: 'sw-offline', level: 'warn', hidden: true }, t('common.backendDown'));
  // One row of inputs for both buses: red is program, green preview. Click loads preview; double-click (or
  // Shift+click) cuts the input to program and leaves preview as it was.
  const sources = h('div', { class: 'sw-srcs', role: 'group', 'aria-label': t('switcher.sources') });
  const sourcesHint = ctx.ui.Empty(t('switcher.noSources'));

  const fader = h('sc-fader', { format: 'pct', wheel: '', orientation: 'horizontal', label: t('switcher.tbar') });
  const tbar = h('div', { class: 'sw-tbar' }, fader);
  fader.addEventListener('input', (e) => {
    tbarDragging = true;
    writeMix(e.detail.value);
  });
  fader.addEventListener('change', (e) => {
    writeMix(e.detail.value);
    setTimeout(() => (tbarDragging = false), 300);
    syncTicker();
  });

  const keysRow = h('div', { class: 'sw-keys' });
  // Two WHEP previews: program follows the channel mix; preview is the bus layer's back side (`next`). A layer
  // target resolves its side when the session opens: after a take swaps `front`, an open preview keeps the
  // old side. Reopening cannot retarget it either, because the backend reuses the cached `wr` graph for the same
  // target key; only a backend change could. That is a limitation, documented in ext/playout/README.md.
  const programPreview = createPreview(ctx, { label: t('switcher.program') });
  const previewPreview = createPreview(ctx, { label: t('switcher.preview') });
  const previews = h(
    'div',
    { class: 'sw-previews', 'data-sw': 'previews', hidden: !model.showPreview },
    h('div', { class: 'sw-pvw program' }, h('span', { class: 'sw-bus-label', title: t('switcher.program') }, t('switcher.pgm')), programPreview.stage),
    h('div', { class: 'sw-pvw preview' }, h('span', { class: 'sw-bus-label', title: t('switcher.preview') }, t('switcher.pvw')), previewPreview.stage),
  );
  root.append(
    offline,
    previews,
    h('div', { class: 'sc-scroll sw-scroll' }, sources, sourcesHint, tbar, keysRow),
  );
  el.append(root);

  const layerKey = (n, prop) => `playout/${model.channel}/layer/${n}/${prop}`;
  const transitionKey = () => layerKey(model.bus, 'transition');
  const mixKey = () => layerKey(model.bus, 'mix');
  const write = (key, value, opts = {}) => ctx.kv.write(key, value, { message: t('switcher.writeError'), ...opts });

  // ── header: the channel, the bus transition, then the layout menu ──
  const picker = ctx.ui.channelPicker(ctx, {
    ext: 'playout',
    value: model.channel,
    onChange: (id) => selectChannel(id),
    title: t('switcher.channel'),
  });

  const hit = schemaFor('playout/main/layer/10/transition');
  const transitionSchema = hit ? deref(hit.schema, hit.root) : null;
  const styleProp = transitionSchema?.properties?.style;
  const easingProp = transitionSchema?.properties?.easing ? deref(transitionSchema.properties.easing, hit.root) : null;
  const styleLabels = styleProp?.['x-ui']?.labels ?? {};
  const styleOptions = (styleProp?.enum ?? ['cut', 'mix', 'dip']).map((v) => ({ value: v, label: styleLabels[v] ? t(styleLabels[v]) : String(v) }));
  const easingOptions = (easingProp?.enum ?? ['linear']).map((v) => ({ value: v, label: String(v) }));
  const styleSel = ctx.header.addSelect({ title: t('switcher.style'), options: styleOptions, value: DEFAULT_TRANSITION.style, onChange: (v) => patchTransition({ style: v }) });
  const durationInput = ctx.header.addInput({ type: 'number', grow: false, title: t('switcher.duration'), value: String(DEFAULT_TRANSITION.duration), onInput: () => queueDuration() });
  durationInput.el.style.width = '72px';
  const easingSel = ctx.header.addSelect({ title: t('switcher.easing'), options: easingOptions, value: DEFAULT_TRANSITION.easing, onChange: (v) => patchTransition({ easing: v }) });
  ctx.header.addToggle({
    icon: 'preview',
    title: t('switcher.previews'),
    value: model.showPreview,
    onChange: (on) => {
      model.showPreview = !!on;
      persist();
      applyPreviews();
    },
  });
  // The take controls are the header's transport: CUT takes the preview at once, AUTO runs the transition (the go).
  ctx.header.addSpacer();
  const cutBtn = ctx.header.addButton({ icon: 'bolt', label: t('switcher.cut'), title: t('switcher.cut'), onClick: () => sendCommand('cut') });
  const autoBtn = ctx.header.addButton({ icon: 'play', label: t('switcher.auto'), title: t('switcher.auto'), variant: 'go', onClick: () => sendCommand('play') });
  // Stable handles for the browser tests; the header has no other way to address a control.
  cutBtn.el.dataset.sw = 'cut';
  autoBtn.el.dataset.sw = 'auto';
  cutBtn.el.classList.add('sw-cut');
  autoBtn.el.classList.add('sw-auto');
  const settingsBtn = ctx.header.addMenu({
    icon: 'settings',
    title: t('switcher.setup'),
    items: () => [
      { group: t('switcher.layersGroup') },
      { icon: 'sources', label: t('switcher.busMenu', { n: model.bus }), onClick: editBus },
      { icon: 'list', label: t('switcher.keysMenu', { keys: model.keys.length ? model.keys.join(', ') : '—' }), onClick: editKeys },
      { icon: 'circle', label: t('switcher.blackMenu', { n: model.black }), onClick: editBlack },
    ],
  });

  function persist() {
    ctx.state.set({
      channel: model.channel,
      bus: model.bus,
      keys: [...model.keys],
      black: model.black,
      showPreview: model.showPreview,
    });
  }

  /** Program is the channel mix (it always follows a take); preview is the bus layer's back side. */
  function syncPreviewTargets() {
    const on = model.showPreview && !!model.channel;
    programPreview.setTarget(on ? model.channel : null);
    previewPreview.setTarget(on ? `${model.channel}/${model.bus}/next` : null);
  }

  function applyPreviews() {
    previews.hidden = !model.showPreview || !model.channel;
    programPreview.setEnabled(model.showPreview && !!model.channel);
    previewPreview.setEnabled(model.showPreview && !!model.channel);
    if (model.showPreview) syncPreviewTargets();
    else {
      programPreview.setTarget(null);
      previewPreview.setTarget(null);
    }
  }

  // ── channel and source records ──
  function selectChannel(id) {
    watchOff?.();
    watchOff = null;
    model.channel = id ?? null;
    layers.clear();
    transitionSeeded = false;
    ctx.state.set({ channel: model.channel, showPreview: model.showPreview });
    picker.setValue(model.channel);
    if (model.channel) watchOff = ctx.kv.watch(`playout/${model.channel}/layer/**`, onLayerKey);
    syncTransition();
    applyPreviews();
    updateAll();
  }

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
    if (n === model.bus && m[3] === 'transition') transitionValue = isObj(value) ? { ...value } : { ...DEFAULT_TRANSITION };
    // A preview opened before the bus layer had a `next` failed with 404; a new `next` gives it a target.
    if (n === model.bus && (m[3] === 'next' || m[3] === 'producer')) previewPreview.retry();
    schedule();
  }

  const schedule = rafThrottle(updateAll);

  function rebuildSources() {
    const list = [...inputs.entries()]
      .sort(([a, ra], [b, rb]) => (Number(ra.order) || 0) - (Number(rb.order) || 0) || String(ra.name ?? a).localeCompare(String(rb.name ?? b)))
      .map(([id, rec]) => ({
        id: `input:${id}`,
        label: String(rec.name || id),
        producer: { type: 'input', input: id },
        title: rec.kind ? t(`kind.${rec.kind}`) : '',
        colour: rec.kind === 'color' ? rec.color : null,
      }));
    sourceList = list;
    sourceRefs = [];
    sources.replaceChildren();
    for (const source of list) {
      const button = h(
        'button',
        {
          type: 'button',
          class: 'sw-src',
          'data-source': source.id,
          title: `${t('switcher.sourceTitle', { name: source.label })}${source.title ? ` · ${source.title}` : ''}`,
        },
        source.colour ? h('span', { class: 'sw-swatch', style: `background:${source.colour}` }) : null,
        h('span', { class: 'sw-src-t' }, source.label),
      );
      button.addEventListener('click', (e) => clickSource(e, source));
      button.addEventListener('dblclick', () => cutSource(source));
      sources.append(button);
      sourceRefs.push({ source, button });
    }
    sourcesHint.hidden = list.length > 0;
    updateSources();
  }

  const busProps = () => layers.get(model.bus) ?? null;
  const liveOf = (props) => (isObj(props?.get('live')) ? props.get('live') : null);

  /** The source the bus shows on air: the live record's producer when it names one, else the take's target. */
  function airProducer() {
    const props = busProps();
    const live = liveOf(props);
    const shown = live && 'producer' in live ? live.producer : undefined;
    return isObj(shown) ? shown : props?.get('producer') ?? null;
  }
  function nextProducer() {
    const props = busProps();
    const live = liveOf(props);
    const staged = live && 'next' in live ? live.next : undefined;
    return isObj(staged) ? staged : props?.get('next') ?? null;
  }

  function updateSources() {
    const air = airProducer();
    const next = nextProducer();
    for (const ref of sourceRefs) {
      const onAir = !!air && sameProducer(air, ref.source.producer);
      // A source can be in both buses at once: the same input in program and preview must keep both tallies.
      const isNext = !!next && sameProducer(next, ref.source.producer);
      ref.button.classList.toggle('on-air', onAir);
      ref.button.classList.toggle('is-next', isNext);
      ref.button.setAttribute('aria-pressed', String(onAir || isNext));
      ref.button.dataset.state = onAir && isNext ? 'program preview' : onAir ? 'program' : isNext ? 'preview' : '';
    }
  }

  // A double-click starts with a click, which loads preview: remember what preview held so the cut can put it back.
  let undoNext = null; // { producer, at }
  function clickSource(e, source) {
    if (e.shiftKey) return takeProgram(source);
    if (e.detail >= 2) return; // the second click of a double-click: the dblclick takes it
    undoNext = { producer: nextProducer(), at: performance.now() };
    setPreview(source);
  }
  function cutSource(source) {
    const before = undoNext && performance.now() - undoNext.at < 800 ? undoNext.producer : null;
    undoNext = null;
    takeProgram(source);
    if (model.channel && isObj(before) && !sameProducer(before, source.producer)) write(layerKey(model.bus, 'next'), { ...before });
  }

  function takeProgram(source) {
    if (!model.channel) return;
    // A cut: the producer write's own transition, never the layer's default.
    write(layerKey(model.bus, 'producer'), { ...source.producer, transition: { style: 'cut', duration: 0, easing: 'linear' } });
  }

  function setPreview(source) {
    if (!model.channel) return;
    write(layerKey(model.bus, 'next'), { ...source.producer });
  }

  function writeMix(value) {
    if (!model.channel) return;
    write(mixKey(), clamp01(Number(value) || 0), { latest: true });
  }

  // ── transition (the bus layer's default; swap keeps the old program on preview) ──
  function syncTransition() {
    if (!model.channel) {
      transitionValue = { ...DEFAULT_TRANSITION };
    } else {
      const rec = ctx.kv.get(transitionKey());
      if (isObj(rec)) {
        transitionValue = { ...rec };
      } else {
        // A switcher bus always swaps: the picture an AUTO replaces belongs on preview. Seed the record when
        // the layer has none (a fresh bus otherwise defaults to a cut, and the old picture is consumed).
        transitionValue = { ...DEFAULT_TRANSITION, swap: true };
        if (!transitionSeeded) {
          transitionSeeded = true;
          write(transitionKey(), transitionValue);
        }
      }
    }
    const style = typeof transitionValue.style === 'string' && transitionValue.style ? transitionValue.style : DEFAULT_TRANSITION.style;
    styleSel.value = style;
    easingSel.value = typeof transitionValue.easing === 'string' && transitionValue.easing ? transitionValue.easing : DEFAULT_TRANSITION.easing;
    if (document.activeElement !== durationInput.el) durationInput.value = String(Number.isFinite(transitionValue.duration) ? transitionValue.duration : DEFAULT_TRANSITION.duration);
  }

  /** Every write of the bus transition enforces `swap` (the old program becomes the preview). */
  function patchTransition(patch) {
    if (!model.channel) return;
    transitionValue = { ...transitionValue, ...patch, swap: true };
    write(transitionKey(), transitionValue);
  }

  function queueDuration() {
    const raw = durationInput.value.trim();
    if (!raw) return;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) return;
    clearTimeout(transitionTimer);
    transitionTimer = setTimeout(() => patchTransition({ duration: value }), 250);
  }

  // ── keys and black ──
  function keyLabel(n) {
    return layers.get(n)?.get('label') || t('switcher.keyN', { n });
  }

  function rebuildKeys() {
    keyRefs.clear();
    const nodes = model.keys.map((n) => {
      const toggle = h('sc-toggle', { variant: 'red', 'data-key-layer': n, title: t('switcher.keyTitle', { n }) }, keyLabel(n));
      toggle.addEventListener('change', (e) => write(layerKey(n, 'on'), !!e.detail.checked));
      keyRefs.set(n, { el: toggle, label: keyLabel(n) });
      return toggle;
    });
    blackToggle = h('sc-toggle', { variant: 'red', 'data-key-black': '', title: t('switcher.blackTitle', { n: model.black }) }, t('switcher.blackLabel'));
    blackToggle.addEventListener('change', (e) => toggleBlack(!!e.detail.checked));
    keysRow.replaceChildren(...nodes, blackToggle);
    updateKeys();
  }

  function updateKeys() {
    for (const [n, ref] of keyRefs) {
      const props = layers.get(n);
      // A layer exists while any of its keys does; on absent means visible (layers.js).
      const on = !!props && props.get('on') !== false;
      if (ref.el.checked !== on) ref.el.checked = on;
      const label = keyLabel(n);
      if (ref.label !== label) {
        ref.label = label;
        ref.el.textContent = label;
      }
    }
    if (blackToggle) {
      const props = layers.get(model.black);
      blackToggle.checked = !!props && props.get('on') !== false && isBlack(props.get('producer'));
    }
  }

  async function toggleBlack(checked) {
    if (!model.channel) return;
    if (!checked) return void write(layerKey(model.black, 'on'), false);
    const props = layers.get(model.black);
    if (!isBlack(props?.get('producer'))) await write(layerKey(model.black, 'producer'), { type: 'color', color: BLACK });
    await write(layerKey(model.black, 'on'), true);
  }

  // ── the T-bar follows a running transition and the layer's mix key ──
  function tbarPosition() {
    const live = liveOf(busProps());
    const tr = live?.transition;
    if (isObj(tr) && tr.manual !== true && Number.isFinite(tr.startedAt) && Number(tr.duration) > 0) {
      const t = Math.min(1, Math.max(0, (ctx.bus.now() - tr.startedAt) / Number(tr.duration)));
      return clamp01(ease(tr.easing, t));
    }
    const mix = busProps()?.get('mix');
    return clamp01(Number(mix) || 0);
  }

  function updateTbar() {
    const pos = tbarPosition();
    if (!tbarDragging) fader.value = pos;
    const live = liveOf(busProps());
    const tr = live?.transition;
    if (isObj(tr) && tr.manual !== true && Number(tr.duration) > 0 && Number.isFinite(tr.startedAt)) syncTicker();
  }

  function tick() {
    ticker = 0;
    const live = liveOf(busProps());
    const tr = live?.transition;
    if (isObj(tr) && tr.manual !== true && Number(tr.duration) > 0 && Number.isFinite(tr.startedAt)) {
      if (!tbarDragging) fader.value = tbarPosition();
      ticker = requestAnimationFrame(tick);
    } else updateTbar();
  }

  const syncTicker = () => {
    if (!ticker && !ctx.suspended) ticker = requestAnimationFrame(tick);
  };
  ctx.onSuspend((on) => {
    if (on && ticker) {
      cancelAnimationFrame(ticker);
      ticker = 0;
    } else if (!on) updateTbar();
  });
  ctx.addDisposer(() => {
    if (ticker) cancelAnimationFrame(ticker);
    clearTimeout(transitionTimer);
  });

  function updateAll() {
    updateSources();
    updateKeys();
    updateTbar();
    const ready = !!model.channel;
    cutBtn.setDisabled(!ready);
    autoBtn.setDisabled(!ready);
    fader.toggleAttribute('disabled', !ready);
    sourcesHint.hidden = sourceList.length > 0;
    const hint = model.channel ? t('switcher.noSources') : t('switcher.noChannel');
    if (sourcesHint.textContent !== hint) sourcesHint.textContent = hint;
    // Controls keep what the operator is editing; layer echoes update the others.
    if (document.activeElement !== styleSel.el) {
      const style = typeof transitionValue.style === 'string' && transitionValue.style ? transitionValue.style : DEFAULT_TRANSITION.style;
      styleSel.value = style;
    }
    if (document.activeElement !== easingSel.el) {
      easingSel.value = typeof transitionValue.easing === 'string' && transitionValue.easing ? transitionValue.easing : DEFAULT_TRANSITION.easing;
    }
    if (document.activeElement !== durationInput.el) {
      durationInput.value = String(Number.isFinite(transitionValue.duration) ? transitionValue.duration : DEFAULT_TRANSITION.duration);
    }
  }

  // ── commands ──
  function sendCommand(name) {
    if (!model.channel) return;
    // CUT and AUTO are bus transitions: both always put the picture they replace on preview. Passing the panel's
    // transition explicitly covers a layer with no transition record yet, and a staged producer that carries an
    // old take's transition (CUT still cuts, but keeps the bus `swap`).
    const arg = { channel: model.channel, layer: model.bus, transition: { ...transitionValue, swap: true } };
    const ok = ctx.commands.run(`playout.${name}`, arg);
    if (!ok) ctx.toast(t('switcher.notRunning'), 'warn');
  }
  const syncTitles = () => {
    for (const [btn, id] of [
      [cutBtn, 'playout.cut'],
      [autoBtn, 'playout.play'],
    ]) {
      const title = ctx.commands.titleFor(t(`switcher.${id === 'playout.cut' ? 'cut' : 'auto'}`), id);
      btn.setTitle(title);
      btn.el.setAttribute('aria-label', title);
    }
  };
  syncTitles();
  ctx.commands.onChange(syncTitles);
  // CUT and AUTO take the panel's bus layer as their argument (the manifest's keys c and a).
  ctx.commands.context(() => (model.channel ? { channel: model.channel, layer: model.bus } : undefined));
  // The number keys are a panel convenience, not a shared command: one local command, nine keys.
  ctx.commands.define({ id: 'playout.switcher.preview', title: t('switcher.previewKeys'), scope: 'panel', keys: PREVIEW_KEYS });
  ctx.commands.handle('playout.switcher.preview', (_e, combo) => {
    const i = PREVIEW_KEYS.indexOf(combo);
    const source = i >= 0 ? sourceList[i] : null;
    if (source) setPreview(source);
  });

  // ── header menu: the panel's own layout of the channel ──
  // No dialogs: a setting is edited in place, in a header input that replaces itself on Enter/Escape.
  let inlineField = null;
  function editInline({ label, value, width = '64px', onCommit }) {
    if (inlineField) return;
    const field = ctx.header.addInput({ value: String(value), title: label, grow: false });
    field.el.style.width = width;
    field.el.setAttribute('aria-label', label);
    inlineField = field;
    let done = false;
    const finish = (commit) => {
      if (done) return;
      done = true;
      inlineField = null;
      const raw = field.value;
      field.remove();
      if (commit) onCommit(String(raw).trim());
      settingsBtn.el.focus?.();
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

  function editBus() {
    editInline({
      label: t('switcher.busPrompt'),
      value: model.bus,
      onCommit: (raw) => {
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 1) return void ctx.toast(t('switcher.invalidLayer'), 'warn');
        model.bus = n;
        persist();
        transitionSeeded = false;
        syncTransition();
        applyPreviews();
        updateAll();
      },
    });
  }

  function editKeys() {
    editInline({
      label: t('switcher.keysPrompt'),
      value: model.keys.join(', '),
      width: '120px',
      onCommit: (text) => {
        const list = text ? text.split(/[,\s]+/).filter(Boolean).map(Number) : [];
        if (list.some((n) => !Number.isInteger(n) || n < 1)) return void ctx.toast(t('switcher.invalidLayer'), 'warn');
        model.keys = [...new Set(list)].sort((a, b) => a - b);
        persist();
        rebuildKeys();
        updateAll();
      },
    });
  }

  function editBlack() {
    editInline({
      label: t('switcher.blackPrompt'),
      value: model.black,
      onCommit: (raw) => {
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 1) return void ctx.toast(t('switcher.invalidLayer'), 'warn');
        model.black = n;
        persist();
        rebuildKeys();
        updateAll();
      },
    });
  }

  // ── watches: channels, inputs and the selected channel's layers ──
  const channelList = () => [...channels.values()].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0) || String(a.name ?? a.id).localeCompare(String(b.name ?? b.id)));
  const channelsSettled = () => {
    const list = channelList();
    if (!model.channel && list.length) selectChannel(list[0].id);
    else if (model.channel && !channels.has(model.channel)) selectChannel(list[0]?.id ?? null);
    else updateAll();
  };
  const offChannels = ctx.kv.watch('channel/playout/*', (key, value) => {
    const id = key.slice('channel/playout/'.length);
    if (value === undefined) channels.delete(id);
    else channels.set(id, { ...value, id });
    picker.setChannels(channelList(), { notify: false, keep: !channelsReady });
    // The initial replay has no order; wait for its end before choosing the first channel by order.
    if (channelsReady) {
      if (!model.channel || !channels.has(model.channel)) channelsSettled();
      else if (id === model.channel) updateAll();
    }
  });
  offChannels.ready.then(() => {
    channelsReady = true;
    channelsSettled();
  });

  ctx.kv.watch('playout/input/*', (key, value) => {
    const id = key.slice('playout/input/'.length);
    if (value === undefined) inputs.delete(id);
    else inputs.set(id, value);
    rebuildSources();
  });

  ctx.backend.onChange((up) => {
    root.classList.toggle('offline', !up);
    offline.hidden = up;
  });

  ctx.state.set({ channel: model.channel, bus: model.bus, keys: [...model.keys], black: model.black, showPreview: model.showPreview });
  rebuildKeys();
  if (model.channel) selectChannel(model.channel);
  else {
    applyPreviews();
    updateAll();
  }
  return () => watchOff?.();
}
