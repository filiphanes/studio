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
 * `group: true` spans the form instead of sitting in a label row, and its `addButton` joins the label of a block; one with
 * a `column`, a grid track, takes a place in the rows of a list). It gets the `record` that its field is of, as `set` does
 * after the value.
 * Neighbours with the same `x-ui.section` (a locale key) stand under one heading, which goes when they are all hidden.
 * `x-ui.visibleWhen: { "<sibling>": value | [values] | { "pattern": "^srt:" } }` shows a field only while its siblings
 * hold those values, or match that pattern, in any case (a missing sibling counts as its `default`); a list of such
 * conditions asks for any one of them. The consumer's `hide(key, path, schema)` leaves out fields it shows elsewhere (the
 * value keeps them). A field of which its `shows(key, path, value)` says false is hidden for as long as it does: it is asked
 * again with every edit and `set()`, with what the form holds.
 * `x-ui.block: true` puts a field's label above a full-width control (a list of records, whose Add then sits on the label
 * row). For lists the consumer may pass `addItem(path, { anchor, insert, event })` (its own Add — a menu, several items at once: return true and call
 * `insert([...items])`), or only `newItem(path, item, { schema, list })`, which fills in a new item and returns it (null:
 * there is none). A column with `x-ui.unique: true` holds each of its options once: Add is a menu of those that are not
 * in the list yet, and the selects of the rows do not offer one that another row has. A list of records marked `x-ui.expanded: true` shows every item's form in its row, beside the
 * grip and the remove button, with no summary line to repeat it; `divide(path, i, list)` returns true for a row
 * that begins a new group (a line above it). A text field whose schema
 * names a search endpoint (`"x-ui": { "suggest": "<ext>/<op>" }`) autocompletes from it when the consumer passes
 * `suggest(endpoint, query)` → Promise<[{ value, label?, hint?, title?, icon? }]> (`suggestFrom(ctx)` builds one): the
 * owner of the value answers, so no consumer knows what a song or a file is. Validation is soft: the
 * form displays `schema.*` messages and blocks only writes that break type/range/enum/pattern rules.
 *
 * One form can edit several records at once: `recordForm(schema, several(records), { several: true })`. A field in which
 * they differ shows the range of its numbers, or ≠, and setting it sets them all: `onChange(segments, value)` is for every
 * one of them. Lists, widgets and what belongs to one record (`x-ui.own`: a name, an address) are left out. A table of
 * records with `x-ui.all: true` begins with such a row for all its items, or for the picked ones while they are several:
 * `picked(path)` → [numbers] and `onPick(path, i)` tie its rows to a picture of the items (`form.refresh()` when that
 * changes).
 *
 * `onChange(key, value)` (schemaEditor) and `onChange(segments, value)` (recordForm) fire on every change;
 * debounce upstream, like the panels do. The sf-* classes are styled in public/styles.css.
 */
import { BLOCKING_RULES, applyAtPath, createValidator, deref, emptyValue, isReadOnly, pathKey, pathStarts } from './schema-registry.js';
import { colorAlphaOf, colorField } from './color-picker.js';
import { iconEl } from './icons.js';
import { formatLink, splitLink } from './link.js';
import { sortable } from './reorder.js';
import { fold, formatDuration, formatTimeOfDay, isObj, parseDuration, parseTimeOfDay } from './util.js';

export { formatDuration, formatLength, formatRunningTime, formatTimeOfDay, parseDuration, parseTimeOfDay } from './util.js';

/** Values that differ, for one control (see `several`). */
class Several {
  constructor(values) {
    this.values = values;
  }
}
const same = (a, b) => Object.is(a, b) || (isObj(a) && isObj(b) && JSON.stringify(a) === JSON.stringify(b)) || (Array.isArray(a) && Array.isArray(b) && JSON.stringify(a) === JSON.stringify(b));
/** The value of a control that stands for several: the one they all have, or all of them, which it shows as a range or ≠. */
export const several = (values) => (values.every((v) => same(v, values[0])) ? values[0] : new Several(values));
const valuesOf = (v) => (v instanceof Several ? v.values : [v]);
const mapValue = (v, fn) => (v instanceof Several ? several(v.values.map(fn)) : fn(v));
const fieldOf = (v, key) => mapValue(v, (x) => (isObj(x) ? x[key] : undefined));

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

/** What one option of a field is called, as its select shows it. */
export const optionLabel = (p, value, t = null) => optionsOf(p.enum ? { ...p, enum: [value] } : p, t).find((o) => o.value === value)?.label ?? String(value);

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
  let fullTitle = String(titleOf(p, t) ?? '').trim();
  if (isDuration(p, t)) fullTitle = fullTitle.replace(/\s*\(m?s\)$/, ''); // it is stored so, and shown as 1m2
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

/** Whether a number is a duration: x-ui.widget "duration", a GDD duration-ms, or an unbounded number of seconds. */
const isDuration = (p, t) => p?.['x-ui']?.widget === 'duration' || p?.gddType === 'duration-ms' || (unitOf(p, t) === 's' && p?.maximum == null);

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
  const text = d.toFixed(fixed);
  return Number(text) === exact ? text : String(exact);
}

