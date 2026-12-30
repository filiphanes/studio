/**
 * JSON Schema subset for studio values: resolution, matching and soft validation. Pure ES module (no bus,
 * no DOM), shared by the browser and the tests. Supports type, enum, const, default, numeric/length bounds,
 * pattern, items, required, properties, additionalProperties and local `$defs`/`$ref`; `x-ui` carries hints.
 * `coerce` is the owner-side check; `validate` only reports. `createValidator` memoizes `validate` for a form
 * that re-checks a whole record after every keystroke.
 * Manifest ownership and the property/command/event vocabulary: docs/extensions.md "The extension model".
 */
import { isValidKey, matchKey } from './keyexpr.js';
import { clone, isObj } from './util.js';

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** Coercion errors in a few words: "path.to.field: rule, other: rule" (`fallback` names the root). */
export const errorsText = (errors, fallback = 'value') => (errors ?? []).map((e) => `${e.path.join('.') || fallback}: ${e.rule}`).join(', ');

const matchesType = (v, t) => {
  if (t === 'number') return typeof v === 'number' && Number.isFinite(v);
  if (t === 'integer') return typeof v === 'number' && Number.isInteger(v);
  if (t === 'null') return v === null;
  if (t === 'array') return Array.isArray(v);
  if (t === 'object') return isObj(v);
  return typeof v === t;
};

/** The extension a schema belongs to: `<id>/…`, `config/<id>/…`, `channel/<id>/…`, or `playback/<id>/…` (playback.js playbackProperties). */
const ownsKey = (id, pattern) =>
  pattern.startsWith(`${id}/`) || pattern.startsWith(`config/${id}/`) || pattern === `config/${id}` || pattern.startsWith(`channel/${id}/`) || pattern.startsWith(`playback/${id}/`);

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * Catalog keys a property may leave out, derived from where it is declared: a property `p` of the entry
 * `<ext>/list/*` (the pattern without the extension and its wildcards) is `schemas.list.p`, a property of
 * `$defs.cue` is `schemas.cue.p`, a nested one adds its parent (`schemas.cue.p.q`); its description is the same key
 * plus `.description`. An explicit `titleKey`/`descriptionKey` wins (a key shared by many properties), and a
 * key the catalog lacks falls back to `title` and the property name, so deriving never hides a label.
 * Roots keep what they declare: a titled root renders as one labelled row.
 */
export function withDerivedKeys(schema, base) {
  if (!isObj(schema)) return schema;
  const out = { ...schema };
  if (isObj(schema.properties)) {
    out.properties = {};
    for (const [k, p] of Object.entries(schema.properties)) {
      if (!isObj(p)) {
        out.properties[k] = p;
        continue;
      }
      const key = base ? `${base}.${k}` : k;
      const child = withDerivedKeys(p, key);
      // `title`/`description` stay the fallback for a catalog without the key; `titleKeyDerived` lets a consumer
      // treat a derived key that resolves to nothing as no title at all. A `$ref` brings its target's own keys:
      // deriving one here would override them (schemas.preset.values over schemas.values).
      if (child.$ref == null && child.titleKey == null) Object.assign(child, { titleKey: `schemas.${key}`, titleKeyDerived: true });
      if (child.$ref == null && child.descriptionKey == null) child.descriptionKey = `schemas.${key}.description`;
      out.properties[k] = child;
    }
  }
  if (isObj(schema.items)) out.items = withDerivedKeys(schema.items, base); // a list's item fields are the list's
  if (isObj(schema.additionalProperties)) out.additionalProperties = withDerivedKeys(schema.additionalProperties, base); // and a map's
  return out;
}
/** The catalog key base of an address: `rundown/list/*` → `list`, `media/*\/volume` → `volume`, `channel/media/*` → `channel` (catalog keys are dotted). */
const baseOf = (id, pattern) => {
  const [root, second, ...rest] = pattern.split('/');
  return (root === id ? [second, ...rest] : [root, ...rest]).filter((x) => x && x !== '*' && x !== '**').join('.');
};
const mapObj = (obj, fn) => (isObj(obj) ? Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, fn(v, k)])) : {});

