/**
 * An X32 or an X-Air on loopback, written from the documents ("Unofficial X32/M32 OSC Remote Protocol"; the X-Air parameter list
 * 1.14) and not from the driver: it shares no code with ext/audio/drivers, so a misreading there does not cancel out here. It
 * answers only the addresses the documents list, with the types they give, and keeps every other question in `unknown`.
 *
 *   const desk = await startDesk('x32' | 'xair', { port, loseEvery })        loseEvery: drops each n-th datagram either way
 *   desk.address, desk.sets [{ address, value }], desk.unknown, desk.meters  desk.get(address)
 *   desk.change(address, value)     on the surface: reported to every client that asked for reports in the last ten seconds
 *   desk.band(i, dB)                a band of the analyser; desk.meters[id] counts what was asked for
 *   desk.deaf                       a Set of addresses whose sets the desk ignores
 *   desk.freeze(), desk.thaw(), desk.stop()
 */
import dgram from 'node:dgram';

const APPLIED_MS = 1;

const pad4 = (b) => Buffer.concat([b, Buffer.alloc(4 - (b.length % 4))]); // at least one zero
const osc = (address, types = '', values = []) => {
  const parts = [pad4(Buffer.from(address))];
  if (types) parts.push(pad4(Buffer.from(`,${types}`)));
  [...types].forEach((t, i) => {
    const b = Buffer.alloc(4);
    if (t === 'i') b.writeInt32BE(values[i]);
    if (t === 'f') b.writeFloatBE(values[i]);
    if (t === 'b') parts.push((b.writeInt32BE(values[i].length), b), values[i]);
    else parts.push(t === 's' ? pad4(Buffer.from(values[i])) : b);
  });
  return Buffer.concat(parts);
};

const N32 = '(0[1-9]|[12]\\d|3[0-2])';
const N16 = '(0[1-9]|1[0-6])';
const EQ = (n) => [[`eq/on`, 'i', 0], [`eq/[1-${n}]/type`, 'i', 2], [`eq/[1-${n}]/[fgq]`, 'f', 0.5]];
const GATE = [['gate/on', 'i', 0], ['gate/(mode|keysrc)', 'i', 0], ['gate/(thr|range|attack|hold|release)', 'f', 0.5], ['gate/filter/(on|type)', 'i', 0], ['gate/filter/f', 'f', 0.5]];
const DYN = (more) => [[`dyn/(on|mode|det|env|auto|ratio|keysrc${more})`, 'i', 0], ['dyn/(thr|knee|mgain|attack|hold|release|mix)', 'f', 0.5], ['dyn/filter/(on|type)', 'i', 0], ['dyn/filter/f', 'f', 0.5]];
const NAME = [['config/name', 's', ''], ['config/color', 'i', 1]];
/** What the numbered values of an effect are, i or f, by the type's number in slots 1 to 4 and in the X32's 5 to 8 ("Effects Parameters"). */
const FX = { 0: 'ffffffffffff', 10: 'ffiiifffffff', 27: 'f'.repeat(64), 28: 'f'.repeat(32), 39: `iifffififiiff${'ffi'.repeat(5)}i`, 44: 'iffif', 60: 'ffffff' };
const FX_INSERT = { 0: 'f'.repeat(64), 1: 'f'.repeat(32), 15: 'iffif' };
const GEQ = '(20|25|31\\.5|40|50|63|80|100|125|160|200|250|315|400|500|630|800|1k|1k25|1k6|2k|2k5|3k15|4k|5k|6k3|8k|10k|12k5|16k|20k)';
const under = (base, rows) => rows.map(([re, t, v]) => [new RegExp(`^${base}/${re}$`), t, v]);

