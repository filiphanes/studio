/**
 * WHEP on the playout side: the target parser, the `playout=wr=<target>` graph,
 * the session table (graph lifetime after the last viewer), the `/playout/whep` routes and the derive
 * step leaving the `wr` graphs alone. No I/O: a fake KV, fake bus and manual timers.
 *
 *   node test/run.mjs ext/playout/test/playout-whep.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createDerive } from '../server/derive.js';
import { GraphError } from '../server/templates.js';
import { matchKey } from '@studio/keyexpr';
import { handle } from '@studio/node/ext-http';
import { createWhep, parseTarget, resolveTarget, sdpOf, videoPt, wrGraph, wrGraphId, wrGraphKey, whepRoutes } from '../server/whep.js';
import { WhepClient } from '../whep-client.js';
import { until, wait } from '../../../test/helpers/browser-harness.mjs';


const SDP = 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=rtpmap:102 H264/90000\r\n';
const SDP_96 = 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\n';
const STATUS = { elements: { x264enc: true, opusenc: true }, gpu: { backend: 'metal', software: false } };
const CHANNEL = { name: 'Program', width: 1920, height: 1080, frameRate: 50 };
const tick = () => new Promise((resolve) => setImmediate(resolve));


function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function manualTimers() {
  const items = new Map();
  let next = 0;
  return {
    schedule(fn, ms) {
      const id = ++next;
      items.set(id, { fn, ms });
      return id;
    },
    cancel(id) {
      items.delete(id);
    },
    /** Runs every pending timer once, oldest first. */
    run() {
      const pending = [...items.entries()];
      items.clear();
      for (const [, item] of pending) item.fn();
    },
    pending: () => items.size,
    delays: () => [...items.values()].map((item) => item.ms),
  };
}

/** The dependencies `createWhep` takes, recorded, over a fake graph key set. */
function harness({ engine = null, inputs = {}, requestInput = null, waitForGraph = async () => true, put = null, deleteKey = null } = {}) {
  const timers = manualTimers();
  const puts = [];
  const deletes = [];
  const requests = [];
  const inputRequests = [];
  const store = new Map();
  const answer = (payload) => (payload.sdp.includes('audio') ? { session: `s${requests.length}`, sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\n' } : { session: `s${requests.length}`, sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\n' });
  const whep = createWhep({
    put: async (key, value) => {
      puts.push({ key, value });
      if (put) await put(key, value);
      store.set(key, value);
    },
    deleteKey: async (key) => {
      deletes.push(key);
      if (deleteKey) await deleteKey(key);
      store.delete(key);
    },
    request: async (key, payload) => {
      requests.push({ key, payload });
      if (engine) return engine(key, payload);
      return answer(payload);
    },
    waitForGraph,
    status: () => STATUS,
    state: () => ({ channel: (id) => (id === 'main' ? CHANNEL : undefined), layer: () => undefined, input: (id) => inputs[id] }),
    requestInput: async (id) => {
      inputRequests.push(id);
      if (requestInput) await requestInput(id);
    },
    schedule: timers.schedule,
    cancel: timers.cancel,
    removeDelayMs: 10_000,
  });
  return { whep, timers, puts, deletes, requests, inputRequests, store };
}

