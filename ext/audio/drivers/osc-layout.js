/**
 * The parameters of the X32/M32 and of the X-Air/M-Air: where each is, and between which values. From "Unofficial X32/M32 OSC
 * Remote Protocol" (P.-G. Maillot, firmware 4) and the X-Air parameter list 1.14; the two families share most of it.
 *
 * On the wire a float is a position 0…1 on its parameter's scale; here it is the value itself.
 */
import { LEVEL, OFF_DB, dbToPosition, along, takesOf } from '../lib/model.js';
import { flag, muted } from './table.js';
import { GEQ_HZ, INSERT_MODELS, MODELS, MODEL_NAMES, parametersOf } from './osc-effects.js';
import { createReductions } from './osc-reduction.js';

const two = (n) => String(n).padStart(2, '0');
const range = (n) => Array.from({ length: n }, (_, i) => i + 1);

// ── codecs ──

const tidy = (v) => Number(v.toPrecision(4));
const lin = (min, max, step, unit) => ({
  type: 'f',
  schema: { type: 'number', minimum: min, maximum: max, 'x-ui': { step, ...(unit && { unit }) } },
  from: (raw) => tidy(min + Math.round((raw * (max - min)) / step) * step),
  to: (value) => (value - min) / (max - min),
});
/** `from` may be the larger end: the width of a filter falls as its position rises. */
const log = (first, last, unit) => ({
  type: 'f',
  schema: { type: 'number', minimum: Math.min(first, last), maximum: Math.max(first, last), 'x-ui': { scale: 'log', ...(unit && { unit }) } },
  from: (raw) => Number((first * (last / first) ** raw).toPrecision(3)),
  to: (value) => Math.log(value / first) / Math.log(last / first),
});
const FADER_LAW = [[0, -90], [0.0625, -60], [0.25, -30], [0.5, -10], [1, 10]];
const level = {
  type: 'f',
  schema: LEVEL,
  from: (raw) => (raw <= 0 ? OFF_DB : Math.round(along(FADER_LAW, raw, 0, 1) * 100) / 100),
  to: (value) => (value <= -90 ? 0 : dbToPosition(value)),
};
const choice = (items) => ({ type: 'i', schema: { type: 'string', enum: items }, from: (raw) => items[raw], to: (value) => items.indexOf(value) });
const number = (items, unit = '') => ({
  type: 'i',
  schema: { type: 'number', enum: items, gddOptions: { labels: Object.fromEntries(items.map((v) => [v, `${v}${unit}`])) } },
  from: (raw) => items[raw],
  to: (value) => items.indexOf(value),
});
const text = (max) => ({ type: 's', schema: { type: 'string', maxLength: max }, from: (raw) => (typeof raw === 'string' ? raw : undefined), to: (value) => value });
/** The groups a strip is in: one bit each on the desk, a list of numbers here. */
const members = (count) => ({
  type: 'i',
  schema: { type: 'array', items: { type: 'integer', enum: range(count) } },
  from: (raw) => range(count).filter((n) => raw & (1 << (n - 1))),
  to: (value) => value.reduce((bits, n) => bits | (1 << (n - 1)), 0),
});
const on = { type: 'i', ...flag };
const mute = { type: 'i', ...muted };
const color = { type: 'i', schema: { type: 'integer', minimum: 0, maximum: 15 }, from: (raw) => raw, to: (value) => value };

// ── processors ──