const MODELS = {
  x32() {
    const mix = [['mix/on', 'i', 1], ['mix/fader', 'f', 0.75], ['mix/(st|mono)', 'i', 1], ['mix/(pan|mlevel)', 'f', 0.5]];
    const sends = (n) => [[`mix/${n}/on`, 'i', 1], [`mix/${n}/level`, 'f', 0], ['mix/(01|03|05|07|09|11|13|15)/(type|panFollow)', 'i', 3], ['mix/(01|03|05|07|09|11|13|15)/pan', 'f', 0.5]];
    const grp = [['grp/(dca|mute)', 'i', 0]];
    const ins = [['insert/(on|pos|sel)', 'i', 0]];
    return {
      info: ['127.0.0.1', 'X32-TEST', 'X32', '4.06'],
      rows: [
        ...under(`/ch/${N32}`, [...NAME, ['config/source', 'i', 1], ['delay/on', 'i', 0], ['delay/time', 'f', 0], ['preamp/trim', 'f', 0.5], ['preamp/(invert|hpon|hpslope)', 'i', 0], ['preamp/hpf', 'f', 0.5], ...GATE, ...DYN('|pos'), ...ins, ...EQ(4), ...mix, ...sends(N16), ...grp]),
        ...under('/ch/0[1-8]', [['automix/group', 'i', 0], ['automix/weight', 'f', 0.5]]),
        ...under('/auxin/0[1-8]', [...NAME, ['config/source', 'i', 0], ['preamp/trim', 'f', 0.5], ['preamp/invert', 'i', 0], ...EQ(4), ...mix, ...sends(N16), ...grp]),
        ...under('/fxrtn/0[1-8]', [...NAME, ...EQ(4), ...mix, ...sends(N16), ...grp]),
        ...under(`/bus/${N16}`, [...NAME, ...DYN('|pos'), ...ins, ...EQ(6), ...mix, ...sends('0[1-6]'), ...grp]),
        ...under('/mtx/0[1-6]', [...NAME, ...DYN('|pos'), ...ins, ...EQ(6), ['mix/on', 'i', 1], ['mix/fader', 'f', 0.75], ...grp]),
        ...under('/main/(st|m)', [...NAME, ...DYN('|pos'), ...ins, ...EQ(6), ['mix/on', 'i', 1], ['mix/fader', 'f', 0.75], ...sends('0[1-6]'), ...grp]),
        ...under('/main/st', [['mix/pan', 'f', 0.5]]),
        ...under('/dca/[1-8]', [['on', 'i', 1], ['fader', 'f', 0.75], ...NAME]),
        [/^\/config\/mute\/[1-6]$/, 'i', 0],
        [/^\/-stat\/solosw\/(0[1-9]|[1-7]\d|80)$/, 'i', 0],
        [/^\/headamp\/(0\d\d|1[01]\d|12[0-7])\/gain$/, 'f', 0.5],
        [/^\/headamp\/(0\d\d|1[01]\d|12[0-7])\/phantom$/, 'i', 0],
        [/^\/-ha\/([0-3]\d)\/index$/, 'i', -1],
        [/^\/-show\/prepos\/current$/, 'i', 0],
        [/^\/-show\/showfile\/show\/name$/, 's', 'SUNDAY'],
        [/^\/-show\/showfile\/scene\/0\d\d\/hasdata$/, 'i', 0],
        [/^\/-show\/showfile\/scene\/0\d\d\/name$/, 's', ''],
        [/^\/-prefs\/show_control$/, 'i', 1],
        [/^\/-action\/goscene$/, 'i', 0],
        [/^\/fx\/[1-8]\/type$/, 'i', 0],
        [/^\/fx\/[1-4]\/source\/[lr]$/, 'i', 0],
        ...under(`/outputs/(main/${N16}|aux/0[1-6]|p16/${N16}|(aes|rec)/0[12])`, [['src', 'i', 0], ['pos', 'i', 8]]),
        ...under(`/outputs/(main/${N16}|aux/0[1-6]|p16/${N16}|aes/0[12])`, [['invert', 'i', 0]]),
        ...under(`/outputs/main/${N16}/delay`, [['on', 'i', 0], ['time', 'f', 0]]),
        [/^\/config\/userrout\/out\/(0[1-9]|[1-3]\d|4[0-8])$/, 'i', 0],
        [new RegExp(`^/config/userrout/in/${N32}$`), 'i', 0],
        [/^\/config\/routing\/routswitch$/, 'i', 0],
        [/^\/config\/routing\/(IN|PLAY)\/(1-8|9-16|17-24|25-32|AUX)$/, 'i', 0],
        [/^\/config\/routing\/AES50[AB]\/(1-8|9-16|17-24|25-32|33-40|41-48)$/, 'i', 0],
        [/^\/config\/routing\/CARD\/(1-8|9-16|17-24|25-32)$/, 'i', 0],
        [/^\/-prefs\/rta\/(source|pos|det)$/, 'i', 0],
        [/^\/-prefs\/rta\/decay$/, 'f', 0.5],
        [/^\/-stat\/rtasource$/, 'i', 72],
        [/^\/config\/routing\/OUT\/(1-4|5-8|9-12|13-16)$/, 'i', 0],
      ],
      spectrum: ['/meters/15', 50],
      load: '/-action/goscene',
      active: '/-show/prepos/current',
      channel: (n) => `/ch/${String(n).padStart(2, '0')}/mix/fader`,
      /** `id` → [how many floats, the values given]. */
      blob(id, levels) {
        const count = { '/meters/0': 70, '/meters/1': 96, '/meters/2': 49, '/meters/9': 32, '/meters/13': 48, '/meters/14': 80 }[id];
        const b = Buffer.alloc(4 + count * 4);
        b.writeInt32LE(count);
        // What a gate or a compressor leaves of the level: all of it.
        const gains = { '/meters/1': 32, '/meters/2': 25 }[id] ?? count;
        for (let i = gains; i < count; i++) b.writeFloatLE(1, 4 + i * 4);
        for (const [i, v] of Object.entries(levels[id] ?? {})) b.writeFloatLE(v, 4 + i * 4);
        return b;
      },
    };
  },
  xair() {
    const mix = [['mix/on', 'i', 1], ['mix/fader', 'f', 0.75], ['mix/lr', 'i', 1], ['mix/pan', 'f', 0.5]];
    const sends = [['mix/(0[1-9]|10)/level', 'f', 0], ['mix/(0[1-9]|10)/grpon', 'i', 0], ['mix/(0[1-9]|10)/tap', 'i', 3], ['mix/0[135]/pan', 'f', 0.5]];
    const rtn = [['preamp/rtntrim', 'f', 0.5], ['preamp/rtnsw', 'i', 0]];
    const grp = [['grp/(dca|mute)', 'i', 0]];
    const ins = [['insert/(on|sel)', 'i', 0]];
    return {
      info: ['127.0.0.1', 'XR18-TEST', 'XR18', '1.18'],
      rows: [
        ...under(`/ch/${N16}`, [...NAME, ['config/(insrc|rtnsrc)', 'i', 0], ...rtn, ['preamp/(invert|hpon)', 'i', 0], ['preamp/hpf', 'f', 0.5], ...GATE, ...DYN(''), ...ins, ...EQ(4), ...mix, ...sends, ...grp, ['automix/group', 'i', 0], ['automix/weight', 'f', 0.5]]),
        ...under('/rtn/(aux|[1-4])', [...NAME, ['config/rtnsrc', 'i', 0], ...rtn, ...EQ(4), ...mix, ...sends, ...grp]),
        [/^\/fx\/[1-4]\/(type|insert)$/, 'i', 0],
        ...under('/(bus/[1-6]|lr)', [[`geq/${GEQ}`, 'f', 0.5]]),
        ...under('/bus/[1-6]', [...NAME, ...DYN(''), ...ins, ...EQ(6), ['eq/mode', 'i', 0], ...mix, ...grp]),
        ...under('/fxsend/[1-4]', [...NAME, ['mix/on', 'i', 1], ['mix/fader', 'f', 0.75], ...grp]),
        ...under('/lr', [...NAME, ['dyn/(on|mode|det|env|auto|ratio)', 'i', 0], ...DYN('').slice(1), ...ins, ...EQ(6), ['eq/mode', 'i', 0], ['mix/on', 'i', 1], ['mix/fader', 'f', 0.75], ['mix/pan', 'f', 0.5]]),
        ...under('/dca/[1-4]', [['on', 'i', 1], ['fader', 'f', 0.75], ...NAME]),
        [/^\/config\/mute\/[1-4]$/, 'i', 0],
        [/^\/-stat\/solosw\/(0[1-9]|[1-4]\d|5[0-4])$/, 'i', 0],
        [/^\/headamp\/(0[1-9]|1\d|2[0-4])\/gain$/, 'f', 0.5],
        [/^\/headamp\/(0[1-9]|1[0-6])\/phantom$/, 'i', 0],
        [/^\/routing\/main\/0[12]\/src$/, 'i', 0],
        [/^\/routing\/(aux\/0[1-6]|p16\/(0[1-9]|1[0-6])|usb\/(0[1-9]|1[0-8]))\/(src|pos)$/, 'i', 0],
        [/^\/-stat\/rta\/(source|pos)$/, 'i', 0],
        [/^\/-prefs\/rta\/det$/, 'i', 0],
        [/^\/-prefs\/rta\/decay$/, 'f', 0.5],
        [/^\/-snap\/(index|load)$/, 'i', 1],
        [/^\/-snap\/(name|(0[1-9]|[1-5]\d|6[0-4])\/name)$/, 's', ''],
      ],
      spectrum: ['/meters/4', 100],
      load: '/-snap/load',
      active: '/-snap/index',
      channel: (n) => (n <= 16 ? `/ch/${String(n).padStart(2, '0')}/mix/fader` : null),
      blob(id, levels) {
        const count = { '/meters/1': 40, '/meters/3': 56, '/meters/5': 44, '/meters/6': 39 }[id];
        const rest = id === '/meters/6' ? 0 : -128; // no reduction, or no level
        const b = Buffer.alloc(4 + count * 2);
        b.writeInt32LE(count);
        for (let i = 0; i < count; i++) b.writeInt16LE(Math.round((levels[id]?.[i] ?? rest) * 256), 4 + i * 2);
        return b;
      },
    };
  },
};