test('a direct input viewer starts the input before the wr graph reads it', async () => {
  const order = [];
  const { whep, inputRequests, timers } = harness({
    inputs: { cam1: { name: 'Camera 1' } },
    requestInput: async () => order.push('input'),
    engine: async (key) => {
      order.push(key);
      return { session: 's1', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\n' };
    },
  });
  await whep.open('input/cam1', SDP);
  assert.deepEqual(inputRequests, ['cam1']);
  assert.deepEqual(order, ['input', 'gst/@webrtc/offer'], 'the input is brought up before the offer');
  assert.deepEqual([...whep.activeInputs()], ['cam1'], 'the input graph is a reference while the viewer is attached');
  // An unknown input is 404 and is never requested.
  await assert.rejects(whep.open('input/nope', SDP), (err) => err.status === 404);
  assert.deepEqual(inputRequests, ['cam1']);
  // Closing the last session releases the reference after the graph grace period.
  await whep.close('s1');
  assert.deepEqual([...whep.activeInputs()], ['cam1'], 'the graph grace keeps the input up for a reconnect');
  timers.run();
  assert.deepEqual([...whep.activeInputs()], [], 'the input is released when its WHEP graph goes');
});

test('concurrent input viewers are reference counted while their graphs are opened', async () => {
  const gates = [];
  const h = harness({
    inputs: { cam1: { name: 'Camera 1' } },
    requestInput: () => {
      const gate = deferred();
      gates.push(gate);
      return gate.promise;
    },
  });
  const first = h.whep.open('input/cam1', SDP);
  const second = h.whep.open('input/cam1', SDP);
  await until(() => gates.length === 2);

  gates[0].resolve();
  await first;
  assert.deepEqual([...h.whep.activeInputs()], ['cam1'], 'the second viewer still holds its pending reference');

  gates[1].resolve();
  await second;
  assert.deepEqual([...h.whep.activeInputs()], ['cam1'], 'the graph holds the input after both pending references are gone');
});

test('closeAll while an input viewer waits for its stream releases the reference and creates no graph', async () => {
  const startingInput = deferred();
  const h = harness({
    inputs: { cam1: { name: 'Camera 1' } },
    requestInput: () => startingInput.promise,
  });
  const opening = h.whep.open('input/cam1', SDP);
  await until(() => h.inputRequests.length === 1);
  assert.deepEqual([...h.whep.activeInputs()], ['cam1'], 'the pending viewer is a reference');

  assert.equal(await h.whep.closeAll(), 0);
  assert.deepEqual([...h.whep.activeInputs()], [], 'closeAll drops pending references');
  startingInput.resolve();
  await assert.rejects(opening, (err) => err.status === 503);

  assert.deepEqual(h.puts, [], 'no graph followed the input request');
  assert.deepEqual([...h.whep.activeInputs()], []);
});

test('closeAll prevents a graph that was still waiting on the engine and removes its key', async () => {
  const engine = deferred();
  const h = harness({ waitForGraph: () => engine.promise });
  const opening = h.whep.open('main', SDP);
  await until(() => h.puts.length === 1);

  assert.equal(await h.whep.closeAll(), 0);
  assert.equal(h.whep.graphs.size, 0, 'nothing entered the graph table');
  engine.resolve();
  await assert.rejects(opening, (err) => err.status === 503 && /closing/.test(err.message));

  assert.equal(h.whep.graphs.size, 0);
  assert.deepEqual([...h.whep.sessions.keys()], []);
  assert.deepEqual(h.deletes, ['gst/consumer/wr=main'], 'the late graph key was removed by its own open');
  assert.equal(h.requests.filter((r) => r.key === 'gst/@webrtc/offer').length, 0, 'no offer followed');
});

test('closeAll removes a graph key written by an open that was still in the KV write', async () => {
  const writing = deferred();
  const h = harness({ put: () => writing.promise });
  const opening = h.whep.open('main', SDP);
  await until(() => h.puts.length === 1);

  assert.equal(await h.whep.closeAll(), 0);
  writing.resolve();
  await assert.rejects(opening, (err) => err.status === 503);

  assert.deepEqual(h.deletes, ['gst/consumer/wr=main']);
  assert.equal(h.whep.graphs.size, 0);
});

test('closeAll releases a session the engine made for an offer that was in flight', async () => {
  const answering = deferred();
  const h = harness({
    engine: async (key, payload) => {
      if (key === 'gst/@webrtc/offer') return answering.promise;
      return {};
    },
  });
  const opening = h.whep.open('main', SDP);
  await until(() => h.requests.some((r) => r.key === 'gst/@webrtc/offer'));
  assert.equal(h.whep.graphs.size, 1);

  assert.equal(await h.whep.closeAll(), 0);
  answering.resolve({ session: 'late', sdp: 'v=0\r\n' });
  await assert.rejects(opening, (err) => err.status === 503 && /closing/.test(err.message));

  assert.equal(h.whep.sessions.has('late'), false, 'the late session never entered the table');
  assert.ok(h.requests.some((r) => r.key === 'gst/@webrtc/close' && r.payload.session === 'late'), 'and was closed on the engine');
  assert.equal(h.whep.graphs.size, 0);
  assert.deepEqual(h.deletes, ['gst/consumer/wr=main']);
});

test('targets parse as the four forms with the interface id rules', () => {
  assert.deepEqual(parseTarget('main'), { kind: 'channel', channel: 'main', path: 'main' });
  assert.deepEqual(parseTarget('/main/10'), { kind: 'layer', channel: 'main', layer: 10, next: false, path: 'main/10' });
  assert.deepEqual(parseTarget('main/10/next/'), { kind: 'layer', channel: 'main', layer: 10, next: true, path: 'main/10/next' });
  assert.deepEqual(parseTarget('input/cam1'), { kind: 'input', input: 'cam1', path: 'input/cam1' });
  // ID_RE is case-insensitive: a channel id or a display name may be capitalized, and input ids too.
  assert.deepEqual(parseTarget('Main'), { kind: 'channel', channel: 'Main', path: 'Main' });
  assert.deepEqual(parseTarget('Main/10'), { kind: 'layer', channel: 'Main', layer: 10, next: false, path: 'Main/10' });
  assert.deepEqual(parseTarget('input/Cam1'), { kind: 'input', input: 'Cam1', path: 'input/Cam1' });
  for (const bad of ['', '/', 'main/0', 'main/01', 'main/10/prev', 'input', 'input/cam/1', 'main/1234567890', 'x'.repeat(65), 'main/10/next/x', 'a/b/c/d']) {
    assert.equal(parseTarget(bad), null, `${JSON.stringify(bad)} is not a target`);
  }
  const target = parseTarget('main/10/next');
  assert.equal(wrGraphId(target), 'wr=main_10_next');
  assert.equal(wrGraphKey(target), 'gst/consumer/wr=main_10_next');
  assert.equal(wrGraphId(parseTarget('Main/10')), 'wr=Main_10');
});

test('a layer target follows the front side, and next the back side', () => {
  const state = {
    channel: () => undefined,
    input: () => undefined,
    layer: () => ({
      front: 'b',
      sides: {
        a: { producer: { type: 'media', file: 'clip.mp4' } },
        b: { producer: { type: 'page', url: 'overlay.html' } },
      },
    }),
  };
  const current = resolveTarget(parseTarget('main/10'), state);
  assert.deepEqual(current, { video: 'ly=main=10=b=v', audio: 'ly=main=10=b=a' }, 'the page is the front side');
  const next = resolveTarget(parseTarget('main/10/next'), state);
  assert.deepEqual(next, { video: 'ly=main=10=a=v', audio: 'ly=main=10=a=a' });
  const color = resolveTarget(parseTarget('main/11'), {
    ...state,
    layer: () => ({ front: 'a', sides: { a: { producer: { type: 'color', color: '#ff0000' } } } }),
  });
  assert.equal(color, null, 'a color has no graph of its own');
});

test('channel and input targets use the names playout already publishes', () => {
  const state = { channel: () => CHANNEL, input: (id) => (id === 'cam1' ? { kind: 'stream' } : undefined), layer: () => undefined };
  assert.deepEqual(resolveTarget(parseTarget('main'), state), { video: 'ch=main=v', audio: 'ch=main=a' });
  assert.deepEqual(resolveTarget(parseTarget('input/cam1'), state), { video: 'in=cam1=v', audio: 'in=cam1=a' });
  assert.equal(resolveTarget(parseTarget('input/nope'), state), null);
});

test('a channel target may name the channel by its display name', () => {
  const mixer = { front: 'a', sides: { a: { producer: { type: 'input', input: 'cam1' } } } };
  const state = {
    channelId: (key) => (key === 'main' ? 'channel-1' : key),
    channel: (id) => (id === 'channel-1' ? CHANNEL : undefined),
    layer: (id, n) => (id === 'channel-1' && n === 10 ? mixer : undefined),
    input: () => undefined,
  };
  // `view.html?channel=main` resolves "Main" (id channel-1) to the canonical producer names.
  assert.deepEqual(resolveTarget(parseTarget('main'), state), { video: 'ch=channel-1=v', audio: 'ch=channel-1=a' });
  assert.deepEqual(resolveTarget(parseTarget('main/10'), state), { video: 'in=cam1=v', audio: 'in=cam1=a' });
  assert.equal(resolveTarget(parseTarget('other'), state), null);
});

test('the WHEP graph uses the offer’s H.264 payload type, not the first video format (VP8)', () => {
  assert.equal(videoPt(SDP), 102);
  assert.equal(videoPt(SDP_96), 96);
  assert.equal(videoPt('v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96 102\r\na=rtpmap:96 VP8/90000\r\na=rtpmap:102 H264/90000\r\n'), 102);
  assert.equal(videoPt('v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n'), null);
});

test('the WHEP consumer is the encode chain with both tees', () => {
  const target = parseTarget('main/10');
  const plan = wrGraph(target, { video: 'ly=main=10=a=v', audio: 'ly=main=10=a=a' }, { status: STATUS });
  assert.equal(plan.key, 'gst/consumer/wr=main_10');
  assert.equal(plan.video, 't');
  assert.equal(plan.audio, 'ta');
  assert.equal(plan.value.owner, 'playout');
  assert.equal(plan.value.id, 'wr=main_10');
  assert.equal(plan.value.source, 'prod=ly=main=10=a');
  assert.equal(plan.value.audio_source, 'prod=ly=main=10=a');
  assert.equal(plan.value.stream, 'audio_video');
  assert.equal(plan.value.kind.type, 'pipeline');
  const pipeline = plan.value.kind.pipeline;
  assert.match(pipeline, /videoconvert n-threads=2 name=in_v ! x264enc .*speed-preset=ultrafast/);
  assert.match(pipeline, /h264parse config-interval=-1 ! video\/x-h264,profile=constrained-baseline/);
  assert.match(pipeline, /rtph264pay config-interval=-1 pt=102 ! tee name=t allow-not-linked=true/);
  assert.match(pipeline, /audioconvert name=in_a .*opusenc .*rtpopuspay pt=111 ! tee name=ta allow-not-linked=true/);
});

test('the WHEP consumer encodes on VideoToolbox when the engine has it, converted on the GPU', () => {
  const sources = { video: 'ch=main=v', audio: 'ch=main=a' };
  const elements = { ...STATUS.elements, vtenc_h264_hw: true };
  const of = (status) => wrGraph(parseTarget('main'), sources, { status }).value.kind.pipeline;
  for (const gpu of [null, { backend: 'gl', software: false }]) {
    const pipeline = of({ elements, gpu });
    assert.match(pipeline, /^glupload name=in_v ! glcolorconvert ! video\/x-raw\(memory:GLMemory\),format=NV12 ! gldownload ! vtenc_h264_hw /);
    assert.match(pipeline, /video\/x-h264,profile=baseline ! rtph264pay/, 'VideoToolbox refuses constrained-baseline caps');
    assert.match(pipeline, /vtenc_h264_hw [^!]*rate-control=cbr/, 'its average rate control overshoots many times over');
    assert.doesNotMatch(pipeline, /x264enc|videoconvert/);
  }
  assert.match(of({ elements, gpu: { software: true } }), /^videoconvert .* ! x264enc /, 'a software GPU keeps x264');
});

test('the WHEP consumer is video-only when the target has no audio, and never without H.264', () => {
  const plan = wrGraph(parseTarget('main'), { video: 'ch=main=v', audio: null }, { status: STATUS });
  assert.equal(plan.audio, null);
  assert.equal(plan.value.stream, 'video');
  assert.doesNotMatch(plan.value.kind.pipeline, /tee name=ta/);
  assert.throws(
    () => wrGraph(parseTarget('main'), { video: 'ch=main=v' }, { status: { elements: {} } }),
    (err) => err instanceof GraphError && err.code === 'no-encoder',
  );
});

test('the session table keeps one graph for every viewer and removes it 10 s after the last', async () => {
  const h = harness();
  const first = await h.whep.open('main', SDP);
  assert.equal(first.location, '/playout/whep/session/s1');
  assert.equal(h.puts.length, 1);
  assert.equal(h.puts[0].key, 'gst/consumer/wr=main');
  assert.deepEqual(
    { graph: h.requests[0].payload.graph, video: h.requests[0].payload.video, audio: h.requests[0].payload.audio },
    { graph: 'wr=main', video: 't', audio: 'ta' },
  );
  const second = await h.whep.open('main', SDP);
  assert.equal(h.puts.length, 1, 'a second viewer reuses the graph');
  assert.equal(h.requests.length, 2);
  assert.notEqual(first.session, second.session);

  assert.equal(await h.whep.close(first.session), true);
  assert.equal(h.timers.pending(), 0, 'one viewer is still there: the graph stays');
  assert.equal(await h.whep.close(second.session), true);
  assert.equal(h.timers.pending(), 1);
  assert.deepEqual(h.timers.delays(), [10_000]);
  h.timers.run();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(h.deletes, ['gst/consumer/wr=main']);
  assert.equal(await h.whep.close('nope'), false);
});

test('a second payload type gets its own graph, so another viewer can watch the same target', async () => {
  const h = harness();
  const first = await h.whep.open('main', SDP);
  const second = await h.whep.open('main', SDP_96);
  assert.equal(h.puts.length, 2, 'the other PT gets its own graph');
  assert.deepEqual(h.puts.map((p) => p.key), ['gst/consumer/wr=main', 'gst/consumer/wr=main_96']);
  assert.deepEqual(h.requests.map((r) => r.payload.graph), ['wr=main', 'wr=main_96']);
  assert.equal(h.requests[1].payload.sdp, SDP_96);
  assert.notEqual(first.session, second.session);
  assert.match(h.puts[1].value.kind.pipeline, /rtph264pay config-interval=-1 pt=96/);

  await h.whep.close(first.session);
  await h.whep.close(second.session);
  assert.equal(h.timers.pending(), 2, 'each graph has its own removal timer');
  h.timers.run();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(h.deletes.sort(), ['gst/consumer/wr=main', 'gst/consumer/wr=main_96']);
});

test('a viewer reconnecting inside the grace period cancels the removal', async () => {
  const h = harness();
  const first = await h.whep.open('main', SDP);
  await h.whep.close(first.session);
  assert.equal(h.timers.pending(), 1);
  const again = await h.whep.open('main', SDP);
  assert.equal(h.timers.pending(), 0, 'the reconnect cancelled the removal');
  assert.equal(h.puts.length, 1, 'and reused the running graph');
  assert.match(again.location, /^\/playout\/whep\/session\//);
});

test('a viewer that crashed sends no DELETE: without its token the graph and the input behind it go', async () => {
  const h = harness({ inputs: { cam1: { name: 'Cam', kind: 'stream' } } });
  const first = await h.whep.open('input/cam1', SDP);
  const second = await h.whep.open('input/cam1', SDP);
  for (const { session } of [first, second]) h.whep.sessionAlive(session, true);

  h.whep.sessionAlive(first.session, false);
  assert.equal(h.timers.pending(), 0, 'the other viewer still watches');
  h.whep.sessionAlive(second.session, false);
  assert.deepEqual(h.timers.delays(), [10_000]);
  h.timers.run();
  await tick();
  assert.deepEqual(h.deletes, ['gst/consumer/wr=input_cam1']);
  assert.equal(h.whep.sessions.size, 0, 'nothing is left of them');
  assert.deepEqual([...h.whep.activeInputs()], [], 'the camera is let go');
  h.whep.sessionAlive('another', false); // a session of somebody else's
});

test('tokens that come back with the engine’s link keep the graph', async () => {
  const h = harness();
  const { session } = await h.whep.open('main', SDP);
  h.whep.sessionAlive(session, false);
  assert.equal(h.timers.pending(), 1);
  h.whep.sessionAlive(session, true);
  assert.equal(h.timers.pending(), 0, 'the viewer was there all the time');
  assert.equal(await h.whep.close(session), true);
  assert.equal(h.timers.pending(), 1, 'and it counts once');
});

test('a graph that cannot be removed while the engine is away is removed when it is back', async () => {
  let away = true;
  const h = harness({
    deleteKey: async () => {
      if (away) throw Object.assign(new Error('no responders'), { code: 'offline' });
    },
  });
  const { session } = await h.whep.open('main', SDP);
  h.whep.sessionAlive(session, false);
  h.timers.run();
  await tick();
  assert.equal(h.whep.graphs.has('wr=main'), true, 'the graph is not forgotten');
  assert.deepEqual(h.timers.delays(), [10_000], 'it is tried again');

  // The engine was only out of reach: its viewer is still there.
  h.whep.sessionAlive(session, true);
  assert.equal(h.timers.pending(), 0);

  h.whep.sessionAlive(session, false);
  away = false;
  h.timers.run();
  await tick();
  assert.equal(h.store.has('gst/consumer/wr=main'), false);
  assert.equal(h.whep.graphs.size + h.whep.sessions.size + h.timers.pending(), 0);
});

test('unknown targets are 404 and an engine rejection keeps its code', async () => {
  const h = harness();
  await assert.rejects(h.whep.open('main/10', SDP), (err) => err.status === 404 && /no running stream/.test(err.message));
  await assert.rejects(h.whep.open('nope/nope', SDP), (err) => err.status === 404);

  const rejecting = harness({
    engine: async () => {
      throw Object.assign(new Error('the offer lists no H264 format'), { code: 'invalid' });
    },
  });
  await assert.rejects(rejecting.whep.open('main', SDP), (err) => err.status === 400 && /H264/.test(err.message));
  // The graph stays for the grace period (a viewer may retry with a good offer), then goes.
  assert.equal(rejecting.timers.pending(), 1);
  rejecting.timers.run();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(rejecting.deletes, ['gst/consumer/wr=main']);
});

test('a changed media source invalidates its WHEP viewers and leaves the others alone', async () => {
  const h = harness({ inputs: { cam1: { name: 'Cam', kind: 'stream' } } });
  await h.whep.open('main', SDP);
  await h.whep.open('input/cam1', SDP);
  assert.equal(h.puts.length, 2);
  const before = h.deletes.length;
  assert.equal(await h.whep.invalidateSources(['ch=main=v']), 1);
  assert.deepEqual(h.deletes.slice(before), ['gst/consumer/wr=main']);
  assert.equal(h.whep.graphs.has('wr=input_cam1'), true, 'the input viewer stays');
  assert.equal(await h.whep.invalidateSources(['in=cam1=v']), 1);
  assert.equal(h.whep.graphs.has('wr=input_cam1'), false);
});

test('the startup sweep removes only the previous run\'s wr graphs', async () => {
  const h = harness();
  const removed = await h.whep.sweep([
    'gst/consumer/wr=main_10',
    'gst/consumer/wr=old',
    'gst/channel/main',
    'gst/channel/main/status',
    'gst/status',
  ]);
  assert.equal(removed, 2);
  assert.deepEqual(h.deletes.sort(), ['gst/consumer/wr=main_10', 'gst/consumer/wr=old']);
});

test('the HTTP routes answer WHEP and DELETE closes the session', async () => {
  const h = harness();
  const router = handle(whepRoutes(h.whep));
  const post = await router({ method: 'POST', path: '/main', headers: { 'content-type': 'application/sdp' }, body: SDP });
  assert.equal(post.status, 201);
  assert.equal(post.headers['content-type'], 'application/sdp');
  assert.equal(post.headers.location, '/playout/whep/session/s1');
  assert.match(post.body, /^v=0/);

  const del = await router({ method: 'DELETE', path: '/session/s1' });
  assert.equal(del.status, 200);
  assert.deepEqual(del.body, {});
  const missing = await router({ method: 'DELETE', path: '/session/s1' });
  assert.equal(missing.status, 404);

  const bad = await router({ method: 'POST', path: '/main', body: 'not an offer' });
  assert.equal(bad.status, 400);
  const unknown = await router({ method: 'POST', path: '/main/10', body: SDP });
  assert.equal(unknown.status, 404);
  const wrong = await router({ method: 'GET', path: '/main' });
  assert.equal(wrong.status, 405);
});

test('the ext-http router tells a response record from a data object with a status field', async () => {
  const router = handle([
    ['GET', /^\/data$/, () => ({ status: { status: 'OK', message: '2 renderers' }, pages: 2 })],
    ['GET', /^\/full$/, () => ({ status: 201, headers: { 'x-made': 'yes' }, body: 'created' })],
  ]);
  const data = await router({ method: 'GET', path: '/data' });
  assert.equal(data.status, 200, 'a data object with a status field is a body');
  assert.deepEqual(data.body, { status: { status: 'OK', message: '2 renderers' }, pages: 2 });
  const full = await router({ method: 'GET', path: '/full' });
  assert.equal(full.status, 201);
  assert.equal(full.headers['x-made'], 'yes');
  assert.equal(full.body, 'created');
});

test('a binary SDP body (the hub bodyBase64 path) is decoded', () => {
  const bytes = new TextEncoder().encode(SDP);
  assert.equal(sdpOf({ body: bytes }), SDP);
  assert.equal(sdpOf({ bodyBase64: Buffer.from(bytes).toString('base64') }), SDP);
  assert.equal(sdpOf({ body: { sdp: SDP } }), SDP);
  assert.equal(sdpOf({}), '');
});

test('the derive step leaves the WHEP graphs alone', async () => {
  // The same in-memory KV shape as the derive's contract: fetch/keys/put/delete.
  const store = new Map([['gst/consumer/wr=main', { owner: 'playout', state: 'playing', elements: {}, links: [] }]]);
  const kv = {
    fetch: async (key) => store.get(key),
    keys: async (pattern) => [...store.keys()].filter((key) => matchKey(pattern, key)),
    put: async (key, value) => store.set(key, structuredClone(value)),
    delete: async (key) => store.delete(key),
  };
  const derive = createDerive(kv, { now: () => 1000 });
  await derive.sync(new Map(), {});
  assert.ok(store.has('gst/consumer/wr=main'), 'the first sync did not delete the WHEP graph');
  await derive.sync(new Map(), {});
  assert.ok(store.has('gst/consumer/wr=main'), 'a later sync did not delete it either');
});

// ── the browser client: fetch/offer abort, timeouts and stop/start generations ──

function fakeRtc({ gathering = 'complete' } = {}) {
  const instances = [];
  class FakePeerConnection {
    constructor(config) {
      this.config = config;
      this.iceGatheringState = gathering;
      this.connectionState = 'new';
      this.localDescription = null;
      this.remoteDescription = null;
      this.closed = false;
      this.listeners = new Map();
      instances.push(this);
    }
    addTransceiver() {}
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    async createOffer() {
      return { type: 'offer', sdp: SDP };
    }
    async setLocalDescription(description) {
      this.localDescription = description;
    }
    async setRemoteDescription(description) {
      this.remoteDescription = description;
    }
    close() {
      this.closed = true;
      this.connectionState = 'closed';
    }
    async getStats() {
      return new Map();
    }
  }
  return { FakePeerConnection, instances };
}

/** A Response-shaped record: headers only carry `location`. */
function reply(status, body = '', location = null) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: `status ${status}`,
    headers: { get: (name) => (String(name).toLowerCase() === 'location' ? location : null) },
    text: async () => body,
  };
}

