/**
 * A WING on loopback, written from "WING Remote Protocols" V3.0.5-1 and not from the driver: it shares no code with
 * ext/wing/lib, so a misreading there does not cancel out here. What the document leaves open is an option, or noted.
 *
 *   const desk = await startDesk({ port, echo, chunk, reportScenes, shallow })
 *   desk.port, desk.address
 *   desk.sets        every value a client sent: [{ path, value }]        desk.tokens   the kind of every token received
 *   desk.get(path)   desk.change(path, value)     a change on the desk's surface, reported to every client
 *   desk.quiet(path, value)                       a change the desk does not report
 *   desk.deaf                                     a Set of paths whose sets the desk ignores
 *   desk.scene(index)                             a scene recalled on the surface
 *   desk.freeze(), desk.thaw()                    connected, but answering nothing (a desk that lost its power)
 *   desk.drop()                                   closes every connection       desk.clients   connections open now
 *   desk.meters      { requests, renewals, spectrum, effects }   desk.level(offset, db)  one meter word   desk.band(i, dB)  one of the analyser
 *   desk.stop()
 */
import dgram from 'node:dgram';
import net from 'node:net';

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

// ── the parameter tree: the rows of the document's tables that matter here ──

const I = (min, max, value = min, o = {}) => ({ type: 4, min, max, value, ...o });
const F = (min, max, steps, value = 0, unit = 0, o = {}) => ({ type: 1, min, max, steps, value, unit, ...o });
const LOG = (min, max, steps, value, unit = 0) => ({ type: 2, min, max, steps, value, unit });
const FDR = (value = -144) => ({ type: 3, value, unit: 1 });
const E = (items, value = items[0], o = {}) => ({ type: 5, items, value, ...o });
const FE = (items, value = items[0]) => ({ type: 6, items, value });
const S = (max, value = '', o = {}) => ({ type: 7, max, value, ...o });
const RO = { ro: true };
const DB = 1;
const MS = 3;
const HZ = 4;

