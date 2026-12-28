/**
 * The WING's parameter tree in the names every desk has here (lib/model.js), and a desk definition as JSON Schema.
 *
 * `paramOf` names a path; the way back is a search among a node's real children (index.js), so there is no second table
 * that could disagree. What has no neutral name keeps the desk's, with `$` (a KV key cannot hold one) written `_`.
 */
import { LEVEL, RTA, takesOf } from '../lib/model.js';

const range = (n) => Array.from({ length: n }, (_, i) => i + 1);
const LEVELS = ['on', 'level'];
const STRIP = ['name', 'color', 'fader', 'mute', 'silenced', 'pan', 'solo', 'insert/1/effect'];
const TWICE = [...STRIP, 'insert/2/effect']; // before and after the fader

/**
 * Effect model → [the names of its gain reductions, dB for one step], from the first of its six state words on. The document
 * has five bands there in steps of 6/2048 dB and names no model: it is the Combinator, which counts down. The limiter's two are
 * in no document. Both were measured on a WING with a tone.
 */
const EFFECT_TAKES = { 'C5-CMB': [['1', '2', '3', '4', '5'], 6 / 2048], LIMITER: [['L', 'R'], 3 / 32] };

/** The desk as lib/model.js describes one. The colors are its eighteen, out of the picture in its document (3.1); older firmware has the first twelve. */
export const DESK = {
  type: 'wing',
  strips: {
    ch: { count: 40, has: TWICE, detail: true, sends: { bus: LEVELS, mtx: LEVELS } },
    aux: { count: 8, has: STRIP, detail: true, sends: { bus: LEVELS, mtx: LEVELS } },
    bus: { count: 16, has: TWICE, detail: true, sends: { bus: LEVELS, mtx: LEVELS } },
    main: { count: 4, has: TWICE, detail: true, sends: { mtx: LEVELS } },
    mtx: { count: 8, has: TWICE, detail: true },
    dca: { count: 16, has: ['name', 'color', 'fader', 'mute', 'solo'] },
    mgrp: { count: 8, has: ['name', 'mute'] },
  },
  colors: ['', '#4662c5', '#377ef7', '#5535f5', '#5dcbcf', '#50af4e', '#a1ca3e', '#eede4a', '#b46e32', '#ce3746', '#ee817e', '#eb48ee', '#983cf6', '#f4bb46', '#5ec0f9', '#ec6640', '#72e3aa', '#707070', '#e0e0e0'],
  scenes: { min: 1, max: 16384, names: true },
  effects: { count: 16, names: {}, takes: Object.fromEntries(Object.entries(EFFECT_TAKES).map(([model, [names]]) => [model, names])) },
  // 120 bands, the notes from E0 on: a tone of 440 Hz stands in the middle of band 53.
  rta: { bands: 120, from: 440 * 2 ** (-53 / 12), to: 440 * 2 ** (66 / 12), has: ['source', 'tap', 'now', 'nowTap'], kinds: ['ch', 'aux', 'bus', 'main', 'mtx'] },
  patches: ['xlr', 'aux', 'aes50a', 'aes50b', 'aes50c', 'stageconnect', 'usb', 'card', 'module', 'recorder', 'aes', 'inputs'],
  // How many of each there are ("Input/Output Settings"): the definitions give 1 to 64 for all.
  groups: { LCL: { count: 24 }, AUX: { count: 8 }, A: { count: 48 }, B: { count: 48 }, C: { count: 48 }, SC: { count: 32 }, USB: { count: 48 }, CRD: { count: 64 }, MOD: { count: 64 }, PLAY: { count: 4 }, AES: { count: 2 }, USR: { count: 56 }, OSC: { count: 2 }, BUS: { count: 32, strips: 'bus' }, MAIN: { count: 8, strips: 'main' }, MTX: { count: 16, strips: 'mtx' }, SEND: { count: 32 }, MON: { count: 4 } },
};
/** The outputs of each patch under `/io/out`; the last patch is the switch of the inputs. */
const PATCH_NODES = ['LCL', 'AUX', 'A', 'B', 'C', 'SC', 'USB', 'CRD', 'MOD', 'REC', 'AES'];
const SOCKET = { grp: 'group', in: 'input' };
const RTA_NODE = '/cfg/rta';
/** The analyser's: what is set, and what the desk listens to now. Its other parameters are for the desk's screens. */
const RTA_LEAF = { rtasrc: 'source', rtatap: 'tap', rtadet: 'detector', rtadecay: 'decay', $src: 'now', $tap: 'nowTap' };
/** What the desk counts from 1 to 76: its strips. */
const LISTENS = ['OFF', ...['ch', 'aux', 'bus', 'main', 'mtx'].flatMap((kind) => range(DESK.strips[kind].count).map((n) => `${kind}/${n}`))];
const isStrip = (def) => def.name === 'rtasrc' || def.name === '$src';
const PATCH_PATH = /^\/io\/out\/(\w+)\/(\d+)\/(grp|in)$/;

