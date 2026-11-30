/**
 * The derive step of GSTREAMER.md §3 T23 (ext/playout/server/derive.js) over a fake in-memory KV: it writes only what
 * changed, adopts a restart's keys, deletes stale keys, routes the engine's statuses and events, and reports the
 * records it cannot build.
 *
 *   node --test test/playout-derive.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { matchSubject } from '../public/subject.js';
import { createDerive, desiredKeys, eventFor, inputStatus, statusInfo, statusTarget } from '../ext/playout/server/derive.js';

/** An in-memory KV with revisions: the injected kv of derive.js. Every write is logged, in order. */
function fakeKv() {
  const data = new Map(); // key → { value, revision }
  const log = []; // the writes since the last takeWrites()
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
    /** Puts a key as a previous run left it (not logged). */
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
  version: '0.1.0',
  gstreamer: '1.28.9',
  gpu: { backend: 'metal', adapter: 'Apple M', software: false },
  browser: null,
  display: { available: true },
  elements: { appsink: true, autoaudiosink: true },
  encoders: { video: ['vtenc_h264_hw'], audio: ['avenc_aac'] },
};
const CHANNEL = { name: 'Program', order: 0, width: 1920, height: 1080, frameRate: 50, sampleRate: 48000, audioChannels: 2, background: '#000000', tally: true };

/** A snapshot entry: the value and the hub ms of its write. */
const at = (value, updated = 1000) => ({ value, updated });
const clip = (file) => ({ type: 'media', file });

/** A playout state: channel `main`, a clip on layer 10 (side a) with its transform. `extra` adds or replaces keys. */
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

test('the desired keys hold the graphs, transports and layer groups of a clip', () => {
  const { entries, problems } = desiredKeys(base(), OPTS);
  assert.deepEqual(problems, []);
  assert.ok(entries.has('gst.graph.playout=ch=main'));
  assert.ok(entries.has('gst.graph.playout=ly=main=10=a'));
  assert.equal(entries.get('gst.graph.playout=ly=main=10=a.transport').value.file, 'ograf/media/clip.mp4');
  assert.equal(entries.get('gst.graph.playout=ch=main.prop.mix.sink_20.transform').fast, true, 'a layer group is written with set');
  assert.equal([...entries.keys()].some((k) => k.includes('sink_21')), false, 'side b has no picture, so no pad');
});

test('a media input follows its channel: the graph and the transport; no file means no graph', () => {
  const input = at({ name: 'Playback', order: 0, kind: 'media', channel: 'main', audio: { gain: 0, delay: 0 } }, 1300);
  const live = at({ file: '/files/ograf/media/clip.mp4', paused: false, position: 0, startedAt: 0, loop: false, start: 0, end: 0 }, 1200);
  const { entries, problems } = desiredKeys(base({ 'playout.input.playback': input, 'media.main.live': live }), OPTS);
  assert.deepEqual(problems, []);
  assert.ok(entries.has('gst.graph.playout=in=playback'));
  const transport = entries.get('gst.graph.playout=in=playback.transport');
  assert.equal(transport.value.file, '/files/ograf/media/clip.mp4');
  assert.equal(transport.value.loop, false);
  assert.equal(transport.fast, false, 'a transport is written like a graph, not a fast group');
  // The file is a /files/ URL; fileUri resolves it under the files root.
  const spec = entries.get('gst.graph.playout=in=playback').value;
  const source = Object.values(spec.elements).find((e) => e.factory === 'uridecodebin3');
  assert.equal(source.props.uri, 'file:///studio/files/ograf/media/clip.mp4');
  // A blank channel (no file) builds neither graph nor transport.
  const empty = desiredKeys(base({ 'playout.input.playback': input, 'media.main.live': at({ ...live.value, file: null }, 1200) }), OPTS);
  assert.equal(empty.entries.has('gst.graph.playout=in=playback'), false);
  assert.equal(empty.entries.has('gst.graph.playout=in=playback.transport'), false);
  // The channel's loop reaches the transport, so the engine loops the whole clip.
  const looped = desiredKeys(base({ 'playout.input.playback': input, 'media.main.live': at({ ...live.value, loop: true }, 1200) }), OPTS);
  assert.equal(looped.entries.get('gst.graph.playout=in=playback.transport').value.loop, true);
  // A non-looping video at its out point holds its last frame: the transport loops a short tail and the input
  // graph's own fader mutes it, so the program and a late Multiview viewer keep the picture.
  const ended = at({ ...live.value, itemKind: 'video', startedAt: 1000, duration: 10 }, 1200);
  const held = desiredKeys(base({ 'playout.input.playback': input, 'media.main.live': ended }), { ...OPTS, now: () => 20_000 });
  const heldTransport = held.entries.get('gst.graph.playout=in=playback.transport').value;
  assert.equal(heldTransport.loop, true);
  assert.equal(heldTransport.start, 9.96);
  assert.equal(heldTransport.end, 10);
  assert.equal(held.entries.get('gst.graph.playout=in=playback.prop.avol.audio').value.values.volume, 0);
});

