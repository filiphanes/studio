/**
 * Logic backend: rules with declared inputs and outputs (ext/logic/backend.js createLogicEngine on the backend's
 * native Zenoh session) react to KV and bus values, answer test/run and dry-run queries, and parameter links
 * (public/link-rule.js linkRule) read and merge record fields. Runs a real hub in a scratch home; no browser.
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
import { linkRule } from '../../../public/link-rule.js';
import { freePort, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { standIn } from '../../../test/helpers/owner.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));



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
      STUDIO_MDNS: '0', STUDIO_DOMAINS: 'probe',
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
    hub.kill('SIGINT'); // its backends would outlive a killed agent
    await Promise.race([once(hub, 'exit'), wait(10_000)]);
    if (hub.exitCode == null) hub.kill('SIGKILL');
    await fs.rm(home, { recursive: true, force: true });
    throw new Error(`${err.message}\n${log}`);
  }
  return {
    port,
    logs: () => log,
    async stop() {
      if (hub.exitCode == null) {
        hub.kill('SIGINT');
        await Promise.race([once(hub, 'exit'), wait(10_000)]);
        if (hub.exitCode == null) hub.kill('SIGKILL');
      }
      await fs.rm(home, { recursive: true, force: true });
    },
  };
}

const rule = (patch = {}) => ({
  name: 'House follow',
  enabled: true,
  in: { fader: 'probe/fader' },
  out: { house: 'probe/house' },
  code: 'out.house = inp.fader * 0.7;',
  ...patch,
});

const status = (bus) => bus.request('logic/@status', null, { timeout: 2000 });

async function hubWithLogic(t) {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` });
  await bus.connect();
  await standIn(bus, 'probe').ready;
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(async () => (await bus.kv.fetch(`ext/logic/${bus.server.name}`))?.status === 'running', { what: `logic backend\n${hub.logs()}` });
  return { hub, bus };
}

test('logic: declared inputs drive outputs; test, run, dry-run queries and bus values', { timeout: 60_000 }, async (t) => {
  const { hub, bus } = await hubWithLogic(t);

  await bus.kv.put('logic/rule/house', rule());
  await until(async () => (await status(bus)).rules.house?.enabled === true, { what: 'rule loaded' });
  assert.equal((await status(bus)).rules.house.ready, false, 'an input without a value keeps the rule waiting');
  assert.equal(await bus.kv.fetch('probe/house'), undefined);
  await bus.kv.set('probe/fader', 0.5);
  await until(async () => (await bus.kv.fetch('probe/house')) === 0.35, { what: 'rule output' });

  const tested = await bus.request('logic/@command/test', { id: 'house' }, { timeout: 5000 });
  assert.equal(tested.ok, true);
  assert.deepEqual(tested.outputs, [{ alias: 'house', key: 'probe/house', value: 0.35 }]);

  // A new version of the rule replaces the old one.
  await bus.kv.put('logic/rule/house', rule({ code: 'out.house = inp.fader * 0.5;' }));
  await until(async () => (await bus.kv.fetch('probe/house')) === 0.25, { what: 'new rule output' });

  // A disabled rule does not react, but Run evaluates it and writes.
  await bus.kv.put('logic/rule/house', rule({ enabled: false, code: 'out.house = inp.fader * 0.5;' }));
  await until(async () => (await status(bus)).rules.house?.enabled === false, { what: 'disabled rule' });
  await bus.kv.set('probe/fader', 0.2);
  await wait(200);
  assert.equal(await bus.kv.fetch('probe/house'), 0.25);
  const run = await bus.request('logic/@command/run', { id: 'house' }, { timeout: 5000 });
  assert.deepEqual(run.outputs, [{ alias: 'house', key: 'probe/house', value: 0.1 }]);
  await until(async () => (await bus.kv.fetch('probe/house')) === 0.1, { what: 'run writes' });

  // A dry run with overrides (by alias or key) writes nothing.
  assert.deepEqual(await bus.request('logic/@eval/house', { fader: 2 }, { timeout: 5000 }), { house: 1 });
  assert.deepEqual(await bus.request('logic/@eval/house', { 'probe/fader': 4 }, { timeout: 5000 }), { house: 2 });
  assert.equal(await bus.kv.fetch('probe/house'), 0.1);

  // Bus input with a default, bus output: published on change and served to a get.
  await bus.kv.put('logic/rule/bus', { name: 'Bus double', enabled: true, in: { v: ['probe/@in', 0] }, out: { o: 'probe/@out' }, code: 'out.o = inp.v * 2;' });
  await until(async () => (await status(bus)).rules.bus?.runs > 0, { what: 'bus rule ran on its default' });
  const got = new Promise((resolve) => {
    const off = bus.subscribe('probe/@out', (value) => {
      if (value !== 42) return;
      off();
      resolve(value);
    });
  });
  await until(async () => {
    bus.publish('probe/@in', 21);
    return (await Promise.race([got, wait(100)])) === 42;
  }, { what: 'bus output' });
  assert.equal(await bus.request('probe/@out', null, { timeout: 2000 }), 42);

  // No inputs: the rule runs once when loaded. state survives between runs.
  await bus.kv.put('logic/rule/static', { name: 'Static', enabled: true, in: {}, out: { s: 'probe/static' }, code: 'out.s = 7;' });
  await until(async () => (await bus.kv.fetch('probe/static')) === 7, { what: 'input-free rule' });
  await bus.kv.put('logic/rule/count', { name: 'Count', enabled: true, in: { f: 'probe/fader' }, out: { n: 'probe/count' }, code: 'state.n = (state.n ?? 0) + 1; out.n = state.n;' });
  await until(async () => (await bus.kv.fetch('probe/count')) === 1, { what: 'first count' });
  await bus.kv.set('probe/fader', 0.9);
  await until(async () => (await bus.kv.fetch('probe/count')) === 2, { what: 'state kept' });

  // A syntax error shows in status, Test reports it, and the previous version stops running.
  await bus.kv.put('logic/rule/count', { name: 'Count', enabled: true, in: { f: 'probe/fader' }, out: { n: 'probe/count' }, code: 'out.n = (' });
  await until(async () => (await status(bus)).rules.count?.compiled === false, { what: 'compile error' });
  await assert.rejects(bus.request('logic/@command/test', { id: 'count' }, { timeout: 5000 }), (err) => /Unexpected/.test(err.message));
  await bus.kv.set('probe/fader', 0.3);
  await wait(200);
  assert.equal(await bus.kv.fetch('probe/count'), 2, 'the replaced rule did not run');

  // A record from before in/out is not run; it is reported.
  await bus.kv.put('logic/rule/legacy', { name: 'Legacy', enabled: true, code: "return { 'probe/legacy': 1 };" });
  await until(async () => (await status(bus)).rules.legacy?.errorKind === 'format', { what: 'old format reported' });
  // A key from before state keys lost their kv/ prefix is an error that names the key to use.
  await bus.kv.put('logic/rule/retired', { name: 'Retired', enabled: true, in: { f: 'kv/probe/fader' }, out: {}, code: '' });
  await until(async () => /name "probe\/fader"/.test((await status(bus)).rules.retired?.lastError ?? ''), { what: 'kv/ key reported' });
  assert.doesNotMatch(hub.logs(), /activation failed/);
});

test('logic: parameter links read a field and merge into a record field; old link records are converted', { timeout: 60_000 }, async (t) => {
  const { bus } = await hubWithLogic(t);

  await bus.kv.put('probe/rec', { gate: { open: -40, close: -50 }, label: 'Host' });
  await bus.kv.put('probe/src', { level: { db: -12 } });
  await bus.kv.put('logic/rule/open', linkRule('probe/rec#gate.open', 'probe/src#level.db'));
  await until(async () => (await bus.kv.fetch('probe/rec'))?.gate?.open === -12, { what: 'field write' });
  assert.deepEqual(await bus.kv.fetch('probe/rec'), { gate: { open: -12, close: -50 }, label: 'Host' });

  // The source changes: the field follows; an operator edit elsewhere in the record is kept.
  await bus.kv.put('probe/src', { level: { db: -6 } });
  await until(async () => (await bus.kv.fetch('probe/rec'))?.gate?.open === -6, { what: 'field follows' });
  await bus.kv.put('probe/rec', { ...(await bus.kv.fetch('probe/rec')), label: 'Guest' });
  await wait(200);
  assert.deepEqual(await bus.kv.fetch('probe/rec'), { gate: { open: -6, close: -50 }, label: 'Guest' });

  // A link never creates a missing record.
  await bus.kv.put('logic/rule/orphan', linkRule('probe/none#x', 'probe/src#level.db'));
  await until(async () => (await status(bus)).rules.orphan?.enabled === true, { what: 'orphan loaded' });
  await wait(200);
  assert.equal(await bus.kv.fetch('probe/none'), undefined);

  // A link saved in the old format ({ code, link }) is rewritten by the backend and then applies.
  await bus.kv.put('logic/rule/old-link', { name: 'Old link', enabled: true, code: "return { 'probe/copy': input['probe/src#level.db'] };", link: { target: 'probe/copy', source: 'probe/src#level.db' } });
  await until(async () => (await bus.kv.fetch('probe/copy')) === -6, { what: 'converted link' });
  const converted = await bus.kv.fetch('logic/rule/old-link');
  assert.deepEqual(converted.in, { src: 'probe/src' });
  assert.deepEqual(converted.out, { dst: 'probe/copy' });
});

test('logic: one batch isolates a throwing rule, and chained rules settle together', { timeout: 60_000 }, async (t) => {
  const { bus } = await hubWithLogic(t);
  const rules = {
    a: { in: { v: 'probe/batch' }, out: { o: 'probe/a' }, code: 'out.o = inp.v;' },
    d: { in: { v: 'probe/batch' }, out: { o: 'probe/d' }, code: 'out.o = missingName;' },
    e: { in: { v: 'probe/batch' }, out: { o: 'probe/e' }, code: 'out.o = inp.v + 10;' },
    // chained: reads e's output
    f: { in: { v: 'probe/e' }, out: { o: 'probe/f' }, code: 'out.o = inp.v * 2;' },
  };
  for (const [id, r] of Object.entries(rules)) await bus.kv.put(`logic/rule/${id}`, { name: id, enabled: true, ...r });
  await until(async () => { const s = await status(bus); return Object.keys(rules).every((id) => s.rules[id]?.enabled === true); }, { what: 'rules loaded' });

  await bus.kv.set('probe/batch', 1);
  await until(async () => (await bus.kv.fetch('probe/a')) === 1 && (await bus.kv.fetch('probe/e')) === 11 && (await bus.kv.fetch('probe/f')) === 22, { what: 'healthy and chained rules' });
  await until(async () => /missingName is not defined/.test((await status(bus)).rules.d?.lastError ?? ''), { what: 'per-rule error' });
  assert.equal(await bus.kv.fetch('probe/d'), undefined);

  // Fixing the rule makes it run again.
  await bus.kv.put('logic/rule/d', { name: 'd', enabled: true, in: { v: 'probe/batch' }, out: { o: 'probe/d' }, code: 'out.o = -inp.v;' });
  await bus.kv.set('probe/batch', 2);
  await until(async () => (await bus.kv.fetch('probe/d')) === -2 && (await bus.kv.fetch('probe/f')) === 24, { what: 'the whole batch after the fix' });
});
