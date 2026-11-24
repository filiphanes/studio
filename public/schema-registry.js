/**
 * JSON Schema for studio values: resolution, matching and soft validation. Pure ES module — no bus, no DOM —
 * so the browser and the tests share one implementation.
 *
 * An extension declares schemas in its manifest:
 *
 *   "schemas": {
 *     "config.media.channels": { "type": "array", "items": { "$ref": "#/$defs/channel" }, "$defs": { … } },
 *     "$bus.lyrics.cmd.load":  { "type": "object", "properties": { … } }
 *   }
 *
 * KV entries are keyed by NATS patterns (`*`, `>`) over keys; `$bus.<subject>` entries describe the payload
 * published on that subject (the same wildcards apply). Ownership is strict: a manifest may describe its own
 * `<id>.…` / `config.<id>.…` keys and its own `<id>.…` subjects.
 *
 * The supported subset is deliberately small, and the full JSON Schema vocabulary is not implemented here:
 * type, enum, const, default, minimum/maximum, minLength/maxLength, pattern, minItems/maxItems, required,
 * properties, items, additionalProperties and local `$defs`/`$ref`. `x-ui` carries presentation hints.
 * Validation is soft: it reports what the form should flag, never writes or rejects a value by itself.
 */
import { isValidSubject, matchSubject } from './subject.js';

export const VERSION = '1.0.0';

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

/** JSON type of a value, with `integer` distinct from `number`. */
export function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

const matchesType = (v, t) => {
  if (t === 'number') return typeof v === 'number' && Number.isFinite(v);
  if (t === 'integer') return typeof v === 'number' && Number.isInteger(v);
  if (t === 'null') return v === null;
  if (t === 'array') return Array.isArray(v);
  if (t === 'object') return isObj(v);
  return typeof v === t;
};

/** Deep copy of a JSON value (undefined stays undefined). */
export const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/** The extension a schema belongs to: `<id>.…`, `config.<id>.…`, or `$bus.<id>.…`. */
const ownsKey = (id, pattern) =>
  pattern.startsWith(`${id}.`) || pattern.startsWith(`config.${id}.`) || pattern === `config.${id}`;

/**
 * Flatten `{ id, schemas }` sources into resolvable entries. Entries with a malformed subject, a schema that
 * is not an object, or a key the extension does not own are dropped (the hub warns about them at load).
 */
export function schemaEntries(sources = []) {
  const out = [];
  for (const src of sources) {
    const id = src?.id;
    const schemas = src?.schemas;
    if (!id || !isObj(schemas)) continue;
    for (const [raw, schema] of Object.entries(schemas)) {
      if (!isObj(schema)) continue;
      const bus = raw.startsWith('$bus.');
      const pattern = bus ? raw.slice('$bus.'.length) : raw;
      if (!isValidSubject(pattern, true)) continue;
      if (bus ? !pattern.startsWith(`${id}.`) : !ownsKey(id, pattern)) continue;
      out.push({ extId: id, kind: bus ? 'bus' : 'kv', pattern, schema });
    }
  }
  return out.sort((a, b) => a.extId.localeCompare(b.extId) || a.pattern.localeCompare(b.pattern));
}

/** Specificity of a pattern: more literal tokens, then more tokens, then fewer wildcards wins. */
const specificity = (pattern) => {
  const tokens = pattern.split('.');
  const wild = tokens.filter((t) => t === '*' || t === '>').length;
  return [tokens.length - wild, tokens.length, -wild];
};
const moreSpecific = (a, b) => {
  const x = specificity(a);
  const y = specificity(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return a.localeCompare(b) < 0;
};

/**
 * The best schema for `address` of `kind` ('kv' | 'bus'): an exact pattern wins; otherwise the most
 * specific wildcard pattern. Returns the entry `{ extId, kind, pattern, schema }` or null.
 */
export function matchSchema(entries, kind, address) {
  if (typeof address !== 'string' || !address) return null;
  let best = null;
  for (const e of entries) {
    if (e.kind !== kind) continue;
    if (e.pattern === address) return e;
    if (!matchSubject(e.pattern, address)) continue;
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

/** Resolve `$ref` at the top of a schema (siblings win over the target, as in JSON Schema 2020-12). */
export function deref(schema, root = null, depth = 0) {
  if (!isObj(schema) || typeof schema.$ref !== 'string' || depth > 20) return schema;
  const doc = root ?? schema;
  const target = resolveRef(schema.$ref, doc);
  if (!target) return schema;
  const { $ref, ...rest } = schema;
  return { ...deref(target, doc, depth + 1), ...rest };
}

/** True when a schema (or any property) marks itself read-only. */
export const isReadOnly = (schema) => !!schema && (schema.readOnly === true || schema['x-ui']?.readOnly === true);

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
  copy[head] = applyAtPath(copy[head], rest, next);
  return copy;
}

/** Stable key for a path, for maps of pending edits and error elements. */
export const pathKey = (path) => JSON.stringify(path);

/** True when `path` is `base` or a descendant of it (an edit narrower than the reported error is fine). */
export const pathStarts = (path, base) => base.every((seg, i) => path[i] === seg);

const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Rules whose violation should stop a write from the form; the rest are shown but not blocking. */
export const BLOCKING_RULES = new Set(['type', 'enum', 'const', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'pattern']);

/**
 * Soft validation: a list of `{ path, rule, params }` with the first error per path. Paths are arrays of
 * property names and array indexes; `rule` maps to a shell locale key `schema.<rule>`.
 */
export function validate(value, schema, root = schema, path = [], out = []) {
  const s = deref(schema, root);
  if (!isObj(s)) return out;
  const push = (rule, params) => {
    if (!out.some((e) => pathKey(e.path) === pathKey(path))) out.push({ path: [...path], rule, params });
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
      try {
        if (!new RegExp(s.pattern).test(value)) push('pattern');
      } catch {
        /* a broken pattern is a manifest bug; the hub warns, the form stays usable */
      }
    }
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === 'number' && value.length < s.minItems) push('minItems', { min: s.minItems });
    if (typeof s.maxItems === 'number' && value.length > s.maxItems) push('maxItems', { max: s.maxItems });
    if (s.items) value.forEach((item, i) => validate(item, s.items, root, [...path, i], out));
  } else if (isObj(value)) {
    for (const key of Array.isArray(s.required) ? s.required : []) {
      if (!hasOwn(value, key) || value[key] === undefined) {
        const p = [...path, key];
        if (!out.some((e) => pathKey(e.path) === pathKey(p))) out.push({ path: p, rule: 'required' });
      }
    }
    for (const [key, prop] of Object.entries(s.properties ?? {})) {
      if (hasOwn(value, key)) validate(value[key], prop, root, [...path, key], out);
    }
    if (isObj(s.additionalProperties)) {
      for (const [key, v] of Object.entries(value)) {
        if (!hasOwn(s.properties ?? {}, key)) validate(v, s.additionalProperties, root, [...path, key], out);
      }
    }
  }
  return out;
}
