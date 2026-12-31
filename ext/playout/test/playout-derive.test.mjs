/**
 * The derive step of the playout backend (ext/playout/server/derive.js) over a fake in-memory KV: it writes the
 * three engine primitives, only what changed, adopts a restart's keys, deletes stale keys, derives the input and
 * output statuses and their events, and reports the records it cannot build.
 *
 *   node test/run.mjs ext/playout/test/playout-derive.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { matchKey } from '@studio/keyexpr';
import { createDerive, desiredKeys, inputStatus, outputStatus, statusEvent, statusInfo } from '../server/derive.js';

function fakeKv() {
  const data = new Map();
  const log = [];
  let revision = 0;
  const copy = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const write = (op, key, value) => {
    revision += 1;
    data.set(key, { value: copy(value), revision });
    log.push({ op, key, value: copy(value) });
    return { ok: true, revision };
  };
  return {
    data,
    seed(key, value) {
      revision += 1;
      data.set(key, { value: copy(value), revision });
    },
    takeWrites: () => log.splice(0),
    async fetch(key) {
      return copy(data.get(key)?.value);
    },
    async keys(pattern) {
      return [...data.keys()].filter((k) => matchKey(pattern, k)).sort();
    },
    async put(key, value, opts) {
      return write(opts?.latest ? 'latest' : 'put', key, value);
    },
    async delete(key) {
      if (!data.has(key)) return { ok: true, deleted: false };
      data.delete(key);
      log.push({ op: 'delete', key });
      return { ok: true, deleted: true };
    },
  };
}

const OPTS = { filesDir: '/studio/files', httpUrl: 'http://127.0.0.1:8080' };
const STATUS = {
  gpu: { backend: 'metal', adapter: 'Apple M', software: false },
  browser: null,
  display: { available: true },
  elements: { appsink: true, autoaudiosink: true, vtenc_h264_hw: true, avenc_aac: true },
  encoders: { video: ['vtenc_h264_hw'], audio: ['avenc_aac'] },
};
const CHANNEL = { name: 'Program', order: 0, width: 1920, height: 1080, frameRate: 50, sampleRate: 48000, audioChannels: 2, background: '#000000', tally: true };
const at = (value, updated = 1000) => ({ value, updated });
const clip = (file) => ({ type: 'media', file });

function base(extra = {}) {
  return new Map(
    Object.entries({
      'gst/status': at(STATUS),
      'gst/devices': at([]),
      'channel/playout/main': at(CHANNEL, 900),
      'playout/main/layer/10/producer': at(clip('ograf/media/clip.mp4')),
      'playout/main/layer/10/transform': at({ x: 0 }, 1100),
      ...extra,
    }),
  );
}

const output = (kind, extra = {}) => ({ name: kind, kind, uri: 'srt://127.0.0.1:9000', mode: 'listener', video: { bitrate: 4000, keyint: 50 }, audio: { bitrate: 128 }, ...extra });

test('the desired keys are one producer, one channel and its runtime groups', () => {
  const { entries, problems } = desiredKeys(base(), OPTS);
  assert.deepEqual(problems, []);
  const producer = entries.get('gst/producer/ly=main=10=a').value;
  assert.equal(producer.pipeline, 'uridecodebin3 uri="studio-file:ograf/media/clip.mp4"');
  assert.equal(producer.has_video, true);
  assert.equal(producer.has_audio, true);
  assert.equal(entries.get('gst/producer/ly=main=10=a/transport').value.file, 'ograf/media/clip.mp4');
  const channel = entries.get('gst/channel/main').value;
  assert.deepEqual(channel.layers, [{ layer: 10, front: 'a', a: { source: 'prod=ly=main=10=a', audio: true } }]);
  assert.equal(channel.meter, 'playout/main/@meter');
  assert.equal(channel.loudness, 'playout/main/@loudness');
  const runtime = entries.get('gst/channel/main/layer/10');
  assert.equal(runtime.fast, true, 'the layer runtime is written with set');
  assert.equal(runtime.value.pads.mix.sink_20.identity.values.layer, 10);
  assert.equal(runtime.value.pads.mix.sink_20.transform.values.x, 0);
  assert.equal('sink_21' in runtime.value.pads.mix, false, 'side b has no picture');
});

test('a media input follows its channel: a producer, its transport and its fader', () => {
  const input = at({ name: 'Playback', order: 0, kind: 'media', channel: 'main', audio: { gain: 0, delay: 0 } }, 1300);
  const live = at({ file: '/files/ograf/media/clip.mp4', paused: false, position: 0, startedAt: 0, loop: false, start: 0, end: 0 }, 1200);
  const { entries, problems } = desiredKeys(base({ 'playout/input/playback': input, 'media/main/live': live }), OPTS);
  assert.deepEqual(problems, []);
  assert.equal(entries.get('gst/producer/in=playback').value.pipeline, 'uridecodebin3 uri="studio-file:ograf/media/clip.mp4"');
  assert.equal(entries.get('gst/producer/in=playback/transport').value.file, '/files/ograf/media/clip.mp4');
  assert.equal(entries.get('gst/producer/in=playback/volume').value, 1);
  const empty = desiredKeys(base({ 'playout/input/playback': input, 'media/main/live': at({ ...live.value, file: null }, 1200) }), OPTS);
  assert.equal(empty.entries.has('gst/producer/in=playback'), false);
  assert.equal(empty.entries.has('gst/producer/in=playback/transport'), false);
  const looped = desiredKeys(base({ 'playout/input/playback': input, 'media/main/live': at({ ...live.value, loop: true }, 1200) }), OPTS);
  assert.equal(looped.entries.get('gst/producer/in=playback/transport').value.loop, true);
  // A non-looping video at its out point holds its last frame: the transport loops a short tail and the
  // producer's own fader mutes it, so a late viewer keeps the picture.
  const ended = at({ ...live.value, itemKind: 'video', startedAt: 1000, duration: 10 }, 1200);
  const held = desiredKeys(base({ 'playout/input/playback': input, 'media/main/live': ended }), { ...OPTS, now: () => 20_000 });
  const heldTransport = held.entries.get('gst/producer/in=playback/transport').value;
  assert.equal(heldTransport.loop, true);
  assert.equal(heldTransport.start, 9.96);
  assert.equal(held.entries.get('gst/producer/in=playback/volume').value, 0);
});

test('a screen input derives the engine platform’s capture source and reports a missing one unavailable', () => {
  const input = at({ name: 'Desk', order: 0, kind: 'screen', display: 0, cursor: true, frameRate: 30, regionX: 0, regionY: 0, regionWidth: 0, regionHeight: 0, audio: { gain: 0, delay: 0 } }, 1300);
  const mac = { ...STATUS, platform: 'darwin', elements: { ...STATUS.elements, avfvideosrc: true } };
  const { entries, problems } = desiredKeys(base({ 'gst/status': at(mac), 'playout/input/desk': input }), OPTS);
  assert.deepEqual(problems, []);
  const producer = entries.get('gst/producer/in=desk').value;
  assert.equal(producer.pipeline, 'avfvideosrc capture-screen=true capture-screen-cursor=true device-index=0 ! capsfilter caps="video/x-raw,framerate=30/1"');
  assert.equal(producer.has_video, true);
  assert.equal(producer.has_audio, false);
  const missing = desiredKeys(base({ 'gst/status': at({ ...mac, elements: { ...STATUS.elements, avfvideosrc: false } }), 'playout/input/desk': input }), OPTS);
  assert.equal(missing.problems.some((p) => p.runtime === 'screen-capture-runtime' && p.statusKey === 'playout/input/desk/status'), true, JSON.stringify(missing.problems));
  assert.equal(missing.entries.has('gst/producer/in=desk'), false);
});

test('forget makes the next sync rewrite a primitive key deleted under it', async () => {
  const kv = fakeKv();
  const derive = createDerive(kv, OPTS);
  await derive.sync(base());
  const key = 'gst/channel/main';
  assert.ok(kv.data.has(key));
  derive.forget([key]);
  await kv.delete(key);
  const again = await derive.sync(base());
  assert.ok(again.written.includes(key));
  assert.ok(kv.data.has(key));
});

test('an unchanged state writes nothing and a restart adopts every key', async () => {
  const kv = fakeKv();
  const derive = createDerive(kv, OPTS);
  await derive.sync(base());
  assert.ok(kv.takeWrites().length > 0);
  const again = await derive.sync(base());
  assert.deepEqual(kv.takeWrites(), []);
  assert.deepEqual(again.written, []);
  const restarted = createDerive(kv, OPTS);
  const summary = await restarted.sync(base());
  assert.deepEqual(kv.takeWrites(), []);
  assert.deepEqual(summary.written, []);
});

test('a single transform change writes exactly one group, the latest value winning', async () => {
  const kv = fakeKv();
  const derive = createDerive(kv, OPTS);
  await derive.sync(base());
  kv.takeWrites();
  await derive.sync(base({ 'playout/main/layer/10/transform': at({ x: 0.25 }, 2000) }));
  const writes = kv.takeWrites();
  assert.deepEqual(writes.map(({ op, key }) => ({ op, key })), [{ op: 'latest', key: 'gst/channel/main/layer/10' }]);
  assert.equal(writes[0].value.pads.mix.sink_20.transform.values.x, 0.25);
});

test('a layer runtime record is made again exactly when something it is made from changes', () => {
  const dsp = { ...STATUS, elements: { ...STATUS.elements, 'stromdsp-gate': true, 'stromdsp-compressor': true, 'stromdsp-equalizer': true } };
  const layer = (n, prop) => `playout/main/layer/${n}/${prop}`;
  const snapshot = base({ [layer(20, 'producer')]: at(clip('b.mp4')), [layer(30, 'producer')]: at({ type: 'route', channel: 'main', layer: 20 }) });
  const mixers = new Map();
  const runtimes = new Map();
  const texts = (entries) => [...entries].map(([key, e]) => [key, e.text, e.fast]);
  const run = () => {
    const { entries } = desiredKeys(snapshot, { ...OPTS, mixers, runtimes });
    assert.deepEqual(texts(entries), texts(desiredKeys(snapshot, { ...OPTS, mixers }).entries), 'the same as without the records kept');
    return entries;
  };
  const put = (key, value, updated) => () => snapshot.set(key, at(value, updated));
  const mix = (value) => () => mixers.set('main.10', value);
  const ten = 'gst/channel/main/layer/10';
  const twenty = 'gst/channel/main/layer/20';
  let before = run();
  assert.equal(run().get(ten), before.get(ten), 'nothing changed: the record is used again');
  const changes = {
    transform: put(layer(10, 'transform'), { x: 0.5 }, 2000),
    'the time of a write alone': put(layer(10, 'transform'), { x: 0.5, tween: { duration: 1 } }, 2100),
    volume: put(layer(10, 'volume'), -6, 2200),
    mute: put(layer(10, 'mute'), true, 2300),
    on: put(layer(10, 'on'), false, 2400),
    fade: put(layer(10, 'fade'), { duration: 1 }, 2500),
    blend: put(layer(10, 'blend'), 'add', 2600),
    next: put(layer(10, 'next'), clip('c.mp4'), 2700),
    'a take': mix({ front: 'a', transition: { style: 'mix', position: 1, duration: 500, easing: 'linear' }, at: 3000, phase: 'run' }),
    'the end of the take': mix({ front: 'b', transition: { style: 'cut', position: 0 }, phase: null }),
    'a key that is gone': () => snapshot.delete(layer(10, 'transform')),
  };
  for (const [what, change] of Object.entries(changes)) {
    change();
    const after = run();
    assert.notEqual(after.get(ten).text, before.get(ten).text, what);
    assert.equal(after.get(twenty), before.get(twenty), `${what}: the other layer's record is used again`);
    before = after;
  }
  // What is not a key of the layer: the strip the engine can build, and a route cut out of a cycle.
  snapshot.set('gst/status', at(dsp));
  const strips = run();
  assert.notEqual(strips.get(twenty).text, before.get(twenty).text);
  for (const prop of ['gate', 'comp', 'eq']) {
    snapshot.set(layer(10, prop), at({}, 4000));
    run();
  }
  assert.deepEqual(Object.keys(run().get('gst/channel/main/layer/30').value.pads.mix), ['sink_60']);
  snapshot.set(layer(20, 'producer'), at({ type: 'route', channel: 'main', layer: 30 }));
  assert.deepEqual(run().get('gst/channel/main/layer/30').value.pads.mix, {}, 'a cycle has no picture');
  snapshot.delete('channel/playout/main');
  assert.equal(run().has(ten), false);
});

test('a mute takes the sound and leaves the picture and the volume, over a few ms so that it does not click', () => {
  const volumeOf = (extra) => {
    const { entries } = desiredKeys(base({ 'playout/main/layer/10/volume': at(-6), ...extra }), OPTS);
    const layer = entries.get('gst/channel/main/layer/10').value;
    return { sound: layer.elements.vol_10_a.audio, visible: layer.pads.mix.sink_20.visibility.values.visibility, master: entries.get('gst/channel/main/master').value.elements.master.audio };
  };
  const half = 10 ** (-6 / 20);
  const near = (got, want) => assert.ok(Math.abs(got - want) < 1e-9, `${got}, not ${want}`);
  const plain = volumeOf({});
  near(plain.sound.values.volume, half);
  assert.equal(plain.sound.tween, undefined);

  const muted = volumeOf({ 'playout/main/layer/10/mute': at(true, 2000) });
  assert.equal(muted.sound.values.volume, 0);
  assert.equal(muted.visible, 1, 'the picture stays');
  assert.equal(muted.sound.tween.startedAt, 2000);
  assert.ok(muted.sound.tween.duration > 0 && muted.sound.tween.duration <= 50);
  near(muted.sound.tween.from.volume, half);

  const back = volumeOf({ 'playout/main/layer/10/mute': at(false, 3000) });
  near(back.sound.values.volume, half);
  assert.equal(back.sound.tween.from.volume, 0);

  const master = volumeOf({ 'playout/main/master': at(-6), 'playout/main/masterMute': at(true, 2000) });
  assert.equal(master.master.values.volume, 0);
  near(master.master.tween.from.volume, half);
  near(master.sound.values.volume, half);
});

test('a removed layer deletes its producer, groups and transport', async () => {
  const kv = fakeKv();
  const derive = createDerive(kv, OPTS);
  await derive.sync(base({ 'playout/main/layer/11/producer': at(clip('ograf/media/second.mp4')) }));
  kv.takeWrites();
  const layer11 = [...kv.data.keys()].filter((k) => /ly=main=11=|\/layer\/11$/.test(k)).sort();
  assert.ok(layer11.length >= 3);
  await derive.sync(base());
  const writes = kv.takeWrites();
  assert.deepEqual(writes.filter((w) => w.op === 'delete').map((w) => w.key).sort(), layer11);
  assert.deepEqual(writes.filter((w) => w.op !== 'delete').map((w) => w.key), ['gst/channel/main']);
});

const SRT_IN = { name: 'Cam 1', kind: 'stream', uri: 'srt://127.0.0.1:9001', mode: 'caller' };

test('an input and an output status are derived from the engine status of their graphs', async () => {
  const kv = fakeKv();
  const derive = createDerive(kv, OPTS);
  const snap = (extra = {}) =>
    base({
      'playout/input/cam1': at(SRT_IN, 1200),
      'playout/main/output/srt1': at(output('stream'), 1300),
      'playout/main/output/srt1/on': at(true, 1400),
      ...extra,
    });
  // Requested, not reported yet: connecting / starting, dated by the record and the switch.
  await derive.sync(snap());
  assert.deepEqual(kv.data.get('playout/input/cam1/status').value, { state: 'connecting', since: 1200 });
  assert.deepEqual(kv.data.get('playout/main/output/srt1/status').value, { state: 'starting', since: 1400 });
  // The engine reports: live, and a failed consumer the engine retries.
  const res = await derive.sync(
    snap({
      'gst/producer/in=cam1/status': at({ state: 'playing', since: 5000 }),
      'gst/consumer/out=main=srt1/status': at({ state: 'error', since: 6000, error: { message: 'connection refused', element: 'srtsink' } }),
    }),
  );
  assert.deepEqual(kv.data.get('playout/input/cam1/status').value, { state: 'live', since: 5000 });
  assert.deepEqual(kv.data.get('playout/main/output/srt1/status').value, { state: 'retry', since: 6000, error: 'connection refused' });
  assert.deepEqual(res.events.map((e) => [e.key, e.payload.data.state]), [['event/playout/output', 'retrying']]);
  // Switched off: the output has no status, and nothing else is written.
  kv.takeWrites();
  await derive.sync(snap({ 'playout/main/output/srt1/on': at(false, 1500), 'gst/producer/in=cam1/status': at({ state: 'playing', since: 5000 }) }));
  assert.deepEqual(
    kv.takeWrites().filter((w) => w.key.endsWith('/status')),
    [{ op: 'delete', key: 'playout/main/output/srt1/status' }],
  );
});

test('a status left from before a restart goes when its input or output no longer has one', async () => {
  const kv = fakeKv();
  kv.seed('playout/main/output/gone/status', { state: 'live', since: 1 });
  await createDerive(kv, OPTS).sync(base({ 'playout/main/output/gone/status': at({ state: 'live', since: 1 }) }));
  assert.equal(kv.data.has('playout/main/output/gone/status'), false);
});

test('the input and output status of an engine state', () => {
  assert.deepEqual(inputStatus({ state: 'paused', since: 5 }, { kind: 'media' }), { state: 'live', since: 5 });
  assert.deepEqual(inputStatus({ state: 'paused', since: 5 }, { kind: 'stream' }), { state: 'idle', since: 5 });
  assert.deepEqual(inputStatus({ state: 'null', since: 1100 }, null), { state: 'connecting', since: 1100 });
  assert.deepEqual(inputStatus(undefined, { kind: 'media' }, { since: 7, graph: false }), { state: 'idle', since: 7 });
  assert.deepEqual(inputStatus({ state: 'idle', since: 1200 }), { state: 'idle', since: 1200 });
  assert.deepEqual(outputStatus(undefined, { since: 3 }), { state: 'starting', since: 3 });
  assert.deepEqual(outputStatus({ state: 'unavailable', since: 4, error: 'no NDI' }), { state: 'unavailable', since: 4, error: 'no NDI' });
});

test('a failure is news once, and so is the recovery', () => {
  const key = 'playout/input/cam1/status';
  const lost = statusEvent(key, { state: 'live', since: 1 }, { state: 'error', since: 2, error: 'Could not read from resource' }, 7000);
  assert.deepEqual(lost, {
    key: 'event/playout/input',
    payload: { level: 'warn', code: 'error', message: 'Could not read from resource', address: 'playout/input/cam1', data: { input: 'cam1', state: 'lost', error: 'Could not read from resource' }, time: 7000 },
  });
  assert.equal(statusEvent(key, { state: 'error', since: 2, error: 'x' }, { state: 'error', since: 9, error: 'x' }, 1), null, 'a retry with the same message');
  assert.equal(statusEvent(key, { state: 'error', error: 'x' }, { state: 'error', error: 'Timed out' }, 1).payload.data.state, 'lost', 'a new message');
  assert.equal(statusEvent(key, { state: 'error', error: 'x' }, { state: 'live' }, 1).payload.data.state, 'back');
  assert.equal(statusEvent(key, { state: 'connecting' }, { state: 'live' }, 1), null, 'a first start is not news');
  const out = 'playout/main/output/srt1/status';
  assert.equal(statusEvent(out, { state: 'live' }, { state: 'retry', error: 'refused' }, 1).payload.data.state, 'retrying');
  assert.equal(statusEvent(out, { state: 'starting' }, { state: 'unavailable', error: 'no NDI', code: 'ndi-runtime' }, 1).payload.code, 'ndi-runtime');
  assert.equal(statusEvent(out, { state: 'retry', error: 'refused' }, { state: 'live' }, 1).payload.data.state, 'connected');
});

test('derive reports an ownership conflict instead of overwriting the other owner', async () => {
  const kv = fakeKv();
  const foreign = { owner: 'other', id: 'main', layers: [] };
  kv.seed('gst/channel/main', foreign);
  kv.seed('gst/channel/main/layer/10', { elements: { foreign: true } });
  const res = await createDerive(kv, OPTS).sync(base());
  assert.deepEqual(res.problems.map((p) => p.code), ['owner']);
  assert.deepEqual(kv.data.get('gst/channel/main').value, foreign);
  assert.deepEqual(kv.data.get('gst/channel/main/layer/10').value, { elements: { foreign: true } });
});

test('statusInfo reports the DeckLink device and mode, and nothing for other kinds', async () => {
  assert.deepEqual(statusInfo({ kind: 'decklink', deviceNumber: 2, decklinkMode: '1080p50' }, 'output'), { device: 2, mode: '1080p50' });
  assert.deepEqual(statusInfo({ kind: 'decklink', deviceNumber: 1, stream: 'audio', decklinkMode: '2160p59.94' }, 'output'), { device: 1, mode: '1080p30' });
  assert.deepEqual(statusInfo({ kind: 'decklink' }, 'input'), { device: 0, mode: 'auto' });
  assert.deepEqual(statusInfo({ kind: 'stream', uri: 'ndi://x' }, 'input'), {});
  const { entries } = desiredKeys(
    base({
      'gst/status': at({ ...STATUS, elements: { ...STATUS.elements, decklinkvideosink: true, decklinkaudiosink: true } }),
      'gst/devices': at([{ id: 'decklink-2', class: 'Video/Sink', properties: { 'device-number': 2 } }]),
      'playout/main/output/sdi': at({ name: 'SDI', kind: 'decklink', deviceNumber: 2, decklinkMode: '1080p50' }),
      'playout/main/output/sdi/on': at(true),
      'gst/consumer/out=main=sdi/status': at({ state: 'playing', since: 5000 }),
    }),
    OPTS,
  );
  const status = entries.get('playout/main/output/sdi/status')?.value;
  assert.equal(status?.state === 'live' || status?.state === 'unavailable', true, JSON.stringify(status));
  if (status.state === 'live') assert.deepEqual(status, { state: 'live', since: 5000, device: 2, mode: '1080p50' });
});