/** A manifest with the derived keys in all it declares: for a reader of the manifest itself (docs/reference.mjs, a backend's own schema reply). */
export const withManifestKeys = (manifest) => ({
  ...manifest,
  $defs: mapObj(manifest.$defs, withDerivedKeys),
  properties: mapObj(manifest.properties, (schema, pattern) => withDerivedKeys(schema, baseOf(manifest.id, pattern))),
});

/**
 * Flatten manifests (`{ id, properties?, commands?, events? }`) into resolvable entries of four kinds:
 *   kv      a property: pattern = the KV key pattern
 *   command a command's input: pattern = `<id>.<command>` (the part after `command.`)
 *   bus     a stream event: pattern = its key expression (`key` in the manifest)
 *   event   a notification event: pattern = `event/<id>/<name>`, schema = its `data`
 * Entries with a malformed pattern, a schema that is not an object, or an address the extension does not own are
 * dropped (the hub warns about them at load).
 */
export function schemaEntries(sources = []) {
  const out = [];
  for (const src of sources) {
    const id = src?.id;
    if (!id) continue;
    const manifestDefs = mapObj(src.$defs, withDerivedKeys);
    // A `#/$defs/…` ref resolves against the manifest's defs or the schema's own; the schema's wins. The root
    // carries the schema itself too, so `deref(root, root)` sees its type and properties.
    const rootFor = (schema) => ({ ...(isObj(schema) ? schema : {}), $defs: { ...manifestDefs, ...mapObj(schema?.$defs, withDerivedKeys) } });
    for (const [pattern, raw] of Object.entries(isObj(src.properties) ? src.properties : {})) {
      if (!isObj(raw) || !isValidKey(pattern, true) || !ownsKey(id, pattern)) continue;
      const schema = withDerivedKeys(raw, baseOf(id, pattern));
      out.push({ extId: id, kind: 'kv', pattern, schema, root: rootFor(schema) });
    }
    for (const [name, def] of Object.entries(isObj(src.commands) ? src.commands : {})) {
      if (!NAME_RE.test(name) || !isObj(def) || !isObj(def.input)) continue;
      const schema = withDerivedKeys(def.input, name);
      out.push({ extId: id, kind: 'command', pattern: `${id}.${name}`, schema, root: rootFor(schema), def });
    }
    for (const [name, def] of Object.entries(isObj(src.events) ? src.events : {})) {
      if (!NAME_RE.test(name) || !isObj(def)) continue;
      const schema = withDerivedKeys(isObj(def.data) ? def.data : {}, name);
      const root = rootFor(schema);
      if (typeof def.key === 'string') {
        if (isValidKey(def.key, true) && def.key.startsWith(`${id}/`)) out.push({ extId: id, kind: 'bus', pattern: def.key, schema, root, def });
      } else out.push({ extId: id, kind: 'event', pattern: `event/${id}/${name}`, schema, root, def });
    }
  }
  return out.sort((a, b) => a.extId.localeCompare(b.extId) || a.kind.localeCompare(b.kind) || a.pattern.localeCompare(b.pattern));
}

/** Specificity of a pattern: more literal tokens, then more tokens, then fewer wildcards wins. */
const specificity = (pattern) => {
  const tokens = pattern.split('/');
  const wild = tokens.filter((t) => t === '*' || t === '**').length;
  return [tokens.length - wild, tokens.length, -wild];
};
const moreSpecific = (a, b) => {
  const x = specificity(a);
  const y = specificity(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return a.localeCompare(b) < 0;
};

/**
 * The best schema for `address` of `kind` ('kv' | 'command' | 'bus' | 'event'): an exact pattern wins; otherwise the most
 * specific wildcard pattern. Returns the entry `{ extId, kind, pattern, schema }` or null.
 */
export function matchSchema(entries, kind, address) {
  if (typeof address !== 'string' || !address) return null;
  let best = null;
  for (const e of entries) {
    if (e.kind !== kind) continue;
    if (e.pattern === address) return e;
    if (!matchKey(e.pattern, address)) continue;
    if (!best || moreSpecific(e.pattern, best.pattern)) best = e;
  }
  return best;
}

/** Walk a local JSON pointer (`#/$defs/name`) inside one schema document. */
export function resolveRef(ref, root) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return null;
  let node = root;
  for (const raw of ref.slice(2).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!isObj(node) && !Array.isArray(node)) return null;
    if (!hasOwn(node, key)) return null;
    node = node[key];
  }
  return node ?? null;
}

