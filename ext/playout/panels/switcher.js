/**
 * Playout Switcher panel: a program/preview switcher over one layer of a channel (GSTREAMER.md §2.6).
 *
 * There is no switcher state of its own: program is the bus layer's `producer`, preview its `next`, CUT/AUTO
 * are `command.playout.cut|play` with `{ channel, layer: bus }`, the T-bar writes `…layer.<bus>.mix` and the
 * transition controls write `…layer.<bus>.transition` with `swap: true` (the old program goes to preview).
 * The key layers and the black layer above the bus are ordinary layers toggled with `on`; the black layer's
 * colour producer is created on demand. Layout of the panel — bus, keys, black — is `ctx.state`, edited from
 * the header menu; the number keys 1–9 are a panel-local command that loads preview. The two previews above the
 * buses are WHEP: program is the channel mix, preview is the bus layer's back side (`<c>/<bus>/next`); the
 * preview toggle is `ctx.state.showPreview`.
 */
export const icon = 'arrowLeftRight'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)
import { deref } from '@studio/schema-registry';
import { schemaFor } from '@studio/schemas';
import { ease } from '../easing.js';
import { createPreview } from '../preview.js';

const PREVIEW_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
const DEFAULT_TRANSITION = { style: 'mix', duration: 500, easing: 'linear' };
const BLACK = '#000000';