test('a media input paused by its channel is still live; other inputs keep the playing/idle mapping', () => {
  assert.deepEqual(inputStatus({ state: 'paused', since: 5 }, { kind: 'media' }), { state: 'live', since: 5 });
  assert.deepEqual(inputStatus({ state: 'paused', since: 5 }, { kind: 'srt' }), { state: 'idle', since: 5 });
});

test('forget makes the next sync rewrite a graph key deleted under it', async () => {
  const kv = fakeKv();
  const derive = createDerive(kv, OPTS);
  await derive.sync(base());
  const key = 'gst.graph.playout=ch=main';
  assert.ok(kv.data.has(key));
  derive.forget([key]);
  await kv.delete(key);
  const again = await derive.sync(base());
  assert.ok(again.written.includes(key), 'the forgotten graph key is written again');
  assert.ok(kv.data.has(key));
});

test('an unchanged state writes nothing', async () => {
  const kv = fakeKv();
  const derive = createDerive(kv, OPTS);
  await derive.sync(base());
  assert.ok(kv.takeWrites().length > 0, 'the first sync writes the graphs');
  const again = await derive.sync(base());
  assert.deepEqual(kv.takeWrites(), []);
  assert.deepEqual(again.written, []);
  assert.deepEqual(again.deleted, []);
});

test('a single transform change writes exactly one key', async () => {
  const kv = fakeKv();
  const derive = createDerive(kv, OPTS);
  await derive.sync(base());
  kv.takeWrites();
  await derive.sync(base({ 'playout.main.layer.10.transform': at({ x: 0.25 }, 2000) }));
  const writes = kv.takeWrites();
  assert.deepEqual(
    writes.map(({ op, key }) => ({ op, key })),
    [{ op: 'set', key: 'gst.graph.playout=ch=main.prop.mix.sink_20.transform' }],
  );
  assert.equal(writes[0].value.values.x, 0.25);
});

test('a restart with the same state writes nothing', async () => {
  const kv = fakeKv();
  await createDerive(kv, OPTS).sync(base());
  kv.takeWrites();
  const restarted = createDerive(kv, OPTS); // a new instance over the same store
  const summary = await restarted.sync(base());
  assert.deepEqual(kv.takeWrites(), []);
  assert.deepEqual(summary.written, []);
  assert.deepEqual(summary.deleted, []);
});

test('a key the store lost is written again with the next graph change', async () => {
  const kv = fakeKv();
  const derive = createDerive(kv, OPTS);
  await derive.sync(base());
  kv.takeWrites();
  kv.data.delete('gst.graph.playout=ch=main.prop.mix.sink_20.identity'); // removed outside derive
  await derive.sync(base({ 'playout.main.layer.10.producer': at(clip('ograf/media/other.mp4')) }));
  const writes = kv.takeWrites();
  assert.ok(writes.some((w) => w.op === 'put' && w.key === 'gst.graph.playout=ch=main.prop.mix.sink_20.identity'));
});

test('a removed layer deletes its keys and nothing else', async () => {
  const kv = fakeKv();
  const derive = createDerive(kv, OPTS);
  await derive.sync(base({ 'playout.main.layer.11.producer': at(clip('ograf/media/second.mp4')) }));
  kv.takeWrites();
  // Layer 11's graph and transport, the five groups and the identity of its pad (sink_22), its audio gain and
  // its wipe shader group.
  const layer11 = [...kv.data.keys()].filter((k) => /=11=|\.sink_22\.|\.vol_11_|\.wipe_11_/.test(k)).sort();
  assert.equal(layer11.length, 10);
  await derive.sync(base()); // layer 11 is removed
  const writes = kv.takeWrites();
  assert.deepEqual(writes.filter((w) => w.op === 'delete').map((w) => w.key).sort(), layer11);
  assert.deepEqual(
    writes.filter((w) => w.op !== 'delete').map((w) => w.key),
    ['gst.graph.playout=ch=main'],
    'the channel graph loses the layer; no other key changes',
  );
});