const band = (n) => ({ [`${n}g`]: F(-15, 15, 301, 0, DB), [`${n}f`]: LOG(20, 20000, 961, 1000, HZ), [`${n}q`]: LOG(0.44, 10, 181, 1) });
const bands = (count) => Object.assign({}, ...range(1, count).map(band));
const EQ_MODELS = ['STD', 'SOUL', 'E88', 'E84', 'F110', 'PULSAR', 'MACH4'];
const stdEq = (count) => ({
  lg: F(-15, 15, 301, 0, DB),
  lf: LOG(20, 2000, 641, 80, HZ),
  lq: LOG(0.44, 10, 181, 1),
  leq: E(['PEQ', 'SHV'], 'SHV'),
  ...bands(count),
  hg: F(-15, 15, 301, 0, DB),
  hf: LOG(50, 20000, 833, 12000, HZ),
  hq: LOG(0.44, 10, 181, 1),
  heq: E(['SHV', 'PEQ']),
});
const eq = (mdl, count) => ({
  on: I(0, 1),
  mdl: E(EQ_MODELS, mdl),
  mix: F(0, 125, 126, 100, 2),
  ...(mdl === 'STD' ? stdEq(count) : { lmg: F(-10, 10, 101, 0, DB), lmf: LOG(100, 2000, 101, 400, HZ) }),
});
const RATIOS = [1.1, 1.2, 1.3, 1.5, 1.7, 2, 2.5, 3, 3.5, 4, 5, 6, 8, 10, 20, 50, 100];
const dyn = () => ({
  on: I(0, 1),
  mdl: E(['COMP', 'EXP', 'B160', 'LA']),
  mix: F(0, 100, 101, 100, 2),
  gain: F(-6, 12, 37, 0, DB),
  thr: F(-60, 0, 121, -10, DB),
  ratio: FE(RATIOS, 3),
  knee: I(0, 5, 3),
  det: E(['PEAK', 'RMS'], 'RMS'),
  att: F(0, 120, 121, 50, MS),
  hld: F(1, 200, 200, 20, MS),
  rel: LOG(4, 4000, 130, 153, MS),
  env: E(['LIN', 'LOG'], 'LOG'),
  auto: I(0, 1, 1),
});
const gate = () => ({
  on: I(0, 1),
  mdl: E(['GATE', 'DUCK', 'E88']),
  thr: F(-80, 0, 161, -40, DB),
  range: F(3, 60, 115, 40, DB),
  att: F(0, 120, 121, 10, MS),
  hld: F(0, 200, 201, 10, MS),
  rel: LOG(4, 4000, 130, 199, MS),
  acc: F(0, 100, 21, 0, 2),
  ratio: E(['1:1.5', '1:2', '1:3', '1:4', 'GATE'], '1:3'),
});
const sidechain = () => ({ type: E(['Off', 'LP12', 'HP12', 'BP']), f: LOG(20, 20000, 901, 1000, HZ), q: LOG(0.44, 10, 181, 2) });
const filter = () => ({
  lc: I(0, 1),
  lcf: LOG(20, 2000, 641, 100, HZ),
  lcs: E(['6', '12', '18', '24'], '12'),
  hc: I(0, 1),
  hcf: LOG(50, 20000, 833, 20000, HZ),
  hcs: E(['6', '12'], '12'),
  mdl: E(['TILT', 'MAX']),
  tilt: F(-6, 6, 49, 0, DB),
});
const chSend = () => ({ on: I(0, 1), lvl: FDR(), pon: I(0, 1), mode: E(['PRE', 'POST', 'GRP'], 'POST'), plink: I(0, 1), pan: F(-100, 100, 201) });
const busSend = () => ({ on: I(0, 1), lvl: FDR(), pre: I(0, 1) });
const nodes = (names, make) => Object.fromEntries(names.map((n) => [n, make(n)]));
/** Effect units ("Effects Settings" and the appendix): a model has its own parameters beside these few. */
const GEQ = ['20', '25', '31', '40', '50', '63', '80', '100', '125', '160', '200', '250', '315', '400', '500', '630', '800', '1k', '1k25', '1k6', '2k', '2k5', '3k15', '4k', '5k', '6k3', '8k', '10k', '12k5', '16k', '20k'];
const PIA = ['31', '63', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];
const EFFECTS = {
  NONE: () => ({}),
  EXT: () => ({ egrp: E(['OFF', 'LCL', 'AUX']), ein: I(1, 64), lat: I(0, 200), trim: F(-18, 18, 361, 0, DB) }),
  HALL: () => ({ pdel: I(0, 200, 20), size: I(0, 100, 60), dcy: LOG(0.2, 5, 101, 1.5), damp: LOG(1000, 20000, 51, 5700, HZ), lc: LOG(20, 400, 51, 80, HZ), hc: LOG(200, 20000, 51, 7200, HZ), diff: I(1, 30, 25) }),
  GEQ: () => ({ type: E(['STD', 'TRU']), ...Object.fromEntries([...GEQ, 'TRIM'].map((n) => [n, F(-15, 15, 121, 0, DB)])) }),
  'ST-DL': () => ({ time: F(1, 3000, 3000, 500, MS), mode: E(['ST', 'X', 'M']), feed: F(0, 100, 101, 30, 2) }),
  'TAPE-DL': () => ({ time: F(60, 650, 591, 300, MS) }),
  'C5-CMB': () => ({ thr: F(-40, 0, 401, 0, DB), gain: F(-10, 10, 201, 0, DB), ...Object.fromEntries(range(1, 5).map((n) => [`thr_${n}`, F(-10, 10, 201, 0, DB)])), mix: F(0, 100, 101, 100, 2) }),
  PIA: () => ({ mix: F(0, 125, 126, 100, 2), gain: F(-12, 12, 241, 0, DB), ...Object.fromEntries(PIA.map((n) => [n, F(-12, 12, 241, 0, DB)])) }),
};
const effect = (n, mdl) => ({ mdl: E(n <= 8 ? Object.keys(EFFECTS) : ['NONE', 'EXT', 'GEQ', 'PIA'], mdl), fxmix: F(0, 100, 101, 100, 2), $esrc: I(0, 400, 0, RO), $emode: E(['M', 'ST', 'M/S'], 'M', RO), $a_chn: I(0, 76, 0, RO), $a_pos: I(0, 1, 0, RO), ...EFFECTS[mdl]() });
const sends = (make, buses) => nodes([...buses, ...range(1, 8).map((n) => `MX${n}`)], make);
const mains = () => nodes(range(1, 4), (n) => ({ on: I(0, 1, n === 1 ? 1 : 0), lvl: FDR(0), pre: I(0, 1) }));
const strip = (name, col) => ({
  col: I(1, 12, col),
  name: S(16, name),
  icon: I(0, 999),
  led: I(0, 1, 1),
  $col: I(1, 12, col, RO),
  $name: S(16, name, RO),
  $icon: I(0, 999, 0, RO),
  mute: I(0, 1),
  fdr: FDR(),
  pan: F(-100, 100, 201),
  wid: F(-150, 150, 61, 100, 2),
  $solo: I(0, 1),
  $sololed: I(0, 2, 0, RO),
  mon: E(['A', 'B', 'A+B']),
  tags: S(80),
  $fdr: { ...FDR(), ro: true },
  $mute: I(0, 2, 0, RO),
});
const input = () => ({
  set: {
    $mode: E(['M', 'ST', 'M/S'], 'M', RO),
    inv: I(0, 1),
    trim: F(-18, 18, 361, 0, DB),
    bal: F(-9, 9, 181, 0, DB),
    $g: F(-3, 45.5, 98, 20, DB),
    $vph: I(0, 1),
    dlymode: E(['M', 'FT', 'MS', 'SMP']),
    dly: F(0, 150, 1501, 0, 5),
    dlyon: I(0, 1),
  },
  conn: { grp: E(['OFF', 'LCL', 'AUX', 'A', 'B', 'C'], 'LCL'), in: I(1, 64) },
});