function clientHarness({ fetchImpl, rtc = fakeRtc(), ...options } = {}) {
  const client = new WhepClient({
    target: 'main',
    fetch: fetchImpl,
    createPeerConnection: (config) => new rtc.FakePeerConnection(config),
    retryDelays: [100000],
    ...options,
  });
  return { client, rtc };
}

test('WhepClient: stop aborts a hung POST and a restart cannot be overtaken by it', async () => {
  const calls = [];
  let answerSecond;
  const fetchImpl = (url, init) => {
    calls.push({ url, init });
    if (calls.length === 1) {
      return new Promise((resolve, reject) => {
        const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (init.signal.aborted) fail();
        else init.signal.addEventListener('abort', fail, { once: true });
      });
    }
    return new Promise((resolve) => {
      answerSecond = () => resolve(reply(201, 'v=0 answer', '/playout/whep/session/new'));
    });
  };
  const { client, rtc } = clientHarness({ fetchImpl });

  const first = client.start();
  await until(() => calls.length === 1);
  const stopped = client.stop();
  const second = client.start();
  await stopped;
  await until(() => calls.length === 2);
  answerSecond();
  await Promise.all([first, second]);

  assert.equal(calls[0].init.signal.aborted, true, 'the old POST was aborted');
  assert.equal(client.location, '/playout/whep/session/new', 'the restarted run owns the session');
  assert.equal(client.state, 'waiting');
  assert.equal(rtc.instances[0].closed, true, 'the old peer connection is closed');
  assert.equal(rtc.instances[1].closed, false);
});

