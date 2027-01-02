/**
 * Record lifecycle for playout's operator-created records (channels, inputs and outputs), as pure functions over
 * the manifest defaults and the records already there. The backend's `playout/@create` and `playout/@remove`
 * requests call these; panels only name what the operator picked (a label, a kind, a channel preset or an output
 * page) and select what the backend made.
 *
 * What belongs here is what an operator does not type: a free id and order, a listener's free SRT port, the
 * device and its widest 16:9 mode for a new capture input, the first monitor for a screen, an included shader, the page input's viewport from the output's channel
 * record, the kind's default fields and templates. The manifest schema supplies every other default.
 */
import { fail } from '@studio/codes';
import { idFrom } from '@studio/keyexpr';
import { defaultsFor } from '@studio/schema-registry';
import { isObj } from '@studio/util';
import { CONSUMER_DRAFT, CONSUMER_TEMPLATES, PRODUCER_DRAFT, PRODUCER_TEMPLATES } from '../pipelines.js';
import { pinned } from '../monitors.js';
import { numberedName } from '../names.js';
import { FIRST_SHADER } from './shaders.js';
import { AES67_DEFAULT, INPUT_KINDS, KIND_LABELS, OUTPUT_KINDS } from './defaults.js';

/** The UI labels a generated name uses when a caller did not pass one (the panels pass their translated label). */
const kindLabel = (kind) => KIND_LABELS[kind] ?? kind;

/** An id made from `name` that none of `taken` has. */
export function freeId(name, taken, fallback) {
  const ids = new Set(taken);
  const id = idFrom(name, ids, { max: 40, fallback });
  return ids.has(id) ? null : id;
}

/** A name based on `base` that none of `names` uses: the name itself, else "base 2", "base 3"… */
export function uniqueName(base, names, fallback = 'Unnamed') {
  const text = String(base || '').trim().slice(0, 80) || fallback;
  const used = new Set(names);
  let name = text;
  for (let n = 2; used.has(name); n++) name = `${text.slice(0, 76)} ${n}`;
  return name;
}

/** The `order` that puts a new record last. */
export const nextOrder = (records) => [...records].reduce((max, rec) => Math.max(max, Number(rec?.order) + 1 || 0), 0);

