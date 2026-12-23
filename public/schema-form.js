/**
 * Schema-driven form fields, shared by every panel that edits a record described by a JSON-schema-ish
 * `properties` map — OGraf GDD types, SPX `v_procue` field types, plain JSON-schema types and the
 * extension `schemas` entries (public/schema-registry.js). Import-mapped as `@studio/schema-form`;
 * plain DOM, no framework dependency.
 *
 *   import { fieldInfo, schemaEditor, shortFieldLabel, recordForm } from '@studio/schema-form';
 *   const ed = schemaEditor(key, p, value, { onChange, idPrefix, filePicker, browseTitle });
 *   ed.el         the control (a wrapper div for the color and file kinds)
 *   ed.set(v)     refresh the value from outside — never fights the control the user is typing into
 *   ed.id         the input id, for label[for]
 *   shortFieldLabel(p, key, t) / fieldInfo(p, key, t)  the short label and its hover explanation
 *
 *   const form = recordForm(schema, value, { root, t, onChange, widgets, idPrefix, filePicker, fieldActions });
 *   form.el / form.set(value) / form.showErrors(errors)
 *   onChange(segments, value)     segments is a path: [] for the root, ['channels', 0, 'name'] inside arrays
 *   fieldActions(key, path, node) a trailing cell element per field (the inspector's address menu)
 *
 *   const filePicker = createFilePicker(files, { onError });
 *   filePicker(anchor, (url) => …, { extensions })   the menu handler for the `filePicker` option above
 *
 * The inspector field row (fieldRow) is one implementation of the label + control + trailing grammar; with a
 * `link` option it also renders the live-link chrome shared by link-capable inspectors: a ⇠ badge naming the
 * KV key that feeds the field (formatLink/matchLink/describeLink over the declared values of schemas.js
 * `linkTargets`), the link menu (linkMenuItems: the suggestions, "Other KV key…", Unlink), and the manual
 * control locked while the field is linked. Link strings are "<key>" or "<key>#<path>"; the kit only renders
 * and copies them — parsing and validation belong to the extension whose link parameters carry them.
 *
 * A whole record is one form: nested objects become field groups, arrays become repeaters, and `x-ui.widget`
 * names a control the panel supplies (unknown widgets fall back to the schema type; a widget that returns
 * `group: true` spans the form instead of sitting in a label row, and its `addButton` joins the label of a block). `x-ui.visibleWhen: { "<sibling>": value | [values] }`
 * shows a field only while its siblings hold those values (a missing sibling counts as its `default`), and the
 * consumer's `hide(key, path, schema)` leaves out fields it shows elsewhere (the value keeps them). `x-ui.block: true`
 * puts a field's label above a full-width control (a list of records, whose Add then sits on the label row). For lists the consumer may pass
 * `addItem(path, { anchor, insert, event })` (its own Add — a menu, several items at once: return true and call
 * `insert([...items])`). A list of records marked `x-ui.expanded: true` shows every item's form in its row, beside the
 * grip and the remove button, with no summary line to repeat it; `divide(path, i, list)` returns true for a row
 * that begins a new group (a line above it). A text field whose schema
 * names a search endpoint (`"x-ui": { "suggest": "<ext>/<op>" }`) autocompletes from it when the consumer passes
 * `suggest(endpoint, query)` → Promise<[{ value, label?, hint?, title?, icon? }]> (`suggestFrom(ctx)` builds one): the
 * owner of the value answers, so no consumer knows what a song or a file is. Validation is soft: the
 * form displays `schema.*` messages and blocks only writes that break type/range/enum/pattern rules.
 *
 * `onChange(key, value)` (schemaEditor) and `onChange(segments, value)` (recordForm) fire on every change;
 * debounce upstream, like the panels do. The sf-* classes are styled in public/styles.css.
 */
import { BLOCKING_RULES, applyAtPath, createValidator, deref, emptyValue, isReadOnly, pathKey, pathStarts } from './schema-registry.js';
import { colorAlphaOf, colorField } from './color-picker.js';
import { iconEl } from './icons.js';
import { formatLink, splitLink } from './link.js';
import { sortable } from './reorder.js';
import { fold, isObj } from './util.js';

/** What a text typed into a field is: the number it reads as where the type takes numbers and texts, else the text. */
export const typedValue = (p, text) =>
  Array.isArray(p?.type) && p.type.includes('string') && (p.type.includes('number') || p.type.includes('integer')) && /^-?(\d+\.?\d*|\.\d+)$/.test(text.trim()) ? Number(text) : text;

/** The control kind for one schema property: select | checkbox | color | number | textarea | json | file | filelist | text. */
export const fieldKind = (p) => {
  const gdd = p.gddType ?? '';
  const ft = p.v_procue?.ftype ?? '';
  const widget = p['x-ui']?.widget ?? '';
  const format = p.format ?? '';
  // `v_procue.ftype: "textarea"` is what the bundled OGraf/GDD graphics declare; the Inspector must honour it.
  if (widget === 'textarea' || format === 'textarea' || format === 'multiline' || ft === 'textarea') return 'textarea';
  if (widget === 'color' || format === 'color' || gdd.startsWith('color') || ft === 'color') return 'color';
  if (widget === 'file' || format === 'file' || gdd.startsWith('file-path') || ft === 'filebrowser') return 'file';
  if (ft === 'filelist') return 'filelist';
  if (Array.isArray(p.enum) || gdd === 'select' || ft === 'dropdown') return 'select';
  if (gdd === 'multi-line') return 'textarea';
  if (p.type === 'boolean' || ft === 'checkbox') return 'checkbox';
  if (p.type === 'number' || p.type === 'integer' || ft === 'number' || gdd === 'percentage' || gdd === 'duration-ms') return 'number';
  if (p.type === 'object' || p.type === 'array') return 'json';
  return 'text';
};

/**
 * Enum options: SPX items first, then GDD labels, then `x-ui.labels` (locale keys) over plain enum values; without
 * them a value's label is the catalog key `<titleKey>.<value>` when the catalog has it (schemas.cue.continue.follow).
 */
const optionsOf = (p, t = null) => {
  if (Array.isArray(p.v_procue?.items)) return p.v_procue.items.map((i) => ({ value: i.value, label: i.text ?? String(i.value) }));
  const gddLabels = p.gddOptions?.labels ?? {};
  const uiLabels = p['x-ui']?.labels ?? {};
  const translate = (key) => {
    const translated = key && t?.(key);
    return translated && translated !== key ? translated : null;
  };
  return (p.enum ?? []).map((v) => {
    let label = gddLabels[v];
    if (label == null && uiLabels[v] != null) label = translate(uiLabels[v]) ?? String(v);
    if (label == null && p.titleKey) label = translate(`${p.titleKey}.${v}`);
    return { value: v, label: label ?? String(v) };
  });
};

const words = (s) =>
  String(s ?? '')
    .replace(/[_./-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([a-zA-Z])(\d)/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
const capitalize = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '');

/** A schema title, preferring `titleKey` when a translator is supplied (for extension-owned schemas). */
const titleOf = (p, t) => {
  const key = p?.titleKey;
  if (key && t) {
    const translated = t(key);
    if (translated && translated !== key) return translated;
  }
  return p?.title;
};
const descriptionOf = (p, t) => {
  const key = p?.descriptionKey;
  if (key && t) {
    const translated = t(key);
    if (translated && translated !== key) return translated;
  }
  return p?.description;
};

/**
 * A short field name: the first clause of the schema title ("Safe area (% inset…)" → "Safe area"),
 * camelCase split ("AnimationName" → "Animation Name"), or the humanized key when the title is a
 * sentence ("Loop back to the first headline" + key "loop" → "Loop"). The full explanation is
 * `fieldInfo()`, shown as the label's title.
 */
export function shortFieldLabel(p, key, t = null) {
  const title = String(titleOf(p, t) ?? '').trim();
  const first = capitalize(words(title.split(/\s*[—–]\s*|\s+-\s+|\s*\(|\s*:|\n/)[0]));
  if (first && first.length <= 24) return first;
  const fromKey = capitalize(words(key));
  return fromKey || first || String(key ?? '');
}

/** The full explanation (a label's title): the schema title plus its description when that adds anything. */
export function fieldInfo(p, key, t = null) {
  const fullTitle = String(titleOf(p, t) ?? '').trim();
  const description = String(descriptionOf(p, t) ?? '').trim();
  const sameAsShort = words(fullTitle).toLowerCase() === words(shortFieldLabel(p, key, t)).toLowerCase();
  if (!fullTitle) return description;
  if (sameAsShort) return description; // a short schema title needs the title only for its description
  return description && !fullTitle.includes(description) ? `${fullTitle} — ${description}` : fullTitle;
}

const el = (tag, attrs = {}, ...children) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    if (k === 'spellcheck') {
      n.spellcheck = !!v; // a reflected boolean: false must reach the DOM too
      continue;
    }
    if (v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'for') n.htmlFor = v;
    else if (k === 'value') n.value = v;
    else if (k === 'checked') n.checked = !!v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : String(v));
  }
  n.append(...children.flat().filter((c) => c != null && c !== false));
  return n;
};

// ───────────────────────── parameter bars ─────────────────────────

/** Unit tokens a schema title may end with in parentheses ("Attack (ms)"): the bar shows them after the value. */
const UNIT_TOKENS = new Set(['dB', 'dBFS', 'dBTP', 'LUFS', 'LU', 'ms', 's', 'Hz', 'kHz', '%', '°', 'px', 'fps', 'kbps', 'Mbps', '×']);
/** Units written against the number ("50%", "90°", "2×"); the rest get a space ("-6 dB"). */
const TIGHT_UNITS = new Set(['%', '°', '×']);

/**
 * The display unit of a number property: `x-ui.unit` (an empty string turns it off), else a known unit the
 * schema title ends with in parentheses ("Attack (ms)" → "ms"). Null when there is none.
 */
export function unitOf(p, t = null) {
  const explicit = p?.['x-ui']?.unit;
  if (typeof explicit === 'string') return explicit || null;
  const m = /\(([^()]+)\)\s*$/.exec(String(titleOf(p ?? {}, t) ?? ''));
  return m && UNIT_TOKENS.has(m[1].trim()) ? m[1].trim() : null;
}

/**
 * Draws a live level (in the control's own units, e.g. dBFS) as a strip along the bottom of a bar, so a threshold
 * reads against the signal. `level` is a subscribe function: level(cb) → off, cb(value) at the meter's rate
 * (−Infinity or null: silence). Painting is one per frame; the subscription ends once the bar has left the page.
 * `frac(value)` places a value along the bar (0…1); `threshold()` is the value the signal is compared with (the
 * strip lights when the level reaches it). Returns the strip element.
 */
function levelStrip(host, level, frac, threshold = null) {
  const strip = el('span', { class: 'sf-level', 'aria-hidden': 'true' });
  host.append(strip);
  host.classList.add('has-level');
  let latest = null;
  let queued = false;
  let seen = false;
  let off = null;
  const draw = () => {
    queued = false;
    const ok = latest != null && Number.isFinite(latest);
    strip.style.width = ok ? `${frac(latest) * 100}%` : '0';
    const th = threshold?.();
    strip.classList.toggle('over', ok && th != null && Number.isFinite(th) && latest >= th);
    strip.classList.toggle('hot', ok && frac(latest) >= 1);
  };
  off = level((v) => {
    if (host.isConnected) seen = true;
    else if (seen) return off?.(); // the form was replaced: stop listening
    latest = v;
    if (!queued) {
      queued = true;
      requestAnimationFrame(draw);
    }
  });
  return strip;
}

