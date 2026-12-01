/**
 * WHEP on the playout side (GSTREAMER.md §2.5, T30): the target parser, the `playout=wr=<target>` graph,
 * the session table (graph lifetime after the last viewer), the `/playout/whep` routes and the derive
 * step leaving the `wr` graphs alone. No I/O: a fake KV, fake bus and manual timers.
 *
 *   node --test test/playout-whep.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createDerive } from '../ext/playout/server/derive.js';
import { GraphError } from '../ext/playout/server/templates.js';
import { matchSubject } from '../public/subject.js';
import { handle } from '../sdk/node/ext-http.js';
import { createWhep, parseTarget, resolveTarget, sdpOf, videoPt, wrGraph, wrGraphId, wrGraphKey, whepRoutes } from '../ext/playout/server/whep.js';

const SDP = 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=rtpmap:102 H264/90000\r\n';
const SDP_96 = 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\n';
const STATUS = { elements: { x264enc: true, opusenc: true }, gpu: { backend: 'metal', software: false } };
const CHANNEL = { name: 'Program', width: 1920, height: 1080, frameRate: 50 };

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
function harness({ engine = null, inputs = {}, requestInput = null } = {}) {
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
      store.set(key, value);
    },
    deleteKey: async (key) => {
      deletes.push(key);
      store.delete(key);
    },
    request: async (subject, payload) => {
      requests.push({ subject, payload });
      if (engine) return engine(subject, payload);
      return answer(payload);
    },
    waitForGraph: async () => true,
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
    engine: async (subject) => {
      order.push(subject);
      return { session: 's1', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\n' };
    },
  });
  await whep.open('input/cam1', SDP);
  assert.deepEqual(inputRequests, ['cam1']);
  assert.deepEqual(order, ['input', 'gst.webrtc.offer'], 'the input is brought up before the offer');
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

test('targets parse as the four §2.5 forms and nothing else', () => {
  assert.deepEqual(parseTarget('main'), { kind: 'channel', channel: 'main', path: 'main' });
  assert.deepEqual(parseTarget('/main/10'), { kind: 'layer', channel: 'main', layer: 10, next: false, path: 'main/10' });
  assert.deepEqual(parseTarget('main/10/next/'), { kind: 'layer', channel: 'main', layer: 10, next: true, path: 'main/10/next' });
  assert.deepEqual(parseTarget('input/cam1'), { kind: 'input', input: 'cam1', path: 'input/cam1' });
  for (const bad of ['', '/', 'main/0', 'main/10/prev', 'input', 'input/cam/1', 'Main/10', 'main/10/next/x', 'a/b/c/d']) {
    assert.equal(parseTarget(bad), null, `${JSON.stringify(bad)} is not a target`);
  }
  const target = parseTarget('main/10/next');
  assert.equal(wrGraphId(target), 'wr=main_10_next');
  assert.equal(wrGraphKey(target), 'gst.consumer.wr=main_10_next');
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
  assert.deepEqual(current, { video: 'ly=main=10=b=v', audio: null }, 'the page is the front side, and has no audio');
  const next = resolveTarget(parseTarget('main/10/next'), state);
  assert.deepEqual(next, { video: 'ly=main=10=a=v', audio: 'ly=main=10=a=a' });
  const colour = resolveTarget(parseTarget('main/11'), {
    ...state,
    layer: () => ({ front: 'a', sides: { a: { producer: { type: 'color', color: '#ff0000' } } } }),
  });
  assert.equal(colour, null, 'a colour has no graph of its own');
});

test('channel and input targets use the names playout already publishes', () => {
  const state = { channel: () => CHANNEL, input: (id) => (id === 'cam1' ? { kind: 'srt' } : undefined), layer: () => undefined };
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
  assert.equal(plan.key, 'gst.consumer.wr=main_10');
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
  assert.equal(h.puts[0].key, 'gst.consumer.wr=main');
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
  assert.deepEqual(h.deletes, ['gst.consumer.wr=main']);
  assert.equal(await h.whep.close('nope'), false);
});

test('a second payload type gets its own graph, so another viewer can watch the same target', async () => {
  const h = harness();
  const first = await h.whep.open('main', SDP);
  const second = await h.whep.open('main', SDP_96);
  assert.equal(h.puts.length, 2, 'the other PT gets its own graph');
  assert.deepEqual(h.puts.map((p) => p.key), ['gst.consumer.wr=main', 'gst.consumer.wr=main_96']);
  assert.deepEqual(h.requests.map((r) => r.payload.graph), ['wr=main', 'wr=main_96']);
  assert.equal(h.requests[1].payload.sdp, SDP_96);
  assert.notEqual(first.session, second.session);
  assert.match(h.puts[1].value.kind.pipeline, /rtph264pay config-interval=-1 pt=96/);

  await h.whep.close(first.session);
  await h.whep.close(second.session);
  assert.equal(h.timers.pending(), 2, 'each graph has its own removal timer');
  h.timers.run();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(h.deletes.sort(), ['gst.consumer.wr=main', 'gst.consumer.wr=main_96']);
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

test('unknown targets are 404 and an engine rejection keeps its code', async () => {
  const h = harness();
  await assert.rejects(h.whep.open('main/10', SDP), (err) => err.status === 404 && /no running stream/.test(err.message));
  await assert.rejects(h.whep.open('nope/nope', SDP), (err) => err.status === 404);

  const rejecting = harness({
    engine: async () => {
      throw Object.assign(new Error('the offer lists no H264 format'), { code: 415 });
    },
  });
  await assert.rejects(rejecting.whep.open('main', SDP), (err) => err.status === 415 && /H264/.test(err.message));
  // The graph stays for the grace period (a viewer may retry with a good offer), then goes.
  assert.equal(rejecting.timers.pending(), 1);
  rejecting.timers.run();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(rejecting.deletes, ['gst.consumer.wr=main']);
});

test('a changed media source invalidates its WHEP viewers and leaves the others alone', async () => {
  const h = harness({ inputs: { cam1: { name: 'Cam', kind: 'srt' } } });
  await h.whep.open('main', SDP);
  await h.whep.open('input/cam1', SDP);
  assert.equal(h.puts.length, 2);
  const before = h.deletes.length;
  assert.equal(await h.whep.invalidateSources(['ch=main=v']), 1);
  assert.deepEqual(h.deletes.slice(before), ['gst.consumer.wr=main']);
  assert.equal(h.whep.graphs.has('wr=input_cam1'), true, 'the input viewer stays');
  assert.equal(await h.whep.invalidateSources(['in=cam1=v']), 1);
  assert.equal(h.whep.graphs.has('wr=input_cam1'), false);
});

test('the startup sweep removes only the previous run\'s wr graphs', async () => {
  const h = harness();
  const removed = await h.whep.sweep([
    'gst.consumer.wr=main_10',
    'gst.consumer.wr=old',
    'gst.channel.main',
    'gst.channel.main.status',
    'gst.status',
  ]);
  assert.equal(removed, 2);
  assert.deepEqual(h.deletes.sort(), ['gst.consumer.wr=main_10', 'gst.consumer.wr=old']);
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
  // The same in-memory KV shape as the derive's contract: get/keys/put/set/delete.
  const store = new Map([['gst.consumer.wr=main', { owner: 'playout', state: 'playing', elements: {}, links: [] }]]);
  const kv = {
    get: async (key) => store.get(key),
    keys: async (pattern) => [...store.keys()].filter((key) => matchSubject(pattern, key)),
    put: async (key, value) => store.set(key, structuredClone(value)),
    set: async (key, value) => store.set(key, structuredClone(value)),
    delete: async (key) => store.delete(key),
  };
  const derive = createDerive(kv, { now: () => 1000 });
  await derive.sync(new Map(), {});
  assert.ok(store.has('gst.consumer.wr=main'), 'the first sync did not delete the WHEP graph');
  await derive.sync(new Map(), {});
  assert.ok(store.has('gst.consumer.wr=main'), 'a later sync did not delete it either');
});