const FILTERS = ['LC6', 'LC12', 'HC6', 'HC12', '1.0', '2.0', '3.0', '5.0', '10.0'];
const EQ_TYPES = ['LCut', 'LShv', 'PEQ', 'VEQ', 'HShv', 'HCut'];
const CROSSOVERS = ['BU6', 'BU12', 'BS12', 'LR12', 'BU18', 'BU24', 'BS24', 'LR24'];
const eq = (bands, types = EQ_TYPES) => [
  ['eq/on', 'eq/on', on],
  ...range(bands).flatMap((b) => [
    [`eq/${b}/type`, `eq/${b}/type`, choice(types)],
    [`eq/${b}/gain`, `eq/${b}/g`, lin(-15, 15, 0.25, 'dB')],
    [`eq/${b}/freq`, `eq/${b}/f`, log(20, 20000, 'Hz')],
    [`eq/${b}/q`, `eq/${b}/q`, log(10, 0.3)],
  ]),
];
const times = (at) => [
  [`${at}/attack`, `${at}/attack`, lin(0, 120, 1, 'ms')],
  [`${at}/hold`, `${at}/hold`, log(0.02, 2000, 'ms')],
  [`${at}/release`, `${at}/release`, log(5, 4000, 'ms')],
];
const keyFilter = (at) => [
  [`${at}key/on`, `${at}/filter/on`, on],
  [`${at}key/type`, `${at}/filter/type`, choice(FILTERS)],
  [`${at}key/freq`, `${at}/filter/f`, log(20, 20000, 'Hz')],
];
const gate = (modes, sources) => [
  ['gate/on', 'gate/on', on],
  ['gate/mode', 'gate/mode', choice(modes)],
  ['gate/threshold', 'gate/thr', lin(-80, 0, 0.5, 'dB')],
  ['gate/range', 'gate/range', lin(3, 60, 1, 'dB')],
  ...times('gate'),
  ['gatekey/source', 'gate/keysrc', choice(sources)],
  ...keyFilter('gate'),
];
const dyn = ({ sources, position, mix }) => [
  ['dyn/on', 'dyn/on', on],
  ['dyn/mode', 'dyn/mode', choice(['COMP', 'EXP'])],
  ['dyn/threshold', 'dyn/thr', lin(-60, 0, 0.5, 'dB')],
  ['dyn/ratio', 'dyn/ratio', number([1.1, 1.3, 1.5, 2, 2.5, 3, 4, 5, 7, 10, 20, 100], ':1')],
  ['dyn/knee', 'dyn/knee', lin(0, 5, 1)],
  ['dyn/gain', 'dyn/mgain', lin(0, 24, 0.5, 'dB')],
  ...times('dyn'),
  ['dyn/mix', 'dyn/mix', lin(0, 100, mix, '%')],
  ['dyn/detector', 'dyn/det', choice(['PEAK', 'RMS'])],
  ['dyn/envelope', 'dyn/env', choice(['LIN', 'LOG'])],
  ['dyn/auto', 'dyn/auto', on],
  ...(position ? [['dyn/position', 'dyn/pos', choice(['PRE', 'POST'])]] : []),
  ...(sources ? [['dynkey/source', 'dyn/keysrc', choice(sources)]] : []),
  ...keyFilter('dyn'),
];
const insert = (effects, position) => [
  ['insert/on', 'insert/on', on],
  ['insert/effect', 'insert/sel', choice(effects)],
  ...(position ? [['insert/position', 'insert/pos', choice(['PRE', 'POST'])]] : []),
];
/** Name, color, level: what every strip has. A DCA keeps its fader and switch beside its name, the others under `mix/`. */
const strip = (max, mix = 'mix/') => [
  ['name', 'config/name', text(max)],
  ['color', 'config/color', color],
  ['fader', `${mix}fader`, level],
  ['mute', `${mix}on`, mute],
];
const pan = ['pan', 'mix/pan', lin(-100, 100, 2)];
const groups = (dcas, mutes) => [
  ['dcas', 'grp/dca', members(dcas)],
  ['mutegroups', 'grp/mute', members(mutes)],
];

const COLORS = ['#5b6470', '#c8413b', '#3f9d4b', '#d0b52c', '#3b7dd8', '#b04fa8', '#25a5a5', '#c9d1d9'];
const NAMED = ['name', 'color', 'fader', 'mute', 'solo'];
const FULL = [...NAMED, 'pan'];
/** With the effect a strip has inserted, so an effect can tell where it is heard. */
const INSERTS = [...FULL, 'insert/effect'];

const describe = (type, strips, { effects, patches, scenes, rta }) => ({ type, rta, colors: [...COLORS, ...COLORS], scenes: { ...scenes, names: true }, strips, effects: { count: effects, names: MODEL_NAMES, takes: createReductions(type).names }, patches });

// ── effects ──