const derefRaw = (schema, doc, depth) => {
  if (!isObj(schema) || typeof schema.$ref !== 'string' || depth > 20) return schema;
  const target = resolveRef(schema.$ref, doc);
  if (!target) return schema;
  const { $ref, ...rest } = schema;
  return { ...derefRaw(target, doc, depth + 1), ...rest };
};

// Schemas are static per manifest (a reload builds new objects), so a resolved `$ref` node can be reused
// instead of allocating its merged object on every validation pass. Keyed by node → document → result.
const derefCache = new WeakMap();

/** Resolve `$ref` at the top of a schema (siblings win over the target, as in JSON Schema 2020-12). */
export function deref(schema, root = null, depth = 0) {
  if (!isObj(schema) || typeof schema.$ref !== 'string' || depth > 20) return schema;
  const doc = root ?? schema;
  if (depth !== 0 || !isObj(doc)) return derefRaw(schema, doc, depth);
  let byDoc = derefCache.get(schema);
  const hit = byDoc?.get(doc);
  if (hit !== undefined) return hit;
  const result = derefRaw(schema, doc, 0);
  if (!byDoc) derefCache.set(schema, (byDoc = new WeakMap()));
  byDoc.set(doc, result);
  return result;
}

/** True when a schema (or any property) marks itself read-only. */
export const isReadOnly = (schema) => schema?.readOnly === true;

/**
 * The schema of a place inside a value, `{ schema, readOnly }`: read-only when it, or anything around it, is. Null when
 * nothing is declared there.
 */
export function schemaAt(schema, path, root = schema) {
  let at = schema;
  let readOnly = isReadOnly(deref(at, root));
  for (const name of path) {
    const s = deref(at, root);
    at = (hasOwn(s?.properties ?? {}, name) ? s.properties[name] : null) ?? s?.items ?? s?.additionalProperties;
    if (!isObj(at)) return null;
    readOnly ||= isReadOnly(deref(at, root));
  }
  return { schema: at, readOnly };
}

/**
 * Read-only KV properties whose record schema declares linkable values (`x-ui.link: true`) and/or a visibility
 * value (`x-ui.link: "visible"`): the live outputs another extension may follow. Returns
 * `{ extId, pattern, schema, fields: [{ path, titleKey, title }], visibility }`; the consumer resolves the
 * owner's catalogs and lists them, so a new presenter needs no consumer change.
 */
export function linkableRecords(entries = []) {
  const out = [];
  for (const entry of entries) {
    if (entry.kind !== 'kv' || !isReadOnly(entry.schema)) continue;
    const schema = deref(entry.schema, entry.root);
    if (!schema || !schema.properties) continue;
    const fields = [];
    let visibility = null;
    for (const [path, property] of Object.entries(schema.properties)) {
      const p = deref(property, entry.root) ?? {};
      if (p['x-ui']?.link === true) fields.push({ path, titleKey: p.titleKey ?? null, title: p.title ?? null });
      if (p['x-ui']?.link === 'visible') visibility = path;
    }
    if (fields.length || visibility) out.push({ extId: entry.extId, pattern: entry.pattern, schema, fields, visibility });
  }
  return out;
}

/** A single value, as one control shows it: a number, a switch, or a text (which may also be null). */
const SINGLE = new Set(['number', 'integer', 'boolean', 'string', 'string,null', 'null,string']);

/**
 * The parameters of an object: the single values declared right under its key, a key each (`dmx/group/*\/master` beside
 * `dmx/group/*`), that can be written. The key itself need not hold a record (`playout/main/layer/10`). They come as one object
 * schema, `{ extId, schema }`, a property per key, for a form or the columns of a table to show; null where nothing is declared.
 * `x-ui.live: false` leaves one out: a playhead that moves on by itself, a length somebody measured.
 */
