/**
 * The playout interface as pure functions over the manifest and plain values: key
 * classification and the id rules, the full-root schema check of a write, the per-type producer check (a
 * producer is one object with a `type`, never a oneOf), the default channels, the replies of `playout/@schema`
 * (`x-ui.remote`) and `playout/@sources` (`x-ui.pick`). No bus, no KV, no filesystem: backend.js wires it.
 */
import { coerce, deref, errorsText, isReadOnly, matchSchema, schemaEntries, withManifestKeys } from '@studio/schema-registry';
import { DEFAULT_CHANNEL } from './defaults.js';
import { deviceModes, outputRecordProblem, inputRecordProblem } from './templates.js';
import { routeCycleProblem } from './routes.js';
import { clamp, clone, fold, isId, isObj, num } from '@studio/util';

export { DEFAULT_CHANNEL };

export { inputRecordProblem, outputRecordProblem };


/** Input and output ids are instance ids: one key token, also safe inside a graph id (`playout=in=<i>`, never `=`). */
/** A layer is an integer z-order ≥ 1, written as its plain decimal token (`10`, not `010`). */
export const LAYER_RE = /^[1-9][0-9]{0,8}$/;
/**
 * Input ids that would make the input record or one of its outputs collide with a channel-level key. Reserve the
 * structural words as a group: `playout/input/stinger` is also `playout/*\/stinger`, and `playout/input/output/status`
 * is also `playout/*\/output/*`. Wildcard specificity alone cannot make those addresses unambiguous to every client.
 */
export const RESERVED_INPUT_IDS = Object.freeze(['layer', 'output', 'master', 'masterMute', 'masterProcessor', 'live', 'stinger']);

/** The fields each producer type takes besides `type` and `transition`. */
export const PRODUCER_FIELDS = Object.freeze({
  color: Object.freeze({ required: ['color'], optional: [] }),
  media: Object.freeze({ required: ['file'], optional: [] }),
  page: Object.freeze({ required: ['url'], optional: ['width', 'height', 'frameRate'] }),
  input: Object.freeze({ required: ['input'], optional: [] }),
  route: Object.freeze({ required: ['channel'], optional: ['layer', 'background'] }),
});
export const PRODUCER_TYPES = Object.freeze(Object.keys(PRODUCER_FIELDS));

/**
 * What a `playout/…` key addresses: `{ kind: 'input', input, prop }`,
 * `{ kind: 'channel', channel, prop }` (master, masterMute, live), `{ kind: 'layer', channel, layer, prop }`,
 * `{ kind: 'output', channel, output, prop }` (prop null for the record), `{ kind: 'other' }`, or null for a key
 * outside `playout/`. Only the shape is read here; `keyProblem` judges the ids.
 */
export function parseKey(key) {
  const t = String(key ?? '').split('/');
  if (t[0] !== 'playout' || t.length < 2) return null;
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
    if (!isId(k.input)) return problem('invalid-id', `input id "${k.input}" must be 1-64 letters, digits, "-" or "_", starting with a letter or digit`);
  }
  if (k?.kind === 'layer' && !LAYER_RE.test(k.layer)) return problem('invalid-id', `layer "${k.layer}" must be an integer ≥ 1`);
  if (k?.kind === 'output' && !isId(k.output)) return problem('invalid-id', `output id "${k.output}" must be 1-64 letters, digits, "-" or "_", starting with a letter or digit`);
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
  if (value.type === 'route' && value.layers !== undefined) return '"layers" is not supported; route the whole channel or one layer';
  return null;
}

/**
 * The manifest's resolvable schemas: `check(key, value)` validates a write against its schema with the
 * manifest-wide `$defs` (the full root, so `$ref`s resolve) and returns the blocking errors; `entry(key)` is the
 * matched entry; `writable` lists the property patterns under `playout/` a client may write.
 */
export function createSchemas(manifest) {
  const entries = schemaEntries([manifest]);
  const entry = (key) => matchSchema(entries, 'kv', key);
  return {
    entries,
    entry,
    writable: entries.filter((e) => e.kind === 'kv' && e.pattern.startsWith('playout/') && !isReadOnly(e.schema)).map((e) => e.pattern),
    check(key, value) {
      const e = entry(key);
      return e ? coerce(value, e.schema, e.root).errors : [];
    },
  };
}

/** The message for blocking schema errors (as values.js words them). */
export const errorText = (key, errors) => `${key}: invalid value (${errorsText(errors)})`;

/**
 * Why a client write to `key` must be refused (`{ code, message }`), or null: the id rules, the schema with its
 * `$ref`s resolved, then what the schema cannot say (the fields per producer type). `state` is the current route
 * configuration for a route write (see `routeCycleProblem`): `{ routes, channels, layers }`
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
    const why = outputRecordProblem(value);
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
    if (!isId(id) || out[id]) return;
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
  const declared = manifest.properties[`playout/*/layer/*/${prop}`] ?? {};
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
  const base = clone(deref(manifest.properties['playout/input/*'], { $defs: manifest.$defs }));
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
 * The reply of `playout/@schema`. With an `address` (the Rundown Cue panel's `x-ui.remote` request,
 * `{ address, actions }`): `{ extId, schema, root, dependsOn }` for a layer's `producer`/`next` (the fields of
 * the type the cue's value names) and for an input record (the devices), else null. Without an address: the
 * catalog `{ extId, inputs, channels: [{ id, name, layers }], devices, producers }` for any client.
 */
export function schemaReply(declared, req, state = {}) {
  const manifest = withManifestKeys(declared); // what a form is given is complete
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

/** `playout/@sources`: what a viewer can watch over WHEP, by name or id: the channels, then the inputs. The values are WHEP targets. */
export function sourceChoices({ q = '', limit = 12 } = {}, state = {}) {
  const words = fold(q).split(/\s+/).filter(Boolean);
  const { channels, inputs } = catalog(state);
  const items = [
    ...channels.map(({ id, name }) => ({ value: id, label: name, hint: id, icon: 'frame' })),
    ...inputs.map(({ id, name }) => ({ value: `input/${id}`, label: name, hint: `input/${id}`, icon: 'sources' })),
  ];
  return { items: items.filter((it) => words.every((w) => fold(`${it.label} ${it.value}`).includes(w))).slice(0, clamp(num(limit, 12), 1, 50)) };
}

