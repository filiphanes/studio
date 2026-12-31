/**
 * The node contract (docs/MESH.md "Node contract"), checked the same way against each kind of owner: a Node backend
 * (sdk/node), gst-host (Rust) and dmx-host (C), with the agent's own services beside them. Each answers a set request
 * with `{ ok, value, revision }` (a string revision, a new one on every accepted set, the same value again too), takes
 * `delete`, `merge`, `create`, `check`, `lead` and `startAt` and refuses any other parameter (`unsupported`), refuses a key that its
 * manifest does not declare (`invalid`), and refuses with the codes of public/codes.js as strings. Each holds its leadership token `lead/<address>/<rank>/<zid>`. An owner with keys that can be held
 * holds them for a playback and lets them go back ("Held values" there).
 *
 *   cargo dist && make -C ext/gst/engine && make -C ext/dmx/engine && node test/run.mjs test/contract.test.mjs
 *   (HUB_BIN, GST_HOST_BIN and DMX_HOST_BIN override the installed programs)
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '../public/bus-client.js';
import { CODES } from '../public/codes.js';
import { BIN, ROOT, exited, freePort, until, wait } from './helpers/browser-harness.mjs';
import { SKIP, startEngine } from './helpers/engines.mjs';

const NAMESPACE = 'show-contract';

/** What a KV read found, as JSON has it. */
const plain = (found) => (found instanceof Map ? Object.fromEntries(found) : found);

/** A Node owner of the smallest kind: a record, a bounded number, a read-only status, a command, and one that reads the KV with `ctx.kv`. */
async function writeProbe(dir) {
  await fsp.mkdir(dir, { recursive: true });
  const manifest = {
    id: 'probe',
    name: 'Probe',
    version: '1.0.0',
    enabled: true,
    backend: 'backend.js',
    properties: {
      'probe/rec/*': { type: 'object', properties: { name: { type: 'string' }, size: { type: 'object' } } },
      'probe/level': { type: 'number', minimum: 0, maximum: 1, hold: { mix: 'fader' } },
      'probe/status': { type: 'object', readOnly: true },
    },
    commands: { go: { input: { type: 'object' } }, read: { input: { type: 'object' }, output: {} } },
  };
  await fsp.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  await fsp.writeFile(
    path.join(dir, 'backend.js'),
    `const plain = ${plain};
export async function activate({ kv, params, commands }) {
  await params.start();
  await params.set('probe/status', { up: true });
  await commands.registerAll({ go: async () => null, read: async ({ how, key }) => plain(await kv[how](key)) });
}
`,
  );
}