export async function startDesk(type, { port = 0, loseEvery = 0 } = {}) {
  const model = MODELS[type]();
  const store = new Map();
  const sets = [];
  const unknown = [];
  const deaf = new Set();
  const meters = { requests: 0 };
  const levels = {};
  const clients = new Map(); // `host:port` → { rinfo, until }
  const metering = new Map(); // id → { rinfo, until }
  let frozen = false;
  let rtaPage = false;
  let count = 0;

  const slot = (address) => {
    if (!store.has(address)) {
      const [, unit, nn] = /^\/fx\/([1-8])\/par\/(\d\d)$/.exec(address) ?? [];
      const held = unit && slot(`/fx/${unit}/type`);
      const kind = held && (unit > 4 ? FX_INSERT : FX)[held.v]?.[nn - 1];
      const row = unit ? kind && [null, kind, kind === 'f' ? 0.5 : 0] : model.rows.find(([re]) => re.test(address));
      if (!row) return null;
      const ha = /^\/-ha\/(\d\d)\/index$/.exec(address);
      store.set(address, { t: row[1], v: ha && Number(ha[1]) < 32 ? Number(ha[1]) : row[2] });
    }
    return store.get(address);
  };
  const lost = () => loseEvery > 0 && ++count % loseEvery === 0;
  const udp = dgram.createSocket('udp4');
  const send = (msg, { address, port: to }) => !frozen && !lost() && udp.send(msg, to, address);
  const report = (address, except) => {
    const { t, v } = slot(address);
    for (const [id, { rinfo, until }] of clients) if (id !== except && until > Date.now()) send(osc(address, t, [v]), rinfo);
  };
  const follow = (address, value) => {
    // Another effect: the numbers start anew.
    if (/^\/fx\/\d\/type$/.test(address)) for (const at of store.keys()) if (at.startsWith(address.replace('type', 'par/'))) store.delete(at);
    // On its own page the X32's analyser listens to what is set, before or after the equaliser, and says so by another number.
    if (type === 'x32' && rtaPage && /^\/-prefs\/rta\/(source|pos)$/.test(address)) {
      const set = slot('/-prefs/rta/source').v;
      if (set > 0) change('/-stat/rtasource', (set === 1 ? 72 : set - 2) + slot('/-prefs/rta/pos').v * 98);
    }
    if (address !== model.load) return;
    if (value < 0) return;
    // An X32 whose scene page shows cues does not say which scene it has, but every X32 says that one is loaded.
    if (type !== 'x32' || slot('/-prefs/show_control').v === 1) {
      slot(model.active).v = value;
      report(model.active);
    }
    for (let n = 1; n <= 32; n++) if (model.channel(n)) slot(model.channel(n)).v = 0.5; // −10 dB; no report, as the documents promise none
    if (type === 'x32') change(address, -1);
  };

  const late = new Map(); // address → applies the set that is on its way
  const change = (address, value) => {
    late.get(address)?.(); // what came first is first
    slot(address).v = value;
    report(address);
    follow(address, value);
  };
  /** The analyser's table: a hundred words of 1/256 dB, little endian, whatever the count before them counts. */
  const bands = new Int16Array(100).fill(-0x8000);
  const spectrum = () => {
    const b = Buffer.alloc(204);
    b.writeInt32LE(model.spectrum[1]);
    bands.forEach((v, i) => b.writeInt16LE(v, 4 + i * 2));
    return b;
  };

  udp.on('message', (msg, rinfo) => {
    if (frozen || lost()) return;
    const end = msg.indexOf(0);
    const address = msg.toString('latin1', 0, end);
    const id = `${rinfo.address}:${rinfo.port}`;
    let at = (end + 4) & ~3;
    const types = msg[at] === 0x2c ? msg.toString('latin1', at + 1, msg.indexOf(0, at)) : '';
    at = types ? (msg.indexOf(0, at) + 4) & ~3 : msg.length;
    if (address === '/xinfo') return send(osc('/xinfo', 'ssss', model.info), rinfo);
    if (address === '/xremote') return void clients.set(id, { rinfo, until: Date.now() + 10_000 });
    if (address === '/meters') {
      meters.requests++;
      const which = msg.toString('latin1', at, msg.indexOf(0, at));
      meters[which] = (meters[which] ?? 0) + 1;
      return void metering.set(which, { rinfo, until: Date.now() + 10_000 });
    }
    const held = slot(address);
    if (!held) return void unknown.push(address);
    if (!types) return send(osc(address, held.t, [held.v]), rinfo);
    const value = types === 's' ? msg.toString('utf8', at, msg.indexOf(0, at)) : types === 'f' ? msg.readFloatBE(at) : msg.readInt32BE(at);
    sets.push({ address, value, type: types });
    if (types !== held.t || deaf.has(address)) return;
    // Applied a little later than the next question is answered (measured on an X32, firmware 4.15).
    late.get(address)?.();
    const apply = () => {
      if (late.get(address) !== apply) return;
      late.delete(address);
      held.v = types === 'f' ? Math.fround(Math.min(1, Math.max(0, value))) : value;
      report(address, id); // not to the one who set it
      follow(address, value);
    };
    late.set(address, apply);
    setTimeout(apply, APPLIED_MS);
  });
  const timer = setInterval(() => {
    for (const [id, { rinfo, until }] of metering) if (until > Date.now()) send(osc(id, 'b', [id === model.spectrum[0] ? spectrum() : model.blob(id, levels)]), rinfo);
  }, 50);
  await new Promise((resolve) => udp.bind(port, '127.0.0.1', resolve));
  return {
    port: udp.address().port,
    address: `127.0.0.1:${udp.address().port}`,
    sets,
    unknown,
    deaf,
    meters,
    get: (address) => slot(address).v,
    quiet: (address, value) => (slot(address).v = value),
    change,
    /** A band of the analyser, 0 to 99, in dB. */
    band: (i, db) => (bands[i] = db * 256),
    /** One value of a meter table: linear on an X32, dB on an X-Air. */
    level: (id, at, value) => ((levels[id] ??= {})[at] = value),
    freeze: () => (frozen = true),
    thaw: () => (frozen = false),
    /** Whether the X32 shows its analyser's page: only then does its preference move it. */
    showRta: (on) => (rtaPage = on),
    async stop() {
      clearInterval(timer);
      await new Promise((resolve) => udp.close(resolve));
    },
  };
}