/** "1.20" → "1.2" only past the places a value needs: keeps 0.50 fixed but shows a typed 0.555 whole. */
function placesFor(d, fixed) {
  const exact = Number(d.toFixed(4));
  return Number(d.toFixed(fixed)) === exact ? d.toFixed(fixed) : String(exact);
}

/**
 * A parameter bar in the manner of a VJ mixer's parameter rows: one flat rectangle whose fill shows the value,
 * with the number (and its unit) drawn inside.
 *
 *  - The fill runs from the origin to the value: 0 when the range holds 0 (a bipolar bar: gain −24…24 fills
 *    from the centre, a threshold −60…0 from the right), else the minimum; `origin` overrides it. A tick marks
 *    an origin inside the bar. An unbounded value shows its number only.
 *  - `scale: 'log'` maps a positive range logarithmically (frequency, Q, speed): equal drags are equal ratios.
 *  - `unit` is shown after the value and accepted when typed; `factor` scales the shown number (a 0…1 value
 *    with factor 100 and unit % shows 50%). Hz shows as kHz from 1000 up; "1.2k" types 1200.
 *  - Drag sideways to change the value relative to where it was (no jump on press), Shift ten times finer;
 *    drags snap to `step` (a log bar to three significant digits).
 *  - A click without a drag types an exact value, and so does any digit, sign or point typed while the bar has
 *    focus. Enter or blur commits, Escape cancels; an entry that does not parse stays open, marked invalid, and
 *    leaving an entry as it was opened changes nothing.
 *    Typed values are clamped to the range but not snapped. A double-click resets to `defaultValue`.
 *  - Keys: ←/→ (↓/↑) step, Shift ×10, Home/End min/max, Enter/F2 types, Delete resets.
 *
 * `confirm: true` is for a bar that also shows a value from elsewhere (an engine's output): entering that same value
 * (Enter, a key, a double-click) reports it, for the caller to take over.
 *
 * A hidden number input carries the value for labels, scripts and tests: setting it with an input or change
 * event commits, and a caller that sets it readOnly or disabled (fieldRow while a link feeds the field, a
 * read-only schema) locks the bar. Returns { el, set(value), input }.
 */
export function paramSlider({
  id = null,
  value = null,
  min = null,
  max = null,
  step = null,
  integer = false,
  defaultValue = undefined,
  onChange = null,
  label = null,
  unit = null,
  scale = 'linear',
  origin = null,
  factor = 1,
  formatValue = null,
  parseText = null,
  editValue = null,
  level = null,
  confirm = false,
} = {}) {
  const numOr = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  const lo = numOr(min);
  const hi = numOr(max);
  const bounded = lo != null && hi != null && hi > lo;
  const log = bounded && scale === 'log' && lo > 0;
  const k = Number(factor) > 0 ? Number(factor) : 1;
  const explicitStep = Number(step) > 0 ? Number(step) : null;
  // Per key press (and per pixel when unbounded): the step, else a whole number, else 1% of the range, else a
  // size that suits the unit (a millisecond, a tenth of a dB, a hundredth of a plain value).
  const unitStep =
    explicitStep ?? (integer ? 1 : bounded ? (hi - lo) / 100 : ['ms', 'px', 'Hz'].includes(unit) ? 1 : ['dB', 's', '°', 'LU', 'LUFS'].includes(unit) ? 0.1 : 0.01);

  // value ↔ position along the bar (0…1)
  const frac = (v) => {
    if (!bounded) return 0;
    const f = log ? Math.log(v / lo) / Math.log(hi / lo) : (v - lo) / (hi - lo);
    return Math.min(1, Math.max(0, f));
  };
  const fromFrac = (f) => (log ? lo * Math.pow(hi / lo, f) : lo + f * (hi - lo));
  const o = bounded ? Math.min(hi, Math.max(lo, numOr(origin) ?? (lo <= 0 && hi >= 0 ? 0 : lo))) : null;

  const fill = el('span', { class: 'sf-slider-fill' });
  const tick = el('span', { class: 'sf-slider-origin', hidden: true });
  const text = el('span', { class: 'sf-slider-val' });
  const input = el('input', { id, class: 'sf-slider-value', type: 'number', step: integer ? 1 : 'any', min: lo ?? '', max: hi ?? '', tabindex: '-1', hidden: true, 'aria-hidden': 'true' });
  const edit = el('input', { class: 'sf-slider-edit', type: 'text', inputmode: 'decimal', spellcheck: false, autocomplete: 'off', tabindex: '-1', hidden: true });
  const bar = el('div', { class: `sf-slider${bounded ? '' : ' unbounded'}${log ? ' log' : ''}`, role: 'slider', tabindex: '0', ...(label ? { 'aria-label': label } : {}) }, fill, tick, text, edit, input);
  if (bounded && typeof level === 'function') levelStrip(bar, level, frac, () => numOr(current));
  let current = value;
  let editing = false;
  let editOpened = null; // the text the editor opened with; null when a typed character replaced it
  let editOpenedAt = 0;
  let drag = null;

  const locked = () => input.disabled || input.readOnly;
  const has = () => numOr(current) != null;

  // ── text ──
  const shownNumber = (v) => {
    const d = v * k;
    if (unit === 'Hz' && Math.abs(d) >= 1000) return placesFor(d / 1000, 2).replace(/\.?0+$/, '');
    if (integer && k === 1) return String(Math.round(d));
    if (log) return placesFor(d, Math.abs(d) < 10 ? 2 : Math.abs(d) < 100 ? 1 : 0);
    if (bounded) {
      const span = (hi - lo) * k;
      return placesFor(d, unit === '%' ? 0 : span <= 2 ? 2 : span <= 100 ? 1 : 0);
    }
    return String(Number(d.toFixed(2)));
  };
  const shownUnit = (v) => (unit === 'Hz' && Math.abs(v * k) >= 1000 ? 'kHz' : unit);
  const format = (v) => {
    if (numOr(v) == null) return '—';
    if (formatValue) return formatValue(Number(v));
    const u = shownUnit(Number(v));
    const n = shownNumber(Number(v));
    return u ? `${n}${TIGHT_UNITS.has(u) ? '' : ' '}${u}` : n;
  };
  /** The exact value as typed text (display units, no rounding beyond float noise). */
  const exactText = (v) => (numOr(v) == null ? '' : editValue ? editValue(Number(v)) : String(Number((Number(v) * k).toFixed(10))));
  /** Typed text → value: "−6", "-6 dB", "1,5", "1.2k", "2 kHz", "1.5s" for a ms field, "250ms" for an s field. */
  const parse = (raw) => {
    if (parseText) return parseText(raw);
    const s = String(raw).trim().replace(/−/g, '-').replace(/,/g, '.').replace(/\s+/g, '');
    const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)([a-zA-Zµ%°×]*)$/i.exec(s);
    if (!m) return null;
    let d = Number(m[1]);
    const suffix = m[2];
    const u = unit ?? '';
    if (!suffix || suffix.toLowerCase() === u.toLowerCase()) {
      /* the number as shown */
    } else if (/^k$/i.test(suffix) || (u && suffix.toLowerCase() === `k${u}`.toLowerCase())) d *= 1000;
    else if (u === 'ms' && suffix === 's') d *= 1000;
    else if (u === 's' && suffix === 'ms') d /= 1000;
    else return null;
    return Number.isFinite(d) ? d / k : null;
  };

  // ── values ──
  const clampV = (v, snap = false) => {
    let n = v;
    if (integer) n = Math.round(n);
    else if (snap && log) n = Number(n.toPrecision(3));
    else if (snap) n = Math.round(n / unitStep) * unitStep;
    if (!integer) n = Number(n.toFixed(10)); // keep 0.1 + 0.2 from showing its float error
    if (lo != null) n = Math.max(lo, n);
    if (hi != null) n = Math.min(hi, n);
    return n;
  };
  const paint = () => {
    const n = numOr(current);
    text.textContent = format(current);
    if (!editing) input.value = n == null ? '' : String(n);
    if (bounded && n != null) {
      const a = frac(o);
      const b = frac(n);
      fill.style.left = `${Math.min(a, b) * 100}%`;
      fill.style.width = `${Math.abs(b - a) * 100}%`;
    } else fill.style.width = '0';
    tick.hidden = !(bounded && frac(o) > 0 && frac(o) < 1);
    if (!tick.hidden) tick.style.left = `${frac(o) * 100}%`;
    bar.setAttribute('aria-valuenow', n == null ? '' : String(n));
    bar.setAttribute('aria-valuetext', format(current));
    if (lo != null) bar.setAttribute('aria-valuemin', String(lo));
    if (hi != null) bar.setAttribute('aria-valuemax', String(hi));
    bar.classList.toggle('locked', locked());
    bar.setAttribute('aria-disabled', String(locked()));
  };
  const commit = (v, snap = false) => {
    const n = clampV(v, snap);
    if (n === numOr(current) && !(confirm && !snap)) return paint();
    current = n;
    paint();
    onChange?.(n);
  };
  const reset = () => defaultValue !== undefined && !locked() && commit(Number(defaultValue));
  const start = () => numOr(current) ?? o ?? lo ?? 0;

  // ── typing ──
  const beginEdit = (seed = null) => {
    if (locked() || editing) return;
    editing = true;
    editOpenedAt = performance.now();
    bar.classList.add('editing');
    edit.classList.remove('invalid');
    edit.hidden = false;
    edit.value = seed ?? exactText(current);
    editOpened = seed == null ? edit.value : null;
    edit.placeholder = unit ?? '';
    edit.focus();
    if (seed == null) edit.select();
    else edit.setSelectionRange(seed.length, seed.length);
  };
  const endEdit = (save, refocus = true) => {
    if (!editing) return true;
    let v = null;
    if (!refocus && edit.value === editOpened) save = false; // looked at and left: rounding the text is no edit
    if (save && edit.value.trim() !== '') {
      v = parse(edit.value);
      if (v == null) {
        if (refocus) {
          edit.classList.add('invalid'); // Enter on nonsense: stay open, say so
          return false;
        }
        save = false; // focus left: drop it
      }
    }
    editing = false;
    edit.hidden = true;
    bar.classList.remove('editing');
    if (save && v != null) commit(v);
    else paint();
    if (refocus) bar.focus();
    return true;
  };
  edit.addEventListener('keydown', (e) => {
    e.stopPropagation(); // the bar's own keys must not act on typed text
    if (e.key === 'Enter') (e.preventDefault(), endEdit(true));
    else if (e.key === 'Escape') (e.preventDefault(), endEdit(false));
    else if (e.key === 'Tab') endEdit(true, false);
  });
  edit.addEventListener('input', () => edit.classList.remove('invalid'));
  edit.addEventListener('blur', () => endEdit(true, false)); // focus is moving elsewhere: let it
  edit.addEventListener('pointerdown', (e) => e.stopPropagation()); // place the caret, do not start a drag
  // A value written to the hidden input by a script (no one can type into it) commits like a typed one.
  const scripted = () => !editing && !locked() && numOr(input.value) != null && commit(Number(input.value));
  input.addEventListener('input', scripted);
  input.addEventListener('change', scripted);

  // ── dragging ──
  bar.addEventListener('pointerdown', (e) => {
    if (editing || e.button !== 0 || locked()) return;
    e.preventDefault();
    bar.focus();
    bar.setPointerCapture?.(e.pointerId);
    drag = { x: e.clientX, start: start(), moved: false, width: bar.clientWidth || 1 };
  });
  bar.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x;
    if (!drag.moved && Math.abs(dx) < 3) return;
    drag.moved = true;
    bar.classList.add('dragging');
    const fine = e.shiftKey ? 0.1 : 1;
    if (bounded) commit(fromFrac(Math.min(1, Math.max(0, frac(drag.start) + (dx / drag.width) * fine))), true);
    else commit(drag.start + dx * unitStep * fine, true);
  });
  const endDrag = (e) => {
    if (!drag) return;
    const clicked = !drag.moved && e.type === 'pointerup';
    drag = null;
    bar.classList.remove('dragging');
    if (clicked) beginEdit(); // a click types an exact value
  };
  bar.addEventListener('pointerup', endDrag);
  bar.addEventListener('pointercancel', endDrag);
  // The first click of a double-click opened the editor: the double-click closes it and resets instead.
  bar.addEventListener('dblclick', (e) => {
    if (!editing || performance.now() - editOpenedAt > 600) return;
    e.preventDefault();
    endEdit(false);
    reset();
  });

  // ── keys ──
  bar.addEventListener('keydown', (e) => {
    if (editing || locked()) return;
    const big = e.shiftKey ? 10 : 1;
    const nudge = (dir) => (log ? commit(fromFrac(Math.min(1, Math.max(0, frac(start()) + dir * 0.01 * big))), true) : commit(start() + dir * unitStep * big));
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') nudge(1);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') nudge(-1);
    else if (e.key === 'Home' && lo != null) commit(lo);
    else if (e.key === 'End' && hi != null) commit(hi);
    else if (e.key === 'Enter' || e.key === 'F2') beginEdit();
    else if (e.key === 'Delete' || e.key === 'Backspace') reset();
    else if (/^[0-9.,+-]$/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) beginEdit(e.key); // type to replace
    else return;
    e.preventDefault();
  });

  // fieldRow and read-only schemas lock the hidden input after construction (both properties reflect to
  // attributes): repaint the bar when they do.
  new MutationObserver(paint).observe(input, { attributes: true, attributeFilter: ['disabled', 'readonly'] });

  const set = (v) => {
    if (editing || drag) return;
    current = v;
    paint();
  };
  paint();
  return { el: bar, set, input };
}

