/**
 * Colors: parsing and formatting, the picker, and the color field of forms (swatch + hex text) that opens it in a popover.
 *
 *  - Values are hex strings: "#rrggbb", or "#rrggbbaa" when the field takes alpha and the color is not opaque
 *    (`alpha: 'always'` keeps the eight digits, as a GDD `color-rrggbbaa` field expects). Typed text may be any of
 *    #rgb, #rgba, #rrggbb, #rrggbbaa, rgb()/rgba() or "transparent"; it is normalized before it is written.
 *  - The picker is a saturation/value square, a hue bar, an alpha bar (alpha fields only), the hex text, the studio
 *    palette and this browser's recent colors. Every change applies live. It stands in a panel (DMX Color) as in the
 *    popover of a field.
 *  - The palette is shared by every operator (KV `palette/colors`, an array of hex strings): "+" adds the current
 *    color, a right-click on a swatch removes it. Until anyone edits it, a default broadcast set is shown.
 *    The store is installed once per page by the panel context (`setPaletteStore`); without one (Node tests) the
 *    default set is used read-only.
 *
 * Nothing here touches the DOM at import time, so the parsing helpers are tested in Node.
 */
import { clamp } from './util.js';

export const DEFAULT_PALETTE = Object.freeze(['#ffffff', '#c0c0c0', '#808080', '#000000', '#e53935', '#fb8c00', '#fdd835', '#43a047', '#00acc1', '#1e88e5', '#3949ab', '#8e24aa']);
const RECENT_KEY = 'studio.recentColors';
const RECENT_MAX = 8;

// ───────────────────────── parsing and formatting ─────────────────────────

const hex2 = (n) => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, '0');

/** Any supported color text → { r, g, b, a } (channels 0–255, a 0–1), or null. */
export function parseColor(text) {
  const s = String(text ?? '').trim().toLowerCase();
  if (!s) return null;
  if (s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
  let m = /^#?([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(s);
  if (m) {
    let h = m[1];
    if (h.length <= 4) h = [...h].map((c) => c + c).join('');
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1 };
  }
  m = /^rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*(?:[,/]\s*([\d.]+)(%?)\s*)?\)$/.exec(s);
  if (m) {
    const a = m[4] == null ? 1 : m[5] ? Number(m[4]) / 100 : Number(m[4]);
    const ch = [m[1], m[2], m[3]].map(Number);
    if (ch.some((n) => !(n >= 0 && n <= 255)) || !(a >= 0 && a <= 1)) return null;
    return { r: ch[0], g: ch[1], b: ch[2], a };
  }
  return null;
}

/** { r, g, b, a } → hex. `alpha`: false drops alpha, true writes it only when not opaque, 'always' always. */
export function formatColor(c, { alpha = false } = {}) {
  const base = `#${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}`;
  if (!alpha) return base;
  const a = clamp(c.a ?? 1);
  return alpha === 'always' || a < 1 ? `${base}${hex2(a * 255)}` : base;
}

/** Typed text → the value to write (normalized hex), or null when it is not a color. */
export function normalizeColor(text, { alpha = false } = {}) {
  const c = parseColor(text);
  return c ? formatColor(c, { alpha }) : null;
}

/** Whether a color property takes alpha: `x-ui.alpha`, a GDD `color-rrggbbaa`, or a pattern that accepts 8 digits. */
export function colorAlphaOf(p = {}) {
  const ui = p['x-ui'] ?? {};
  if (typeof ui.alpha === 'boolean') return ui.alpha;
  if (p.gddType === 'color-rrggbbaa') return 'always';
  if (String(p.gddType ?? '').startsWith('color-rrggbb')) return false;
  if (typeof p.pattern === 'string') {
    try {
      const re = new RegExp(p.pattern);
      return re.test('#11223344') && re.test('#112233');
    } catch {
      return false;
    }
  }
  return false;
}

