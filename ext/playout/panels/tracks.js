/**
 * Tracks: every channel of an audio device recorded as a file of its own, with the waveform of each as it comes in: enough to see that
 * every microphone is there, at a level, and does not clip (server/tracks.js). The files are in the media store: Media lists them.
 *
 * The device is open while this panel is visible, so what is wrong is seen before the recording begins. What is recorded is red, what
 * came before grey, and a bar that reaches full scale is yellow. The picture is drawn as it grows, a pixel per bar (../waveform.js),
 * and only for the rows in view. The time it shows and the tracks' height are the panel's own (`ctx.state`: `span`, `height`).
 */
export const icon = 'record'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { clamp, formatDuration, formatRunningTime } from '@studio/util';
import { CONFIG, DEVICES, FORMATS, STATE, TRACK, WATCH, WAVEFORM, sizeOf, tracksOf } from '../tracks.js';
import { schemaFor } from '@studio/schemas';
import { createTrackPicture, createWave, historyQuery, parseFrame, COLUMNS_PER_SECOND } from '../waveform.js';

const CSS = `
.wt-banners:empty, .wt-view [hidden] { display:none !important; }
.wt-setup { display:flex; flex-direction:column; align-items:center; justify-content:center; gap:10px; flex:1; padding:16px; text-align:center; color:var(--text-dim); }
.wt-setup b { color:var(--text); }
.wt-setup .sc-btn { height:32px; }
.wt-found { display:flex; flex-direction:column; gap:1px; }
.wt { flex:1; min-height:0; overflow:auto; display:grid; align-content:stretch; grid-template-columns:repeat(auto-fit, minmax(min(100%, 440px), 1fr)); grid-auto-rows:var(--wt-height, minmax(30px, 72px)); gap:1px 6px; background:var(--panel); }
.wt-row { position:relative; display:grid; grid-template-columns:44px 108px minmax(0, 1fr); align-items:stretch; background:var(--bg-deep); content-visibility:auto; contain-intrinsic-size:auto none auto var(--wt-height, 30px); }
.wt-row button { border:0; background:var(--header); color:var(--text); cursor:pointer; touch-action:manipulation; }
.wt-row button:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.wt-num { font:600 11px/1 var(--mono); border-left:3px solid var(--border-strong) !important; }
.wt-num[aria-pressed=true] { border-left-color:var(--err) !important; }
.wt-row.rec .wt-num { background:var(--err); color:#fff; }
.wt-num:disabled { cursor:default; }
.wt-name { padding:0 6px; text-align:left; font:600 12px/1.15 var(--sans); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.wt-row.off .wt-num, .wt-row.off .wt-name { color:var(--text-faint); background:var(--panel-2); }
.wt-row.off canvas { opacity:.35; }
.wt-row canvas { width:100%; height:100%; min-height:0; display:block; }
.wt-time:not(:empty) { margin:0 6px; }
.wt-grip { position:absolute; inset:auto 0 0; height:6px; cursor:row-resize; touch-action:none; }
.wt-grip:hover, .wt-grip.active { background:linear-gradient(transparent calc(100% - 2px), var(--accent) 0); }
@media (pointer:coarse) { .wt-grip { right:auto; width:152px; height:14px; } } /* a finger on a waveform scrolls */
`;
/** The times the picture can show, in seconds; null: everything, since the recording began. */
const SPANS = [10, 20, 30, 60, 120, 300, 600, 1200, 1800, 3600, 7200, null];
/** How far a wheel or a pinch turns for the next of them. */
const TURN = 40;
/** The height of a track, in pixels, when it is not the panel that is shared among them. */
const [LOWEST, HIGHEST] = [20, 400];
/** No picture is drawn in more detail than this. */
const TALLEST = 240;

