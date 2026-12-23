/**
 * A mix of the Playout extension as a desk: every layer is a channel (`ch/10` is layer 10) and the master is the main strip. It
 * speaks to that extension the way any client does, by the keys, requests and the meter stream its README lists, so one `address`
 * is the id of one of its mixes (`main`), and what is set here shows in Playout's own panels and the other way round.
 *
 * What it does not have, a desk says so by leaving it out: no buses, sends, pan, solo, effects, routing or scenes.
 *
 * Ranges and defaults are Playout's, read from its manifest in the catalog. Here is only what its fields are called on a desk.
 */
import { newerRevision } from '../../../../public/revision.js';
import { LEVEL, MAKES, OFF_DB } from '../../lib/model.js';

const TOKENS = 'svc/playout/*'; // alive while its backend runs
const MIXES = 'channel/playout/';
/** Playout's dB of silence. */
const FLOOR_DB = -200;
/** The layers from here on are its own, for stingers: it refuses any set of them. */
const RESERVED = 2000;
const REQUEST_MS = 3000;
/** The meter stream comes 20 times a second; without it for this long, no level is one. */
const SILENT_MS = 500;
const fail = (code, message) => Object.assign(new Error(message), { code });
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const tidy = (db) => Math.round(db * 100) / 100;

// ── what a key holds as parameters of a strip: { key, schema, read(held) → value, write(value, held) → what to change it to } ──
// `held` is what the key holds, a record with every field in place; only the fields of `write` are sent.

const level = (key) => ({ key, schema: LEVEL, read: (db = 0) => (db <= OFF_DB ? OFF_DB : tidy(db)), write: (db) => (db <= OFF_DB ? FLOOR_DB : db) });
const flag = (key) => ({ key, schema: { type: 'boolean' }, read: (on) => on === true, write: (on) => on });
const text = (key, maxLength) => ({ key, schema: { type: 'string', maxLength }, read: (held) => held ?? '', write: (held) => held });
const readOnly = (spec, read = spec.read) => ({ ...spec, schema: { ...spec.schema, readOnly: true }, read });

/** The equaliser's types by the names the desks here use, so that its curve is drawn and a preset is read the same way. */
const BAND_TYPES = { off: 'OFF', highPass: 'LCut', lowShelf: 'LShv', peaking: 'PEQ', highShelf: 'HShv', lowPass: 'HCut', bandPass: 'BPass', bandPassPeak: 'BPeak', notch: 'Notch', allPass: 'APass' };
const GATE_MODES = { gate: 'GATE', expander: 'EXP' };
const inverse = (names) => Object.fromEntries(Object.entries(names).map(([ours, theirs]) => [theirs, ours]));

const defaultsOf = (schema) => Object.fromEntries(Object.entries(schema.properties).map(([field, { default: value }]) => [field, value]));

/**
 * Everything of one mix as Map(strip parameter without its strip → spec), for a layer and for the master, with the neutral
 * record of each key that holds one. `properties` are those of Playout's manifest.
 */