export function rgbToHsv({ r, g, b }) {
  const R = r / 255;
  const G = g / 255;
  const B = b / 255;
  const max = Math.max(R, G, B);
  const d = max - Math.min(R, G, B);
  let h = 0;
  if (d) {
    if (max === R) h = ((G - B) / d) % 6;
    else if (max === G) h = (B - R) / d + 2;
    else h = (R - G) / d + 4;
    h = (h * 60 + 360) % 360;
  }
  return { h, s: max ? d / max : 0, v: max };
}

export function hsvToRgb({ h, s, v }) {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return { r: (r + m) * 255, g: (g + m) * 255, b: (b + m) * 255 };
}

/** CSS for a color over the transparency checkerboard (a swatch). */
const swatchBg = (hex) => `linear-gradient(${hex}, ${hex}), var(--sf-checker)`;

// ───────────────────────── palette ─────────────────────────

let paletteStore = null;
const paletteListeners = new Set();

/** Install the shared palette: { get(): string[] | null, set(list), subscribe(fn) → off }. First install wins. */
export function setPaletteStore(store) {
  if (paletteStore) return;
  paletteStore = store;
  store.subscribe?.(() => paletteListeners.forEach((fn) => fn()));
}
export const paletteColors = () => paletteStore?.get() ?? [...DEFAULT_PALETTE];
const savePalette = (list) => paletteStore?.set([...new Set(list)].slice(0, 48));

function recentColors() {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(list) ? list.filter((c) => typeof c === 'string' && parseColor(c)) : [];
  } catch {
    return [];
  }
}
function pushRecent(hex) {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify([hex, ...recentColors().filter((c) => c !== hex)].slice(0, RECENT_MAX)));
  } catch {
    /* storage unavailable */
  }
}

// ───────────────────────── DOM helpers ─────────────────────────

const el = (tag, attrs = {}, ...children) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'value') n.value = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : String(v));
  }
  n.append(...children.flat().filter((c) => c != null && c !== false));
  return n;
};

/**
 * Drag on a surface with the main button: fn(fx, fy) with the pointer's position inside it (0…1), on press and while
 * dragging. A Ctrl-click is a Mac's right-click.
 */
function dragSurface(surface, fn) {
  const at = (e) => {
    const r = surface.getBoundingClientRect();
    fn(clamp((e.clientX - r.left) / (r.width || 1)), clamp((e.clientY - r.top) / (r.height || 1)));
  };
  surface.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.ctrlKey) return;
    e.preventDefault();
    surface.setPointerCapture?.(e.pointerId);
    surface.focus?.();
    at(e);
    const up = () => {
      surface.removeEventListener('pointermove', at);
      surface.removeEventListener('pointerup', up);
      surface.removeEventListener('pointercancel', up);
    };
    surface.addEventListener('pointermove', at);
    surface.addEventListener('pointerup', up);
    surface.addEventListener('pointercancel', up);
  });
}

// ───────────────────────── the picker ─────────────────────────

/** Text that is a whole color while it is typed: not the #rgb on the way to #rrggbb, which Enter takes. */
const WHOLE = /^#?([0-9a-f]{6}|[0-9a-f]{8})$|\)$|^transparent$/i;

/**
 * The picker as an element. `onInput(hex, { r, g, b, a })` runs on every change by hand, one per frame, with the color
 * unrounded beside it. `colors: { label, list }` are swatches of the caller's own, above the palette. `onEnter`: Enter or
 * Escape in the hex text. A color that was picked joins the recent ones when the focus leaves the picker. Returns
 * { el, value(), set(color), focus(), done(), dispose() }: `set` shows a color from elsewhere (text or { r, g, b, a }),
 * `done()` ends a choice as leaving does.
 */