export function mount(container, ctx) {
  const { h, Banner, Btn, contextMenu, inlineEdit } = ctx.ui;
  const { t } = ctx;
  ctx.ui.injectCss('playout-tracks', CSS);

  const token = `${WATCH}/${ctx.ui.viewId(ctx)}`;
  ctx.ui.holdToken(ctx, () => token);
  const saved = ctx.state.get() ?? {};
  let zoomed = SPANS.includes(saved.span) ? SPANS.indexOf(saved.span) : SPANS.indexOf(60);
  let height = Number.isFinite(saved.height) ? clamp(saved.height, LOWEST, HIGHEST) : null; // null: they share the panel
  const span = () => SPANS[zoomed] && SPANS[zoomed] * COLUMNS_PER_SECOND;

  let state = {};
  let devices = [];
  let config = {};
  let rows = [];
  let wave = createWave({ span: span() });
  const recorded = () => (['recording', 'done', 'failed'].includes(state.recording?.state) && state.recording.from !== undefined ? state.recording : null);
  const recording = () => ['recording', 'waiting'].includes(state.recording?.state);

  // ── the header ──

  const keyOf = ({ node, device }) => `${node}/${device}`;
  const deviceLabel = ({ name, channels }) => `${name} · ${t('tracks.channels', { count: channels })}`;
  const configure = (change) => ctx.kv.write(CONFIG, { ...config, ...change });
  const choose = ({ node, device, name }) => configure({ node, device, name });
  const deviceSelect = ctx.header.addSelect({
    onChange: (key) => {
      const found = devices.find((device) => keyOf(device) === key);
      if (found) choose(found);
    },
  });
  const formatSelect = ctx.header.addSelect({ onChange: (format) => configure({ format }) });
  const zoomOut = ctx.header.addButton({ icon: 'zoomOut', title: t('tracks.zoomOut'), onClick: () => zoom(1) });
  const shownTime = ctx.header.addText('', { mono: true, title: t('tracks.span') });
  const zoomIn = ctx.header.addButton({ icon: 'zoomIn', title: t('tracks.zoomIn'), onClick: () => zoom(-1) });
  ctx.header.addSpacer();
  const time = ctx.header.addText('', { mono: true, title: t('tracks.time') });
  time.el.classList.add('wt-time');
  const record = ctx.header.addButton({ icon: 'record', label: t('tracks.record'), title: t('commands.record.description'), pin: true, onClick: () => ctx.commands.run('playout.record') });
  const stop = ctx.header.addButton({ icon: 'stop', label: t('tracks.stop'), title: t('tracks.stop.title'), variant: 'danger', confirm: true, onClick: () => ctx.commands.run('playout.stopRecording') });
  let offered = '';
  /** What there is to choose from: the devices, one that is gone too, and the formats with what an hour of the tracks takes. */
  function showChoices(tracks) {
    const chosen = config.device ? keyOf(config) : '';
    const known = devices.some((found) => keyOf(found) === chosen);
    const channels = tracks.filter(({ on }) => on).flatMap((track) => track.channels).length;
    const formatSchema = schemaFor('config/playout/recording')?.schema?.properties?.format ?? {};
    const formatLabel = (id) => formatSchema.gddOptions?.labels?.[id] ?? id;
    const format = FORMATS[config.format] ? config.format : formatSchema.default;
    const options = [
      [...(known ? [] : [{ value: chosen, label: chosen ? t('tracks.gone', { device: config.name || config.device }) : t('tracks.choose') }]), ...devices.map((found) => ({ value: keyOf(found), label: deviceLabel(found) }))],
      Object.entries(FORMATS).map(([value, one]) => {
        const label = formatLabel(value);
        return { value, label: channels ? `${label} · ${t('tracks.perHour', { size: sizeOf(one, channels, state.rate ?? undefined) })}` : label };
      }),
    ];
    const now = JSON.stringify(options);
    if (now !== offered) {
      offered = now;
      deviceSelect.setOptions(options[0]);
      formatSelect.setOptions(options[1]);
    }
    deviceSelect.value = chosen;
    formatSelect.value = format;
    for (const [select, title] of [[deviceSelect, 'tracks.device'], [formatSelect, 'tracks.format']]) {
      select.el.disabled = recording() || !ctx.backend.online;
      select.el.title = recording() ? t('tracks.locked') : t(title);
    }
  }

  // ── the rows ──

  const banners = h('div', { class: 'wt-banners' });
  const grid = h('div', { class: 'wt' });
  const setup = h('div', { class: 'wt-setup' });
  container.append(h('div', { class: 'wt-view sc-view' }, banners, grid, setup));

  const put = (n, change) => ctx.kv.write(`${TRACK}${n}`, change, { merge: true });

  let colors = null;
  /** How a column of a track is drawn now: recorded, or only heard. */
  const colorOf = (track) => {
    colors ??= ((style) => ({ clip: style.getPropertyValue('--warn'), rec: style.getPropertyValue('--err'), heard: style.getPropertyValue('--text-faint') }))(getComputedStyle(container));
    const made = recorded();
    const mine = made && state.epoch === wave.epoch && made.tracks?.includes(track.n) !== false;
    const [from, to] = mine ? [made.from, made.to ?? Infinity] : [Infinity, Infinity];
    return (column, clipped) => (clipped ? colors.clip : column >= from && column < to ? colors.rec : colors.heard);
  };

  function createRow(track) {
    const num = h('button', { type: 'button', class: 'wt-num' });
    const name = h('button', { type: 'button', class: 'wt-name' });
    const canvas = h('canvas', { 'aria-hidden': 'true' });
    const grip = h('div', { class: 'wt-grip', title: t('tracks.height.drag') });
    const el = h('div', { class: 'wt-row', 'data-track': track.n }, num, name, canvas, grip);
    const picture = createTrackPicture(canvas);
    const row = {
      el,
      track,
      update(next) {
        row.track = next;
        const { n, channels, on } = next;
        const label = channels.join('+');
        const made = state.recording?.tracks?.includes(n) && recording();
        num.textContent = label;
        num.disabled = recording();
        num.setAttribute('aria-pressed', String(on));
        num.title = recording() ? t('tracks.locked') : t(on ? 'tracks.on' : 'tracks.off', { track: label });
        if (!name.querySelector('input')) name.textContent = next.name || t('tracks.unnamed', { track: label });
        name.title = recording() ? t('tracks.rename.later') : t('tracks.rename');
        el.classList.toggle('off', recording() ? !made : !on);
        el.classList.toggle('rec', made === true && state.recording.state === 'recording');
      },
      /** Out of view nothing is drawn; coming back, everything is. */
      draw(change) {
        if (row.skipped) return void (row.stale = true);
        picture.draw(wave, row.track.channels, row.stale ? { all: true } : change, { sliding: span() !== null, height: detail, colorOf: colorOf(row.track) });
        row.stale = false;
      },
      skipped: false,
      stale: true,
    };
    const rename = () => inlineEdit(name, { value: row.track.name, allowEmpty: true, onCommit: (text) => put(row.track.n, { name: text }) });
    num.addEventListener('click', () => put(row.track.n, { on: !row.track.on }));
    name.addEventListener('click', rename);
    contextMenu(el, () => {
      const { n, on, stereo } = row.track;
      return [
        { label: t('tracks.rename'), icon: 'edit', onClick: () => setTimeout(rename) },
        { label: t(on ? 'tracks.leaveOut' : 'tracks.include'), icon: 'record', disabled: recording(), onClick: () => put(n, { on: !on }) },
        ...(stereo || n < state.channels ? [{ label: t(stereo ? 'tracks.split' : 'tracks.join', { next: n + 1 }), icon: stereo ? 'unlink' : 'link', disabled: recording(), onClick: () => put(n, { stereo: !stereo }) }] : []),
      ];
    });
    grip.addEventListener('pointerdown', (e) => e.button === 0 && dragHeight(e, grip, el));
    grip.addEventListener('dblclick', () => resize(null));
    el.addEventListener('contentvisibilityautostatechange', (e) => {
      row.skipped = e.skipped;
      if (!e.skipped && row.stale) row.draw({ all: true });
    });
    return row;
  }

  let shape = '';
  function drawRows() {
    const tracks = tracksOf((n) => ctx.kv.get(`${TRACK}${n}`), state.channels ?? 0);
    const next = tracks.map(({ channels }) => channels.join('+')).join();
    if (next !== shape) {
      shape = next;
      rows = tracks.map(createRow);
      grid.replaceChildren(...rows.map((row) => row.el));
      sizes.disconnect();
      if (rows.length) sizes.observe(rows[0].el); // all are as high as the first
      drawAll();
    }
    rows.forEach((row, i) => row.update(tracks[i]));
    showChoices(tracks);
  }
  const drawAll = () => rows.forEach((row) => row.draw({ all: true }));

  // ── the time shown, and the tracks' height ──

  function showZoom() {
    shownTime.set(SPANS[zoomed] === null ? t('tracks.span.all') : formatDuration(SPANS[zoomed]));
    zoomIn.setDisabled(zoomed === 0);
    zoomOut.setDisabled(zoomed === SPANS.length - 1);
  }
  function zoom(by) {
    const next = clamp(zoomed + by, 0, SPANS.length - 1);
    if (next === zoomed) return;
    zoomed = next;
    ctx.state.set({ span: SPANS[zoomed] });
    showZoom();
    load();
  }
  let turned = 0;
  grid.addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey) return; // a pinch on a trackpad comes as a wheel with Ctrl
    e.preventDefault();
    turned += e.deltaMode ? e.deltaY * TURN : e.deltaY;
    if (Math.abs(turned) < TURN) return;
    zoom(Math.sign(turned));
    turned = 0;
  }, { passive: false });

  let detail = 40; // pixels of a picture from top to bottom: what the screen has, up to TALLEST
  const sizes = new ResizeObserver(([{ contentRect }]) => {
    const next = Math.min(TALLEST, Math.round(contentRect.height * devicePixelRatio));
    if (!next || next === detail) return; // 0: a hidden tab
    detail = next;
    drawAll();
  });
  ctx.addDisposer(() => sizes.disconnect());
  function showHeight(px) {
    height = px;
    if (px === null) grid.style.removeProperty('--wt-height');
    else grid.style.setProperty('--wt-height', `${px}px`);
  }
  function resize(px) {
    showHeight(px);
    ctx.state.set({ height });
  }
  /** The lower edge of a track moves with the pointer, and the others get the same height: the tracks above it scroll away as they grow. */
  function dragHeight(e, grip, el) {
    e.preventDefault();
    const from = { y: e.clientY, height: el.offsetHeight, scroll: grid.scrollTop };
    const above = Math.round((el.offsetTop - grid.firstElementChild.offsetTop) / (from.height + 1));
    const move = ({ clientY }) => {
      const next = clamp(Math.round(from.height + clientY - from.y), LOWEST, HIGHEST);
      if (next === height || (height === null && next === from.height)) return;
      showHeight(next);
      grid.scrollTop = from.scroll + above * (next - from.height);
    };
    const end = () => {
      grip.classList.remove('active');
      grip.removeEventListener('pointermove', move);
      ctx.state.set({ height });
    };
    grip.classList.add('active');
    grip.setPointerCapture(e.pointerId);
    grip.addEventListener('pointermove', move);
    grip.addEventListener('lostpointercapture', end, { once: true });
  }

  // ── the waveform ──

  let asked = 0;
  let late = null; // frames that came while the past is on its way
  async function load() {
    const mine = ++asked;
    late = [];
    wave = createWave({ span: span() });
    const past = await ctx.bus.request(WAVEFORM, historyQuery(span())).then(parseFrame, () => null); // not open yet: the next frame asks again
    if (mine !== asked) return;
    const frames = late;
    late = null;
    if (past) wave.load(past);
    for (const frame of frames) wave.add(frame);
    drawAll();
  }
  ctx.bus.subscribe(WAVEFORM, (bytes) => {
    const frame = parseFrame(bytes);
    if (!frame) return;
    if (late) return void late.push(frame);
    const change = wave.add(frame);
    if (!change) return void load();
    for (const row of rows) row.draw(change);
  });

  // ── everything ──

  function problems() {
    if (!ctx.backend.online) return [['warn', t('offline')]];
    const out = [];
    const made = state.recording;
    if (state.state === 'engine') out.push(['warn', t('tracks.engine')]);
    if (state.state === 'missing') out.push(['warn', t('tracks.missing', { device: config.name || config.device })]);
    if (state.state === 'failed') out.push(['warn', t('tracks.failed', { error: state.error })]);
    if (made?.state === 'waiting' && state.state !== 'opening' && state.state !== 'open') out.push(['err', t('tracks.interrupted')]);
    if (made?.state === 'failed') out.push(['err', t('tracks.ended', { error: made.error })]);
    if (made && state.lost) out.push(['warn', t('tracks.lost', { time: `${state.lost} s` })]);
    return out;
  }

  let shown = '';
  function render() {
    const unset = state.state === 'unset' || (state.state === 'engine' && !config.device);
    const messages = problems();
    const now = JSON.stringify([messages, unset && devices]);
    if (now !== shown) {
      shown = now;
      banners.replaceChildren(...messages.map(([level, text]) => Banner({ level }, text)));
      setup.replaceChildren(h('b', {}, t('tracks.unset')), t('tracks.hint'), h('div', { class: 'wt-found' }, ...(devices.length ? devices.map((found) => Btn({ label: deviceLabel(found), onClick: () => choose(found) })) : [t('tracks.noDevices')])));
    }
    setup.hidden = state.state !== 'unset'; // without an engine the banner says it all
    grid.hidden = unset;
    record.el.hidden = recording();
    stop.el.hidden = !recording();
    record.setDisabled(!ctx.backend.online || unset || !['open', 'opening', 'idle'].includes(state.state));
    drawRows();
    tick();
  }

  let ticking = null;
  function tick() {
    const at = state.recording?.state === 'recording' ? state.recording.startedAt : null;
    time.set(at === null ? '' : formatRunningTime((ctx.bus.now() - at) / 1000));
    clearTimeout(ticking);
    if (at !== null && !ctx.suspended) ticking = setTimeout(tick, 1000 - ((((ctx.bus.now() - at) % 1000) + 1000) % 1000));
  }
  ctx.addDisposer(() => clearTimeout(ticking));
  ctx.onSuspend(tick);

  let part = ''; // the part of the waveform that is recorded
  ctx.kv.watch(STATE, (_key, value) => {
    state = value ?? {};
    render();
    const { from, to, tracks } = recorded() ?? {};
    const next = JSON.stringify([state.epoch, from, to, tracks]);
    if (next === part) return;
    const begins = span() === null && JSON.parse(part || '[]')[1] !== from;
    part = next;
    if (begins) load();
    else drawAll();
  });
  ctx.kv.watch(`${TRACK}*`, ctx.ui.rafThrottle(render));
  ctx.kv.watch(DEVICES, (_key, value) => {
    devices = value ?? [];
    render();
  });
  ctx.kv.watch(CONFIG, (_key, value) => {
    config = value ?? {};
    render();
  });
  ctx.backend.onChange(render);
  showZoom();
  showHeight(height);
  render();
}
