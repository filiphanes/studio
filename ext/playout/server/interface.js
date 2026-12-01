/**
 * The playout interface of GSTREAMER.md §2.5 as pure functions over the manifest and plain values: key
 * classification and the id rules, the full-root schema check of a write, the per-type producer check (a
 * producer is one object with a `type`, never a oneOf), the default channels, the `playout.schema` replies
 * for `x-ui.remote` and the `playout.engine` mirror record. No bus, no KV, no filesystem: backend.js wires it.
 */
import { coerce, deref, isReadOnly, matchSchema, schemaEntries } from '../../../public/schema-registry.js';
import { isValidSubject } from '../../../public/subject.js';
import { deviceModes, outputRecordProblem, inputRecordProblem } from './templates.js';
import { routeCycleProblem } from './routes.js';

export { inputRecordProblem, outputRecordProblem };

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/** Input and output ids: one key token that is also safe inside a graph id (`playout=in=<i>`, never `=`). */
export const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
/** A layer is an integer z-order ≥ 1, written as its plain decimal token (`10`, not `010`). */
export const LAYER_RE = /^[1-9][0-9]{0,8}$/;
/** `playout.input.master|live` would match the channel patterns `playout.*.master|live` (§2.5). */
export const RESERVED_INPUT_IDS = Object.freeze(['master', 'live']);

/** The fields each producer type takes besides `type` and `transition` (§2.5 Producer table). */
export const PRODUCER_FIELDS = Object.freeze({
  color: Object.freeze({ required: ['color'], optional: [] }),
  media: Object.freeze({ required: ['file'], optional: [] }),
  page: Object.freeze({ required: ['url'], optional: ['width', 'height', 'frameRate'] }),
  input: Object.freeze({ required: ['input'], optional: [] }),
  transport: Object.freeze({ required: ['live'], optional: [] }),
  route: Object.freeze({ required: ['channel'], optional: ['layer', 'background', 'layers'] }),
});
export const PRODUCER_TYPES = Object.freeze(Object.keys(PRODUCER_FIELDS));

/** The first channel (`main`, 1920×1080 at 50 fps, 48 kHz stereo, feeding tally) and the record defaults. */
export const DEFAULT_CHANNEL = Object.freeze({ name: 'Program', width: 1920, height: 1080, frameRate: 50, sampleRate: 48000, audioChannels: 2, background: '#000000', tally: true });

/**
 * What a `playout.…` key addresses: `{ kind: 'engine' }`, `{ kind: 'input', input, prop }`,
 * `{ kind: 'channel', channel, prop }` (master, live), `{ kind: 'layer', channel, layer, prop }`,
 * `{ kind: 'output', channel, output, prop }` (prop null for the record), `{ kind: 'other' }`, or null for a key
 * outside `playout.`. Only the shape is read here; `keyProblem` judges the ids.
 */
export function parseKey(key) {
  const t = String(key ?? '').split('.');
  if (t[0] !== 'playout' || t.length < 2) return null;
  if (t[1] === 'engine' && t.length === 2) return { kind: 'engine' };
  if (t[1] === 'input' && (t.length === 3 || t.length === 4)) return { kind: 'input', input: t[2], prop: t[3] ?? null };
  if (t.length === 3) return { kind: 'channel', channel: t[1], prop: t[2] };
  if (t[2] === 'layer' && t.length === 5) return { kind: 'layer', channel: t[1], layer: t[3], prop: t[4] };
  if (t[2] === 'output' && (t.length === 4 || t.length === 5)) return { kind: 'output', channel: t[1], output: t[3], prop: t[4] ?? null };
  return { kind: 'other' };
}

const problem = (code, message) => ({ code, message });

/** Why a key cannot hold a value (`{ code, message }`), or null: reserved and malformed input, layer and output ids. */
export function keyProblem(key) {
  const k = parseKey(key);
  if (k?.kind === 'input') {
    if (RESERVED_INPUT_IDS.includes(k.input)) return problem('reserved', `input id "${k.input}" is reserved`);
    if (!ID_RE.test(k.input)) return problem('invalid-id', `input id "${k.input}" must match ${ID_RE}`);
  }
  if (k?.kind === 'layer' && !LAYER_RE.test(k.layer)) return problem('invalid-id', `layer "${k.layer}" must be an integer ≥ 1`);
  if (k?.kind === 'output' && !ID_RE.test(k.output)) return problem('invalid-id', `output id "${k.output}" must match ${ID_RE}`);
  return null;
}

/** Why a producer value is not usable (a message), or null. `null` is "no producer" and always fine. */
export function producerProblem(value) {
  if (value === null) return null;
  if (!isObj(value)) return 'a producer is an object with a type, or null';
  const spec = PRODUCER_FIELDS[value.type];
  if (!spec) return `unknown producer type ${JSON.stringify(value.type ?? null)} (one of ${PRODUCER_TYPES.join(', ')})`;
  for (const field of spec.required) {
    if (value[field] == null || value[field] === '') return `a ${value.type} producer needs "${field}"`;
  }
  if (value.type === 'transport' && !isValidSubject(value.live)) return `"live" must be a KV key, not ${JSON.stringify(value.live)}`;
  if (value.type === 'route') return rangeProblem(value.layers);
  return null;
}

