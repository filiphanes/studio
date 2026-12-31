import assert from 'node:assert/strict';
import test from 'node:test';
import { matchKey } from '@studio/keyexpr';
import { activate } from '../backend.js';
import { createHttp } from '../http.js';
import { createTools } from '../tools.js';

const LYRICS = {
  id: 'lyrics',
  version: '1.0.0',
  manifest: {
    name: 'Lyrics',
    description: 'Words on screen',
    backend: 'backend.js',
    properties: { 'lyrics/index': { type: 'integer' }, 'lyrics/live': { type: 'object', readOnly: true } },
    commands: { next: { titleKey: 'commands.next', input: { type: 'object' } } },
    events: { error: {} },
    panels: [{ id: 'songs', module: 'panels/songs.js', icon: 'music' }],
    outputs: [{ id: 'lower', url: 'output.html?mode=lower' }],
  },
};
const CHAT = { id: 'chat', version: '1.0.0', manifest: { name: 'Chat' } };

/**
 * A stand-in for the hub: a KV map, a bus whose requests the test defines, and the handlers a backend
 * serves. `watches` keeps each watch's listener so a test can push a change into the window.
 */
function harness({ state = new Map(), requests = {} } = {}) {
  const served = new Map();
  const puts = [];
  const watches = [];
  const reads = []; // every storage read, by kind: what a tool costs in round-trips
  const match = (pattern) => [...state.keys()].filter((key) => matchKey(pattern, key));
  const ctx = {
    extension: { id: 'mcp', version: '1.0.0' },
    config: { watchMs: 5, limit: 100 },
    log() {},
    warn() {},
    kv: {
      fetch: async (key) => (reads.push(['fetch', key]), state.get(key)),
      keys: async (pattern) => (reads.push(['keys', pattern]), match(pattern)),
      fetchAll: async (pattern) => (reads.push(['fetchAll', pattern]), new Map(match(pattern).map((key) => [key, state.get(key)]))),
      put: async (key, value, opts) => {
        puts.push({ key, value, opts });
        state.set(key, value);
        return { ok: true, value, revision: '1' };
      },
      edit: async (key, change) => {
        const value = { ...state.get(key), ...change };
        state.set(key, value);
        return { ok: true, value, revision: '2' };
      },
      delete: async (key) => {
        state.delete(key);
        return { ok: true };
      },
      watch: (pattern, fn) => {
        watches.push({ pattern, fn });
        for (const [key, value] of state) if (matchKey(pattern, key)) fn(key, value, { initial: true, updated: 1 });
        const off = () => {};
        off.ready = Promise.resolve();
        return off;
      },
    },
    bus: {
      serve: (key, fn) => {
        served.set(key, fn);
        const stop = () => served.delete(key);
        stop.ready = Promise.resolve();
        return stop;
      },
      request: async (key, data) => (requests[key] ? requests[key](data) : { ok: true, key, data }),
    },
  };
  return { ctx, served, puts, watches, state, reads };
}

test('the catalog lists the extensions, their state and their commands', async () => {
  const state = new Map([
    ['catalog/lyrics', LYRICS],
    ['catalog/chat', CHAT],
    ['config/ext/chat', { enabled: false }],
  ]);
  const { ctx, reads } = harness({ state });
  const { handlers } = createTools(ctx);

  const index = await handlers.studio_catalog({});
  assert.deepEqual(reads.map(([kind]) => kind), ['fetchAll', 'fetchAll'], 'the index is two reads, however many extensions');
  assert.equal(index.count, 2);
  assert.deepEqual(index.extensions.map((e) => e.id), ['chat', 'lyrics']);
  assert.equal(index.extensions.find((e) => e.id === 'chat').enabled, false);
  assert.equal(index.extensions.find((e) => e.id === 'lyrics').enabled, true);

  const filtered = await handlers.studio_catalog({ q: 'next' }); // a command id is part of the entry
  assert.deepEqual(filtered.extensions.map((e) => e.id), ['lyrics']);
  assert.equal((await handlers.studio_catalog({ q: 'true' })).count, 0, 'q searches words, not the JSON of the entry');
  assert.equal((await handlers.studio_catalog({ q: 'WORDS ON' })).count, 1, 'the description, case ignored');

  reads.length = 0;
  const one = await handlers.studio_catalog({ ext: 'lyrics' });
  assert.deepEqual(reads, [['fetch', 'catalog/lyrics'], ['fetch', 'config/ext/lyrics']], 'one extension is two gets');
  assert.equal(one.id, 'lyrics');
  assert.equal(one.commands[0].key, 'lyrics/@command/next');
  assert.deepEqual(one.keys.map((k) => [k.address, k.readOnly]), [['lyrics/index', false], ['lyrics/live', true]]);
  await assert.rejects(handlers.studio_catalog({ ext: 'nope' }), (err) => err.code === 'not-found');
  await assert.rejects(handlers.studio_catalog({ ext: 'pending' }), (err) => err.code === 'not-found');
  await assert.rejects(handlers.studio_catalog({ ext: 'lyrics/../chat' }), (err) => err.code === 'not-found');
  assert.equal((await handlers.studio_catalog({ ext: 'chat' })).enabled, false);
});