/** The first SRT port from `from` that no `urls` entry uses, so two listener defaults do not fight over one socket. */
export function freeSrtPort(urls, from) {
  const used = new Set([...urls].map((url) => Number(/^srt:\/\/[^/?#]*:(\d+)/i.exec(String(url ?? ''))?.[1])));
  let port = from;
  while (used.has(port)) port++;
  return port;
}

const entriesOf = (existing) => (existing ?? []).filter((entry) => Array.isArray(entry) && isObj(entry[1]));
const idsOf = (existing) => (existing ?? []).map(([id]) => id);
const namesOf = (existing) => (existing ?? []).map(([, rec]) => rec?.name);
const recordsOf = (existing) => (existing ?? []).map(([, rec]) => rec);

function schemaDefaults(entry) {
  return entry?.schema ? (defaultsFor(entry.schema, entry.root) ?? {}) : {};
}

/** The first device's id and its widest 16:9 mode (`modes`, as the device catalog lists them). */
export function pickDevice(devices = []) {
  const list = (Array.isArray(devices) ? devices : []).filter((d) => isObj(d) && typeof d.id === 'string' && d.id);
  const first = list[0];
  if (!first) return {};
  const modes = Array.isArray(first.modes) ? first.modes : [];
  const wide = modes.find((m) => {
    const p = /^(\d+)x(\d+)/.exec(String(m));
    return p && Math.abs(Number(p[1]) / Number(p[2]) - 16 / 9) < 0.02;
  });
  return { device: first.id, ...(wide ? { deviceMode: wide } : {}) };
}

const viewportOf = (channel) => {
  if (!isObj(channel)) return {};
  const out = {};
  if (Number.isInteger(channel.width)) out.width = channel.width;
  if (Number.isInteger(channel.height)) out.height = channel.height;
  if (Number.isFinite(channel.frameRate)) out.frameRate = channel.frameRate;
  return out;
};

/**
 * A new input record from `{ kind, name?, channel? (a media channel), output? ({ url, extension, channel }),
 * pageChannel? (the output channel's record), devices?, existing? ([id, record] pairs), schema? }`.
 * Returns `{ id, key, record }`; throws `not-found` when a named media channel or output page channel has no
 * record, and `invalid` for an unknown kind.
 */
export function createInput({ kind, name, channel = null, mediaChannelRecord = null, output = null, pageChannel = null, devices = [], screens = [], existing = [], schema = null } = {}) {
  if (!INPUT_KINDS.includes(kind)) throw fail('invalid', `unknown input kind ${JSON.stringify(kind)}`);
  const entries = entriesOf(existing);
  const base = schemaDefaults(schema);
  const order = nextOrder(recordsOf(entries));
  let fields = {};
  let label = name;
  if (kind === 'color') fields = { color: '#ff0000' };
  else if (kind === 'text') {
    if (!label) label = numberedName(recordsOf(entries), (n) => `${kindLabel('text')} ${n}`);
    fields = { text: label, color: '#ffffff' };
  } else if (kind === 'shader') fields = { shader: FIRST_SHADER };
  else if (kind === 'stream') fields = { uri: `srt://0.0.0.0:${freeSrtPort(recordsOf(entries).map((rec) => rec?.uri), 9000)}` };
  else if (kind === 'aes67') fields = { latency: AES67_DEFAULT.latency / 1000 };
  else if (kind === 'custom') {
    const { pipeline, has_video: hasVideo, has_audio: hasAudio } = PRODUCER_TEMPLATES.custom(PRODUCER_DRAFT);
    fields = { pipeline, hasVideo, hasAudio };
  } else if (kind === 'device') fields = pickDevice(devices);
  else if (kind === 'screen') fields = { display: pinned(screens, base.display) };
  else if (kind === 'media') {
    if (typeof channel !== 'string' || !channel) throw fail('not-found', 'a media input needs a media channel');
    fields = { channel };
    if (!label) label = uniqueName(String(mediaChannelRecord?.name || channel), namesOf(entries), kindLabel('media'));
  } else if (kind === 'page') {
    if (!isObj(output) || typeof output.url !== 'string' || !output.url) throw fail('invalid', 'a page input needs an output URL');
    fields = { pageUrl: output.url, ...viewportOf(pageChannel) };
  }
  if (!label) label = numberedName(recordsOf(entries), (n) => `${kindLabel(kind)} ${n}`);
  const id = freeId(label, idsOf(entries), 'input');
  if (!id) throw fail('invalid', `no free input id for ${JSON.stringify(label)}`);
  const record = { ...base, name: label, order, kind, ...fields };
  return { id, key: `playout/input/${id}`, record };
}

/**
 * A new output record of `channel` from `{ kind, name?, screens? (the engine machine's monitors), existing? ([id, record] pairs of that channel),
 * schema? }`.
 */
export function createOutput({ channel, kind, name, screens = [], existing = [], schema = null } = {}) {
  if (typeof channel !== 'string' || !channel) throw fail('invalid', 'an output needs a channel');
  if (!OUTPUT_KINDS.includes(kind)) throw fail('invalid', `unknown output kind ${JSON.stringify(kind)}`);
  const entries = entriesOf(existing);
  const base = schemaDefaults(schema);
  let label = name;
  if (!label) label = numberedName(recordsOf(entries), (n) => `${kindLabel(kind)} ${n}`);
  const id = freeId(label, idsOf(entries), 'output');
  if (!id) throw fail('invalid', `no free output id for ${JSON.stringify(label)}`);
  let fields = {};
  if (kind === 'stream') fields = { uri: `srt://0.0.0.0:${freeSrtPort(recordsOf(entries).map((rec) => rec?.uri), 9100)}` };
  else if (kind === 'record') fields = { file: `shared/recordings/${id}.ts` };
  else if (kind === 'screen') fields = { display: pinned(screens, base.display) };
  else if (kind === 'custom') fields = { stream: 'video', pipeline: CONSUMER_TEMPLATES.custom({ pipeline: CONSUMER_DRAFT }).pipeline };
  const record = { ...base, name: label, kind, ...fields };
  return { id, key: `playout/${channel}/output/${id}`, record };
}

/**
 * A new channel record from `{ name?, preset? ({ width, height }), existing? ([id, record] pairs), schema? }`.
 */
export function createChannel({ name, preset = {}, existing = [], schema = null } = {}) {
  const entries = entriesOf(existing);
  const base = schemaDefaults(schema);
  const order = nextOrder(recordsOf(entries));
  const label = name || numberedName(recordsOf(entries), (n) => `Channel ${n}`);
  const id = freeId(label, idsOf(entries), 'channel');
  if (!id) throw fail('invalid', `no free channel id for ${JSON.stringify(label)}`);
  const chosen = {};
  if (isObj(preset)) {
    if (preset.width !== undefined) chosen.width = preset.width;
    if (preset.height !== undefined) chosen.height = preset.height;
  }
  const record = { ...base, name: label, order, ...chosen };
  return { id, key: `channel/playout/${id}`, record };
}