export function parametersBeside(entries, key) {
  const properties = {};
  let extId = null;
  for (const { kind, pattern } of entries) {
    const at = pattern.lastIndexOf('/');
    const name = pattern.slice(at + 1);
    if (kind !== 'kv' || at < 0 || name.includes('*') || name in properties || !matchKey(pattern.slice(0, at), key)) continue;
    const entry = matchSchema(entries, 'kv', `${key}/${name}`);
    const p = deref(entry.schema, entry.root);
    if (isReadOnly(p) || !SINGLE.has(String(p.type)) || p['x-ui']?.live === false) continue;
    properties[name] = p;
    extId ??= entry.extId;
  }
  return extId && { extId, schema: { type: 'object', properties } };
}

/**
 * The commands for one object: those whose input says which key they act on (`"x-ui": { "for": "playout/{channel}/layer/{layer}" }`,
 * a `{name}` for each argument) and that need no other argument. `[{ id, arg, icon, confirm }]`, by `x-ui.order`.
 */
export function commandsFor(entries, key) {
  const chunks = key.split('/');
  const found = [];
  for (const { kind, pattern, schema, root } of entries) {
    if (kind !== 'command') continue;
    const input = deref(schema, root);
    const ui = input['x-ui'];
    const parts = typeof ui?.for === 'string' ? ui.for.split('/') : [];
    const names = parts.map((part) => /^\{([\w-]+)\}$/.exec(part)?.[1]);
    if (parts.length !== chunks.length || !parts.every((part, i) => names[i] || part === chunks[i])) continue;
    const arg = Object.fromEntries(names.flatMap((name, i) => (name ? [[name, coerce(chunks[i], input.properties?.[name] ?? {}, root).value]] : [])));
    if ((input.required ?? []).some((name) => !(name in arg))) continue;
    found.push({ id: pattern, arg, icon: ui.icon, confirm: ui.confirm === true, order: ui.order ?? 0 });
  }
  return found.sort((a, b) => a.order - b.order).map(({ order, ...command }) => command);
}

/** A default value for a schema: an object/array is always created, so a form has something to edit. */
export function emptyValue(schema, root = schema) {
  const s = deref(schema, root);
  if (!isObj(s)) return '';
  if (hasOwn(s, 'default')) return clone(s.default);
  const type = Array.isArray(s.type) ? s.type.find((t) => t !== 'null') : s.type;
  if (type === 'object' || (!type && s.properties)) return defaultsFor(s, root) ?? {};
  if (type === 'array' || (!type && s.items)) return [];
  if (type === 'boolean') return false;
  if (type === 'number' || type === 'integer') return 0;
  return '';
}

/** Every property that declares a default, recursively (object schemas always return an object). */
export function defaultsFor(schema, root = schema) {
  const s = deref(schema, root);
  if (!isObj(s)) return undefined;
  if (hasOwn(s, 'default')) return clone(s.default);
  const isObject = s.type === 'object' || (!s.type && s.properties);
  if (isObject) {
    const out = {};
    for (const [k, p] of Object.entries(s.properties ?? {})) {
      const d = defaultsFor(p, root);
      if (d !== undefined && (!isObj(d) || Object.keys(d).length)) out[k] = d;
    }
    return out;
  }
  return undefined;
}

/** Set one path (`['channels', 0, 'name']`) in a value, copying only the containers along the path. */
export function applyAtPath(value, path, next) {
  if (!path.length) return next;
  const [head, ...rest] = path;
  if (Array.isArray(value)) {
    const copy = value.slice();
    copy[head] = applyAtPath(copy[head], rest, next);
    return copy;
  }
  const copy = isObj(value) ? { ...value } : {};
  if (next === undefined && !rest.length) delete copy[head]; // an emptied field is no field
  else copy[head] = applyAtPath(copy[head], rest, next);
  return copy;
}

/** Stable key for a path, for maps of pending edits and error elements. */
export const pathKey = (path) => JSON.stringify(path);

/** True when `path` is `base` or a descendant of it (an edit narrower than the reported error is fine). */
export const pathStarts = (path, base) => base.every((seg, i) => path[i] === seg);

const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Rules whose violation should stop a write from the form; the rest are shown but not blocking. */
export const BLOCKING_RULES = new Set(['type', 'enum', 'const', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'pattern']);