const numOr = (v) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * How a number stands on a bar or a knob and how it reads (paramSlider's options): `frac(v)` is its place (0…1), `fromFrac`
 * the way back, `clampV(v, snap)` keeps it within its limits and on the steps of a drag, `format(v)` is its text.
 */
function numberScale({ min = null, max = null, span = null, step = null, integer = false, unit = null, scale = 'linear', factor = 1, none = null, formatValue = null }) {
  const lo = numOr(min);
  const hi = numOr(max);
  const bounded = lo != null && hi != null && hi > lo;
  const [from, to] = bounded && Array.isArray(span) ? span : [lo, hi]; // the ends of the bar
  const log = bounded && scale === 'log' && from > 0;
  const factorValue = Number(factor);
  const stepValue = Number(step);
  const k = factorValue > 0 ? factorValue : 1;
  const explicitStep = stepValue > 0 ? stepValue : null;
  // Per key press (and per pixel when unbounded): the step, else a whole number, else 1% of the range, else a
  // size that suits the unit (a millisecond, a tenth of a dB, a hundredth of a plain value).
  const unitStep =
    explicitStep ?? (integer ? 1 : bounded ? (to - from) / 100 : ['ms', 'px', 'Hz'].includes(unit) ? 1 : ['dB', 's', '°', 'LU', 'LUFS'].includes(unit) ? 0.1 : 0.01);

  const frac = (v) => {
    if (!bounded) return 0;
    const f = log ? Math.log(v / from) / Math.log(to / from) : (v - from) / (to - from);
    return Math.min(1, Math.max(0, f));
  };
  const fromFrac = (f) => (log ? from * Math.pow(to / from, f) : from + f * (to - from));
  /** `snap`: to the steps of a drag; a part of one (Shift) where no step is declared. */
  const clampV = (v, snap = 0) => {
    let n = v;
    if (integer) n = Math.round(n);
    else if (snap && log) n = Number(n.toPrecision(3));
    else if (snap) n = Math.round(n / (explicitStep ?? unitStep * snap)) * (explicitStep ?? unitStep * snap);
    if (!integer) n = Number(n.toFixed(10)); // keep 0.1 + 0.2 from showing its float error
    if (lo != null) n = Math.max(lo, n);
    if (hi != null) n = Math.min(hi, n);
    return n;
  };

  const shownNumber = (v) => {
    const d = v * k;
    if (unit === 'Hz' && Math.abs(d) >= 1000) return placesFor(d / 1000, 2).replace(/\.?0+$/, '');
    if (integer && k === 1) return String(Math.round(d));
    if (k === 100 || unit === '%') return String(Number(d.toFixed(1))); // 12.5 as it was set, 40 without its .0
    if (log) return placesFor(d, Math.abs(d) < 10 ? 2 : Math.abs(d) < 100 ? 1 : 0);
    if (bounded) {
      const wide = (to - from) * k;
      return placesFor(d, wide <= 2 ? 2 : wide <= 100 ? 1 : 0);
    }
    return String(Number(d.toFixed(2)));
  };
  const shownUnit = (v) => (unit === 'Hz' && Math.abs(v * k) >= 1000 ? 'kHz' : unit);
  const format = (v) => {
    const value = numOr(v);
    if (value == null) return '—';
    if (none != null && value === 0) return none;
    if (formatValue) return formatValue(value);
    const u = shownUnit(value);
    const n = shownNumber(value);
    return u ? `${n}${TIGHT_UNITS.has(u) ? '' : ' '}${u}` : n;
  };
  return { lo, hi, from, to, bounded, log, k, explicitStep, unitStep, frac, fromFrac, clampV, format };
}

/** How long after a change by hand a control lets values from elsewhere wait: they may be older ones of the same drag. */
const ECHO_MS = 250;

/**
 * `set` of a control that a hand and the show both move. A value from elsewhere waits while the control is `held()` and
 * ECHO_MS after its last change (`touched()`, which forgets what waited); then the newest one shows. `settle()`: it was let go.
 */
function waitingSetter(held, show) {
  let touchedAt = -Infinity;
  let waiting = null; // [value]
  let timer = 0;
  const settle = () => {
    if (!waiting || held()) return;
    const rest = touchedAt + ECHO_MS - performance.now();
    if (rest > 0) {
      timer ||= setTimeout(() => ((timer = 0), settle()), rest);
      return;
    }
    const [v] = waiting;
    waiting = null;
    show(v);
  };
  return {
    settle,
    touched() {
      touchedAt = performance.now();
      waiting = null;
    },
    set(v) {
      waiting = [v];
      settle();
    },
  };
}

/**
 * A parameter bar in the manner of a VJ mixer's parameter rows: one flat rectangle whose fill shows the value,
 * with the number (and its unit) drawn inside.
 *
 *  - The fill runs from the origin to the value: 0 when the range holds 0 (a bipolar bar: gain −24…24 fills
 *    from the centre, a threshold −60…0 from the right), else the minimum; `origin` overrides it. A tick marks
 *    an origin inside the bar. An unbounded value shows its number only.
 *  - `span: [from, to]` is the part of the range the bar covers (a tempo of 0–300 out of 1000); typing takes all of it.
 *  - `scale: 'log'` maps a positive range logarithmically (frequency, Q, speed): equal drags are equal ratios.
 *  - `unit` is shown after the value and accepted when typed; `factor` scales the shown number (a 0…1 value
 *    with factor 100 and unit % shows 50%). Hz shows as kHz from 1000 up; "1.2k" types 1200.
 *  - Drag sideways to change the value relative to where it was (no jump on press), Shift ten times finer;
 *    drags snap to `step` (a log bar to three significant digits).
 *  - A click without a drag types an exact value, and so does any digit, sign or point typed while the bar has
 *    focus. Enter or blur commits, Escape cancels; an entry that does not parse stays open, marked invalid, and
 *    leaving an entry as it was opened changes nothing.
 *    Typed values are clamped to the range but not snapped. A double-click resets to `defaultValue`.
 *  - Keys: ←/→ (↓/↑) step, Shift ×10, Home/End the ends of the bar, Enter/F2 types, Delete resets.
 *  - `set` may come as often as the value changes elsewhere: it waits while the bar is held or typed into, and a moment
 *    more, when it may still be an older value of the same drag.
 *
 * Given several values that differ (`several`), the bar stands at the highest and shows their range, each end as
 * `shortValue` writes it; entering a value, that one too, sets them all. `none` is the text of 0 where that means no
 * number of its own ("auto"). `byStep: true` drags one step a pixel, for a range so wide that a pixel would skip some.
 *
 * `confirm: true` is for a bar that also shows a value from elsewhere (an engine's output): entering that same value
 * (Enter, a key, a double-click) reports it, for the caller to take over.
 *
 * `onReset()` takes the place of `defaultValue`: a double-click and Delete call it, for a value that can be let go.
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
  span = null,
  step = null,
  integer = false,
  defaultValue = undefined,
  onReset = null,
  onChange = null,
  label = null,
  unit = null,
  scale = 'linear',
  origin = null,
  factor = 1,
  formatValue = null,
  parseText = null,
  editValue = null,
  shortValue = null,
  none = null,
  byStep = false,
  level = null,
  confirm = false,
} = {}) {
  const { lo, hi, from, to, bounded, log, k, unitStep, frac, fromFrac, clampV, format } = numberScale({ min, max, span, step, integer, unit, scale, factor, none, formatValue });
  const o = bounded ? Math.min(to, Math.max(from, numOr(origin) ?? (from <= 0 && to >= 0 ? 0 : from))) : null;

  const fill = el('span', { class: 'sf-slider-fill' });
  const tick = el('span', { class: 'sf-slider-origin', hidden: true });
  const text = el('span', { class: 'sf-slider-val' });
  const input = el('input', { id, class: 'sf-slider-value', type: 'number', step: integer ? 1 : 'any', min: lo ?? '', max: hi ?? '', tabindex: '-1', hidden: true, 'aria-hidden': 'true' });
  const edit = el('input', { class: 'sf-slider-edit', type: 'text', inputmode: 'decimal', spellcheck: false, autocomplete: 'off', tabindex: '-1', hidden: true });
  const bar = el('div', { class: `sf-slider${bounded ? '' : ' unbounded'}${log ? ' log' : ''}`, role: 'slider', tabindex: '0', ...(label ? { 'aria-label': label } : {}) }, fill, tick, text, edit, input);
  if (bounded && typeof level === 'function') levelStrip(bar, level, frac, () => numOr(current));
  let range = null; // [lowest, highest] while it stands for several values that differ
  const take = (v) => {
    if (!(v instanceof Several)) return (range = null), v;
    const all = v.values.map(numOr).filter((n) => n != null);
    range = [Math.min(...all), Math.max(...all)];
    return range[1];
  };
  let current = take(value);
  let editing = false;
  let editOpened = null; // the text the editor opened with; null when a typed character replaced it
  let editPresses = 0; // presses in the editor since it opened
  let drag = null;
  const outside = waitingSetter(
    () => editing || !!drag,
    (v) => {
      current = take(v);
      paint();
    },
  );

  const locked = () => input.disabled || input.readOnly;
  const has = () => numOr(current) != null;

  // ── text ──
  /** An end of a range: shorter than the value alone, without its unit. */
  const short = (v, places = null) => {
    if (none != null && v === 0) return none;
    if (shortValue ?? formatValue) return (shortValue ?? formatValue)(v);
    const d = v * k;
    return String(Number(d.toFixed(places ?? (Math.abs(d) >= 10 ? 0 : Math.abs(d) >= 1 ? 1 : 2))));
  };
  const shown = () => {
    if (!range) return format(current);
    const [a, b] = range.map((v) => short(v));
    if (a !== b) return `${a}–${b}`;
    return range[0] < range[1] ? range.map((v) => short(v, 3)).join('–') : '≠'; // one has the value, another has none
  };
  /** The exact value as typed text (display units, no rounding beyond float noise). */
  const exactText = (v) => {
    const n = numOr(v);
    if (n == null) return '';
    return editValue ? editValue(n) : String(Number((n * k).toFixed(10)));
  };
  /** Typed text → value: "−6", "-6 dB", "1,5", "1.2k", "2 kHz", "1.5s" for a ms field, "250ms" for an s field. */
  const parse = (raw) => {
    if (none != null && fold(raw).trim() === fold(none)) return 0;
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
  const paint = () => {
    const n = numOr(current);
    text.textContent = shown();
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
    bar.setAttribute('aria-valuetext', shown());
    if (lo != null) bar.setAttribute('aria-valuemin', String(lo));
    if (hi != null) bar.setAttribute('aria-valuemax', String(hi));
    bar.classList.toggle('locked', locked());
    bar.setAttribute('aria-disabled', String(locked()));
  };
  const commit = (v, snap = 0) => {
    const n = clampV(v, snap);
    if (n === numOr(current) && !((confirm || range) && !snap)) return paint();
    range = null;
    current = n;
    outside.touched();
    paint();
    onChange?.(n);
  };
  const reset = () => {
    if (locked()) return;
    if (onReset) onReset();
    else if (defaultValue !== undefined) commit(Number(defaultValue));
  };
  const start = () => numOr(current) ?? o ?? lo ?? 0;

  // ── typing ──
  const beginEdit = (seed = null) => {
    if (locked() || editing) return;
    editing = true;
    editPresses = 0;
    bar.classList.add('editing');
    edit.classList.remove('invalid');
    edit.hidden = false;
    edit.value = seed ?? (range ? '' : exactText(current));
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
    outside.settle();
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
  edit.addEventListener('pointerdown', (e) => {
    e.stopPropagation(); // place the caret, do not start a drag
    editPresses++;
  });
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
    if (bounded && !byStep) commit(fromFrac(Math.min(1, Math.max(0, frac(drag.start) + (dx / drag.width) * fine))), fine);
    else commit(drag.start + dx * unitStep * fine, fine);
  });
  const endDrag = (e) => {
    if (!drag) return;
    const clicked = !drag.moved && e.type === 'pointerup';
    drag = null;
    bar.classList.remove('dragging');
    if (clicked) beginEdit(); // a click types an exact value
    else outside.settle();
  };
  bar.addEventListener('pointerup', endDrag);
  bar.addEventListener('pointercancel', endDrag);
  // The first click of a double-click opened the editor: the double-click closes it and resets instead. One with both its
  // presses in the editor selects a word there. No clock: what a double-click is, the system says, and a busy page is late.
  bar.addEventListener('dblclick', (e) => {
    if (!editing || editPresses > 1) return;
    e.preventDefault();
    endEdit(false);
    reset();
  });

  // ── keys ──
  bar.addEventListener('keydown', (e) => {
    if (editing || locked()) return;
    const big = e.shiftKey ? 10 : 1;
    const nudge = (dir) => (log ? commit(fromFrac(Math.min(1, Math.max(0, frac(start()) + dir * 0.01 * big))), 1) : commit(start() + dir * unitStep * big));
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') nudge(1);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') nudge(-1);
    else if (e.key === 'Home' && from != null) commit(from);
    else if (e.key === 'End' && to != null) commit(to);
    else if (e.key === 'Enter' || e.key === 'F2') beginEdit();
    else if (e.key === 'Delete' || e.key === 'Backspace') reset();
    else if (/^[0-9.,+-]$/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) beginEdit(e.key); // type to replace
    else return;
    e.preventDefault();
  });

  // fieldRow and read-only schemas lock the hidden input after construction (both properties reflect to
  // attributes): repaint the bar when they do.
  new MutationObserver(paint).observe(input, { attributes: true, attributeFilter: ['disabled', 'readonly'] });

  paint();
  return { el: bar, set: outside.set, input };
}

