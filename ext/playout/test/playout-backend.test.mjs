/**
 * The playout backend wiring: the layer state machine and the derive step on an
 * in-memory KV with the real SDK params/channels/commands pipeline and a fake engine (the KV is the only engine).
 * A take writes the layer's keys, the channel and producer graphs and the mixer groups; a command runs the same
 * machine; the tally records follow; an input runs only while a layer references it or its record says `always`.
 *
 *   node test/run.mjs ext/playout/test/playout-backend.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCommands } from '@studio/node/commands';
import { createParams } from '@studio/node/params';
import { matchKey } from '@studio/keyexpr';

const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
const settle = (ms = 100) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, { timeout = 2000, interval = 20, what = 'condition' } = {}) => {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await settle(interval);
  }
  throw new Error(`timed out after ${timeout} ms waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
};

/** A scratch files folder with one dummy clip (the analysis is faked, so the bytes do not matter). */
async function stingerFiles() {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'playout-stinger-'));
  await fs.promises.mkdir(path.join(dir, 'stingers'), { recursive: true });
  await fs.promises.writeFile(path.join(dir, 'stingers', 'classic.mov'), 'x');
  return dir;
}

/** An in-memory KV with ordered asynchronous watch deliveries, revisions and replay (`updated` is the revision). */
function fakeKv() {
  const store = new Map();
  const revs = new Map();
  const watchers = new Set();
  let rev = 0;
  const deliver = (key, value, revision) => {
    for (const w of watchers) if (matchKey(w.pattern, key)) queueMicrotask(() => w.fn(key, value, { operation: value === undefined ? 'DEL' : 'PUT', revision, updated: revision, initial: false }));
  };
  const put = async (key, value, { create } = {}) => {
    if (create && store.has(key)) throw Object.assign(new Error(`${key} exists`), { code: 'exists' });
    store.set(key, structuredClone(value));
    const revision = ++rev;
    revs.set(key, revision);
    deliver(key, structuredClone(value), revision);
    return { ok: true, revision };
  };
  const remove = async (key) => {
    store.delete(key);
    const revision = ++rev;
    deliver(key, undefined, revision);
    return { ok: true, revision };
  };
  return {
    stored: store,
    put,
    delete: remove,
    // The owner's direct writes (sdk/node/host.js ownerKv): the same store and deliveries.
    store: (key, value) => (value === undefined ? remove(key) : put(key, value)),
    fetch: async (key) => structuredClone(store.get(key)),
    keys: async (pattern) => [...store.keys()].filter((k) => matchKey(pattern, k)),
    watch(pattern, fn) {
      const w = { pattern, fn };
      const initial = [...store].filter(([k]) => matchKey(pattern, k)).map(([k, v]) => [k, structuredClone(v), revs.get(k)]);
      let resolve;
      const ready = new Promise((r) => (resolve = r));
      queueMicrotask(() => {
        for (const [k, v, revision] of initial) fn(k, v, { operation: 'PUT', revision, updated: revision, initial: true });
        watchers.add(w);
        resolve();
      });
      const off = () => watchers.delete(w);
      off.ready = ready;
      return off;
    },
  };
}

async function startBackend(seed = {}, { filesDir = '/tmp/studio-files', kv: existing, httpUrl = 'http://127.0.0.1:9', onServe = () => {} } = {}) {
  const kv = existing ?? fakeKv();
  if (!existing) for (const [k, v] of Object.entries(seed)) await kv.put(k, v);
  const events = [];
  const at = (level) => (name, message, fields = {}) =>
    events.push({ name, level, message: message instanceof Error ? message.message : message, code: fields.code ?? message?.code, address: fields.address, data: fields.data, time: fields.time });
  const ev = {
    emit: (name, fields = {}) => events.push({ name, level: fields.level ?? 'info', message: fields.message, code: fields.code, address: fields.address, data: fields.data, time: fields.time }),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
  };
  const params = createParams({ id: 'playout', kv, events: ev, properties: manifest.properties, $defs: manifest.$defs, warn: () => {} });
  const served = new Map();
  const handlers = new Map(); // request keys a test answers
  const published = [];
  const subscriptions = new Map();
  const bus = {
    now: () => Date.now(),
    publish: (key, data) => published.push({ key, data }),
    request: async (key, payload) => {
      const fn = handlers.get(key);
      if (!fn) throw Object.assign(new Error(`no responders for "${key}"`), { code: 'offline' });
      return fn(payload);
    },
    subscribe(key, fn) {
      subscriptions.set(key, fn);
      return () => subscriptions.delete(key);
    },
    alive: () => Object.assign(() => {}, { ready: Promise.resolve() }), // no agents up: no ext/gst/<agent> record counts
    serve(key, fn) {
      served.set(key, fn);
      onServe(key);
      const stop = () => served.delete(key);
      stop.ready = Promise.resolve();
      return stop;
    },
  };
  const commands = createCommands({ id: 'playout', version: '0.1.0' }, bus, manifest);
  const ctx = { config: manifest.config, env: { STUDIO_FILES_DIR: filesDir, STUDIO_HTTP_URL: httpUrl }, bus, kv, params, commands, events: ev, log: () => {}, warn: () => {} };
  const { activate } = await import('../backend.js');
  const stop = await activate(ctx);
  await params.start();
  await settle();
  const request = (key, value) =>
    /^(channel\/)?playout\//.test(key) ? params.request(key, value) : value === undefined ? kv.delete(key) : kv.put(key, value);
  return {
    kv,
    params,
    events,
    served,
    handlers,
    published,
    subscriptions,
    filesDir,
    /** A client's write: a set request to the owner (playout's keys and channels), else a plain put. */
    async write(key, value) {
      await request(key, value);
      await settle();
    },
    request,
    async run(command, arg) {
      const fn = served.get(`playout/@command/${command}`);
      assert.ok(fn, `playout/@command/${command} is served`);
      const result = await fn(arg);
      await settle();
      return result;
    },
    stop() {
      stop();
      params.stop();
    },
  };
}

const CHANNEL = { name: 'Program', order: 0, width: 1920, height: 1080, frameRate: 50, sampleRate: 48000, audioChannels: 2, background: '#000000', tally: true };
const color = (value) => ({ type: 'color', color: value });
const media = (file) => ({ type: 'media', file });

test('node keys: config/playout/node names one key chunk; gst keys map to gst/<node>/ and back', async () => {
  const { nodeOf, wireKey, localKey } = await import('../node.js');
  assert.equal(nodeOf(undefined), 'main');
  assert.equal(nodeOf('video-a'), 'video-a');
  for (const bad of ['', 'a/b', '*', '@x', 'a b', 7, { node: 'video-a' }]) assert.equal(nodeOf(bad), 'main', String(bad));
  assert.equal(wireKey('video-a', 'gst/producer/in=cam1'), 'gst/video-a/producer/in=cam1');
  assert.equal(wireKey('video-a', 'gst/@webrtc/offer'), 'gst/video-a/@webrtc/offer');
  assert.equal(wireKey('video-a', 'playout/main/live'), 'playout/main/live');
  assert.equal(localKey('video-a', 'gst/video-a/consumer/out=main=a/status'), 'gst/consumer/out=main=a/status');
  assert.equal(localKey('video-a', 'gst/video-b/status'), 'gst/video-b/status');
});