export function colorPicker({ value = '#000000', alpha = false, colors = null, onInput = null, onEnter = null, t = (k) => k } = {}) {
  const start = parseColor(value) ?? { r: 0, g: 0, b: 0, a: 1 };
  let hsv = rgbToHsv(start);
  let a = alpha ? (start.a ?? 1) : 1;
  const current = () => formatColor({ ...hsvToRgb(hsv), a }, { alpha });

  const svDot = el('span', { class: 'sf-cpick-dot' });
  const sv = el('div', { class: 'sf-cpick-sv', tabindex: '0', role: 'group', 'aria-label': t('color.sv') }, el('span', { class: 'sf-cpick-sv-w' }), el('span', { class: 'sf-cpick-sv-b' }), svDot);
  const hueKnob = el('span', { class: 'sf-cpick-knob' });
  const hue = el('div', { class: 'sf-cpick-hue', tabindex: '0', role: 'slider', 'aria-label': t('color.hue'), 'aria-valuemin': '0', 'aria-valuemax': '360' }, hueKnob);
  const alphaKnob = el('span', { class: 'sf-cpick-knob' });
  const alphaFill = el('span', { class: 'sf-cpick-alpha-fill' });
  const alphaBar = alpha ? el('div', { class: 'sf-cpick-alpha', tabindex: '0', role: 'slider', 'aria-label': t('color.alpha'), 'aria-valuemin': '0', 'aria-valuemax': '100' }, alphaFill, alphaKnob) : null;
  const hexIn = el('input', { class: 'sc-input sf-cpick-hex', spellcheck: 'false', autocomplete: 'off', 'aria-label': t('color.hex') });
  const preview = el('span', { class: 'sf-cpick-preview' });
  const paletteBox = el('div', { class: 'sf-cpick-swatches', role: 'listbox', 'aria-label': t('color.palette') });
  const recentBox = el('div', { class: 'sf-cpick-swatches recent', role: 'listbox', 'aria-label': t('color.recent') });
  const addBtn = el('button', { type: 'button', class: 'sf-cpick-add', title: t('color.addToPalette'), 'aria-label': t('color.addToPalette') }, '+');
  const own = colors && [
    el('div', { class: 'sf-cpick-h' }, el('span', {}, colors.label)),
    el('div', { class: 'sf-cpick-swatches', role: 'listbox', 'aria-label': colors.label }, colors.list.map((hex) => swatch(hex))),
  ];
  const box = el(
    'div',
    { class: 'sf-cpick' },
    sv,
    hue,
    alphaBar,
    el('div', { class: 'sf-cpick-row' }, preview, hexIn),
    own,
    el('div', { class: 'sf-cpick-h' }, el('span', {}, t('color.palette')), addBtn),
    paletteBox,
    el('div', { class: 'sf-cpick-h' }, el('span', {}, t('color.recent'))),
    recentBox,
  );

  let queued = false;
  const emit = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      onInput?.(current(), { ...hsvToRgb(hsv), a });
    });
  };
  const paint = ({ fromHex = false } = {}) => {
    const rgb = hsvToRgb(hsv);
    const hexNow = current();
    sv.style.background = `hsl(${hsv.h} 100% 50%)`;
    svDot.style.left = `${hsv.s * 100}%`;
    svDot.style.top = `${(1 - hsv.v) * 100}%`;
    hueKnob.style.left = `${(hsv.h / 360) * 100}%`;
    hue.setAttribute('aria-valuenow', String(Math.round(hsv.h)));
    if (alphaBar) {
      const solid = formatColor(rgb);
      alphaFill.style.background = `linear-gradient(to right, ${solid}00, ${solid})`;
      alphaKnob.style.left = `${a * 100}%`;
      alphaBar.setAttribute('aria-valuenow', String(Math.round(a * 100)));
    }
    preview.style.background = swatchBg(hexNow);
    if (!fromHex && document.activeElement !== hexIn) hexIn.value = hexNow;
    for (const s of box.querySelectorAll('.sf-cpick-sw')) s.classList.toggle('on', s.dataset.color === hexNow);
  };
  const show = (c, { fromHex = false } = {}) => {
    const next = rgbToHsv(c);
    // Keep the hue of a grey (its hue is undefined) so the square does not jump to red.
    hsv = next.s === 0 || next.v === 0 ? { ...next, h: hsv.h } : next;
    if (alpha) a = c.a ?? 1;
    paint({ fromHex });
  };
  const setFrom = (c, how) => {
    show(c, how);
    emit();
  };

  dragSurface(sv, (fx, fy) => {
    hsv = { ...hsv, s: fx, v: 1 - fy };
    paint();
    emit();
  });
  dragSurface(hue, (fx) => {
    hsv = { ...hsv, h: Math.min(359.9, fx * 360) };
    paint();
    emit();
  });
  if (alphaBar) {
    dragSurface(alphaBar, (fx) => {
      a = fx;
      paint();
      emit();
    });
  }
  const keyStep = (e, apply) => {
    const dir = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    apply(dir * (e.shiftKey ? 10 : 1));
    paint();
    emit();
  };
  hue.addEventListener('keydown', (e) => keyStep(e, (d) => (hsv = { ...hsv, h: (hsv.h + d + 360) % 360 })));
  alphaBar?.addEventListener('keydown', (e) => keyStep(e, (d) => (a = clamp(a + d / 100))));
  sv.addEventListener('keydown', (e) => {
    const big = e.shiftKey ? 0.1 : 0.01;
    const ds = e.key === 'ArrowRight' ? big : e.key === 'ArrowLeft' ? -big : 0;
    const dv = e.key === 'ArrowUp' ? big : e.key === 'ArrowDown' ? -big : 0;
    if (!ds && !dv) return;
    e.preventDefault();
    hsv = { ...hsv, s: clamp(hsv.s + ds), v: clamp(hsv.v + dv) };
    paint();
    emit();
  });
  hexIn.addEventListener('input', () => {
    const c = parseColor(hexIn.value);
    hexIn.classList.toggle('invalid', !c);
    if (c && WHOLE.test(hexIn.value.trim())) setFrom(c, { fromHex: true });
  });
  /** What was typed is taken, a short form (#f80) too, and written out; what is no color goes. */
  const takeText = () => {
    const c = parseColor(hexIn.value);
    if (c && formatColor(c, { alpha }) !== current()) setFrom(c);
    hexIn.classList.remove('invalid');
    hexIn.value = current();
  };
  hexIn.addEventListener('change', takeText);
  hexIn.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key !== 'Enter' && e.key !== 'Escape') return;
    e.preventDefault();
    if (e.key === 'Enter') takeText();
    else hexIn.value = current();
    onEnter?.();
  });

  function swatch(hex, { removable = false } = {}) {
    const c = parseColor(hex);
    const shown = c ? formatColor(c, { alpha }) : hex;
    const b = el('button', {
      type: 'button',
      class: 'sf-cpick-sw',
      role: 'option',
      title: removable ? `${hex} — ${t('color.removeHint')}` : hex,
      'aria-label': hex,
      onclick: () => c && setFrom(c),
      oncontextmenu: (e) => {
        if (!removable || !paletteStore) return;
        e.preventDefault();
        savePalette(paletteColors().filter((x) => x !== hex));
      },
    });
    b.dataset.color = shown;
    b.style.background = swatchBg(hex);
    return b;
  }
  const renderSwatches = () => {
    paletteBox.replaceChildren(...paletteColors().map((hex) => swatch(hex, { removable: true })));
    const recent = recentColors();
    recentBox.replaceChildren(...recent.map((hex) => swatch(hex)));
    recentBox.previousElementSibling.hidden = recentBox.hidden = !recent.length;
    addBtn.disabled = !paletteStore;
    paint();
  };
  addBtn.addEventListener('click', () => savePalette([...paletteColors(), current()]));
  paletteListeners.add(renderSwatches);
  let settled = formatColor(start, { alpha }); // what it stood at before the choice being made
  const done = () => {
    const hex = current();
    if (hex === settled) return;
    settled = hex;
    pushRecent(hex);
    renderSwatches();
  };
  box.addEventListener('focusout', (e) => !box.contains(e.relatedTarget) && done());
  renderSwatches();
  return {
    el: box,
    value: current,
    set(color) {
      const c = typeof color === 'string' ? parseColor(color) : color;
      if (!c) return;
      show(c);
      settled = current();
    },
    focus: () => sv.focus(),
    done,
    dispose: () => paletteListeners.delete(renderSwatches),
  };
}

