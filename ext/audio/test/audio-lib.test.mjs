/**
 * The pure parts: the WING's byte codec against the examples "WING Remote Protocols" V3.0.5-1 prints, its names in ours, and the
 * model every desk shares.
 *
 *   node test/run.mjs ext/audio/test/audio-lib.test.mjs
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { panelQuery, readPanelQuery } from '@studio/panel-url';
import { qrMatrix } from '../lib/qr.js';
import { broadcastAddresses, parseAddress } from '../backend.js';
import { bandsOf, curve, hzToPosition, shapeOf } from '../lib/eq.js';
import { ENGINE, METERS, createUnstuffer, defineRequest, encodeValue, meterPayload, meterRenewal, meterRequest, parseDiscovery, parseTokens, readRequest, stuff } from '../drivers/wing-codec.js';
import { DESK, METER_SPEC, fromDesk, nodeOf, paramOf, readEffectMeters, readMeters, schemaOf, toDesk } from '../drivers/wing-tree.js';
import { partOf } from '../lib/parts.js';
import { createHistory } from '../lib/spectrogram.js';
import { LEVEL, check, dbToPosition, effectOf, formatDb, bandHz, deskKey, meterFrame, meterReader, mirrorOf, ofDesk, positionToDb, sendOf, spectrumFrame, stripOf, stripsOf, took } from '../lib/model.js';
import { createTap, inTempo } from '../lib/tap.js';
import { MODELS } from '../drivers/osc-effects.js';
import { LAYOUTS } from '../drivers/osc-layout.js';
import { createReductions } from '../drivers/osc-reduction.js';
import { DRIVERS } from '../drivers/index.js';
import fs from 'node:fs';

const hex = (s) => Buffer.from(s.replace(/\s/g, ''), 'hex');
const tokensOf = (s) => parseTokens(hex(s)).tokens;
const viewOf = (b) => new DataView(b.buffer, b.byteOffset, b.length);

test('the manifest declares exactly the makes the drivers speak', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  const type = manifest.properties['channel/audio/*'].properties.type;
  assert.deepEqual(type.enum, DRIVERS.map((driver) => driver.type));
  assert.deepEqual(Object.keys(type.gddOptions.labels), type.enum);
});

test('escape bytes, as printed on page 83', () => {
  assert.equal(stuff(0xd0, hex('d702dfaf0e02')).toString('hex'), 'dfd0d702dfaf0e02');
  assert.equal(stuff(0xd1, hex('d702dfdf0e02')).toString('hex'), 'dfd1d702dfdf0e02');
  assert.equal(stuff(0xd0, hex('d702dfd10e02')).toString('hex'), 'dfd0d702dfded10e02');
  // Received: an escaped escape byte, and a bare one before a byte that selects no channel.
  assert.equal(createUnstuffer()(hex('d702dfdeaf0e02'))[0].data.toString('hex'), 'd702dfaf0e02');
  assert.equal(createUnstuffer()(hex('d702dfaf0e02'))[0].data.toString('hex'), 'd702dfaf0e02');
});

test('whatever is stuffed comes back, wherever the stream is cut', () => {
  const nasty = [0xdf, 0xde, 0xd0, 0xd1, 0xdd, 0xe0, 0x00];
  for (let round = 0; round < 7 ** 4; round++) {
    const data = Buffer.from([0, 1, 2, 3].map((i) => nasty[Math.floor(round / 7 ** i) % 7]));
    const wire = Buffer.concat([stuff(ENGINE, data), stuff(METERS, data)]);
    for (const size of [1, 3, wire.length]) {
      const feed = createUnstuffer();
      const got = { [ENGINE]: [], [METERS]: [] };
      for (let at = 0; at < wire.length; at += size) for (const run of feed(wire.subarray(at, at + size))) got[run.channel].push(...run.data);
      assert.deepEqual([got[ENGINE], got[METERS]], [[...data], [...data]], data.toString('hex'));
    }
  }
});

test('the root definitions of page 25', () => {
  const tokens = tokensOf(`df00180000000097a0043900000524737461740553544154450000df001100000000edca7af9000003636667000000df00
    1500000000f89818a600000724737973636667000000df001300000000294f7794000002696f03492f4f0000df00170000
    000070b101390000026368074348414e4e454c0000df001c000000008fa3078d0000036175780b415558204348414e4e45
    4c0000df001400000000f46c185e000003627573034255530000df00160000000004d3a3a80000046d61696e044d41494e
    0000df001700000000f82a5af20000036d7478064d41545249580000df001400000000e313aeff00000364636103444341
    0000df001c00000000d252398b0000046d6772700a4d5554452047524f55500000df001700000000473c91340000026678
    07454646454354530000df002200000000b4296fc900000563617264730f455850414e53494f4e2043415244530000df00
    180000000057297a28000004706c617906504c415945520000df001900000000fab1762c000003726563085245434f5244
    45520000df001900000000cbb951430000042463746c07434f4e54524f4c0000de`);
  const names = ['$stat', 'cfg', '$syscfg', 'io', 'ch', 'aux', 'bus', 'main', 'mtx', 'dca', 'mgrp', 'fx', 'cards', 'play', 'rec', '$ctl'];
  assert.deepEqual(tokens.map((t) => t.def?.name ?? 'end'), [...names, 'end']);
  assert.deepEqual(tokens[4].def, { parent: 0, hash: 0x70b10139, index: 0, name: 'ch', title: 'CHANNEL', type: 'node', unit: null, readOnly: false });
  assert.equal(Buffer.from(defineRequest(null)).toString('hex'), 'dadd');
});

test('the DAW definitions, requests and values of pages 25-27', () => {
  const [on, conn, ro] = tokensOf(`df0022df17c2423cb129d50000026f6e0a44415720454e41424c4500400000000000000001
    df0028df17c2424e5c7f34000004636f6e6e0a434f4e4e454354494f4e005000020344494e000355534200
    df001fdf17c242beefaeab000003246f6e06444157204f4e02400000000000000001`).map((t) => t.def);
  assert.deepEqual(on, { parent: 0xdf17c242, hash: 0x3cb129d5, index: 0, name: 'on', title: 'DAW ENABLE', type: 'int', unit: null, readOnly: false, min: 0, max: 1 });
  assert.deepEqual([conn.type, conn.items], ['enum', [['DIN', ''], ['USB', '']]]);
  assert.equal(ro.readOnly, true);
  const alone = tokensOf('df001fdf17c242beefaeab000003246f6e06444157204f4e00400000000000000001de');
  assert.equal(alone[0].def.readOnly, false);
  assert.deepEqual(alone[1], { end: true });
  assert.equal(Buffer.from(readRequest(0xbeefaeab)).toString('hex'), 'd7beefaeabdc');
  assert.equal(Buffer.from(defineRequest(0xdf17c242)).toString('hex'), 'd7df17c242dd');
  assert.deepEqual(encodeValue('int', 1), [1]);
  assert.deepEqual(tokensOf('d7beefaeab01de'), [{ hash: 0xbeefaeab }, { value: 1 }, { end: true }]);
});

test('the events of page 28, and a token cut short waits for its rest', () => {
  const dump = hex('d738ae75c2d5c3100000d77e463474d5c3100000');
  assert.deepEqual(parseTokens(dump).tokens, [{ hash: 0x38ae75c2 }, { value: -144 }, { hash: 0x7e463474 }, { value: -144 }]);
  for (let cut = 0; cut < dump.length; cut++) {
    const head = parseTokens(dump.subarray(0, cut));
    assert.equal(head.tokens.length + parseTokens(dump.subarray(head.used)).tokens.length, 4, `cut at ${cut}`);
  }
  assert.deepEqual(tokensOf('d7f50f69f801d726855cd301'), [{ hash: 0xf50f69f8 }, { value: 1 }, { hash: 0x26855cd3 }, { value: 1 }]);
});

test('every value encoding comes back as itself', () => {
  const ints = [0, 63, 64, -1, 16384, 40000, -40000].map((v) => ['int', v]);
  const texts = ['', 'Vox', 'x'.repeat(64), 'x'.repeat(65), 'x'.repeat(256), 'Žalm'].map((v) => ['string', v]);
  for (const [type, value] of [...ints, ...texts, ['fader', -144], ['lin', 0.1], ['fenum', 1.1], ['enum', 'POST']]) {
    const bytes = Buffer.from(encodeValue(type, value));
    assert.deepEqual(parseTokens(bytes), { tokens: [{ value }], used: bytes.length }, `${type} ${value}`);
  }
});

test('a definition that makes no sense is passed over, not the stream', () => {
  const tokens = tokensOf('df0004 00000000 d7beefaeab01de');
  assert.ok(tokens[0].bad);
  assert.deepEqual(tokens.slice(1), [{ hash: 0xbeefaeab }, { value: 1 }, { end: true }]);
});

test('the meter requests of pages 86-87 and a meter packet', () => {
  // The document sends the port and the rest as two messages; this is the same bytes in one.
  assert.equal(stuff(METERS, meterRequest(0x3737, 2, [[0xa0, 2]])).toString('hex'), 'dfd3d33737d400000002dca00001de');
  assert.equal(stuff(METERS, meterRenewal(2)).toString('hex'), 'dfd3d400000002');
  const packet = hex('00000002 f9fb f9fb fcfb fcfb f9fb 0000 ee01 0000');
  const [[kind, n, levels]] = readMeters(meterPayload(packet, 2), () => undefined);
  assert.deepEqual([kind, n], ['ch', 1]);
  assert.ok(Math.abs(levels.in + 6) < 0.05 && Math.abs(levels.out + 3) < 0.05, JSON.stringify(levels));
  assert.equal(meterPayload(packet, 3), null);
});

test('the meters of every strip fit one datagram, each in its own place, and come back out of a frame', () => {
  const words = METER_SPEC.reduce((n, [type, count]) => n + count * (type === 0xa5 ? 4 : 8), 0);
  assert.ok(words * 2 + 4 < 1472, 'one datagram without fragments');
  const payload = Buffer.alloc(words * 2);
  for (let i = 0; i < words; i++) payload.writeInt16BE(i - words, i * 2);
  const all = [...readMeters(payload, () => 'LA')]; // 20 dB for a word of 256
  assert.equal(all.length, 92);
  assert.equal(new Set(all.map(([, , l]) => l.in)).size, 92);
  assert.equal([...readMeters(payload.subarray(0, 16), () => 'LA')].length, 1, 'a short packet has no channel 2');
  const frame = meterFrame(DESK);
  for (const [kind, n, levels] of all) frame.set(kind, n, levels);
  const view = viewOf(Buffer.from(frame.bytes()));
  const read = meterReader(DESK);
  for (const [kind, n, levels] of all) assert.deepEqual(read(view, kind, n), { gate: null, dyn: null, ...levels });
  assert.equal(read(view, 'mgrp', 1), null);
  assert.equal(read(new DataView(new ArrayBuffer(8)), 'ch', 2), null);
});

test('what a WING’s gate and dynamics take away, by the model that runs there', () => {
  const payload = Buffer.alloc(16);
  const taken = (gate, dyn, models = {}) => {
    payload.writeInt16BE(gate, 10);
    payload.writeInt16BE(dyn, 14);
    const [[, , levels]] = readMeters(payload, (kind, n, processor) => models[processor]);
    return [levels.gate, levels.dyn];
  };
  assert.deepEqual(taken(0, 0).map((v) => v + 0), [0, 0]);
  assert.deepEqual(taken(256, 256), [-60, -20], '60 dB for the standard gate, 20 for most');
  assert.deepEqual(taken(-128, -128), [-30, -10], 'whichever way the desk counts');
  assert.deepEqual(taken(256, 256, { gate: '9000G', dyn: 'L100' }), [-20, -20]);
  assert.deepEqual(taken(600, 256, { gate: 'E88', dyn: 'GATE' }), [-46.875, -60], 'beyond a word of 256');
  assert.deepEqual(taken(-128, 128, { gate: 'DEQ', dyn: 'DEQ2' }), [-7.5, 0], 'a dynamic equaliser also boosts');
  assert.deepEqual(taken(256, 256, { gate: 'WAVE', dyn: 'WARM' }), [null, null]);
});

test('what a WING’s limiter and combinator take away', () => {
  const payload = Buffer.alloc(3 * 20);
  for (const unit of [0, 1, 2]) [1024, 35].forEach((word, i) => payload.writeInt16BE(word, unit * 20 + 8 + i * 2));
  const all = [...readEffectMeters(payload, (n) => ['C5-CMB', 'LIMITER', 'HALL'][n - 1])].map(([, , l]) => [l.take1, l.take2, l.take6]);
  assert.deepEqual(all, [[-3, (-35 * 6) / 2048, null], [-96, -3.28125, null], [null, null, null]]);
});

test('what the dynamics among an X32’s and an X-Air’s effects take away', () => {
  const near = (got, want) => want.forEach((v, i) => (v === null ? assert.equal(got[i], null) : assert.ok(Math.abs(got[i] - v) < 0.05, `${JSON.stringify(got)}, not ${JSON.stringify(want)}`)));
  const words = [0.05, 0.02, 0.3, 0, 0.5, 0, 0, 0, 0, 1];
  for (const type of ['x32', 'xair']) {
    const { names, read } = createReductions(type);
    assert.deepEqual(Object.keys(names).filter((model) => !MODELS.includes(model)), [], 'models of these desks');
    const at = (model, meters = {}) => read(words, { model, meters });
    near(at('LIM'), [-10, -4]);
    near(at('DES2'), [-1.02, -6.14, -0.41, 0]);
    near(at('CMB', { '': 'GR' }), [-0.3, -1.8, -3, 0, 0]);
    near(at('CMB', { '': 'PEAK' }), [null, null, null, null, null]);
    near(at('CMB2', { 'a/': 'GR' }), [-0.3, -1.8, -3, 0, 0, null, null, null, null, null]);
    assert.deepEqual([at('HALL'), read(words, undefined)], [[], []]);
    // A needle rests near 0.63, falls to 20 dB and stays there.
    for (const model of ['FAC', 'LEC', 'ULC']) {
      const down = [0.7, 0.63, 0.5, 0.4, 0.3, 0.2, 0.1, 0, -1].map((word) => read([word], { model, meters: {} })[0]);
      assert.ok(down.every((dB, i) => dB <= 0 && dB >= -20 && (i === 0 || dB <= down[i - 1])), `${type} ${model}: ${down}`);
      assert.deepEqual([down[0] + 0, down.at(-1)], [0, -20]);
    }
    near(read([0.625 * 10 ** (-6 / 13)], { model: 'LEC', meters: {} }), [-6]);
  }
});

test('discovery replies and addresses', () => {
  const reply = { address: '192.168.1.62', name: 'FOH', model: 'ngc-full', serial: 'NO_SERIAL', firmware: '1.07.2-40' };
  assert.deepEqual(parseDiscovery(Buffer.from('WING,192.168.1.62,FOH,ngc-full,NO_SERIAL,1.07.2-40')), reply);
  assert.equal(parseDiscovery(Buffer.from('hello')), null);
  assert.deepEqual(parseAddress(' 10.0.0.5 ', 2222), { host: '10.0.0.5', port: 2222 });
  assert.deepEqual(parseAddress('foh.local:10024', 2222), { host: 'foh.local', port: 10024 });
  for (const bad of ['', 'a b', '1.2.3.4:0', '1.2.3.4:99999', 'http://x']) assert.equal(parseAddress(bad, 2222), null, bad);
  const lan = { family: 'IPv4', internal: false, address: '10.1.2.3', netmask: '255.255.254.0' };
  const loopback = { family: 'IPv4', internal: true, address: '127.0.0.1', netmask: '255.0.0.0' };
  assert.deepEqual(broadcastAddresses({ en0: [lan], lo0: [loopback] }), ['10.1.3.255']);
});

test('the names of a WING in ours, and the node each is found under', () => {
  const pairs = {
    '/ch/1/fdr': 'ch/1/fader',
    '/ch/1/$name': 'ch/1/name',
    '/ch/1/$solo': 'ch/1/solo',
    '/ch/1/$mute': 'ch/1/silenced',
    '/dca/2/name': 'dca/2/name',
    '/ch/1/in/set/$vph': 'ch/1/input/phantom',
    '/ch/1/in/set/$g': 'ch/1/input/gain',
    '/ch/1/in/conn/in': 'ch/1/source/in',
    '/ch/1/eq/2g': 'ch/1/eq/2/gain',
    '/ch/1/eq/leq': 'ch/1/eq/l/type',
    '/ch/1/eq/lmg': 'ch/1/eq/lmg',
    '/bus/1/eq/on': 'bus/1/eq/on',
    '/ch/1/gatesc/f': 'ch/1/gatekey/freq',
    '/ch/1/dyn/thr': 'ch/1/dyn/threshold',
    '/ch/1/preins/ins': 'ch/1/insert/1/effect',
    '/ch/1/send/4/lvl': 'ch/1/send/bus/4/level',
    '/ch/1/send/MX2/on': 'ch/1/send/mtx/2/on',
    '/ch/1/send/4/mode': 'ch/1/send/bus/4/tap',
    '/bus/1/main/1/pre': 'bus/1/send/main/1/tap',
    '/io/out/A/12/grp': 'patch/3/to/12/group',
    '/io/out/AES/2/in': 'patch/11/to/2/input',
    '/io/altsw': 'patch/12/alt',
  };
  for (const [path, param] of Object.entries(pairs)) {
    assert.equal(paramOf(path), param, path);
    assert.equal(nodeOf(param), path.slice(0, path.lastIndexOf('/')), param);
  }
  for (const other of ['/ch/1/name', '/$syscfg/tcplock', '/io/in/LCL/1/name', '/io/autoaltovr']) assert.equal(paramOf(other), null, other);
});

test('strips, what is mirrored, and who can feed whom', () => {
  assert.equal(stripOf('bus/12/fader'), 'bus/12');
  for (const other of ['status', 'def/ch/1', 'about', 'ch/0/fader', 'layer/ch']) assert.equal(stripOf(other), null, other);
  assert.deepEqual(ofDesk(deskKey('foh', 'ch/1/fader')), ['foh', 'ch/1/fader']);
  assert.equal(ofDesk('audio/@discover'), null);
  assert.equal(stripsOf(DESK).length, 100);
  const all = mirrorOf(DESK);
  assert.equal(new Set(all).size, all.length);
  assert.ok(all.length < 4000, `${all.length} keys`);
  assert.ok(!all.includes('bus/3/send/bus/3/on') && all.includes('main/1/send/mtx/8/level') && !all.some((p) => p.startsWith('mtx/1/send')));
  assert.equal(sendOf(DESK, 'bus', 3, 'bus', 3), null);
  assert.equal(sendOf(DESK, 'main', 1, 'bus', 3), null);
  assert.deepEqual(sendOf(DESK, 'ch', 3, 'mtx', 3), ['on', 'level']);
});

test('the fader scale has the positions of the document and only rises', () => {
  for (const [db, raw] of [[10, 1], [4, 0.85], [3, 0.825], [0, 0.75], [-1, 0.725], [-2, 0.7], [-3, 0.675], [-144, 0]]) assert.ok(Math.abs(dbToPosition(db) - raw) < 1e-9, `${db} dB`);
  let last = -1;
  for (let db = -90; db <= 10; db += 0.5) {
    const pos = dbToPosition(db);
    assert.ok(pos > last, `${db} dB rises`);
    assert.ok(Math.abs(positionToDb(pos) - db) < 0.051, `${db} dB comes back as ${positionToDb(pos)}`);
    last = pos;
  }
  assert.equal(positionToDb(0), -144);
  assert.deepEqual([undefined, null, NaN].map(dbToPosition), [0, 0, 0]);
  assert.deepEqual([-144, 0, -0.04, 3.5, undefined].map(formatDb), ['-∞', '0.0', '0.0', '+3.5', '—']);
});

test('values are checked against the definition of the desk and never clamped', () => {
  const ratio = { name: 'ratio', type: 'fenum', items: [[1.1, '1.1:1'], [2, '2:1']] };
  const mode = { name: 'mode', type: 'enum', items: [['PRE', ''], ['POST', '']] };
  const on = { name: 'on', type: 'int', min: 0, max: 1 };
  const pre = { name: 'pre', type: 'int', min: 0, max: 1 };
  const text = { name: 'name', type: 'string', maxLength: 4 };
  const col = { name: 'col', type: 'int', min: 1, max: 12 };
  check('fader', LEVEL, -6);
  check('dcas', { type: 'array', items: { enum: [1, 2] } }, [2]);
  const bad = [[LEVEL, 10.1], [LEVEL, NaN], [LEVEL, '0'], [LEVEL, null], [schemaOf(on), 1], [schemaOf(ratio), 3], [schemaOf(mode), 'GRP'], [schemaOf(text), 'žžž'], [schemaOf(col), 1.5], [{ type: 'array', items: { enum: [1, 2] } }, [3]]];
  for (const [schema, value] of bad) assert.throws(() => check('it', schema, value), { code: 'invalid' }, `${JSON.stringify(schema)} ${value}`);
  assert.equal(toDesk(on, true), 1);
  assert.equal(fromDesk(mode, 1), 'POST');
  assert.equal(fromDesk(on, 0), false);
  assert.deepEqual([fromDesk(pre, 1), toDesk(pre, 'PRE'), toDesk(pre, 'POST')], ['PRE', 1, 0]);
  assert.ok(took(LEVEL, -6.02, -6) && !took(LEVEL, -6, -9) && took({ type: 'boolean' }, true, true) && !took({ type: 'boolean' }, true, false));
  assert.deepEqual(schemaOf(ratio).enum, [1.1, 2]);
  assert.deepEqual(schemaOf({ ...on, title: 'LC FREQ', readOnly: true }), { title: 'LC freq', type: 'boolean', readOnly: true });
});

test('the drawn equaliser curve has the shape its bands say', () => {
  const at = (bands, hz) => {
    const all = curve(bands, 1001);
    return all[Math.round(hzToPosition(hz) * 1000)];
  };
  const near = (got, want, what) => assert.ok(Math.abs(got - want) < 0.3, `${what}: ${got} instead of ${want}`);
  const band = (shape, freq, gain, q = 1) => ({ shape, freq, gain, q });
  near(at([band('peak', 1000, 6)], 1000), 6, 'a peak at its frequency');
  near(at([band('peak', 1000, 6)], 20), 0, 'a peak far below');
  near(at([band('lowShelf', 200, -9, 0.7)], 20), -9, 'a low shelf below');
  near(at([band('lowShelf', 200, -9, 0.7)], 15000), 0, 'a low shelf above');
  near(at([band('highShelf', 4000, 5, 0.7)], 19000), 5, 'a high shelf above');
  near(at([band('highShelf', 4000, 5, 0.7)], 30), 0, 'a high shelf below');
  near(at([band('peak', 1000, 6), band('peak', 1000, -6)], 1000), 0, 'opposite bands cancel');
  assert.ok(at([band('lowCut', 200, 0, 0.7)], 25) < -30, 'a cut cuts');
  assert.ok(at([band('highCut', 2000, 0, 0.7)], 19000) < -30, 'a high cut cuts');
  assert.deepEqual([shapeOf('1', 'SHV'), shapeOf('l', 'SHV'), shapeOf('h', 'BW12'), shapeOf('h', 'PEQ'), shapeOf('1', 'LCut'), shapeOf('4', 'HShv'), shapeOf('6', 'LR24')], ['peak', 'lowShelf', 'highCut', 'peak', 'lowCut', 'highShelf', 'highCut']);
  const def = Object.fromEntries(['l/gain', 'l/freq', 'l/q', 'l/type', '1/gain', '1/freq', '1/q', 'on', 'model'].map((k) => [`eq/${k}`, {}]));
  assert.deepEqual(bandsOf(def, 'eq/').map((b) => [b.id, b.type]), [['l', 'eq/l/type'], ['1', null]]);
});

test('the address of a panel comes back as it was written, also an id that looks like a number', () => {
  for (const layer of ['1234e567', '12345678', '0012abcd', 'true', 'a&b="c"']) {
    const page = { panel: 'audio/mix', state: { layer }, kiosk: true };
    assert.deepEqual(readPanelQuery(`?${panelQuery(page)}`), page);
  }
  assert.deepEqual(readPanelQuery(panelQuery({ panel: 'shell/web', state: { url: '/x?a=1', aspect: true } })), { panel: 'shell/web', state: { url: '/x?a=1', aspect: true }, kiosk: false });
});

// What Apple's reader (CIDetector) decoded for every version and block layout here, 1 to 10, when this was written.
test('QR codes stay what an independent reader has read', () => {
  const print = (text) => createHash('sha256').update(qrMatrix(text).map((row) => row.map(Number).join('')).join('\n')).digest('hex').slice(0, 16);
  assert.deepEqual([14, 15, 62, 106, 122, 152, 180, 213].map((n) => [qrMatrix('a'.repeat(n)).length, print('a'.repeat(n))]), [[21, 'cc6c29f78651c31b'], [25, '1ff28dc40751f442'], [33, '353a8f35e848ea19'], [41, 'b475c4d26c17d543'], [45, 'e2c80e80b235a56b'], [49, 'e7a1ec9761ecad96'], [53, '1b7b323979f38a62'], [57, '15c53ebe74e54b2f']]);
  assert.throws(() => qrMatrix('a'.repeat(214)), RangeError);
});

test('an effect of the X32 family: no name twice, and every value on its scale', async () => {
  const { LAYOUTS } = await import('../drivers/osc-layout.js');
  for (const type of ['x32', 'xair']) {
    const { specs, effects } = LAYOUTS[type]();
    for (const model of specs.get('rack/1/model').codec.schema.enum) {
      const rows = effects(1, model);
      assert.ok(rows.length > 3 && rows.length <= 64, `${type} ${model}`);
      assert.equal(new Set(rows.map(([param]) => param)).size, rows.length, `${type} ${model} names`);
      assert.equal(new Set(rows.map(([, { address }]) => address)).size, rows.length, `${type} ${model} addresses`);
      for (const [param, { codec }] of rows) {
        if (codec.type !== 'f') continue;
        const { minimum, maximum } = codec.schema;
        for (const raw of [0, 0.31, 1]) assert.ok(codec.from(raw) >= minimum && codec.from(raw) <= maximum, `${type} ${model} ${param}`);
        assert.ok(Math.abs(codec.to(maximum) - codec.to(minimum)) > 0.999, `${type} ${model} ${param}`);
      }
    }
  }
});

test('what an insert names, and what of an effect may travel', () => {
  assert.deepEqual(['FX3', 'FX12', 'FX5L', 'FX2B', 'NONE', 'OFF', 'AUX1', undefined].map(effectOf), [3, 12, 5, 2, null, null, null, null]);
  assert.deepEqual(['model', 'mix', 'par/decay', 'par/a/geq/31', 'source/left', 'insert', '_esrc', 'eq/model', 'geq/1000'].map(partOf), ['effect', 'effect', 'effect', 'effect', null, null, null, 'eq', 'eq']);
  assert.deepEqual([paramOf('/fx/12/1k25'), paramOf('/fx/12/mdl'), paramOf('/fx/12/$a_chn'), nodeOf('rack/12/par/geq/1250')], ['rack/12/par/geq/1250', 'rack/12/model', 'rack/12/_a_chn', '/fx/12']);
});

test('a spectrum is a byte per band, half a dB each, and its bands stand where the X32’s document has them', () => {
  const words = [0, -1, -128, -256 * 34, -0x8000, 500];
  assert.deepEqual([...spectrumFrame(words.length, (i) => words[i])], [0, 0, 1, 68, 255, 0]);
  const { rta } = LAYOUTS.x32().desk;
  for (const [i, hz] of [[0, 20], [10, 39], [25, 110], [50, 625], [60, 1250], [80, 5000], [90, 10_000], [99, 18_660]]) assert.ok(Math.abs(bandHz(rta, i) / hz - 1) < 0.03, `${i}: ${bandHz(rta, i)}, not ${hz}`);
});

test('tapping: the time from the second tap on, evened out, halved into the delay’s range, and a missed beat changes nothing', () => {
  const taps = (range, times) => times.map(((tap) => (at) => tap(at))(createTap(range)));
  const long = { min: 1, max: 3000 };
  assert.deepEqual(taps(long, [0, 500]), [null, { ms: 500, bpm: 120, split: 1 }]);
  assert.equal(taps(long, [0, 520, 990, 1510, 2000]).at(-1).ms, 500, 'a finger is not exact');
  assert.deepEqual(taps({ min: 60, max: 650 }, [0, 1000]).at(-1), { ms: 500, bpm: 60, split: 2 }, 'eighths, since a beat does not fit');
  assert.deepEqual(taps(long, [0, 500, 1000, 2000, 2500, 3000]).map((r) => r?.ms), [undefined, 500, 500, undefined, undefined, 500], 'a tap left out');
  assert.deepEqual(taps(long, [0, 500, 1000, 1400, 1700, 2050]).map((r) => r?.ms ?? null), [null, 500, 500, 467, null, 325], 'another tempo');
  assert.deepEqual(taps(long, [0, 500, 5000]).at(-1), null, 'after a pause a tap is the first');
  assert.deepEqual(taps(long, [0, 40, 500]).at(-1).ms, 500, 'a touch that bounced');
  const ms = { type: 'number', maximum: 3000, 'x-ui': { unit: 'ms' } };
  assert.deepEqual(['par/time', 'par/b/time', 'par/dly1', 'par/pdel', 'delay/time'].map((leaf) => inTempo(leaf, ms)), [true, true, true, false, false]);
  assert.equal(inTempo('par/time', { type: 'number', maximum: 6 }), false, 'a compressor’s time constant');
});

test('the spectrum’s past: a row a tenth of a second, the loudest in it, and nothing invented', () => {
  const h = createHistory({ rows: 40, rowMs: 100 });
  const ago = (i) => h.ago(i) && [...h.ago(i)];
  assert.equal(h.add(Uint8Array.of(100, 80), 1000), 0);
  assert.equal(h.add(Uint8Array.of(90, 120), 1050), 0);
  assert.equal(h.add(Uint8Array.of(200, 200), 1100), 1);
  assert.deepEqual(ago(0), [90, 80]);
  assert.equal(ago(1), null, 'before the first');
  // Frames that repeat are left out on the way: the last one holds, for as long as one a second would have come.
  assert.equal(h.add(Uint8Array.of(50, 50), 1400), 3);
  assert.deepEqual([ago(0), ago(2), ago(3)], [[200, 200], [200, 200], [90, 80]]);
  assert.equal(h.add(Uint8Array.of(60, 60), 4400), 30);
  assert.deepEqual([ago(0), ago(28), ago(29)], [null, null, [50, 50]], 'nobody listened for three seconds');
  h.end();
  h.add(Uint8Array.of(70, 70), 4700);
  assert.deepEqual([ago(1), ago(2)], [null, [60, 60]]);
  h.begin();
  assert.equal(h.add(Uint8Array.of(71, 71), 4800), 1);
  assert.deepEqual([h.starts(0), h.starts(1)], [true, false]);
  assert.equal(h.add(Uint8Array.of(1, 1), 99_000), 40);
  assert.ok(Array.from({ length: 40 }, (_, i) => ago(i)).every((r) => r === null));
  h.add(Uint8Array.of(1, 1, 1), 99_100);
  assert.equal(ago(1), null, 'another desk’s bands');
});
