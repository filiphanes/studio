/**
 * Multiview layouts and the channel that keeps itself: the pure cell rectangles and labels, and the layers that the
 * real backend writes (producers, labels, transforms and the overlay page) on an in-memory KV, like
 * `ext/playout/test/playout-backend.test.mjs`.
 *
 *   node --test ext/playout/test/playout-multiview.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { createChannels } from '../../../sdk/node/channels.js';
import { createCommands } from '../../../sdk/node/commands.js';
import { createParams } from '../../../sdk/node/params.js';
import { matchKey } from '../../../public/keyexpr.js';
import { cellCount, isLayout, isMultiview, isOverlayPage, LAYOUTS, layoutCells, layoutNames, OVERLAY_LAYER, producerLabel, resolveLayout } from '../multiview.js';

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
    store,
    put,
    set: (key, value) => put(key, value),
    delete: remove,
    // The owner's direct writes (sdk/node/host.js ownerKv).
    write: (key, value) => put(key, value),
    remove,
    get: async (key) => structuredClone(store.get(key)),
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

async function startBackend(seed = {}) {
  const kv = fakeKv();
  for (const [k, v] of Object.entries(seed)) await kv.put(k, v);
  const events = [];
  const at = (level) => (name, message, fields = {}) =>
    events.push({ name, level, message: message instanceof Error ? message.message : message, code: fields.code ?? message?.code, address: fields.address });
  const ev = {
    emit: (name, fields = {}) => events.push({ name, level: fields.level ?? 'info', message: fields.message, code: fields.code, address: fields.address }),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
  };
  const params = createParams({ id: 'playout', kv, events: ev, properties: manifest.properties, warn: () => {} });
  const channels = createChannels({ id: 'playout', kv, params, properties: manifest.properties, events: ev, warn: () => {} });
  const served = new Map();
  const bus = {
    now: () => Date.now(),
    publish: () => {},
    request: async (key) => {
      throw Object.assign(new Error(`no responders for "${key}"`), { code: 'offline' });
    },
    subscribe: () => () => {},
    alive: () => Object.assign(() => {}, { ready: Promise.resolve() }), // no agents up: no ext/gst/<agent> record counts
    serve(key, fn) {
      served.set(key, fn);
      const stop = () => served.delete(key);
      stop.ready = Promise.resolve();
      return stop;
    },
  };
  const commands = createCommands({ id: 'playout', version: '0.1.0' }, bus, manifest);
  const ctx = { config: manifest.config, env: { STUDIO_FILES_DIR: '/tmp/studio-files', STUDIO_HTTP_URL: 'http://127.0.0.1:8080' }, bus, kv, params, channels, commands, events: ev, log: () => {}, warn: () => {} };
  const { activate } = await import('../backend.js');
  const stop = await activate(ctx);
  await params.start();
  await channels.ready();
  await settle();
  // A client's write: a set request to the owner (playout's keys and channels), else a plain put.
  const request = (key, value) =>
    key.startsWith('channel/playout/') ? channels.request(key, value) : key.startsWith('playout/') ? params.request(key, value) : kv.put(key, value);
  return {
    kv,
    events,
    async write(key, value) {
      await request(key, value);
      await settle();
    },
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
const input = (name) => ({ type: 'input', input: name });

const EPS = 1e-9;
const near = (a, b, label) => assert.ok(Math.abs(a - b) < EPS, `${label}: ${a} ≠ ${b}`);

test('multiview: every layout covers the frame with no overlap and the expected cells', () => {
  const expected = { '2x2': 4, '3x3': 9, '4x4': 16, '1+4': 5, '1+5': 6, '2+8': 10 };
  assert.deepEqual([...layoutNames], Object.keys(expected));
  for (const name of layoutNames) {
    const cells = layoutCells(name);
    assert.equal(cells.length, expected[name], `${name}: cell count`);
    assert.equal(cellCount(name), expected[name]);
    assert.ok(isLayout(name));
    let area = 0;
    for (const [i, r] of cells.entries()) {
      assert.ok(r.x >= -EPS && r.y >= -EPS && r.width > EPS && r.height > EPS, `${name} cell ${i}: a positive rect inside the frame`);
      assert.ok(r.x + r.width <= 1 + EPS && r.y + r.height <= 1 + EPS, `${name} cell ${i}: inside the frame`);
      area += r.width * r.height;
    }
    near(area, 1, `${name}: total area`);
    // No two cells intersect, and a dense sample of points lands in exactly one cell (no holes).
    for (let i = 0; i < cells.length; i += 1) {
      for (let j = i + 1; j < cells.length; j += 1) {
        const w = Math.min(cells[i].x + cells[i].width, cells[j].x + cells[j].width) - Math.max(cells[i].x, cells[j].x);
        const h = Math.min(cells[i].y + cells[i].height, cells[j].y + cells[j].height) - Math.max(cells[i].y, cells[j].y);
        assert.ok(w <= EPS || h <= EPS, `${name}: cells ${i} and ${j} overlap`);
      }
    }
    for (let yi = 1; yi < 40; yi += 1) {
      for (let xi = 1; xi < 40; xi += 1) {
        const x = (xi + 0.5) / 40;
        const y = (yi + 0.5) / 40;
        const hits = cells.filter((r) => x > r.x && x < r.x + r.width && y > r.y && y < r.y + r.height).length;
        assert.equal(hits, 1, `${name}: point ${x},${y} is in ${hits} cells`);
      }
    }
  }
  assert.equal(isLayout('5x5'), false);
  assert.equal(isLayout('constructor'), false);
  assert.equal(layoutCells('5x5'), null);
  assert.equal(cellCount('5x5'), 0);
});

test('multiview: composite layouts have their documented ratios and cell order', () => {
  const four = layoutCells('1+4');
  near(four[0].width, 2 / 3, '1+4 main width');
  near(four[0].height, 1, '1+4 main height');
  for (const [i, r] of four.slice(1).entries()) {
    near(r.x, 2 / 3, `1+4 small ${i} x`);
    near(r.width, 1 / 3, `1+4 small ${i} width`);
    near(r.height, 1 / 4, `1+4 small ${i} height`);
    near(r.y, i / 4, `1+4 small ${i} y`);
  }
  const six = layoutCells('1+5');
  near(six[0].width, 2 / 3, '1+5 main width');
  near(six[5].height, 1 / 5, '1+5 small height');
  const ten = layoutCells('2+8');
  near(ten[0].height, 1 / 2, '2+8 main 1 height');
  near(ten[1].y, 1 / 2, '2+8 main 2 y');
  near(ten[2].width, 1 / 6, '2+8 small width');
  near(ten[2].height, 1 / 4, '2+8 small height');
  assert.deepEqual(layoutCells('2x2').map((r) => [r.x, r.y]), [[0, 0], [0.5, 0], [0, 0.5], [0.5, 0.5]]);
});

test('multiview: cell labels prefer the input and channel names, then the producer type', () => {
  const names = { inputName: (id) => (id === 'cam1' ? 'Camera 1' : null), channelName: (id) => (id === 'pip' ? 'PiP' : null) };
  assert.equal(producerLabel(input('cam1'), names), 'Camera 1');
  assert.equal(producerLabel(input('cam2'), names), 'cam2');
  assert.equal(producerLabel({ type: 'route', channel: 'pip' }, names), 'PiP');
  assert.equal(producerLabel({ type: 'route', channel: 'other' }, names), 'other');
  assert.equal(producerLabel({ type: 'page', url: '/n/playout/overlay.html?channel=main' }, names), 'page');
  assert.equal(producerLabel(null, names), '');
  assert.equal(isOverlayPage({ type: 'page', url: '/n/playout/overlay.html?channel=main' }), true);
  assert.equal(isOverlayPage({ type: 'page', url: 'https://x/overlay.html' }), true);
  assert.equal(isOverlayPage({ type: 'page', url: '/n/playout/view.html?channel=main' }), false);
});

const camera = (n, order = n - 1) => ({ name: `Camera ${n}`, order, kind: 'stream', uri: `rtsp://example/${n}`, audio: { gain: 0, delay: 0 } });
/** What a multiview shows: the input and label of each cell, in cell order. */
const shown = (b, c = 'multiview') =>
  Array.from({ length: OVERLAY_LAYER - 1 }, (_, i) => `playout/${c}/layer/${i + 1}/`)
    .filter((prefix) => b.kv.store.has(`${prefix}producer`))
    .map((prefix) => [b.kv.store.get(`${prefix}producer`).input, b.kv.store.get(`${prefix}label`)]);