/** `[min, max]` with min ≤ max (the schema already checks two integers ≥ 0), or a message. */
export function rangeProblem(range) {
  if (range === undefined) return null;
  return Array.isArray(range) && range.length === 2 && range[0] <= range[1] ? null : `"layers" must be [min, max] with min ≤ max`;
}

/**
 * The manifest's resolvable schemas: `check(key, value)` validates a write against its schema with the
 * manifest-wide `$defs` (the full root, so `$ref`s resolve) and returns the blocking errors; `entry(key)` is the
 * matched entry; `writable` lists the property patterns under `playout.` a client may write.
 */
export function createSchemas(manifest) {
  const entries = schemaEntries([manifest]);
  const entry = (key) => matchSchema(entries, 'kv', key);
  return {
    entries,
    entry,
    writable: entries.filter((e) => e.kind === 'kv' && e.pattern.startsWith('playout.') && !isReadOnly(e.schema)).map((e) => e.pattern),
    check(key, value) {
      const e = entry(key);
      return e ? coerce(value, e.schema, e.root).errors : [];
    },
  };
}

/** The message for blocking schema errors (as values.js words them). */
export const errorText = (key, errors) => `${key}: invalid value (${errors.map((e) => `${e.path.join('.') || 'value'}: ${e.rule}`).join(', ')})`;

/**
 * Why a client write to `key` must be refused (`{ code, message }`), or null: the id rules, the schema with its
 * `$ref`s resolved, then what the schema cannot say (the fields per producer type, `[min, max]` ranges). `state`
 * is the current route configuration for a route write (see `routeCycleProblem`): `{ routes, channels, layers }`
 * with the candidate excluded from `routes`; a route that closes a cycle is refused with code `cycle`.
 */
export function writeProblem(schemas, key, value, state = null) {
  const bad = keyProblem(key);
  if (bad) return bad;
  const errors = schemas.check(key, value);
  if (errors.length) return problem('invalid', errorText(key, errors));
  const k = parseKey(key);
  if (k?.kind === 'layer' && (k.prop === 'producer' || k.prop === 'next')) {
    const why = producerProblem(value);
    if (why) return problem('invalid', `${key}: ${why}`);
    if (state && isObj(value) && value.type === 'route') {
      const cycle = routeCycleProblem(
        [...(Array.isArray(state.routes) ? state.routes : []), { channel: k.channel, layer: Number(k.layer), producer: value }],
        { channels: state.channels ?? [], layers: state.layers ?? new Map() },
      );
      if (cycle) return problem('cycle', `${key}: ${cycle.message}`);
    }
  }
  if (k?.kind === 'output' && k.prop === null && isObj(value)) {
    const why = rangeProblem(value.layers) ?? outputRecordProblem(value);
    if (why) return problem('invalid', `${key}: ${why}`);
  }
  if (k?.kind === 'input' && k.prop === null && isObj(value)) {
    const why = inputRecordProblem(value);
    if (why) return problem('invalid', `${key}: ${why}`);
  }
  return null;
}

/** `config.channels` (`[{ id, name, …format }]`) → the channel records to seed, `{ id: record }`; `main` by default. */
export function seedChannels(list) {
  const out = {};
  const items = Array.isArray(list) && list.length ? list : [{ id: 'main' }];
  items.forEach((c, i) => {
    const id = String(c?.id ?? '').trim();
    if (!ID_RE.test(id) || out[id]) return;
    const { id: _, ...rest } = isObj(c) ? c : {};
    out[id] = { ...DEFAULT_CHANNEL, ...rest, order: Number.isInteger(c?.order) ? c.order : i };
  });
  return out;
}

const byOrder = ([a, ra], [b, rb]) => (Number(ra?.order) || 0) - (Number(rb?.order) || 0) || a.localeCompare(b);
const named = (pairs) => Object.fromEntries(pairs.map(([id, rec]) => [id, String(rec?.name || id)]));

/**
 * The producer editor for one layer key (`producer` or `next`): the manifest's `$defs.producer` with the
 * property's titles, `auto` only on `next`, the input and channel pickers filled from the current ids, and —
 * when the value already names a type — only that type's fields.
 */