test('backend: the engine node comes from config/playout/node, and its keys are gst/<node>/…', async () => {
  const b = await startBackend({ 'channel/playout/main': CHANNEL, 'config/playout/node': 'video-a' });
  try {
    await b.write('playout/main/layer/10/producer', color('#102030'));
    assert.ok(b.kv.stored.has('gst/video-a/channel/main'), 'the channel graph is on node video-a');
    assert.equal([...b.kv.stored.keys()].some((k) => k.startsWith('gst/main/')), false, 'nothing is written for the default node');
  } finally {
    b.stop();
  }
});

test('backend: a producer on a layer writes the channel graph, the producer graph and the pad groups', async () => {
  const b = await startBackend({ 'channel/playout/main': CHANNEL });
  try {
    await b.write('playout/main/layer/10/producer', color('#102030'));
    const store = b.kv.stored;
    assert.ok(store.has('gst/main/channel/main'), 'the channel graph exists');
    const ch = store.get('gst/main/channel/main');
    assert.equal(ch.owner, 'playout');
    assert.equal(ch.layers.length, 1);
    // The first take puts the picture on the mixer's back side and swaps: graph side b carries identity `a`
    // (the side assignment, not the graph, is what a take swaps).
    assert.deepEqual(ch.layers[0].b, { source: 'color=#102030', audio: false });
    assert.deepEqual(store.get('gst/main/channel/main/layer/10').pads.mix.sink_21.identity.values, { layer: 10, side: 'a' });
    assert.equal(store.get('gst/main/channel/main/layer/10').pads.mix.sink_21.transform.values.width, 1);
    // A color has no graph of its own: it lives in the channel graph.
    assert.equal(store.has('gst/main/producer/ly=main=10=a'), false);
    // The layer live record names the picture.
    const live = store.get('playout/main/layer/10/live');
    assert.deepEqual(live.producer, color('#102030'));
    assert.equal(live.visible, true);
  } finally {
    b.stop();
  }
});

test('backend: a restart rebuilds the picture on the side it was on', async () => {
  const first = await startBackend({ 'channel/playout/main': CHANNEL });
  let second = null;
  let stopped = false;
  try {
    await first.write('playout/main/layer/10/producer', color('#102030'));
    assert.equal(first.kv.stored.get('playout/main/layer/10/live').front, 'b');
    assert.deepEqual(first.kv.stored.get('gst/main/channel/main').layers[0].b, { source: 'color=#102030', audio: false });
    first.stop();
    stopped = true;
    second = await startBackend({}, { kv: first.kv });
    await until(() => second.kv.stored.get('playout/main/layer/10/live')?.front === 'b', { what: 'the restored picture side' });
    assert.equal(second.kv.stored.get('playout/main/layer/10/live').front, 'b');
    assert.deepEqual(second.kv.stored.get('gst/main/channel/main').layers[0].b, { source: 'color=#102030', audio: false }, 'the picture stays on side b');
    assert.equal(second.kv.stored.get('gst/main/channel/main/layer/10')?.pads.mix.sink_20, undefined, 'nothing is moved to side a');
    assert.deepEqual(second.kv.stored.get('gst/main/channel/main/layer/10').pads.mix.sink_21.identity.values, { layer: 10, side: 'a' });
  } finally {
    if (second) second.stop();
    else if (!stopped) first.stop();
  }
});

test('backend: cut takes a staged next and swaps the side; play/cut commands run the machine', async () => {
  const b = await startBackend({ 'channel/playout/main': CHANNEL });
  try {
    await b.write('playout/main/layer/10/producer', color('#101010'));
    await b.write('playout/main/layer/10/next', media('media/clip.mp4'));
    // The media producer is preloaded paused on the free side (a, since the first take left the picture on b).
    const sideA = b.kv.stored.get('gst/main/producer/ly=main=10=a');
    assert.ok(sideA, 'the next side graph exists');
    assert.match(sideA.pipeline, /clip\.mp4/);
    // The engine reports the side's graph preloaded; `cut` then takes at once.
    await b.write('gst/main/producer/ly=main=10=a/status', { state: 'paused', since: Date.now(), duration: 10 });
    await b.run('cut', { channel: 'main', layer: 10 });
    assert.deepEqual(b.kv.stored.get('playout/main/layer/10/producer'), media('media/clip.mp4'));
    assert.equal(b.kv.stored.get('playout/main/layer/10/next'), null);
    const live = b.kv.stored.get('playout/main/layer/10/live');
    assert.deepEqual(live.producer, media('media/clip.mp4'));
    assert.equal(live.transition, null);
    // The front flipped to a (the media's side); the identity group follows.
    assert.equal(b.kv.stored.get('gst/main/channel/main/layer/10').pads.mix.sink_20.identity.values.side, 'a');
    assert.equal(b.kv.stored.get('gst/main/channel/main/layer/10')?.pads.mix.sink_21, undefined);
  } finally {
    b.stop();
  }
});

test('backend: the end of a clip (its status turning eos) takes an auto next', async () => {
  const b = await startBackend({ 'channel/playout/main': CHANNEL });
  try {
    await b.write('playout/main/layer/10/producer', color('#101010'));
    await b.write('playout/main/layer/10/next', media('media/clip.mp4'));
    await b.write('gst/main/producer/ly=main=10=a/status', { state: 'paused', since: Date.now(), duration: 10 });
    await b.run('cut', { channel: 'main', layer: 10 });
    await b.write('playout/main/layer/10/next', { ...color('#202020'), auto: true });
    await b.write('gst/main/producer/ly=main=10=a/status', { state: 'playing', since: Date.now(), duration: 10 });
    assert.deepEqual(b.kv.stored.get('playout/main/layer/10/producer'), media('media/clip.mp4'), 'no end yet');
    await b.write('gst/main/producer/ly=main=10=a/status', { state: 'playing', since: Date.now(), duration: 10, eos: true });
    await until(() => b.kv.stored.get('playout/main/layer/10/producer')?.type === 'color', { what: 'the auto take at the end' });
  } finally {
    b.stop();
  }
});