test('the status routing maps a graph status to the playout keys of an input and of an output', async () => {
  const kv = fakeKv();
  const derive = createDerive(kv, OPTS);
  await derive.route('gst.graph.playout=in=cam1.status', { state: 'playing', since: 5000 });
  await derive.route('gst.graph.playout=out=main=srt1.status', { state: 'error', since: 6000, error: { message: 'connection refused', element: 'srtsink' } });
  await derive.route('gst.graph.playout=out=main=srt1.status', undefined); // the engine removed the status
  assert.deepEqual(kv.takeWrites(), [
    { op: 'put', key: 'playout.input.cam1.status', value: { state: 'live', since: 5000 } },
    { op: 'put', key: 'playout.main.output.srt1.status', value: { state: 'retry', since: 6000, error: 'connection refused' } },
    { op: 'delete', key: 'playout.main.output.srt1.status' },
  ]);
  assert.equal(statusTarget('gst.graph.playout=ly=main=10=a.status'), null, 'layer graphs have no status record yet');
});

test('an engine event routes to event.playout.input and event.playout.output', () => {
  assert.deepEqual(eventFor({ graph: 'playout=in=cam1', owner: 'playout', type: 'error', message: 'Could not read from resource', element: 'src', time: 7000 }, 0), {
    subject: 'event.playout.input',
    payload: { level: 'warn', code: 'error', message: 'Could not read from resource', address: 'playout.input.cam1', data: { input: 'cam1', state: 'lost', error: 'Could not read from resource' }, time: 7000 },
  });
  assert.deepEqual(eventFor({ graph: 'playout=out=main=srt1', owner: 'playout', type: 'error', message: 'connection refused', time: 8000 }, 0), {
    subject: 'event.playout.output',
    payload: { level: 'warn', code: 'error', message: 'connection refused', address: 'playout.main.output.srt1', data: { channel: 'main', output: 'srt1', state: 'retrying', error: 'connection refused' }, time: 8000 },
  });
  assert.equal(eventFor({ graph: 'playout=out=main=srt1', owner: 'playout', type: 'state', message: 'playing', time: 9000 }, 0).payload.data.state, 'connected');
  assert.equal(eventFor({ graph: 'playout=ly=main=10=a', owner: 'playout', type: 'error', message: 'x', time: 1 }, 0), null, 'layer graphs are not routed yet');
  assert.equal(eventFor({ graph: 'tone', owner: 'other', type: 'error', message: 'x', time: 1 }, 0), null, 'a graph of another owner is not routed');
});

test('at startup the matching playout keys are kept and the stale ones deleted', async () => {
  const state = base();
  const want = desiredKeys(state, OPTS).entries;
  const ch = 'gst.graph.playout=ch=main';
  const kv = fakeKv();
  for (const [key, e] of want) kv.seed(key, e.value);
  kv.seed(ch, { ...want.get(ch).value, elements: {} }); // a channel graph a previous run left different
  kv.seed('gst.graph.playout=ly=main=9=a', { owner: 'playout', state: 'playing', elements: {}, links: [] });
  kv.seed('gst.graph.playout=ly=main=9=a.transport', { file: 'old.mp4' });
  kv.seed('gst.graph.tone', { owner: 'other', state: 'playing', elements: {}, links: [] });
  kv.seed('gst.graph.tone.status', { state: 'playing', since: 1 });
  await createDerive(kv, OPTS).sync(state);
  assert.deepEqual(kv.takeWrites(), [
    { op: 'put', key: ch, value: want.get(ch).value },
    { op: 'delete', key: 'gst.graph.playout=ly=main=9=a' },
    { op: 'delete', key: 'gst.graph.playout=ly=main=9=a.transport' },
  ]);
  assert.ok(kv.data.has('gst.graph.tone') && kv.data.has('gst.graph.tone.status'), 'the keys of another owner are left alone');
});