const model = (models) => {
  const codec = choice(models);
  return { ...codec, schema: { ...codec.schema, title: 'Model', gddOptions: { labels: Object.fromEntries(models.map((m) => [m, MODEL_NAMES[m]])) } } };
};
/** `preDelay` as "Pre delay": an effect's parameters are named as on the desk, in no catalog. */
const titleOf = (name) => name.split('/').at(-1).replace(/([A-Z]|\d+)/g, ' $1').toLowerCase().trim().replace(/^./, (c) => c.toUpperCase()).replace(/ q$/, ' Q');
function effectCodec(name, [first, last, steps, unit]) {
  const codec = first === true ? on : Array.isArray(first) ? choice(first) : steps < 0 ? log(first, last, unit) : lin(first, last, (last - first) / (steps - 1), unit);
  return { ...codec, schema: { title: titleOf(name), ...codec.schema } };
}
/** What a slot holding `model` has, as [parameter, { address, codec }]. */
const effectParameters = (n, held) => parametersOf(held).map(([name, number, row]) => [`rack/${n}/par/${name}`, { address: `/fx/${n}/par/${two(number)}`, codec: effectCodec(name, row) }]);

/** Collects the parameters: `add(strip, base address, rows, solo switch)`. */
function collector() {
  const specs = new Map();
  const put = (param, address, codec) => specs.set(param, { address, codec });
  return {
    specs,
    put,
    add(id, base, rows, solo) {
      for (const [leaf, at, codec] of rows) put(`${id}/${leaf}`, `${base}/${at}`, codec);
      if (solo) put(`${id}/solo`, `/-stat/solosw/${two(solo)}`, on);
    },
  };
}

// ── the analyser ──

/** Ten bands in an octave from 20 Hz, on both families: tones on an X32 agree within a third of a band, and the X-Air has as many. */
const RTA_BANDS = { bands: 100, from: 20, to: 20 * 2 ** 9.9 };
const RTA_TAP = choice(['PRE EQ', 'POST EQ']);
const RTA_DECAY = log(0.25, 16, 's');
const only = (from) => ({ type: 'i', schema: { type: 'string', readOnly: true }, from });

// ── patches ──

const spread = (name, from, to, size) => range((to - from + 1) / size).map((i) => `${name} ${from + (i - 1) * size}–${from + i * size - 1}`);
/** Every other one: a block of four sits in the first or the second half of its eight. */
const half = (list, odd) => list.filter((_, i) => (i % 2 === 1) === odd);
/** Strips as what a socket can get: by their address, so the panel shows their name. */
const strips = (kind, n) => range(n).map((i) => `${kind}/${i}`);
const titled = (title, codec) => ({ ...codec, schema: { title, ...codec.schema } });

// ── X32 and M32 ──