/** The layers of a multiview that are written while `fn` runs. */
async function touched(b, fn, c = 'multiview') {
  const seen = new Set();
  const off = b.kv.watch(`playout/${c}/layer/*/*`, (key, _value, meta) => meta.initial || seen.add(Number(key.split('/')[3])));
  await off.ready;
  await fn();
  await settle(300);
  off();
  return [...seen].sort((x, y) => x - y);
}

test('multiview: auto takes the smallest equal grid that holds every input', () => {
  assert.deepEqual([0, 1, 4, 5, 9, 10, 16, 20].map((n) => resolveLayout('auto', n)), ['2x2', '2x2', '2x2', '3x3', '3x3', '4x4', '4x4', '4x4']);
  assert.equal(resolveLayout('1+4', 9), '1+4', 'a named layout is kept');
  assert.equal(isMultiview({ multiview: 'auto' }), true);
  assert.equal(isMultiview({ multiview: '2x2' }), true);
  assert.equal(isMultiview({ multiview: 'nonsense' }), false);
  assert.equal(isMultiview({ name: 'Multiview' }), false, 'the name does not make one');
});

test('backend multiview: follows the inputs as they are added, renamed, moved and removed', async () => {
  const seed = { 'channel/playout/main': CHANNEL, 'gst/main/status': { browser: 'cef' } };
  for (let i = 1; i <= 4; i += 1) seed[`playout/input/cam${i}`] = camera(i);
  const b = await startBackend(seed);
  try {
    const made = await b.run('multiview', {});
    assert.deepEqual(made, { channel: 'multiview', layout: '2x2', inputs: 4, layers: 4, overlay: true });
    const record = b.kv.store.get('channel/playout/multiview');
    assert.deepEqual([record.name, record.tally, record.order, record.multiview, record.overlay], ['Multiview', false, 1, 'auto', true]);
    assert.deepEqual(shown(b), [1, 2, 3, 4].map((n) => [`cam${n}`, `Camera ${n}`]));
    assert.deepEqual(b.kv.store.get(`playout/multiview/layer/${OVERLAY_LAYER}/producer`), { type: 'page', url: '/n/playout/overlay.html?channel=multiview' });
    // The engine's browser fetches the page from the hub, not from the files root.
    const page = [...b.kv.store].find(([key]) => key.startsWith(`gst/main/producer/ly=multiview=${OVERLAY_LAYER}=`))?.[1];
    assert.match(page?.pipeline ?? '', /(?:location|url)="http:\/\/127\.0\.0\.1:8080\/n\/playout\/overlay\.html\?channel=multiview"/);
    assert.deepEqual(await touched(b, async () => {}), [], 'a multiview in step writes nothing');

    // A fifth input: the grid grows, and the cells that were there only move.
    await b.write('playout/input/cam5', camera(5));
    await until(() => shown(b).length === 5, { what: 'the fifth input' });
    assert.deepEqual(shown(b).at(-1), ['cam5', 'Camera 5']);
    near(b.kv.store.get('playout/multiview/layer/1/transform').width, 1 / 3, 'nine cells');

    // A new name changes one label.
    assert.deepEqual(await touched(b, () => b.write('playout/input/cam2', { ...camera(2), name: 'Stage left' })), [2]);
    assert.deepEqual(shown(b)[1], ['cam2', 'Stage left']);
    // One more input: only its own cell is written.
    assert.deepEqual(await touched(b, () => b.write('playout/input/cam6', camera(6))), [6]);
    // Moved to the front: every cell before its old place shifts by one.
    assert.deepEqual(await touched(b, () => b.write('playout/input/cam3', { ...camera(3), order: 0, name: 'Aisle' })), [1, 2, 3]);
    assert.deepEqual(shown(b).map(([id]) => id), ['cam3', 'cam1', 'cam2', 'cam4', 'cam5', 'cam6']);

    // Removed: the ones after it move up, the last cell goes, and the grid shrinks again when four are left.
    await b.write('playout/input/cam1', undefined);
    await b.write('playout/input/cam2', undefined);
    await until(() => shown(b).length === 4, { what: 'the removed inputs' });
    assert.deepEqual(shown(b).map(([id]) => id), ['cam3', 'cam4', 'cam5', 'cam6']);
    near(b.kv.store.get('playout/multiview/layer/1/transform').width, 1 / 2, 'four cells');
    assert.equal([...b.kv.store.keys()].some((k) => /^playout\/multiview\/layer\/[5-9]\//.test(k)), false, 'nothing is left of the cells that went');

    // What somebody else puts on a cell is replaced; the program is never touched.
    await b.write('playout/multiview/layer/2/producer', { type: 'color', color: '#ff0000' });
    await until(() => shown(b)[1][0] === 'cam4', { what: 'the cell put back' });
    assert.equal([...b.kv.store.keys()].some((k) => k.startsWith('playout/main/layer/')), false);
  } finally {
    b.stop();
  }
});

test('backend multiview: a saved one follows the inputs from the start, with no command and no panel', async () => {
  const b = await startBackend({
    'channel/playout/main': CHANNEL,
    'channel/playout/wall': { ...CHANNEL, name: 'Wall', order: 1, tally: false, multiview: '1+4', overlay: true },
    'playout/input/cam1': camera(1),
    'playout/input/cam2': camera(2),
    'playout/wall/layer/1/producer': input('gone'),
    'playout/wall/layer/3/producer': input('gone'),
  });
  try {
    await until(() => shown(b, 'wall').length === 2, { what: 'the inputs there are now' });
    assert.deepEqual(shown(b, 'wall').map(([id]) => id), ['cam1', 'cam2']);
    near(b.kv.store.get('playout/wall/layer/1/transform').width, 2 / 3, 'its own layout');
    assert.equal(b.kv.store.has(`playout/wall/layer/${OVERLAY_LAYER}/producer`), false, 'no page before the engine says it has a browser');
    // The engine tells: the overlay page comes by itself, and goes when the engine cannot draw it.
    await b.kv.put('gst/main/status', { browser: 'cef' });
    await until(() => b.kv.store.has(`playout/wall/layer/${OVERLAY_LAYER}/producer`), { what: 'the overlay page' });
    await b.kv.put('gst/main/status', { browser: '' });
    await until(() => !b.kv.store.has(`playout/wall/layer/${OVERLAY_LAYER}/producer`), { what: 'the overlay page to go' });
    // Without a channel, the command changes the multiview there is.
    const reply = await b.run('multiview', { layout: 'auto' });
    assert.deepEqual([reply.channel, reply.layout], ['wall', '2x2']);
    assert.equal(b.kv.store.get('channel/playout/wall').overlay, true, 'the rest of the record is kept');
    assert.equal(b.kv.store.has('channel/playout/multiview'), false);
  } finally {
    b.stop();
  }
});

test('backend multiview: a cell takes the source aspect as soon as the input has one', async () => {
  const b = await startBackend({ 'channel/playout/main': CHANNEL, 'playout/input/cam1': camera(1) });
  try {
    await b.run('multiview', {});
    near(b.kv.store.get('playout/multiview/layer/1/transform').width, 0.5, 'the whole cell while the shape is unknown');
    await b.write('playout/input/cam1', { ...camera(1), aspect: 9 / 16 });
    await until(() => b.kv.store.get('playout/multiview/layer/1/transform').width < 0.2, { what: 'the portrait cell' });
    // 9:16 inside a 16:9 cell: full height, centred, 81/256 of the cell width.
    const t = b.kv.store.get('playout/multiview/layer/1/transform');
    const width = 0.5 * (9 / 16) / (16 / 9);
    near(t.width, width, 'the portrait keeps its aspect');
    near(t.height, 0.5, 'the portrait fills the cell height');
    near(t.x, (0.5 - width) / 2, 'the portrait is centred horizontally');
    near(t.y, 0, 'the portrait starts at the cell top');
  } finally {
    b.stop();
  }
});

test('backend multiview: the capture mode of a device wins over a stale source-aspect hint', async () => {
  const b = await startBackend({
    'channel/playout/main': CHANNEL,
    'gst/main/devices': [{ id: 'cam0', name: 'FaceTime', class: 'Video/Source', element: 'avfvideosrc', props: {}, caps: ['video/x-raw,width=1920,height=1080,framerate=30/1'] }],
    'playout/input/cam': { name: 'Cam', order: 0, kind: 'device', device: 'cam0', deviceMode: '1920x1080@30', aspect: 9 / 16, audio: { gain: 0, delay: 0 } },
  });
  try {
    await b.run('multiview', {});
    assert.deepEqual(b.kv.store.get('playout/multiview/layer/1/transform'), { x: 0, y: 0, width: 0.5, height: 0.5, opacity: 1 }, 'the whole 16:9 cell');
  } finally {
    b.stop();
  }
});

test('backend multiview: a program is not taken over', async () => {
  const b = await startBackend({ 'channel/playout/main': CHANNEL, 'playout/input/cam1': camera(1), 'playout/main/layer/1/producer': input('cam1') });
  try {
    await assert.rejects(b.run('multiview', { channel: 'main' }), (err) => err.code === 'invalid' && /is a program/.test(err.message));
    assert.equal('multiview' in b.kv.store.get('channel/playout/main'), false);
    assert.equal(b.kv.store.has('playout/main/layer/1/transform'), false);
    await assert.rejects(b.run('multiview', { layout: '5x5' }), (err) => err.code === 'invalid');
  } finally {
    b.stop();
  }
});

test('backend multiview: concurrent commands run one at a time on the serial queue', async () => {
  const b = await startBackend({ 'channel/playout/main': CHANNEL, 'playout/input/cam1': camera(1), 'playout/input/cam2': camera(2) });
  const write = b.kv.write; // the owner's own writes
  // A slow write would expose any interleaving: with one queue the whole first picture finishes before the second.
  b.kv.write = async (key, value, opts) => {
    if (key.startsWith('playout/multiview/layer/')) await settle(5);
    return write(key, value, opts);
  };
  try {
    const [first, second] = await Promise.all([b.run('multiview', { layout: '2x2' }), b.run('multiview', { layout: '1+4' })]);
    assert.deepEqual([first.layers, second.layers], [4, 5]);
    // The second command ran after the first: every cell is where its layout has it.
    for (const [i, rect] of layoutCells('1+4').slice(0, 2).entries()) {
      assert.deepEqual(b.kv.store.get(`playout/multiview/layer/${i + 1}/transform`), { ...rect, opacity: 1 }, `cell ${i + 1}`);
    }
  } finally {
    b.kv.write = write;
    b.stop();
  }
});