/** The spectrum: one meter without an index, a word per band. */
export const SPECTRUM_SPEC = [[0xaa, 0]];
/** The meters asked for: every strip and DCA. The document's table has DCAs 1 to 8, the desk meters all sixteen. */
const METERED = { ch: 0xa0, aux: 0xa1, bus: 0xa2, main: 0xa3, mtx: 0xa4 };
export const METER_SPEC = [...Object.entries(METERED).map(([kind, type]) => [type, DESK.strips[kind].count]), [0xa5, DESK.strips.dca.count]];
const STRIP_WORDS = 8; // input L R, output L R, gate key, gate gain, dynamics key, dynamics gain
const DCA_WORDS = 4; // before the fader L R, after it L R

/**
 * What a gate or a compressor takes away, measured on a WING (firmware 3.1.1) with a tone through each model: a word of 256 is
 * 20 dB, for the desk's standard gate and ducker 60. The word ends at 256 for many, so more than that reads as 20. Some models
 * count down, so the sign says nothing, except for those that also boost: theirs is the gain, 15 dB for 256.
 */
const WIDE = new Set(['GATE', 'DUCK']);
const BOTH_WAYS = new Set(['DEQ', 'DEQ2', 'RIDE']);
const NOTHING = new Set(['WAVE', 'WARM']); // a transient designer and a saturation: their word is no reduction
/** Until the desk has said what runs there, its standard one. */
const STANDARD = { gate: 'GATE', dyn: 'COMP' };
function taken(processor, model = STANDARD[processor], word) {
  if (NOTHING.has(model)) return null;
  if (BOTH_WAYS.has(model)) return Math.min(0, (word / 256) * 15);
  return (-Math.abs(word) / 256) * (WIDE.has(model) ? 60 : 20);
}

/** Every metered strip of a payload as [kind, n, levels]; a payload cut short has fewer. `modelOf(kind, n, processor)` is what runs there, or undefined. */
export function* readMeters(payload, modelOf) {
  const word = (i) => payload.readInt16BE(i * 2);
  const db = (i) => word(i) / 256;
  let at = 0;
  for (const [kind, n] of [...Object.keys(METERED).flatMap((k) => range(DESK.strips[k].count).map((i) => [k, i])), ...range(DESK.strips.dca.count).map((i) => ['dca', i])]) {
    const size = kind === 'dca' ? DCA_WORDS : STRIP_WORDS;
    if ((at + size) * 2 > payload.length) return;
    const levels = { in: Math.max(db(at), db(at + 1)), out: Math.max(db(at + 2), db(at + 3)) };
    yield [kind, n, kind === 'dca' ? levels : { ...levels, ...(kind === 'ch' && { gate: taken('gate', modelOf(kind, n, 'gate'), word(at + 5)) }), dyn: taken('dyn', modelOf(kind, n, 'dyn'), word(at + 7)) }];
    at += size;
  }
}

export const EFFECT_SPEC = [[0xa6, DESK.effects.count]];
const EFFECT_WORDS = 10; // input L R, output L R, six "state meters"

/** How many words the desk sends for `spec`. */
export const wordsOf = (spec) => spec.reduce((n, [type, count]) => n + (type === 0xaa ? DESK.rta.bands : count * ({ 0xa5: DCA_WORDS, 0xa6: EFFECT_WORDS }[type] ?? STRIP_WORDS)), 0);

/** Every effect unit of a payload, likewise; `modelOf(n)` is what it runs. */
export function* readEffectMeters(payload, modelOf) {
  for (const n of range(DESK.effects.count)) {
    const word = (i) => payload.readInt16BE(((n - 1) * EFFECT_WORDS + i) * 2);
    if (n * EFFECT_WORDS * 2 > payload.length) return;
    const [inL, inR, outL, outR] = range(4).map((i) => word(i - 1) / 256);
    const [names, step] = EFFECT_TAKES[modelOf(n)] ?? [[]];
    yield ['rack', n, { inL, inR, outL, outR, ...takesOf(names.map((_, i) => -Math.abs(word(4 + i)) * step)) }];
  }
}

// ── names ──