export function producerSchema(manifest, prop, type, { inputs = [], channels = [] } = {}) {
  const base = clone(manifest.$defs.producer);
  const declared = manifest.properties[`playout.*.layer.*.${prop}`] ?? {};
  for (const k of ['titleKey', 'descriptionKey']) if (declared[k]) base[k] = declared[k];
  if (prop !== 'next') delete base.properties.auto;
  const spec = PRODUCER_FIELDS[type];
  if (spec) {
    const keep = new Set(['type', 'transition', 'auto', ...spec.required, ...spec.optional]);
    for (const field of Object.keys(base.properties)) if (!keep.has(field)) delete base.properties[field];
    base.required = ['type', ...spec.required];
  }
  const pick = (field, pairs) => {
    const p = base.properties[field];
    if (!p || !pairs.length) return;
    const sorted = [...pairs].sort(byOrder);
    p.enum = sorted.map(([id]) => id);
    p.gddOptions = { labels: named(sorted) };
  };
  pick('input', inputs);
  pick('channel', channels);
  return base;
}

/** The input record editor: the manifest's schema with the device and media-channel pickers filled. */
export function inputSchema(manifest, { devices = [], media = [] } = {}) {
  const base = clone(deref(manifest.properties['playout.input.*'], { $defs: manifest.$defs }));
  const list = (Array.isArray(devices) ? devices : []).filter((d) => isObj(d) && typeof d.id === 'string' && d.id);
  if (list.length) {
    base.properties.device.enum = list.map((d) => d.id);
    base.properties.device.gddOptions = { labels: Object.fromEntries(list.map((d) => [d.id, String(d.name || d.id)])) };
    const modes = [...new Set(list.flatMap((d) => deviceModes(d.caps)))];
    if (modes.length) base.properties.deviceMode.enum = modes;
  }
  const channels = (Array.isArray(media) ? media : []).filter(([id]) => typeof id === 'string' && id);
  if (channels.length) {
    base.properties.channel.enum = channels.map(([id]) => id);
    base.properties.channel.gddOptions = { labels: Object.fromEntries(channels.map(([id, rec]) => [id, String(rec?.name || id)])) };
  }
  return base;
}

/**
 * The reply of `playout.schema`. With an `address` (the Rundown Cue panel's `x-ui.remote` request,
 * `{ address, actions }`): `{ extId, schema, root, dependsOn }` for a layer's `producer`/`next` (the fields of
 * the type the cue's value names) and for an input record (the devices), else null. Without an address: the
 * catalog `{ extId, inputs, channels: [{ id, name, layers }], devices, producers }` for any client.
 */
export function schemaReply(manifest, req, state = {}) {
  const address = typeof req?.address === 'string' ? req.address.trim() : '';
  const reply = (schema, dependsOn) => ({ extId: 'playout', schema, root: { ...schema, $defs: manifest.$defs }, dependsOn });
  if (!address) return catalog(state);
  const k = parseKey(address);
  if (k?.kind === 'layer' && (k.prop === 'producer' || k.prop === 'next')) {
    const actions = Array.isArray(req?.actions) ? req.actions : [];
    const value = actions.find((a) => a?.address === address)?.value;
    return reply(producerSchema(manifest, k.prop, isObj(value) ? value.type : undefined, state), [address]);
  }
  if (k?.kind === 'input' && k.prop === null && !keyProblem(address)) return reply(inputSchema(manifest, state), [address]);
  return null;
}

/** Every id a picker may offer: inputs, channels with their layers, devices, media channels and the fields per producer type. */
export function catalog({ inputs = [], channels = [], devices = [], layers = new Map(), media = [] } = {}) {
  return {
    extId: 'playout',
    inputs: [...inputs].sort(byOrder).map(([id, rec]) => ({ id, name: String(rec?.name || id), kind: rec?.kind ?? null })),
    channels: [...channels].sort(byOrder).map(([id, rec]) => ({ id, name: String(rec?.name || id), layers: [...(layers.get(id)?.keys() ?? [])].map(Number).sort((a, b) => a - b) })),
    devices: (Array.isArray(devices) ? devices : [])
      .filter(isObj)
      .map((d) => ({ id: d.id, name: d.name, class: d.class, modes: deviceModes(d.caps) })),
    media: [...media].sort(byOrder).map(([id, rec]) => ({ id, name: String(rec?.name || id) })),
    producers: PRODUCER_FIELDS,
  };
}

const STATUS_FIELDS = ['version', 'gstreamer', 'gpu', 'browser', 'display', 'elements', 'encoders', 'clock'];

/**
 * `playout.engine`: the engine as playout sees it. `state` is the gst extension's status (`missing` when there is
 * no `ext.gst`), followed by `enabled`, `restarts`, `lastError` and the fields of `gst.status` as the engine wrote
 * them. Deterministic field order, so an unchanged mirror compares equal as JSON.
 */
export function engineRecord(ext, status) {
  const rec = { state: isObj(ext) && typeof ext.status === 'string' && ext.status ? ext.status : 'missing', enabled: isObj(ext) && ext.enabled === true };
  if (isObj(ext) && Number.isInteger(ext.restarts)) rec.restarts = ext.restarts;
  if (isObj(ext) && typeof ext.lastError === 'string' && ext.lastError) rec.lastError = ext.lastError;
  if (isObj(status)) for (const f of STATUS_FIELDS) if (status[f] !== undefined) rec[f] = clone(status[f]);
  return rec;
}
