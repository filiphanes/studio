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
 *   filePicker(anchor, (url) => …)              the menu handler for the `filePicker` option above
 *
 * The inspector field row (fieldRow) is one implementation of the label + control + trailing grammar; with a
 * `link` option it also renders the live-link chrome shared by link-capable inspectors: a ⇠ badge naming the
 * KV key that feeds the field (linkString/matchLink/describeLink over the declared values of schemas.js
 * `linkTargets`), the link menu (linkMenuItems: the suggestions, "Other KV key…", Unlink), and the manual
 * control locked while the field is linked. Link strings are "<key>" or "<key>#<path>"; the kit only renders
 * and copies them — parsing and validation belong to the extension whose link parameters carry them.
 *
 * A whole record is one form: nested objects become field groups, arrays become repeaters, and `x-ui.widget`
 * names a control the panel supplies (unknown widgets fall back to the schema type). A text field whose schema
 * names a search endpoint (`"x-ui": { "suggest": "<ext>.<op>" }`) autocompletes from it when the consumer passes
 * `suggest(endpoint, query)` → Promise<[{ value, label?, hint?, title? }]> (`suggestFrom(ctx)` builds one): the
 * owner of the value answers, so no consumer knows what a song or a file is. Validation is soft: the
 * form displays `schema.*` messages and blocks only writes that break type/range/enum/pattern rules.
 *
 * `onChange(key, value)` (schemaEditor) and `onChange(segments, value)` (recordForm) fire on every change;
 * debounce upstream, like the panels do. The sf-* classes are styled in public/styles.css.
 */
