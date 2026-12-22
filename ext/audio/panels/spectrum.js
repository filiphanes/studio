/**
 * Spectrum: what the desk's own analyser hears, of the strip it listens to. The desk calculates it; this panel draws what arrives and
 * nothing in between (lib/spectrum.js), and below it the last half minute when asked for (lib/spectrogram.js). The loudest band is named, or the one under the finger. Choosing a source changes what
 * is measured, for everybody at the desk, and no sound.
 */
export const icon = 'pulse'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { hzToPosition, positionToHz } from '../lib/eq.js';
import { RTA, bandHz, formatDb, parseStrip, stripLabel } from '../lib/model.js';
import { ROWS, ROW_MS, spectrogramCanvas } from '../lib/spectrogram.js';
import { SPECTRUM_CSS, heardNow, listenTo, sourceTitle, spectrumCanvas, watchSpectrum } from '../lib/spectrum.js';
import { injectStripCss } from '../lib/strip.js';
import { deskMenu, deskSetup, followDesk, remembered } from '../lib/ui.js';
import { UNIT_CSS, openUnit, unitForm } from '../lib/unit.js';

const PANEL_CSS = `
.ws { flex:1; min-height:0; display:flex; flex-direction:column; background:var(--panel); }
.ws-bar { flex:none; display:flex; flex-wrap:wrap; align-items:center; gap:4px; padding:4px 6px; }
.ws-bar select { min-height:32px; max-width:200px; }
.ws-bar .sc-btn { min-height:32px; }
.ws-bar .sc-btn.on { background:var(--accent-fill); }
.ws-bar output { margin-left:auto; min-width:150px; text-align:right; font:600 13px/1 var(--mono); font-variant-numeric:tabular-nums; }
.ws-plot { position:relative; flex:1; min-height:80px; margin:2px 8px 18px 34px; background:var(--bg-deep); outline:1px solid var(--border); touch-action:none; cursor:crosshair; }
.ws-plot > i { position:absolute; background:var(--border); pointer-events:none; }
.ws-plot > i.hz { top:0; bottom:0; width:1px; }
.ws-plot > i.db { left:0; right:0; height:1px; }
.ws-plot > i.at { top:0; bottom:0; width:1px; background:var(--text); }
.ws-plot small { position:absolute; font:9px/1 var(--mono); color:var(--text-dim); pointer-events:none; }
.ws-plot small.hz { top:calc(100% + 5px); translate:-50%; }
.ws-plot small.db { right:calc(100% + 5px); translate:0 -50%; }
.ws-past { flex:1.4; min-height:80px; display:flex; position:relative; }
.ws-past .ws-plot { flex:1; margin-top:0; margin-bottom:6px; overflow:hidden; }
.ws-past > small { position:absolute; right:calc(100% - 29px); translate:0 -50%; font:9px/1 var(--mono); color:var(--text-dim); white-space:nowrap; }
.ws-ramp { position:absolute; right:100%; top:0; bottom:0; width:4px; background:linear-gradient(to bottom, var(--text), var(--accent-fill) 45%, var(--bg-deep)); }
.ws-foot { flex:none; padding:2px 6px 4px; container-type:inline-size; }
@container (min-width:640px) { .ws-foot .sf-fields { display:grid; grid-template-columns:repeat(3, minmax(0, 1fr)); gap:8px; } }
`;
const HZ = [31.5, 63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
/** What the plot shows, from its top to its bottom, in dB. */
const RANGES = [[0, -90], [0, -60], [-20, -80], [-40, -100]];
/** The words of the readout are for reading: no faster than this. */
const READ_MS = 250;

export function mount(container, ctx) {
  const { h, Btn, Empty, Select, rafThrottle } = ctx.ui;
  const { t } = ctx;
  injectStripCss(ctx);
  ctx.ui.injectCss('audio-spectrum', UNIT_CSS + SPECTRUM_CSS + PANEL_CSS);

  const range = remembered(ctx, 'range');
  const following = remembered(ctx, 'follow');
  const past = remembered(ctx, 'past');
  let form = null;
  let latest = null; // the last frame
  let pointed = null; // the place of the finger or the mouse: { x, y } 0…1, y only in the past
  let listened = null; // what the frames are of
  let holding = false;
  let read = 0;

  const source = Select({ options: [], title: t('spectrum.source') });
  source.addEventListener('change', () => unit.send('source', source.value));
  const follow = Btn({ label: t('spectrum.follow'), title: t('spectrum.follow.title'), onClick: () => {
    following.set(following.get() === 'on' ? 'off' : 'on');
    followSelection();
    render();
  } });
  const peaks = Btn({ label: t('spectrum.peaks'), title: t('spectrum.peaks.title'), onClick: () => {
    canvas.hold((holding = !holding));
    render();
  } });
  const pastButton = Btn({ label: t('spectrum.past'), title: t('spectrum.past.title'), onClick: () => {
    past.set(past.get() === 'on' ? 'off' : 'on');
    showPast();
    render();
  } });
  pastButton.dataset.past = '';
  const scale = Select({ options: RANGES.map(([top, bottom], i) => ({ value: i, label: `${top} … ${bottom} dB`.replaceAll('-', '−') })), title: t('spectrum.range') });
  scale.addEventListener('change', () => (range.set(scale.value), drawRange()));
  const readout = h('output', { 'aria-live': 'off' });
  const other = h('span', { class: 'sc-hint' });

  const canvas = spectrumCanvas(ctx, () => desk.about?.rta);
  const ramp = h('span', { class: 'ws-ramp', hidden: true }); // which shade is which level
  const at = h('i', { class: 'at', hidden: true });
  const levels = h('div', { style: 'display:contents' });
  const lines = HZ.map((hz) => h('i', { class: 'hz', style: `left:${hzToPosition(hz) * 100}%` }));
  const names = HZ.map((hz) => h('small', { class: 'hz', style: `left:${hzToPosition(hz) * 100}%` }, hz >= 1000 ? `${hz / 1000}k` : hz));
  const plot = h('div', { class: 'ws-plot', role: 'img', 'aria-label': t('panels.spectrum') }, ...lines, canvas.el, levels, ramp, ...names, at);
  const pastBox = h('div', { class: 'ws-past', hidden: true });
  let picture = null; // the past, while it is shown
  const foot = h('div', { class: 'ws-foot' });
  const main = h('div', { class: 'ws' }, h('div', { class: 'ws-bar' }, source, follow, peaks, pastButton, scale, other, readout), plot, pastBox, foot);
  const none = Empty(t('spectrum.none'));
  const desk = followDesk(ctx, () => render(), () => {
    unit.reset();
    open();
  });
  const setup = deskSetup(ctx, () => desk, () => render());
  container.append(h('div', { class: 'wg sc-view' }, desk.el, main, none, setup.el));
  const unit = openUnit(ctx, desk, { onDef: () => build(), onChange: () => draw(), also: /\/name$/ });
  ctx.header.addSpacer();
  deskMenu(ctx, () => setup.edit());

  function drawRange() {
    const [top, bottom] = RANGES[range.get()] ?? RANGES[0];
    scale.value = String(RANGES.findIndex((r) => r[0] === top && r[1] === bottom));
    canvas.scale(top, bottom);
    picture?.canvas.scale(top, bottom);
    const every = [];
    for (let db = top - 10; db > bottom; db -= 10) every.push([db, `${((top - db) / (top - bottom)) * 100}%`]);
    levels.replaceChildren(...every.flatMap(([db, y]) => [h('i', { class: 'db', style: `top:${y}` }), h('small', { class: 'db', style: `top:${y}` }, String(db).replace('-', '−'))]));
  }

  /** The past begins when it is asked for, and is gone when it is not: nobody pays for a picture that is not shown. */
  function showPast() {
    const on = past.get() === 'on';
    if (on === !!picture) return;
    pastBox.hidden = ramp.hidden = !on;
    if (!on) {
      picture = null;
      pastBox.replaceChildren();
      return leave();
    }
    const cursor = h('i', { class: 'at', hidden: true });
    const history = spectrogramCanvas(ctx, () => desk.about?.rta);
    const every = [10, 20].map((s) => [s, `${((s * 1000) / (ROWS * ROW_MS)) * 100}%`]);
    const area = h('div', { class: 'ws-plot', role: 'img', 'aria-label': t('spectrum.past.title') }, history.el, ...HZ.map((hz) => h('i', { class: 'hz', style: `left:${hzToPosition(hz) * 100}%` })), ...every.map(([, y]) => h('i', { class: 'db', style: `top:${y}` })), cursor);
    picture = { canvas: history, cursor };
    pastBox.replaceChildren(area, ...every.map(([s, y]) => h('small', { style: `top:calc((100% - 6px) * ${parseFloat(y) / 100})` }, `−${s} s`)));
    pointable(area, true);
    drawRange();
  }

  /** The band under the finger, or the loudest: `1.25 kHz  −34.0 dB`, and in the past how long ago. */
  function say() {
    read = performance.now();
    const { rta } = desk.about ?? {};
    let band = -1;
    const back = pointed?.y !== undefined && picture ? picture.canvas.ago(pointed.y) : null;
    const frame = back ? back.bytes : latest;
    if (frame && rta && frame.length === rta.bands) {
      if (pointed !== null) band = Math.min(rta.bands - 1, Math.max(0, Math.round((Math.log(positionToHz(pointed.x) / rta.from) / Math.log(rta.to / rta.from)) * (rta.bands - 1))));
      else for (let i = 0; i < frame.length; i++) if (frame[i] < 180 && (band < 0 || frame[i] < frame[band])) band = i; // nothing under −90 dB is loud
    }
    const hz = band >= 0 && bandHz(rta, band);
    const text = band < 0 ? '—' : `${back ? `−${back.seconds.toFixed(1)} s  ` : ''}${hz < 1000 ? `${Math.round(hz)} Hz` : `${(hz / 1000).toFixed(2)} kHz`}  ${formatDb(-frame[band] / 2)} dB`;
    if (readout.textContent !== text) readout.textContent = text;
  }
  const watch = watchSpectrum(ctx, desk, () => true, (bytes) => {
    latest = bytes;
    canvas.draw(bytes);
    picture?.canvas.draw(bytes);
    if (!bytes || performance.now() - read > READ_MS) say();
  });
  const cursors = () => [at, picture?.cursor].filter(Boolean);
  function leave() {
    pointed = null;
    for (const line of cursors()) line.hidden = true;
    say();
  }
  /** The finger on `area` reads the band there; `inPast`: also the time. */
  function pointable(area, inPast = false) {
    const point = (e) => {
      const box = area.getBoundingClientRect();
      const part = (v, from, size) => Math.min(1, Math.max(0, (v - from) / size));
      pointed = { x: part(e.clientX, box.left, box.width), ...(inPast && { y: part(e.clientY, box.top, box.height) }) };
      for (const line of cursors()) {
        line.hidden = false;
        line.style.left = `${pointed.x * 100}%`;
      }
      say();
    };
    area.addEventListener('pointerdown', (e) => (area.setPointerCapture(e.pointerId), point(e)));
    area.addEventListener('pointermove', rafThrottle((e) => area.isConnected && (e.pointerType === 'mouse' || e.buttons) && point(e)));
    area.addEventListener('pointerleave', leave);
    area.addEventListener('pointercancel', leave);
  }
  pointable(plot);

  function build() {
    form?.dispose();
    const leaves = ['tap', 'detector', 'decay'].filter((leaf) => unit.def?.[leaf]);
    form = leaves.length ? unitForm(ctx, unit, leaves) : null;
    foot.replaceChildren(...(form ? [form.el] : []));
    render();
  }

  let optionsShown = '';
  function drawSources() {
    const label = (id) => {
      const strip = parseStrip(id);
      const [code, title] = [strip && stripLabel(...strip), sourceTitle(ctx, id)];
      return !strip || code === title ? title : `${code} · ${title}`;
    };
    const options = (unit.def?.source?.enum ?? []).map((id) => [id, label(id)]);
    const now = JSON.stringify(options);
    if (now !== optionsShown && document.activeElement !== source) {
      optionsShown = now;
      source.replaceChildren(...options.map(([value, text]) => h('option', { value }, text)));
    }
    const held = unit.get('source');
    source.disabled = !desk.usable || held === undefined;
    if (document.activeElement !== source || !unit.busy('source')) source.value = held ?? '';
  }

  function render() {
    watch();
    const has = !!desk.about?.rta;
    none.hidden = setup.shown || !desk.about || has;
    main.hidden = setup.shown || !has;
    if (!has || !unit.at) return;
    drawSources();
    follow.classList.toggle('on', following.get() === 'on');
    follow.setAttribute('aria-pressed', String(following.get() === 'on'));
    peaks.classList.toggle('on', holding);
    peaks.setAttribute('aria-pressed', String(holding));
    pastButton.classList.toggle('on', !!picture);
    pastButton.setAttribute('aria-pressed', String(!!picture));
    const now = heardNow(ctx);
    if (now !== undefined && now !== listened) {
      if (listened) picture?.canvas.begin();
      listened = now;
    }
    const elsewhere = now !== undefined && unit.get('source') !== undefined && now !== unit.get('source') && !unit.busy('source');
    other.hidden = !elsewhere;
    if (elsewhere) other.textContent = t('spectrum.now', { source: sourceTitle(ctx, now) });
    form?.update();
  }
  const draw = rafThrottle(render);

  /** The strip this operator picks is what they want to see; opening or reloading the panel asks for nothing. */
  function followSelection() {
    const { id } = ctx.selection.get('audio');
    if (following.get() !== 'on' || ctx.suspended || !desk.usable || !unit.def?.source?.enum.includes(id)) return;
    listenTo(ctx, unit.writer, id);
  }
  ctx.selection.on(followSelection);
  ctx.addDisposer(() => {
    form?.dispose();
    canvas.dispose();
  });
  const open = () => desk.about?.rta && unit.use(RTA.split('/'));
  drawRange();
  showPast();
  open();
  render();
}