test('get reads one key or a pattern, and refuses a bad key', async () => {
  const state = new Map([
    ['lyrics/index', 3],
    ['lyrics/live', { text: 'hi' }],
    ['chat/message/a', { text: 'a' }],
  ]);
  const { ctx, reads } = harness({ state });
  const { handlers } = createTools(ctx);

  assert.deepEqual(await handlers.studio_get({ key: 'lyrics/index' }), { key: 'lyrics/index', found: true, value: 3 });
  assert.deepEqual(await handlers.studio_get({ key: 'missing/key' }), { key: 'missing/key', found: false, value: null });
  const pattern = await handlers.studio_get({ key: 'lyrics/**' });
  assert.equal(pattern.count, 2);
  assert.deepEqual(Object.keys(pattern.values), ['lyrics/index', 'lyrics/live']);
  assert.deepEqual(pattern.values['lyrics/live'], { text: 'hi' });
  reads.length = 0;
  const capped = await handlers.studio_get({ key: 'lyrics/**', limit: 1 });
  assert.deepEqual([capped.count, capped.truncated, Object.keys(capped.values)], [2, true, ['lyrics/index']]);
  assert.deepEqual(reads, [['fetchAll', 'lyrics/**']], 'a pattern is one read');
  await assert.rejects(handlers.studio_get({ key: 'not a key' }), (err) => err.code === 'invalid');
});

test('put writes, merges and deletes through the owner', async () => {
  const { ctx, puts, state } = harness();
  const { handlers } = createTools(ctx);

  await handlers.studio_put({ key: 'lyrics/index', value: 4 });
  assert.equal(puts[0].opts, undefined);
  await handlers.studio_put({ key: 'lyrics/live', value: { text: 'b' }, merge: true });
  assert.deepEqual(puts[1].opts, { merge: true });
  state.set('lyrics/index', 4);
  assert.deepEqual(await handlers.studio_put({ key: 'lyrics/index', delete: true }), { key: 'lyrics/index', reply: { ok: true } });
  assert.equal(state.has('lyrics/index'), false);
  await assert.rejects(handlers.studio_put({ key: 'lyrics/index' }), (err) => err.code === 'invalid');

  // A document has no owner to merge it.
  state.set('config/ext/lyrics', { enabled: false, folder: 'songs' });
  puts.length = 0;
  assert.deepEqual((await handlers.studio_put({ key: 'config/ext/lyrics', value: { enabled: true }, merge: true })).reply.value, { enabled: true, folder: 'songs' });
  assert.deepEqual(puts, []);
});

test('an extension that could not be read is not one that is missing', async () => {
  const { ctx } = harness({ state: new Map([['catalog/lyrics', LYRICS]]) });
  const { handlers } = createTools(ctx);
  await assert.rejects(handlers.studio_catalog({ ext: 'nobody' }), { code: 'not-found' });
  ctx.kv.fetch = async () => Promise.reject(Object.assign(new Error('timed out'), { code: 'timeout' }));
  await assert.rejects(handlers.studio_catalog({ ext: 'lyrics' }), { code: 'timeout' });
});

