/**
 * The derive step of the playout backend (ext/playout/server/derive.js) over a fake in-memory KV: it writes the
 * three engine primitives, only what changed, adopts a restart's keys, deletes stale keys, routes statuses and
 * events, and reports the records it cannot build.
 *
 *   node --test test/playout-derive.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { matchSubject } from '../public/subject.js';
import { createDerive, desiredKeys, eventFor, eventNews, inputStatus, statusInfo, statusTarget } from '../ext/playout/server/derive.js';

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
    async get(key) {
      return copy(data.get(key)?.value);
    },
    async keys(pattern) {
      return [...data.keys()].filter((k) => matchSubject(pattern, k)).sort();
    },
    async put(key, value) {
      return write('put', key, value);
    },
    async set(key, value) {
      return write('set', key, value);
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
      'gst.status': at(STATUS),
      'gst.devices': at([]),
      'channel.playout.main': at(CHANNEL, 900),
      'playout.main.layer.10.producer': at(clip('ograf/media/clip.mp4')),
      'playout.main.layer.10.transform': at({ x: 0 }, 1100),
      ...extra,
    }),
  );
}

const output = (kind, extra = {}) => ({ name: kind, kind, url: 'srt://127.0.0.1:9000', mode: 'listener', video: { bitrate: 4000, keyint: 50 }, audio: { bitrate: 128 }, ...extra });

test('the desired keys are one producer, one channel and its runtime groups', () => {
  const { entries, problems } = desiredKeys(base(), OPTS);
  assert.deepEqual(problems, []);
  const producer = entries.get('gst.producer.ly=main=10=a').value;
  assert.equal(producer.pipeline, 'uridecodebin3 uri="file:///studio/files/ograf/media/clip.mp4"');
  assert.equal(producer.has_video, true);
  assert.equal(producer.has_audio, true);
  assert.equal(entries.get('gst.producer.ly=main=10=a.transport').value.file, 'ograf/media/clip.mp4');
  const channel = entries.get('gst.channel.main').value;
  assert.deepEqual(channel.layers, [{ layer: 10, front: 'a', a: { source: 'prod=ly=main=10=a', audio: true } }]);
  assert.equal(channel.meter, 'playout.main.meter');
  assert.equal(channel.loudness, 'playout.main.loudness');
  assert.equal(entries.get('gst.channel.main.prop.mix.sink_20.identity').value.values.layer, 10);
  assert.equal(entries.get('gst.channel.main.prop.mix.sink_20.transform').fast, true, 'a layer group is written with set');
  assert.equal([...entries.keys()].some((k) => k.includes('sink_21')), false, 'side b has no picture');
});

test('a media input follows its channel: a producer, its transport and its fader', () => {
  const input = at({ name: 'Playback', order: 0, kind: 'media', channel: 'main', audio: { gain: 0, delay: 0 } }, 1300);
  const live = at({ file: '/files/ograf/media/clip.mp4', paused: false, position: 0, startedAt: 0, loop: false, start: 0, end: 0 }, 1200);
  const { entries, problems } = desiredKeys(base({ 'playout.input.playback': input, 'media.main.live': live }), OPTS);
  assert.deepEqual(problems, []);
  assert.equal(entries.get('gst.producer.in=playback').value.pipeline, 'uridecodebin3 uri="file:///studio/files/ograf/media/clip.mp4"');
  assert.equal(entries.get('gst.producer.in=playback.transport').value.file, '/files/ograf/media/clip.mp4');
  assert.equal(entries.get('gst.producer.in=playback.prop.fader.audio').value.values.volume, 1);
  const empty = desiredKeys(base({ 'playout.input.playback': input, 'media.main.live': at({ ...live.value, file: null }, 1200) }), OPTS);
  assert.equal(empty.entries.has('gst.producer.in=playback'), false);
  assert.equal(empty.entries.has('gst.producer.in=playback.transport'), false);
  const looped = desiredKeys(base({ 'playout.input.playback': input, 'media.main.live': at({ ...live.value, loop: true }, 1200) }), OPTS);
  assert.equal(looped.entries.get('gst.producer.in=playback.transport').value.loop, true);
  // A non-looping video at its out point holds its last frame: the transport loops a short tail and the
  // producer's own fader mutes it, so a late viewer keeps the picture.
  const ended = at({ ...live.value, itemKind: 'video', startedAt: 1000, duration: 10 }, 1200);
  const held = desiredKeys(base({ 'playout.input.playback': input, 'media.main.live': ended }), { ...OPTS, now: () => 20_000 });
  const heldTransport = held.entries.get('gst.producer.in=playback.transport').value;
  assert.equal(heldTransport.loop, true);
  assert.equal(heldTransport.start, 9.96);
  assert.equal(held.entries.get('gst.producer.in=playback.prop.fader.audio').value.values.volume, 0);
});

test('forget makes the next sync rewrite a primitive key deleted under it', async () => {
  const kv = fakeKv();
  const derive = createDerive(kv, OPTS);
  await derive.sync(base());
  const key = 'gst.channel.main';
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

test('a single transform change writes exactly one group with set', async () => {
  const kv = fakeKv();
  const derive = createDerive(kv, OPTS);
  await derive.sync(base());
  kv.takeWrites();
  await derive.sync(base({ 'playout.main.layer.10.transform': at({ x: 0.25 }, 2000) }));
  const writes = kv.takeWrites();
  assert.deepEqual(writes.map(({ op, key }) => ({ op, key })), [{ op: 'set', key: 'gst.channel.main.prop.mix.sink_20.transform' }]);
  assert.equal(writes[0].value.values.x, 0.25);
});

test('a removed layer deletes its producer, groups and transport', async () => {
  const kv = fakeKv();
  const derive = createDerive(kv, OPTS);
  await derive.sync(base({ 'playout.main.layer.11.producer': at(clip('ograf/media/second.mp4')) }));
  kv.takeWrites();
  const layer11 = [...kv.data.keys()].filter((k) => /ly=main=11=|\.sink_22\.|\.vol_11_|\.wipe_11_/.test(k)).sort();
  assert.ok(layer11.length > 5);
  await derive.sync(base());
  const writes = kv.takeWrites();
  assert.deepEqual(writes.filter((w) => w.op === 'delete').map((w) => w.key).sort(), layer11);
  assert.deepEqual(writes.filter((w) => w.op !== 'delete').map((w) => w.key), ['gst.channel.main']);
});

test('statuses route a producer input and a consumer output, and layer producers have none', async () => {
  const kv = fakeKv();
  const derive = createDerive(kv, OPTS);
  await derive.route('gst.producer.in=cam1.status', { state: 'playing', since: 5000 });
  await derive.route('gst.consumer.out=main=srt1.status', { state: 'error', since: 6000, error: { message: 'connection refused', element: 'srtsink' } });
  await derive.route('gst.consumer.out=main=srt1.status', undefined);
  assert.deepEqual(kv.takeWrites(), [
    { op: 'put', key: 'playout.input.cam1.status', value: { state: 'live', since: 5000 } },
    { op: 'put', key: 'playout.main.output.srt1.status', value: { state: 'retry', since: 6000, error: 'connection refused' } },
    { op: 'delete', key: 'playout.main.output.srt1.status' },
  ]);
  assert.equal(statusTarget('gst.producer.ly=main=10=a.status'), null);
  assert.equal(statusTarget('gst.channel.main.status'), null);
  assert.deepEqual(inputStatus({ state: 'paused', since: 5 }, { kind: 'media' }), { state: 'live', since: 5 });
  assert.deepEqual(inputStatus({ state: 'paused', since: 5 }, { kind: 'srt' }), { state: 'idle', since: 5 });
});

test('an engine event routes to event.playout.input and event.playout.output', () => {
  assert.deepEqual(eventFor({ kind: 'producer', id: 'in=cam1', owner: 'playout', type: 'error', message: 'Could not read from resource', element: 'src', time: 7000 }, 0), {
    subject: 'event.playout.input',
    payload: { level: 'warn', code: 'error', message: 'Could not read from resource', address: 'playout.input.cam1', data: { input: 'cam1', state: 'lost', error: 'Could not read from resource' }, time: 7000 },
  });
  assert.deepEqual(eventFor({ kind: 'consumer', id: 'out=main=srt1', owner: 'playout', type: 'error', message: 'connection refused', time: 8000 }, 0), {
    subject: 'event.playout.output',
    payload: { level: 'warn', code: 'error', message: 'connection refused', address: 'playout.main.output.srt1', data: { channel: 'main', output: 'srt1', state: 'retrying', error: 'connection refused' }, time: 8000 },
  });
  assert.equal(eventFor({ kind: 'consumer', id: 'out=main=srt1', owner: 'playout', type: 'state', message: 'playing', time: 9000 }, 0).payload.data.state, 'connected');
  assert.equal(eventFor({ kind: 'producer', id: 'ly=main=10=a', owner: 'playout', type: 'error', message: 'x', time: 1 }, 0), null);
  assert.equal(eventFor({ kind: 'producer', id: 'in=cam1', owner: 'other', type: 'error', message: 'x', time: 1 }, 0), null);
});

test('a repeated engine failure is only news once', () => {
  const reported = new Map();
  const error = (id = 'in=cam1', message = 'Could not read from resource') =>
    eventFor({ kind: 'producer', id, owner: 'playout', type: 'error', message, time: 1 }, 0);
  assert.equal(eventNews(reported, error()), true, 'the first failure is news');
  assert.equal(eventNews(reported, error()), false, 'a retry with the same state and message is not');
  assert.equal(eventNews(reported, error('in=cam1', 'Timed out')), true, 'a new message is news');
  assert.equal(eventNews(reported, error('in=cam2')), true, 'another input is independent');
  const back = eventFor({ kind: 'producer', id: 'in=cam1', owner: 'playout', type: 'state', message: 'playing', time: 1 }, 0);
  assert.equal(eventNews(reported, back), true, 'a recovery is news');
  assert.equal(eventNews(reported, back), false, 'a repeated recovery is not');
});

test('at startup the matching keys are kept and stale playout keys deleted', async () => {
  const state = base();
  const want = desiredKeys(state, OPTS).entries;
  const ch = 'gst.channel.main';
  const kv = fakeKv();
  for (const [key, e] of want) kv.seed(key, e.value);
  kv.seed(ch, { ...want.get(ch).value, layers: [] });
  kv.seed('gst.producer.ly=main=9=a', { owner: 'playout', id: 'ly=main=9=a', pipeline: 'videotestsrc', has_video: true, has_audio: false });
  kv.seed('gst.producer.ly=main=9=a.transport', { file: 'old.mp4' });
  kv.seed('gst.producer.other', { pipeline: 'videotestsrc' });
  kv.seed('gst.consumer.other', { id: 'other' });
  await createDerive(kv, OPTS).sync(state);
  assert.deepEqual(kv.takeWrites(), [
    { op: 'put', key: ch, value: want.get(ch).value },
    { op: 'delete', key: 'gst.producer.ly=main=9=a' },
    { op: 'delete', key: 'gst.producer.ly=main=9=a.transport' },
  ]);
  assert.ok(kv.data.has('gst.producer.other') && kv.data.has('gst.consumer.other'), 'keys of another owner are left alone');
});

test('a record that cannot become a consumer reports its error until it can', async () => {
  const kv = fakeKv();
  const derive = createDerive(kv, OPTS);
  const srt = output('srt');
  const on = { 'playout.main.output.srt1': at(srt, 4000), 'playout.main.output.srt1.on': at(true, 4100) };
  await derive.sync(base({ ...on, 'gst.status': at({ ...STATUS, elements: {}, encoders: { video: [], audio: [] } }) }));
  const status = kv.data.get('playout.main.output.srt1.status').value;
  assert.equal(status.state, 'error');
  assert.equal(status.since, 4000);
  assert.match(status.error, /no h264 encoder/);
  assert.equal(kv.data.has('gst.consumer.out=main=srt1'), false);
  kv.takeWrites();
  await derive.sync(base(on));
  const writes = kv.takeWrites();
  assert.ok(writes.some((w) => w.op === 'put' && w.key === 'gst.consumer.out=main=srt1'));
  assert.ok(writes.some((w) => w.op === 'delete' && w.key === 'playout.main.output.srt1.status'));
});

test('the machine’s sides become the channel’s two layer sides', () => {
  const mixers = new Map([
    [
      'main.10',
      {
        front: 'b',
        transition: { style: 'mix', position: 0.5, color: '#000000' },
        sides: {
          b: { producer: clip('ograf/media/clip.mp4'), state: 'playing', transport: { file: 'ograf/media/clip.mp4', paused: false, position: 0, startedAt: 1500, speed: 1, loop: false, start: 0, end: 0 } },
          a: { producer: clip('ograf/media/next.mp4'), state: 'paused', transport: { file: 'ograf/media/next.mp4', paused: true, position: 0, startedAt: 1600, speed: 1, loop: false, start: 0, end: 0 } },
        },
      },
    ],
  ]);
  const snapshot = base({ 'playout.main.layer.10.next': at(clip('ograf/media/other.mp4')) });
  const { entries, problems } = desiredKeys(snapshot, { ...OPTS, mixers });
  assert.deepEqual(problems, []);
  assert.match(entries.get('gst.producer.ly=main=10=b').value.pipeline, /clip\.mp4/);
  assert.match(entries.get('gst.producer.ly=main=10=a').value.pipeline, /next\.mp4/);
  assert.equal(entries.get('gst.producer.ly=main=10=b.transport').value.paused, false);
  assert.equal(entries.get('gst.producer.ly=main=10=a.transport').value.paused, true);
  const layers = entries.get('gst.channel.main').value.layers;
  assert.deepEqual(layers.map((l) => l.front), ['b']);
  assert.equal(entries.get('gst.channel.main.prop.mix.sink_21.identity').value.values.side, 'a', 'the front is identity a');
  assert.equal(entries.get('gst.channel.main.prop.mix.sink_21.transition').value.values['transition-position'], 0.5);
});

// ── routes and sub-mixes ──

const PIP = { ...CHANNEL, name: 'PiP', order: 1 };
function routed(extra = {}) {
  return new Map(
    Object.entries({
      'gst.status': at(STATUS),
      'gst.devices': at([]),
      'channel.playout.main': at(CHANNEL, 900),
      'channel.playout.pip': at(PIP, 901),
      'playout.main.layer.10.producer': at({ type: 'route', channel: 'pip', layers: [1, 2] }, 1100),
      'playout.pip.layer.1.producer': at({ type: 'color', color: '#ff0000' }, 1200),
      'playout.pip.layer.1.transform': at({ x: 0.1, y: 0.1, width: 0.4, height: 0.4 }, 1250),
      'playout.pip.layer.2.producer': at({ type: 'color', color: '#0000ff' }, 1300),
      ...extra,
    }),
  );
}

test('a route range writes one sub-channel and the routing channel’s ch= source', async () => {
  const state = routed({ 'playout.main.layer.11.producer': at({ type: 'route', channel: 'pip', layers: [1, 2] }, 1150) });
  const { entries, problems } = desiredKeys(state, OPTS);
  assert.deepEqual(problems, []);
  const sub = entries.get('gst.channel.sub=pip=1=2').value;
  assert.equal(sub.background, 'none');
  assert.deepEqual(sub.layers, [
    { layer: 1, front: 'a', a: { source: 'color=#ff0000', audio: false } },
    { layer: 2, front: 'a', a: { source: 'color=#0000ff', audio: false } },
  ]);
  const main = entries.get('gst.channel.main').value;
  assert.deepEqual(main.layers.map((l) => l.a.source), ['ch=sub=pip=1=2', 'ch=sub=pip=1=2']);
  const kv = fakeKv();
  const derive = createDerive(kv, OPTS);
  await derive.sync(state);
  assert.equal(kv.takeWrites().filter((w) => w.op === 'put' && w.key === 'gst.channel.sub=pip=1=2').length, 1);
  const subKeys = [...kv.data.keys()].filter((k) => k.startsWith('gst.channel.sub=pip=1=2')).sort();
  assert.ok(subKeys.length > 1);
  kv.takeWrites();
  await derive.sync(routed({
    'playout.main.layer.10.producer': at({ type: 'route', channel: 'pip', layer: 1 }, 1900),
    'playout.main.layer.11.producer': at({ type: 'route', channel: 'pip', layer: 1 }, 2000),
  }));
  assert.deepEqual(kv.takeWrites().filter((w) => w.op === 'delete').map((w) => w.key).sort(), subKeys);
});

test('an output range reads the sub-channel and keeps the channel mix for audio', () => {
  const clean = output('srt', { layers: [0, 10] });
  const on = desiredKeys(base({ 'playout.main.output.clean': at(clean, 4000), 'playout.main.output.clean.on': at(true, 4100) }), OPTS);
  assert.deepEqual(on.problems, []);
  const consumer = on.entries.get('gst.consumer.out=main=clean').value;
  assert.equal(consumer.channel, 'sub=main=0=10');
  assert.equal(consumer.audio_source, 'ch=main');
  assert.ok(on.entries.has('gst.channel.sub=main=0=10'));
  const off = desiredKeys(base({ 'playout.main.output.clean': at(clean, 4000), 'playout.main.output.clean.on': at(false, 4100) }), OPTS);
  assert.equal(off.entries.has('gst.consumer.out=main=clean'), false);
  assert.equal([...off.entries.keys()].some((k) => k.startsWith('gst.channel.sub=main=0=10')), false);
});

test('a recording output writes a file under the files folder', () => {
  const rec = output('record', { file: 'record-main.ts' });
  const on = desiredKeys(base({ 'playout.main.output.rec': at(rec, 4000), 'playout.main.output.rec.on': at(true, 4100) }), OPTS);
  assert.deepEqual(on.problems, []);
  const consumer = on.entries.get('gst.consumer.out=main=rec').value;
  assert.match(consumer.kind.pipeline, /filesink location="\/studio\/files\/record-main\.ts"/);
  assert.match(consumer.kind.pipeline, /vparse\. ! mpegtsmux alignment=7 name=mux aparse\. ! mux\./);
});

test('a custom input is a Producer and a custom output is a Consumer', () => {
  const input = at({
    name: 'Custom bars',
    order: 0,
    kind: 'custom',
    pipeline: 'videotestsrc is-live=true pattern=smpte',
    hasVideo: true,
    hasAudio: false,
    audio: { gain: 0, delay: 0 },
  });
  const made = desiredKeys(base({ 'playout.input.custom': input }), OPTS);
  assert.deepEqual(made.problems, []);
  assert.equal(made.entries.get('gst.producer.in=custom').value.pipeline, 'videotestsrc is-live=true pattern=smpte');
  assert.equal(made.entries.get('gst.producer.in=custom').value.has_audio, false);

  const custom = output('custom', { stream: 'video', pipeline: 'videoconvert name=in_v ! fakesink sync=false' });
  const out = desiredKeys(base({ 'playout.main.output.custom': at(custom, 4000), 'playout.main.output.custom.on': at(true, 4100) }), OPTS);
  assert.deepEqual(out.problems, []);
  assert.equal(out.entries.get('gst.consumer.out=main=custom').value.kind.pipeline, 'videoconvert name=in_v ! fakesink sync=false');
});

test('a screen output is a screen consumer, unavailable without a window server', () => {
  const screen = { name: 'Program wall', kind: 'screen', display: 1, fullscreen: false, width: 1024, height: 576 };
  const state = base({ 'playout.main.output.screen': at(screen, 4000), 'playout.main.output.screen.on': at(true, 4100) });
  const on = desiredKeys(state, OPTS);
  assert.deepEqual(on.problems, []);
  assert.deepEqual(on.entries.get('gst.consumer.out=main=screen').value.kind, { type: 'screen', mode: 'window', display: 1, title: 'Program wall', width: 1024, height: 576 });
  const noDisplay = desiredKeys(base({
    'gst.status': at({ ...STATUS, display: { available: false } }),
    'playout.main.output.screen': at(screen, 4000),
    'playout.main.output.screen.on': at(true, 4100),
  }), OPTS);
  assert.equal(noDisplay.entries.has('gst.consumer.out=main=screen'), false);
  assert.deepEqual(noDisplay.problems.map((p) => [p.code, p.runtime, p.statusKey]), [['unavailable', 'screen-runtime', 'playout.main.output.screen.status']]);
});

test('a cycle among persisted routes is cut with a cycle problem, never built', () => {
  const state = new Map(
    Object.entries({
      'gst.status': at(STATUS),
      'gst.devices': at([]),
      'channel.playout.main': at(CHANNEL, 900),
      'channel.playout.aux': at({ ...CHANNEL, name: 'Aux' }, 901),
      'playout.main.layer.10.producer': at({ type: 'route', channel: 'aux' }, 1100),
      'playout.aux.layer.1.producer': at({ type: 'route', channel: 'main', layer: 10 }, 1200),
    }),
  );
  const { entries, problems } = desiredKeys(state, OPTS);
  assert.deepEqual(problems.map((p) => p.code), ['cycle', 'cycle']);
  assert.deepEqual(entries.get('gst.channel.main').value.layers, []);
  assert.deepEqual(entries.get('gst.channel.aux').value.layers, []);
  assert.equal([...entries.keys()].some((k) => k.includes('sub=')), false);
});

test('a missing optional runtime writes unavailable, not error, and clears when the plugin appears', async () => {
  const kv = fakeKv();
  const derive = createDerive(kv, OPTS);
  const ndi = { name: 'Cam', order: 0, kind: 'ndi', ndiName: 'HOST (Camera)', always: true };
  const snapshot = (elements) =>
    new Map([
      ['gst.status', at({ ...STATUS, elements })],
      ['gst.devices', at([])],
      ['playout.input.cam', at(ndi)],
    ]);
  const res = await derive.sync(snapshot({}));
  assert.equal(res.problems.length, 1);
  assert.equal(res.problems[0].code, 'unavailable');
  assert.equal(res.problems[0].runtime, 'ndi-runtime');
  assert.equal(kv.data.get('playout.input.cam.status').value.state, 'unavailable');
  assert.equal(kv.data.get('playout.input.cam.status').value.code, 'ndi-runtime');
  assert.equal([...kv.data.keys()].includes('gst.producer.in=cam'), false);
  const back = await derive.sync(snapshot({ ndisrc: true, ndisrcdemux: true }));
  assert.deepEqual(back.problems, []);
  assert.ok(kv.data.has('gst.producer.in=cam'));
  assert.equal(kv.data.has('playout.input.cam.status'), false);
});

test('statusInfo reports the DeckLink device and mode, and nothing for other kinds', async () => {
  assert.deepEqual(statusInfo({ kind: 'decklink', deviceNumber: 2, decklinkMode: '1080p50' }, 'output'), { device: 2, mode: '1080p50' });
  assert.deepEqual(statusInfo({ kind: 'decklink', deviceNumber: 1, stream: 'audio', decklinkMode: '2160p59.94' }, 'output'), { device: 1, mode: '1080p25' });
  assert.deepEqual(statusInfo({ kind: 'decklink' }, 'input'), { device: 0, mode: 'auto' });
  assert.deepEqual(statusInfo({ kind: 'ndi', ndiName: 'x' }, 'input'), {});
  const kv = fakeKv();
  const derive = createDerive(kv, OPTS);
  await derive.route('gst.consumer.out=main=sdi.status', { state: 'playing', since: 5000 }, { kind: 'decklink', deviceNumber: 2, decklinkMode: '1080p50' });
  assert.deepEqual(kv.data.get('playout.main.output.sdi.status')?.value, { state: 'live', since: 5000, device: 2, mode: '1080p50' });
});