const NAMES = ['Kick', 'Snare', 'Hat', 'Tom', 'Bass', 'Gtr L', 'Gtr R', 'Keys', 'Organ', 'Vox 1', 'Vox 2', 'Vox 3', 'Choir L', 'Choir R', 'Pastor', 'Lectern'];
const BUSES = ['Wedge 1', 'Wedge 2', 'IEM Vox', 'IEM Gtr', 'IEM Keys', 'IEM Drum', 'Drums', 'Vocals', 'Verb', 'Delay', 'Hall', 'Plate', 'Stream', 'Record', '', ''];
const DCAS = ['Drums', 'Band', 'Vocals', 'Choir', 'Speech', 'FX'];
const SCENES = ['Walk-in', 'Worship', 'Sermon', 'Outro'];

const channel = (n) => ({
  clink: I(0, 1),
  in: input(),
  flt: filter(),
  ...strip(NAMES[n - 1] ?? '', (Math.floor((n - 1) / 4) % 12) + 1),
  proc: E(['GEDI', 'GEID']),
  peq: { on: I(0, 1), ...bands(3) },
  gate: gate(),
  gatesc: sidechain(),
  eq: eq('STD', 4),
  dyn: dyn(),
  dynsc: sidechain(),
  preins: { on: I(0, 1), ins: E(['NONE', 'FX1', 'FX2']), $stat: E(['-', 'OK', 'N/A'], '-', RO) },
  main: mains(),
  send: sends(chSend, range(1, 16)),
});
const aux = (n) => ({ in: input(), ...strip(n === 1 ? 'Playback' : '', 7), eq: eq('STD', 4), dyn: { on: I(0, 1), thr: F(-40, 10, 101, 0, DB) }, main: mains(), send: sends(chSend, range(1, 16)) });
const bus = (n) => ({
  in: { set: { inv: I(0, 1), trim: F(-18, 18, 361, 0, DB) } },
  ...strip(BUSES[n - 1], 3),
  eq: eq('STD', 6),
  dyn: dyn(),
  main: mains(),
  send: sends(busSend, range(1, 16).filter((to) => to !== n)),
});
const dca = (n) => ({ name: S(16, DCAS[n - 1] ?? ''), col: I(1, 12, 5), icon: I(0, 999), led: I(0, 1, 1), mute: I(0, 1), fdr: FDR(0), $solo: I(0, 1), $sololed: I(0, 2, 0, RO), mon: E(['A', 'B', 'A+B']) });

