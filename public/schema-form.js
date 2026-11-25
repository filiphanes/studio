/**
 * Schema-driven form fields, shared by every panel that edits a record described by a JSON-schema-ish
 * `properties` map — OGraf GDD types, SPX `v_procue` field types, plain JSON-schema types and the
 * extension `schemas` entries (public/schema-registry.js). Import-mapped as `@studio/schema-form`;
 * plain DOM, no framework dependency.
 *
 *   import { CSS, fieldInfo, infoIcon, schemaEditor, shortFieldLabel, recordForm } from '@studio/schema-form';
 *   ctx.presenter.injectCss('schema-form', CSS);
 *   const ed = schemaEditor(key, p, value, { onChange, idPrefix, classes, filePicker, browseTitle });
 *   ed.el         the control (a wrapper div for the color and file kinds)
 *   ed.set(v)     refresh the value from outside — never fights the control the user is typing into
 *   ed.id         the input id, for label[for]
 *   shortFieldLabel(p, key, t) / fieldInfo(p, key, t) / infoIcon(p, key, t)  the label + hover explanation
 *
 *   const form = recordForm(schema, value, { t, onChange, widgets, idPrefix, classes, filePicker });
 *   form.el / form.set(value) / form.showErrors(errors)
 *   onChange(segments, value)     segments is a path: [] for the root, ['channels', 0, 'name'] inside arrays
 *
 * A whole record is one form: nested objects become field groups, arrays become repeaters, and `x-ui.widget`
 * names a control the panel supplies (unknown widgets fall back to the schema type). Validation is soft: the
 * form displays `schema.*` messages and blocks only writes that break type/range/enum/pattern rules.
 *
 * `onChange(key, value)` (schemaEditor) and `onChange(segments, value)` (recordForm) fire on every change;
 * debounce upstream, like the panels do. Class names default to sf-* and are styled by the exported CSS;
 * pass `classes` to reuse a panel's own look (the OGraf Inspector passes its og-* classes instead).
 */
import { BLOCKING_RULES, applyAtPath, deref, emptyValue, isReadOnly, pathKey, pathStarts, validate } from './schema-registry.js';
import { iconEl } from './icons.js';

export const VERSION = '1.1.0';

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