test('backend: an unreferenced input has no graph; a referenced or always input does', async () => {
  const b = await startBackend({ 'channel/playout/main': CHANNEL });
  try {
    await b.write('playout/input/cam1', { name: 'Cam 1', order: 0, kind: 'stream', audio: { gain: 0, delay: 0 }, uri: 'srt://127.0.0.1:9000' });
    assert.equal(b.kv.stored.has('gst/main/producer/in=cam1'), false, 'nobody references cam1');
    await b.write('playout/input/always1', { name: 'Always', order: 1, kind: 'stream', always: true, uri: 'srt://127.0.0.1:9001' });
    assert.ok(b.kv.stored.has('gst/main/producer/in=always1'), 'always runs');
    await b.write('playout/main/layer/10/producer', { type: 'input', input: 'cam1' });
    assert.ok(b.kv.stored.has('gst/main/producer/in=cam1'), 'the layer references cam1');
    // Removing the producer and the reference stops the graph; the status record goes with it.
    await b.write('playout/main/layer/10/producer', null);
    assert.equal(b.kv.stored.has('gst/main/producer/in=cam1'), false);
  } finally {
    b.stop();
  }
});

test('backend: layer and master gains reach the volume elements as linear values', async () => {
  const b = await startBackend({ 'channel/playout/main': CHANNEL });
  try {
    await b.write('playout/main/master', -3);
    const master = b.kv.stored.get('gst/main/channel/main/master').elements.master.audio;
    assert.ok(Math.abs(master.values.volume - 10 ** (-3 / 20)) < 1e-9);
    // A color has no audio, so its take writes no volume group.
    await b.write('playout/main/layer/10/producer', color('#202020'));
    assert.equal(b.kv.stored.get('gst/main/channel/main/layer/10')?.elements.vol_10_b, undefined);
    await b.write('playout/main/layer/10/next', media('media/clip.mp4'));
    // The preloaded next is silent until the take starts: the back-side volume is 0.
    const preloaded = b.kv.stored.get('gst/main/channel/main/layer/10').elements.vol_10_a.audio;
    assert.equal(preloaded.values.volume, 0);
    await b.write('playout/main/layer/10/volume', -6);
    assert.equal(b.kv.stored.get('gst/main/channel/main/layer/10').elements.vol_10_a.audio.values.volume, 0);
    // A timed take crossfades the incoming audio up with the transition.
    await b.write('playout/main/layer/10/transition', { style: 'mix', duration: 0.5, easing: 'linear' });
    await b.write('gst/main/producer/ly=main=10=a/status', { state: 'paused', since: Date.now(), duration: 10 });
    await b.run('play', { channel: 'main', layer: 10 });
    const run = b.kv.stored.get('gst/main/channel/main/layer/10').elements.vol_10_a.audio;
    assert.ok(run?.tween, 'the incoming side tweens up');
    assert.equal(run.values.volume, 10 ** (-6 / 20));
    assert.equal(run.tween.from.volume, 0);
    assert.equal(run.tween.duration, 500);
  } finally {
    b.stop();
  }
});

test('backend: with strom-dsp the strip and master processor records become runtime groups', async () => {
  const status = {
    version: '0.1.0',
    gstreamer: '1.28.9',
    gpu: { backend: 'gl', adapter: 'Apple M', software: false },
    browser: null,
    elements: { 'stromdsp-gate': true, 'stromdsp-compressor': true, 'stromdsp-equalizer': true, 'stromdsp-broadcastprocessor': true, 'stromdsp-meter': true },
    encoders: { video: [], audio: [] },
  };
  const b = await startBackend({ 'channel/playout/main': CHANNEL, 'gst/main/status': status });
  try {
    await b.write('playout/main/layer/10/producer', media('media/clip.mp4'));
    await b.write('playout/main/layer/10/gate', { enabled: true, mode: 'expander', openThreshold: -30, closeThreshold: -40, attack: 5, hold: 50, release: 150, reduction: -12, ratio: 2 });
    const gate = b.kv.stored.get('gst/main/channel/main/layer/10').elements.gate_10_b.gate;
    assert.equal(gate.values.enabled, true);
    assert.equal(gate.values.mode, 'expander');
    assert.equal(gate.values['open-threshold'], -30);
    await b.write('playout/main/layer/10/comp', { enabled: true, threshold: -18, ratio: 4, attack: 10, release: 100, makeupGain: 6, knee: 0 });
    const comp = b.kv.stored.get('gst/main/channel/main/layer/10').elements.comp_10_b.comp;
    assert.ok(Math.abs(comp.values.threshold - 10 ** (-18 / 20)) < 1e-12, 'threshold is linear in the element');
    assert.ok(Math.abs(comp.values['makeup-gain'] - 10 ** (6 / 20)) < 1e-12);
    const partial = { enabled: true, bands: [{ enabled: true, type: 'peaking', frequency: 2000, gain: 3, q: 1 }, { enabled: false, type: 'off', frequency: 100, gain: 0, q: 1 }, { enabled: false, type: 'off', frequency: 500, gain: 0, q: 1 }, { enabled: false, type: 'off', frequency: 8000, gain: 0, q: 1 }] };
    await b.write('playout/main/layer/10/eq', partial);
    const eq = b.kv.stored.get('gst/main/channel/main/layer/10').elements.eq_10_b.eq;
    assert.equal(eq.values['num-bands'], undefined, 'READY-only num-bands is set at construction, not in the live group');
    assert.equal(eq.values['band0-type'], 7);
    assert.equal(eq.values['band1-type'], 0);
    await b.write('playout/main/masterProcessor', { enabled: true, preset: 'speech', inputGain: -2 });
    const mfx = b.kv.stored.get('gst/main/channel/main/master').elements.mfx.audio;
    assert.equal(mfx.values.enabled, true);
    assert.equal(mfx.values.preset, 'speech');
    assert.equal(mfx.values['latency-mode'], undefined, 'READY-only latency-mode is set at construction');
    assert.equal(mfx.values['num-bands'], undefined);
  } finally {
    b.stop();
  }
});

test('backend: tally records follow the visible input layers', async () => {
  const b = await startBackend({ 'channel/playout/main': CHANNEL });
  try {
    await b.write('playout/input/cam1', { name: 'Cam 1', order: 0, kind: 'stream', always: true, uri: 'rtsp://127.0.0.1:554/x' });
    await b.write('playout/main/layer/10/producer', { type: 'input', input: 'cam1' });
    assert.deepEqual(b.kv.stored.get('playout/main/live'), { layers: [10], onAir: ['cam1'], next: [] });
    assert.deepEqual(b.kv.stored.get('playout/input/cam1/tally'), { program: ['main'], preview: [] });
    await b.write('playout/main/layer/10/on', false);
    assert.deepEqual(b.kv.stored.get('playout/main/live'), { layers: [], onAir: [], next: [] });
    assert.equal(b.kv.stored.has('playout/input/cam1/tally'), false);
  } finally {
    b.stop();
  }
});