test('request and call send to the bus key they name', async () => {
  const requests = {
    'lyrics/@search': (data) => ({ hits: [data.q] }),
    'lyrics/@command/next': (arg) => ({ stepped: arg?.step ?? 1 }),
  };
  const { handlers } = createTools(harness({ requests }).ctx);

  assert.deepEqual(await handlers.studio_request({ key: 'lyrics/@search', data: { q: 'grace' } }), {
    key: 'lyrics/@search',
    reply: { hits: ['grace'] },
  });
  assert.deepEqual(await handlers.studio_call({ command: 'lyrics.next', arg: { step: 2 } }), {
    command: 'lyrics.next',
    key: 'lyrics/@command/next',
    reply: { stepped: 2 },
  });
  await assert.rejects(handlers.studio_call({ command: 'nodot' }), (err) => err.code === 'invalid');
  await assert.rejects(handlers.studio_call({ command: 'lyrics.' }), (err) => err.code === 'invalid');
});

test('watch reports the replay and what changes inside the window', async () => {
  const { ctx, watches } = harness({ state: new Map([['lyrics/index', 1]]) });
  const { handlers } = createTools(ctx);
  const pending = handlers.studio_watch({ pattern: 'lyrics/**', ms: 20 });
  assert.equal(watches[0].pattern, 'lyrics/**');
  watches[0].fn('lyrics/live', { text: 'x' }, { updated: 2 });
  const seen = await pending;
  assert.equal(seen.ms, 20);
  assert.deepEqual(seen.entries.map((e) => [e.key, e.initial]), [['lyrics/index', true], ['lyrics/live', false]]);
});

test('the HTTP route answers JSON-RPC, accepts notifications and refuses other methods', async () => {
  const state = new Map([['catalog/lyrics', LYRICS]]);
  const { ctx, served } = harness({ state });
  await activate(ctx);
  const http = served.get('ext/mcp/@http');
  assert.ok(http);

  const post = (body) => http({ method: 'POST', path: '/', body });

  const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  assert.equal(init.status, 200);
  assert.equal(init.body.result.protocolVersion, '2025-03-26');
  assert.equal(init.body.result.serverInfo.name, 'studio-mcp');
  assert.match(init.body.result.instructions, /studio_catalog/);

  assert.deepEqual(await post({ jsonrpc: '2.0', method: 'notifications/initialized' }), { status: 202 });

  const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const names = list.body.result.tools.map((t) => t.name);
  assert.deepEqual(names, ['studio_catalog', 'studio_get', 'studio_put', 'studio_watch', 'studio_request', 'studio_call']);
  for (const tool of list.body.result.tools) {
    assert.ok(tool.description.length < 160, `${tool.name} keeps its description to one sentence`);
    assert.equal(tool.description.at(-1), '.');
    assert.equal(tool.inputSchema.type, 'object');
  }

  const call = await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'studio_catalog', arguments: {} } });
  assert.equal(JSON.parse(call.body.result.content[0].text).extensions[0].id, 'lyrics');

  const missing = await post({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'nope', arguments: {} } });
  assert.equal(missing.body.error.code, -32602);
  const unknown = await post({ jsonrpc: '2.0', id: 5, method: 'nope' });
  assert.equal(unknown.body.error.code, -32601);

  const batch = await post([{ jsonrpc: '2.0', id: 6, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }]);
  assert.equal(batch.body.length, 1);
  assert.deepEqual(batch.body[0].result, {});

  assert.equal((await http({ method: 'GET', path: '/' })).status, 405);
  assert.equal((await http({ method: 'DELETE', path: '/' })).status, 405);
});

test('a body that is not JSON is a parse error, not a crash', async () => {
  const post = createHttp(async () => assert.fail('dispatch must not run'));
  const res = await post({ body: 'not json' });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, -32700);
  assert.equal((await post({ body: null })).body.error.code, -32600);
});

test('a batch runs its messages together and answers in order', async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const started = [];
  const post = createHttp(async (m) => {
    started.push(m.id);
    if (m.id === 1) await gate; // the first waits until the second has started
    return { jsonrpc: '2.0', id: m.id, result: {} };
  });
  const pending = post({ body: [{ id: 1 }, { id: 2 }] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, [1, 2]);
  release();
  assert.deepEqual((await pending).body.map((r) => r.id), [1, 2]);
});