// ───────────────────────── durations ─────────────────────────

/**
 * A typed time of day → "HH:MM" or "HH:MM:SS", as it is stored ("9h55m", "9h55", "30m" after midnight, "9:55", "9.55",
 * "955", "18"); empty → "", unreadable → null.
 */
export function parseTimeOfDay(text) {
  const s = String(text ?? '').toLowerCase().replace(/\s+/g, '');
  if (!s) return '';
  const units = /^(?:(\d{1,2})h)?(?:(\d{1,2})m)?(?:(\d{1,2})s)?$/.exec(s) ?? /^(\d{1,2})h(\d{1,2})$/.exec(s);
  const m = units ? [s, ...[1, 2, 3].map((i) => (units[i] ?? '0').padStart(2, '0'))] : (/^(\d{1,2})(?:[:.](\d{2})(?:[:.](\d{2}))?)?$/.exec(s) ?? /^(\d{1,2})(\d{2})$/.exec(s));
  if (!m) return null;
  const [h, min, sec] = [m[1], m[2] ?? '00', m[3]];
  if (Number(h) > 23 || Number(min) > 59 || Number(sec ?? 0) > 59) return null;
  return [h.padStart(2, '0'), min, ...(Number(sec) ? [sec] : [])].join(':');
}

/** A stored time of day in the notation of durations, always with its hour: "09:55" → "9h55m", "00:30" → "0h30m"; none → "". */
export function formatTimeOfDay(time) {
  if (!time) return '';
  const [h, m = 0, s = 0] = String(time).split(':').map(Number);
  return `${h}h${formatDuration(m * 60 + s)}`;
}

/**
 * Seconds as the units that are not zero, unpadded: 90 → "1m30s", 3600 → "1h", 7500 → "2h5m", 93784.25 →
 * "1d2h3m4.25s", 0.5 → "500ms". Zero is empty: a time that is not set shows nothing.
 */
export function formatDuration(sec) {
  if (sec == null || sec === '' || !Number.isFinite(Number(sec))) return '—';
  const sign = Number(sec) < 0 ? '-' : '';
  let ms = Math.round(Math.abs(Number(sec)) * 1000);
  if (!ms) return '';
  if (ms < 1000) return `${sign}${ms}ms`;
  const d = Math.floor(ms / 86400000);
  ms -= d * 86400000;
  const h = Math.floor(ms / 3600000);
  ms -= h * 3600000;
  const m = Math.floor(ms / 60000);
  ms -= m * 60000;
  const s = ms / 1000;
  const parts = [d && `${d}d`, h && `${h}h`, m && `${m}m`, s && `${Number(s.toFixed(3))}s`].filter(Boolean);
  return sign + parts.join('');
}

/**
 * Typed duration → seconds, or null: "1d2h3m4.5s" (any subset, spaces allowed, "250ms" too), "1:30" / "1:02:03" /
 * "1:02:03:04" (d:h:m:s), or a plain number of seconds.
 */
export function parseDuration(text) {
  let s = String(text ?? '').trim().toLowerCase().replace(/−/g, '-').replace(/,/g, '.').replace(/\s+/g, '');
  if (!s) return null;
  let sign = 1;
  if (s[0] === '-' || s[0] === '+') {
    if (s[0] === '-') sign = -1;
    s = s.slice(1);
  }
  const num = '(\\d+(?:\\.\\d*)?|\\.\\d+)';
  if (new RegExp(`^${num}$`).test(s)) return sign * Number(s);
  if (s.includes(':')) {
    const parts = s.split(':');
    if (parts.length > 4 || parts.some((x) => x === '' || !/^\d+(?:\.\d*)?$/.test(x))) return null;
    const mult = [1, 60, 3600, 86400];
    return sign * parts.reverse().reduce((a, x, i) => a + Number(x) * mult[i], 0);
  }
  const m = new RegExp(`^(?:${num}d)?(?:${num}h)?(?:${num}m(?!s))?(?:${num}s)?(?:${num}ms)?$`).exec(s);
  if (!m || !m.slice(1).some((x) => x != null)) return null;
  const [d, h, mi, se, ms] = m.slice(1).map((x) => (x == null ? 0 : Number(x)));
  return sign * (d * 86400 + h * 3600 + mi * 60 + se + ms / 1000);
}

/**
 * A duration as a parameter bar: the value (in `unit`, "ms" or "s") shows and types as 1h2m3s, and drags
 * scrub it (10 ms or 0.1 s per pixel, Shift finer). Same options and result as paramSlider.
 */
export function durationSlider({ unit = 'ms', ...rest } = {}) {
  const perSec = unit === 's' ? 1 : 1000;
  return paramSlider({
    step: unit === 's' ? 0.1 : 10,
    ...rest,
    unit,
    formatValue: (v) => formatDuration(v / perSec),
    editValue: (v) => formatDuration(v / perSec),
    parseText: (txt) => {
      const sec = parseDuration(txt);
      return sec == null ? null : sec * perSec;
    },
  });
}

// ───────────────────────── segmented toggle ─────────────────────────

/** Whether an enum is small enough for a segmented toggle: 2–4 options whose labels fit one narrow row. */
export const fitsSegmented = (opts) => opts.length >= 2 && opts.length <= 4 && opts.reduce((n, o) => n + String(o.label).length, 0) <= 28;

/**
 * A segmented toggle: one flat cell per option `{ value, label, title? }`, the chosen one lit. Click picks; ←/→ move the choice. A hidden
 * select carries the value for labels, scripts and tests (a change event on it commits) and is the lock: a caller
 * that disables it (fieldRow while linked, a read-only schema) disables the toggle. Returns { el, set(value) }.
 */
export function segmented({ id = null, options = [], value = null, onChange = null, label = null } = {}) {
  const sel = el('select', { id, class: 'sf-seg-value', hidden: true, tabindex: '-1', 'aria-hidden': 'true' }, options.map((o) => el('option', { value: String(o.value) }, o.label)));
  let current = value;
  const btns = options.map((o) =>
    el('button', { type: 'button', class: 'sf-seg-btn', role: 'radio', tabindex: '-1', title: String(o.title ?? o.label), onclick: () => pick(o.value, true) }, String(o.label)),
  );
  const box = el('div', { class: 'sf-seg', role: 'radiogroup', ...(label ? { 'aria-label': label } : {}) }, ...btns, sel);
  const indexOf = (v) => options.findIndex((o) => String(o.value) === String(v));
  const locked = () => sel.disabled;
  const paint = () => {
    const i = indexOf(current);
    sel.value = i >= 0 ? String(options[i].value) : '';
    btns.forEach((b, j) => {
      b.setAttribute('aria-checked', String(j === i));
      b.classList.toggle('on', j === i);
      b.tabIndex = j === (i >= 0 ? i : 0) ? 0 : -1;
      b.disabled = locked();
    });
    box.classList.toggle('locked', locked());
  };
  function pick(v, focus = false) {
    if (locked()) return;
    const i = indexOf(v);
    if (i < 0) return;
    if (focus) btns[i].focus();
    if (String(options[i].value) === String(current)) return paint();
    current = options[i].value;
    paint();
    onChange?.(current);
  }
  box.addEventListener('keydown', (e) => {
    const dir = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    const i = Math.max(0, indexOf(current));
    pick(options[(i + dir + options.length) % options.length].value, true);
  });
  sel.addEventListener('change', () => pick(options[indexOf(sel.value)]?.value));
  new MutationObserver(paint).observe(sel, { attributes: true, attributeFilter: ['disabled'] });
  paint();
  return {
    el: box,
    set: (v) => {
      current = v;
      paint();
    },
  };
}

// ───────────────────────── range and XY pairs ─────────────────────────

/**
 * Two numbers as one row: a range (`kind: 'range'`, low ≤ high: in/out points, thresholds) or a point
 * (`kind: 'xy'`: position, anchor). `a` and `b` are each { id, schema, value } (b's schema names the second
 * property); `editor(which, schema, value, id, onValue)` builds a number control for one of them (the form's own
 * editor, so units, durations and log scales apply) and calls `onValue(v)` when it is edited.
 *
 *  - A bounded range is one bar: the fill spans low…high, the text reads "low – high". Drag near an end to move
 *    it, between the ends to move both; a click types both ("-50 – -40", or two fields); a double-click resets
 *    both. An unbounded range is its two controls side by side.
 *  - A point is a pad beside its two bars: with both axes bounded a press puts the point under the pointer and a
 *    drag follows it; unbounded, a drag moves the point relative to where it was (a step per pixel). Arrow keys
 *    nudge it (Shift ×10); a double-click resets both to their defaults.
 *
 * Returns { el, setA(v), setB(v) }; `onChange(which, value)` reports one side ('a' or 'b').
 */