test('WhepClient: a POST that never answers times out into the normal retry path', async () => {
  const signals = [];
  const fetchImpl = (url, init) => {
    signals.push(init.signal);
    return new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    });
  };
  const { client } = clientHarness({ fetchImpl, requestTimeoutMs: 20 });

  await client.start();
  assert.equal(signals.length, 1);
  assert.equal(signals[0].aborted, true, 'the POST was abandoned at the timeout');
  assert.equal(client.state, 'waiting', 'the failure went through reconnect');
  assert.equal(client.attempt, 1);
  assert.ok(client.retryTimer, 'a retry is scheduled');

  await client.stop();
  assert.equal(client.retryTimer, null, 'stop cancelled the retry');
  assert.equal(client.state, 'stopped');
});

test('WhepClient: a late answer from a stopped run cannot become the session', async () => {
  const calls = [];
  const deletes = [];
  const fetchImpl = (url, init) => {
    if (init.method === 'DELETE') {
      deletes.push(url);
      return Promise.resolve(reply(200));
    }
    return new Promise((resolve) => calls.push({ url, init, resolve }));
  };
  const { client, rtc } = clientHarness({ fetchImpl });

  const first = client.start();
  await until(() => calls.length === 1);
  await client.stop();
  const second = client.start();
  await until(() => calls.length === 2);

  calls[0].resolve(reply(201, 'v=0 old', '/playout/whep/session/old'));
  await until(() => deletes.length === 1);
  assert.equal(client.location, null, 'the stopped run did not take the old location');
  assert.deepEqual(deletes, ['/playout/whep/session/old'], 'the late session was released');

  calls[1].resolve(reply(201, 'v=0 new', '/playout/whep/session/new'));
  await Promise.all([first, second]);
  assert.equal(client.location, '/playout/whep/session/new');
  assert.equal(client.state, 'waiting');
  assert.equal(rtc.instances[0].closed, true);
});