/** The hub, which stores the domains of the engines started beside it (STUDIO_DOMAINS). */
async function startAgent(t) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-contract-'));
  const extDir = path.join(home, 'ext');
  await writeProbe(path.join(extDir, 'probe'));
  const port = await freePort();
  let log = '';
  const proc = spawn(BIN, [], {
    env: { ...process.env, PORT: String(port), ZENOH_PORT: '0', ZENOH_WS_PORT: '0', ZENOH_REST_PORT: '0', ZENOH_SCOUTING: '0', STUDIO_MDNS: '0', STUDIO_ROOT: ROOT, STUDIO_HOME: home, STUDIO_EXT_DIR: extDir, STUDIO_WATCH_MS: '0', STUDIO_DOMAINS: 'gst,dmx', STUDIO_NAMESPACE: NAMESPACE, STUDIO_NAME: 'agent' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => (log += d));
  proc.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${base}/api/info`).catch(() => ({}))).ok, { what: `agent HTTP\n${log}`, timeout: 20_000 });
  const info = await (await fetch(`${base}/api/info`)).json();
  const bus = new BusClient(null, { hub: base, name: 'contract-test' }).connect();
  t.after(async () => {
    bus.close();
    if (proc.exitCode == null) {
      proc.kill('SIGINT');
      await exited(proc);
      if (proc.exitCode == null) proc.kill('SIGKILL');
    }
    await fsp.rm(home, { recursive: true, force: true });
  });
  await until(() => bus.status === 'online', { timeout: 10_000, what: 'bus online' });
  return { base, home, bus, endpoint: `tcp/127.0.0.1:${info.zenoh.port}`, namespace: NAMESPACE, log: () => log };
}

/** A refusal: `{ message, code }` with `code` one of CODES, a string. */
async function refused(promise, code, what) {
  const err = await promise.then(
    () => null,
    (e) => e,
  );
  assert.ok(err, `${what}: refused`);
  assert.equal(typeof err.code, 'string', `${what}: a string code (${err.code})`);
  assert.ok(Object.hasOwn(CODES, err.code), `${what}: a code of codes.js (${err.code})`);
  assert.equal(err.code, code, `${what}: ${err.message}`);
  assert.equal(typeof err.message, 'string');
}

/**
 * The checks every owner passes. `o`: `key` (a record it takes), `value` and `patch` (a merge of it, applied as
 * `merged`), `readOnly` (a key it writes alone), `bad` ([key, value] it refuses as invalid), `undeclared` (misspelt keys: a
 * collection, a field and one below a value), `command` (one it serves, if any, run with `commandArg`).
 */
async function conforms(bus, o) {
  const set = (value, opts) => bus.kv.put(o.key, value, opts);
  const raw = (value, parameters) => bus.request(`set/${o.key}`, value, { parameters });

  // A key nobody holds yet is created; a second create finds it.
  await bus.kv.delete(o.key).catch(() => {});
  const created = await set(o.value, { create: true });
  assert.equal(created.ok, true);
  assert.deepEqual(created.value, o.value);
  assert.match(created.revision, /^\d+$/, 'a revision is a decimal string');
  await refused(set(o.value, { create: true }), 'exists', `${o.key} created twice`);

  // Every accepted set is a write: the same value again has a new revision.
  const again = await set(o.value);
  assert.notEqual(again.revision, created.revision, `${o.key}: the same value again is a new write`);
  assert.ok(BigInt(again.revision) > BigInt(created.revision), `${o.key}: revisions grow`);

  // merge applies the payload to the current value (RFC 7386); a merge is an object.
  const merged = await set(o.patch, { merge: true });
  assert.deepEqual(merged.value, o.merged, `${o.key} merged`);
  assert.deepEqual(await until(async () => bus.kv.fetch(o.key).catch(() => null), { what: `${o.key} stored` }) && (await bus.kv.fetch(o.key)), o.merged);
  await refused(set([1, 2], { merge: true }), 'invalid', `${o.key}: a merge that is not an object`);

  // lead is taken; any other parameter is refused, and so is delete with merge or create.
  assert.equal((await raw(o.merged, 'lead=nobody')).ok, true);
  await refused(raw(o.merged, 'expect=0'), 'unsupported', `${o.key}?expect`);
  await refused(raw(o.merged, 'frobnicate'), 'unsupported', `${o.key}?frobnicate`);
  await refused(raw(null, 'delete;merge'), 'invalid', `${o.key}?delete;merge`);

  // check: what would be answered, with nothing applied or written.
  const stored = await bus.kv.fetchEntry(o.key);
  assert.deepEqual(await raw(o.value, 'check'), { ok: true, value: o.value, revision: null }, `${o.key}?check`);
  assert.deepEqual(await raw(o.patch, 'merge;check'), { ok: true, value: o.merged, revision: null }, `${o.key}?merge;check`);
  assert.deepEqual(await raw(null, 'delete;check'), { ok: true, value: null, revision: null }, `${o.key}?delete;check`);
  await refused(raw(o.value, 'create;check'), 'exists', `${o.key}?create;check`);
  await refused(bus.request(`set/${o.bad[0]}`, o.bad[1], { parameters: 'check' }), 'invalid', `${o.bad[0]}?check`);
  await refused(bus.request(`set/${o.readOnly}`, { x: 1 }, { parameters: 'check' }), 'read-only', `${o.readOnly}?check`);
  assert.deepEqual(await bus.kv.fetchEntry(o.key), stored, `${o.key}: a check writes nothing`);

  // startAt: applied at that instant of the show clock and answered then; requests of one instant in arrival order.
  const at = bus.now() + 400;
  const held = [set(o.value, { startAt: at }), set(o.patch, { merge: true, startAt: at })].map((p) => p.then((r) => ({ ...r, at: bus.now() })));
  await wait(200);
  assert.deepEqual(await bus.kv.fetch(o.key), o.merged, `${o.key}: nothing changes before startAt`);
  assert.equal((await set(o.merged)).ok, true, `${o.key}: another request is not held up`);
  const [first, second] = await Promise.all(held);
  assert.ok(first.at >= at - 5 && first.at < at + 250, `${o.key}: answered ${Math.round(first.at - at)} ms after its startAt`);
  assert.deepEqual([first.value, second.value], [o.value, o.merged], `${o.key}: in arrival order`);
  await refused(raw(o.merged, 'startAt=soon'), 'invalid', `${o.key}?startAt=soon`);
  await refused(raw(o.merged, `startAt=${bus.now() + 600_000}`), 'invalid', `${o.key}?startAt in ten minutes`);

  await refused(bus.kv.put(o.readOnly, { x: 1 }), 'read-only', o.readOnly);
  await refused(bus.kv.put(...o.bad), 'invalid', o.bad[0]);

  // A key that the manifest does not declare: nobody would ever read it, so it is not answered with ok.
  assert.equal((await set(o.value)).ok, true);
  for (const key of o.undeclared) {
    await refused(bus.kv.put(key, o.value), 'invalid', key);
    await refused(bus.request(`set/${key}`, o.value, { parameters: 'check' }), 'invalid', `${key}?check`);
    await refused(bus.kv.put(key, o.patch, { merge: true }), 'invalid', `${key}?merge`);
    assert.equal(await bus.kv.fetch(key), undefined, `${key} is not stored`);
  }

  // delete answers with a null value and a revision.
  const deleted = await bus.kv.delete(o.key);
  assert.equal(deleted.ok, true);
  await until(async () => (await bus.kv.fetch(o.key).catch(() => null)) == null, { what: `${o.key} deleted` });

  if (o.command) {
    const run = (parameters) => bus.request(o.command, o.commandArg ?? null, parameters ? { parameters } : undefined);
    await run();
    assert.equal(await run('check'), null, `${o.command}?check`);
    await refused(run('startAt=soon'), 'invalid', `${o.command}?startAt=soon`);
    await refused(run('expect=1'), 'unsupported', `${o.command}?expect`);
  }
}

/**
 * The checks of every owner whose keys can be held: `key` is a number from 0 to 1 that starts at 0.8. The playbacks are written
 * here, as the Rundown writes them.
 */
async function holds(bus, key) {
  const id = (name) => `contract/${name}`;
  const playback = (name, record) => bus.kv.store(`playback/${id(name)}`, record);
  const start = (value, more) => ({ band: 'cue', startedAt: Math.round(bus.now()), then: [{ to: key, value }], ...more });
  const near = (a, b) => typeof a === 'number' && Math.abs(a - b) < 0.005;
  const get = (k) => bus.kv.fetch(k).catch(() => undefined);
  const reads = (value, what) => until(async () => near(await get(key), value), { timeout: 5000, what: `${key} = ${value}, ${what}` });
  const record = (test, what) => until(async () => test(await get(`held/${key}`)), { timeout: 5000, what: `held/${key}: ${what}` });
  await bus.kv.put(key, 0.8);
  await reads(0.8, 'to begin with');

  // Two playbacks: the one that started last is on top, and each uncovers what is beneath it.
  const one = start(0.4);
  await playback('one', one);
  await reads(0.4, 'held');
  await record((h) => near(h?.under, 0.8) && JSON.stringify(h.by) === JSON.stringify([id('one')]), 'what is beneath, and who holds it');
  await wait(20);
  const two = start(0.2);
  await playback('two', two);
  await reads(0.2, 'held by the second');
  await record((h) => JSON.stringify(h?.by) === JSON.stringify([id('one'), id('two')]), 'the topmost last');
  await playback('two', { ...two, releasedAt: Math.round(bus.now()) });
  await reads(0.4, 'back at the first');

  // A set request is a hand: it counts at once and goes with what it stands in for.
  await bus.kv.put(key, 0.6);
  await reads(0.6, 'by hand');
  await record((h) => near(h?.under, 0.8) && near(h.hand?.[id('one')]?.value, 0.6), 'the hand');
  await playback('one', { ...one, releasedAt: Math.round(bus.now()) });
  await reads(0.8, 'back at what was beneath');
  await record((h) => h == null, 'gone with what held it');

  // One key is let go while its playback lasts.
  const three = start(0.1);
  await playback('three', three);
  await reads(0.1, 'held again');
  await refused(bus.kv.put(`held/${key}`, { by: ['x/y'] }), 'unsupported', `held/${key} written as a whole`);
  await bus.kv.delete(`held/${key}`);
  await reads(0.8, 'let go');
  await refused(bus.kv.delete(`held/${key}`), 'not-found', `held/${key}, which nothing holds`);
  await playback('three', undefined);

  // A formula: over the value beneath, from a value that anybody writes. The result is kept in the range of the key.
  const source = 'config/contract/share';
  await bus.kv.store(source, { of: 0.5 });
  const four = start(0, { in: { share: `${source}#of` }, then: [{ to: key, formula: 'under * share' }] });
  await playback('four', four);
  await reads(0.4, 'half of what is beneath');
  await bus.kv.store(source, { of: 2 });
  await reads(1, 'as much as it takes');
  await playback('four', { ...four, releasedAt: Math.round(bus.now()) });
  await reads(0.8, 'back again');
  for (const name of ['one', 'two', 'four']) await playback(name, undefined);
}

test('every owner keeps the node contract: Node, gst-host, dmx-host and the agent', { timeout: 150_000, skip: SKIP }, async (t) => {
  const agent = await startAgent(t);
  const { bus } = agent;
  const gstLog = startEngine(t, agent, 'gst', { STUDIO_GST_NODE: 'c', STUDIO_FILES_DIR: path.join(agent.home, 'files') });
  const dmxLog = startEngine(t, agent, 'dmx');
  await until(async () => (await bus.kv.fetch('probe/status').catch(() => null))?.up, { timeout: 30_000, what: `the probe up\n${agent.log()}` });
  await until(async () => (await bus.kv.fetch('gst/c/status').catch(() => null)) ?? null, { timeout: 30_000, what: `gst/c/status\n${gstLog()}` });
  await until(async () => (await bus.kv.fetch('dmx/status').catch(() => null)) ?? null, { timeout: 30_000, what: `dmx/status\n${dmxLog()}` });

  await t.test('a Node owner', () =>
    conforms(bus, {
      key: 'probe/rec/a',
      value: { name: 'A', size: { w: 1, h: 2 } },
      patch: { name: null, size: { h: 3 } },
      merged: { size: { w: 1, h: 3 } },
      readOnly: 'probe/status',
      bad: ['probe/level', 'loud'],
      undeclared: ['probe/rce/a', 'probe/rec/a/nmae', 'probe/levle'],
      command: 'probe/@command/go',
      commandArg: {},
    }));

  const bars = { owner: 'test', id: 'bars', pipeline: 'videotestsrc is-live=true', has_video: true, has_audio: false };
  await t.test('gst-host', () =>
    conforms(bus, {
      key: 'gst/c/producer/bars',
      value: bars,
      patch: { pipeline: 'videotestsrc is-live=true pattern=ball' },
      merged: { ...bars, pipeline: 'videotestsrc is-live=true pattern=ball' },
      readOnly: 'gst/c/status',
      bad: ['gst/c/producer/other', { ...bars, id: 'mismatch' }],
      undeclared: ['gst/c/producr/bars', 'gst/c/producer/bars/pipelin', 'gst/c/producer/bars/transport/x'],
    }));

  await t.test('dmx-host', () =>
    conforms(bus, {
      key: 'dmx/preset/9',
      value: { name: 'Nine', image: '', values: [] },
      patch: { name: 'Neun' },
      merged: { name: 'Neun', image: '', values: [] },
      readOnly: 'dmx/status',
      bad: ['dmx/gm', 'full'],
      undeclared: ['dmx/prest/9', 'dmx/preset/9/nmae', 'dmx/gmm'],
      command: 'dmx/@command/release',
    }));

  await t.test('a Node owner holds a value and lets it go back', () => holds(bus, 'probe/level'));
  await t.test('dmx-host holds a value and lets it go back', () => holds(bus, 'dmx/gm'));

  await t.test('a panel and a Node backend read the KV by the same names', async () => {
    const panel = bus.scope().kv;
    await panel.put('probe/rec/read', { name: 'R' });
    const { revision } = await bus.kv.fetchEntry('probe/rec/read');
    const found = {
      fetch: ['probe/rec/read', { name: 'R' }],
      fetchEntry: ['probe/rec/read', { value: { name: 'R' }, revision }],
      fetchAll: ['probe/rec/*', { 'probe/rec/read': { name: 'R' } }],
      fetchEntries: ['probe/rec/*', { 'probe/rec/read': { value: { name: 'R' }, revision } }],
      keys: ['probe/rec/*', ['probe/rec/read']],
    };
    for (const [how, [key, want]] of Object.entries(found)) {
      assert.deepEqual(plain(await panel[how](key)), want, `${how} in a panel`);
      assert.deepEqual(await bus.request('probe/@command/read', { how, key }), want, `${how} in a backend`);
    }
  });

  await t.test('the agent refuses with the same codes', async () => {
    await refused(bus.request('hub/ext/forget', {}), 'invalid', 'hub/ext/forget without an id');
    await refused(bus.request('hub/ext/restart', { id: 'nobody' }), 'not-found', 'hub/ext/restart of an extension nobody has');
  });

  await t.test('each holds its leadership token lead/<address>/<rank>/<zid>', async () => {
    const seen = [];
    const off = bus.alive('lead/**', (key, alive) => alive && seen.push(key));
    t.after(() => off?.());
    await until(() => seen.some((k) => /^lead\/gst\/c\/7\/[0-9a-f]+$/.test(k)) && seen.some((k) => /^lead\/dmx\/7\/[0-9a-f]+$/.test(k)) && seen.some((k) => /^lead\/probe\/\d+\/[0-9a-f]+$/.test(k)), {
      timeout: 10_000,
      what: `the lead tokens: ${JSON.stringify(seen)}`,
    });
  });
});