function x32() {
  const reductions = createReductions('x32');
  const fx = (n) => range(n).flatMap((i) => [`FX${i}L`, `FX${i}R`]);
  const buses = range(16).map((n) => `Bus ${two(n)}`);
  const sources = ['OFF', ...range(32).map((n) => `In ${two(n)}`), ...range(6).map((n) => `Aux ${n}`), 'USB L', 'USB R', ...fx(4), ...buses];
  const inserts = ['OFF', ...fx(8), ...range(6).map((n) => `AUX${n}`)];
  /** Sends go out in pairs: the odd one has the tap point and the pan of both. */
  const sends = (to, count, taps) =>
    range(count).flatMap((n) => [
      [`send/${to}/${n}/on`, `mix/${two(n)}/on`, on],
      [`send/${to}/${n}/level`, `mix/${two(n)}/level`, level],
      ...(n % 2 ? [[`send/${to}/${n}/tap`, `mix/${two(n)}/type`, choice(taps)], [`send/${to}/${n}/pan`, `mix/${two(n)}/pan`, lin(-100, 100, 2)]] : []),
    ]);
  const TAPS = ['IN', 'PRE EQ', 'POST EQ', 'PRE', 'POST', 'GRP'];
  const toMain = [['send/main/1/on', 'mix/st', on], ['send/main/2/on', 'mix/mono', on], ['send/main/2/level', 'mix/mlevel', level]];
  const input = [...strip(12), pan, ...groups(8, 6), ...eq(4), ...sends('bus', 16, TAPS), ...toMain];
  const trim = [['input/trim', 'preamp/trim', lin(-18, 18, 0.25, 'dB')], ['input/invert', 'preamp/invert', on], ['source/input', 'config/source', choice(sources)]];
  const wide = [...EQ_TYPES, ...CROSSOVERS];
  const output = (types, keys) => [...strip(12), ...groups(8, 6), ...eq(6, types), ...dyn({ sources: keys, position: true, mix: 5 }), ...insert(inserts, true)];

  const { specs, put, add } = collector();
  for (const n of range(32))
    add(`ch/${n}`, `/ch/${two(n)}`, [
      ...input,
      ...trim,
      ['filter/lowcut', 'preamp/hpon', on],
      ['filter/lowcutFreq', 'preamp/hpf', log(20, 400, 'Hz')],
      ['filter/lowcutSlope', 'preamp/hpslope', choice(['12', '18', '24'])],
      ...gate(['EXP2', 'EXP3', 'EXP4', 'GATE', 'DUCK'], sources),
      ...dyn({ sources, position: true, mix: 5 }),
      ...insert(inserts, true),
      ['delay/on', 'delay/on', on],
      ['delay/time', 'delay/time', lin(0.3, 500, 0.1, 'ms')],
      ...(n <= 8 ? [['automix/group', 'automix/group', choice(['OFF', 'X', 'Y'])], ['automix/weight', 'automix/weight', lin(-12, 12, 0.5, 'dB')]] : []),
    ], n);
  for (const n of range(8)) add(`aux/${n}`, `/auxin/${two(n)}`, [...input, ...trim], 32 + n);
  for (const n of range(8)) add(`fx/${n}`, `/fxrtn/${two(n)}`, input, 40 + n);
  for (const n of range(16)) add(`bus/${n}`, `/bus/${two(n)}`, [...output(EQ_TYPES, sources), pan, ...sends('mtx', 6, TAPS.slice(0, 5)), ...toMain], 48 + n);
  for (const n of range(6)) add(`mtx/${n}`, `/mtx/${two(n)}`, output(wide), 64 + n);
  add('main/1', '/main/st', [...output(wide), pan, ...sends('mtx', 6, TAPS.slice(0, 5))], 71);
  add('main/2', '/main/m', [...output(wide), ...sends('mtx', 6, TAPS.slice(0, 5))], 72);
  for (const n of range(8)) add(`dca/${n}`, `/dca/${n}`, strip(12, ''), 72 + n);
  for (const n of range(6)) put(`mgrp/${n}/mute`, `/config/mute/${n}`, on);
  // What an output or a personal mixer gets, and where on the way it is taken.
  const outputs = choice(['OFF', 'Main L', 'Main R', 'main/2', ...strips('bus', 16), ...strips('mtx', 6), ...strips('ch', 32), ...strips('aux', 8), ...strips('fx', 8), 'Monitor L', 'Monitor R', 'Talkback']);
  const taken = choice(['IN/LC', 'IN/LC+M', '<-EQ', '<-EQ+M', 'EQ->', 'EQ->+M', 'PRE', 'PRE+M', 'POST']);
  for (const [i, [at, count]] of [['main', 16], ['aux', 6], ['p16', 16], ['aes', 2], ['rec', 2]].entries())
    for (const n of range(count)) {
      const [param, base] = [`patch/${i + 1}/to/${n}`, `/outputs/${at}/${two(n)}`];
      put(`${param}/source`, `${base}/src`, outputs);
      put(`${param}/tap`, `${base}/pos`, taken);
      if (at !== 'rec') put(`${param}/invert`, `${base}/invert`, on);
      if (at === 'main') put(`${param}/delayOn`, `${base}/delay/on`, on), put(`${param}/delay`, `${base}/delay/time`, lin(0.3, 500, 0.1, 'ms'));
    }
  const jacks = ['OFF', ...range(32).map((n) => `Local ${n}`), ...range(48).map((n) => `AES50 A ${n}`), ...range(48).map((n) => `AES50 B ${n}`), ...range(32).map((n) => `Card ${n}`), ...range(6).map((n) => `Aux in ${n}`), 'Talkback int.', 'Talkback ext.'];
  const user = choice(jacks);
  const userOut = choice([...jacks, ...range(16).map((n) => `Output ${n}`), ...range(16).map((n) => `P16 ${n}`), ...range(6).map((n) => `Aux ${n}`), 'Monitor L', 'Monitor R']);
  for (const n of range(48)) put(`patch/6/to/${n}/source`, `/config/userrout/out/${two(n)}`, userOut);
  for (const n of range(32)) put(`patch/7/to/${n}/source`, `/config/userrout/in/${two(n)}`, user);
  // Signals go in blocks of eight, on the desk's own outputs of four.
  const eights = (size) => [spread('Local', 1, 32, size), spread('AES50 A', 1, 48, size), spread('AES50 B', 1, 48, size), spread('Card', 1, 32, size)];
  const inputs = choice([...eights(8), spread('User in', 1, 32, 8)].flat());
  const auxes = choice(['Aux in 1–6', ...['Local', 'AES50 A', 'AES50 B', 'Card', 'User in'].flatMap((name) => [2, 4, 6].map((n) => `${name} 1–${n}`))]);
  const digital = choice([...eights(8), spread('Output', 1, 16, 8), spread('P16', 1, 16, 8), 'Aux 1–6 + monitor', 'Aux in 1–6 + talkback', spread('User out', 1, 48, 8), spread('User in', 1, 32, 8)].flat());
  const analog = (odd) => choice([...eights(4).map((l) => half(l, odd)), half(spread('Output', 1, 16, 4), odd), half(spread('P16', 1, 16, 4), odd), 'Aux + control room', 'Aux + talkback', half(spread('User out', 1, 48, 4), odd), half(spread('User in', 1, 32, 4), odd)].flat());
  put('patch/8/alt', '/config/routing/routswitch', on);
  const block = (id, title, span, codec) => put(`patch/8/to/${`${id}-${span}`.toLowerCase()}/source`, `/config/routing/${id}/${span}`, titled(`${title} ${span.replace('-', '–').toLowerCase()}`, codec));
  for (const [id, title] of [['IN', 'Inputs'], ['PLAY', 'Second inputs']]) {
    for (const span of ['1-8', '9-16', '17-24', '25-32']) block(id, title, span, inputs);
    block(id, title, 'AUX', auxes);
  }
  for (const [i, span] of ['1-4', '5-8', '9-12', '13-16'].entries()) block('OUT', 'XLR outputs', span, analog(i % 2 === 1));
  for (const [id, title] of [['AES50A', 'AES50 A'], ['AES50B', 'AES50 B']]) for (const span of ['1-8', '9-16', '17-24', '25-32', '33-40', '41-48']) block(id, title, span, digital);
  for (const span of ['1-8', '9-16', '17-24', '25-32']) block('CARD', 'Card', span, digital);
  const feeds = ['INS', ...range(16).map((n) => `MIX${n}`), 'M/C'];
  for (const n of range(8)) {
    put(`rack/${n}/model`, `/fx/${n}/type`, model(n <= 4 ? MODELS : INSERT_MODELS));
    if (n <= 4) for (const [side, at] of [['left', 'l'], ['right', 'r']]) put(`rack/${n}/source/${side}`, `/fx/${n}/source/${at}`, choice(feeds));
  }

  // The analyser has a setting of its own, which moves it only while the desk shows its page, and the desk's EQ screens move it
  // too: what it listens to in truth is a number that counts the same signals another way, 98 higher after the equaliser. A set
  // of either goes there as well.
  const listens = [...strips('ch', 32), ...strips('aux', 8), ...strips('fx', 8), ...strips('bus', 16), ...strips('mtx', 6), 'main/1', 'main/2'];
  const heard = [...listens, 'Monitor'];
  put('rta/1/source', '/-prefs/rta/source', choice(['OFF', 'Monitor', ...listens]));
  put('rta/1/tap', '/-prefs/rta/pos', RTA_TAP);
  put('rta/1/detector', '/-prefs/rta/det', choice(['PEAK', 'RMS']));
  put('rta/1/decay', '/-prefs/rta/decay', RTA_DECAY);
  put('rta/1/now', '/-stat/rtasource', only((raw) => heard[raw % 98]));
  put('rta/1/nowTap', '/-stat/rtasource', only((raw) => (raw < 98 ? 'PRE EQ' : 'POST EQ')));

  const to = ['on', 'level'];
  return {
    specs,
    desk: describe('x32', {
      ch: { count: 32, has: INSERTS, detail: true, sends: { bus: to } },
      aux: { count: 8, has: FULL, detail: true, sends: { bus: to } },
      fx: { count: 8, has: FULL, detail: true, sends: { bus: to } },
      bus: { count: 16, has: INSERTS, detail: true, sends: { mtx: to } },
      main: { count: 2, has: INSERTS, detail: true, sends: { mtx: to } },
      mtx: { count: 6, has: [...NAMED, 'insert/effect'], detail: true },
      dca: { count: 8, has: NAMED },
      mgrp: { count: 6, has: ['mute'] },
    }, { effects: 8, patches: ['xlr', 'aux', 'p16', 'aes', 'recorder', 'userOut', 'userIn', 'blocks'], scenes: { min: 0, max: 99 }, rta: { ...RTA_BANDS, has: ['source', 'tap', 'now', 'nowTap'], kinds: ['ch', 'aux', 'fx', 'bus', 'mtx', 'main'] } }),
    effects: effectParameters,
    /** Which preamp a channel has: the desk answers with its number, or −1. */
    preamp: { ask: (kind, n) => (kind === 'ch' ? `/-ha/${two(n - 1)}/index` : kind === 'aux' ? `/-ha/${two(31 + n)}/index` : null), at: (index) => (index >= 0 && index < 128 ? `/headamp/${String(index).padStart(3, '0')}` : null), moves: /^\/((ch|auxin)\/\d+\/config\/source|config\/routing\/.+|config\/userrout\/in\/\d+)$/ },
    scenes: {
      current: '/-show/prepos/current',
      show: '/-show/showfile/show/name',
      load: '/-action/goscene',
      /** Goes back to −1 when a scene is loaded, by whomever; `current` stays as it is while the desk shows cues. */
      done: '/-action/goscene',
      slots: range(100).map((n) => n - 1),
      used: (i) => `/-show/showfile/scene/${String(i).padStart(3, '0')}/hasdata`,
      name: (i) => `/-show/showfile/scene/${String(i).padStart(3, '0')}/name`,
      /** The desk's scene page may be set to list cues or snippets: its number is no scene's then. */
      valid: ['/-prefs/show_control', 1],
      list: /^\/-show\//,
    },
    meters: {
      // Floats, linear; only channels and buses tell what their gate and dynamics take away.
      '/meters/1': (v) => range(32).map((n) => ['ch', n, { in: gainDb(v[n - 1]), gate: gainDb(v[31 + n]), dyn: gainDb(v[63 + n]) }]),
      '/meters/13': (v) => [...range(8).map((n) => ['aux', n, { in: gainDb(v[31 + n]) }]), ...range(8).map((n) => ['fx', n, { in: gainDb(v[39 + n]) }])],
      '/meters/2': (v) => [
        ...range(16).map((n) => ['bus', n, { out: gainDb(v[n - 1]), dyn: gainDb(v[24 + n]) }]),
        ...range(6).map((n) => ['mtx', n, { out: gainDb(v[15 + n]), dyn: gainDb(v[40 + n]) }]),
        ['main', 1, { out: gainDb(Math.max(v[22], v[23])), dyn: gainDb(v[47]) }],
        ['main', 2, { out: gainDb(v[24]), dyn: gainDb(v[48]) }],
      ],
    },
    // Two sends and two returns of each unit, and the ten words of its state.
    effectMeters: {
      '/meters/9': (v) => range(8).map((n) => ['rack', n, sides(v.slice(4 * n - 4, 4 * n).map(gainDb))]),
      '/meters/14': (v, unitOf) => range(8).map((n) => ['rack', n, takesOf(reductions.read(v.slice(10 * n - 10, 10 * n), unitOf(n)))]),
    },
    floats: true,
    spectrum: '/meters/15',
    listen: (source, tap) => (heard.includes(source) ? ['/-stat/rtasource', [['i', heard.indexOf(source) + (tap === 'POST EQ' ? 98 : 0)]]] : null),
  };
}
const sides = ([inL, inR, outL, outR]) => ({ inL, inR, outL, outR });
const gainDb = (linear) => (linear > 0 ? 20 * Math.log10(linear) : -127);