// A schema's `pattern` never changes between passes, so compile it once. A broken pattern is a manifest
// bug (the hub warns); it stays harmless for the form, cached as `null`.
const patternCache = new Map();
const compiledPattern = (source) => {
  let re = patternCache.get(source);
  if (re === undefined) {
    try {
      re = new RegExp(source);
    } catch {
      re = null;
    }
    if (patternCache.size >= 1000) patternCache.clear();
    patternCache.set(source, re);
  }
  return re;
};

const EMPTY_ERRORS = Object.freeze([]);

const prefixError = (key, e) =>
  'params' in e ? { path: [key, ...e.path], rule: e.rule, params: e.params } : { path: [key, ...e.path], rule: e.rule };

/**
 * Errors for one schema node with paths relative to it (`[]` is the node, `['name']` its property), in the
 * same order `validate` reports them. `cache` (optional) memoizes a subtree by its schema node and value
 * object, so an edit that copies only the containers along its path reuses every untouched branch; `force`
 * is the relative path that must be re-evaluated together with its whole subtree (a widget may hand back a
 * mutated object).
 */
function collectErrors(value, schema, root, cache, force) {
  const cacheable = cache !== null && value !== null && typeof value === 'object' && schema !== null && typeof schema === 'object';
  if (cacheable && !(force !== null && force.length === 0)) {
    const hit = cache.get(schema, value);
    if (hit !== undefined) return hit;
  }
  const s = deref(schema, root);
  if (!isObj(s)) return EMPTY_ERRORS;
  const out = [];
  let own = false; // only the first failing rule of this node is reported (the old push dedupe)
  const push = (rule, params) => {
    if (own) return;
    own = true;
    out.push({ path: [], rule, params });
  };
  if (s.type != null) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    if (!types.some((t) => matchesType(value, t))) push('type', { type: types.join(' | ') });
  }
  if (hasOwn(s, 'const') && !eq(value, s.const)) push('const', { value: String(s.const) });
  if (Array.isArray(s.enum) && !s.enum.some((x) => eq(x, value))) push('enum');
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof s.minimum === 'number' && value < s.minimum) push('minimum', { min: s.minimum });
    if (typeof s.maximum === 'number' && value > s.maximum) push('maximum', { max: s.maximum });
    if (typeof s.exclusiveMinimum === 'number' && value <= s.exclusiveMinimum) push('exclusiveMinimum', { min: s.exclusiveMinimum });
    if (typeof s.exclusiveMaximum === 'number' && value >= s.exclusiveMaximum) push('exclusiveMaximum', { max: s.exclusiveMaximum });
  }
  if (typeof value === 'string') {
    if (typeof s.minLength === 'number' && value.length < s.minLength) push('minLength', { min: s.minLength });
    if (typeof s.maxLength === 'number' && value.length > s.maxLength) push('maxLength', { max: s.maxLength });
    if (typeof s.pattern === 'string') {
      const re = compiledPattern(s.pattern);
      if (re && !re.test(value)) push('pattern');
    }
  }
  let blocked = null; // direct children already reported by `required` (their own error is the same path)
  const forced = force?.length ? String(force[0]) : null;
  if (Array.isArray(value)) {
    if (typeof s.minItems === 'number' && value.length < s.minItems) push('minItems', { min: s.minItems });
    if (typeof s.maxItems === 'number' && value.length > s.maxItems) push('maxItems', { max: s.maxItems });
    if (s.items) {
      for (let i = 0; i < value.length; i++) {
        const next = force === null ? null : force.length === 0 ? force : forced === String(i) ? force.slice(1) : null;
        for (const e of collectErrors(value[i], s.items, root, cache, next)) out.push(prefixError(i, e));
      }
    }
  } else if (isObj(value)) {
    for (const key of Array.isArray(s.required) ? s.required : []) {
      if (blocked?.has(key)) continue;
      if (!hasOwn(value, key) || value[key] === undefined) {
        (blocked ??= new Set()).add(key);
        out.push({ path: [key], rule: 'required' });
      }
    }
    const props = s.properties;
    if (props) {
      // for-in rather than Object.entries: no pair array per property on a hot path (schemas are plain JSON)
      for (const key in props) {
        if (!hasOwn(props, key) || !hasOwn(value, key) || value[key] === undefined || blocked?.has(key)) continue; // JSON has no undefined: such a field is not there
        const next = force === null ? null : force.length === 0 ? force : forced === String(key) ? force.slice(1) : null;
        for (const e of collectErrors(value[key], props[key], root, cache, next)) out.push(prefixError(key, e));
      }
    }
    if (isObj(s.additionalProperties)) {
      for (const key in value) {
        if (!hasOwn(value, key) || value[key] === undefined || hasOwn(props ?? {}, key) || blocked?.has(key)) continue;
        const next = force === null ? null : force.length === 0 ? force : forced === String(key) ? force.slice(1) : null;
        for (const e of collectErrors(value[key], s.additionalProperties, root, cache, next)) out.push(prefixError(key, e));
      }
    }
  }
  const result = out.length ? out : EMPTY_ERRORS;
  if (cacheable) cache.set(schema, value, result);
  return result;
}

