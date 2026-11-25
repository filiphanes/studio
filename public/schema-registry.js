/**
 * JSON Schema for studio values: resolution, matching and soft validation. Pure ES module — no bus, no DOM —
 * so the browser and the tests share one implementation.
 *
 An extension describes itself in its manifest the way a W3C Web of Things Thing Description does — properties,
 * commands and events, each with a JSON Schema:
 *
 *   "properties": {                                   KV keys, by NATS pattern (`*`, `>`)
 *     "media.*.volume":  { "type": "number", "minimum": 0, "maximum": 100, "titleKey": "schemas.volume" },
 *     "channel.media.*": { "type": "object", "properties": { "name": { "$ref": "#/$defs/name" } }, "$defs": { … } },
 *     "media.*.live":    { "type": "object", "readOnly": true }
 *   },
 *   "commands": { "playPause": { "input": { "type": "object", "properties": { "channel": { "type": "string" } } }, "keys": ["k"] } },
 *   "events":  { "error": { "data": { … } }, "output": { "subject": "dmx.*.output", "data": { "contentMediaType": "application/octet-stream" } } }
 *
 * Ownership is strict: a manifest may describe its own `<id>.…` / `config.<id>.…` / `channel.<id>.…` keys and its
 * own `<id>.…` subjects. A property is a *parameter* (a key any client writes and the owning backend applies;
 * `coerce` is how the backend checks a write: types coerced, numbers clamped, blocking violations rejected) or,
 * with `readOnly: true`, a read-only property the owner derives (`lyrics.live`), which clients only read. An
 * command's `input` checks its argument the same way. An event is `event.<id>.<name>` (the event shape, `data`
 * described by its schema) unless it names a `subject`: then it is a stream published on that subject.
 *
 * The supported subset is deliberately small, and the full JSON Schema vocabulary is not implemented here:
 * type, enum, const, default, minimum/maximum, minLength/maxLength, pattern, minItems/maxItems, required,
 * properties, items, additionalProperties and local `$defs`/`$ref`. `x-ui` carries presentation hints.
 * Validation is soft: it reports what the form should flag, never writes or rejects a value by itself; only an
 * owner applying a parameter rejects (see coerce).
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
  pattern.startsWith(`${id}.`) || pattern.startsWith(`config.${id}.`) || pattern === `config.${id}` || pattern.startsWith(`channel.${id}.`);

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * Flatten manifests (`{ id, properties?, commands?, events? }`) into resolvable entries of four kinds:
 *   kv      a property: pattern = the KV key pattern
 *   command a command's input: pattern = `<id>.<command>` (the part after `command.`)
 *   bus     a stream event: pattern = its subject
 *   event   a notification event: pattern = `event.<id>.<name>`, schema = its `data`
 * Entries with a malformed pattern, a schema that is not an object, or an address the extension does not own are
 * dropped (the hub warns about them at load).
 */
export function schemaEntries(sources = []) {
  const out = [];
  for (const src of sources) {
    const id = src?.id;
    if (!id) continue;
    for (const [pattern, schema] of Object.entries(isObj(src.properties) ? src.properties : {})) {
      if (isObj(schema) && isValidSubject(pattern, true) && ownsKey(id, pattern)) out.push({ extId: id, kind: 'kv', pattern, schema });
    }
    for (const [name, def] of Object.entries(isObj(src.commands) ? src.commands : {})) {
      if (NAME_RE.test(name) && isObj(def) && isObj(def.input)) out.push({ extId: id, kind: 'command', pattern: `${id}.${name}`, schema: def.input, def });
    }
    for (const [name, def] of Object.entries(isObj(src.events) ? src.events : {})) {
      if (!NAME_RE.test(name) || !isObj(def)) continue;
      const schema = isObj(def.data) ? def.data : {};
      if (typeof def.subject === 'string') {
        if (isValidSubject(def.subject, true) && def.subject.startsWith(`${id}.`)) out.push({ extId: id, kind: 'bus', pattern: def.subject, schema, def });
      } else out.push({ extId: id, kind: 'event', pattern: `event.${id}.${name}`, schema, def });
    }
  }
  return out.sort((a, b) => a.extId.localeCompare(b.extId) || a.kind.localeCompare(b.kind) || a.pattern.localeCompare(b.pattern));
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
 * The best schema for `address` of `kind` ('kv' | 'command' | 'bus' | 'event'): an exact pattern wins; otherwise the most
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
      if (numeric && Number.isFinite(Number(v))) v = Number(v);
      else if (types.includes('boolean') && /^(true|false|1|0|on|off)$/i.test(v.trim())) v = /^(true|1|on)$/i.test(v.trim());
    } else if (typeof v === 'number' && types.includes('boolean') && (v === 0 || v === 1)) v = v === 1;
  }
  if (typeof v === 'number' && Number.isFinite(v)) {
    if (types.includes('integer') && !types.includes('number')) v = Math.round(v);
    if (typeof s.minimum === 'number' && v < s.minimum) v = s.minimum;
    if (typeof s.maximum === 'number' && v > s.maximum) v = s.maximum;
  }
  return { value: v, errors: validate(v, s, root).filter((e) => BLOCKING_RULES.has(e.rule)) };
}