import { BLOCKING_RULES, applyAtPath, createValidator, deref, emptyValue, isReadOnly, pathKey, pathStarts } from './schema-registry.js';
import { iconEl } from './icons.js';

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
const optionsOf = (p, t = null) => {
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

/** One schema property as an editable control. Returns { el, set(value), id }. */
export function schemaEditor(key, p = {}, value, { onChange, idPrefix = 'sf', filePicker = null, browseTitle = 'Browse', placeholder = '', t = null, disabled = false, suggest = null } = {}) {
  const cls = { input: 'sc-input', color: 'sc-input color', inline: 'sf-inline', mini: 'sf-mini sc-btn sc-btn-xs' };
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
    node = el('input', { id, type: 'checkbox', class: 'sf-check', style: 'justify-self:start; margin:0', onchange: (e) => emit(p.type === 'string' ? String(e.target.checked) : e.target.checked) });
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
    node = el('input', { id, class: cls.input, spellcheck: false, placeholder: placeholder || null, oninput: (e) => emit(e.target.value) });
    set = (v) => document.activeElement !== node && (node.value = v ?? '');
    const endpoint = p['x-ui']?.suggest;
    if (typeof endpoint === 'string' && endpoint && typeof suggest === 'function' && !disabled && !isReadOnly(p)) {
      // Lazily, like the menus below: schema-form is imported by Node tests too, where ui-kit cannot resolve.
      const input = node;
      import('./ui-kit.js').then(({ autocomplete }) => autocomplete(input, (q) => suggest(endpoint, q), { onPick: (it) => emit(it.value) }));
    }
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
 * `{ q, limit }` → `{ items: [{ value, label?, hint?, title? }] }`. `request` is a panel's `ctx.bus.request`;
 * `labels` are the texts for an empty answer and an unreachable owner.
 */
export function suggestFrom(request, { limit = 12, delay = 180, labels = {} } = {}) {
  let timer = 0;
  let seq = 0;
  return (endpoint, q) =>
    new Promise((resolve) => {
      const text = String(q ?? '').trim();
      clearTimeout(timer);
      if (!text) return resolve([]);
      const me = ++seq;
      timer = setTimeout(async () => {
        try {
          const r = await request(endpoint, { q: text, limit });
          if (me !== seq) return;
          const items = Array.isArray(r?.items) ? r.items.filter((it) => it && it.value != null) : [];
          resolve(items.length ? items : [{ label: r?.note ?? labels.none ?? '—', disabled: true }]);
        } catch {
          if (me === seq) resolve([{ label: labels.down ?? '—', disabled: true }]);
        }
      }, delay);
    });
}

/**
 * The file menu behind a schema `file` field: `(anchor, onPick)` opens a popover listing the media folder
 * with an upload item; a picked or uploaded file calls `onPick(url)`. `files` is a `ctx.files`-style API
 * (public/files.js), scoped to the owner of the folder (`ctx.files.in(extId)` for another extension's schema).
 */
export function createFilePicker(files, { uploadLabel = 'Upload…', groupLabel = 'Media', onError = null } = {}) {
  return async (anchor, onPick) => {
    let items = [];
    try {
      items = (await files.list('media')).filter((f) => f.type === 'file');
    } catch {
      /* an empty folder and an unreachable backend both leave only the upload item */
    }
    const picker = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*,video/*,audio/*,application/pdf', hidden: true });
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
 * The link string of a value: "<key>" or "<key>#<path>". This is only how the kit renders and copies link
 * strings; the grammar itself (parsing and validation) is owned by the extension whose link parameters carry
 * it (ext/ograf/state.js) — keep the two shapes in sync.
 */
export const linkString = (key, path = '') => (path ? `${key}#${path}` : key);

/** A link string split for display: { key, path } (path '' = the whole value). Never a validation. */
const splitLink = (link) => {
  const at = String(link ?? '').indexOf('#');
  return at < 0 ? { key: String(link ?? ''), path: '' } : { key: String(link).slice(0, at), path: String(link).slice(at + 1) };
};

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
 *   t, prompt           labels and the "Other KV key…" dialog; validate/onError check what it returns
 */
export function linkMenuItems(link, { visibility = false } = {}) {
  const { get, set, targets = () => [], t = (k) => k, prompt, validate = () => true, onError = null } = link;
  const items = targets().flatMap((target) => {
    if (visibility) {
      if (!target.visibility) return []; // records without a visibility value (media) follow their own transport
      const str = linkString(target.liveKey, target.visibility);
      return [{ icon: 'dot', label: target.label, active: get() === str, onClick: () => set(str) }];
    }
    return [
      { group: target.label },
      ...target.fields.map((f) => {
        const str = linkString(target.liveKey, f.path);
        return { icon: 'arrowLeft', label: f.label ?? f.path, title: str, active: get() === str, onClick: () => set(str) };
      }),
    ];
  });
  const other = async () => {
    const ask = prompt ?? (await import('./ui-kit.js')).promptDialog;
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
  ];
}

/**
 * One inspector field row: the shared `sc-field` grammar (label, control cell, trailing cell) with the
 * per-field chrome an inspector adds — `actions` in the trailing cell (the address menu) and `link` (a ⇠
 * badge under the control naming the KV key that feeds the field, with the manual control locked while it
 * does). The label's title carries the full schema explanation and, for a required field, that requirement.
 * Returns { el, sync }; call sync() when the link changes. recordForm builds every row with this.
 */
export function fieldRow(key, p, node, { t = null, required = false, actions = null, error = null, link = null } = {}) {
  const id = node.id;
  const requiredText = required ? (t ? t('schema.required') : 'Required') : '';
  // Append the requirement to the full explanation; a field with no schema text still names itself.
  const help = [fieldInfo(p, key, t) || (requiredText ? shortFieldLabel(p, key, t) : ''), requiredText].filter(Boolean).join('\n');
  const labelEl = el(id ? 'label' : 'span', { class: 'sc-field-label', title: help || null, ...(id ? { for: id } : {}) }, el('b', {}, shortFieldLabel(p, key, t)));
  const cell = el('div', { class: 'sf-control sc-field-control' }, node.el);
  let sync = () => {};
  if (link) {
    const badge = el('button', { class: 'sf-link-badge', type: 'button', hidden: true });
    cell.append(badge);
    // Locked while linked: textual controls go read-only, the rest disabled — each keeps its own state.
    const controls = node.el.matches('input, textarea, select, button') ? [node.el] : [...node.el.querySelectorAll('input, textarea, select, button')];
    const base = controls.map((c) => ({ readOnly: c.readOnly, disabled: c.disabled }));
    badge.onclick = async (e) => {
      // schema-form is imported by Node tests too, where ui-kit's vanjs-core import cannot resolve.
      const { openMenu } = await import('./ui-kit.js');
      openMenu(badge, linkMenuItems(link), { fromKeyboard: e.detail === 0 });
    };
    sync = () => {
      const current = link.get();
      cell.classList.toggle('sf-linked', !!current);
      badge.hidden = !current;
      if (current) {
        badge.textContent = `⇠ ${describeLink(current, link.targets?.() ?? [])}`;
        badge.title = current;
      }
      controls.forEach((c, i) => {
        const textual = c.localName === 'textarea' || (c.localName === 'input' && !['checkbox', 'radio', 'color', 'file', 'range'].includes(c.type));
        if (textual) c.readOnly = !!current || base[i].readOnly;
        else c.disabled = !!current || base[i].disabled;
      });
    };
    sync();
  }
  if (error) cell.append(error);
  return { el: el('div', { class: 'sc-field' }, labelEl, cell, actions), sync };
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
    emitTo(path, v);
  };

  const fieldActions = opts.fieldActions ?? null;
  const row = (key, p, node, path, required) => {
    const errEl = el('div', { class: 'sf-err' });
    rowErrors.set(pathKey(path), errEl);
    return fieldRow(key, p, node, { t, required, error: errEl, actions: fieldActions ? fieldActions(key, path, node) : null }).el;
  };

  const buildScalar = (s, v, path) => {
    const key = path.length ? String(path[path.length - 1]) : 'value';
    const ed = schemaEditor(key, s, v, {
      onChange: (_k, next) => emit(path, next),
      idPrefix: `${idPrefix}-${pathId(path.slice(0, -1))}`,
      filePicker: opts.filePicker,
      browseTitle: opts.browseTitle,
      placeholder: opts.placeholder,
      t,
      disabled: isReadOnly(s),
      suggest: opts.suggest,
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
      readOnly: isReadOnly(s),
      emit: (next) => emit(path, next),
    });
    const node = w?.el ?? w;
    return { el: node, set: w?.set ?? (() => {}), id: w?.id ?? id, scalar: true };
  };

  const buildObject = (s, v, path) => {
    const obj = v != null && typeof v === 'object' && !Array.isArray(v) ? v : {};
    const box = el('div', { class: path.length ? 'sf-group' : 'sf-fields' });
    if (path.length && typeof path[path.length - 1] === 'string' && (s.titleKey || s.title)) {
      box.append(el('div', { class: 'sf-group-h', title: fieldInfo(s, path[path.length - 1], t) || null }, el('b', {}, shortFieldLabel(s, path[path.length - 1], t))));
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
      box.append(node.group ? node.el : row(key, p, node, [...path, key], required.has(key)));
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
    const isRO = isReadOnly(s);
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
  form.append(rootNode.group || rootNode.repeater || !(root?.titleKey || root?.title) ? rootNode.el : row('value', deref(root, root), rootNode, [], false));
  showErrors(validator.validate(current ?? emptyValue(root, root)));

  return {
    el: form,
    showErrors,
    set(next) {
      current = next;
      const concrete = next ?? emptyValue(root, root);
      rootNode.set(concrete);
      validator.clear(); // an external value may have been mutated in place
      showErrors(validator.validate(concrete));
    },
  };
}