test('a record that cannot become a graph reports its error on its status until it can', async () => {
  const kv = fakeKv();
  const derive = createDerive(kv, OPTS);
  const srt = { name: 'SRT', kind: 'srt', url: 'srt://10.0.0.9:9000', mode: 'caller', video: { bitrate: 6000, keyint: 50 }, audio: { bitrate: 128 } };
  const outputOn = { 'playout.main.output.srt1': at(srt, 4000), 'playout.main.output.srt1.on': at(true, 4100) };
  await derive.sync(base({ ...outputOn, 'gst.status': at({ ...STATUS, encoders: { video: [], audio: [] } }) }));
  const status = kv.data.get('playout.main.output.srt1.status').value;
  assert.equal(status.state, 'error');
  assert.equal(status.since, 4000, 'dated from the record write');
  assert.match(status.error, /no h264 encoder/);
  assert.equal(kv.data.has('gst.graph.playout=out=main=srt1'), false);
  kv.takeWrites();
  await derive.sync(base(outputOn)); // the encoder is there now
  const writes = kv.takeWrites();
  assert.ok(writes.some((w) => w.op === 'put' && w.key === 'gst.graph.playout=out=main=srt1'));
  assert.ok(writes.some((w) => w.op === 'delete' && w.key === 'playout.main.output.srt1.status'));
});

test('with a layer machine entry, the machine says what each side holds, runs and carries; the keys are not read for the sides', () => {
  const clipFile = (file) => ({ type: 'media', file });
  const mixers = new Map([
    [
      'main.10',
      {
        front: 'b',
        transition: { style: 'mix', position: 0.5, color: '#000000' },
        sides: {
          b: { producer: clipFile('ograf/media/clip.mp4'), state: 'playing', transport: { file: 'ograf/media/clip.mp4', paused: false, position: 0, startedAt: 1500, speed: 1, loop: false, start: 0, end: 0 } },
          a: { producer: clipFile('ograf/media/next.mp4'), state: 'paused', transport: { file: 'ograf/media/next.mp4', paused: true, position: 0, startedAt: 1600, speed: 1, loop: false, start: 0, end: 0 } },
        },
      },
    ],
  ]);
  const snapshot = base({ 'playout.main.layer.10.next': at(clipFile('ograf/media/other.mp4')) });
  const { entries, problems } = desiredKeys(snapshot, { ...OPTS, mixers });
  assert.deepEqual(problems, []);
  assert.equal(entries.get('gst.graph.playout=ly=main=10=b').value.state, 'playing');
  assert.equal(entries.get('gst.graph.playout=ly=main=10=a').value.state, 'paused', 'the preloaded side is paused');
  assert.equal(entries.get('gst.graph.playout=ly=main=10=a').value.elements.dec.props.uri.endsWith('next.mp4'), true, 'side a holds the machine\'s next');
  assert.equal(entries.get('gst.graph.playout=ly=main=10=a').value.elements.dec.props.uri.endsWith('other.mp4'), false, 'the next key is not read');
  assert.equal(entries.get('gst.graph.playout=ly=main=10=b.transport').value.paused, false);
  assert.equal(entries.get('gst.graph.playout=ly=main=10=a.transport').value.paused, true);
  assert.equal(entries.get('gst.graph.playout=ch=main.prop.mix.sink_21.identity').value.values.side, 'a', 'the front is identity a');
  assert.equal(entries.get('gst.graph.playout=ch=main.prop.mix.sink_21.transition').value.values['transition-position'], 0.5, 'the transition is on the front pad');
  assert.equal(entries.has('gst.graph.playout=ch=main.prop.mix.sink_20.transition'), false, 'and not on the back pad');
});

// ── routes and sub-mixes (T32) ──

const PIP = { ...CHANNEL, name: 'PiP', order: 1, tally: false };

/** A state with `main` and `pip`, the routes and layers in `extra` (a route range by default). */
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