test('backend: a route reads a whole channel or one layer; a cycle or a range is refused', async () => {
  const b = await startBackend({ 'channel/playout/main': CHANNEL, 'channel/playout/pip': { ...CHANNEL, name: 'PiP', order: 1, tally: false } });
  try {
    await b.write('playout/pip/layer/1/producer', color('#ff0000'));
    await b.write('playout/pip/layer/2/producer', color('#0000ff'));
    await b.write('playout/main/layer/10/producer', { type: 'route', channel: 'pip' });
    let ch = b.kv.stored.get('gst/main/channel/main');
    assert.equal(ch.layers.find((l) => l.layer === 10)?.b?.source, 'ch=pip', 'a whole-channel route reads ch=pip');
    assert.equal([...b.kv.stored.keys()].some((k) => k.startsWith('gst/main/channel/sub=')), false, 'no sub-mix is built');

    await b.write('playout/main/layer/11/producer', { type: 'route', channel: 'pip', layer: 2 });
    ch = b.kv.stored.get('gst/main/channel/main');
    assert.equal(ch.layers.find((l) => l.layer === 11)?.b?.source, 'prod=ly=pip=2=b', 'a layer route reads the pip layer’s front side');

    const refused = (word) => (err) => err.code === 'invalid' && (word ? new RegExp(word).test(err.message) : true);
    await assert.rejects(b.request('playout/pip/layer/1/producer', { type: 'route', channel: 'main', layer: 10 }), refused('cycle'), 'a cycle is refused');
    assert.deepEqual(b.kv.stored.get('playout/pip/layer/1/producer'), color('#ff0000'), 'the refused value is never written');
    assert.equal(b.kv.stored.get('gst/main/channel/pip').layers.find((l) => l.layer === 1)?.b?.source, 'color=#ff0000', 'pip still shows its color, not main');

    await assert.rejects(b.request('playout/main/layer/10/producer', { type: 'route', channel: 'main' }), refused('cycle'), 'a direct route to its own channel is refused');
    assert.deepEqual(b.kv.stored.get('playout/main/layer/10/producer'), { type: 'route', channel: 'pip' });

    await assert.rejects(b.request('playout/main/layer/20/producer', { type: 'route', channel: 'main' }), refused('cycle'), 'a new layer routing its own channel is refused too');
    assert.equal(b.kv.stored.has('playout/main/layer/20/producer'), false);

    await assert.rejects(b.request('playout/main/layer/12/producer', { type: 'route', channel: 'pip', layers: [1, 2] }), refused(), 'a route with the removed "layers" range is refused');
    assert.equal(b.kv.stored.has('playout/main/layer/12/producer'), false);
  } finally {
    b.stop();
  }
});

// ── stinger playback ──

