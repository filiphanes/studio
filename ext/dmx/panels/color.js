/**
 * Colour: a hue/saturation/brightness picker that programs the red, green and blue channels of the selected
 * fixtures (`dmx/programmer/<fixture>/<sub>/<channelType>`, fast parameters). Channel types are matched by name
 * (Red/Green/Blue or R/G/B), so any patched RGB fixture works. Quick swatches set common stage colours; the
 * colour presets of the show (presets with RGB values) recall like the Presets panel does. The header releases the colour
 * channels of the selection.
 */
export const icon = 'circle'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { useShow } from '../lib/store.js';
import { channelsOf, get, list } from '../lib/model.js';
import { recallPreset } from '../lib/command.js';
import { ctNames, presetThumb } from '../lib/thumbs.js';
import { createTiles } from '../lib/objects.js';
import { commandApi, dmxSelection, injectStyles, progRelease, progSet } from '../lib/ui.js';

const CSS = `
.dmx-col { display:flex; flex-direction:column; gap:8px; padding:8px; }
.dmx-col-pick { display:flex; gap:8px; height:180px; }
.dmx-col-sv { position:relative; flex:1; min-width:0; touch-action:none; cursor:crosshair; border:1px solid var(--border); }
.dmx-col-hue { position:relative; width:22px; flex:none; touch-action:none; cursor:ns-resize; border:1px solid var(--border); }
.dmx-col-sv canvas, .dmx-col-hue canvas { position:absolute; inset:0; width:100%; height:100%; }
.dmx-col-dot { position:absolute; width:12px; height:12px; margin:-6px 0 0 -6px; border:2px solid #fff; border-radius:50%; box-shadow:0 0 0 1px #000; pointer-events:none; }
.dmx-col-bar { position:absolute; left:-2px; right:-2px; height:4px; margin-top:-2px; border:1px solid #000; background:#fff; pointer-events:none; }
.dmx-col-row { display:flex; align-items:center; gap:6px; }
.dmx-col-sw { width:34px; height:28px; flex:none; border:1px solid var(--border-strong); }
.dmx-col-hex { width:9ch; font-family:var(--mono); }
.dmx-col-quick { display:grid; grid-template-columns:repeat(auto-fill, minmax(34px, 1fr)); gap:1px; background:var(--border); }
.dmx-col-quick button { all:unset; height:28px; cursor:pointer; }
.dmx-col-quick button:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.dmx-col-presets { --sc-tile-min:64px; }
`;

// data colour: stage colours for the quick row (red, green, blue, white, amber, lavender, cold, warm, cyan, magenta, yellow, pink)
const QUICK = ['#ff0000', '#00ff00', '#0000ff', '#ffffff', '#ffb000', '#c13bff', '#dce8ff', '#ffe0b3', '#00ffff', '#ff00ff', '#ffff00', '#ff6fa5']; // data colour

export const hsvToRgb = (h, s, v) => {
  const i = Math.floor(h / 60) % 6;
  const f = h / 60 - Math.floor(h / 60);
  const p = v * (1 - s);
  const q = v * (1 - f * s);
  const u = v * (1 - (1 - f) * s);
  const [r, g, b] = [[v, u, p], [q, v, p], [p, v, u], [p, q, v], [u, p, v], [v, p, q]][i];
  return { r, g, b };
};
export const rgbToHsv = (r, g, b) => {
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  let h = 0;
  if (d) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: max ? d / max : 0, v: max };
};
const hex2 = (x) => Math.round(Math.min(1, Math.max(0, x)) * 255).toString(16).padStart(2, '0');
export const rgbToHex = ({ r, g, b }) => `#${hex2(r)}${hex2(g)}${hex2(b)}`;
export const hexToRgb = (text) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(text ?? '').trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
};
/** Which colour a channel type's name stands for: 'r' | 'g' | 'b' | null. */
export const rgbLetter = (name) => {
  const n = String(name ?? '').trim().toLowerCase();
  if (n === 'r' || /\bred\b/.test(n)) return 'r';
  if (n === 'g' || /\bgreen\b/.test(n)) return 'g';
  if (n === 'b' || /\bblue\b/.test(n)) return 'b';
  return null;
};