const OUT_GROUPS = ['OFF', 'LCL', 'AUX', 'A', 'B', 'C', 'SC', 'USB', 'CRD', 'MOD', 'PLAY', 'AES', 'USR', 'OSC', 'BUS', 'MAIN', 'MTX', 'SEND', 'MON'];
const RTA_TAPS = ['IN', 'POST', 'FILT', 'PREEQ', 'POSTEQ', 'PREFDR', 'GATEK', 'DYNK', 'DYNXO', 'PRETAP', 'SOLO', 'MON.A', 'MON.B'];
const tree = () => ({
  $stat: { solo: I(0, 1, 0, RO) },
  $syscfg: { consolename: S(16, 'FOH'), $firmware: S(64, '3.0.5', RO), $serial: S(32, 'TEST0001', RO), $cnsmdl: S(32, 'ngc-full', RO), tcplock: I(0, 1) },
  ch: nodes(range(1, 40), channel),
  aux: nodes(range(1, 8), aux),
  bus: nodes(range(1, 16), bus),
  main: nodes(range(1, 4), (n) => ({ ...strip(n === 1 ? 'Main LR' : '', 9), eq: eq('STD', 6), dyn: dyn(), send: sends(busSend, []) })),
  mtx: nodes(range(1, 8), (n) => ({ ...strip(n === 1 ? 'Lobby' : '', 12), eq: eq('STD', 6), dyn: dyn() })),
  dca: nodes(range(1, 16), dca),
  mgrp: nodes(range(1, 8), (n) => ({ name: S(16, ['Band', 'Speech'][n - 1] ?? ''), mute: I(0, 1) })),
  cfg: {
    // "RTA config node": what is set, and read-only what the analyser listens to.
    rta: { $src: I(1, 76, 1, RO), $tap: E(RTA_TAPS, 'POSTEQ', RO), $dec: E(['SLOW', 'MED', 'FAST'], 'MED', RO), $det: E(['PEAK', 'RMS'], 'RMS', RO), rtasrc: I(0, 76), rtatap: E(RTA_TAPS, 'POSTEQ'), rtadecay: E(['SLOW', 'MED', 'FAST'], 'MED'), rtadet: E(['PEAK', 'RMS', 'AVG'], 'RMS'), rtarange: FE([30, 60], 60), rtagain: F(-5, 50, 56, 0, DB), rtaauto: I(0, 1) },
  },
  // Its sources and outputs ("Input/Output Settings"); a set of `in` or `grp` changes nothing else.
  io: {
    altsw: I(0, 1),
    autoaltovr: I(0, 1),
    in: { LCL: nodes(range(1, 24), (n) => ({ mute: I(0, 1), name: S(16, `Jack ${n}`), col: I(1, 18, 7), icon: I(0, 999) })) },
    out: Object.fromEntries(Object.entries({ LCL: 8, AUX: 8, A: 48, B: 48, C: 48, SC: 32, USB: 48, CRD: 64, MOD: 64, REC: 4, AES: 2 }).map(([group, count]) => [group, nodes(range(1, count), () => ({ grp: E(OUT_GROUPS), in: I(1, 64) }))])),
  },
  fx: nodes(range(1, 16), (n) => effect(n, { 1: 'HALL', 2: 'GEQ' }[n] ?? 'NONE')),
  $ctl: {
    lib: {
      $scenes: E(SCENES, SCENES[0], RO),
      $actidx: I(0, 4, 0, RO),
      $active: S(256, '', RO),
      $actshow: S(256, 'I:SUNDAY', RO),
      $action: E(['IDLE', 'GOPREV', 'GONEXT', 'GO', 'PREV', 'NEXT', 'GOTAG']),
      $actionidx: I(0, 16384),
    },
  },
});

/** The addresses the document prints. Every other is made up, and these last ones are full of escape bytes. */
const HASHES = {
  '/$stat': 0x97a00439,
  '/$syscfg': 0xf89818a6,
  '/ch': 0x70b10139,
  '/aux': 0x8fa3078d,
  '/bus': 0xf46c185e,
  '/main': 0x04d3a3a8,
  '/mtx': 0xf82a5af2,
  '/dca': 0xe313aeff,
  '/mgrp': 0xd252398b,
  '/$ctl': 0xcbb95143,
  '/ch/1/fdr': 0x38ae75c2,
  '/ch/1/$fdr': 0x7e463474,
  '/ch/1/mute': 0xf50f69f8,
  '/ch/1/$mute': 0x26855cd3,
  '/ch/2': 0xdededfd3,
  '/ch/2/fdr': 0xdfd1dfde,
  '/ch/2/mute': 0xdfdfdfdf,
  '/ch/2/pan': 0x01d7dfd0,
};
const hashOf = (path) => {
  if (Object.hasOwn(HASHES, path)) return HASHES[path];
  let h = 0x811c9dc5;
  for (const c of path) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193) >>> 0;
  return h;
};