test('backend: a stinger plays on layer 2000 and the program takes beneath it at the cut point', async () => {
  const dir = await stingerFiles();
  const b = await startBackend({ 'channel/playout/main': CHANNEL }, { filesDir: dir });
  try {
    await b.write('playout/main/stinger', { file: 'stingers/classic.mov', mix: 0, beneath: { type: 'color', color: '#00ff00' } });
    const started = b.run('stinger', { channel: 'main' });
    // The clip is a media producer on the empty stinger layer: its take preloads on the back side (front a).
    await until(() => b.kv.stored.has('gst/main/producer/ly=main=2000=b'), { what: 'the stinger producer graph' });
    await b.write('gst/main/producer/ly=main=2000=b/status', { state: 'paused', since: Date.now(), duration: 2 });
    const result = await started;
    assert.equal(result.channel, 'main');
    assert.equal(result.state, 'started');
    assert.equal(result.cutPoint, 1, 'without a cut point the middle of the clip is used');
    assert.equal(result.duration, 2);
    assert.ok(Number.isFinite(result.startedAt));
    assert.deepEqual(b.kv.stored.get('playout/main/layer/2000/producer'), {
      type: 'media',
      file: 'stingers/classic.mov',
      transition: { style: 'cut', duration: 0, easing: 'linear' },
    });
    assert.ok(Number.isFinite(b.kv.stored.get('playout/main/layer/2000/live').startedAt));
    // The named beneath is staged as the program layer's next (and preloaded) while the clip plays.
    assert.deepEqual(b.kv.stored.get('playout/main/layer/10/next'), { type: 'color', color: '#00ff00' });
    // At the cut point the program takes it; at the clip's duration the clip is cleared and the take is reported.
    await until(() => b.kv.stored.get('playout/main/layer/10/producer')?.color === '#00ff00', { timeout: 5000, what: 'the program take beneath the stinger' });
    await until(() => !b.kv.stored.has('playout/main/layer/2000/producer') && !b.kv.stored.has('playout/main/layer/2000/live'), { timeout: 5000, what: 'the stinger layer cleared' });
    await until(() => b.events.some((e) => e.name === 'stinger' && e.data?.state === 'played'), { what: 'event/playout/stinger played' });
  } finally {
    b.stop();
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('backend: a missing stinger clip is a command error and a failed event, never a black program', async () => {
  const dir = await stingerFiles();
  const b = await startBackend({ 'channel/playout/main': CHANNEL }, { filesDir: dir });
  try {
    await b.write('playout/main/stinger', { file: 'stingers/missing.mov', beneath: { type: 'color', color: '#00ff00' } });
    await assert.rejects(b.run('stinger', { channel: 'main' }), (err) => err.code === 'not-found' && /no such stinger file/.test(err.message));
    assert.equal(b.kv.stored.has('playout/main/layer/2000/producer'), false, 'nothing was put on the stinger layer');
    assert.equal(b.kv.stored.has('playout/main/layer/2000/live'), false);
    assert.equal(b.kv.stored.has('playout/main/layer/10/producer'), false, 'the program did not change');
    assert.ok(b.events.some((e) => e.name === 'stinger' && e.level === 'error' && e.data?.state === 'failed'), JSON.stringify(b.events));
  } finally {
    b.stop();
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('backend: a stinger clip only another agent has passes the check through the agent', async () => {
  const dir = await stingerFiles();
  // The agent: /files answers for a file it fetches from another agent, and 404s for one nobody has.
  const heads = [];
  const agent = http.createServer((req, res) => {
    heads.push(`${req.method} ${req.url}`);
    res.writeHead(req.url === '/files/stingers/else%20where.mov' ? 200 : 404).end();
  });
  await new Promise((resolve) => agent.listen(0, '127.0.0.1', resolve));
  const b = await startBackend({ 'channel/playout/main': CHANNEL }, { filesDir: dir, httpUrl: `http://127.0.0.1:${agent.address().port}` });
  try {
    await b.write('playout/main/stinger', { file: 'stingers/nowhere.mov', beneath: { type: 'color', color: '#00ff00' } });
    await assert.rejects(b.run('stinger', { channel: 'main' }), (err) => err.code === 'not-found' && /no such stinger file/.test(err.message));
    await b.write('playout/main/stinger', { file: 'stingers/else where.mov', beneath: { type: 'color', color: '#00ff00' } });
    const run = b.run('stinger', { channel: 'main' }).catch((err) => err);
    // Past the check, the clip goes on the stinger layer (no engine here: it never reports its length).
    await until(() => b.kv.stored.get('playout/main/layer/2000/producer')?.file === 'stingers/else where.mov', { timeout: 5000, what: 'the clip taken' });
    assert.deepEqual(heads, ['HEAD /files/stingers/nowhere.mov', 'HEAD /files/stingers/else%20where.mov']);
    assert.equal((await run).code, 'timeout');
  } finally {
    b.stop();
    agent.close();
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('backend: stop on the stinger layer cancels the pending cut and clears the clip', async () => {
  const dir = await stingerFiles();
  const b = await startBackend({ 'channel/playout/main': CHANNEL }, { filesDir: dir });
  try {
    await b.write('playout/main/stinger', { file: 'stingers/classic.mov', beneath: { type: 'color', color: '#00ff00' } });
    const started = b.run('stinger', { channel: 'main' });
    await until(() => b.kv.stored.has('gst/main/producer/ly=main=2000=b'), { what: 'the stinger producer graph' });
    await b.write('gst/main/producer/ly=main=2000=b/status', { state: 'paused', since: Date.now(), duration: 1 });
    await started;
    await b.run('stop', { channel: 'main', layer: 2000 });
    await until(() => !b.kv.stored.has('playout/main/layer/2000/producer') && !b.kv.stored.has('playout/main/layer/2000/live'), { what: 'the cancelled stinger cleared' });
    assert.equal(b.kv.stored.has('playout/main/layer/10/producer'), false, 'the cut never happened');
    assert.ok(b.events.some((e) => e.name === 'stinger' && e.data?.state === 'cancelled'), JSON.stringify(b.events));
  } finally {
    b.stop();
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('backend: a client take on the program layer wins over the stinger and clears its clip', async () => {
  const dir = await stingerFiles();
  const b = await startBackend({ 'channel/playout/main': CHANNEL }, { filesDir: dir });
  try {
    await b.write('playout/main/stinger', { file: 'stingers/classic.mov', beneath: { type: 'color', color: '#00ff00' } });
    const started = b.run('stinger', { channel: 'main' });
    await until(() => b.kv.stored.has('gst/main/producer/ly=main=2000=b'), { what: 'the stinger producer graph' });
    await b.write('gst/main/producer/ly=main=2000=b/status', { state: 'paused', since: Date.now(), duration: 1 });
    await started;
    await b.write('playout/main/layer/10/producer', { type: 'color', color: '#0000ff' });
    await until(() => !b.kv.stored.has('playout/main/layer/2000/producer'), { what: 'the stinger layer cleared' });
    assert.deepEqual(b.kv.stored.get('playout/main/layer/10/producer'), { type: 'color', color: '#0000ff' }, 'the operator take is the program');
    assert.ok(b.events.some((e) => e.name === 'stinger' && e.data?.state === 'cancelled'), JSON.stringify(b.events));
  } finally {
    b.stop();
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('backend: the stinger layer (2000 and above) is reserved for the command', async () => {
  const b = await startBackend({ 'channel/playout/main': CHANNEL });
  try {
    for (const layer of [2000, 2001]) {
      await assert.rejects(b.request(`playout/main/layer/${layer}/producer`, { type: 'color', color: '#ffffff' }), (err) => err.code === 'invalid' && /reserved/.test(err.message));
      assert.equal(b.kv.stored.has(`playout/main/layer/${layer}/producer`), false);
    }
  } finally {
    b.stop();
  }
});

test('backend: a stinger without beneath takes the program layer next as it stood', async () => {
  const dir = await stingerFiles();
  const b = await startBackend({ 'channel/playout/main': CHANNEL, 'playout/main/layer/10/next': { type: 'color', color: '#8844cc' } }, { filesDir: dir });
  try {
    await b.write('playout/main/stinger', { file: 'stingers/classic.mov', mix: 0, beneath: null });
    const started = b.run('stinger'); // no argument: the first channel by order
    await until(() => b.kv.stored.has('gst/main/producer/ly=main=2000=b'), { what: 'the stinger producer graph' });
    await b.write('gst/main/producer/ly=main=2000=b/status', { state: 'paused', since: Date.now(), duration: 0.5 });
    await started;
    // The record names no producer, so the staged next is untouched until the cut takes it.
    assert.deepEqual(b.kv.stored.get('playout/main/layer/10/next'), { type: 'color', color: '#8844cc' });
    await until(() => b.kv.stored.get('playout/main/layer/10/producer')?.color === '#8844cc', { what: 'the next taken beneath' });
    await until(() => !b.kv.stored.has('playout/main/layer/2000/producer'), { what: 'the stinger cleared' });
    assert.equal(b.kv.stored.get('playout/main/layer/10/next'), null, 'a take of next consumes it');
  } finally {
    b.stop();
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

// ── a command's channel argument ──

const AUX = { ...CHANNEL, name: 'Aux', order: 1, tally: false };
const srt = (port) => ({ name: `SRT ${port}`, kind: 'stream', uri: `srt://0.0.0.0:${port}` });
const GST_STATUS = {
  gpu: { backend: 'metal', adapter: 'Apple M', software: false },
  browser: null,
  display: { available: true },
  elements: { appsink: true, autoaudiosink: true, vtenc_h264_hw: true, avenc_aac: true },
  encoders: { video: ['vtenc_h264_hw'], audio: ['avenc_aac'] },
};

test('backend: a named channel that does not exist is a 404 for every command, never the first channel', async () => {
  const b = await startBackend({
    'channel/playout/main': CHANNEL,
    'channel/playout/aux': AUX,
    'playout/main/layer/10/producer': color('#101010'),
    'playout/aux/layer/10/producer': color('#202020'),
    'playout/main/output/m': srt(9201),
    'playout/main/output/m/on': true,
    'playout/aux/output/x': srt(9202),
    'playout/aux/output/x/on': true,
  });
  try {
    const unknown = { channel: 'nope', layer: 10 };
    for (const command of ['play', 'cut', 'stop', 'pause', 'clear']) {
      await assert.rejects(b.run(command, unknown), (err) => err.code === 'not-found' && /nope/.test(err.message), `${command} refuses an unknown channel`);
    }
    await assert.rejects(b.run('stopOutputs', { channel: 'nope' }), (err) => err.code === 'not-found');
    await assert.rejects(b.run('stinger', { channel: 'nope' }), (err) => err.code === 'not-found');
    // Nothing on either channel was touched: the unknown name never fell back to `main`.
    assert.equal(b.kv.stored.get('playout/main/output/m/on'), true);
    assert.equal(b.kv.stored.get('playout/aux/output/x/on'), true);
    assert.deepEqual(b.kv.stored.get('playout/main/layer/10/producer'), color('#101010'));
    assert.deepEqual(b.kv.stored.get('playout/aux/layer/10/producer'), color('#202020'));
  } finally {
    b.stop();
  }
});

test('backend: an omitted channel means the first by order; stopOutputs then targets every channel', async () => {
  const b = await startBackend({
    'channel/playout/main': CHANNEL,
    'channel/playout/aux': AUX,
    'playout/main/layer/10/producer': color('#101010'),
    'playout/aux/layer/10/producer': color('#202020'),
    'playout/main/output/m': srt(9203),
    'playout/main/output/m/on': true,
    'playout/aux/output/x': srt(9204),
    'playout/aux/output/x/on': true,
  });
  try {
    // stop without a channel acts on `main`, the first by order, and leaves `aux` alone.
    await b.run('stop', { layer: 10 });
    await until(() => b.kv.stored.get('playout/main/layer/10/producer') === null, { what: 'main stopped' });
    assert.deepEqual(b.kv.stored.get('playout/aux/layer/10/producer'), color('#202020'));
    // clear with a named channel acts on that channel, not on the first one.
    await b.run('clear', { channel: 'aux' });
    await until(() => !b.kv.stored.has('playout/aux/layer/10/producer'), { what: 'aux cleared' });
    assert.ok(b.kv.stored.has('playout/main/layer/10/producer'), 'main was not cleared by the named aux command');
    // clear without a channel acts on the first by order.
    await b.run('clear', {});
    await until(() => !b.kv.stored.has('playout/main/layer/10/producer'), { what: 'main cleared' });
    // stopOutputs with a name stops only that channel; without one it stops them all.
    await b.run('stopOutputs', { channel: 'aux' });
    assert.equal(b.kv.stored.get('playout/aux/output/x/on'), false);
    assert.equal(b.kv.stored.get('playout/main/output/m/on'), true, 'the other channel stayed on');
    await b.run('stopOutputs');
    assert.equal(b.kv.stored.get('playout/main/output/m/on'), false);
  } finally {
    b.stop();
  }
});

test('backend: a WHEP viewer names a channel by its display name; of several with that name the lowest order wins', async () => {
  const b = await startBackend({
    'gst/main/status': { elements: { x264enc: true, opusenc: true } },
    // The lowest order is neither the first nor the last record.
    'channel/playout/channel-1': { ...CHANNEL, name: 'Main', order: 2 },
    'channel/playout/channel-2': { ...CHANNEL, name: 'Main', order: 1 },
    'channel/playout/channel-3': { ...CHANNEL, name: 'Main', order: 3 },
    'channel/playout/channel-4': { ...CHANNEL, name: 'Other', order: 0 },
  });
  // The engine: a WHEP graph plays as soon as it is written, and answers an offer.
  await b.kv.watch('gst/main/consumer/*', (key, value) => value && b.kv.put(`${key}/status`, { state: 'playing' })).ready;
  b.handlers.set('gst/main/@webrtc/offer', ({ graph }) => ({ session: `s-${graph}`, sdp: 'v=0\r\n' }));
  b.handlers.set('gst/main/@webrtc/close', () => ({}));
  const sdp = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=rtpmap:102 H264/90000\r\n';
  const view = async (target) => {
    const reply = await b.served.get('ext/playout/@http')({ method: 'POST', path: `/${target}`, body: sdp });
    assert.equal(reply.status, 201, JSON.stringify(reply.body));
    return b.kv.stored.get(`gst/main/consumer/wr=${target}`).source;
  };
  try {
    assert.equal(await view('main'), 'ch=channel-2');
    assert.equal(await view('channel-3'), 'ch=channel-3', 'an id is taken as it is');
  } finally {
    b.stop();
  }
});

// ── output lifecycle ──

test('backend: deleting an output record drops its .on and .status and never rebuilds the consumer', async () => {
  const b = await startBackend({
    'channel/playout/main': CHANNEL,
    'gst/main/status': GST_STATUS,
    'playout/main/output/srt1': srt(9205),
    'playout/main/output/srt1/on': true,
  });
  try {
    await until(
      () => b.kv.stored.get('playout/main/output/srt1/status')?.state === 'starting' && b.kv.stored.has('gst/main/consumer/out=main=srt1'),
      { what: 'the running output, its status and its consumer' },
    );
    // A foreign deletion (another tool, a panel that only wrote the record) leaves no record behind.
    await b.request('playout/main/output/srt1', undefined);
    await until(() => !b.kv.stored.has('playout/main/output/srt1/on') && !b.kv.stored.has('playout/main/output/srt1/status'), {
      what: 'the orphan .on and .status cleaned',
    });
    await until(() => !b.kv.stored.has('gst/main/consumer/out=main=srt1'), { what: 'the consumer graph removed' });
    // The stopping graph may report one more status: it must not bring the read-only record back.
    await b.kv.put('gst/main/consumer/out=main=srt1/status', { state: 'live', since: Date.now() });
    await settle(200);
    assert.equal(b.kv.stored.has('playout/main/output/srt1/status'), false, 'no status for a deleted output');
    assert.equal(b.kv.stored.has('playout/main/output/srt1/on'), false, 'no on for a deleted output');
    assert.equal(b.kv.stored.has('gst/main/consumer/out=main=srt1'), false, 'no consumer for a deleted output');
  } finally {
    b.stop();
  }
});

test('backend: a restart prunes an output .on/.status whose record is gone', async () => {
  const b = await startBackend({
    'channel/playout/main': CHANNEL,
    'gst/main/status': GST_STATUS,
    'playout/main/output/gone/on': true,
    'playout/main/output/gone/status': { state: 'live', since: 1 },
    'gst/main/consumer/out=main=gone': { owner: 'playout', pipeline: 'fakesink' },
    'playout/main/output/kept': srt(9206),
    'playout/main/output/kept/on': true,
  });
  try {
    await until(() => !b.kv.stored.has('playout/main/output/gone/on') && !b.kv.stored.has('playout/main/output/gone/status'), {
      what: 'the stale output state pruned after the restart',
    });
    await until(() => !b.kv.stored.has('gst/main/consumer/out=main=gone'), { what: 'the orphan consumer removed' });
    // A real output survives, with its status and consumer.
    assert.equal(b.kv.stored.get('playout/main/output/kept/on'), true);
    await until(() => b.kv.stored.has('playout/main/output/kept/status') && b.kv.stored.has('gst/main/consumer/out=main=kept'), {
      what: 'the kept output rebuilt',
    });
  } finally {
    b.stop();
  }
});

test('backend: a screen output that counts its monitor gets the id of it, once the engine lists one', async () => {
  const b = await startBackend({
    'channel/playout/main': CHANNEL,
    'playout/main/output/wall': { name: 'Wall', kind: 'screen', display: 1 },
    'playout/input/desk': { name: 'Desk', kind: 'screen' },
  });
  try {
    const screens = (...names) => ({ elements: {}, display: { available: true, placement: 'native', screens: names.map((name, index) => ({ index, id: `${name}#${name}-id`, name })) } });
    b.kv.store('gst/main/status', screens('Desk'));
    await until(() => b.kv.stored.get('playout/input/desk')?.display === 'Desk#Desk-id', { what: 'the input on its monitor' });
    assert.equal(b.kv.stored.get('playout/main/output/wall').display, 1, 'the second monitor is not there yet');
    b.kv.store('gst/main/status', screens('Desk', 'Wall'));
    await until(() => b.kv.stored.get('playout/main/output/wall')?.display === 'Wall#Wall-id', { what: 'the output on its monitor' });
    b.kv.store('gst/main/status', screens('New', 'Desk', 'Wall'));
    const made = await b.served.get('playout/@create')({ type: 'output', channel: 'main', kind: 'screen' });
    assert.equal(made.record.display, 'New#New-id', 'a new one starts on the first monitor');
    assert.equal(b.kv.stored.get('playout/main/output/wall').display, 'Wall#Wall-id');
  } finally {
    b.stop();
  }
});

test('backend: playout/@create and @remove make channels, inputs and outputs, and an output removal drops on and status', async () => {
  const b = await startBackend({
    'channel/playout/main': CHANNEL,
    'channel/media/main': { name: 'Playback', order: 0 },
  });
  try {
    const create = (arg) => b.served.get('playout/@create')(arg);
    const remove = (arg) => b.served.get('playout/@remove')(arg);
    const one = await create({ type: 'input', kind: 'stream', name: 'Stream 1' });
    assert.equal(one.key, 'playout/input/stream-1');
    assert.equal(one.record.order, 0);
    assert.equal(one.record.uri, 'srt://0.0.0.0:9000');
    assert.deepEqual(one.record.audio, { gain: 0, delay: 0 });
    const two = await create({ type: 'input', kind: 'stream', name: 'Stream 2' });
    assert.equal(two.record.order, 1);
    assert.equal(two.record.uri, 'srt://0.0.0.0:9001', 'the next listener gets a free port');
    const mediaInput = await create({ type: 'input', kind: 'media', channel: 'main' });
    assert.equal(mediaInput.record.kind, 'media');
    assert.equal(mediaInput.record.channel, 'main');
    assert.equal(mediaInput.record.name, 'Playback');
    const screenInput = await create({ type: 'input', kind: 'screen', name: 'Desk' });
    assert.equal(screenInput.record.kind, 'screen');
    assert.equal(screenInput.record.display, 0);
    assert.equal(screenInput.record.cursor, true);
    assert.equal(screenInput.record.regionWidth, 0);

    const ch = await create({ type: 'channel', name: 'Channel 1', preset: { width: 1280, height: 720 } });
    assert.equal(ch.key, 'channel/playout/channel-1');
    assert.equal(ch.record.order, 1);
    assert.equal(ch.record.width, 1280);
    assert.equal(ch.record.frameRate, 60);

    const out = await create({ type: 'output', channel: 'main', kind: 'record', name: 'Recording 1' });
    assert.equal(out.key, 'playout/main/output/recording-1');
    assert.equal(out.record.file, 'shared/recordings/recording-1.ts');
    assert.equal(out.record.video.bitrate, 6000);
    await b.request('playout/main/output/recording-1/on', true);
    await until(() => b.kv.stored.has('playout/main/output/recording-1/status'), { what: 'the output status' });

    const goneOut = await remove({ type: 'output', channel: 'main', id: out.id });
    await until(() => !b.kv.stored.has('playout/main/output/recording-1') && !b.kv.stored.has('playout/main/output/recording-1/on') && !b.kv.stored.has('playout/main/output/recording-1/status'), {
      what: 'the output and its derived keys gone',
    });
    assert.equal(goneOut.undo.request, 'playout/@restore');
    const restored = await b.served.get('playout/@restore')(goneOut.undo.data);
    assert.equal(restored.record.name, 'Recording 1');
    assert.equal(b.kv.stored.get('playout/main/output/recording-1').name, 'Recording 1');
    assert.equal(restored.undo.request, 'playout/@remove');
    await remove({ type: 'output', channel: 'main', id: out.id });
    await remove({ type: 'input', id: one.id });
    assert.equal(b.kv.stored.has('playout/input/stream-1'), false);
    await remove({ type: 'channel', id: ch.id });
    assert.equal(b.kv.stored.has('channel/playout/channel-1'), false);
    assert.equal([...b.kv.stored.keys()].some((k) => k.startsWith('playout/channel-1/')), false, 'a removed channel takes its keys along');
    await assert.rejects(create({ type: 'output', channel: 'nope', kind: 'stream', name: 'X' }), (err) => err.code === 'not-found');
    await assert.rejects(remove({ type: 'input', id: 'nope' }), (err) => err.code === 'not-found');
  } finally {
    b.stop();
  }
});

test('backend: undoing a removal brings back what the record held, and is refused when it was used since', async () => {
  const b = await startBackend({ 'channel/playout/main': CHANNEL, 'gst/main/status': GST_STATUS });
  const ask = (name, arg) => b.served.get(`playout/@${name}`)(arg);
  const take = (reply) => b.served.get(reply.undo.request)(reply.undo.data);
  const held = () => Object.fromEntries([...b.kv.stored].filter(([k]) => /^playout\/side\/(output|stinger|master|layer\/5\/(producer|label|volume))/.test(k) && !k.endsWith('/status')));
  try {
    await ask('create', { type: 'channel', name: 'Side' });
    await ask('create', { type: 'output', channel: 'side', kind: 'stream', name: 'Out' });
    await b.write('playout/side/output/out/on', true);
    await b.write('playout/side/layer/5/producer', color('#102030'));
    await b.write('playout/side/layer/5/label', 'Lower third');
    await b.write('playout/side/layer/5/volume', -6);
    await b.write('playout/side/master', -3);
    const before = held();
    assert.equal(Object.keys(before).length, 6, JSON.stringify(before));

    const gone = await ask('remove', { type: 'channel', id: 'side' });
    await settle();
    assert.deepEqual([...b.kv.stored.keys()].filter((k) => k.startsWith('playout/side/')), []);
    const back = await take(gone);
    await settle();
    assert.deepEqual(held(), before);
    assert.ok(b.kv.stored.has('gst/main/consumer/out=side=out'), 'the output runs again');
    assert.equal(b.kv.stored.get('playout/side/layer/5/live')?.producer?.color, '#102030', 'and so does the layer');

    // The redo: refused while somebody uses it, done when it is as the undo left it.
    await ask('create', { type: 'output', channel: 'side', kind: 'record', name: 'New' });
    await assert.rejects(take(back), (err) => err.code === 'busy');
    assert.ok(b.kv.stored.has('channel/playout/side'));
    await ask('remove', { type: 'output', channel: 'side', id: 'new' });
    const again = await take(back);
    await settle();
    assert.equal(b.kv.stored.has('channel/playout/side'), false);
    await take(again);
    await settle();
    assert.deepEqual(held(), before);

    // An output comes back running, as it was.
    const out = await ask('remove', { type: 'output', channel: 'side', id: 'out' });
    await settle();
    assert.equal(b.kv.stored.has('playout/side/output/out/on'), false);
    await take(out);
    assert.equal(b.kv.stored.get('playout/side/output/out/on'), true);

    // A channel just made that somebody uses stays.
    const made = await ask('create', { type: 'channel', name: 'Third' });
    await b.write('playout/third/master', -3);
    await assert.rejects(take(made), (err) => err.code === 'busy');
  } finally {
    b.stop();
  }
});

test('backend: a new input goes again by an undo while only a multiview shows it', async () => {
  const b = await startBackend({ 'channel/playout/main': CHANNEL, 'channel/playout/mv': { ...CHANNEL, name: 'MV', order: 1, multiview: 'auto' } });
  const make = (name) => b.served.get('playout/@create')({ type: 'input', kind: 'color', name });
  const take = (reply) => b.served.get(reply.undo.request)(reply.undo.data);
  try {
    const red = await make('Red');
    assert.equal(red.undo.unused, 'playout/input/red', 'the page asks the other extensions who uses it');
    await until(() => b.kv.stored.get('playout/mv/layer/1/producer')?.input === 'red', { what: 'the input on the multiview' });
    const gone = await take(red);
    assert.equal(b.kv.stored.has('playout/input/red'), false);
    const back = await take(gone);
    await b.write('playout/main/layer/10/producer', { type: 'input', input: 'red' });
    await assert.rejects(take(back), (err) => err.code === 'busy');
    const blue = await make('Blue');
    await b.write('playout/main/layer/11/next', { type: 'input', input: 'blue' });
    await assert.rejects(take(blue), (err) => err.code === 'busy');
  } finally {
    b.stop();
  }
});

test('backend: records are made only once the saved ones are known', async () => {
  const kv = fakeKv();
  const mine = { ...CHANNEL, name: 'Channel 1', width: 1280, height: 720 };
  await kv.put('channel/playout/channel-1', mine);
  // The storage takes a while to answer for the channels: a request sent meanwhile must not find an empty show.
  const watch = kv.watch;
  kv.watch = (pattern, fn) => {
    if (pattern !== 'channel/playout/*') return watch(pattern, fn);
    let off = () => {};
    const ready = settle(80).then(() => (off = watch(pattern, fn)).ready);
    return Object.assign(() => off(), { ready });
  };
  const served = [];
  const starting = startBackend({}, { kv, onServe: (key) => served.push(key) });
  await settle(40);
  assert.equal(served.includes('playout/@create'), false, 'not served before the replay');
  const b = await starting;
  try {
    const made = await b.served.get('playout/@create')({ type: 'channel', name: 'Channel 1' });
    assert.notEqual(made.id, 'channel-1');
    assert.deepEqual(kv.stored.get('channel/playout/channel-1'), mine);
  } finally {
    b.stop();
  }
});

// ── one serial queue, and a command reports a failed write ──

const colorInput = (order) => ({ name: `Color ${order}`, order, kind: 'color', color: '#808080', audio: { gain: 0, delay: 0 } });

test('backend: a command rejects when a layer write fails; the queue keeps serving the next command', async () => {
  const b = await startBackend({ 'channel/playout/main': CHANNEL, 'playout/input/red': colorInput(0), 'playout/input/green': colorInput(1) });
  try {
    const put = b.kv.store;
    let failures = 1;
    b.kv.store = async (key, value, opts) => {
      if (failures > 0 && key === 'playout/multiview/layer/2/transform') {
        failures -= 1;
        throw Object.assign(new Error('bucket unavailable'), { code: 'unavailable' });
      }
      return put(key, value, opts);
    };
    await assert.rejects(
      b.run('multiview', {}),
      (err) => err.code === 'failed' && /bucket unavailable/.test(err.message),
      'the command reports the failed write instead of success',
    );
    assert.equal(failures, 0);
    assert.ok(
      b.events.some((e) => e.code === 'unavailable' && e.address === 'playout/multiview/layer/2/transform'),
      `the failed key is reported as an event (${JSON.stringify(b.events)})`,
    );
    // The machine advanced and left a partial picture: the next command still runs and repairs it.
    await b.run('multiview', {});
    assert.equal(b.kv.stored.get('playout/multiview/layer/2/producer')?.input, 'green');
    assert.equal(b.kv.stored.get('playout/multiview/layer/2/transform')?.x, 0.5, 'the retried cell is in its place');
  } finally {
    b.stop();
  }
});

// ── a hub that does not answer ──

const timedOut = () => Object.assign(new Error('timed out'), { code: 'timeout' });

test('backend: a sync that could not read what the engine holds is made again, with no other change to ask for it', async () => {
  const kv = fakeKv();
  await kv.put('channel/playout/main', CHANNEL);
  const { keys } = kv;
  let answers = false;
  kv.keys = async (pattern) => (pattern.startsWith('gst/') && !answers ? Promise.reject(timedOut()) : keys(pattern));
  const b = await startBackend({}, { kv });
  try {
    assert.equal(kv.stored.has('gst/main/channel/main'), false, 'nothing is written on a guess');
    answers = true;
    await until(() => kv.stored.has('gst/main/channel/main'), { timeout: 5000, what: 'the channel of the next sync' });
  } finally {
    b.stop();
  }
});

test('backend: an input whose channel could not be read is not made, and the answer says why', async () => {
  const b = await startBackend({ 'channel/playout/main': CHANNEL });
  try {
    const { fetch } = b.kv;
    b.kv.fetch = async (key) => (/^channel\/(media|lyrics)\//.test(key) ? Promise.reject(timedOut()) : fetch(key));
    const make = (arg) => b.served.get('playout/@create')({ type: 'input', name: 'Clip', ...arg });
    await assert.rejects(make({ kind: 'media', channel: 'program' }), { code: 'timeout' });
    await assert.rejects(make({ kind: 'page', output: { url: '/n/lyrics/output.html', extension: 'lyrics', channel: 'main' } }), { code: 'timeout' });
    assert.deepEqual([...b.kv.stored.keys()].filter((key) => key.startsWith('playout/input/')), []);
  } finally {
    b.stop();
  }
});