export function mount(el, ctx) {
  const { h, Empty } = ctx.ui;
  const t = ctx.t;
  injectStyles(ctx);
  const show = useShow(ctx);
  const model = show.model;
  const sel = dmxSelection(ctx, show);
  const api = commandApi(ctx, show, sel);

  let hsv = { h: 0, s: 1, v: 1 };

  // ── header: readout · spacer · release colour ──
  const readout = ctx.header.addText('', { title: t('programmer.selection') });
  ctx.header.addSpacer();
  const releaseBtn = ctx.header.addButton({ icon: 'stop', label: t('color.release'), title: t('color.releaseTitle'), onClick: () => release() });

  /** The colour slots of the selected fixtures: [{ fixture, sub, ct, c: 'r'|'g'|'b' }]. */
  const slots = () => {
    const names = ctNames(model);
    const out = [];
    for (const id of sel.fixtures()) {
      if (!model.rec.fixture.has(id)) continue;
      for (const ch of channelsOf(model, id)) {
        const c = rgbLetter(names[ch.channelType]);
        if (c) out.push({ fixture: id, sub: ch.subId ?? 0, ct: ch.channelType, c });
      }
    }
    return out;
  };
  const apply = () => {
    const rgb = hsvToRgb(hsv.h, hsv.s, hsv.v);
    for (const s of slots()) progSet(ctx, s.fixture, s.sub, s.ct, rgb[s.c]);
  };
  const release = () => {
    for (const s of slots()) if (model.live.programmer.has(`${s.fixture}/${s.sub}/${s.ct}`)) progRelease(ctx, s.fixture, s.sub, s.ct);
  };

  // ── picker ──
  const svCv = h('canvas', { width: 128, height: 64 });
  const hueCv = h('canvas', { width: 1, height: 180 });
  const dot = h('div', { class: 'dmx-col-dot' });
  const bar = h('div', { class: 'dmx-col-bar' });
  const sv = h('div', { class: 'dmx-col-sv', role: 'slider', tabindex: 0, 'aria-label': t('color.satValue') }, svCv, dot);
  const hue = h('div', { class: 'dmx-col-hue', role: 'slider', tabindex: 0, 'aria-label': t('color.hue') }, hueCv, bar);
  const swatch = h('div', { class: 'dmx-col-sw' });
  const hexIn = h('input', { class: 'sc-input dmx-col-hex', type: 'text', spellcheck: false, 'aria-label': t('color.hex') });
  const native = h('input', { type: 'color', title: t('color.native') });
  const hsvText = h('span', { class: 'dmx-mono dmx-dim' });
  const quick = h('div', { class: 'dmx-col-quick' });
  const presetTiles = createTiles(ctx, {
    className: 'dmx-col-presets',
    onClick: (it) => {
      if (!recallPreset(api, it.id)) ctx.toast(t('presets.noValues'), 'warn');
    },
  });
  const presets = presetTiles.el;
  const empty = h('div');
  for (const c of QUICK) {
    const b = h('button', { type: 'button', title: c, style: `background:${c}` });
    b.addEventListener('click', () => setHex(c, true));
    quick.append(b);
  }
  el.append(
    h(
      'div',
      { class: 'sc-view' },
      h('style', {}, CSS),
      h('div', { class: 'sc-scroll' }, empty, h('div', { class: 'dmx-col' }, h('div', { class: 'dmx-col-pick' }, sv, hue), h('div', { class: 'dmx-col-row' }, swatch, hexIn, native, hsvText), quick), presets),
    ),
  );

  const paintHue = () => {
    const c = hueCv.getContext('2d');
    const g = c.createLinearGradient(0, 0, 0, hueCv.height);
    for (let i = 0; i <= 6; i++) g.addColorStop(i / 6, `hsl(${i * 60}, 100%, 50%)`);
    c.fillStyle = g;
    c.fillRect(0, 0, hueCv.width, hueCv.height);
  };
  const paintSv = () => {
    const c = svCv.getContext('2d');
    const { width: w, height: hh } = svCv;
    c.fillStyle = `hsl(${hsv.h}, 100%, 50%)`;
    c.fillRect(0, 0, w, hh);
    const white = c.createLinearGradient(0, 0, w, 0);
    white.addColorStop(0, 'rgba(255,255,255,1)');
    white.addColorStop(1, 'rgba(255,255,255,0)');
    c.fillStyle = white;
    c.fillRect(0, 0, w, hh);
    const black = c.createLinearGradient(0, 0, 0, hh);
    black.addColorStop(0, 'rgba(0,0,0,0)');
    black.addColorStop(1, 'rgba(0,0,0,1)');
    c.fillStyle = black;
    c.fillRect(0, 0, w, hh);
  };
  paintHue();

  const show2 = () => {
    const hex = rgbToHex(hsvToRgb(hsv.h, hsv.s, hsv.v));
    paintSv();
    dot.style.left = `${hsv.s * 100}%`;
    dot.style.top = `${(1 - hsv.v) * 100}%`;
    bar.style.top = `${(hsv.h / 360) * 100}%`;
    swatch.style.background = hex;
    if (document.activeElement !== hexIn) hexIn.value = hex;
    native.value = hex;
    hsvText.textContent = `H ${Math.round(hsv.h)}° S ${Math.round(hsv.s * 100)}% V ${Math.round(hsv.v * 100)}%`;
    sv.setAttribute('aria-valuetext', `${Math.round(hsv.s * 100)}% · ${Math.round(hsv.v * 100)}%`);
    hue.setAttribute('aria-valuenow', String(Math.round(hsv.h)));
  };
  const setHsv = (next, emit) => {
    hsv = { ...hsv, ...next };
    show2();
    if (emit) apply();
  };
  function setHex(text, emit) {
    const rgb = hexToRgb(text);
    if (rgb) setHsv(rgbToHsv(rgb.r, rgb.g, rgb.b), emit);
  }
  hexIn.addEventListener('change', () => setHex(hexIn.value, true));
  native.addEventListener('input', () => setHex(native.value, true));

  const drag = (area, fn) => {
    area.addEventListener('pointerdown', (e) => {
      area.setPointerCapture(e.pointerId);
      const move = (ev) => {
        const r = area.getBoundingClientRect();
        fn(Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height)));
      };
      move(e);
      const up = () => {
        area.removeEventListener('pointermove', move);
        area.removeEventListener('pointerup', up);
        area.removeEventListener('pointercancel', up);
      };
      area.addEventListener('pointermove', move);
      area.addEventListener('pointerup', up);
      area.addEventListener('pointercancel', up);
    });
  };
  drag(sv, (x, y) => setHsv({ s: x, v: 1 - y }, true));
  drag(hue, (_x, y) => setHsv({ h: Math.min(359.9, y * 360) }, true));
  sv.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 0.1 : 0.02;
    const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[e.key];
    if (!d) return;
    e.preventDefault();
    setHsv({ s: Math.min(1, Math.max(0, hsv.s + d[0])), v: Math.min(1, Math.max(0, hsv.v + d[1])) }, true);
  });
  hue.addEventListener('keydown', (e) => {
    const d = { ArrowUp: -1, ArrowDown: 1 }[e.key];
    if (!d) return;
    e.preventDefault();
    setHsv({ h: (hsv.h + d * (e.shiftKey ? 15 : 3) + 360) % 360 }, true);
  });

  // ── colour presets of the show ──
  let presetKey = '';
  const renderPresets = () => {
    const names = ctNames(model);
    const colour = list(model, 'preset').filter((p) => (p.values ?? []).some((v) => rgbLetter(names[v.channelType])));
    const key = JSON.stringify(colour.map((p) => [p.id, p.name, p.values]));
    if (key === presetKey) return;
    presetKey = key;
    presetTiles.set(colour.map((p) => ({ id: p.id, label: p.name || String(p.id), thumb: presetThumb(model, p), title: t('presets.title', { n: (p.values ?? []).length }) })));
  };

  /** Follow the primary fixture's programmed colour when the selection changes. */
  const syncFromProgrammer = () => {
    const s = slots().filter((x) => x.fixture === slots()[0]?.fixture);
    const rgb = { r: null, g: null, b: null };
    for (const x of s) if (rgb[x.c] == null) rgb[x.c] = model.live.programmer.get(`${x.fixture}/${x.sub}/${x.ct}`) ?? null;
    if (rgb.r == null && rgb.g == null && rgb.b == null) return;
    setHsv(rgbToHsv(rgb.r ?? 0, rgb.g ?? 0, rgb.b ?? 0), false);
  };

  const render = () => {
    const ids = sel.fixtures().filter((id) => model.rec.fixture.has(id));
    const f = ids.length ? get(model, 'fixture', ids[0]) : null;
    readout.set(!f ? '' : ids.length === 1 ? `${f.id} · ${f.name ?? ''}` : t('programmer.many', { n: ids.length, name: f.name ?? f.id }));
    const n = slots().length;
    releaseBtn.setDisabled(!n);
    empty.replaceChildren(!ids.length ? Empty(t('programmer.none'), t('programmer.noneHint')) : !n ? Empty(t('color.noRgb')) : '');
    renderPresets();
  };
  show.on(render);
  sel.on(() => {
    render();
    syncFromProgrammer();
  });
  show2();
  render();
  syncFromProgrammer();
}