export function pairEditor({ kind = 'range', a, b, editor, onChange, aspect = null, t = null, level = null } = {}) {
  const numOr = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  let repaint = () => {};
  const typed = (which) => (v) => {
    if (which === 'a') va = v;
    else vb = v;
    repaint();
    onChange?.(which, v);
  };
  let va = a.value;
  let vb = b.value;
  const ea = editor('a', a.schema, a.value, a.id, typed('a'));
  const eb = editor('b', b.schema, b.value, b.id, typed('b'));
  const carriers = () => [ea.el, eb.el].map((n) => (n.matches?.('input') ? n : n.querySelector('input.sf-slider-value, input'))).filter(Boolean);
  const locked = () => carriers().some((c) => c.disabled || c.readOnly);
  const lo = (s) => numOr(s?.minimum);
  const hi = (s) => numOr(s?.maximum);

  if (kind === 'range') {
    const min = lo(a.schema) ?? lo(b.schema);
    const max = hi(b.schema) ?? hi(a.schema);
    const bounded = min != null && max != null && max > min;
    const wrap = el('div', { class: `sf-pair sf-range${bounded ? ' bounded' : ''}` });
    if (!bounded) {
      // Unbounded: the two controls, joined by a dash; each keeps its own drag and typing.
      wrap.append(ea.el, el('span', { class: 'sf-pair-sep', 'aria-hidden': 'true' }, '–'), eb.el);
      return {
        el: wrap,
        setA: (v) => ea.set(v),
        setB: (v) => eb.set(v),
      };
    }
    // Bounded: the two controls stay as the typed fields; a range bar above them drags both ends.
    const fill = el('span', { class: 'sf-range-fill' });
    const ha = el('span', { class: 'sf-range-h' });
    const hb = el('span', { class: 'sf-range-h' });
    const track = el('div', { class: 'sf-range-bar', role: 'group', tabindex: '0', title: t ? t('schema.rangeHint') : 'Drag an end, or the middle to move both' }, fill, ha, hb);
    const fields = el('div', { class: 'sf-pair-fields' }, ea.el, el('span', { class: 'sf-pair-sep', 'aria-hidden': 'true' }, '–'), eb.el);
    wrap.append(track, fields);
    const log = a.schema?.['x-ui']?.scale === 'log' && min > 0;
    const frac = (v) => Math.min(1, Math.max(0, log ? Math.log(v / min) / Math.log(max / min) : (v - min) / (max - min)));
    const fromFrac = (f) => (log ? min * Math.pow(max / min, f) : min + f * (max - min));
    if (typeof level === 'function') levelStrip(track, level, frac, () => numOr(vb)); // over the high end (a gate opens)
    const integer = a.schema?.type === 'integer';
    const snap = (v) => (integer ? Math.round(v) : Number(Number(v).toPrecision(4)));
    const paint = () => {
      const fa = frac(numOr(va) ?? min);
      const fb = frac(numOr(vb) ?? max);
      fill.style.left = `${Math.min(fa, fb) * 100}%`;
      fill.style.width = `${Math.abs(fb - fa) * 100}%`;
      ha.style.left = `${fa * 100}%`;
      hb.style.left = `${fb * 100}%`;
      track.classList.toggle('locked', locked());
    };
    const setBoth = (na, nb) => {
      if (na !== numOr(va)) {
        va = na;
        ea.set(na);
        onChange?.('a', na);
      }
      if (nb !== numOr(vb)) {
        vb = nb;
        eb.set(nb);
        onChange?.('b', nb);
      }
      paint();
    };
    let drag = null;
    track.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || locked()) return;
      e.preventDefault();
      track.focus();
      track.setPointerCapture?.(e.pointerId);
      const r = track.getBoundingClientRect();
      const f = (e.clientX - r.left) / (r.width || 1);
      const fa = frac(numOr(va) ?? min);
      const fb = frac(numOr(vb) ?? max);
      const near = 8 / (r.width || 1);
      const which = Math.abs(f - fa) <= near && Math.abs(f - fa) <= Math.abs(f - fb) ? 'a' : Math.abs(f - fb) <= near ? 'b' : f > fa && f < fb ? 'both' : Math.abs(f - fa) < Math.abs(f - fb) ? 'a' : 'b';
      drag = { which, x: e.clientX, fa, fb, width: r.width || 1 };
    });
    track.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const df = ((e.clientX - drag.x) / drag.width) * (e.shiftKey ? 0.1 : 1);
      let fa = drag.fa;
      let fb = drag.fb;
      if (drag.which === 'both') {
        const d = Math.min(1 - fb, Math.max(-fa, df));
        fa += d;
        fb += d;
      } else if (drag.which === 'a') fa = Math.min(fb, Math.max(0, fa + df));
      else fb = Math.max(fa, Math.min(1, fb + df));
      setBoth(snap(fromFrac(fa)), snap(fromFrac(fb)));
    });
    const end = () => (drag = null);
    track.addEventListener('pointerup', end);
    track.addEventListener('pointercancel', end);
    track.addEventListener('dblclick', () => {
      if (locked()) return;
      const da = numOr(a.schema?.default);
      const db = numOr(b.schema?.default);
      if (da != null && db != null) setBoth(da, db);
    });
    track.addEventListener('keydown', (e) => {
      if (locked()) return;
      const dir = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0;
      if (!dir) return;
      e.preventDefault();
      const d = dir * 0.01 * (e.shiftKey ? 10 : 1);
      const fa = frac(numOr(va) ?? min);
      const fb = frac(numOr(vb) ?? max);
      const dd = Math.min(1 - fb, Math.max(-fa, d));
      setBoth(snap(fromFrac(fa + dd)), snap(fromFrac(fb + dd)));
    });
    new MutationObserver(paint).observe(fields, { attributes: true, subtree: true, attributeFilter: ['disabled', 'readonly'] });
    repaint = paint;
    paint();
    return {
      el: wrap,
      setA: (v) => ((va = v), ea.set(v), paint()),
      setB: (v) => ((vb = v), eb.set(v), paint()),
    };
  }

  // ── XY pad ──
  const xMin = lo(a.schema);
  const xMax = hi(a.schema);
  const yMin = lo(b.schema);
  const yMax = hi(b.schema);
  const bounded = xMin != null && xMax != null && yMin != null && yMax != null && xMax > xMin && yMax > yMin;
  const dot = el('span', { class: 'sf-xy-dot' });
  const pad = el('div', { class: `sf-xy-pad${bounded ? '' : ' unbounded'}`, role: 'group', tabindex: '0', title: t ? t('schema.xyHint') : 'Drag to move the point' }, el('span', { class: 'sf-xy-h' }), el('span', { class: 'sf-xy-v' }), dot);
  const ratio = numOr(aspect) ?? (bounded ? (xMax - xMin) / (yMax - yMin) : 16 / 9);
  pad.style.aspectRatio = String(Math.min(3, Math.max(0.5, ratio)));
  const axis = (tag, node) => el('div', { class: 'sf-xy-axis' }, el('span', { class: 'sf-xy-tag', 'aria-hidden': 'true' }, tag), node);
  const wrap = el('div', { class: 'sf-pair sf-xy' }, pad, el('div', { class: 'sf-xy-bars' }, axis('X', ea.el), axis('Y', eb.el)));
  const stepOf = (s) => numOr(s?.multipleOf) ?? numOr(s?.['x-ui']?.step) ?? (s?.type === 'integer' ? 1 : 0.01);
  const integerOf = (s) => s?.type === 'integer';
  const clampTo = (v, s, mn, mx) => {
    let n = integerOf(s) ? Math.round(v) : Number(Number(v).toFixed(6));
    if (mn != null) n = Math.max(mn, n);
    if (mx != null) n = Math.min(mx, n);
    return n;
  };
  const paint = () => {
    if (bounded) {
      const fx = ((numOr(va) ?? xMin) - xMin) / (xMax - xMin);
      const fy = ((numOr(vb) ?? yMin) - yMin) / (yMax - yMin);
      dot.style.left = `${Math.min(1, Math.max(0, fx)) * 100}%`;
      dot.style.top = `${Math.min(1, Math.max(0, fy)) * 100}%`;
    } else {
      dot.style.left = '50%';
      dot.style.top = '50%';
    }
    pad.classList.toggle('locked', locked());
  };
  const setXY = (nx, ny) => {
    if (nx != null && nx !== numOr(va)) {
      va = nx;
      ea.set(nx);
      onChange?.('a', nx);
    }
    if (ny != null && ny !== numOr(vb)) {
      vb = ny;
      eb.set(ny);
      onChange?.('b', ny);
    }
    paint();
  };
  let drag = null;
  const absolute = (e) => {
    const r = pad.getBoundingClientRect();
    const fx = Math.min(1, Math.max(0, (e.clientX - r.left) / (r.width || 1)));
    const fy = Math.min(1, Math.max(0, (e.clientY - r.top) / (r.height || 1)));
    setXY(clampTo(xMin + fx * (xMax - xMin), a.schema, xMin, xMax), clampTo(yMin + fy * (yMax - yMin), b.schema, yMin, yMax));
  };
  pad.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || locked()) return;
    e.preventDefault();
    pad.focus();
    pad.setPointerCapture?.(e.pointerId);
    drag = { x: e.clientX, y: e.clientY, sx: numOr(va) ?? 0, sy: numOr(vb) ?? 0 };
    if (bounded) absolute(e);
  });
  pad.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (bounded) return absolute(e);
    const fine = e.shiftKey ? 0.1 : 1;
    setXY(
      clampTo(drag.sx + (e.clientX - drag.x) * stepOf(a.schema) * fine, a.schema, xMin, xMax),
      clampTo(drag.sy + (e.clientY - drag.y) * stepOf(b.schema) * fine, b.schema, yMin, yMax),
    );
  });
  const end = () => (drag = null);
  pad.addEventListener('pointerup', end);
  pad.addEventListener('pointercancel', end);
  pad.addEventListener('dblclick', () => {
    if (locked()) return;
    setXY(numOr(a.schema?.default), numOr(b.schema?.default));
  });
  pad.addEventListener('keydown', (e) => {
    if (locked()) return;
    const big = e.shiftKey ? 10 : 1;
    const dx = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    const dy = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (!dx && !dy) return;
    e.preventDefault();
    const sx = bounded ? (xMax - xMin) / 100 : stepOf(a.schema);
    const sy = bounded ? (yMax - yMin) / 100 : stepOf(b.schema);
    setXY(dx ? clampTo((numOr(va) ?? 0) + dx * sx * big, a.schema, xMin, xMax) : null, dy ? clampTo((numOr(vb) ?? 0) + dy * sy * big, b.schema, yMin, yMax) : null);
  });
  new MutationObserver(paint).observe(wrap, { attributes: true, subtree: true, attributeFilter: ['disabled', 'readonly'] });
  repaint = paint;
  paint();
  return {
    el: wrap,
    setA: (v) => ((va = v), ea.set(v), paint()),
    setB: (v) => ((vb = v), eb.set(v), paint()),
  };
}