test('a route range writes one sub-mix, its pad groups and the channel’s intersrc, however many routes share it', async () => {
  const state = routed({ 'playout.main.layer.11.producer': at({ type: 'route', channel: 'pip', layers: [1, 2] }, 1150) });
  const { entries, problems } = desiredKeys(state, OPTS);
  assert.deepEqual(problems, []);
  assert.ok(entries.has('gst.graph.playout=sub=pip=1=2'));
  assert.equal(entries.get('gst.graph.playout=sub=pip=1=2.prop.mix.sink_2.identity').value.values.layer, 1);
  assert.equal(entries.get('gst.graph.playout=sub=pip=1=2.prop.mix.sink_2.transform').value.values.x, 0.1, 'the layer transform is reproduced');
  assert.equal(entries.get('gst.graph.playout=sub=pip=1=2.prop.mix.sink_2.transform').fast, true, 'a pad group is written with set');
  assert.equal(entries.get('gst.graph.playout=ch=main').value.elements.src_10_a.props['producer-name'], 'sub=pip=1=2=v');
  assert.equal(entries.get('gst.graph.playout=ch=main').value.elements.src_11_a.props['producer-name'], 'sub=pip=1=2=v');
  assert.equal([...entries.keys()].filter((k) => k === 'gst.graph.playout=sub=pip=1=2').length, 1, 'one sub graph, not one per route');

  const kv = fakeKv();
  const derive = createDerive(kv, OPTS);
  await derive.sync(state);
  assert.equal(kv.takeWrites().filter((w) => w.op === 'put' && w.key === 'gst.graph.playout=sub=pip=1=2').length, 1);
  const subKeys = [...kv.data.keys()].filter((k) => k.startsWith('gst.graph.playout=sub=pip=1=2')).sort();
  assert.ok(subKeys.length > 1, 'the graph and its groups');
  kv.takeWrites();
  // The ranges become single-layer routes: the sub-mix is no longer read and every key of it goes.
  await derive.sync(
    routed({
      'playout.main.layer.10.producer': at({ type: 'route', channel: 'pip', layer: 1 }, 1900),
      'playout.main.layer.11.producer': at({ type: 'route', channel: 'pip', layer: 1 }, 2000),
    }),
  );
  const deletes = kv.takeWrites().filter((w) => w.op === 'delete').map((w) => w.key).sort();
  assert.deepEqual(deletes, subKeys);
});

test('an output range writes the sub-mix while the output is on and deletes it when the output is off', () => {
  const output = { name: 'Clean', kind: 'srt', url: 'srt://127.0.0.1:9000', mode: 'listener', video: { bitrate: 2000, keyint: 50 }, audio: { bitrate: 128 }, layers: [0, 10] };
  const on = desiredKeys(base({ 'playout.main.output.clean': at(output, 4000), 'playout.main.output.clean.on': at(true, 4100) }), OPTS);
  assert.deepEqual(on.problems, []);
  assert.equal(on.entries.get('gst.graph.playout=out=main=clean').value.elements.vsrc.props['producer-name'], 'sub=main=0=10=v');
  assert.equal(on.entries.get('gst.graph.playout=out=main=clean').value.elements.asrc.props['producer-name'], 'ch=main=a');
  assert.ok(on.entries.has('gst.graph.playout=sub=main=0=10'));

  const off = desiredKeys(base({ 'playout.main.output.clean': at(output, 4000), 'playout.main.output.clean.on': at(false, 4100) }), OPTS);
  assert.equal(off.entries.has('gst.graph.playout=out=main=clean'), false);
  assert.equal([...off.entries.keys()].some((k) => k.startsWith('gst.graph.playout=sub=main=0=10')), false);
});

test('a screen output builds the engine display window, and is unavailable without a window server (T53)', () => {
  const output = { name: 'Program wall', kind: 'screen', display: 1, fullscreen: false, width: 1024, height: 576, video: { bitrate: 6000, keyint: 50 }, audio: { bitrate: 128 } };
  const state = base({ 'playout.main.output.screen': at(output, 4000), 'playout.main.output.screen.on': at(true, 4100) });
  const on = desiredKeys(state, OPTS);
  assert.deepEqual(on.problems, []);
  const spec = on.entries.get('gst.graph.playout=out=main=screen').value;
  assert.equal(spec.elements.sink.factory, 'appsink');
  assert.deepEqual(spec.elements.sink.display, { mode: 'window', display: 1, title: 'Program wall', width: 1024, height: 576 });
  assert.equal(spec.elements.asink.factory, 'autoaudiosink');
  // A station sees the engine's capability in `gst.status.display`; without it the record is unavailable, not a
  // failed pipeline, so the rest of the channel keeps running.
  const noDisplay = desiredKeys(
    base({
      'gst.status': at({ ...STATUS, display: { available: false } }),
      'playout.main.output.screen': at(output, 4000),
      'playout.main.output.screen.on': at(true, 4100),
    }),
    OPTS,
  );
  assert.equal(noDisplay.entries.has('gst.graph.playout=out=main=screen'), false);
  assert.deepEqual(noDisplay.problems.map((p) => [p.code, p.runtime, p.statusKey]), [['unavailable', 'screen-runtime', 'playout.main.output.screen.status']]);
});