/**
 * The same number as a turn knob with its text beside it, for the cell of a table (paramSlider's options, without the ones
 * for typing): an exact value is typed in the cell's own editor, which a double-click on the text opens. Returns { el, set(value) }.
 */
export function paramKnob({ id = null, value = null, defaultValue = undefined, onChange = null, label = null, ...of } = {}) {
  const { from, to, explicitStep, frac, fromFrac, clampV, format } = numberScale(of);
  const knob = el('sc-knob', {
    id,
    ...(label ? { 'aria-label': label } : {}),
    ...(defaultValue === undefined ? {} : { default: String(frac(defaultValue)) }),
    ...(explicitStep ? { step: String(explicitStep / (to - from)) } : {}),
  });
  const text = el('span', { class: 'sf-knob-val' });
  let current = null;
  const show = (v) => {
    current = numOr(v);
    text.textContent = format(v);
    knob.setAttribute('aria-valuetext', text.textContent);
  };
  const outside = waitingSetter(
    () => knob.hasAttribute('dragging'),
    (v) => {
      show(v);
      knob.value = frac(current ?? from);
    },
  );
  knob.addEventListener('input', (e) => {
    const v = clampV(fromFrac(e.detail.value), e.detail.fine ? 0.1 : 1);
    outside.touched();
    if (v === current) return;
    show(v);
    onChange?.(v);
  });
  knob.addEventListener('change', outside.settle);
  outside.set(value);
  return { el: el('span', { class: 'sf-knob' }, knob, text), set: outside.set };
}

// ───────────────────────── durations ─────────────────────────

/**
 * A duration as a parameter bar: the value (in `unit`, "ms" or "s") shows and types as 1h2m3, and drags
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
  const items = options.map((o) => ({ value: o.value, key: String(o.value), label: String(o.label), title: String(o.title ?? o.label) }));
  const sel = el('select', { id, class: 'sf-seg-value', hidden: true, tabindex: '-1', 'aria-hidden': 'true' }, items.map((o) => el('option', { value: o.key }, o.label)));
  let current = value;
  const btns = items.map((o) =>
    el('button', { type: 'button', class: 'sf-seg-btn', role: 'radio', tabindex: '-1', title: o.title, onclick: () => pick(o.value, true) }, o.label),
  );
  const box = el('div', { class: 'sf-seg', role: 'radiogroup', ...(label ? { 'aria-label': label } : {}) }, ...btns, sel);
  const indexOf = (v) => items.findIndex((o) => o.key === String(v));
  const locked = () => sel.disabled;
  const paint = () => {
    const i = indexOf(current);
    sel.value = i >= 0 ? items[i].key : '';
    btns.forEach((b, j) => {
      b.setAttribute('aria-checked', String(j === i));
      b.classList.toggle('on', j === i);
      b.classList.toggle('some', current instanceof Several && current.values.some((v) => String(v) === items[j].key));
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
    if (items[i].key === String(current)) return paint();
    current = items[i].value;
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

/**
 * `set` of a control, also for several values that differ: a bar shows their range, a toggle which ones there are and a
 * select ≠; the others are empty, with ≠ in the place of a value.
 */