// ── bytes out ──

const w = (n) => [(n >> 8) & 255, n & 255];
const l = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const f = (x) => {
  const b = Buffer.alloc(4);
  b.writeFloatBE(x);
  return [...b];
};
const str = (s) => [Buffer.byteLength(s), ...Buffer.from(s)];

function valueToken({ type, value }) {
  if (typeof value === 'string') {
    const text = [...Buffer.from(value)];
    if (!text.length) return [0xd0];
    return text.length <= 64 ? [0x7f + text.length, ...text] : [0xd1, text.length - 1, ...text];
  }
  if (type !== 4) return [0xd5, ...f(value)];
  if (value >= 0 && value < 64) return [value];
  return Math.abs(value) < 32768 ? [0xd3, ...w(value)] : [0xd4, ...l(value)];
}

const TAILS = {
  0: () => [],
  1: (p) => [...f(p.min), ...f(p.max), ...l(p.steps)],
  2: (p) => [...f(p.min), ...f(p.max), ...l(p.steps)],
  3: () => [],
  4: (p) => [...l(p.min), ...l(p.max)],
  5: (p) => [...w(p.items.length), ...p.items.flatMap((i) => [...str(i), 0])],
  6: (p) => [...w(p.items.length), ...p.items.flatMap((i) => [...f(i), ...str(`${i}:1`)])],
  7: (p) => w(p.max),
};

function definition(node) {
  const { p, name } = node;
  const type = p?.type ?? 0;
  const flags = (type << 4) | (p?.unit ?? 0) | (p?.ro ? 0x200 : 0);
  const indexed = /^\d+$/.test(name); // an array's elements have an index and no name
  const title = name.toUpperCase().replace('$', '');
  const body = [...l(node.parent), ...l(node.hash), ...w(indexed ? Number(name) : 0), ...str(indexed ? '' : name), ...str(title), ...w(flags), ...TAILS[type](p)];
  return [0xdf, ...w(body.length), ...body];
}

/** The transmit side of the document's escape routine (page 83). */
function escape(data) {
  const out = [];
  let esc = false;
  for (let i = 0; i < data.length; i++) {
    let b = data[i];
    if (b === 0xdf) esc = true;
    else {
      if (esc && b >= 0xd0 && b <= 0xd0 + 14) {
        b = 0xde;
        i--;
      }
      esc = false;
    }
    out.push(b);
  }
  if (esc) out.push(0xde);
  return out;
}