test('a cycle among persisted routes is cut with a cycle problem, never built into a graph', () => {
  const state = new Map(
    Object.entries({
      'gst.status': at(STATUS),
      'gst.devices': at([]),
      'channel.playout.main': at(CHANNEL, 900),
      'channel.playout.aux': at({ ...CHANNEL, name: 'Aux' }, 901),
      'channel.playout.pip': at(PIP, 902),
      'channel.playout.foo': at({ ...CHANNEL, name: 'Foo' }, 903),
      'playout.main.layer.10.producer': at({ type: 'route', channel: 'aux' }, 1100),
      'playout.aux.layer.1.producer': at({ type: 'route', channel: 'main', layer: 10 }, 1200),
      'playout.pip.layer.10.producer': at({ type: 'route', channel: 'foo' }, 1300),
      'playout.foo.layer.1.producer': at({ type: 'route', channel: 'pip', layer: 10 }, 1400),
    }),
  );
  const { entries, problems } = desiredKeys(state, OPTS);
  assert.deepEqual(problems.map((p) => p.code), ['cycle', 'cycle', 'cycle', 'cycle']);
  assert.deepEqual(
    new Set(problems.map((p) => p.address)),
    new Set(['playout.main.layer.10', 'playout.aux.layer.1', 'playout.pip.layer.10', 'playout.foo.layer.1']),
    'every disjoint cycle is cut, not just the first',
  );
  assert.equal(entries.get('gst.graph.playout=ch=main').value.elements.src_10_a, undefined, 'the cut route has no picture');
  assert.equal(entries.get('gst.graph.playout=ch=aux').value.elements.src_1_a, undefined);
  assert.equal(entries.get('gst.graph.playout=ch=pip').value.elements.src_10_a, undefined);
  assert.equal(entries.get('gst.graph.playout=ch=foo').value.elements.src_1_a, undefined);
  assert.equal([...entries.keys()].some((k) => k.includes('sub=')), false);
});

test('a missing optional runtime writes unavailable, not error, and clears when the plugin appears (ST10/ST11)', async () => {
  const kv = fakeKv();
  const derive = createDerive(kv, OPTS);
  const ndi = { name: 'Cam', order: 0, kind: 'ndi', audio: { gain: 0, delay: 0 }, ndiName: 'HOST (Camera)', always: true };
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
  assert.equal(res.problems[0].statusKey, 'playout.input.cam.status');
  assert.equal(kv.data.get('playout.input.cam.status')?.value.state, 'unavailable');
  assert.equal(kv.data.get('playout.input.cam.status')?.value.code, 'ndi-runtime');
  assert.match(kv.data.get('playout.input.cam.status')?.value.error, /ndisrc/);
  // The graph is not written while the runtime is missing; the rest of the channel is untouched.
  assert.equal([...kv.data.keys()].some((k) => k === 'gst.graph.playout=in=cam'), false);
  const back = await derive.sync(snapshot({ ndisrc: true, ndisrcdemux: true }));
  assert.deepEqual(back.problems, []);
  assert.ok(kv.data.has('gst.graph.playout=in=cam'));
  assert.equal(kv.data.has('playout.input.cam.status'), false, 'the unavailable status goes with the problem');
});

test('statusInfo reports the DeckLink device and mode the graph runs with; other kinds add nothing', async () => {
  assert.deepEqual(statusInfo({ kind: 'decklink', deviceNumber: 2, decklinkMode: '1080p50' }, 'output'), { device: 2, mode: '1080p50' });
  assert.deepEqual(statusInfo({ kind: 'decklink', deviceNumber: 1, stream: 'audio', decklinkMode: '2160p59.94' }, 'output'), { device: 1, mode: '1080p25' }, 'audio-only runs the filler mode');
  assert.deepEqual(statusInfo({ kind: 'decklink' }, 'input'), { device: 0, mode: 'auto' });
  assert.deepEqual(statusInfo({ kind: 'decklink' }, 'output'), { device: 0, mode: '1080p25' }, 'an output without a mode runs the sink default');
  assert.deepEqual(statusInfo({ kind: 'ndi', ndiName: 'x' }, 'input'), {});
  assert.deepEqual(statusInfo(undefined, 'input'), {});
  const kv = fakeKv();
  const derive = createDerive(kv, OPTS);
  await derive.route('gst.graph.playout=out=main=sdi.status', { state: 'playing', since: 5000 }, { kind: 'decklink', deviceNumber: 2, decklinkMode: '1080p50' });
  assert.deepEqual(kv.data.get('playout.main.output.sdi.status')?.value, { state: 'live', since: 5000, device: 2, mode: '1080p50' });
});