test('WhepClient: stop releases its session without hanging on a DELETE', async () => {
  let deleteSignal = null;
  const fetchImpl = (url, init) => {
    if (init.method === 'DELETE') {
      deleteSignal = init.signal;
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      });
    }
    return Promise.resolve(reply(201, 'v=0 answer', '/playout/whep/session/s1'));
  };
  const { client } = clientHarness({ fetchImpl, requestTimeoutMs: 20 });
  await client.start();
  assert.equal(client.location, '/playout/whep/session/s1');

  const started = Date.now();
  await client.stop();
  assert.ok(Date.now() - started < 1000, 'stop returned at the DELETE timeout');
  assert.equal(deleteSignal.aborted, true);
  assert.equal(client.state, 'stopped');
});

test('WhepClient: a slow DELETE from stop cannot overwrite a restarted run', async () => {
  const deleting = deferred();
  let posts = 0;
  const fetchImpl = (url, init) => {
    if (init.method === 'DELETE') return deleting.promise.then(() => reply(200));
    posts += 1;
    return Promise.resolve(reply(201, 'v=0 answer', `/playout/whep/session/s${posts}`));
  };
  const { client } = clientHarness({ fetchImpl });
  await client.start();
  assert.equal(client.location, '/playout/whep/session/s1');

  const stopped = client.stop();
  await tick();
  const second = client.start();
  await second;
  assert.equal(client.location, '/playout/whep/session/s2');
  assert.equal(client.state, 'waiting');

  deleting.resolve();
  await stopped;
  assert.equal(client.state, 'waiting', 'the stopped run did not overwrite the restarted state');
  assert.equal(client.location, '/playout/whep/session/s2');
});