/**
 * A memoizing validator for one schema document: a form validates the whole record after every keystroke, and
 * `applyAtPath` keeps every untouched branch's identity, so only the edited branch (and its ancestors) is
 * re-evaluated. Results are relative-path error lists, exactly what `validate` reports.
 */
export function createValidator(schema, root = schema) {
  let memo = new WeakMap(); // schema node (the raw one, so a hit needs no deref) → WeakMap(value object → relative errors)
  const cache = {
    get(s, value) {
      const byValue = memo.get(s);
      return byValue ? byValue.get(value) : undefined;
    },
    set(s, value, errors) {
      let byValue = memo.get(s);
      if (!byValue) memo.set(s, (byValue = new WeakMap()));
      byValue.set(value, errors);
    },
  };
  return {
    /** Same list as `validate(value, schema, root)`; `force` is the path that just changed. */
    validate(value, force = null) {
      return collectErrors(value, schema, root, cache, force);
    },
    /** Forget every memoized branch (an external value may have been mutated in place). */
    clear() {
      memo = new WeakMap();
    },
  };
}

/**
 * Soft validation: a list of `{ path, rule, params }` with the first error per path. Paths are arrays of
 * property names and array indexes; `rule` maps to a shell locale key `schema.<rule>`.
 */
export function validate(value, schema, root = schema, path = [], out = []) {
  const seen = new Set();
  for (const e of out) seen.add(pathKey(e.path));
  const prefix = path.length ? path : null;
  for (const e of collectErrors(value, schema, root, null, null)) {
    const abs = prefix ? [...prefix, ...e.path] : e.path;
    const key = pathKey(abs);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push('params' in e ? { path: abs, rule: e.rule, params: e.params } : { path: abs, rule: e.rule });
  }
  return out;
}

/**
 * How a parameter owner checks a write: `{ value, errors }`. A scalar of the wrong type is coerced when that is
 * unambiguous ("3" → 3 for a number, "true"/"1"/"on" → true for a boolean, 0/1 for a boolean), an integer is
 * rounded, and a number is clamped to minimum/maximum. `errors` lists what still breaks a blocking rule
 * (BLOCKING_RULES): the owner rejects such a write and keeps the last good value.
 */
export function coerce(value, schema, root = schema) {
  const s = deref(schema, root);
  if (!isObj(s)) return { value, errors: [] };
  const types = s.type == null ? [] : Array.isArray(s.type) ? s.type : [s.type];
  const numeric = types.includes('number') || types.includes('integer');
  let v = value;
  if (types.length && !types.some((t) => matchesType(v, t))) {
    if (typeof v === 'string' && v.trim() !== '') {
      const text = v.trim();
      const n = numeric ? Number(v) : NaN;
      if (numeric && Number.isFinite(n)) v = n;
      else if (types.includes('boolean') && /^(true|false|1|0|on|off)$/i.test(text)) v = /^(true|1|on)$/i.test(text);
    } else if (typeof v === 'number' && types.includes('boolean') && (v === 0 || v === 1)) v = v === 1;
  }
  if (typeof v === 'number' && Number.isFinite(v)) {
    if (types.includes('integer') && !types.includes('number')) v = Math.round(v);
    if (typeof s.minimum === 'number' && v < s.minimum) v = s.minimum;
    if (typeof s.maximum === 'number' && v > s.maximum) v = s.maximum;
  }
  return { value: v, errors: validate(v, s, root).filter((e) => BLOCKING_RULES.has(e.rule)) };
}