const NODES = [
  ['in/set', 'input'],
  ['in/conn', 'source'],
  ['flt', 'filter'],
  ['gatesc', 'gatekey'],
  ['dynsc', 'dynkey'],
  ['preins', 'insert/1'],
  ['postins', 'insert/2'],
  ['dly', 'delay'],
];
const LEAVES = { fdr: 'fader', lvl: 'level', col: 'color', $solo: 'solo', $mute: 'silenced', $g: 'gain', $vph: 'phantom', g: 'gain', f: 'freq', mdl: 'model', inv: 'invert', thr: 'threshold', att: 'attack', hld: 'hold', rel: 'release', det: 'detector', env: 'envelope', acc: 'accent', lc: 'lowcut', lcf: 'lowcutFreq', lcs: 'lowcutSlope', hc: 'highcut', hcf: 'highcutFreq', hcs: 'highcutSlope', ins: 'effect' };
const BAND = /^(p?eq)\/([lh]|\d)(g|f|q|eq)$/;
const BAND_LEAF = { g: 'gain', f: 'freq', q: 'q', eq: 'type' };
/** An effect unit's own; the rest are its model's, under the desk's names, except bands named by their frequency (`1k25`). */
const EFFECT = { mdl: 'model', fxmix: 'mix', egrp: 'source/group', ein: 'source/input', TRIM: 'par/geq/level' };
const EFFECT_PATH = /^\/fx\/(\d+)\/([^/]+)$/;
function effectLeaf(name) {
  if (EFFECT[name]) return EFFECT[name];
  if (name.startsWith('$')) return name.replace('$', '_');
  const [, hz, kilo] = /^(\d+)(k\d*)?$/.exec(name) ?? [];
  return hz ? `par/geq/${kilo ? Number(`${hz}.${kilo.slice(1) || 0}`) * 1000 : hz}` : `par/${name}`;
}
const STRIP_PATH = /^\/((ch|aux|bus|main|mtx|dca|mgrp)\/\d+)\/(.+)$/;

/** The parameter a path is, or null: not a strip's, or another one stands for it. */
export function paramOf(path) {
  if (path === '/io/altsw') return `patch/${DESK.patches.length}/alt`;
  if (path.startsWith(`${RTA_NODE}/`)) return RTA_LEAF[path.slice(RTA_NODE.length + 1)] ? `${RTA}/${RTA_LEAF[path.slice(RTA_NODE.length + 1)]}` : null;
  const [, outputs, socket, field] = PATCH_PATH.exec(path) ?? [];
  if (outputs) return PATCH_NODES.includes(outputs) ? `patch/${PATCH_NODES.indexOf(outputs) + 1}/to/${socket}/${SOCKET[field]}` : null;
  const [, unit, own] = EFFECT_PATH.exec(path) ?? [];
  if (unit) return `rack/${unit}/${effectLeaf(own)}`;
  const [, strip, kind, rest] = STRIP_PATH.exec(path) ?? [];
  if (!strip) return null;
  const grouped = kind === 'dca' || kind === 'mgrp';
  if (!grouped && (rest === 'name' || rest === 'col')) return null; // what the strip shows may be its source's: `$name`
  if (!grouped && (rest === '$name' || rest === '$col')) return `${strip}/${rest === '$name' ? 'name' : 'color'}`;
  const band = BAND.exec(rest);
  if (band) return `${strip}/${band[1]}/${band[2]}/${BAND_LEAF[band[3]]}`;
  const send = /^(send|main)\/(MX)?(\d+)\/(.+)$/.exec(rest);
  if (send) return `${strip}/send/${send[1] === 'main' ? 'main' : send[2] ? 'mtx' : 'bus'}/${send[3]}/${{ lvl: 'level', mode: 'tap', pre: 'tap' }[send[4]] ?? leafOf(send[4])}`;
  const cut = rest.lastIndexOf('/');
  if (cut < 0) return `${strip}/${leafOf(rest)}`;
  const node = rest.slice(0, cut);
  return `${strip}/${NODES.find(([desk]) => desk === node)?.[1] ?? node.replaceAll('$', '_')}/${leafOf(rest.slice(cut + 1))}`;
}
const leafOf = (name) => LEAVES[name] ?? name.replace('$', '_');

/** The desk's node of a strip or an effect unit. */
export function nodeOfStrip(strip) {
  if (strip === RTA) return RTA_NODE;
  const [kind, n] = strip.split('/');
  if (kind === 'patch') return PATCH_NODES[n - 1] ? `/io/out/${PATCH_NODES[n - 1]}` : '/io';
  return `/${kind === 'rack' ? 'fx' : kind}/${n}`;
}