test('WhepClient: stop aborts a pending ICE gathering, so no offer is posted', async () => {
  const rtc = fakeRtc({ gathering: 'gathering' });
  let posted = 0;
  const fetchImpl = () => {
    posted += 1;
    return Promise.resolve(reply(201, 'v=0 answer', '/playout/whep/session/s1'));
  };
  const { client } = clientHarness({ fetchImpl, rtc });

  const starting = client.start();
  await until(() => rtc.instances.length === 1);
  const started = Date.now();
  await client.stop();
  await starting;

  assert.ok(Date.now() - started < 1000, 'stop did not wait for the gathering timeout');
  assert.equal(posted, 0, 'the stopped offer was never posted');
  assert.equal(rtc.instances[0].closed, true);
  assert.equal(client.state, 'stopped');
});

test('WhepClient: a 404 stays fatal instead of retrying', async () => {
  const fetchImpl = async () => reply(404, 'no target');
  const { client } = clientHarness({ fetchImpl });

  await client.start();
  assert.equal(client.state, 'failed');
  assert.equal(client.closed, true);
  assert.equal(client.retryTimer, null);
  assert.equal(client.attempt, 0);
});

test('WhepClient: a target that is not there fails, and a start asks again', async () => {
  const states = [];
  const answers = [reply(404, 'no such target'), reply(201, 'v=0 answer', '/playout/whep/session/s1'), reply(200)];
  const calls = [];
  const { client } = clientHarness({ fetchImpl: async (url, init) => (calls.push(init), answers.shift()), onState: (state) => states.push(state) });
  await client.start();
  assert.equal(states.at(-1), 'failed');
  await client.start();
  assert.equal(client.location, '/playout/whep/session/s1');
  await client.stop();
  assert.equal(calls.at(-1).method, 'DELETE');
  assert.equal(calls.at(-1).keepalive, true, 'a page that closes still ends its session');
});