/**
 * The picker in a popover at `anchor`. `onInput(hex)` runs on every change (one per frame); `onClose(hex)` once when
 * it closes. Returns { close }.
 */
export async function openColorPicker(anchor, { onClose = null, ...opts } = {}) {
  const { placePicker } = await import('./ui-kit.js'); // lazily: ui-kit needs the browser's import map
  const picker = colorPicker({ ...opts, onEnter: () => pop.hidePopover() });
  const pop = el('div', { class: 'picker sf-cpick-pop', popover: 'auto' }, picker.el);
  pop.addEventListener('toggle', (e) => {
    if (e.newState !== 'closed') return;
    picker.done();
    picker.dispose();
    onClose?.(picker.value());
    setTimeout(() => pop.remove(), 200);
  });
  document.body.append(pop);
  pop.showPopover({ source: anchor });
  placePicker(anchor, pop);
  picker.focus();
  return { close: () => pop.hidePopover() };
}

// ───────────────────────── the field ─────────────────────────

/**
 * A color field: a swatch (the color over a checkerboard; a click opens the picker) beside the hex text.
 * `alpha` as for formatColor. Text is written once it parses (live while typing, normalized on blur or Enter);
 * text that is not a color is marked and not written. Locking the text (readOnly/disabled) disables the swatch
 * too. Returns { el, set(value) }.
 */