export function describe(properties) {
  const of = (key) => properties[`playout/*/${key}`];
  const records = Object.fromEntries(['gate', 'comp', 'eq'].map((name) => [name, defaultsOf(of(`layer/*/${name}`))]));
  // Its own neutral equaliser has every band off. Four peaks at 0 dB sound the same, and a band moved here is heard at once.
  records.eq.bands = records.eq.bands.map((band) => ({ ...band, enabled: true, type: 'peaking' }));
  records.masterProcessor = defaultsOf(of('masterProcessor'));

  /** One number, switch or choice of a record; `names` are the desk's words for a choice. */
  const field = (key, schema, name, ui, { names = null, from = (v) => v, to = (v) => v } = {}) => {
    const { type, minimum, maximum } = schema.properties[name];
    const range = type === 'number' ? { minimum: Math.min(from(minimum), from(maximum)), maximum: Math.max(from(minimum), from(maximum)) } : {};
    const back = names && inverse(names);
    return {
      key,
      schema: { type, ...range, ...(names && { enum: schema.properties[name].enum.map((v) => names[v]) }), ...(ui && { 'x-ui': ui }) },
      read: (held) => (names ? names[held[name]] : from(held[name])),
      write: (value) => ({ [name]: names ? back[value] : to(value) }),
    };
  };
  const dB = (step = 0.5) => ({ step, unit: 'dB' });
  const ms = { step: 1, unit: 'ms' };
  const [gate, comp, eq, processor] = [of('layer/*/gate'), of('layer/*/comp'), of('layer/*/eq'), of('masterProcessor')];
  const negated = { from: (v) => -v || 0, to: (v) => -v || 0 };

  const layer = new Map([
    ['name', text('label', of('layer/*/label').maxLength)],
    ['fader', level('volume')],
    ['mute', flag('mute')],
    ['silenced', readOnly(flag('on'), (on) => on === false)],
    ['gate/on', field('gate', gate, 'enabled')],
    ['gate/mode', field('gate', gate, 'mode', null, { names: GATE_MODES })],
    // It opens at one level and closes at a lower one. A desk has one threshold, which takes the other along.
    ['gate/threshold', { ...field('gate', gate, 'openThreshold', dB()), write: (db, held) => ({ openThreshold: db, closeThreshold: Math.max(gate.properties.closeThreshold.minimum, db - apart(held)) }) }],
    ['gate/hysteresis', { key: 'gate', schema: { type: 'number', minimum: 0, maximum: gate.properties.openThreshold.maximum - gate.properties.closeThreshold.minimum, 'x-ui': dB() }, read: apart, write: (db, held) => ({ closeThreshold: Math.max(gate.properties.closeThreshold.minimum, held.openThreshold - db) }) }],
    ['gate/range', field('gate', gate, 'reduction', dB(1), negated)],
    ['gate/ratio', field('gate', gate, 'ratio', { step: 0.1 })],
    ['gate/attack', field('gate', gate, 'attack', ms)],
    ['gate/hold', field('gate', gate, 'hold', ms)],
    ['gate/release', field('gate', gate, 'release', ms)],
    ['dyn/on', field('comp', comp, 'enabled')],
    ['dyn/threshold', field('comp', comp, 'threshold', dB())],
    ['dyn/ratio', field('comp', comp, 'ratio', { step: 0.1 })],
    ['dyn/knee', field('comp', comp, 'knee', dB())],
    ['dyn/gain', field('comp', comp, 'makeupGain', dB())],
    ['dyn/attack', field('comp', comp, 'attack', ms)],
    ['dyn/release', field('comp', comp, 'release', ms)],
    ['eq/on', field('eq', eq, 'enabled')],
  ]);
  const band = eq.properties.bands.items;
  for (const i of records.eq.bands.keys()) {
    /** A field of band `i`: the bands are one list, so all of them go with it. */
    const inBand = (spec) => ({ ...spec, read: (held) => spec.read(held.bands[i]), write: (value, held) => ({ bands: held.bands.map((b, at) => (at === i ? { ...b, ...spec.write(value) } : b)) }) });
    const type = field('eq', band, 'type', null, { names: BAND_TYPES });
    const at = `eq/${i + 1}`;
    // Switched off, it keeps the type it had for Playout's own switch.
    layer.set(`${at}/type`, inBand({ ...type, read: (b) => (b.enabled ? type.read(b) : BAND_TYPES.off), write: (value) => (value === BAND_TYPES.off ? { enabled: false } : { enabled: true, ...type.write(value) }) }));
    layer.set(`${at}/gain`, inBand(field('eq', band, 'gain', dB(0.1))));
    layer.set(`${at}/freq`, inBand(field('eq', band, 'frequency', { scale: 'log', unit: 'Hz' })));
    layer.set(`${at}/q`, inBand(field('eq', band, 'q', { scale: 'log' })));
  }
  const presets = processor.properties.preset.enum;
  const master = new Map([
    ['name', readOnly(text('', 80), (mix) => mix?.name ?? '')], // the mix's own record, which Playout's panels edit
    ['fader', level('master')],
    ['mute', flag('masterMute')],
    ['loudness/on', field('masterProcessor', processor, 'enabled')],
    ['loudness/preset', { ...field('masterProcessor', processor, 'preset'), schema: { type: 'string', enum: presets, 'x-ui': { labels: Object.fromEntries(presets.map((id) => [id, `loudness.${id}`])) } } }],
    ['loudness/gain', field('masterProcessor', processor, 'inputGain', dB())],
  ]);
  return { layer, master, records };
}
/** How far under its opening level a gate closes. */
function apart({ openThreshold, closeThreshold }) {
  return tidy(Math.max(0, openThreshold - closeThreshold));
}

