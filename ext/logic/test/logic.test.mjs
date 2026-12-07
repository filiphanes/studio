/**
 * Logic backend: a reactive function discovers its dependencies on the first run, watches them and
 * writes the keys returned by the body. Runs a real hub in a scratch home; no browser needed.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '../../../public/bus-client.js';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-hub'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function until(fn, { timeout = 15_000, interval = 50, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await wait(interval);
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}

async function startHub() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-logic-'));
  const port = await freePort();
  let log = '';
  const hub = spawn(BIN, [], {
    env: {
      ...process.env,
      PORT: String(port),
      ZENOH_PORT: '0',
      ZENOH_WS_PORT: '0',
      ZENOH_REST_PORT: '0',
      ZENOH_SCOUTING: '0',
      STUDIO_MDNS: '0',
      STUDIO_ROOT: ROOT,
      STUDIO_HOME: home,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hub.stdout.on('data', (d) => (log += String(d)));
  hub.stderr.on('data', (d) => (log += String(d)));
  try {
    await until(async () => (await fetch(`http://127.0.0.1:${port}/api/info`)).ok, { what: 'hub HTTP' });
  } catch (err) {
    hub.kill('SIGKILL');
    await fs.rm(home, { recursive: true, force: true });
    throw new Error(`${err.message}\n${log}`);
  }
  return {
    port,
    logs: () => log,
    async stop() {
      if (hub.exitCode == null) {
        hub.kill('SIGINT');
        await Promise.race([once(hub, 'exit'), wait(3000)]);
        if (hub.exitCode == null) hub.kill('SIGKILL');
      }
      await fs.rm(home, { recursive: true, force: true });
    },
  };
}

const rule = (patch = {}) => ({
  name: 'House follow',
  enabled: true,
  code: "return { 'probe/house': input['probe/fader'] * 0.7 };",
  ...patch,
});

const status = (bus) => bus.request('logic/status', null, { timeout: 2000 });

test('logic: first run discovers dependencies; KV and bus outputs react to changes', { timeout: 60_000 }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` });
  await bus.connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });

  await until(async () => (await bus.kv.fetch('ext/logic'))?.status === 'running', { what: 'logic backend' });
  await bus.kv.put('logic/rule/house', rule());
  await until(async () => {
    const s = await status(bus);
    return s.rules.house?.compiled === true && s.rules.house?.deps?.some((d) => d.address === 'probe/fader' && d.ready);
  }, { what: 'dependency discovery' });
  assert.equal(await bus.kv.fetch('probe/house'), undefined, 'a missing dependency does not produce an output');
  await bus.kv.set('probe/fader', 0.5);
  await until(async () => (await bus.kv.fetch('probe/house')) === 0.35, { what: 'rule output' });

  const tested = await bus.request('command/logic/test', { id: 'house' }, { timeout: 5000 });
  assert.equal(tested.ok, true);
  assert.deepEqual(tested.outputs, [{ kind: 'kv', address: 'probe/house', value: 0.35 }]);
  assert.equal(await bus.kv.fetch('probe/house'), 0.35, 'test does not write outputs');

  await bus.kv.put('logic/rule/house', rule({ code: "return { 'probe/house': input['probe/fader'] * 0.5 };" }));
  await until(async () => {
    const s = await status(bus);
    return s.rules.house?.compiled === true && s.rules.house?.lastError == null && s.rules.house?.deps?.[0]?.ready;
  }, { what: 'recompiled rule' });
  await bus.kv.set('probe/fader', 0.8);
  await until(async () => (await bus.kv.fetch('probe/house')) === 0.4, { what: 'new rule output' });

  // A disabled rule does not react, but Run now still executes it.
  await bus.kv.put('logic/rule/house', rule({ enabled: false, code: "return { 'probe/house': input['probe/fader'] * 0.5 };" }));
  await until(async () => (await status(bus)).rules.house?.enabled === false, { what: 'disabled rule' });
  await bus.kv.set('probe/fader', 0.2);
  await wait(200);
  assert.equal(await bus.kv.fetch('probe/house'), 0.4);
  const run = await bus.request('command/logic/run', { id: 'house' }, { timeout: 5000 });
  assert.equal(run.ok, true);
  assert.equal(await bus.kv.fetch('probe/house'), 0.1);

  // Bus input and bus output: the first bus message is the dependency's first value.
  await bus.kv.put('logic/rule/bus', rule({
    name: 'Bus double',
    code: "return { 'bus:probe/out': input['bus:probe/in'] * 2 };",
  }));
  await until(async () => (await status(bus)).rules.bus?.compiled === true, { what: 'bus rule compiled' });
  const got = new Promise((resolve) => {
    const off = bus.subscribe('probe/out', (value) => {
      off();
      resolve(value);
    });
  });
  bus.publish('probe/in', 21);
  assert.equal(await got, 42);
  // A bus output is also served: a get on its key answers the last value published there.
  assert.equal(await bus.request('probe/out', null, { timeout: 2000 }), 42);

  // Every function is callable as a query: a dry run with the caller's inputs, nothing written.
  const called = await bus.request('logic/fn/house', { input: { 'probe/fader': 2 } }, { timeout: 5000 });
  assert.equal(called.ok, true);
  assert.deepEqual(called.outputs, [{ kind: 'kv', address: 'probe/house', value: 1 }]);
  assert.equal(await bus.kv.fetch('probe/house'), 0.1, 'a function query writes nothing');
  await assert.rejects(bus.request('logic/fn/nope', null, { timeout: 5000 }), (err) => err.code === 404);

  // No dependencies: the function runs once on load and writes its output.
  await bus.kv.put('logic/rule/static', { name: 'Static', enabled: true, code: "return { 'probe/static': 7 };" });
  await until(async () => (await bus.kv.fetch('probe/static')) === 7, { what: 'dependency-free rule' });

  // A syntax error is visible in status and Test reports it; the rule does not run.
  await bus.kv.put('logic/rule/house', rule({ code: 'return {' }));
  await until(async () => (await status(bus)).rules.house?.compiled === false, { what: 'compile error' });
  const failed = await bus.request('command/logic/test', { id: 'house' }, { timeout: 5000 });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /Unexpected end of input/);

  assert.equal(await bus.kv.fetch('probe/house'), 0.1, 'the failed rule did not write');
});

test('logic: "<key>#<path>" reads a field and merges a written field into its record', { timeout: 60_000 }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` });
  await bus.connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(async () => (await bus.kv.fetch('ext/logic'))?.status === 'running', { what: 'logic backend' });

  await bus.kv.put('probe/rec', { gate: { open: -40, close: -50 }, label: 'Host' });
  await bus.kv.put('probe/src', { level: { db: -12 } });
  await bus.kv.put('logic/rule/field', {
    name: 'Field link',
    enabled: true,
    code: "return { 'probe/rec#gate.open': input['probe/src#level.db'], 'probe/rec#gate.close': input['probe/src#level.db'] - 10 };",
  });
  // Both fields land in one merged write; the rest of the record is kept.
  await until(async () => (await bus.kv.fetch('probe/rec'))?.gate?.open === -12, { what: 'field write' });
  assert.deepEqual(await bus.kv.fetch('probe/rec'), { gate: { open: -12, close: -22 }, label: 'Host' });

  // A change elsewhere in the source record still re-runs the rule; an unchanged field is not rewritten.
  await bus.kv.put('probe/src', { level: { db: -6 } });
  await until(async () => (await bus.kv.fetch('probe/rec'))?.gate?.open === -6, { what: 'field follows' });
  await bus.kv.put('probe/rec', { ...(await bus.kv.fetch('probe/rec')), label: 'Guest' }); // an operator edit
  await wait(200);
  assert.deepEqual(await bus.kv.fetch('probe/rec'), { gate: { open: -6, close: -16 }, label: 'Guest' }, 'the merge keeps other edits');

  const tested = await bus.request('command/logic/test', { id: 'field' }, { timeout: 5000 });
  assert.equal(tested.ok, true);
  assert.deepEqual(tested.outputs, [
    { kind: 'kv', address: 'probe/rec', path: 'gate.open', value: -6 },
    { kind: 'kv', address: 'probe/rec', path: 'gate.close', value: -16 },
  ]);

  // A field write never creates a missing record: the error shows in status.
  await bus.kv.put('logic/rule/orphan', { name: 'Orphan', enabled: true, code: "return { 'probe/none#x': 1 };" });
  await until(async () => /not a record/.test((await status(bus)).rules.orphan?.lastError?.message ?? ''), { what: 'missing record error' });
  assert.equal(await bus.kv.fetch('probe/none'), undefined);
});

test('logic: one batch isolates a throwing rule and a timed-out rule', { timeout: 60_000 }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` });
  await bus.connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });

  await until(async () => (await bus.kv.fetch('ext/logic'))?.status === 'running', { what: 'logic backend' });
  const rules = {
    a: "return { 'probe/a': input['probe/batch'] };",
    b: "const v = input['probe/batch']; if (v !== undefined) while (true) {} return { 'probe/b': v };",
    c: "return { 'probe/c': input['probe/batch'] * 2 };",
    d: "const v = input['probe/batch']; if (v === undefined) return {}; return { 'probe/d': missingName };",
    e: "return { 'probe/e': input['probe/batch'] + 10 };",
  };
  for (const [id, code] of Object.entries(rules)) await bus.kv.put(`logic/rule/${id}`, { name: id, enabled: true, code });
  await until(async () => {
    const s = await status(bus);
    return Object.keys(rules).every((id) => s.rules[id]?.compiled === true && s.rules[id]?.deps?.[0]?.ready === true);
  }, { what: 'all rules waiting on the shared dependency' });
  assert.equal(await bus.kv.fetch('probe/a'), undefined, 'a missing dependency does not run');

  await bus.kv.set('probe/batch', 1);
  await until(async () => (await bus.kv.fetch('probe/a')) === 1 && (await bus.kv.fetch('probe/c')) === 2 && (await bus.kv.fetch('probe/e')) === 11, { what: 'healthy rules around the failures' });
  await until(async () => {
    const s = await status(bus);
    return s.rules.b?.lastError?.message === 'the function timed out' && /missingName is not defined/.test(s.rules.d?.lastError?.message ?? '');
  }, { what: 'per-rule errors' });
  assert.equal(await bus.kv.fetch('probe/b'), undefined);
  assert.equal(await bus.kv.fetch('probe/d'), undefined);

  // The timed-out rule is not tripped: fixing its code makes it run again.
  await bus.kv.put('logic/rule/b', { name: 'b', enabled: true, code: "return { 'probe/b': input['probe/batch'] };" });
  await until(async () => (await status(bus)).rules.b?.compiled === true && (await status(bus)).rules.b?.deps?.[0]?.ready === true, { what: 'fixed rule' });
  await bus.kv.set('probe/batch', 2);
  await until(async () => (await bus.kv.fetch('probe/b')) === 2 && (await bus.kv.fetch('probe/a')) === 2 && (await bus.kv.fetch('probe/c')) === 4 && (await bus.kv.fetch('probe/e')) === 12, { what: 'the whole batch after the fix' });
});