function severalSetter(node, set, t) {
  const own = node.matches('.sf-slider, .sf-seg, select');
  const texts = own ? [] : (node.matches('input, textarea') ? [node] : [...node.querySelectorAll('input, textarea')]).filter((c) => c.type !== 'checkbox').map((c) => [c, c.placeholder]);
  let was = false;
  return (v) => {
    const now = v instanceof Several;
    if (now !== was) {
      was = now;
      node.classList.toggle('sf-several', now);
      if (now) node.title = t ? t('schema.several') : 'They differ: setting it sets them all';
      else node.removeAttribute('title');
      for (const [c, placeholder] of texts) c.placeholder = now ? '≠' : placeholder;
    }
    set(now && !own ? undefined : v);
    if (node.type === 'checkbox') node.indeterminate = now;
  };
}

/** One schema property as an editable control. `knob: true` makes a number of a declared range a turn knob (paramKnob). Returns { el, set(value), id }. */
export function schemaEditor(key, p = {}, value, { onChange, idPrefix = 'sf', filePicker = null, browseTitle = 'Browse', placeholder = '', t = null, disabled = false, suggest = null, labelOf = null, slider = true, knob = false, segmentedEnums = true, level = null } = {}) {
  const cls = { input: 'sc-input', color: 'sc-input color', inline: 'sf-inline', mini: 'sf-mini sc-btn sc-btn-xs' };
  // ids keep dots and dashes (valid in HTML ids, as the old inline ids did); only whitespace is unsafe
  const id = `${idPrefix}-${String(key).replace(/\s+/g, '_')}`;
  const emit = (v) => onChange?.(key, v);
  const kind = fieldKind(p);
  let node;
  let set;
  const ui = p['x-ui'] ?? {};
  // A text or file field that names a search endpoint (`x-ui.suggest`) autocompletes from its owner. Named as
  // `x-ui.pick`, what is typed is only a search: the value changes when a result is picked, or when a full path (with a
  // `pattern`: a text it takes) is entered.
  const search = ui.pick ?? ui.suggest;
  const suggests = typeof search === 'string' && !!search && typeof suggest === 'function' && !disabled && !isReadOnly(p);
  const textField = () => {
    const attrs = { id, class: cls.input, placeholder: placeholder || null };
    let field;
    if (suggests && ui.pick) field = pickField(attrs, { emit, labelOf: labelOf ?? undefined, accept: p.pattern ? (text) => new RegExp(p.pattern).test(text) : isFullPath });
    else {
      // An address (`format: "uri"`) is one value: half of it names another place, so it is taken on Enter or on leaving.
      const address = p.format === 'uri' ? { inputmode: 'url', autocapitalize: 'none', autocorrect: 'off' } : null;
      const input = el('input', { ...attrs, ...address, spellcheck: false, [address ? 'onchange' : 'oninput']: (e) => emit(address ? e.target.value.trim() : typedValue(p, e.target.value)) });
      field = { el: input, set: (v) => document.activeElement !== input && (input.value = v ?? ''), pick: (v) => ((input.value = v), emit(v)) };
    }
    // Lazily, like the menus below: schema-form is imported by Node tests too, where ui-kit cannot resolve.
    if (suggests)
      import('./ui-kit.js').then(({ autocomplete }) =>
        autocomplete(field.el, async (q) => (await suggest(search, q)).map((it) => ({ ...it, current: !q && !it.disabled && field.holds?.(it.value) })), { query: field.query, limit: Infinity, onPick: (it) => field.pick(it.value) }),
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
    const other = el('option', { disabled: true, hidden: true }); // what is not offered: several values, or a record that is gone
    set = (v) => {
      const text = v instanceof Several ? '≠' : v == null || v === '' || opts.some((o) => String(o.value) === String(v)) ? '' : `${v} ?`;
      other.value = other.textContent = text;
      if (text) node.append(other);
      else other.remove();
      node.value = text || String(v ?? '');
    };
  } else if (kind === 'checkbox') {
    // Grid items stretch: a stretched checkbox input centers its tiny square and carries a 4px UA margin,
    // so it would float mid-form instead of sitting at the shared left indent. Pin it to its natural size.
    node = el('input', { id, type: 'checkbox', class: 'sf-check', style: 'justify-self:start; margin:0', onchange: (e) => emit(p.type === 'string' ? String(e.target.checked) : e.target.checked) });
    set = (v) => (node.checked = v === true || v === 'true' || v === 1 || v === '1');
  } else if (kind === 'color') {
    // A swatch that opens the picker (palette, recent colors, alpha where the schema takes it) and the hex text.
    const c = colorField({ id, value, alpha: colorAlphaOf(p), onChange: emit, t: t ?? undefined });
    node = c.el;
    set = c.set;
  } else if (kind === 'number' && slider) {
    const unit = unitOf(p, t);
    // A duration types and shows as 1h2m3; every other number is a parameter bar.
    const duration = isDuration(p, t);
    const s = (duration ? durationSlider : knob && p.minimum != null && p.maximum != null ? paramKnob : paramSlider)({
      id,
      value,
      min: p.minimum,
      max: p.maximum,
      span: ui.span,
      step: p.multipleOf ?? ui.step,
      integer: p.type === 'integer',
      defaultValue: ui.reset ?? p.default,
      label: knob ? shortFieldLabel(p, key, t) : null,
      unit: duration ? (unit === 's' ? 's' : 'ms') : unit,
      scale: ui.scale,
      origin: ui.origin,
      factor: ui.factor,
      none: ui.none && t ? t(ui.none) : null,
      byStep: ui.drag === 'step',
      level: ui.meter === true ? level : null, // x-ui.meter: the form's live level drawn under the value
      onChange: (n) => emit(p.type === 'string' ? String(n) : n),
    });
    node = s.el;
    set = s.set;
  } else if (kind === 'number') {
    // Typed in the units it shows, within its limits, as on a bar: 40 of a level in percent is 0.4.
    const { k, lo, hi, clampV } = numberScale({ min: p.minimum, max: p.maximum, integer: p.type === 'integer', factor: ui.factor });
    const typed = (v) => {
      const n = numOr(v);
      return n == null ? '' : String(Number((n * k).toFixed(10)));
    };
    node = el('input', {
      id,
      class: cls.input,
      type: 'number',
      step: p.type === 'integer' ? 1 : 'any',
      min: typed(lo),
      max: typed(hi),
      oninput: (e) => e.target.value !== '' && emit(p.type === 'string' ? e.target.value : clampV(Number(e.target.value) / k)),
    });
    set = (v) => document.activeElement !== node && (node.value = typed(v));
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
    const text = textField(); // may search files from elsewhere too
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
  set = severalSetter(node, set, t);
  set(value);
  if (disabled || isReadOnly(p)) {
    const controls = node.matches('input, select, textarea, button') ? [node] : [...node.querySelectorAll('input, select, textarea, button')];
    for (const c of controls) c.disabled = true;
    node.setAttribute('aria-readonly', 'true');
  }
  return { el: node, set, id };
}

/**
 * The `suggest` option for schema forms: a debounced request to the endpoint a field names (`x-ui.suggest` or `x-ui.pick`),
 * `{ q, limit }` → `{ items: [{ value, label?, hint?, title?, icon? }] }`. `request` is a panel's `ctx.bus.request`;
 * `labels` are the texts for an empty answer and an unreachable owner. An empty field asks too (`q: ""`): the owner
 * may offer what there is. An endpoint without an `@` is a key pattern (`channel/media/*`): the records it matches are
 * offered by what stands for the `*` (needs `kv`). `about` (a third argument: `{ address, value }`, the key the value is for and what it holds so far) goes with the request.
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
 * `audio/main/*\/*\/fader`), the label its name: `nameOf(value)`, else the record's `name` or its text.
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
 * (`ctx.files.in(extId)` for another extension's schema), `folder` where in it the files are, and `included()` the
 * files that come with the extension, `{ group, items: [{ name, url }] }`.
 */
export function createFilePicker(files, { uploadLabel = 'Upload…', groupLabel = 'Media', folder = 'media', included = null, onError = null } = {}) {
  return async (anchor, onPick, { extensions = null } = {}) => {
    const takes = (name) => !extensions || extensions.includes(String(name).split('.').pop().toLowerCase());
    let items = [];
    try {
      items = (await files.list(folder)).filter((f) => f.type === 'file' && takes(f.name));
    } catch {
      /* an empty folder and an unreachable backend both leave only the upload item */
    }
    const accept = extensions ? extensions.map((x) => `.${x}`).join(',') : 'image/*,video/*,audio/*,application/pdf';
    const picker = Object.assign(document.createElement('input'), { type: 'file', accept, hidden: true });
    picker.onchange = async () => {
      const file = picker.files?.[0];
      if (!file) return;
      try {
        onPick?.((await files.upload(file, folder)).url);
      } catch (err) {
        onError?.(err);
      }
    };
    // schema-form is imported by Node tests too, where ui-kit's vanjs-core import cannot resolve.
    const { openMenu } = await import('./ui-kit.js');
    const group = (title, list) => (list.length ? ['-', { group: title }, ...list.map((f) => ({ icon: 'dot', label: f.name, title: f.url, onClick: () => onPick?.(f.url) }))] : []);
    const own = included?.();
    openMenu(anchor, [{ icon: 'upload', label: uploadLabel, onClick: () => picker.click() }, ...group(groupLabel, items), ...group(own?.group, own?.items ?? [])]);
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
 *   held(), heldMenu()  optional: what holds the value for now, '' when nothing, and the menu items for that (held.js)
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
  // The button is the field's only marker: ⌁ idle, ⇠ linked, ƒ driven by a function, ↶ held for now (the tooltip names it).
  const sync = () => {
    const held = link.held?.() ?? '';
    const summary = linkSummary(link) || held;
    btn.classList.toggle('linked', !!summary);
    btn.title = summary ? `${summary}\n${t('link.menuTitle')}` : t('link.menuTitle');
    btn.replaceChildren(link.get() ? iconEl('link', { size: 11 }) : held && summary === held ? iconEl('undo', { size: 11 }) : summary ? el('span', { class: 'sf-addr-fn' }, 'ƒ') : iconEl('actions', { size: 11 }));
  };
  btn.onclick = async (e) => {
    const { openMenu } = await import('./ui-kit.js');
    const head = address && copy ? [{ icon: 'copy', label: t('link.copyAddress'), title: address, onClick: () => copy(address) }, '-'] : [];
    const held = link.heldMenu?.() ?? [];
    openMenu(btn, [...head, ...(held.length ? [...held, '-'] : []), ...linkMenuItems(link, { anchor: btn })], { fromKeyboard: e.detail === 0 });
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
 * `readOnly: true`: every field is shown, none can be edited (a record that only its owner writes); lists still unfold.
 * `several: true`: the value is `several(records)`, and an edit is for all of them (see the top of this file).
 * Returns { el, set(value), showErrors(errors), refresh() }.
 */
export function recordForm(schema, value, opts = {}) {
  const root = opts.root ?? schema;
  const t = opts.t ?? null;
  const idPrefix = opts.idPrefix ?? 'sf';
  const widgets = opts.widgets ?? {};
  const emitTo = opts.onChange ?? (() => {});
  const fixed = (s) => opts.readOnly === true || isReadOnly(s);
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
    const next = mapValue(current, (x) => applyAtPath(x, path, v));
    if (!path.length) validator.clear(); // a whole-value replace may reuse a mutated object
    const errors = valuesOf(next).flatMap((x) => validator.validate(x, path));
    showErrors(errors);
    // A wrong type/range/pattern would corrupt the record for its consumers; required and length
    // warnings are shown but do not stop an edit mid-way (typing, clearing a field to replace it).
    if (errors.some((e) => BLOCKING_RULES.has(e.rule) && pathStarts(e.path, path))) return;
    current = next;
    if (conditional.length) refreshVisibility();
    for (const paint of allRows) paint();
    emitTo(path, v);
  };

  const fieldActions = opts.fieldActions ?? null;
  const hide = opts.hide ?? null;
  // Fields shown only while their siblings hold given values (x-ui.visibleWhen) or the consumer says so: re-checked on every edit and set().
  const conditional = []; // [{ el, key, path, s, when }]
  const sections = []; // [{ el, fields }]: headed runs of fields (x-ui.section)
  const allRows = []; // paint() of the lists' rows for all items (x-ui.all) and of what is picked in them
  const valueAt = (v, path) => path.reduce((o, k) => (o == null ? undefined : o[k]), v);
  const refreshVisibility = () => {
    for (const c of conditional) {
      const holdsIn = (obj) => ([k, want]) => {
        const v = obj[k] ?? deref(c.s.properties?.[k] ?? {}, root)?.default;
        if (want?.pattern) return new RegExp(want.pattern, 'i').test(String(v ?? ''));
        return Array.isArray(want) ? want.includes(v) : want === v;
      };
      const holds = !c.when || valuesOf(current).some((v) => [c.when].flat().some((when) => Object.entries(when).every(holdsIn(valueAt(v, c.path) ?? {}))));
      c.el.hidden = !holds || opts.shows?.(c.key, [...c.path, c.key], current) === false;
    }
    for (const part of sections) part.el.hidden = part.fields.every((f) => f.hidden);
  };
  const row = (key, p, node, path, required, { label = null, alsoPath = null } = {}) => {
    const errEl = el('div', { class: 'sf-err' });
    rowErrors.set(pathKey(path), errEl);
    if (alsoPath) rowErrors.set(pathKey(alsoPath), errEl);
    const link = !alsoPath && opts.link && !fixed(p) ? opts.link(path, p) : null;
    const actions = fieldActions ? fieldActions(key, path, node) : link ? linkActionButton(link, { copy: opts.copy ?? null, t: t ?? ((k) => k) }) : null;
    return fieldRow(key, p, node, { t, required, label, error: errEl, link, actions }).el;
  };

  /**
   * Two number properties shown as one row (pairEditor): `x-ui.pair: { range: "<key>" }` on the low end of a range,
   * `{ xy: "<key>" }` on the x of a point. The row is labelled by the pair's `titleKey`, else both
   * short labels ("In point – Out point", "X / Y").
   */
  const pairOf = (p, props) => {
    const pair = p?.['x-ui']?.pair;
    const kind = ['range', 'xy'].find((k) => typeof pair?.[k] === 'string');
    const other = pair?.[kind];
    if (!kind || opts.several || !props.some(([k]) => k === other)) return null;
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
          disabled: fixed(s),
          level: opts.level ?? null,
        }),
      level: opts.level && (p['x-ui']?.meter === true || q['x-ui']?.meter === true) ? opts.level : null,
      onChange: (which, v) => emit(which === 'a' ? pathA : pathB, v),
    });
    const sep = kind === 'range' ? ' – ' : ' / ';
    const label = p['x-ui'].pair.titleKey && t ? t(p['x-ui'].pair.titleKey) : `${shortFieldLabel(p, key, t)}${sep}${shortFieldLabel(q, other, t)}`;
    return { pair, label, pathA, pathB };
  };

  const buildScalar = (s, v, path, send = (next) => emit(path, next)) => {
    const key = path.length ? String(path[path.length - 1]) : 'value';
    const shown = (v) => mapValue(v, (x) => (x === undefined ? s.default : x)); // a missing value shows its default (enabled: true)
    const ed = schemaEditor(key, s, shown(v), {
      onChange: (_k, next) => send(next),
      idPrefix: `${idPrefix}-${pathId(path.slice(0, -1))}`,
      filePicker: opts.filePicker,
      browseTitle: opts.browseTitle,
      placeholder: opts.placeholder,
      t,
      disabled: fixed(s),
      suggest: opts.suggest,
      labelOf: opts.labelOf,
      level: opts.level ?? null,
    });
    return { el: ed.el, set: (x) => ed.set(shown(x)), id: ed.id, scalar: true };
  };

  const buildWidget = (name, s, v, path, record) => {
    const id = `${idPrefix}-${pathId(path)}`;
    const w = widgets[name]({
      schema: s,
      value: v,
      record,
      path,
      id,
      t,
      readOnly: fixed(s),
      emit: (next) => emit(path, next),
    });
    const node = w?.el ?? w;
    return { el: node, set: w?.set ?? (() => {}), id: w?.id ?? id, scalar: true, group: w?.group === true, addButton: w?.addButton };
  };

  /** One property as it stands in its object: { node, shown }. */
  const field = (key, p, v, path, obj, required, label = null) => {
    const node = buildNode(p, v, [...path, key], obj);
    const shown = node.group
      ? node.el
      : p['x-ui']?.block === true
        ? el(
            'div',
            { class: 'sf-group sf-block' },
            // A list's Add sits on its title row.
            el('div', { class: 'sf-group-h', title: fieldInfo(p, key, t) || null }, el('b', {}, label ?? shortFieldLabel(p, key, t)), node.addButton ? [el('span', { class: 'sc-grow' }), node.addButton] : null),
            node.el,
          )
        : row(key, p, node, [...path, key], required, { label });
    return { node, shown };
  };

  /** Fields that come and go with the value, in `holder`: returns set(the values by name, the object they are in). */
  const slots = (holder, path, schemaOf, named = false) => {
    const there = new Map(); // name → { node, shown }
    return (values, obj) => {
      for (const [key, f] of there) if (!Object.hasOwn(values, key)) (f.shown.remove(), there.delete(key));
      for (const [key, v] of Object.entries(values)) {
        const f = there.get(key);
        if (f) f.node.set(v, obj);
        else {
          const made = field(key, schemaOf(key, v), v, path, obj, false, named ? key : null);
          there.set(key, made);
          holder.append(made.shown);
        }
      }
    };
  };

  /** What a map declares for its entries, for one of them: titled by its name, and of the type it has where several are allowed. */
  const entrySchema = (item, key, v) => {
    const { titleKey, titleKeyDerived, ...rest } = item;
    const type = Array.isArray(rest.type) && rest.type.includes(typeof v) && typeof v !== 'object' ? typeof v : rest.type;
    return { ...rest, ...(type && { type }), title: key, 'x-ui': { ...rest['x-ui'], heading: key } };
  };

  const buildObject = (s, v, path) => {
    const obj = v != null && typeof v === 'object' && !Array.isArray(v) ? v : {};
    const one = (p) => p['x-ui']?.own === true || widgetOf(p) || p.type === 'array' || p.items; // what several records cannot share a control for
    const box = el('div', { class: path.length ? 'sf-group' : 'sf-fields' });
    // A group is headed when it is titled; a derived catalog key (schema-registry) counts only when it resolves.
    if (path.length && typeof path[path.length - 1] === 'string' && ((s.titleKey && !s.titleKeyDerived) || titleOf(s, t))) {
      box.append(el('div', { class: 'sf-group-h', title: fieldInfo(s, path[path.length - 1], t) || null }, el('b', {}, s['x-ui']?.heading ?? shortFieldLabel(s, path[path.length - 1], t))));
    }
    const required = new Set(Array.isArray(s.required) ? s.required : []);
    const props = Object.entries(s.properties ?? {});
    const order = new Map(props.map(([k], i) => [k, Number(props[i][1]?.['x-ui']?.order ?? 0) * 1000 + i]));
    props.sort(([a], [b]) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    const nodes = new Map();
    const paired = new Set();
    let section = null;
    /** A field after the ones before it, or under the heading that it names. */
    const place = (p, shown) => {
      const name = p['x-ui']?.section;
      if (!name) {
        section = null;
        return box.append(shown);
      }
      if (section?.name !== name) {
        const title = t ? t(name) : name;
        section = { name, fields: [], el: el('div', { class: 'sf-group', role: 'group', 'aria-label': title }, el('div', { class: 'sf-group-h' }, el('b', {}, title))) };
        sections.push(section);
        box.append(section.el);
      }
      section.fields.push(shown);
      section.el.append(shown);
    };
    for (const [key, raw] of props) {
      if (paired.has(key)) continue;
      const p = deref(raw, root);
      if (hide?.(key, [...path, key], p) || (opts.several && one(p))) continue;
      const pr = pairOf(p, props);
      if (pr && !paired.has(pr.other) && fieldKind(p) === 'number') {
        const q = deref(s.properties[pr.other], root);
        if (fieldKind(q) === 'number') {
          paired.add(pr.other);
          const { pair, label, pathA, pathB } = buildPair(pr.kind, key, p, pr.other, q, obj, path);
          nodes.set(key, { set: pair.setA });
          nodes.set(pr.other, { set: pair.setB });
          const node = { el: pair.el, id: `${idPrefix}-${pathId(pathA)}`, set() {} };
          place(p, row(key, p, node, pathA, required.has(key) || required.has(pr.other), { label, alsoPath: pathB }));
          continue;
        }
      }
      if (p['x-ui']?.visibleWhen === 'set' && !opts.several) {
        const slot = el('div', { class: 'sf-slot' });
        const set = slots(slot, path, () => p);
        const only = (o) => set(fieldOf(o, key) == null ? {} : { [key]: fieldOf(o, key) }, o);
        only(obj);
        nodes.set(key, { set: (_v, next) => only(next) });
        place(p, slot);
        continue;
      }
      const { node, shown } = field(key, p, fieldOf(obj, key), path, obj, required.has(key));
      nodes.set(key, node);
      const visibleWhen = p['x-ui']?.visibleWhen;
      const when = isObj(visibleWhen) || Array.isArray(visibleWhen) ? visibleWhen : null;
      if (when || opts.shows) conditional.push({ el: shown, key, path, s, when });
      place(p, shown);
    }
    // A map (`additionalProperties`): a field for each name the value has, called by that name.
    let setMap = null;
    if (isObj(s.additionalProperties) && !opts.several) {
      const holder = el('div', { class: 'sf-slot' });
      const item = deref(s.additionalProperties, root);
      const set = slots(holder, path, (key, v) => entrySchema(item, key, v), true);
      const others = (o) => Object.fromEntries(Object.entries(isObj(o) ? o : {}).filter(([k, v]) => v !== undefined && !Object.hasOwn(s.properties ?? {}, k)));
      setMap = (o) => set(others(o), o);
      setMap(obj);
      box.append(holder);
    }
    return {
      el: box,
      group: path.length > 0,
      fields: path.length === 0,
      set(next) {
        for (const [k, n] of nodes) n.set(fieldOf(next, k), next);
        setMap?.(next);
      },
    };
  };

  /**
   * Lists (`type: array`), in the most compact form their items allow:
   *  - table: items are records of 2–6 plain fields (text, number, select, checkbox, color), or of more where the item
   *    says `x-ui.table: true` (its columns are narrower) — one header row of labels, one row of controls per item (EQ bands, cue points);
   *  - folded: other records — one summary line per item ("Name · Field value · …"); a click opens its form,
   *    one item at a time (a new item opens);
   *  - inline: plain values (strings, numbers) — the control itself is the row.
   * A table with `x-ui.all: true` begins with a row that sets a field of all items, or of the picked ones (`opts.picked`).
   * Every row has a drag grip (Alt+↑/↓ from the keyboard, public/reorder.js) and a remove button; edits act on
   * the form's live value, so a reorder after an edit keeps the edit.
   */
  const TABLE_KINDS = new Set(['text', 'number', 'select', 'checkbox', 'color']);
  const SUMMARY_KEYS = ['name', 'title', 'label', 'id', 'address', 'type', 'kind'];
  const NARROW = { checkbox: '30px', color: '30px', number: 'minmax(34px, 1fr)', select: 'minmax(58px, 1.4fr)', text: 'minmax(60px, 2fr)' };
  const COLUMN = { checkbox: '50px', color: '46px', number: 'minmax(52px, 1fr)', select: 'minmax(70px, 1.2fr)', text: 'minmax(80px, 2fr)' };
  /** A field a widget draws has a place in the row when the widget says how wide it is (`widget.column`, a grid track). */
  const widgetOf = (p) => widgets[p['x-ui']?.widget];
  const tableColumns = (item, path) => {
    if (!(item?.type === 'object' || (!item?.type && item?.properties))) return null;
    if (item['x-ui']?.widget && widgets[item['x-ui'].widget]) return null; // the panel draws each item: fold them
    const fields = Object.entries(item.properties ?? {}).filter(([key, raw]) => !hide?.(key, [...path, 0, key], deref(raw, root)));
    const many = fields.length > 6;
    const cols = fields.map(([key, raw]) => {
      const own = deref(raw, root);
      const unit = many && !/^m?s$/.test(unitOf(own, t) ?? '') ? unitOf(own, t) : null; // no room for it in the cells: the head's hint has it
      const p = unit ? { ...own, 'x-ui': { ...own['x-ui'], unit: '' } } : own;
      return { key, p, unit, kind: fieldKind(p), track: widgetOf(p) ? widgetOf(p).column : (many ? NARROW : COLUMN)[fieldKind(p)] };
    });
    if (cols.length < 2 || (cols.length > 6 && item['x-ui']?.table !== true)) return null;
    if (cols.some((c) => !TABLE_KINDS.has(c.kind) || !c.track)) return null;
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
    const isRO = fixed(s);
    const itemSchema = deref(s.items ?? {}, root);
    const cols = tableColumns(itemSchema, path);
    const isRecord = !cols && (itemSchema?.type === 'object' || (!itemSchema?.type && !!itemSchema?.properties));
    const expanded = isRecord && s['x-ui']?.expanded === true; // every item's form open in its row (x-ui.expanded)
    const mode = cols ? 'table' : isRecord && !expanded ? 'folded' : 'inline';
    const template = cols ? ['14px', ...cols.map((c) => c.track), '22px'].join(' ') : '';
    const wrap = el('div', { class: `sf-rep-wrap sf-rep-${mode}${cols?.length > 6 ? ' wide' : ''}` });
    const head = cols
      ? el(
          'div',
          { class: 'sf-tbl-h', style: `grid-template-columns:${template}` },
          el('span'),
          cols.map((c) => {
            const label = shortFieldLabel(c.p, c.key, t);
            return el('span', { class: `sf-tbl-label sf-tbl-${c.kind}`, title: `${fieldInfo(c.p, c.key, t) || label}${c.unit ? ` (${c.unit})` : ''}` }, label);
          }),
          el('span'),
        )
      : null;
    const rows = el('div', { class: 'sf-rep' });
    const add = el('button', { class: 'sf-add sc-btn sc-btn-xs', type: 'button' }, iconEl('plus', { size: 10 }), ` ${t ? t('schema.add') : 'Add'}`);
    const allBox = cols && s['x-ui']?.all === true ? el('div', { class: 'sf-tbl-all' }) : null;
    wrap.append(...[head, allBox, rows, add].filter(Boolean));
    let arr = Array.isArray(v) ? v : [];
    let nodes = [];
    let open = -1; // the folded item whose form is shown
    /** The list as the form holds it now (edits inside items included), not as it was built. */
    const live = () => {
      let o = current;
      for (const k of path) o = o?.[k];
      return Array.isArray(o) ? o : arr;
    };
    // ── the row for all items, and what is picked ──
    const picked = () => (opts.picked?.(path) ?? []).filter((i) => i < live().length);
    let all = null; // [{ key, node }]
    let allName = null;
    const buildAll = () => {
      if (!allBox) return;
      allBox.replaceChildren();
      all = null;
      if (arr.length < 2 || isRO) return;
      all = [];
      const setAll = (x) => (value) => {
        const at = new Set(picked());
        emit(path, live().map((item, i) => (at.size < 2 || at.has(i) ? applyAtPath(item, [cols[x].key], value) : item)));
        const now = live();
        nodes.forEach((n, i) => n.setCell(now[i], x));
      };
      allName = el('b', { class: 'sf-tbl-name' });
      let named = false;
      const cells = cols.map((c, x) => {
        if (c.p['x-ui']?.own === true || widgetOf(c.p)) return named ? el('span') : ((named = true), allName);
        const node = buildScalar(c.p, null, [...path, 'all', c.key], setAll(x));
        all.push({ key: c.key, node });
        return el('div', { class: `sf-cell sf-cell-${c.kind}`, title: shortFieldLabel(c.p, c.key, t) }, node.el);
      });
      allBox.append(el('div', { class: 'sf-tbl-row', style: `grid-template-columns:${template}` }, el('span', { class: 'sf-grip-gap' }), cells, el('span')));
    };
    let marked = '';
    const paintAll = () => {
      const at = picked();
      if (all) {
        const list = live();
        const items = at.length > 1 ? at.map((i) => list[i]) : list;
        allName.textContent = at.length > 1 ? (t ? t('schema.picked', { n: at.length }) : `${at.length} picked`) : t ? t('schema.all') : 'All';
        for (const { key, node } of all) node.set(several(items.map((x) => x?.[key])));
      }
      if (!opts.picked) return;
      const on = new Set(at);
      nodes.forEach(({ row }, i) => row.classList.toggle('picked', on.has(i)));
      // What is picked elsewhere comes into view; a row that is being edited stays where it is.
      if (marked !== (marked = at.join()) && at.length && !wrap.contains(document.activeElement)) requestAnimationFrame(() => nodes[at[0]]?.row.scrollIntoView({ block: 'nearest', inline: 'nearest' })); // the form may not be on the page yet
    };
    if (allBox || (cols && opts.picked)) allRows.push(paintAll);
    // ── a column that holds each of its options once ──
    const unique = cols?.findIndex((c) => c.kind === 'select' && c.p['x-ui']?.unique === true) ?? -1;
    const takenOf = (list) => list.map((item) => String(item?.[cols[unique].key]));
    let taken = ''; // what the selects were painted for
    const paintTaken = () => {
      const now = takenOf(live());
      if (taken === (taken = now.join('\n'))) return;
      const all = new Set(now);
      nodes.forEach((n, i) => [...n.cells[unique].el.options].forEach((o) => !o.hidden && (o.disabled = all.has(o.value) && o.value !== now[i])));
    };
    if (unique >= 0) allRows.push(paintTaken);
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
          const cells = cols.map((c) => buildNode(c.p, item?.[c.key], [...path, i, c.key], item));
          const row = el(
            'div',
            { class: 'sf-rep-row sf-tbl-row', style: `grid-template-columns:${template}` },
            grip,
            cells.map((n, x) => el('div', { class: `sf-cell sf-cell-${cols[x].kind}`, title: shortFieldLabel(cols[x].p, cols[x].key, t) }, n.el)),
            del,
          );
          if (opts.onPick) {
            const enter = () => ((now) => (now.length !== 1 || now[0] !== i) && opts.onPick(path, i))(picked());
            row.addEventListener('focusin', enter);
            row.addEventListener('pointerdown', (e) => !e.target.closest('.sf-del, .sf-grip') && enter()); // Safari does not focus a button that is clicked
          }
          const setCell = (val, x) => cells[x].set(val?.[cols[x].key], val);
          return { row, cells, setCell, set: (val) => cells.forEach((_, x) => setCell(val, x)) };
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
      taken = '';
      rows.replaceChildren(...nodes.map((n) => n.row));
      add.hidden = isRO || (typeof s.maxItems === 'number' && arr.length >= s.maxItems);
      rows.hidden = !arr.length;
      if (head) head.hidden = !arr.length;
      buildAll();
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
      // The first control of the new item gets the focus; not the one that was just picked in the menu.
      const first = rows.children[list.length];
      const at = (unique >= 0 && first?.querySelectorAll('.sf-cell')[unique ? 0 : 1]) || first?.querySelector('.sf-fold-body') || first;
      at?.querySelector('.sf-slider, input, select, textarea, button:not(.sf-grip)')?.focus();
    };
    const insertNew = (picked = null) => {
      const item = emptyValue(itemSchema, root);
      const made = picked ? { ...item, ...picked } : item;
      const filled = opts.newItem ? opts.newItem(path, made, { schema: itemSchema, list: live() }) : made;
      if (filled != null) insert([filled]);
    };
    const uniqueMenu = async (options, event) => {
      const { openMenu } = await import('./ui-kit.js');
      const there = new Set(takenOf(live()));
      const free = options.filter((o) => !there.has(String(o.value)));
      const items = free.map((o) => ({ label: o.label, onClick: () => insertNew({ [cols[unique].key]: o.value }) }));
      openMenu(add, items.length ? items : [{ label: t ? t('schema.allHere') : 'Everything is already here', disabled: true }], { fromKeyboard: event.detail === 0, search: free.length > 12 });
    };
    add.onclick = (event) => {
      if (opts.addItem?.(path, { anchor: add, insert, schema: itemSchema, event })) return; // the consumer's own Add (a menu)
      const options = unique >= 0 ? optionsOf(cols[unique].p, t) : [];
      if (options.length) uniqueMenu(options, event);
      else insertNew();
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

  const buildNode = (schemaIn, v, path, record = null) => {
    const s = deref(schemaIn, root);
    const widget = s?.['x-ui']?.widget;
    if (widget && widgets[widget]) return buildWidget(widget, s, v, path, record);
    // An object that may also be null or a short form (a command's argument): its fields, unless it holds the short form.
    const mayBeObject = Array.isArray(s?.type) && s.type.includes('object') && s.properties && (v == null || isObj(v));
    if (s?.type === 'object' || (!s?.type && s?.properties) || mayBeObject) return buildObject(s, v, path);
    if (s?.type === 'array' || s?.items) return buildArray(s, v, path);
    return buildScalar(s ?? {}, v, path);
  };

  // An object is drawn with its empty fields; a single value that is not set stays unset (a level shows "—", not 0).
  const single = () => isObj(root) && !root.properties && !root.items && !['object', 'array'].includes(root.type) && !Object.hasOwn(root, 'default');
  const drawn = (v) => v ?? (single() ? null : emptyValue(root, root));
  const errorsOf = (v) => (v == null ? [] : valuesOf(v).flatMap((x) => validator.validate(x)));
  rootNode = buildNode(root, drawn(current), []);
  // A titled scalar or widget root is one labelled row; a record's fields are the form itself (its title is the
  // host's heading), so they never sit in a row whose label column would take a third of the width.
  form.append(rootNode.group || rootNode.repeater || rootNode.fields || !(root?.titleKey || root?.title) ? rootNode.el : row(opts.name ?? 'value', deref(root, root), rootNode, [], false));
  showErrors(errorsOf(drawn(current)));
  refreshVisibility();
  const refresh = () => allRows.forEach((paint) => paint());
  refresh();

  return {
    el: form,
    showErrors,
    refresh,
    set(next) {
      current = next;
      const concrete = drawn(next);
      rootNode.set(concrete);
      validator.clear(); // an external value may have been mutated in place
      showErrors(errorsOf(concrete));
      refreshVisibility();
      refresh();
    },
  };
}