/** A byte of the meter stream in dBFS: 255 is full scale, and 0 is −60 or less. */
const levelOf = (byte) => (byte ? (byte / 255) * 60 - 60 : -Infinity);

/** Whether its backend runs: a follower of `onGone()` as { ready → boolean, off }. */
function followBackend(bus, onGone) {
  const running = new Set();
  let known = false;
  const off = bus.alive(TOKENS, (token, alive) => {
    if (alive) running.add(token);
    else running.delete(token);
    if (known && !running.size) onGone();
  });
  return { off, ready: off.ready.then(() => (known = true) && running.size > 0) };
}

export default {
  type: 'playout',
  label: MAKES.playout,
  target: (address) => (/^\s*([A-Za-z0-9][\w-]{0,63})\s*$/.exec(address ?? '') ? { host: address.trim() } : null),

  async nearby({ bus, kv }) {
    const backend = followBackend(bus, () => {});
    try {
      if (!(await backend.ready)) return [];
      const mixes = [...(await kv.getAll(`${MIXES}*`))].map(([key, mix]) => ({ address: key.slice(MIXES.length), ...mix }));
      return mixes.sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map(({ address, name }) => ({ type: 'playout', name: name ?? address, model: MAKES.playout, firmware: '', serial: '', address }));
    } finally {
      backend.off();
    }
  },

  async connect({ host, bus, kv, onReport, onEvent, onClose }) {
    const prefix = `playout/${host}/`;
    const mixKey = MIXES + host;
    const held = new Map(); // key → { value, revision }, as it was last heard of
    const writing = new Map(); // key → its last write, which the next one builds on
    const offs = [];
    let connected = false;
    let closed = false;

    function close(why = 'closed') {
      if (closed) return;
      closed = true;
      for (const off of offs) off();
      onClose(why);
    }

    let specs;
    /** `ch/10/gate/on` as { key, spec, record }, or null for one that is not there; `record` is the neutral one of a key that holds one. */
    function find(param) {
      const [, kind, n, leaf] = /^(ch|main)\/(\d+)\/(.+)$/.exec(param) ?? [];
      if (kind === 'main' ? n !== '1' : !numbers.includes(Number(n))) return null;
      const spec = specs[kind === 'main' ? 'master' : 'layer'].get(leaf);
      return spec ? { spec, key: keyOf(kind, n, spec.key), record: specs.records[spec.key] } : null;
    }
    const keyOf = (kind, n, name) => (kind === 'ch' ? `${prefix}layer/${n}/${name}` : name ? prefix + name : mixKey);
    const holds = (key, record) => {
      const value = held.get(key)?.value;
      return record ? { ...record, ...(isObject(value) && value) } : value;
    };
    const valueOf = ({ spec, key, record }) => spec.read(holds(key, record));

    let numbers = []; // of the layers there are: one is there while it has a key
    let desk;
    /** Looks which layers there are; true when they are others than before. */
    function look() {
      const now = [...new Set([...held].filter(([, { value }]) => value !== undefined).map(([key]) => layerOf(key)).filter((n) => n && n < RESERVED))].sort((a, b) => a - b);
      if (desk && now.join() === numbers.join()) return false;
      numbers = now;
      desk = {
        type: 'playout',
        mix: host,
        strips: { ch: { numbers, has: ['name', 'fader', 'mute', 'silenced'], detail: true, silencedBy: 'layer' }, main: { count: 1, has: ['name', 'fader', 'mute'], detail: true } },
        colors: [],
      };
      return true;
    }
    const layerOf = (key) => (key.startsWith(`${prefix}layer/`) ? Number(key.split('/')[3]) : 0);

    /** What a key holds now. A reply and the storage both tell, and the older of the two may come last. */
    function hear(key, value, revision) {
      const before = held.get(key);
      if (before && revision && newerRevision(before.revision, revision)) return;
      held.set(key, { value, revision });
      if (!connected) return;
      if (key === mixKey && value === undefined) return close(`there is no mix ${host} any more`);
      if (look()) onEvent('desk');
      const n = layerOf(key);
      const [strip, list, name] = n ? [`ch/${n}`, specs.layer, key.split('/')[4]] : ['main/1', specs.master, key === mixKey ? '' : key.slice(prefix.length)];
      if (n && !numbers.includes(n)) return;
      for (const [leaf, spec] of list) if (spec.key === name) onReport(`${strip}/${leaf}`, spec.read(holds(key, specs.records[name])));
    }

    /** Puts one parameter into the key that has it, after whatever is on its way there: its other fields stay as they are then. */
    async function put({ spec, key, record }, value) {
      const change = spec.write(value, holds(key, record));
      const [body, parameters] = !record ? [change, ''] : held.get(key)?.value === undefined ? [{ ...record, ...change }, ''] : [change, 'merge'];
      const reply = await bus.request(`set/${key}`, body, { timeout: REQUEST_MS, ...(parameters && { parameters }) });
      hear(key, reply.value, reply.revision);
      return valueOf({ spec, key, record });
    }

    try {
      const backend = followBackend(bus, () => close('Playout is not running'));
      offs.push(backend.off);
      if (!(await backend.ready)) throw fail('offline', 'Playout is not running');
      const properties = (await kv.get('catalog/playout'))?.manifest?.properties;
      if (!properties) throw fail('offline', 'Playout is not in the catalog');
      specs = describe(properties);
      const watches = [mixKey, `${prefix}*`, `${prefix}layer/**`].map((pattern) => kv.watch(pattern, (key, value, meta) => hear(key, value, meta?.revision)));
      offs.push(...watches);
      await Promise.all(watches.map((watch) => watch.ready));
      if (!held.get(mixKey)?.value) throw fail('not-found', `Playout has no mix ${host}`);
      if (closed) throw fail('offline', 'Playout is not running');
    } catch (err) {
      close(err.message);
      throw err;
    }
    look();
    connected = true;

    /** Every answer is a report too, as from any desk. */
    const read = async (param) => {
      const found = find(param);
      if (!found) return undefined;
      const value = valueOf(found);
      onReport(param, value);
      return value;
    };
    return {
      get desk() {
        return desk;
      },
      identity: { name: held.get(mixKey).value.name ?? host, model: MAKES.playout, firmware: '', serial: '' },
      locked: false,
      close,
      sync: (params) => Promise.all(params.map(read)),
      define: async (param) => find(param)?.spec.schema ?? null,
      read,
      write(param, value) {
        const found = find(param);
        if (!found) throw fail('not-found', `there is no ${param} any more`);
        const done = (writing.get(found.key) ?? Promise.resolve()).then(() => put(found, value));
        const settled = done.catch(() => {}).then(() => writing.get(found.key) === settled && writing.delete(found.key));
        writing.set(found.key, settled);
        return done;
      },
      detail: async (strip) => new Map([...specs[strip === 'main/1' ? 'master' : 'layer']].filter(([, { schema }]) => !schema.readOnly).map(([leaf, { schema }]) => [`${strip}/${leaf}`, schema])),
      scenes: async () => ({ show: '', index: null, list: [] }),
      async recall() {
        throw fail('unsupported', 'Playout has no scenes');
      },
      /** The level behind each fader. A frame has the layers with a picture, or one waiting, from the lowest up, and the master last. */
      meters(onLevels) {
        let heard = Date.now();
        const silence = () => onLevels([...numbers.map((n) => ['ch', n, { out: null }]), ['main', 1, { out: null }]]);
        const off = bus.subscribe(`${prefix}@meter`, (frame) => {
          const count = (frame?.length ?? 0) / 4;
          if (count < 1 || !Number.isInteger(count)) return;
          heard = Date.now();
          const out = (i) => ({ out: Math.max(levelOf(frame[i * 4]), levelOf(frame[i * 4 + 1])) });
          const metered = [...held].filter(([key, { value }]) => key.startsWith(`${prefix}layer/`) && key.endsWith('/live') && (value?.producer || value?.next)).map(([key]) => layerOf(key)).sort((a, b) => a - b);
          // One of another number of layers is from before a change: whose level is whose cannot be told.
          const layers = metered.length === count - 1 ? numbers.map((n) => ['ch', n, metered.includes(n) ? out(metered.indexOf(n)) : { out: null }]) : [];
          onLevels([...layers, ['main', 1, out(count - 1)]]);
        });
        const timer = setInterval(() => {
          if (!heard || Date.now() - heard <= SILENT_MS) return;
          heard = 0;
          silence();
        }, SILENT_MS);
        return () => {
          clearInterval(timer);
          off();
        };
      },
    };
  },
};