/** The desk's node a parameter is under. */
export function nodeOf(param) {
  const [, strip, rest] = /^(\w+\/\d+)\/(.+)$/.exec(param) ?? [];
  if (!strip) return null;
  if (strip === RTA || strip.startsWith('rack/')) return nodeOfStrip(strip);
  if (strip.startsWith('patch/')) return `${nodeOfStrip(strip)}${/^to(\/\d+)\//.exec(rest)?.[1] ?? ''}`;
  const send = /^send\/(bus|mtx|main)\/(\d+)\//.exec(rest);
  if (send) return `/${strip}/${{ bus: 'send/', mtx: 'send/MX', main: 'main/' }[send[1]]}${send[2]}`;
  const band = /^(p?eq)\/([lh]|\d)\//.exec(rest);
  if (band) return `/${strip}/${band[1]}`;
  const cut = rest.lastIndexOf('/');
  if (cut < 0) return `/${strip}`;
  const node = rest.slice(0, cut);
  return `/${strip}/${NODES.find(([, name]) => name === node)?.[0] ?? node}`;
}

/** Of a strip's sends, a view needs these; the rest is left on the desk. */
export const inDetail = (param) => !/\/send\//.test(param) || /\/(on|level|tap|pan)$/.test(param);

// ── definitions and values ──

/** The desk writes its long names in capitals; short ones are abbreviations and stay (`LC freq`, `EQ`). */
const KEEP = new Set(['EQ', 'SC', 'FX', 'LC', 'HC', 'XO', 'LED', 'Q', 'L', 'H', 'DCA', 'MS', 'TG']);
const titleOf = (def) => {
  const words = (def.title || def.name).split(' ').map((w) => (KEEP.has(w) ? w : w.toLowerCase()));
  return words.join(' ').replace(/^./, (c) => c.toUpperCase());
};
const isSwitch = (def) => def.type === 'int' && def.min === 0 && def.max === 1;
const TAPS = ['POST', 'PRE']; // a bus's sends have a switch where a channel's have a choice

/** A desk definition as the JSON Schema of its KV value: what a form shows and the backend checks. */
export function schemaOf(def) {
  const schema = { title: titleOf(def), 'x-ui': {} };
  if (def.name === 'pre') Object.assign(schema, { type: 'string', enum: TAPS });
  else if (isStrip(def)) Object.assign(schema, { type: 'string', enum: LISTENS });
  else if (isSwitch(def) || def.name === '$mute') schema.type = 'boolean';
  else if (def.type === 'string') Object.assign(schema, { type: 'string', maxLength: def.maxLength });
  else if (def.items) {
    Object.assign(schema, { type: def.type === 'fenum' ? 'number' : 'string', enum: def.items.map(([v]) => v) });
    const labels = Object.fromEntries(def.items.filter(([v, label]) => label && def.type === 'fenum').map(([v, label]) => [v, label]));
    if (Object.keys(labels).length) schema.gddOptions = { labels };
  } else if (def.type === 'fader') Object.assign(schema, structuredClone(LEVEL));
  else {
    Object.assign(schema, { type: def.type === 'int' ? 'integer' : 'number', minimum: def.min, maximum: def.max });
    if (def.type === 'log') schema['x-ui'].scale = 'log';
    if (def.type === 'lin' && def.steps > 1) schema['x-ui'].step = Number(((def.max - def.min) / (def.steps - 1)).toPrecision(2));
  }
  if (def.unit) schema['x-ui'].unit = def.unit;
  if (def.readOnly) schema.readOnly = true;
  if (!Object.keys(schema['x-ui']).length) delete schema['x-ui'];
  return schema;
}

/** A desk value as its KV value: a switch as a boolean, an enum the desk answers by index as its text. */
export function fromDesk(def, value) {
  if (def.name === 'pre') return TAPS[value] ?? null;
  if (isStrip(def)) return LISTENS[value] ?? null;
  if (isSwitch(def) || def.name === '$mute') return value !== 0;
  if (def.type === 'fader') return Math.round(value * 100) / 100; // 0.8 comes as 0.799999
  if (def.type === 'enum' && typeof value === 'number') return def.items[value]?.[0] ?? null;
  return value;
}
/** A checked KV value as the desk takes it. */
export const toDesk = (def, value) => (def.name === 'pre' ? TAPS.indexOf(value) : isStrip(def) ? LISTENS.indexOf(value) : isSwitch(def) ? Number(value) : value);