/** A path or URL typed out in full (`/files/…/a.mp4`, `https://…`, `songs/a.txt`), as opposed to words to search for. */
export const isFullPath = (text) => /^[a-z][a-z0-9+.-]*:\/\/.|\/[^/?#]+\.[a-z0-9]{1,5}([?#].*)?$/i.test(text);

/**
 * A text field whose typing is a search: the value changes only by `pick(v)` (a result, a file from the menu) or
 * when the text left in it is one `accept`s. Leaving it, or Esc, shows the value it still has (`labelOf`, else the
 * value itself), so an unfinished search is never written. Its text is selected on entry: typing replaces it.
 */
function pickField(attrs, { emit, labelOf = () => null, accept = () => false }) {
  let current;
  let typing = false;
  let entered = false; // the click that focused the field selects its text; the next one places the caret
  const show = () => {
    typing = false;
    input.value = labelOf(current) ?? String(current ?? '');
  };
  const holds = (v) => String(v ?? '') === String(current ?? '');
  const pick = (v) => {
    const changed = !holds(v);
    current = v;
    show();
    if (changed) emit(v);
  };
  const settle = () => {
    const text = input.value.trim();
    if (typing && accept(text)) pick(text);
    else show();
  };
  const input = el('input', {
    ...attrs,
    type: 'text',
    spellcheck: false,
    autocomplete: 'off',
    onfocus: () => {
      entered = true;
      input.select();
    },
    onclick: () => {
      if (entered && !typing) input.select();
      entered = false;
    },
    oninput: () => (typing = true),
    onkeydown: (e) => e.key === 'Escape' && show(),
    onchange: settle, // Enter
    onblur: settle,
  });
  return {
    el: input,
    pick,
    holds,
    query: () => (typing ? input.value : ''), // until something is typed, the text is the value, not a search
    set(v) {
      current = v;
      if (!typing) show();
    },
  };
}

/** One schema property as an editable control. Returns { el, set(value), id }. */
export function schemaEditor(key, p = {}, value, { onChange, idPrefix = 'sf', filePicker = null, browseTitle = 'Browse', placeholder = '', t = null, disabled = false, suggest = null, labelOf = null, slider = true, segmentedEnums = true, level = null } = {}) {
  const cls = { input: 'sc-input', color: 'sc-input color', inline: 'sf-inline', mini: 'sf-mini sc-btn sc-btn-xs' };
  // ids keep dots and dashes (valid in HTML ids, as the old inline ids did); only whitespace is unsafe
  const id = `${idPrefix}-${String(key).replace(/\s+/g, '_')}`;
  const emit = (v) => onChange?.(key, v);
  const kind = fieldKind(p);
  let node;
  let set;
  const ui = p['x-ui'] ?? {};
  // A text or file field that names a search endpoint (`x-ui.suggest`) autocompletes from its owner. With
  // `x-ui.pick` what is typed is only a search: the value changes when a result is picked, or when a full path (with a
  // `pattern`: a text it takes) is entered.
  const suggests = typeof ui.suggest === 'string' && !!ui.suggest && typeof suggest === 'function' && !disabled && !isReadOnly(p);
  const textField = () => {
    const attrs = { id, class: cls.input, placeholder: placeholder || null };
    let field;
    if (suggests && ui.pick === true) field = pickField(attrs, { emit, labelOf: labelOf ?? undefined, accept: p.pattern ? (text) => new RegExp(p.pattern).test(text) : isFullPath });
    else {
      const input = el('input', { ...attrs, spellcheck: false, oninput: (e) => emit(typedValue(p, e.target.value)) });
      field = { el: input, set: (v) => document.activeElement !== input && (input.value = v ?? ''), pick: (v) => ((input.value = v), emit(v)) };
    }
    // Lazily, like the menus below: schema-form is imported by Node tests too, where ui-kit cannot resolve.
    if (suggests)
      import('./ui-kit.js').then(({ autocomplete }) =>
        autocomplete(field.el, async (q) => (await suggest(ui.suggest, q)).map((it) => ({ ...it, current: !q && !it.disabled && field.holds?.(it.value) })), { query: field.query, limit: Infinity, onPick: (it) => field.pick(it.value) }),
      );
    return field;
  };

  if (kind === 'select' && segmentedEnums && (ui.widget === 'segmented' || (ui.widget == null && fitsSegmented(optionsOf(p, t))))) {
    const opts = optionsOf(p, t);
    const seg = segmented({ id, options: opts, value, onChange: emit });
    node = seg.el;
    set = seg.set;
  } else if (kind === 'select' && ui.widget === 'search') {
    // A long list (the graphics library): click for all of it, or type to search it.
    const opts = optionsOf(p, t);
    const field = pickField({ id, class: `${cls.input} sf-search` }, { emit, labelOf: (v) => opts.find((o) => String(o.value) === String(v ?? ''))?.label });
    node = field.el;
    set = field.set;
    if (!disabled && !isReadOnly(p))
      import('./ui-kit.js').then(({ autocomplete }) =>
        autocomplete(node, (q) => opts.map((o) => ({ ...o, current: !q && field.holds(o.value) })), {
          query: field.query,
          limit: Infinity,
          none: t?.('common.noMatches') ?? '—',
          openOnFocus: false,
          onPick: (it) => field.pick(it.value),
        }),
      );
  } else if (kind === 'select') {
    const opts = optionsOf(p, t);
    node = el(
      'select',
      { id, class: cls.input, onchange: (e) => emit(opts.find((o) => String(o.value) === e.target.value)?.value ?? e.target.value) },
      opts.map((o) => el('option', { value: String(o.value) }, o.label)),
    );
    set = (v) => (node.value = String(v ?? ''));
  } else if (kind === 'checkbox') {
    // Grid items stretch: a stretched checkbox input centers its tiny square and carries a 4px UA margin,
    // so it would float mid-form instead of sitting at the shared left indent. Pin it to its natural size.
    node = el('input', { id, type: 'checkbox', class: 'sf-check', style: 'justify-self:start; margin:0', onchange: (e) => emit(p.type === 'string' ? String(e.target.checked) : e.target.checked) });
    set = (v) => (node.checked = v === true || v === 'true' || v === 1 || v === '1');
  } else if (kind === 'color') {
    // A swatch that opens the picker (palette, recent colours, alpha where the schema takes it) and the hex text.
    const c = colorField({ id, value, alpha: colorAlphaOf(p), onChange: emit, t: t ?? undefined });
    node = c.el;
    set = c.set;
  } else if (kind === 'number' && slider) {
    const unit = unitOf(p, t);
    // A duration (x-ui.widget "duration", a GDD duration-ms, or an unbounded number of seconds) types and shows
    // as 1h2m3s; every other number is a parameter bar.
    const duration = ui.widget === 'duration' || p.gddType === 'duration-ms' || (unit === 's' && p.maximum == null);
    const s = (duration ? durationSlider : paramSlider)({
      id,
      value,
      min: p.minimum,
      max: p.maximum,
      step: p.multipleOf ?? ui.step,
      integer: p.type === 'integer',
      defaultValue: p.default,
      unit: duration ? (unit === 's' ? 's' : 'ms') : unit,
      scale: ui.scale,
      origin: ui.origin,
      factor: ui.factor,
      level: ui.meter === true ? level : null, // x-ui.meter: the form's live level drawn under the value
      onChange: (n) => emit(p.type === 'string' ? String(n) : n),
    });
    node = s.el;
    set = s.set;
  } else if (kind === 'number') {
    node = el('input', {
      id,
      class: cls.input,
      type: 'number',
      step: p.type === 'integer' ? 1 : 'any',
      min: p.minimum ?? '',
      max: p.maximum ?? '',
      oninput: (e) => e.target.value !== '' && emit(p.type === 'string' ? e.target.value : Number(e.target.value)),
    });
    set = (v) => document.activeElement !== node && (node.value = v ?? '');
  } else if (kind === 'textarea' || kind === 'json' || kind === 'filelist') {
    const json = kind === 'json';
    node = el('textarea', {
      id,
      class: cls.input,
      rows: json ? 4 : 3,
      spellcheck: !json,
      oninput: (e) => {
        if (!json) return emit(e.target.value);
        try {
          emit(JSON.parse(e.target.value));
          node.style.borderColor = '';
        } catch {
          node.style.borderColor = 'var(--warn)';
        }
      },
    });
    set = (v) => document.activeElement !== node && (node.value = json ? JSON.stringify(v ?? null, null, 1) : v ?? '');
  } else if (kind === 'file') {
    const text = textField(); // may search files from elsewhere too (a rundown for the playlist graphic)
    // The file types the field takes: SPX `v_procue.extension` ("MP4,WEBM") or `x-ui.extensions` (["m3u"]).
    const extensions = fileExtensions(p);
    node = el('div', { class: cls.inline }, text.el, filePicker ? el('button', { class: cls.mini, title: browseTitle, onclick: (e) => filePicker(e.currentTarget, (url) => text.pick(url), { extensions }) }, iconEl('folder', { size: 11 })) : null);
    set = text.set;
  } else if (p.format === 'time') {
    // A time of day, always on 24 hours (the browser's own field follows its language to AM/PM). An unreadable one
    // goes back to the last; an emptied one is no value.
    let shown = '';
    node = el('input', {
      id,
      class: cls.input,
      spellcheck: false,
      autocomplete: 'off',
      placeholder: placeholder || '9h55m',
      onchange: () => {
        const time = parseTimeOfDay(node.value);
        node.value = formatTimeOfDay(time ?? shown);
        if (time == null || time === shown) return;
        shown = time;
        emit(time || undefined);
      },
      onkeydown: (e) => e.key === 'Enter' && node.dispatchEvent(new Event('change')),
    });
    set = (v) => {
      shown = v ?? '';
      if (document.activeElement !== node) node.value = formatTimeOfDay(shown);
    };
  } else if (p.format === 'date') {
    node = el('input', { id, class: cls.input, type: 'date', oninput: (e) => emit(e.target.value || undefined) });
    set = (v) => document.activeElement !== node && (node.value = v ?? '');
  } else {
    const text = textField();
    node = text.el;
    set = text.set;
  }
  set(value);
  if (disabled || isReadOnly(p)) {
    const controls = node.matches('input, select, textarea, button') ? [node] : [...node.querySelectorAll('input, select, textarea, button')];
    for (const c of controls) c.disabled = true;
    node.setAttribute('aria-readonly', 'true');
  }
  return { el: node, set, id };
}

/**
 * The `suggest` option for schema forms: a debounced request to the endpoint a field names (`x-ui.suggest`),
 * `{ q, limit }` → `{ items: [{ value, label?, hint?, title?, icon? }] }`. `request` is a panel's `ctx.bus.request`;
 * `labels` are the texts for an empty answer and an unreachable owner. An empty field asks too (`q: ""`): the owner
 * may offer what there is. An endpoint without an `@` is a key pattern (`channel/media/*`): the records it matches are
 * offered by what stands for the `*` (needs `kv`). `about` (a third argument: `{ address }`, the key the value is for) goes with the request.
 */
export function suggestFrom(request, { limit = 12, delay = 180, labels = {}, kv = null } = {}) {
  let timer = 0;
  let seq = 0;
  const ask = async (endpoint, q, about) => (kv && !endpoint.includes('@') ? { items: (await recordChoices(kv, endpoint, q)).slice(0, limit) } : request(endpoint, { ...about, q, limit }));
  return (endpoint, q, about = {}) =>
    new Promise((resolve) => {
      const text = String(q ?? '').trim();
      clearTimeout(timer);
      const me = ++seq;
      timer = setTimeout(async () => {
        try {
          const r = await ask(endpoint, text, about);
          if (me !== seq) return;
          const items = Array.isArray(r?.items) ? r.items.filter((it) => it && it.value != null) : [];
          resolve(items.length || !text ? items : [{ label: r?.note ?? labels.none ?? '—', disabled: true }]);
        } catch {
          if (me === seq) resolve([{ label: labels.down ?? '—', disabled: true }]);
        }
      }, delay);
    });
}

/**
 * The records a key pattern matches as suggestions: the value is what stands for its wildcards (`ch/1` for
 * `audio/*\/*\/fader`), the label its name: `nameOf(value)`, else the record's `name` or its text.
 */
export async function recordChoices(kv, pattern, q = '', { nameOf = null } = {}) {
  const wild = pattern.split('/').flatMap((chunk, i) => (chunk === '*' ? [i] : []));
  const words = fold(q).split(/\s+/).filter(Boolean);
  return [...(await kv.fetchAll(pattern))]
    .map(([key, record]) => {
      const chunks = key.split('/');
      const value = wild.map((i) => chunks[i]).join('/');
      const name = nameOf ? nameOf(value) : isObj(record) ? record.name : typeof record === 'string' ? record : '';
      return { value, label: name || value, hint: name && name !== value ? value : '' };
    })
    .filter((it) => words.every((w) => fold(`${it.label} ${it.value}`).includes(w)))
    .sort((a, b) => a.value.localeCompare(b.value, undefined, { numeric: true }));
}

/** The lower-case extensions a file field accepts (`x-ui.extensions` or SPX `v_procue.extension`), or null for any. */
export function fileExtensions(p) {
  const raw = p?.['x-ui']?.extensions ?? p?.v_procue?.extension;
  const list = (Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : []).map((x) => String(x).trim().replace(/^\./, '').toLowerCase()).filter(Boolean);
  return list.length ? list : null;
}

/**
 * The file menu behind a schema `file` field: `(anchor, onPick, { extensions })` opens a popover listing the media
 * folder (only the given extensions, when the field names them) with an upload item; a picked or uploaded file
 * calls `onPick(url)`. `files` is a `ctx.files`-style API (public/files.js), scoped to the owner of the folder
 * (`ctx.files.in(extId)` for another extension's schema).
 */
export function createFilePicker(files, { uploadLabel = 'Upload…', groupLabel = 'Media', onError = null } = {}) {
  return async (anchor, onPick, { extensions = null } = {}) => {
    const takes = (name) => !extensions || extensions.includes(String(name).split('.').pop().toLowerCase());
    let items = [];
    try {
      items = (await files.list('media')).filter((f) => f.type === 'file' && takes(f.name));
    } catch {
      /* an empty folder and an unreachable backend both leave only the upload item */
    }
    const accept = extensions ? extensions.map((x) => `.${x}`).join(',') : 'image/*,video/*,audio/*,application/pdf';
    const picker = Object.assign(document.createElement('input'), { type: 'file', accept, hidden: true });
    picker.onchange = async () => {
      const file = picker.files?.[0];
      if (!file) return;
      try {
        onPick?.((await files.upload(file, 'media')).url);
      } catch (err) {
        onError?.(err);
      }
    };
    // schema-form is imported by Node tests too, where ui-kit's vanjs-core import cannot resolve.
    const { openMenu } = await import('./ui-kit.js');
    openMenu(anchor, [
      { icon: 'upload', label: uploadLabel, onClick: () => picker.click() },
      ...(items.length ? ['-', { group: groupLabel }] : []),
      ...items.map((f) => ({ icon: 'dot', label: f.name, title: f.url, onClick: () => onPick?.(f.url) })),
    ]);
  };
}

// ───────────────────────── inspector field rows and live links ─────────────────────────

/**
 * The link string of a value: "<key>" or "<key>#<path>". The grammar lives in ./link.js.
 */
export { formatLink };

/** The declared value a link points at ({ target, field }), or null when it names something else. */
export function matchLink(link, targets = []) {
  const { key, path } = splitLink(link);
  const target = targets.find((x) => x.liveKey === key);
  return target ? { target, field: target.fields.find((f) => f.path === path) ?? { path } } : null;
}

/** A link in a few words: "Lyrics · Text" for a declared value, else the link string itself. */
export function describeLink(link, targets = [], { visibility = false } = {}) {
  const m = matchLink(link, targets);
  if (!m) return String(link ?? '');
  if (visibility || !m.field.path) return m.target.label;
  return `${m.target.label} · ${m.field.label ?? m.field.path}`;
}

/**
 * The menu of one field's live link — the option bag `linkMenuItems` and `fieldRow`'s `link` share:
 *   get()               the field's current link string, or null
 *   set(link)           write it (null unlinks): the owner's link parameter
 *   targets()           the declared linkable values (schemas.js `linkTargets(kv)`)
 *   t, prompt, anchor   labels and the "Other KV key…" prompt (a popover on `anchor` when no prompt);
 *                       validate/onError check what it returns
 *   drivers()           optional: the functions that write the field ([{ id, name, enabled }], public/param-links.js)
 *   openFunction(d), createFunction()   optional: open one of them / start a new one (the Logic panel)
 */
export function linkMenuItems(link, { visibility = false, anchor = null } = {}) {
  const { get, set, targets = () => [], t = (k) => k, prompt, validate = () => true, onError = null } = link;
  const items = targets().flatMap((target) => {
    if (visibility) {
      if (!target.visibility) return []; // records without a visibility value (media) follow their own transport
      const str = formatLink(target.liveKey, target.visibility);
      return [{ icon: 'dot', label: target.label, active: get() === str, onClick: () => set(str) }];
    }
    return [
      { group: target.label },
      ...target.fields.map((f) => {
        const str = formatLink(target.liveKey, f.path);
        return { icon: 'arrowLeft', label: f.label ?? f.path, title: str, active: get() === str, onClick: () => set(str) };
      }),
    ];
  });
  const other = async () => {
    // No modal: the key is typed in a popover anchored to the badge (or the caller's prompt, if given).
    // ui-kit is imported only when needed: this module is imported by Node tests too.
    let ask = prompt;
    if (!ask && anchor) {
      const kit = await import('./ui-kit.js');
      ask = (o) => kit.promptPopover(anchor, o);
    }
    if (!ask) return;
    const answer = (
      await ask({
        title: t('link.other'),
        label: t('link.prompt'),
        value: get() ?? '',
        okLabel: t('common.ok'),
        cancelLabel: t('common.cancel'),
      })
    )?.trim();
    if (answer == null) return;
    if (!answer) return set(null);
    if (!validate(answer)) return onError?.(new Error(t('link.invalid', { link: answer })));
    set(answer);
  };
  return [
    ...items,
    '-',
    {
      icon: 'actions',
      label: t('link.other'),
      title: get() && !matchLink(get(), targets()) ? get() : t('link.otherTitle'),
      active: !!get() && !matchLink(get(), targets()),
      onClick: other,
    },
    { icon: 'unlink', label: t('link.unlink'), disabled: !get(), onClick: () => set(null) },
    ...(link.createFunction || link.drivers
      ? [
          '-',
          ...(link.drivers?.() ?? []).map((d) => ({ icon: 'edit', label: `ƒ ${d.name}`, title: t('link.openFunction'), onClick: () => link.openFunction?.(d) })),
          ...(link.createFunction ? [{ icon: 'plus', label: t('link.newFunction'), title: t('link.newFunctionTitle'), onClick: () => link.createFunction() }] : []),
        ]
      : []),
  ];
}

/** What feeds a field, in a few words ("⇠ Lyrics · Text", "ƒ House follow"), or '' when nothing does. */
export function linkSummary(link) {
  const current = link.get();
  if (current) return `⇠ ${describeLink(current, link.targets?.() ?? [])}`;
  const drivers = (link.drivers?.() ?? []).filter((d) => d.enabled);
  return drivers.length ? `ƒ ${drivers.map((d) => d.name).join(', ')}` : '';
}

/**
 * The trailing "⌁" button of a field row: the field's address (copied) and its link menu. `address` is the
 * "<key>#<path>" a link or a function writes; `copy(text)` copies (the panel's clipboard helper).
 */
export function linkActionButton(link, { address = link.address, copy = null, t = (k) => k } = {}) {
  const btn = el('button', { type: 'button', class: 'sf-mini sf-addr sc-btn sc-btn-xs', title: t('link.menuTitle') });
  // The button is the field's only link marker: ⌁ idle, ⇠ linked, ƒ driven by a function (the tooltip names it).
  const sync = () => {
    const summary = linkSummary(link);
    btn.classList.toggle('linked', !!summary);
    btn.title = summary ? `${summary}\n${t('link.menuTitle')}` : t('link.menuTitle');
    btn.replaceChildren(link.get() ? iconEl('link', { size: 11 }) : summary ? el('span', { class: 'sf-addr-fn' }, 'ƒ') : iconEl('actions', { size: 11 }));
  };
  btn.onclick = async (e) => {
    const { openMenu } = await import('./ui-kit.js');
    const head = address && copy ? [{ icon: 'copy', label: t('link.copyAddress'), title: address, onClick: () => copy(address) }, '-'] : [];
    openMenu(btn, [...head, ...linkMenuItems(link, { anchor: btn })], { fromKeyboard: e.detail === 0 });
  };
  sync();
  link.subscribe?.(sync, btn);
  btn.sync = sync; // for owners whose links change outside the bag (OGraf's source links)
  return btn;
}

/**
 * One inspector field row: the shared `sc-field` grammar (label, control cell, trailing cell) with the
 * per-field chrome an inspector adds — `actions` in the trailing cell (the address menu, which also marks a
 * linked field) and `link`: while a KV key or an enabled Logic function feeds the field, its manual control is
 * locked and dimmed and the control cell's tooltip says what feeds it. The label's title carries the full schema explanation and, for a required field, that requirement.
 * Returns { el, sync }; call sync() when the link changes. recordForm builds every row with this.
 */
export function fieldRow(key, p, node, { t = null, required = false, actions = null, error = null, link = null, label = null } = {}) {
  const id = node.id;
  const requiredText = required ? (t ? t('schema.required') : 'Required') : '';
  // Append the requirement to the full explanation; a field with no schema text still names itself.
  const help = [fieldInfo(p, key, t) || (requiredText ? shortFieldLabel(p, key, t) : ''), requiredText].filter(Boolean).join('\n');
  const labelEl = el(id ? 'label' : 'span', { class: 'sc-field-label', title: help || null, ...(id ? { for: id } : {}) }, el('b', {}, label ?? shortFieldLabel(p, key, t)));
  const cell = el('div', { class: 'sf-control sc-field-control' }, node.el);
  if (['slider', 'radiogroup'].includes(node.el.getAttribute?.('role')) && !node.el.hasAttribute('aria-label')) node.el.setAttribute('aria-label', label ?? shortFieldLabel(p, key, t));
  let sync = () => {};
  if (link) {
    // Locked while linked: textual controls go read-only, the rest disabled — each keeps its own state.
    const controls = node.el.matches('input, textarea, select, button') ? [node.el] : [...node.el.querySelectorAll('input, textarea, select, button')];
    const base = controls.map((c) => ({ readOnly: c.readOnly, disabled: c.disabled }));
    sync = () => {
      // A function that writes the field (link.drivers, public/param-links.js) locks it like a link does.
      const summary = linkSummary(link);
      const driven = !!summary;
      cell.classList.toggle('sf-linked', driven);
      if (driven) cell.title = `${summary}${link.get() ? ` (${link.get()})` : ''}`;
      else cell.removeAttribute('title');
      controls.forEach((c, i) => {
        const textual = c.localName === 'textarea' || (c.localName === 'input' && !['checkbox', 'radio', 'color', 'file', 'range'].includes(c.type));
        if (textual) c.readOnly = driven || base[i].readOnly;
        else c.disabled = driven || base[i].disabled;
      });
    };
    sync();
    link.subscribe?.(sync, cell);
  }
  if (error) cell.append(error);
  return { el: el('div', { class: 'sc-field' }, labelEl, cell, actions), sync };
}

// ───────────────────────── whole-record forms ─────────────────────────

const pathId = (path) => (path.length ? path.map((p) => String(p).replace(/[^a-zA-Z0-9_-]+/g, '_')).join('-') : 'root');

/**
 * A whole value as a form. `schema` is one entry from an extension's `schemas`; `t` is scoped to the
 * schema's owner (so `titleKey`/`descriptionKey` resolve there), and `widgets` supplies named controls.
 * `labelOf(value)` is what a pick field shows for its value (a strip's name for `ch/1`).
 * `name` is the key of a single value (its label when the schema's title is missing or long).
 * `level` (subscribe: level(cb) → off) is a live signal level shown under the fields marked `x-ui.meter`.
 * `link(path)` returns a field's link bag (public/param-links.js `bag`) or null: the row then has the ⇠/ƒ badge
 * and, unless `fieldActions` is given, a ⌁ menu (`copy` copies the field's address).
 * Returns { el, set(value), showErrors(errors) }.
 */
export function recordForm(schema, value, opts = {}) {
  const root = opts.root ?? schema;
  const t = opts.t ?? null;
  const idPrefix = opts.idPrefix ?? 'sf';
  const widgets = opts.widgets ?? {};
  const emitTo = opts.onChange ?? (() => {});
  const form = el('div', { class: 'sf-form' });
  const rootError = el('div', { class: 'sf-err', role: 'status' });
  const rowErrors = new Map();
  form.append(rootError);

  let current = value;
  let rootNode = null;

  // Whole-record validation after every keystroke: the memo makes it re-evaluate only the edited branch,
  // since applyAtPath copies just the containers along the edited path and leaves every other branch intact.
  const validator = createValidator(root);

  // Rows already showing a message, so a keystroke only touches the rows whose error state changed.
  let shown = new Map(); // pathKey → { holder, msg }

  const showErrors = (errors) => {
    const next = new Map();
    let rootMsg = '';
    for (const err of errors) {
      const key = pathKey(err.path);
      if (next.has(key)) continue; // validate reports one error per path
      const holder = rowErrors.get(key);
      const msg = t ? t(`schema.${err.rule}`, err.params) : err.rule;
      if (holder) next.set(key, { holder, msg });
      else if (!rootMsg) rootMsg = msg;
    }
    for (const [key, prev] of shown) if (!next.has(key) && prev.holder.textContent) prev.holder.textContent = '';
    for (const cur of next.values()) if (cur.holder.textContent !== cur.msg) cur.holder.textContent = cur.msg;
    if (rootError.textContent !== rootMsg) rootError.textContent = rootMsg;
    shown = next;
  };

  const emit = (path, v) => {
    const next = applyAtPath(current, path, v);
    if (!path.length) validator.clear(); // a whole-value replace may reuse a mutated object
    const errors = validator.validate(next, path);
    showErrors(errors);
    // A wrong type/range/pattern would corrupt the record for its consumers; required and length
    // warnings are shown but do not stop an edit mid-way (typing, clearing a field to replace it).
    if (errors.some((e) => BLOCKING_RULES.has(e.rule) && pathStarts(e.path, path))) return;
    current = next;
    if (conditional.length) refreshVisibility();
    emitTo(path, v);
  };

  const fieldActions = opts.fieldActions ?? null;
  const hide = opts.hide ?? null;
  // Fields shown only while their siblings hold given values (x-ui.visibleWhen): re-checked on every edit and set().
  const conditional = []; // [{ el, path, s, when }]
  const valueAt = (v, path) => path.reduce((o, k) => (o == null ? undefined : o[k]), v);
  const refreshVisibility = () => {
    for (const c of conditional) {
      const obj = valueAt(current, c.path) ?? {};
      c.el.hidden = !Object.entries(c.when).every(([k, want]) => {
        const v = obj[k] ?? deref(c.s.properties?.[k] ?? {}, root)?.default;
        return Array.isArray(want) ? want.some((w) => w === v) : want === v;
      });
    }
  };
  const row = (key, p, node, path, required, { label = null, alsoPath = null } = {}) => {
    const errEl = el('div', { class: 'sf-err' });
    rowErrors.set(pathKey(path), errEl);
    if (alsoPath) rowErrors.set(pathKey(alsoPath), errEl);
    const link = !alsoPath && opts.link && !isReadOnly(p) ? opts.link(path, p) : null;
    const actions = fieldActions ? fieldActions(key, path, node) : link ? linkActionButton(link, { copy: opts.copy ?? null, t: t ?? ((k) => k) }) : null;
    return fieldRow(key, p, node, { t, required, label, error: errEl, link, actions }).el;
  };

  /**
   * Two number properties shown as one row (pairEditor): `x-ui.rangeEnd: "<key>"` on the low end of a range,
   * `x-ui.xy: "<key>"` on the x of a point. The row is labelled `x-ui.pairTitleKey` (a locale key), else both
   * short labels ("In point – Out point", "X / Y").
   */
  const pairOf = (p, props) => {
    const ui = p?.['x-ui'] ?? {};
    const kind = typeof ui.rangeEnd === 'string' ? 'range' : typeof ui.xy === 'string' ? 'xy' : null;
    const other = kind === 'range' ? ui.rangeEnd : kind === 'xy' ? ui.xy : null;
    if (!kind || !props.some(([k]) => k === other)) return null;
    return { kind, other };
  };
  const buildPair = (kind, key, p, other, q, obj, path) => {
    const pathA = [...path, key];
    const pathB = [...path, other];
    const pair = pairEditor({
      kind,
      t,
      a: { id: `${idPrefix}-${pathId(pathA)}`, schema: p, value: obj[key] },
      b: { id: `${idPrefix}-${pathId(pathB)}`, schema: q, value: obj[other] },
      editor: (which, s, v, id, onValue) =>
        schemaEditor(which === 'a' ? key : other, s, v, {
          onChange: (_k, next) => onValue(next),
          idPrefix: `${idPrefix}-${pathId(path)}`,
          t,
          disabled: isReadOnly(s),
          level: opts.level ?? null,
        }),
      level: opts.level && (p['x-ui']?.meter === true || q['x-ui']?.meter === true) ? opts.level : null,
      onChange: (which, v) => emit(which === 'a' ? pathA : pathB, v),
    });
    const sep = kind === 'range' ? ' – ' : ' / ';
    const label = p['x-ui']?.pairTitleKey && t ? t(p['x-ui'].pairTitleKey) : `${shortFieldLabel(p, key, t)}${sep}${shortFieldLabel(q, other, t)}`;
    return { pair, label, pathA, pathB };
  };

  const buildScalar = (s, v, path) => {
    const key = path.length ? String(path[path.length - 1]) : 'value';
    const shown = (x) => (x === undefined ? s.default : x); // a missing value shows its default (enabled: true)
    const ed = schemaEditor(key, s, shown(v), {
      onChange: (_k, next) => emit(path, next),
      idPrefix: `${idPrefix}-${pathId(path.slice(0, -1))}`,
      filePicker: opts.filePicker,
      browseTitle: opts.browseTitle,
      placeholder: opts.placeholder,
      t,
      disabled: isReadOnly(s),
      suggest: opts.suggest,
      labelOf: opts.labelOf,
      level: opts.level ?? null,
    });
    return { el: ed.el, set: (x) => ed.set(shown(x)), id: ed.id, scalar: true };
  };

  const buildWidget = (name, s, v, path) => {
    const id = `${idPrefix}-${pathId(path)}`;
    const w = widgets[name]({
      schema: s,
      value: v,
      path,
      id,
      t,
      readOnly: isReadOnly(s),
      emit: (next) => emit(path, next),
    });
    const node = w?.el ?? w;
    return { el: node, set: w?.set ?? (() => {}), id: w?.id ?? id, scalar: true, group: w?.group === true, addButton: w?.addButton };
  };

  const buildObject = (s, v, path) => {
    const obj = v != null && typeof v === 'object' && !Array.isArray(v) ? v : {};
    const box = el('div', { class: path.length ? 'sf-group' : 'sf-fields' });
    // A group is headed when it is titled; a derived catalog key (schema-registry) counts only when it resolves.
    if (path.length && typeof path[path.length - 1] === 'string' && ((s.titleKey && !s.titleKeyDerived) || titleOf(s, t))) {
      box.append(el('div', { class: 'sf-group-h', title: fieldInfo(s, path[path.length - 1], t) || null }, el('b', {}, shortFieldLabel(s, path[path.length - 1], t))));
    }
    const required = new Set(Array.isArray(s.required) ? s.required : []);
    const props = Object.entries(s.properties ?? {});
    const order = new Map(props.map(([k], i) => [k, Number(props[i][1]?.['x-ui']?.order ?? 0) * 1000 + i]));
    props.sort(([a], [b]) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    const nodes = new Map();
    const paired = new Set();
    for (const [key, raw] of props) {
      if (paired.has(key)) continue;
      const p = deref(raw, root);
      if (hide?.(key, [...path, key], p)) continue;
      const pr = pairOf(p, props);
      if (pr && !paired.has(pr.other) && fieldKind(p) === 'number') {
        const q = deref(s.properties[pr.other], root);
        if (fieldKind(q) === 'number') {
          paired.add(pr.other);
          const { pair, label, pathA, pathB } = buildPair(pr.kind, key, p, pr.other, q, obj, path);
          nodes.set(key, { set: pair.setA });
          nodes.set(pr.other, { set: pair.setB });
          const node = { el: pair.el, id: `${idPrefix}-${pathId(pathA)}`, set() {} };
          box.append(row(key, p, node, pathA, required.has(key) || required.has(pr.other), { label, alsoPath: pathB }));
          continue;
        }
      }
      const node = buildNode(p, obj[key], [...path, key]);
      nodes.set(key, node);
      const shown = node.group
        ? node.el
        : p['x-ui']?.block === true
          ? el(
              'div',
              { class: 'sf-group sf-block' },
              // A list's Add sits on its title row.
              el('div', { class: 'sf-group-h', title: fieldInfo(p, key, t) || null }, el('b', {}, shortFieldLabel(p, key, t)), node.addButton ? [el('span', { class: 'sc-grow' }), node.addButton] : null),
              node.el,
            )
          : row(key, p, node, [...path, key], required.has(key));
      const when = p['x-ui']?.visibleWhen;
      if (when && typeof when === 'object') conditional.push({ el: shown, path, s, when });
      box.append(shown);
    }
    return {
      el: box,
      group: path.length > 0,
      fields: path.length === 0,
      set(next) {
        const o = next != null && typeof next === 'object' && !Array.isArray(next) ? next : {};
        for (const [k, n] of nodes) n.set(o[k]);
      },
    };
  };

  /**
   * Lists (`type: array`), in the most compact form their items allow:
   *  - table: items are records of 2–6 plain fields (text, number, select, checkbox, colour) — one header row of
   *    labels, one row of controls per item (EQ bands, cue points);
   *  - folded: other records — one summary line per item ("Name · Field value · …"); a click opens its form,
   *    one item at a time (a new item opens);
   *  - inline: plain values (strings, numbers) — the control itself is the row.
   * Every row has a drag grip (Alt+↑/↓ from the keyboard, public/reorder.js) and a remove button; edits act on
   * the form's live value, so a reorder after an edit keeps the edit.
   */
  const TABLE_KINDS = new Set(['text', 'number', 'select', 'checkbox', 'color']);
  const SUMMARY_KEYS = ['name', 'title', 'label', 'id', 'address', 'type', 'kind'];
  const COLUMN = { checkbox: '50px', color: '46px', number: 'minmax(52px, 1fr)', select: 'minmax(70px, 1.2fr)', text: 'minmax(80px, 2fr)' };
  const tableColumns = (item) => {
    if (!(item?.type === 'object' || (!item?.type && item?.properties))) return null;
    if (item['x-ui']?.widget && widgets[item['x-ui'].widget]) return null; // the panel draws each item: fold them
    const cols = Object.entries(item.properties ?? {}).map(([key, raw]) => {
      const p = deref(raw, root);
      return { key, p, kind: fieldKind(p) };
    });
    if (cols.length < 2 || cols.length > 6) return null;
    if (cols.some((c) => !TABLE_KINDS.has(c.kind) || (c.p['x-ui']?.widget && widgets[c.p['x-ui'].widget]))) return null;
    return cols;
  };
  const summaryOf = (item, value, i) => {
    if (value == null || typeof value !== 'object') return value == null || value === '' ? `#${i + 1}` : String(value);
    const props = item?.properties ?? {};
    const explicit = item?.['x-ui']?.summary;
    const keys = Array.isArray(explicit) ? explicit : [...SUMMARY_KEYS.filter((k) => k in props), ...Object.keys(props).filter((k) => !SUMMARY_KEYS.includes(k))];
    const parts = [];
    for (const k of keys) {
      const x = value[k];
      if (x == null || x === '' || x === false || typeof x === 'object') continue;
      const label = shortFieldLabel(deref(props[k] ?? {}, root), k, t);
      parts.push(x === true ? label : !parts.length && SUMMARY_KEYS.includes(k) ? String(x) : `${label} ${x}`);
      if (parts.length >= 3) break;
    }
    return parts.join(' · ') || `#${i + 1}`;
  };

  const buildArray = (s, v, path) => {
    const isRO = isReadOnly(s);
    const itemSchema = deref(s.items ?? {}, root);
    const cols = tableColumns(itemSchema);
    const isRecord = !cols && (itemSchema?.type === 'object' || (!itemSchema?.type && !!itemSchema?.properties));
    const expanded = isRecord && s['x-ui']?.expanded === true; // every item's form open in its row (x-ui.expanded)
    const mode = cols ? 'table' : isRecord && !expanded ? 'folded' : 'inline';
    const template = cols ? ['14px', ...cols.map((c) => COLUMN[c.kind]), '22px'].join(' ') : '';
    const wrap = el('div', { class: `sf-rep-wrap sf-rep-${mode}` });
    const head = cols
      ? el(
          'div',
          { class: 'sf-tbl-h', style: `grid-template-columns:${template}` },
          el('span'),
          cols.map((c) => {
            const label = shortFieldLabel(c.p, c.key, t);
            return el('span', { class: `sf-tbl-label sf-tbl-${c.kind}`, title: fieldInfo(c.p, c.key, t) || label }, label);
          }),
          el('span'),
        )
      : null;
    const rows = el('div', { class: 'sf-rep' });
    const add = el('button', { class: 'sf-add sc-btn sc-btn-xs', type: 'button' }, iconEl('plus', { size: 10 }), ` ${t ? t('schema.add') : 'Add'}`);
    wrap.append(...[head, rows, add].filter(Boolean));
    let arr = Array.isArray(v) ? v : [];
    let nodes = [];
    let open = -1; // the folded item whose form is shown
    /** The list as the form holds it now (edits inside items included), not as it was built. */
    const live = () => {
      let o = current;
      for (const k of path) o = o?.[k];
      return Array.isArray(o) ? o : arr;
    };
    const moveLabel = t ? t('schema.move') : 'Drag to reorder (Alt+↑/↓)';
    const removeLabel = t ? t('schema.remove') : 'Remove';

    const buildRows = (next) => {
      arr = Array.isArray(next) ? next : [];
      if (open >= arr.length) open = -1;
      nodes = arr.map((item, i) => {
        const grip =
          isRO || arr.length < 2
            ? el('span', { class: 'sf-grip-gap' })
            : el('button', { class: 'sf-grip', type: 'button', title: moveLabel, 'aria-label': moveLabel }, iconEl('grip', { size: 11 }));
        const del = isRO ? el('span') : el('button', { class: 'sf-mini sf-del sc-btn sc-btn-xs', type: 'button', title: removeLabel, 'aria-label': removeLabel, onclick: () => remove(i) }, iconEl('close', { size: 10 }));
        if (cols) {
          const cells = cols.map((c) => buildNode(c.p, item?.[c.key], [...path, i, c.key]));
          const row = el(
            'div',
            { class: 'sf-rep-row sf-tbl-row', style: `grid-template-columns:${template}` },
            grip,
            cells.map((n, x) => el('div', { class: `sf-cell sf-cell-${cols[x].kind}`, title: shortFieldLabel(cols[x].p, cols[x].key, t) }, n.el)),
            del,
          );
          return { row, set: (val) => cells.forEach((n, x) => n.set(val?.[cols[x].key])) };
        }
        const node = buildNode(itemSchema, item, [...path, i]);
        if (mode === 'inline') {
          const row = el('div', { class: 'sf-rep-row sf-inline-row' }, grip, el('div', { class: 'sf-rep-body' }, node.el), del);
          row.classList.toggle('sf-rep-apart', expanded && i > 0 && opts.divide?.(path, i, arr) === true);
          return { row, set: node.set };
        }
        const summary = el('span', { class: 'sf-fold-sum' }, summaryOf(itemSchema, item, i));
        const toggle = el('button', { class: 'sf-fold-btn', type: 'button', 'aria-expanded': String(open === i), onclick: () => setOpen(open === i ? -1 : i) }, iconEl('chevronRight', { size: 10 }), summary);
        const body = el('div', { class: 'sf-rep-body sf-fold-body' }, node.el);
        body.hidden = open !== i;
        // Edits inside the item update its summary line (the form's value is current once the event is handled).
        const refresh = () => queueMicrotask(() => (summary.textContent = summaryOf(itemSchema, live()[i], i)));
        body.addEventListener('change', refresh);
        body.addEventListener('input', refresh);
        const row = el('div', { class: `sf-rep-row sf-fold${open === i ? ' open' : ''}` }, el('div', { class: 'sf-fold-h' }, grip, toggle, del), body);
        return {
          row,
          set: (val) => {
            node.set(val);
            summary.textContent = summaryOf(itemSchema, val, i);
          },
        };
      });
      rows.replaceChildren(...nodes.map((n) => n.row));
      add.hidden = isRO || (typeof s.maxItems === 'number' && arr.length >= s.maxItems);
      rows.hidden = !arr.length;
      if (head) head.hidden = !arr.length;
    };
    const setOpen = (i) => {
      open = i;
      [...rows.children].forEach((row, x) => {
        row.classList.toggle('open', x === i);
        row.querySelector(':scope > .sf-fold-h > .sf-fold-btn')?.setAttribute('aria-expanded', String(x === i));
        const body = row.querySelector(':scope > .sf-fold-body');
        if (body) body.hidden = x !== i;
      });
    };
    const commit = (next) => {
      buildRows(next);
      emit(path, next);
    };
    const move = (i, j) => {
      const list = live();
      if (j < 0 || j >= list.length || i === j) return;
      if (open === i) open = j;
      else if (i < open && j >= open) open -= 1;
      else if (i > open && j <= open) open += 1;
      const next = list.slice();
      const [x] = next.splice(i, 1);
      next.splice(j, 0, x);
      commit(next);
    };
    if (!isRO && typeof document !== 'undefined') sortable(rows, { item: '.sf-rep-row', handle: '.sf-grip', onMove: move });
    const remove = (i) => {
      if (open === i) open = -1;
      else if (i < open) open -= 1;
      commit(live().filter((_, x) => x !== i));
    };
    const insert = (items) => {
      if (!items?.length) return;
      const list = live();
      if (mode === 'folded') open = list.length; // the (first) new item opens for editing
      commit([...list, ...items]);
      const first = rows.children[list.length];
      (first?.querySelector('.sf-fold-body input, .sf-fold-body select, .sf-fold-body textarea') ?? first?.querySelector('input, select, textarea, button:not(.sf-grip)'))?.focus();
    };
    add.onclick = (event) => {
      if (opts.addItem?.(path, { anchor: add, insert, schema: itemSchema, event })) return; // the consumer's own Add (a menu)
      insert([emptyValue(itemSchema, root)]);
    };
    buildRows(arr);
    return {
      el: wrap,
      repeater: true,
      addButton: add,
      set(next) {
        const v2 = Array.isArray(next) ? next : [];
        if (v2.length !== nodes.length) buildRows(v2);
        else nodes.forEach((n, i) => n.set(v2[i]));
        arr = v2;
      },
    };
  };

  const buildNode = (schemaIn, v, path) => {
    const s = deref(schemaIn, root);
    const widget = s?.['x-ui']?.widget;
    if (widget && widgets[widget]) return buildWidget(widget, s, v, path);
    // An object that may also be null or a short form (a command's argument): its fields, unless it holds the short form.
    const mayBeObject = Array.isArray(s?.type) && s.type.includes('object') && s.properties && (v == null || isObj(v));
    if (s?.type === 'object' || (!s?.type && s?.properties) || mayBeObject) return buildObject(s, v, path);
    if (s?.type === 'array' || s?.items) return buildArray(s, v, path);
    return buildScalar(s ?? {}, v, path);
  };

  // An object is drawn with its empty fields; a single value that is not set stays unset (a level shows "—", not 0).
  const single = () => isObj(root) && !root.properties && !root.items && !['object', 'array'].includes(root.type) && !Object.hasOwn(root, 'default');
  const drawn = (v) => v ?? (single() ? null : emptyValue(root, root));
  const errorsOf = (v) => (v == null ? [] : validator.validate(v));
  rootNode = buildNode(root, drawn(current), []);
  // A titled scalar or widget root is one labelled row; a record's fields are the form itself (its title is the
  // host's heading), so they never sit in a row whose label column would take a third of the width.
  form.append(rootNode.group || rootNode.repeater || rootNode.fields || !(root?.titleKey || root?.title) ? rootNode.el : row(opts.name ?? 'value', deref(root, root), rootNode, [], false));
  showErrors(errorsOf(drawn(current)));
  refreshVisibility();

  return {
    el: form,
    showErrors,
    set(next) {
      current = next;
      const concrete = drawn(next);
      rootNode.set(concrete);
      validator.clear(); // an external value may have been mutated in place
      showErrors(errorsOf(concrete));
      refreshVisibility();
    },
  };
}