export async function startDesk({ port = 0, echo = false, chunk = 0, idleMs = 10_000, reportScenes = false, shallow = false } = {}) {
  const byPath = new Map();
  const byHash = new Map();
  const plant = (path, value, parent, name) => {
    const node = { path, name, parent, hash: path === '' ? 0 : hashOf(path), p: typeof value.type === 'number' ? value : null, children: [] };
    if (byHash.has(node.hash)) throw new Error(`the hash of ${path} is taken by ${byHash.get(node.hash).path}`);
    byPath.set(path, node);
    byHash.set(node.hash, node);
    if (!node.p) node.children = Object.entries(value).map(([k, v]) => plant(`${path}/${k}`, v, node.hash, k));
    return node;
  };
  const uproot = (node) => {
    for (const c of node.children) uproot(c);
    byPath.delete(node.path);
    byHash.delete(node.hash);
  };
  const root = plant('', tree(), 0, '');

  const clients = new Set();
  const sets = [];
  const tokens = [];
  const meters = { requests: 0, renewals: 0, spectrum: 0, effects: 0 };
  const units = new Int16Array(16 * 10).fill(-0x8000); // the effect units': in L R, out L R, six states
  const words = new Int16Array(76 * 8 + 16 * 4).fill(-0x8000);
  const bands = new Int16Array(120).fill(-0x8000); // the analyser's
  let frozen = false;

  const leaf = (path) => {
    const node = byPath.get(path);
    if (!node) throw new Error(`no ${path}`);
    return node;
  };
  const report = (node, except) => {
    for (const c of clients) if (c !== except) c.reply([0xd7, ...l(node.hash), ...valueToken(node.p)]);
  };
  const store = (path, value, reported = true) => {
    const node = leaf(path);
    node.p.value = value;
    if (reported) report(node);
    if (/\/fdr$/.test(path) && byPath.has(path.replace(/fdr$/, '$fdr'))) store(path.replace(/fdr$/, '$fdr'), value, reported); // no DCA has it
  };
  /** A scene: other levels everywhere. The document does not say whether each is reported, so both are possible. */
  const scene = (index) => {
    const list = leaf('/$ctl/lib/$scenes').p.items;
    if (index < 1 || index > list.length) return;
    for (const n of range(1, 40)) store(`/ch/${n}/fdr`, -index * 5, reportScenes);
    store('/$ctl/lib/$actidx', index);
    store('/$ctl/lib/$active', `I:SUNDAY/${list[index - 1]}.snap`);
  };
  /** What follows from a parameter: a model's other parameters, the resolved name, a scene action. */
  const consequences = ({ path, p }) => {
    if (path === '/cfg/rta/rtasrc' && p.value) store('/cfg/rta/$src', p.value);
    if (path === '/cfg/rta/rtatap') store('/cfg/rta/$tap', p.value);
    const model = /^(\/\w+\/\d+)\/eq\/mdl$/.exec(path);
    if (model) {
      const old = byPath.get(`${model[1]}/eq`);
      const at = byPath.get(model[1]);
      uproot(old);
      const on = old.children.find((c) => c.name === 'on').p;
      at.children[at.children.indexOf(old)] = plant(old.path, { ...eq(p.value, 4), on }, at.hash, 'eq');
    }
    const unit = /^\/fx\/(\d+)\/mdl$/.exec(path)?.[1];
    if (unit) {
      const old = byPath.get(`/fx/${unit}`);
      const at = byPath.get('/fx');
      uproot(old);
      at.children[at.children.indexOf(old)] = plant(old.path, effect(Number(unit), p.value), at.hash, unit);
    }
    const cut = path.lastIndexOf('/') + 1;
    const resolved = `${path.slice(0, cut)}$${path.slice(cut)}`;
    const linked = byPath.get(`${path.slice(0, cut)}clink`)?.p.value === 1 && !path.endsWith('mute');
    if (/\/(name|col|mute)$/.test(path) && byPath.has(resolved) && !linked) store(resolved, p.value);
    // With `clink` a channel shows the name and color of its source, and none without a source (firmware 3.1.1).
    const shows = (ch) => {
      const [group, input] = ['grp', 'in'].map((field) => leaf(`${ch}in/conn/${field}`).p.value);
      const from = leaf(`${ch}clink`).p.value ? `/io/in/${group}/${input}/` : ch;
      for (const [field, none] of [['name', ''], ['col', 1]]) store(`${ch}$${field}`, byPath.get(from + field)?.p.value ?? none);
    };
    const [, own, what] = /^(\/ch\/\d+\/)(clink|in\/conn\/(?:grp|in))$/.exec(path) ?? [];
    if (own && (what === 'clink' || leaf(`${own}clink`).p.value)) shows(own);
    if (/^\/io\/in\/.*(name|col)$/.test(path)) for (const n of range(1, 40)) if (leaf(`/ch/${n}/clink`).p.value) shows(`/ch/${n}/`);
    if (path === '/$ctl/lib/$action') {
      const at = leaf('/$ctl/lib/$actidx').p.value;
      const chosen = leaf('/$ctl/lib/$actionidx').p.value;
      if (p.value === 'GO' && chosen) scene(chosen);
      if (p.value === 'GONEXT') scene(at + 1);
      if (p.value === 'GOPREV') scene(at - 1);
      p.value = 'IDLE';
    }
  };

  /** The desk's own grid: 1024 fader positions (40 dB per unit, where the document gives raw values), or the steps. */
  const snap = (p, v) => {
    if (p.type === 3) return v > -10 ? Math.fround((Math.round(((v + 30) / 40) * 1023) / 1023) * 40 - 30) : v;
    if (p.type !== 1) return v;
    const step = (p.max - p.min) / (p.steps - 1);
    return Math.fround(p.min + Math.round((v - p.min) / step) * step);
  };
  const deaf = new Set();
  function assign(client, node, sent) {
    const { p } = node;
    let value = sent;
    sets.push({ path: node.path, value });
    if (!p || p.ro || deaf.has(node.path) || leaf('/$syscfg/tcplock').p.value) return;
    if (p.type === 5 && typeof value === 'number') value = p.items[value];
    const fits = p.type === 5 ? p.items.includes(value) : p.type === 7 ? typeof value === 'string' : typeof value === 'number';
    if (!fits) return;
    p.value = p.type < 5 ? snap(p, Math.min(p.max ?? 10, Math.max(p.min ?? -144, value))) : value;
    report(node, echo ? null : client);
    if (node.path.endsWith('/fdr') && byPath.has(node.path.replace(/fdr$/, '$fdr'))) store(node.path.replace(/fdr$/, '$fdr'), p.value);
    consequences(node);
  }

  const udp = dgram.createSocket('udp4');
  let stopped = false;
  const server = net.createServer({ noDelay: true }, (socket) => {
    let selected = null; // the channel the client selected
    let esc = false;
    const buf = [];
    const mbuf = [];
    let node = root;
    let idle = null;
    let meter = null; // { id, until, spec }: a desk (firmware 3.1.1) keeps one report for each connection, the last one asked for
    let udpPort = 0;
    const alive = () => {
      clearTimeout(idle);
      idle = setTimeout(() => socket.destroy(), idleMs);
    };
    const client = {
      socket,
      greeted: false,
      reply(bytes) {
        if (frozen || socket.destroyed) return;
        const out = Buffer.from([...(client.greeted ? [] : [0xdf, 0xd1]), ...escape(bytes)]);
        client.greeted = true;
        const size = chunk || out.length;
        for (let i = 0; i < out.length; i += size) socket.write(out.subarray(i, i + size));
      },
    };
    clients.add(client);
    alive();

    /** The bytes that follow the token at the front of `buf`, or -1 while that is not known yet. */
    const sizeOf = (b) => {
      if (b >= 0x80 && b <= 0xbf) return b - 0x7f;
      if (b === 0xd1) return buf.length > 1 ? buf[1] + 2 : -1;
      return { 0xd3: 2, 0xd4: 4, 0xd5: 4, 0xd7: 4 }[b] ?? 0;
    };
    /** One engine token off the front of `buf`; false while it is not complete. */
    const step = () => {
      const b = buf[0];
      const size = sizeOf(b);
      if (size < 0 || buf.length < 1 + size) return false;
      const data = Buffer.from(buf.splice(0, 1 + size).slice(1));
      const value = (v) => {
        tokens.push('value');
        assign(client, node, v);
      };
      if (b <= 0x3f) value(b);
      else if (b >= 0x80 && b <= 0xbf) value(data.toString());
      else if (b === 0xd0) value('');
      else if (b === 0xd1) value(data.subarray(1).toString());
      else if (b === 0xd3) value(data.readInt16BE());
      else if (b === 0xd4) value(data.readInt32BE());
      else if (b === 0xd5) value(data.readFloatBE());
      else if (b === 0xd7) node = byHash.get(data.readUInt32BE()) ?? { children: [], p: null, path: '?' };
      else if (b === 0xda) node = root;
      else if (b === 0xdc) {
        tokens.push('read');
        // A node answers with every value under it. The document shows only a parameter asked; another program that works
        // with the desk reads everything this way, from the root. `shallow`: it does not.
        const under = (at) => (at.p ? [at] : shallow ? [] : at.children.flatMap(under));
        client.reply([...under(node).flatMap((at) => [0xd7, ...l(at.hash), ...valueToken(at.p)]), 0xde]);
      } else if (b === 0xdd) {
        tokens.push('define');
        client.reply([...(node.p ? [node] : node.children).flatMap(definition), 0xde]);
      } else tokens.push(`unexpected ${b.toString(16)}`);
      return true;
    };

    /** The metering channel: d3 port, d4 id (alone: another five seconds), dc … de the meters. */
    const meterStep = () => {
      const b = mbuf[0];
      if (b === 0xd3) {
        if (mbuf.length < 3) return false;
        udpPort = (mbuf[1] << 8) | mbuf[2];
        mbuf.splice(0, 3);
      } else if (b === 0xd4) {
        if (mbuf.length < 5) return false;
        const id = Buffer.from(mbuf.splice(0, 5).slice(1)).toString('hex');
        if (meter?.id !== id) meter = { id, spec: null };
        meter.until = Date.now() + 5000;
        if (mbuf[0] !== 0xdc) meters.renewals++;
      } else if (b === 0xdc) {
        const end = mbuf.indexOf(0xde);
        if (end < 0) return false;
        meter.spec = mbuf.splice(0, end + 1);
        if (meter.spec.includes(0xaa)) meters.spectrum++;
        if (meter.spec.includes(0xa6)) meters.effects++;
        if (meter.spec.includes(0xa0)) meters.requests++;
      } else mbuf.shift();
      return true;
    };
    const metering = setInterval(() => {
      if (!udpPort || frozen || stopped) return;
      if (!meter?.spec || meter.until < Date.now()) return;
      const out = [];
      let type = 0;
      for (const b of meter.spec.slice(1, -1)) {
        if (b >= 0xa0) type = b;
        if (b === 0xaa) out.push(...bands);
        else if (b < 0xa0 && type === 0xa6) out.push(...units.subarray(b * 10, (b + 1) * 10));
        else if (b < 0xa0 && type === 0xa5) out.push(...words.subarray(76 * 8 + b * 4, 76 * 8 + (b + 1) * 4));
        else if (b < 0xa0) out.push(...words.subarray(([0, 40, 48, 64, 68][type - 0xa0] + b) * 8, ([0, 40, 48, 64, 68][type - 0xa0] + b + 1) * 8));
      }
      const packet = Buffer.alloc(4 + out.length * 2);
      packet.write(meter.id, 'hex');
      out.forEach((v, i) => packet.writeInt16BE(v, 4 + i * 2));
      udp.send(packet, udpPort, '127.0.0.1');
    }, 50);

    socket.on('data', (data) => {
      alive();
      for (const b of data) {
        const put = (...bytes) => (selected === 0xd3 ? mbuf : buf).push(...bytes);
        if (selected === null && b !== 0xdf && !esc) tokens.push('no channel selected');
        if (!esc) {
          if (b === 0xdf) esc = true;
          else put(b);
        } else if (b === 0xdf) put(0xdf);
        else {
          esc = false;
          if (b === 0xde) put(0xdf);
          else if (b >= 0xd0 && b < 0xde) selected = b;
          else put(0xdf, b);
        }
      }
      while (buf.length && step());
      while (mbuf.length && meterStep());
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(idle);
      clearInterval(metering);
      clients.delete(client);
    });
  });

  await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
  const bound = server.address().port;
  udp.on('message', (msg, from) => {
    if (msg.toString() === 'WING?') udp.send('WING,127.0.0.1,FOH,ngc-full,TEST0001,3.0.5', from.port, from.address);
  });
  await new Promise((resolve) => udp.bind(bound, '127.0.0.1', resolve));

  const drop = () => {
    for (const c of clients) c.socket.destroy();
  };
  return {
    port: bound,
    address: `127.0.0.1:${bound}`,
    sets,
    tokens,
    meters,
    get clients() {
      return clients.size;
    },
    get: (path) => leaf(path).p.value,
    change(path, value) {
      store(path, value);
      consequences(leaf(path));
    },
    deaf,
    quiet: (path, value) => store(path, value, false),
    /** Bytes no request asked for, on every connection. */
    raw(bytes) {
      for (const c of clients) c.reply(bytes);
    },
    scene,
    level: (at, db) => (words[at] = db * 256),
    band: (i, db) => (bands[i] = db * 256),
    /** One of an effect unit's ten meter words, as it is sent. */
    effect: (n, at, word) => (units[(n - 1) * 10 + at] = word),
    freeze: () => (frozen = true),
    thaw: () => (frozen = false),
    drop,
    async stop() {
      stopped = true;
      drop();
      await Promise.all([new Promise((r) => server.close(r)), new Promise((r) => udp.close(r))]);
    },
  };
}
