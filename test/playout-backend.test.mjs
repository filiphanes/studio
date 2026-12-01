/**
 * The playout backend wiring (GSTREAMER.md §2.5, T20–T29): the layer state machine and the derive step on an
 * in-memory KV with the real SDK params/channels/commands pipeline and a fake engine (the KV is the only engine).
 * A take writes the layer's keys, the channel and producer graphs and the mixer groups; a command runs the same
 * machine; the tally records follow; an input runs only while a layer references it or its record says `always`.
 *
 *   node --test test/playout-backend.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createChannels } from '../sdk/node/channels.js';
import { createCommands } from '../sdk/node/commands.js';
import { createParams } from '../sdk/node/params.js';
import { matchSubject } from '../public/subject.js';

const manifest = JSON.parse(fs.readFileSync(new URL('../ext/playout/manifest.json', import.meta.url), 'utf8'));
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

/** A `gst.stinger.analyze` reply (`StingerClipInfo`). */
const stingerInfo = (over = {}) => ({
  width: 1920,
  height: 1080,
  framerateNum: 50,
  framerateDen: 1,
  frames: 15,
  durationMs: 300,
  hasAlpha: true,
  detectedLayout: 'classic',
  coverPeakMs: 100,
  coverPeak: 1,
  matteMidpointMs: null,
  matteStartMs: null,
  matteEndMs: null,
  analysisMs: 1,
  ...over,
});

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
    for (const w of watchers) if (matchSubject(w.pattern, key)) queueMicrotask(() => w.fn(key, value, { operation: value === undefined ? 'DEL' : 'PUT', revision, updated: revision, initial: false }));
  };
  const put = async (key, value, { expect } = {}) => {
    if (expect === 0 && store.has(key)) throw new Error('key exists');
    if (expect != null && expect !== 0 && (revs.get(key) ?? 0) !== expect) throw new Error('revision mismatch');
    store.set(key, structuredClone(value));
    const revision = ++rev;
    revs.set(key, revision);
    deliver(key, structuredClone(value), revision);
    return { ok: true, revision };
  };
  return {
    store,
    put,
    set: (key, value) => put(key, value),
    async delete(key) {
      store.delete(key);
      const revision = ++rev;
      deliver(key, undefined, revision);
      return { ok: true };
    },
    get: async (key) => structuredClone(store.get(key)),
    keys: async (pattern) => [...store.keys()].filter((k) => matchSubject(pattern, k)),
    watch(pattern, fn) {
      const w = { pattern, fn };
      const initial = [...store].filter(([k]) => matchSubject(pattern, k)).map(([k, v]) => [k, structuredClone(v), revs.get(k)]);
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

async function startBackend(seed = {}, { filesDir = '/tmp/studio-files', kv: existing } = {}) {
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
  const params = createParams({ id: 'playout', kv, events: ev, properties: manifest.properties, warn: () => {} });
  const channels = createChannels({ id: 'playout', kv, params, properties: manifest.properties, events: ev, warn: () => {} });
  const served = new Map();
  const handlers = new Map(); // request subjects a test answers (`gst.stinger.analyze`)
  const published = [];
  const subscriptions = new Map();
  const bus = {
    now: () => Date.now(),
    publish: (subject, data) => published.push({ subject, data }),
    request: async (subject, payload) => {
      const fn = handlers.get(subject);
      if (!fn) throw Object.assign(new Error(`no responders for "${subject}"`), { code: 503 });
      return fn(payload);
    },
    subscribe(subject, fn) {
      subscriptions.set(subject, fn);
      return () => subscriptions.delete(subject);
    },
    serve(subject, fn) {
      served.set(subject, fn);
      const stop = () => served.delete(subject);
      stop.ready = Promise.resolve();
      return stop;
    },
  };
  const commands = createCommands({ id: 'playout', version: '0.1.0' }, bus, manifest);
  const ctx = { config: manifest.config, env: { STUDIO_FILES_DIR: filesDir, STUDIO_HTTP_URL: 'http://127.0.0.1:8080' }, bus, kv, params, channels, commands, events: ev, log: () => {}, warn: () => {} };
  const { activate } = await import('../ext/playout/backend.js');
  const stop = await activate(ctx);
  await params.start();
  await settle();
  return {
    kv,
    params,
    events,
    served,
    handlers,
    published,
    subscriptions,
    filesDir,
    async write(key, value) {
      await kv.put(key, value);
      await settle();
    },
    async run(command, arg) {
      const fn = served.get(`command.playout.${command}`);
      assert.ok(fn, `command.playout.${command} is served`);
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

test('backend: a producer on a layer writes the channel graph, the producer graph and the pad groups', async () => {
  const b = await startBackend({ 'channel.playout.main': CHANNEL });
  try {
    await b.write('playout.main.layer.10.producer', color('#102030'));
    const store = b.kv.store;
    assert.ok(store.has('gst.channel.main'), 'the channel graph exists');
    const ch = store.get('gst.channel.main');
    assert.equal(ch.owner, 'playout');
    assert.equal(ch.layers.length, 1);
    // The first take puts the picture on the mixer's back side and swaps: graph side b carries identity `a`
    // (the side assignment, not the graph, is what a take swaps).
    assert.deepEqual(ch.layers[0].b, { source: 'color=#102030', audio: false });
    assert.deepEqual(store.get('gst.channel.main.prop.mix.sink_21.identity').values, { layer: 10, side: 'a' });
    assert.equal(store.get('gst.channel.main.prop.mix.sink_21.transform').values.width, 1);
    // A colour has no graph of its own: it lives in the channel graph.
    assert.equal(store.has('gst.producer.ly=main=10=a'), false);
    // The layer live record names the picture.
    const live = store.get('playout.main.layer.10.live');
    assert.deepEqual(live.producer, color('#102030'));
    assert.equal(live.visible, true);
  } finally {
    b.stop();
  }
});

test('backend: a restart rebuilds the picture on the side it was on', async () => {
  const first = await startBackend({ 'channel.playout.main': CHANNEL });
  let second = null;
  let stopped = false;
  try {
    await first.write('playout.main.layer.10.producer', color('#102030'));
    assert.equal(first.kv.store.get('playout.main.layer.10.live').front, 'b');
    assert.deepEqual(first.kv.store.get('gst.channel.main').layers[0].b, { source: 'color=#102030', audio: false });
    first.stop();
    stopped = true;
    second = await startBackend({}, { kv: first.kv });
    await until(() => second.kv.store.get('playout.main.layer.10.live')?.front === 'b', { what: 'the restored picture side' });
    assert.equal(second.kv.store.get('playout.main.layer.10.live').front, 'b');
    assert.deepEqual(second.kv.store.get('gst.channel.main').layers[0].b, { source: 'color=#102030', audio: false }, 'the picture stays on side b');
    assert.equal(second.kv.store.has('gst.channel.main.prop.mix.sink_20.identity'), false, 'nothing is moved to side a');
    assert.deepEqual(second.kv.store.get('gst.channel.main.prop.mix.sink_21.identity').values, { layer: 10, side: 'a' });
  } finally {
    if (second) second.stop();
    else if (!stopped) first.stop();
  }
});

test('backend: cut takes a staged next and swaps the side; play/cut commands run the machine', async () => {
  const b = await startBackend({ 'channel.playout.main': CHANNEL });
  try {
    await b.write('playout.main.layer.10.producer', color('#101010'));
    await b.write('playout.main.layer.10.next', media('media/clip.mp4'));
    // The media producer is preloaded paused on the free side (a, since the first take left the picture on b).
    const sideA = b.kv.store.get('gst.producer.ly=main=10=a');
    assert.ok(sideA, 'the next side graph exists');
    assert.match(sideA.pipeline, /clip\.mp4/);
    // The engine reports the side's graph preloaded; `cut` then takes at once.
    await b.write('gst.producer.ly=main=10=a.status', { state: 'paused', since: Date.now(), duration: 10 });
    await b.run('cut', { channel: 'main', layer: 10 });
    assert.deepEqual(b.kv.store.get('playout.main.layer.10.producer'), media('media/clip.mp4'));
    assert.equal(b.kv.store.get('playout.main.layer.10.next'), null);
    const live = b.kv.store.get('playout.main.layer.10.live');
    assert.deepEqual(live.producer, media('media/clip.mp4'));
    assert.equal(live.transition, null);
    // The front flipped to a (the media's side); the identity group follows.
    assert.equal(b.kv.store.get('gst.channel.main.prop.mix.sink_20.identity').values.side, 'a');
    assert.equal(b.kv.store.has('gst.channel.main.prop.mix.sink_21.identity'), false);
  } finally {
    b.stop();
  }
});

test('backend: an unreferenced input has no graph; a referenced or always input does', async () => {
  const b = await startBackend({ 'channel.playout.main': CHANNEL });
  try {
    await b.write('playout.input.cam1', { name: 'Cam 1', order: 0, kind: 'srt', audio: { gain: 0, delay: 0 }, uri: 'srt://127.0.0.1:9000' });
    assert.equal(b.kv.store.has('gst.producer.in=cam1'), false, 'nobody references cam1');
    await b.write('playout.input.always1', { name: 'Always', order: 1, kind: 'srt', always: true, uri: 'srt://127.0.0.1:9001' });
    assert.ok(b.kv.store.has('gst.producer.in=always1'), 'always runs');
    await b.write('playout.main.layer.10.producer', { type: 'input', input: 'cam1' });
    assert.ok(b.kv.store.has('gst.producer.in=cam1'), 'the layer references cam1');
    // Removing the producer and the reference stops the graph; the status record goes with it.
    await b.write('playout.main.layer.10.producer', null);
    assert.equal(b.kv.store.has('gst.producer.in=cam1'), false);
  } finally {
    b.stop();
  }
});

test('backend: layer and master gains reach the volume elements as linear values', async () => {
  const b = await startBackend({ 'channel.playout.main': CHANNEL });
  try {
    await b.write('playout.main.master', -3);
    const master = b.kv.store.get('gst.channel.main.prop.master.audio');
    assert.ok(Math.abs(master.values.volume - 10 ** (-3 / 20)) < 1e-9);
    // A colour has no audio, so its take writes no volume group.
    await b.write('playout.main.layer.10.producer', color('#202020'));
    assert.equal(b.kv.store.has('gst.channel.main.prop.vol_10_b.audio'), false);
    await b.write('playout.main.layer.10.next', media('media/clip.mp4'));
    // The preloaded next is silent until the take starts: the back-side volume is 0.
    const preloaded = b.kv.store.get('gst.channel.main.prop.vol_10_a.audio');
    assert.equal(preloaded.values.volume, 0);
    await b.write('playout.main.layer.10.volume', -6);
    assert.equal(b.kv.store.get('gst.channel.main.prop.vol_10_a.audio').values.volume, 0);
    // A timed take crossfades the incoming audio up with the transition.
    await b.write('playout.main.layer.10.transition', { style: 'mix', duration: 500, easing: 'linear' });
    await b.write('gst.producer.ly=main=10=a.status', { state: 'paused', since: Date.now(), duration: 10 });
    await b.run('play', { channel: 'main', layer: 10 });
    const run = b.kv.store.get('gst.channel.main.prop.vol_10_a.audio');
    assert.ok(run?.tween, 'the incoming side tweens up');
    assert.equal(run.values.volume, 10 ** (-6 / 20));
    assert.equal(run.tween.from.volume, 0);
    assert.equal(run.tween.duration, 500);
  } finally {
    b.stop();
  }
});

test('backend: with strom-dsp the strip and master processor records become element prop groups', async () => {
  const status = {
    version: '0.1.0',
    gstreamer: '1.28.9',
    gpu: { backend: 'gl', adapter: 'Apple M', software: false },
    browser: null,
    elements: { 'stromdsp-gate': true, 'stromdsp-compressor': true, 'stromdsp-equalizer': true, 'stromdsp-broadcastprocessor': true, 'stromdsp-meter': true },
    encoders: { video: [], audio: [] },
  };
  const b = await startBackend({ 'channel.playout.main': CHANNEL, 'gst.status': status });
  try {
    await b.write('playout.main.layer.10.producer', media('media/clip.mp4'));
    await b.write('playout.main.layer.10.gate', { enabled: true, mode: 'expander', openThreshold: -30, closeThreshold: -40, attack: 5, hold: 50, release: 150, reduction: -12, ratio: 2 });
    const gate = b.kv.store.get('gst.channel.main.prop.gate_10_b.gate');
    assert.equal(gate.values.enabled, true);
    assert.equal(gate.values.mode, 'expander');
    assert.equal(gate.values['open-threshold'], -30);
    await b.write('playout.main.layer.10.comp', { enabled: true, threshold: -18, ratio: 4, attack: 10, release: 100, makeupGain: 6, knee: 0 });
    const comp = b.kv.store.get('gst.channel.main.prop.comp_10_b.comp');
    assert.ok(Math.abs(comp.values.threshold - 10 ** (-18 / 20)) < 1e-12, 'threshold is linear in the element');
    assert.ok(Math.abs(comp.values['makeup-gain'] - 10 ** (6 / 20)) < 1e-12);
    const partial = { enabled: true, bands: [{ enabled: true, type: 'peaking', frequency: 2000, gain: 3, q: 1 }, { enabled: false, type: 'off', frequency: 100, gain: 0, q: 1 }, { enabled: false, type: 'off', frequency: 500, gain: 0, q: 1 }, { enabled: false, type: 'off', frequency: 8000, gain: 0, q: 1 }] };
    await b.write('playout.main.layer.10.eq', partial);
    const eq = b.kv.store.get('gst.channel.main.prop.eq_10_b.eq');
    assert.equal(eq.values['num-bands'], undefined, 'READY-only num-bands is set at construction, not in the live group');
    assert.equal(eq.values['band0-type'], 7);
    assert.equal(eq.values['band1-type'], 0);
    await b.write('playout.main.masterProcessor', { enabled: true, preset: 'speech', inputGain: -2 });
    const mfx = b.kv.store.get('gst.channel.main.prop.mfx.audio');
    assert.equal(mfx.values.enabled, true);
    assert.equal(mfx.values.preset, 'speech');
    assert.equal(mfx.values['latency-mode'], undefined, 'READY-only latency-mode is set at construction');
    assert.equal(mfx.values['num-bands'], undefined);
  } finally {
    b.stop();
  }
});

test('backend: tally records follow the visible input layers', async () => {
  const b = await startBackend({ 'channel.playout.main': CHANNEL });
  try {
    await b.write('playout.input.cam1', { name: 'Cam 1', order: 0, kind: 'rtsp', always: true, uri: 'rtsp://127.0.0.1:554/x' });
    await b.write('playout.main.layer.10.producer', { type: 'input', input: 'cam1' });
    assert.deepEqual(b.kv.store.get('playout.main.live'), { layers: [10], onAir: ['cam1'], next: [] });
    assert.deepEqual(b.kv.store.get('playout.input.cam1.tally'), { program: ['main'], preview: [] });
    await b.write('playout.main.layer.10.on', false);
    assert.deepEqual(b.kv.store.get('playout.main.live'), { layers: [], onAir: [], next: [] });
    assert.equal(b.kv.store.has('playout.input.cam1.tally'), false);
  } finally {
    b.stop();
  }
});

test('backend: a route reads a whole channel or one layer; a cycle or a range is refused and restored', async () => {
  const b = await startBackend({ 'channel.playout.main': CHANNEL, 'channel.playout.pip': { ...CHANNEL, name: 'PiP', order: 1, tally: false } });
  try {
    await b.write('playout.pip.layer.1.producer', color('#ff0000'));
    await b.write('playout.pip.layer.2.producer', color('#0000ff'));
    await b.write('playout.main.layer.10.producer', { type: 'route', channel: 'pip' });
    let ch = b.kv.store.get('gst.channel.main');
    assert.equal(ch.layers.find((l) => l.layer === 10)?.b?.source, 'ch=pip', 'a whole-channel route reads ch=pip');
    assert.equal([...b.kv.store.keys()].some((k) => k.startsWith('gst.channel.sub=')), false, 'no sub-mix is built');

    await b.write('playout.main.layer.11.producer', { type: 'route', channel: 'pip', layer: 2 });
    ch = b.kv.store.get('gst.channel.main');
    assert.equal(ch.layers.find((l) => l.layer === 11)?.b?.source, 'prod=ly=pip=2=b', 'a layer route reads the pip layer’s front side');

    b.events.length = 0;
    await b.write('playout.pip.layer.1.producer', { type: 'route', channel: 'main', layer: 10 });
    assert.ok(b.events.some((e) => e.code === 'cycle'), `a cycle event (${JSON.stringify(b.events)})`);
    assert.deepEqual(b.kv.store.get('playout.pip.layer.1.producer'), color('#ff0000'), 'the refused write is restored');
    assert.equal(b.kv.store.get('gst.channel.pip').layers.find((l) => l.layer === 1)?.b?.source, 'color=#ff0000', 'pip still shows its colour, not main');

    b.events.length = 0;
    await b.write('playout.main.layer.10.producer', { type: 'route', channel: 'main' });
    assert.ok(b.events.some((e) => e.code === 'cycle'), 'a direct route to its own channel is refused');
    assert.deepEqual(b.kv.store.get('playout.main.layer.10.producer'), { type: 'route', channel: 'pip' });

    b.events.length = 0;
    await b.write('playout.main.layer.20.producer', { type: 'route', channel: 'main' });
    assert.ok(b.events.some((e) => e.code === 'cycle'), 'a new layer routing its own channel is refused too');
    assert.equal(b.kv.store.has('playout.main.layer.20.producer'), false, 'the refused new key is restored to absent');

    b.events.length = 0;
    await b.write('playout.main.layer.12.producer', { type: 'route', channel: 'pip', layers: [1, 2] });
    assert.ok(b.events.some((e) => e.code === 'invalid'), 'a route with the removed "layers" range is refused');
    assert.equal(b.kv.store.has('playout.main.layer.12.producer'), false);
  } finally {
    b.stop();
  }
});

// ── ST09: stinger playback ──

test('backend: a stinger plays on layer 2000 and the program takes beneath it at the cut point', async () => {
  const dir = await stingerFiles();
  const b = await startBackend({ 'channel.playout.main': CHANNEL }, { filesDir: dir });
  let calls = 0;
  b.handlers.set('gst.stinger.analyze', (req) => {
    calls += 1;
    assert.equal(req.file, 'stingers/classic.mov');
    return stingerInfo({ durationMs: 2000, coverPeakMs: 1000, frames: 100 });
  });
  try {
    await b.write('playout.main.stinger', { file: 'stingers/classic.mov', layout: 'auto', mix: 0, beneath: { type: 'color', color: '#00ff00' } });
    // The record write analyzes in the background; the take still waits for the same (or the finished) request.
    const started = b.run('stinger', { channel: 'main' });
    // The clip is a media producer on the empty stinger layer: its take preloads on the back side (front a).
    await until(() => b.kv.store.has('gst.producer.ly=main=2000=b'), { what: 'the stinger producer graph' });
    await b.write('gst.producer.ly=main=2000=b.status', { state: 'paused', since: Date.now(), duration: 0.3 });
    const result = await started;
    assert.equal(result.channel, 'main');
    assert.equal(result.state, 'started');
    assert.equal(result.cutPoint, 1000);
    assert.equal(result.durationMs, 2000);
    assert.ok(Number.isFinite(result.startedAt));
    assert.deepEqual(b.kv.store.get('playout.main.layer.2000.producer'), {
      type: 'media',
      file: 'stingers/classic.mov',
      transition: { style: 'cut', duration: 0, easing: 'linear' },
    });
    assert.ok(Number.isFinite(b.kv.store.get('playout.main.layer.2000.live').startedAt));
    // The named beneath is staged as the program layer's next (and preloaded) while the clip plays.
    assert.deepEqual(b.kv.store.get('playout.main.layer.10.next'), { type: 'color', color: '#00ff00' });
    // At the cut point the program takes it; at the clip's duration the clip is cleared and the take is reported.
    await until(() => b.kv.store.get('playout.main.layer.10.producer')?.color === '#00ff00', { timeout: 5000, what: 'the program take beneath the stinger' });
    await until(() => !b.kv.store.has('playout.main.layer.2000.producer') && !b.kv.store.has('playout.main.layer.2000.live'), { timeout: 5000, what: 'the stinger layer cleared' });
    await until(() => b.events.some((e) => e.name === 'stinger' && e.data?.state === 'played'), { what: 'event.playout.stinger played' });
    assert.equal(calls, 1, 'the background analysis warmed the cache and the take reused it');

    // A second take of the same record uses the cached analysis, not another decode.
    const again = b.run('stinger', { channel: 'main' });
    await settle(80);
    assert.equal((await again).state, 'started');
    await until(() => b.events.filter((e) => e.name === 'stinger' && e.data?.state === 'played').length === 2, { what: 'the second played event' });
    assert.equal(calls, 1, 'no re-analysis on every take');
  } finally {
    b.stop();
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('backend: an analysis failure is a command error and a failed event, never a black program', async () => {
  const dir = await stingerFiles();
  const b = await startBackend({ 'channel.playout.main': CHANNEL }, { filesDir: dir });
  b.handlers.set('gst.stinger.analyze', () => {
    throw Object.assign(new Error('no such file: stingers/classic.mov'), { code: 404 });
  });
  try {
    await b.write('playout.main.stinger', { file: 'stingers/classic.mov', beneath: { type: 'color', color: '#00ff00' } });
    await assert.rejects(b.run('stinger', { channel: 'main' }), (err) => err.code === 404 && /no such file/.test(err.message));
    assert.equal(b.kv.store.has('playout.main.layer.2000.producer'), false, 'nothing was put on the stinger layer');
    assert.equal(b.kv.store.has('playout.main.layer.2000.live'), false);
    assert.equal(b.kv.store.has('playout.main.layer.10.producer'), false, 'the program did not change');
    assert.ok(b.events.some((e) => e.name === 'stinger' && e.level === 'error' && e.data?.state === 'failed'), JSON.stringify(b.events));
  } finally {
    b.stop();
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('backend: stop on the stinger layer cancels the pending cut and clears the clip', async () => {
  const dir = await stingerFiles();
  const b = await startBackend({ 'channel.playout.main': CHANNEL }, { filesDir: dir });
  b.handlers.set('gst.stinger.analyze', () => stingerInfo({ durationMs: 1000, coverPeakMs: 500, frames: 50 }));
  try {
    await b.write('playout.main.stinger', { file: 'stingers/classic.mov', beneath: { type: 'color', color: '#00ff00' } });
    const started = b.run('stinger', { channel: 'main' });
    await until(() => b.kv.store.has('gst.producer.ly=main=2000=b'), { what: 'the stinger producer graph' });
    await b.write('gst.producer.ly=main=2000=b.status', { state: 'paused', since: Date.now(), duration: 1 });
    await started;
    await b.run('stop', { channel: 'main', layer: 2000 });
    await until(() => !b.kv.store.has('playout.main.layer.2000.producer') && !b.kv.store.has('playout.main.layer.2000.live'), { what: 'the cancelled stinger cleared' });
    assert.equal(b.kv.store.has('playout.main.layer.10.producer'), false, 'the cut never happened');
    assert.ok(b.events.some((e) => e.name === 'stinger' && e.data?.state === 'cancelled'), JSON.stringify(b.events));
  } finally {
    b.stop();
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('backend: a client take on the program layer wins over the stinger and clears its clip', async () => {
  const dir = await stingerFiles();
  const b = await startBackend({ 'channel.playout.main': CHANNEL }, { filesDir: dir });
  b.handlers.set('gst.stinger.analyze', () => stingerInfo({ durationMs: 1000, coverPeakMs: 500, frames: 50 }));
  try {
    await b.write('playout.main.stinger', { file: 'stingers/classic.mov', beneath: { type: 'color', color: '#00ff00' } });
    const started = b.run('stinger', { channel: 'main' });
    await until(() => b.kv.store.has('gst.producer.ly=main=2000=b'), { what: 'the stinger producer graph' });
    await b.write('gst.producer.ly=main=2000=b.status', { state: 'paused', since: Date.now(), duration: 1 });
    await started;
    await b.write('playout.main.layer.10.producer', { type: 'color', color: '#0000ff' });
    await until(() => !b.kv.store.has('playout.main.layer.2000.producer'), { what: 'the stinger layer cleared' });
    assert.deepEqual(b.kv.store.get('playout.main.layer.10.producer'), { type: 'color', color: '#0000ff' }, 'the operator take is the program');
    assert.ok(b.events.some((e) => e.name === 'stinger' && e.data?.state === 'cancelled'), JSON.stringify(b.events));
  } finally {
    b.stop();
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('backend: the stinger layer (2000 and above) is reserved for the command', async () => {
  const b = await startBackend({ 'channel.playout.main': CHANNEL });
  try {
    await b.write('playout.main.layer.2000.producer', { type: 'color', color: '#ffffff' });
    await b.write('playout.main.layer.2001.producer', { type: 'color', color: '#ffffff' });
    assert.equal(b.kv.store.has('playout.main.layer.2000.producer'), false);
    assert.equal(b.kv.store.has('playout.main.layer.2001.producer'), false);
    assert.ok(b.events.some((e) => e.address === 'playout.main.layer.2000.producer' && e.code === 'reserved'), JSON.stringify(b.events));
    assert.ok(b.events.some((e) => e.address === 'playout.main.layer.2001.producer' && e.code === 'reserved'), JSON.stringify(b.events));
  } finally {
    b.stop();
  }
});

test('backend: a stinger without beneath takes the program layer next as it stood', async () => {
  const dir = await stingerFiles();
  const b = await startBackend({ 'channel.playout.main': CHANNEL, 'playout.main.layer.10.next': { type: 'color', color: '#8844cc' } }, { filesDir: dir });
  b.handlers.set('gst.stinger.analyze', () => stingerInfo({ durationMs: 500, coverPeakMs: 200, frames: 25 }));
  try {
    await b.write('playout.main.stinger', { file: 'stingers/classic.mov', layout: 'auto', mix: 0, beneath: null });
    const started = b.run('stinger'); // no argument: the first channel by order
    await until(() => b.kv.store.has('gst.producer.ly=main=2000=b'), { what: 'the stinger producer graph' });
    await b.write('gst.producer.ly=main=2000=b.status', { state: 'paused', since: Date.now(), duration: 0.5 });
    await started;
    // The record names no producer, so the staged next is untouched until the cut takes it.
    assert.deepEqual(b.kv.store.get('playout.main.layer.10.next'), { type: 'color', color: '#8844cc' });
    await until(() => b.kv.store.get('playout.main.layer.10.producer')?.color === '#8844cc', { what: 'the next taken beneath' });
    await until(() => !b.kv.store.has('playout.main.layer.2000.producer'), { what: 'the stinger cleared' });
    assert.equal(b.kv.store.get('playout.main.layer.10.next'), null, 'a take of next consumes it');
  } finally {
    b.stop();
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});