const CSS = `
.sw { display:flex; flex-direction:column; height:100%; min-height:0; position:relative; container-type:size; }
.sw-previews { flex:none; display:grid; grid-template-columns:1fr 1fr; gap:1px; height:min(34%, 300px); min-height:96px;
  background:var(--border); border-bottom:1px solid var(--border); }
.sw-previews[hidden] { display:none; }
.sw-pvw { display:flex; flex-direction:column; min-width:0; min-height:0; background:var(--panel-2); }
.sw-pvw .sw-bus-label { flex:none; height:18px; justify-content:flex-start; padding:0 6px; }
.sw-pvw.program .sw-bus-label { color:var(--tally); }
.sw-pvw.preview .sw-bus-label { color:var(--ok); }
.sw-pvw .plv { flex:1 1 auto; }
.sw-scroll { flex:1; min-height:0; overflow:auto; display:flex; flex-direction:column; gap:1px; }
.sw-bus { display:grid; grid-template-columns:58px 1fr; gap:1px; background:var(--border); }
.sw-bus-label { display:flex; align-items:center; justify-content:center; background:var(--panel-2);
  font:800 10.5px/1 var(--sans); letter-spacing:.14em; color:var(--text-faint); }
.sw-bus.program .sw-bus-label { color:var(--tally); }
.sw-bus.preview .sw-bus-label { color:var(--ok); }
.sw-srcs { display:flex; flex-wrap:wrap; align-content:flex-start; gap:1px; padding:1px; background:var(--panel); min-height:34px; }
.sw-src { display:flex; align-items:center; gap:5px; min-width:96px; max-width:220px; min-height:32px; padding:0 8px;
  border:0; border-radius:0; background:var(--header-2); color:var(--text); cursor:pointer;
  font:600 11.5px/1.15 var(--sans); text-align:left; overflow:hidden; }
.sw-src:hover { background:var(--border); }
.sw-src:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.sw-src .sw-src-t { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.sw-swatch { flex:none; width:9px; height:9px; border:1px solid rgba(255,255,255,.35); }
.sw-bus.program .sw-src.on-air { background:var(--tally); color:#fff; }
.sw-bus.preview .sw-src.is-next { background:var(--ok); color:#07130d; }
.sw-actions { flex:none; display:grid; grid-template-columns:1fr 1fr 88px; gap:1px; min-height:132px;
  border-top:1px solid var(--border); border-bottom:1px solid var(--border); background:var(--border); }
.sw-cut, .sw-auto { border:0; border-radius:0; background:var(--header-2); color:var(--text); cursor:pointer;
  font:800 18px/1 var(--sans); letter-spacing:.16em; }
.sw-cut:hover, .sw-auto:hover { background:var(--border); color:#fff; }
.sw-cut:active, .sw-auto:active { background:var(--accent); color:#fff; }
.sw-cut:focus-visible, .sw-auto:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.sw-cut:disabled, .sw-auto:disabled { opacity:.45; cursor:default; }
.sw-tbar { display:flex; align-items:center; justify-content:center; background:var(--panel-2); }
.sw-tbar sc-fader { height:120px; min-height:0; --fader-color:var(--accent); }
.sw-keys { flex:none; display:flex; flex-wrap:wrap; gap:1px; }
.sw-keys sc-toggle { flex:1 1 92px; --h:32px; }
.sw-empty { padding:10px; font:12px/1.5 var(--sans); color:var(--text-dim); }
.sw-offline { flex:none; display:none; align-items:center; gap:7px; padding:5px 8px;
  background:color-mix(in srgb, var(--warn) 16%, var(--bg)); border-bottom:1px solid color-mix(in srgb, var(--warn) 55%, transparent);
  color:var(--warn); font:700 11px/1.2 var(--sans); letter-spacing:.04em; }
.sw.offline .sw-offline { display:flex; }
.sw.offline .sw-scroll { opacity:.65; }
@container (max-width: 420px) {
  .sw-actions { grid-template-columns:1fr 1fr 72px; }
  .sw-cut, .sw-auto { font-size:15px; }
}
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
  const sort = (v) => {
    if (Array.isArray(v)) return v.map(sort);
    if (!isObj(v)) return v;
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])]));
  };
  return JSON.stringify(sort(rest));
}
const sameProducer = (a, b) => !!producerKey(a) && producerKey(a) === producerKey(b);
const isBlack = (p) => isObj(p) && p.type === 'color' && /^#000000(?:ff)?$/i.test(String(p.color ?? ''));

function normalizeKeys(value, fallback) {
  if (!Array.isArray(value)) return fallback;
  return [...new Set(value.filter((n) => Number.isInteger(n) && n >= 1))].sort((a, b) => a - b);
}

/** A saved preset is usable when it names a producer the panel can write. */
function normalizePresets(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((p) => isObj(p) && isObj(p.producer) && typeof p.producer.type === 'string')
    .map((p) => ({ label: String(p.label ?? '').slice(0, 80), producer: p.producer }));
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
    presets: normalizePresets(saved.presets),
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
  let transitionTimer = null;
  let blackToggle = null;
  let ticker = 0;
  let tbarDragging = false;

  const root = h('div', { class: 'sw' }, h('style', {}, CSS));
  const offline = h('div', { class: 'sw-offline' }, h('sc-led', { state: 'warn', pulse: '' }), t('offline'));
  const programRow = h('div', { class: 'sw-bus program' }, h('span', { class: 'sw-bus-label', title: t('switcher.program') }, t('switcher.pgm')));
  const previewRow = h('div', { class: 'sw-bus preview' }, h('span', { class: 'sw-bus-label', title: t('switcher.preview') }, t('switcher.pvw')));
  const programSrcs = h('div', { class: 'sw-srcs' });
  const previewSrcs = h('div', { class: 'sw-srcs' });
  programRow.append(programSrcs);
  previewRow.append(previewSrcs);
  const sourcesHint = h('div', { class: 'sw-empty' }, t('switcher.noSources'));

  const cutBtn = h('button', { type: 'button', class: 'sw-cut', 'data-sw': 'cut' }, t('switcher.cut'));
  const autoBtn = h('button', { type: 'button', class: 'sw-auto', 'data-sw': 'auto' }, t('switcher.auto'));
  cutBtn.addEventListener('click', () => sendCommand('cut'));
  autoBtn.addEventListener('click', () => sendCommand('play'));

  const fader = h('sc-fader', { format: 'pct', wheel: '', label: t('switcher.tbar'), style: 'height:120px;min-height:0' });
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
  // target resolves its side when the session opens (T30): after a take swaps `front`, an open preview keeps the
  // old side. Reopening cannot retarget it either, because the backend reuses the cached `wr` graph for the same
  // target key; only a backend change could. That is T30's limitation, documented in ext/playout/README.md.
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
    h('div', { class: 'sw-scroll' }, programRow, previewRow, sourcesHint, h('div', { class: 'sw-actions' }, cutBtn, autoBtn, tbar), keysRow),
  );
  el.append(root);

  const layerKey = (n, prop) => `playout.${model.channel}.layer.${n}.${prop}`;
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

  const hit = schemaFor('playout.main.layer.10.transition');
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
  ctx.header.addSpacer();
  ctx.header.addMenu({
    icon: 'settings',
    title: t('switcher.setup'),
    items: () => [
      { group: t('switcher.layersGroup') },
      { icon: 'sources', label: t('switcher.busMenu', { n: model.bus }), onClick: editBus },
      { icon: 'list', label: t('switcher.keysMenu', { keys: model.keys.length ? model.keys.join(', ') : '—' }), onClick: editKeys },
      { icon: 'circle', label: t('switcher.blackMenu', { n: model.black }), onClick: editBlack },
      '-',
      { group: t('switcher.presetsGroup') },
      { icon: 'plus', label: t('switcher.addPreset'), onClick: addPreset },
      ...model.presets.flatMap((p, i) => {
        const name = p.label || t('switcher.presetN', { n: i + 1 });
        return [
          { icon: 'square', label: `${t('switcher.editPreset')}: ${name}`, onClick: () => editPreset(i) },
          { icon: 'trash', label: `${t('switcher.removePreset')}: ${name}`, onClick: () => removePreset(i) },
        ];
      }),
    ],
  });

  function persist() {
    ctx.state.set({
      channel: model.channel,
      bus: model.bus,
      keys: [...model.keys],
      black: model.black,
      presets: model.presets.map((p) => ({ label: p.label, producer: p.producer })),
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
    ctx.state.set({ channel: model.channel, showPreview: model.showPreview });
    picker.setValue(model.channel);
    if (model.channel) watchOff = ctx.kv.watch(`playout.${model.channel}.layer.>`, onLayerKey);
    syncTransition();
    applyPreviews();
    updateAll();
  }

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
    if (n === model.bus && m[3] === 'transition') transitionValue = isObj(value) ? { ...value } : { ...DEFAULT_TRANSITION };
    // A preview opened before the bus layer had a `next` failed with 404; a new `next` gives it a target.
    if (n === model.bus && (m[3] === 'next' || m[3] === 'producer')) previewPreview.retry();
    schedule();
  }

  const schedule = rafThrottle(updateAll);

  function rebuildSources() {
    const list = [
      ...[...inputs.entries()]
        .sort(([a, ra], [b, rb]) => (Number(ra.order) || 0) - (Number(rb.order) || 0) || String(ra.name ?? a).localeCompare(String(rb.name ?? b)))
        .map(([id, rec]) => ({
          id: `input:${id}`,
          label: String(rec.name || id),
          producer: { type: 'input', input: id },
          title: rec.kind ? t(`kind.${rec.kind}`) : '',
        })),
      ...model.presets.map((p, i) => ({
        id: `preset:${i}`,
        preset: i,
        label: p.label || t('switcher.presetN', { n: i + 1 }),
        producer: p.producer,
        colour: isObj(p.producer) && p.producer.type === 'color' ? p.producer.color : null,
      })),
    ];
    sourceList = list;
    sourceRefs = [];
    programSrcs.replaceChildren();
    previewSrcs.replaceChildren();
    for (const source of list) {
      const swatch = source.colour ? h('span', { class: 'sw-swatch', style: `background:${source.colour}` }) : null;
      const program = h(
        'button',
        {
          type: 'button',
          class: 'sw-src',
          'data-source': source.id,
          title: `${t('switcher.programTake', { name: source.label })}${source.title ? ` · ${source.title}` : ''}`,
        },
        swatch,
        h('span', { class: 'sw-src-t' }, source.label),
      );
      const preview = h(
        'button',
        {
          type: 'button',
          class: 'sw-src',
          'data-source': source.id,
          title: `${t('switcher.previewTake', { name: source.label })}${source.title ? ` · ${source.title}` : ''}`,
        },
        source.colour ? h('span', { class: 'sw-swatch', style: `background:${source.colour}` }) : null,
        h('span', { class: 'sw-src-t' }, source.label),
      );
      program.addEventListener('click', () => takeProgram(source));
      preview.addEventListener('click', () => setPreview(source));
      if (source.preset !== undefined) {
        for (const button of [program, preview]) {
          button.addEventListener('contextmenu', (event) => {
            event.preventDefault();
            openPresetMenu(button, source.preset);
          });
        }
      }
      programSrcs.append(program);
      previewSrcs.append(preview);
      sourceRefs.push({ source, program, preview });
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
      ref.program.classList.toggle('on-air', onAir);
      ref.program.setAttribute('aria-pressed', String(onAir));
      ref.preview.classList.toggle('is-next', isNext);
      ref.preview.setAttribute('aria-pressed', String(isNext));
    }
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
      transitionValue = isObj(rec) ? { ...rec } : { ...DEFAULT_TRANSITION };
    }
    const style = typeof transitionValue.style === 'string' && transitionValue.style ? transitionValue.style : DEFAULT_TRANSITION.style;
    styleSel.value = style;
    easingSel.value = typeof transitionValue.easing === 'string' && transitionValue.easing ? transitionValue.easing : DEFAULT_TRANSITION.easing;
    if (document.activeElement !== durationInput.el) durationInput.value = String(Number.isFinite(transitionValue.duration) ? transitionValue.duration : DEFAULT_TRANSITION.duration);
  }

  /** Every write of the bus transition enforces `swap` (§2.6: the old program becomes the preview). */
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
      // A layer exists while any of its keys does; on absent means visible (layers.js §2.5).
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
    cutBtn.disabled = !ready;
    autoBtn.disabled = !ready;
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
    const ok = ctx.commands.run(`playout.${name}`, { channel: model.channel, layer: model.bus });
    if (!ok) ctx.toast(t('switcher.notRunning'), 'warn');
  }
  const syncTitles = () => {
    for (const [btn, id] of [
      [cutBtn, 'playout.cut'],
      [autoBtn, 'playout.play'],
    ]) {
      const title = ctx.commands.titleFor(t(`switcher.${id === 'playout.cut' ? 'cut' : 'auto'}`), id);
      btn.title = title;
      btn.setAttribute('aria-label', title);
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
  async function editBus() {
    const raw = await ctx.ui.promptDialog({
      title: t('switcher.busMenu', { n: model.bus }),
      label: t('switcher.busPrompt'),
      value: String(model.bus),
      okLabel: t('common.save'),
      cancelLabel: t('common.cancel'),
    });
    if (raw == null) return;
    const n = Number(String(raw).trim());
    if (!Number.isInteger(n) || n < 1) return void ctx.toast(t('switcher.invalidLayer'), 'warn');
    model.bus = n;
    persist();
    syncTransition();
    applyPreviews();
    updateAll();
  }

  async function editKeys() {
    const raw = await ctx.ui.promptDialog({
      title: t('switcher.keysMenu', { keys: model.keys.length ? model.keys.join(', ') : '—' }),
      label: t('switcher.keysPrompt'),
      value: model.keys.join(', '),
      okLabel: t('common.save'),
      cancelLabel: t('common.cancel'),
    });
    if (raw == null) return;
    const text = String(raw).trim();
    const list = text ? text.split(/[,\s]+/).filter(Boolean).map(Number) : [];
    if (list.some((n) => !Number.isInteger(n) || n < 1)) return void ctx.toast(t('switcher.invalidLayer'), 'warn');
    model.keys = [...new Set(list)].sort((a, b) => a - b);
    persist();
    rebuildKeys();
    updateAll();
  }

  async function editBlack() {
    const raw = await ctx.ui.promptDialog({
      title: t('switcher.blackMenu', { n: model.black }),
      label: t('switcher.blackPrompt'),
      value: String(model.black),
      okLabel: t('common.save'),
      cancelLabel: t('common.cancel'),
    });
    if (raw == null) return;
    const n = Number(String(raw).trim());
    if (!Number.isInteger(n) || n < 1) return void ctx.toast(t('switcher.invalidLayer'), 'warn');
    model.black = n;
    persist();
    rebuildKeys();
    updateAll();
  }

  async function addPreset() {
    const label = await ctx.ui.promptDialog({
      title: t('switcher.addPreset'),
      label: t('switcher.presetName'),
      value: t('switcher.presetN', { n: model.presets.length + 1 }),
      okLabel: t('common.save'),
      cancelLabel: t('common.cancel'),
    });
    if (label == null) return;
    const name = String(label).trim();
    if (!name) return;
    const colour = await ctx.ui.promptDialog({
      title: t('switcher.addPreset'),
      label: t('switcher.presetColour'),
      value: '#ff0000',
      okLabel: t('common.save'),
      cancelLabel: t('common.cancel'),
    });
    if (colour == null) return;
    const value = String(colour).trim();
    if (!/^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/.test(value)) return void ctx.toast(t('switcher.invalidColour'), 'warn');
    model.presets.push({ label: name.slice(0, 80), producer: { type: 'color', color: value } });
    persist();
    rebuildSources();
  }

  /** The edit/remove menu of one colour preset (right-click on its source button). */
  function openPresetMenu(anchor, index) {
    const preset = model.presets[index];
    if (!preset) return;
    const name = preset.label || t('switcher.presetN', { n: index + 1 });
    ctx.ui.openMenu(anchor, [
      { icon: 'square', label: `${t('switcher.editPreset')}: ${name}`, onClick: () => editPreset(index) },
      { icon: 'trash', label: `${t('switcher.removePreset')}: ${name}`, onClick: () => removePreset(index) },
    ]);
  }

  /** Rename/recolour a preset. It is panel state (`ctx.state.presets`), not a playout key. */
  async function editPreset(index) {
    const preset = model.presets[index];
    if (!preset) return;
    const label = await ctx.ui.promptDialog({
      title: t('switcher.editPreset'),
      label: t('switcher.presetName'),
      value: preset.label || t('switcher.presetN', { n: index + 1 }),
      okLabel: t('common.save'),
      cancelLabel: t('common.cancel'),
    });
    if (label == null) return;
    const name = String(label).trim();
    if (!name) return;
    const colour = await ctx.ui.promptDialog({
      title: t('switcher.editPreset'),
      label: t('switcher.presetColour'),
      value: isObj(preset.producer) && preset.producer.type === 'color' ? String(preset.producer.color ?? '#ff0000') : '#ff0000',
      okLabel: t('common.save'),
      cancelLabel: t('common.cancel'),
    });
    if (colour == null) return;
    const value = String(colour).trim();
    if (!/^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/.test(value)) return void ctx.toast(t('switcher.invalidColour'), 'warn');
    model.presets[index] = { label: name.slice(0, 80), producer: { type: 'color', color: value } };
    persist();
    rebuildSources();
    ctx.toast(t('switcher.presetChanged'), 'info');
  }

  async function removePreset(index) {
    const preset = model.presets[index];
    if (!preset) return;
    const name = preset.label || t('switcher.presetN', { n: index + 1 });
    const ok = await ctx.ui.confirmDialog({
      title: t('switcher.removePreset'),
      message: name,
      okLabel: t('common.remove'),
      cancelLabel: t('common.cancel'),
      danger: true,
    });
    if (!ok) return;
    model.presets.splice(index, 1);
    persist();
    rebuildSources();
    ctx.toast(t('switcher.presetRemoved'), 'info');
  }

  // ── watches: channels, inputs and the selected channel's layers ──
  const channelList = () => [...channels.values()].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0) || String(a.name ?? a.id).localeCompare(String(b.name ?? b.id)));
  const channelsSettled = () => {
    const list = channelList();
    if (!model.channel && list.length) selectChannel(list[0].id);
    else if (model.channel && !channels.has(model.channel)) selectChannel(list[0]?.id ?? null);
    else updateAll();
  };
  const offChannels = ctx.kv.watch('channel.playout.*', (key, value) => {
    const id = key.slice('channel.playout.'.length);
    if (value === undefined) channels.delete(id);
    else channels.set(id, { ...value, id });
    picker.setChannels(channelList());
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

  ctx.kv.watch('playout.input.*', (key, value) => {
    const id = key.slice('playout.input.'.length);
    if (value === undefined) inputs.delete(id);
    else inputs.set(id, value);
    rebuildSources();
  });

  ctx.backend.onChange((up) => root.classList.toggle('offline', !up));

  // Presets are sources too: show them before the inputs' initial replay delivers a key (a channel with no inputs
  // would otherwise keep an empty source list until the first input write).
  rebuildSources();
  ctx.state.set({ channel: model.channel, bus: model.bus, keys: [...model.keys], black: model.black, presets: model.presets, showPreview: model.showPreview });
  rebuildKeys();
  if (model.channel) selectChannel(model.channel);
  else {
    applyPreviews();
    updateAll();
  }
  return () => watchOff?.();
}