/** Enum options: SPX items first, then GDD labels, then `x-ui.labels` (locale keys) over plain enum values. */
export const optionsOf = (p, t = null) => {
  if (Array.isArray(p.v_procue?.items)) return p.v_procue.items.map((i) => ({ value: i.value, label: i.text ?? String(i.value) }));
  const gddLabels = p.gddOptions?.labels ?? {};
  const uiLabels = p['x-ui']?.labels ?? {};
  return (p.enum ?? []).map((v) => {
    let label = gddLabels[v];
    if (label == null && uiLabels[v] != null) {
      const translated = t?.(uiLabels[v]);
      label = translated && translated !== uiLabels[v] ? translated : String(v);
    }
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
 * sentence ("Loop back to the first headline" + key "loop" → "Loop"). The full explanation stays in
 * `fieldInfo()` behind the ⓘ.
 */
export function shortFieldLabel(p, key, t = null) {
  const title = String(titleOf(p, t) ?? '').trim();
  const first = capitalize(words(title.split(/\s*[—–]\s*|\s+-\s+|\s*\(|\s*:|\n/)[0]));
  if (first && first.length <= 24) return first;
  const fromKey = capitalize(words(key));
  return fromKey || first || String(key ?? '');
}

/** The full explanation for the ⓘ: the schema title plus its description when that adds anything. */
export function fieldInfo(p, key, t = null) {
  const fullTitle = String(titleOf(p, t) ?? '').trim();
  const description = String(descriptionOf(p, t) ?? '').trim();
  const sameAsShort = words(fullTitle).toLowerCase() === words(shortFieldLabel(p, key, t)).toLowerCase();
  if (!fullTitle) return description;
  if (sameAsShort) return description; // a short schema title needs the ⓘ only for its description
  return description && !fullTitle.includes(description) ? `${fullTitle} — ${description}` : fullTitle;
}

/** The hover explanation as a small ⓘ next to a short field name (native tooltip, no tab stop). */
export function infoIcon(p, key, t = null) {
  const short = shortFieldLabel(p, key, t);
  const info = fieldInfo(p, key, t);
  if (!info || info === short) return null;
  const icon = document.createElement('span');
  icon.className = 'sf-info';
  icon.title = info;
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = 'i';
  return icon;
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

/** One schema property as an editable control. Returns { el, set(value), id }. */
export function schemaEditor(key, p = {}, value, { onChange, idPrefix = 'sf', classes = {}, filePicker = null, browseTitle = 'Browse', placeholder = '', t = null, disabled = false } = {}) {
  const cls = { input: 'sf-in', color: 'sf-in color', inline: 'sf-inline', mini: 'sf-mini sc-btn sc-btn-xs', ...classes };
  // ids keep dots and dashes (valid in HTML ids, as the old inline ids did); only whitespace is unsafe
  const id = `${idPrefix}-${String(key).replace(/\s+/g, '_')}`;
  const emit = (v) => onChange?.(key, v);
  const kind = fieldKind(p);
  let node;
  let set;

  if (kind === 'select') {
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
    node = el('input', { id, type: 'checkbox', style: 'justify-self:start; align-self:center; margin:0', onchange: (e) => emit(p.type === 'string' ? String(e.target.checked) : e.target.checked) });
    set = (v) => (node.checked = v === true || v === 'true' || v === 1 || v === '1');
  } else if (kind === 'color') {
    const text = el('input', { class: cls.input, spellcheck: false, oninput: (e) => emit(e.target.value) });
    const pick = el('input', { type: 'color', class: cls.color, oninput: (e) => ((text.value = e.target.value), emit(e.target.value)) });
    node = el('div', { class: cls.inline }, pick, text);
    text.id = id;
    set = (v) => {
      if (document.activeElement !== text) text.value = v ?? '';
      if (/^#[0-9a-f]{6}/i.test(v ?? '')) pick.value = v.slice(0, 7);
    };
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
    const text = el('input', { id, class: cls.input, spellcheck: false, placeholder, oninput: (e) => emit(e.target.value) });
    node = el('div', { class: cls.inline }, text, filePicker ? el('button', { class: cls.mini, title: browseTitle, onclick: (e) => filePicker(e.currentTarget, (url) => ((text.value = url), emit(url))) }, iconEl('folder', { size: 11 })) : null);
    set = (v) => document.activeElement !== text && (text.value = v ?? '');
  } else {
    node = el('input', { id, class: cls.input, spellcheck: false, oninput: (e) => emit(e.target.value) });
    set = (v) => document.activeElement !== node && (node.value = v ?? '');
  }
  set(value);
  if (disabled || isReadOnly(p)) {
    const controls = node.matches('input, select, textarea, button') ? [node] : [...node.querySelectorAll('input, select, textarea, button')];
    for (const c of controls) c.disabled = true;
    node.setAttribute('aria-readonly', 'true');
  }
  return { el: node, set, id };
}

// ───────────────────────── whole-record forms ─────────────────────────

const valueText = (v, p, t) => {
  if (v == null) return '';
  if (Array.isArray(p?.enum)) {
    const o = optionsOf(p, t).find((x) => String(x.value) === String(v));
    if (o) return o.label;
  }
  if (typeof v === 'object') {
    try {
      return JSON.stringify(v);
    } catch {
      return '…';
    }
  }
  return String(v);
};

const pathId = (path) => (path.length ? path.map((p) => String(p).replace(/[^a-zA-Z0-9_-]+/g, '_')).join('-') : 'root');

/**
 * A whole value as a form. `schema` is one entry from an extension's `schemas`; `t` is scoped to the
 * schema's owner (so `titleKey`/`descriptionKey` resolve there), and `widgets` supplies named controls.
 * Returns { el, set(value), showErrors(errors) }.
 */
export function recordForm(schema, value, opts = {}) {
  const root = schema;
  const t = opts.t ?? null;
  const classes = opts.classes ?? {};
  const idPrefix = opts.idPrefix ?? 'sf';
  const widgets = opts.widgets ?? {};
  const emitTo = opts.onChange ?? (() => {});
  const readOnly = !!opts.readOnly;
  const form = el('div', { class: `sf-form${classes.form ? ` ${classes.form}` : ''}` });
  const rootError = el('div', { class: 'sf-err', role: 'status' });
  const rowErrors = new Map();
  form.append(rootError);

  let current = value;
  let rootNode = null;

  const showErrors = (errors) => {
    rootError.textContent = '';
    for (const e of rowErrors.values()) e.textContent = '';
    for (const err of errors) {
      const holder = rowErrors.get(pathKey(err.path));
      const msg = t ? t(`schema.${err.rule}`, err.params) : err.rule;
      if (holder) {
        if (!holder.textContent) holder.textContent = msg;
      } else if (!rootError.textContent) {
        rootError.textContent = msg;
      }
    }
  };

  const emit = (path, v) => {
    const next = applyAtPath(current, path, v);
    const errors = validate(next, root);
    showErrors(errors);
    // A wrong type/range/pattern would corrupt the record for its consumers; required and length
    // warnings are shown but do not stop an edit mid-way (typing, clearing a field to replace it).
    if (errors.some((e) => BLOCKING_RULES.has(e.rule) && pathStarts(e.path, path))) return;
    current = next;
    emitTo(path, v);
  };

  const fieldRow = (key, p, node, path, required) => {
    const labelText = shortFieldLabel(p, key, t);
    const id = node.id;
    const labelEl = el(id ? 'label' : 'span', { class: 'sf-label sc-field-label', ...(id ? { for: id } : {}) }, el('b', {}, labelText), infoIcon(p, key, t));
    const errEl = el('div', { class: 'sf-err' });
    rowErrors.set(pathKey(path), errEl);
    return el('div', { class: `sf-field sc-field${required ? ' sf-required' : ''}` }, labelEl, el('div', { class: 'sf-control sc-field-control' }, node.el, errEl));
  };

  const buildScalar = (s, v, path) => {
    const key = path.length ? String(path[path.length - 1]) : 'value';
    const ed = schemaEditor(key, s, v, {
      onChange: (_k, next) => emit(path, next),
      idPrefix: `${idPrefix}-${pathId(path.slice(0, -1))}`,
      classes,
      filePicker: opts.filePicker,
      browseTitle: opts.browseTitle,
      placeholder: opts.placeholder,
      t,
      disabled: readOnly || isReadOnly(s),
    });
    return { el: ed.el, set: ed.set, id: ed.id, scalar: true };
  };

  const buildWidget = (name, s, v, path) => {
    const id = `${idPrefix}-${pathId(path)}`;
    const w = widgets[name]({
      schema: s,
      value: v,
      path,
      id,
      t,
      readOnly: readOnly || isReadOnly(s),
      emit: (next) => emit(path, next),
    });
    const node = w?.el ?? w;
    return { el: node, set: w?.set ?? (() => {}), id: w?.id ?? id, scalar: true };
  };

  const buildObject = (s, v, path) => {
    const obj = v != null && typeof v === 'object' && !Array.isArray(v) ? v : {};
    const box = el('div', { class: path.length ? 'sf-group' : 'sf-fields' });
    if (path.length && typeof path[path.length - 1] === 'string' && (s.titleKey || s.title)) {
      box.append(el('div', { class: 'sf-group-h' }, el('b', {}, shortFieldLabel(s, path[path.length - 1], t)), infoIcon(s, path[path.length - 1], t)));
    }
    const required = new Set(Array.isArray(s.required) ? s.required : []);
    const props = Object.entries(s.properties ?? {});
    const order = new Map(props.map(([k], i) => [k, Number(props[i][1]?.['x-ui']?.order ?? 0) * 1000 + i]));
    props.sort(([a], [b]) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    const nodes = new Map();
    for (const [key, raw] of props) {
      const p = deref(raw, root);
      const node = buildNode(p, obj[key], [...path, key]);
      nodes.set(key, node);
      box.append(node.group ? node.el : fieldRow(key, p, node, [...path, key], required.has(key)));
    }
    return {
      el: box,
      group: path.length > 0,
      set(next) {
        const o = next != null && typeof next === 'object' && !Array.isArray(next) ? next : {};
        for (const [k, n] of nodes) n.set(o[k]);
      },
    };
  };

  const buildArray = (s, v, path) => {
    const isRO = readOnly || isReadOnly(s);
    const itemSchema = deref(s.items ?? {}, root);
    const wrap = el('div', { class: 'sf-rep-wrap' });
    const rows = el('div', { class: 'sf-rep' });
    const add = el('button', { class: 'sf-add sc-btn sc-btn-xs', type: 'button' }, iconEl('plus', { size: 10 }), ` ${t ? t('schema.add') : 'Add'}`);
    wrap.append(rows, add);
    let arr = Array.isArray(v) ? v : [];
    let nodes = [];

    const buildRows = (next) => {
      arr = Array.isArray(next) ? next : [];
      nodes = arr.map((item, i) => {
        const node = buildNode(itemSchema, item, [...path, i]);
        const acts = isRO
          ? null
          : el(
              'div',
              { class: 'sf-rep-acts' },
              el('button', { class: 'sf-mini sc-btn sc-btn-xs', type: 'button', title: t ? t('schema.up') : 'Up', 'aria-label': t ? t('schema.up') : 'Up', disabled: i === 0, onclick: () => move(i, -1) }, iconEl('arrowUp', { size: 10 })),
              el('button', { class: 'sf-mini sc-btn sc-btn-xs', type: 'button', title: t ? t('schema.down') : 'Down', 'aria-label': t ? t('schema.down') : 'Down', disabled: i === arr.length - 1, onclick: () => move(i, 1) }, iconEl('arrowDown', { size: 10 })),
              el('button', { class: 'sf-mini sc-btn sc-btn-xs', type: 'button', title: t ? t('schema.remove') : 'Remove', 'aria-label': t ? t('schema.remove') : 'Remove', onclick: () => remove(i) }, iconEl('close', { size: 10 })),
            );
        const row = el('div', { class: `sf-rep-row${node.group ? ' sf-rep-group' : ''}` }, el('div', { class: 'sf-rep-body' }, node.el), acts);
        return { row, set: node.set };
      });
      rows.replaceChildren(...nodes.map((n) => n.row));
      add.hidden = isRO || (typeof s.maxItems === 'number' && arr.length >= s.maxItems);
      rows.hidden = !arr.length;
    };
    const commit = (next) => {
      buildRows(next);
      emit(path, next);
    };
    const move = (i, d) => {
      const j = i + d;
      if (j < 0 || j >= arr.length) return;
      const next = arr.slice();
      const [x] = next.splice(i, 1);
      next.splice(j, 0, x);
      commit(next);
    };
    const remove = (i) => commit(arr.filter((_, x) => x !== i));
    add.onclick = () => {
      const next = [...arr, emptyValue(itemSchema, root)];
      commit(next);
      const first = rows.lastElementChild?.querySelector('input, select, textarea, button');
      first?.focus();
    };
    buildRows(arr);
    return {
      el: wrap,
      repeater: true,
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
    if (s?.type === 'object' || (!s?.type && s?.properties)) return buildObject(s, v, path);
    if (s?.type === 'array' || s?.items) return buildArray(s, v, path);
    return buildScalar(s ?? {}, v, path);
  };

  rootNode = buildNode(root, current ?? emptyValue(root, root), []);
  form.append(rootNode.group || rootNode.repeater || !(root?.titleKey || root?.title) ? rootNode.el : fieldRow('value', deref(root, root), rootNode, [], false));
  showErrors(validate(current ?? emptyValue(root, root), root));

  return {
    el: form,
    showErrors,
    set(next) {
      current = next;
      const concrete = next ?? emptyValue(root, root);
      rootNode.set(concrete);
      showErrors(validate(concrete, root));
    },
  };
}

/** Styles for the default sf-* class names (the OGraf Inspector passes its og-* classes instead). */
export const CSS = `
.sf-in { box-sizing:border-box; width:100%; height:24px; padding:2px 5px; border-radius:0; border:1px solid var(--border); background:var(--bg-deep); color:var(--text); font:12.5px var(--sans); }
.sf-in:focus { outline:none; border-color:var(--accent); }
.sf-in:disabled { opacity:.6; cursor:default; }
textarea.sf-in { height:auto; min-height:52px; resize:vertical; font-family:var(--sans); }
.sf-in.color { padding:0 2px; width:40px; }
.sf-inline { display:flex; gap:1px; align-items:stretch; }
.sf-control .sf-mini { min-height:24px; padding:0 8px; }
.sf-mini:disabled { opacity:.3; cursor:default; }
.sf-mini .sc-ico { width:11px; height:11px; }
.sf-info { flex:none; display:inline-flex; align-items:center; justify-content:center; width:12px; height:12px; border-radius:0;
  border:1px solid var(--border-strong); color:var(--text-faint); font:600 9.5px/1 var(--sans); font-style:normal; cursor:help; user-select:none; }
.sf-info:hover { color:var(--text); border-color:var(--accent); }
/* whole-record forms: one row grammar, label right-aligned against the control column */
.sf-form { display:flex; flex-direction:column; gap:0; min-width:0; }
.sf-fields { display:flex; flex-direction:column; gap:0; min-width:0; }
.sf-field { display:grid; grid-template-columns:clamp(64px, 30%, 148px) minmax(0,1fr); }
.sf-field > .sf-label { min-width:0; }
.sf-field > .sf-label b { font-weight:600; color:var(--text); }
.sf-field.sf-required > .sf-label b::after { content:' *'; color:var(--warn); }
.sf-control { display:flex; flex-direction:column; gap:0; min-width:0; }
.sf-control > input[type='checkbox'] { align-self:flex-start; margin:0; }
.sf-group { display:flex; flex-direction:column; gap:0; padding-left:7px; border-left:1px solid var(--border); min-width:0; }
.sf-group-h { display:flex; align-items:center; gap:4px; margin-bottom:2px; font-size:12px; color:var(--text-dim); }
.sf-group-h b { font-weight:600; color:var(--text); }
.sf-rep-wrap { display:flex; flex-direction:column; gap:0; min-width:0; }
.sf-rep { display:flex; flex-direction:column; gap:0; min-width:0; }
.sf-rep-row { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:0; align-items:start; padding:3px 4px; border:1px solid var(--border); border-radius:0; background:color-mix(in srgb, var(--panel) 55%, transparent); min-width:0; }
.sf-rep-body { min-width:0; }
.sf-rep-acts { display:flex; align-items:center; gap:1px; }
.sf-add { align-self:flex-start; font:11.5px var(--sans); color:var(--text-dim); }
.sf-add:hover, .sf-add:focus-visible { color:var(--text); background:var(--border); }
.sf-add .sc-ico { width:10px; height:10px; }
.sf-err { font-size:11px; color:var(--err); }
.sf-err:empty { display:none; }
@container (max-width: 340px) {
  .sf-field { grid-template-columns:1fr; gap:0; }
  .sf-field > .sf-label { justify-content:flex-start; padding-right:0; text-align:left; }
}
`;