// ── X-Air and M-Air ──

function xair() {
  const reductions = createReductions('xair');
  const sources = ['SELF', ...range(16).map((n) => `Ch ${two(n)}`), ...range(6).map((n) => `Bus ${n}`)];
  const inserts = ['OFF', ...range(4).flatMap((n) => [`FX${n}A`, `FX${n}B`])];
  const TAPS = ['IN', 'PRE EQ', 'POST EQ', 'PRE', 'POST', 'GRP'];
  /** The desk writes the bands of its buses as it shows them. */
  const GEQ_NAMES = GEQ_HZ.map((hz) => (hz === 31 ? '31.5' : hz < 1000 ? String(hz) : String(hz / 1000).replace(/^(\d+)\.?/, '$1k')));
  const inputs = [...range(16).map((n) => `In ${two(n)}`), 'Line L', 'Line R', 'OFF'];
  const send = (to, n, at) => [
    [`send/${to}/${n}/level`, `mix/${two(at)}/level`, level],
    [`send/${to}/${n}/tap`, `mix/${two(at)}/tap`, choice(TAPS)],
    ...(to === 'bus' && n % 2 ? [[`send/${to}/${n}/pan`, `mix/${two(at)}/pan`, lin(-100, 100, 2)]] : []),
  ];
  const input = [...strip(16), pan, ...groups(4, 4), ...eq(4), ...range(6).flatMap((n) => send('bus', n, n)), ...range(4).flatMap((n) => send('fxs', n, 6 + n)), ['send/main/1/on', 'mix/lr', on], ['input/trim', 'preamp/rtntrim', lin(-18, 18, 0.25, 'dB')], ['source/useUsb', 'preamp/rtnsw', on]];
  const output = [...strip(16), pan, ...eq(6), ['eq/mode', 'eq/mode', choice(['PEQ', 'GEQ', 'TEQ'])], ...GEQ_HZ.map((hz, i) => [`geq/${hz}`, `geq/${GEQ_NAMES[i]}`, lin(-15, 15, 0.5, 'dB')])];

  const { specs, put, add } = collector();
  for (const n of range(16))
    add(`ch/${n}`, `/ch/${two(n)}`, [
      ...input,
      ['input/invert', 'preamp/invert', on],
      ['source/input', 'config/insrc', choice(inputs)],
      ['source/usb', 'config/rtnsrc', choice(range(18).map((i) => `USB ${two(i)}`))],
      ['filter/lowcut', 'preamp/hpon', on],
      ['filter/lowcutFreq', 'preamp/hpf', log(20, 400, 'Hz')],
      ...gate(['GATE', 'EXP2', 'EXP3', 'EXP4', 'DUCK'], sources),
      ...dyn({ sources, mix: 2 }),
      ...insert(inserts),
      ['automix/group', 'automix/group', choice(['OFF', 'X', 'Y'])],
      ['automix/weight', 'automix/weight', lin(-12, 12, 0.5, 'dB')],
    ], n);
  add('aux/1', '/rtn/aux', input, 17);
  for (const n of range(4)) add(`fx/${n}`, `/rtn/${n}`, input, 17 + n);
  for (const n of range(6)) add(`bus/${n}`, `/bus/${n}`, [...output, ...dyn({ sources, mix: 2 }), ...insert(inserts), ...groups(4, 4), ['send/main/1/on', 'mix/lr', on]], 39 + n);
  for (const n of range(4)) add(`fxs/${n}`, `/fxsend/${n}`, [...strip(16), ...groups(4, 4)], 45 + n);
  add('main/1', '/lr', [...output, ...dyn({ mix: 2 }), ...insert(['OFF', 'FX1', 'FX2', 'FX3', 'FX4'])], 50);
  for (const n of range(4)) add(`dca/${n}`, `/dca/${n}`, strip(16, ''), 50 + n);
  for (const n of range(4)) put(`mgrp/${n}/mute`, `/config/mute/${n}`, on);
  const pairs = range(9).map((i) => `USB ${2 * i - 1}+${2 * i}`);
  const mixes = [...strips('ch', 16), 'aux/1 L', 'aux/1 R', ...range(4).flatMap((n) => [`fx/${n} L`, `fx/${n} R`]), ...strips('bus', 6), ...strips('fxs', 4), 'Main L', 'Main R'];
  const taken = choice(['AIN', 'AIN+M', 'IN', 'IN+M', 'PREEQ', 'PREEQ+M', 'POSTEQ', 'POSTEQ+M', 'PRE', 'PRE+M', 'POST']);
  for (const [n, title] of [[1, 'Main'], [2, 'Phones']]) put(`patch/1/to/${n}/source`, `/routing/main/${two(n)}/src`, titled(title, choice(['Main', 'Monitor', ...pairs])));
  for (const [i, [at, count, codec]] of [['aux', 6, choice([...mixes, ...range(18).map((n) => `USB ${n}`)])], ['p16', 16, choice([...mixes, ...range(18).map((n) => `USB ${n}`)])], ['usb', 18, choice(mixes)]].entries())
    for (const n of range(count)) {
      put(`patch/${i + 2}/to/${n}/source`, `/routing/${at}/${two(n)}/src`, codec);
      put(`patch/${i + 2}/to/${n}/tap`, `/routing/${at}/${two(n)}/pos`, taken);
    }
  for (const n of range(4)) {
    put(`rack/${n}/model`, `/fx/${n}/type`, model(MODELS));
    put(`rack/${n}/insert`, `/fx/${n}/insert`, on);
  }

  put('rta/1/source', '/-stat/rta/source', choice([...strips('ch', 16), 'aux/1', ...strips('fx', 4), ...strips('bus', 6), ...strips('fxs', 4), 'main/1', 'Monitor']));
  put('rta/1/tap', '/-stat/rta/pos', RTA_TAP);
  put('rta/1/detector', '/-prefs/rta/det', choice(['PEAK', 'RMS']));
  put('rta/1/decay', '/-prefs/rta/decay', RTA_DECAY);

  const sends = { bus: ['level'], fxs: ['level'] };
  const word = (v, i) => v[i];
  const takenAt = (v, i) => -Math.abs(v[i]);
  return {
    specs,
    desk: describe('xair', {
      ch: { count: 16, has: INSERTS, detail: true, sends },
      aux: { count: 1, has: FULL, detail: true, sends },
      fx: { count: 4, has: FULL, detail: true, sends },
      bus: { count: 6, has: INSERTS, detail: true },
      fxs: { count: 4, has: NAMED, detail: true },
      main: { count: 1, has: INSERTS, detail: true },
      dca: { count: 4, has: NAMED },
      mgrp: { count: 4, has: ['mute'] },
    }, { effects: 4, patches: ['main', 'aux', 'p16', 'usb'], scenes: { min: 1, max: 64 }, rta: { ...RTA_BANDS, has: ['source', 'tap'], kinds: ['ch', 'aux', 'fx', 'bus', 'fxs', 'main'] } }),
    effects: effectParameters,
    preamp: { ask: (kind, n) => (kind === 'ch' ? `/ch/${two(n)}/config/insrc` : null), at: (index) => (index >= 0 && index < 16 ? `/headamp/${two(index + 1)}` : null), moves: /^\/ch\/\d+\/config\/insrc$/ },
    scenes: { current: '/-snap/index', load: '/-snap/load', slots: range(64), name: (i) => `/-snap/${two(i)}/name`, list: /^\/-snap\/(\d+\/)?name$/ },
    meters: {
      // Words of 1/256 dB. Of tables 1 and 5 only the inputs and the mixes are known well enough to show.
      '/meters/1': (v) => [...range(16).map((n) => ['ch', n, { in: word(v, n - 1) }]), ['aux', 1, { in: Math.max(word(v, 16), word(v, 17)) }]],
      '/meters/5': (v) => [...range(6).map((n) => ['bus', n, { out: word(v, n - 1) }]), ['main', 1, { out: Math.max(word(v, 6), word(v, 7)) }]],
      // What is taken away: the channels' gates, then the dynamics of channels, buses and main.
      '/meters/6': (v) => [...range(16).map((n) => ['ch', n, { gate: takenAt(v, n - 1), dyn: takenAt(v, 15 + n) }]), ...range(6).map((n) => ['bus', n, { dyn: takenAt(v, 31 + n) }]), ['main', 1, { dyn: takenAt(v, 38) }]],
    },
    // Each unit's sends, the ten words of its state and its returns.
    effectMeters: {
      '/meters/3': (v, unitOf) =>
        range(4).map((n) => {
          const [inL, inR, ...rest] = v.slice(14 * n - 14, 14 * n);
          const state = rest.slice(0, 10).map((db) => (db * 256) / 2048);
          return ['rack', n, { ...sides([inL, inR, ...rest.slice(10)]), ...takesOf(reductions.read(state, unitOf(n))) }];
        }),
    },
    floats: false,
    spectrum: '/meters/4',
  };
}

export const LAYOUTS = { x32, xair };
export const GAIN = lin(-12, 60, 0.5, 'dB');
export const PHANTOM = on;