export function colorField({ id = null, value = '', alpha = false, onChange = null, t = (k) => k, placeholder = '' } = {}) {
  const text = el('input', { id, class: 'sc-input sf-color-text', spellcheck: 'false', autocomplete: 'off', placeholder: placeholder || (alpha ? '#rrggbbaa' : '#rrggbb') });
  const sw = el('button', { type: 'button', class: 'sf-color-sw', title: t('color.pick'), 'aria-label': t('color.pick') });
  const box = el('div', { class: 'sf-color' }, sw, text);
  let current = value ?? '';
  const paint = () => {
    const c = parseColor(current);
    sw.style.background = c ? swatchBg(formatColor(c, { alpha: true })) : '';
    sw.classList.toggle('empty', !c);
    sw.disabled = text.disabled || text.readOnly;
  };
  const commit = (hex) => {
    if (hex === current) return;
    current = hex;
    paint();
    onChange?.(hex);
  };
  text.addEventListener('input', () => {
    if (text.value.trim() === '') return text.classList.remove('invalid');
    const hex = normalizeColor(text.value, { alpha });
    text.classList.toggle('invalid', !hex);
    if (hex) commit(hex);
  });
  const tidy = () => {
    const hex = normalizeColor(text.value, { alpha });
    if (hex) text.value = hex;
    text.classList.remove('invalid');
    if (!hex && text.value.trim() !== '') text.value = current;
  };
  text.addEventListener('blur', tidy);
  text.addEventListener('keydown', (e) => e.key === 'Enter' && (e.preventDefault(), tidy()));
  sw.addEventListener('click', () => {
    if (sw.disabled) return;
    openColorPicker(sw, {
      value: parseColor(current) ? current : '#000000',
      alpha,
      t,
      onInput: (hex) => {
        text.value = hex;
        text.classList.remove('invalid');
        commit(hex);
      },
    });
  });
  new MutationObserver(paint).observe(text, { attributes: true, attributeFilter: ['disabled', 'readonly'] });
  paint();
  return {
    el: box,
    set: (v) => {
      current = v ?? '';
      if (document.activeElement !== text) text.value = current;
      paint();
    },
  };
}
