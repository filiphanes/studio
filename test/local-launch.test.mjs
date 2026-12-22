/**
 * Local launch (docs/MESH.md "Local launch"): every backend is started detached and outlives its agent. It holds
 * run/<agent>/<id>/<pid>, and that token is the only "already running" signal:
 * - after a crash, the next run waits for its backends to reconnect, adopts each one whose token comes back (same pid)
 *   and starts afresh only what died meanwhile; an adopted backend writes every key it holds into the new storage;
 * - a clean stop ends every backend, and the next start does not wait;
 * - nothing waits for a disabled extension's backend, and a stop during the wait ends it at once and cleanly, keeping
 *   the mark that makes the next start wait;
 * - every saved key is back before a station trusts the new storage, so a connected output never sees one vanish, also
 *   when an extension's dead backend is still waited for;
 * - after a restart of the machine nothing can have survived, so nothing is waited for.
 *
 *   HUB_BIN=dist/studio-agent node --test test/local-launch.test.mjs
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { until, wait } from './helpers/browser-harness.mjs';
import { alive, crashableHub } from './helpers/crash-hub.mjs';

const BACKEND = `export async function activate(ctx) {
  await ctx.params.set(\`\${ctx.extension.id}/out\`, process.pid); // an output is written through params
  await ctx.params.set(\`\${ctx.extension.id}/tag\`, ctx.config.tag ?? ''); // its configuration, as launched
  const keep = setInterval(() => {}, 1000);
  return () => clearInterval(keep);
}
`;

async function extension(dir, id) {
  await fsp.mkdir(path.join(dir, id), { recursive: true });
  const manifest = {
    id,
    name: id,
    backend: 'backend.js',
    config: { tag: 'manifest' },
    properties: { [`${id}/out`]: { type: 'integer', readOnly: true, persist: false }, [`${id}/tag`]: { type: 'string', readOnly: true, persist: false } },
  };
  await fsp.writeFile(path.join(dir, id, 'manifest.json'), JSON.stringify(manifest, null, 2));
  await fsp.writeFile(path.join(dir, id, 'backend.js'), BACKEND);
}

test('backends outlive an agent crash and are adopted by its next run; a clean stop ends them', { timeout: 120_000 }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-launch-'));
  const extDir = path.join(home, 'ext');
  await extension(extDir, 'keeper');
  await extension(extDir, 'other');
  const hub = await crashableHub({ home, extDir });
  t.after(() => hub.cleanup());

  // First run: both backends run.
  await hub.start();
  let bus = await hub.connect();
  const keeper = await hub.running(bus, 'keeper');
  const other = await hub.running(bus, 'other');
  await until(async () => (await bus.kv.fetch('keeper/out')) === keeper, { what: 'keeper/out' });
  bus.close();

  // The agent crashes: both backends stay. One of them dies while no agent runs.
  await hub.crash();
  await wait(1000);
  assert.ok(alive(keeper) && alive(other), 'every backend outlives its agent');
  process.kill(other, 'SIGKILL');
  await until(() => !alive(other), { what: 'the other backend to die' });

  // The next run adopts the live one (same pid), starts the dead one afresh once the reconnect wait is over, and gets
  // the adopted one's keys back, its read-only output too although it is not persisted.
  await hub.start();
  bus = await hub.connect();
  assert.equal(await hub.running(bus, 'keeper'), keeper, 'adopted, not started again');
  const fresh = await hub.running(bus, 'other');
  assert.notEqual(fresh, other, 'started afresh');
  await until(async () => (await bus.kv.fetch('keeper/out')) === keeper, { timeout: 20_000, what: `keeper/out written again\n${hub.log()}` });
  assert.match(hub.log(), /did not stop cleanly: waiting up to \d+s for its backends to reconnect/);
  assert.match(hub.log(), /\[keeper\] adopted the backend already running \(pid \d+\)/);
  bus.close();

  // A clean stop ends every backend; the next start knows nothing was left and starts at once.
  await hub.stop();
  await until(() => !alive(keeper) && !alive(fresh), { what: 'every backend to stop on a clean shutdown' });
  const before = hub.log().length;
  await hub.start();
  bus = await hub.connect();
  await hub.running(bus, 'keeper');
  assert.doesNotMatch(hub.log().slice(before), /did not stop cleanly/);
  bus.close();
});

/** Milliseconds from the first log line matching `a` to the first after it matching `b`, by the agent's timestamps. */
function between(log, a, b) {
  const lines = log.split('\n');
  const i = lines.findIndex((l) => a.test(l));
  const j = lines.findIndex((l, k) => k > i && b.test(l));
  assert.ok(i >= 0 && j > i, `${a} then ${b} in the log\n${log}`);
  const ms = (l) => {
    const [h, m, sec] = l.replace(/\x1b\[[0-9;]*m/g, '').match(/^(\d\d):(\d\d):(\d\d\.\d+)/).slice(1).map(Number);
    return ((h * 60 + m) * 60 + sec) * 1000;
  };
  return ms(lines[j]) - ms(lines[i]);
}

test('a disabled extension holds no restart back; a stop during the reconnect wait is quick and clean', { timeout: 120_000 }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-launch-'));
  const extDir = path.join(home, 'ext');
  await extension(extDir, 'keeper');
  await extension(extDir, 'idle');
  const hub = await crashableHub({ home, extDir });
  t.after(() => hub.cleanup());

  await hub.start();
  let bus = await hub.connect();
  const keeper = await hub.running(bus, 'keeper');
  await hub.running(bus, 'idle');
  await bus.kv.put('config/ext/idle', { enabled: false });
  await until(async () => (await bus.kv.fetch(`ext/idle/${bus.server.name}`))?.status === 'disabled', { what: 'idle disabled' });
  bus.close();

  // After a crash the agent waits only for what is enabled: keeper comes back at once, and nothing waits for idle.
  await hub.crash();
  let before = hub.log().length;
  await hub.start();
  await until(() => /ready \(Zenoh/.test(hub.log().slice(before)), { timeout: 20_000, what: `ready\n${hub.log().slice(before)}` });
  const took = between(hub.log().slice(before), /waiting up to \d+s for its backends/, /ready \(Zenoh/);
  assert.ok(took < 8000, `ready ${took} ms after the wait began: the reconnect wait (12 s) held it back`);
  bus = await hub.connect();
  assert.equal(await hub.running(bus, 'keeper'), keeper, 'adopted');
  bus.close();

  // A stop while the agent waits for a backend that will never come back (keeper is dead): it exits at once, starts
  // nothing, and keeps the mark, so the next start waits again.
  await hub.crash();
  process.kill(keeper, 'SIGKILL');
  await until(() => !alive(keeper), { what: 'keeper to die' });
  before = hub.log().length;
  const proc = await hub.start();
  const t0 = Date.now();
  proc.kill('SIGINT');
  await Promise.race([once(proc, 'exit'), wait(20_000)]);
  assert.equal(proc.exitCode, 0, `a clean exit\n${hub.log().slice(before)}`);
  assert.ok(Date.now() - t0 < 8000, `stopped within the reconnect wait (${Date.now() - t0} ms)`);
  assert.doesNotMatch(hub.log().slice(before), /\[keeper\] backend running/, 'nothing started during the stop');
  before = hub.log().length;
  await hub.start();
  await until(() => /did not stop cleanly/.test(hub.log().slice(before)), { what: `the next start waits\n${hub.log().slice(before)}` });
});

test("this machine's launch list (config/agent/<name>) says which backends run here", { timeout: 120_000 }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-launch-'));
  const extDir = path.join(home, 'ext');
  await extension(extDir, 'keeper');
  await extension(extDir, 'other');
  const hub = await crashableHub({ home, extDir });
  t.after(() => hub.cleanup());
  await hub.start();
  const bus = await hub.connect();
  t.after(() => bus.close());
  const keeper = await hub.running(bus, 'keeper');
  const other = await hub.running(bus, 'other');
  const list = `config/agent/${bus.server.name}`;
  const status = async (id) => (await bus.kv.fetch(`ext/${id}/${bus.server.name}`))?.status;

  // skip: every enabled backend but these. The left-out one stops and says `elsewhere`; the other keeps its process.
  await bus.kv.put(list, { skip: ['other'] });
  await until(async () => (await status('other')) === 'elsewhere' && !alive(other), { what: `other stopped, elsewhere\n${hub.log()}` });
  assert.equal(await hub.running(bus, 'keeper'), keeper, 'keeper untouched');
  assert.match(hub.log(), /\[other\] not launched here/);

  // An invalid record changes nothing.
  await bus.kv.put(list, { launch: 'keeper' });
  await until(() => /the last good launch list stays/.test(hub.log()), { what: 'the invalid record reported' });
  assert.equal(await status('other'), 'elsewhere');

  // launch: only these. other starts, keeper stops.
  await bus.kv.put(list, { launch: ['other'] });
  await until(async () => (await status('keeper')) === 'elsewhere' && !alive(keeper), { what: `keeper stopped\n${hub.log()}` });
  const again = await hub.running(bus, 'other');
  assert.notEqual(again, other, 'started afresh');
  // A restart or kill of a backend this machine does not run gets no answer from it (the agent that runs it
  // answers): with no other agent, no responders. Nothing starts here.
  for (const op of ['restart', 'kill']) {
    await assert.rejects(bus.request(`hub/ext/${op}`, 'keeper'), (err) => err.code === 'offline', `${op} of a backend run elsewhere`);
  }
  await wait(500);
  assert.equal(await status('keeper'), 'elsewhere', 'the restart started nothing');

  // This machine's configuration of an extension goes over its manifest's, and a change restarts the backend.
  assert.equal(await bus.kv.fetch('other/tag'), 'manifest');
  await bus.kv.put(list, { launch: ['other'], config: { other: { tag: 'video-b' } } });
  await until(async () => (await bus.kv.fetch('other/tag')) === 'video-b', { what: `other relaunched with this machine's config\n${hub.log()}` });
  const relaunched = await hub.running(bus, 'other');
  assert.notEqual(relaunched, again, 'restarted');

  // No record: everything enabled runs here again, with the manifest's configuration.
  await bus.kv.delete(list);
  await hub.running(bus, 'keeper');
  await until(async () => (await bus.kv.fetch('other/tag')) === 'manifest', { what: 'other relaunched with the manifest config' });
});

test('a connected output never loses its record in a hub crash, not even while a dead backend is waited for', { timeout: 120_000 }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-launch-'));
  const extDir = path.join(home, 'ext');
  await extension(extDir, 'aaa'); // started (and waited for) before `show`
  await extension(extDir, 'show');
  const manifest = JSON.parse(await fsp.readFile(path.join(extDir, 'show', 'manifest.json'), 'utf8'));
  manifest.properties['show/live'] = { type: 'object' }; // saved, like every live record
  await fsp.writeFile(path.join(extDir, 'show', 'manifest.json'), JSON.stringify(manifest));
  const hub = await crashableHub({ home, extDir });
  t.after(() => hub.cleanup());

  await hub.start();
  const output = await hub.connect('output');
  t.after(() => output.close());
  const aaa = await hub.running(output, 'aaa');
  await hub.running(output, 'show');
  await output.kv.put('show/live', { text: 'on air' });
  const got = [];
  output.kv.watch('show/live', (_key, value) => got.push(value?.text ?? 'EMPTY'));
  await until(() => got.length === 1, { what: 'the record' });
  await wait(200); // saved within 20 ms

  for (let run = 1; run <= 3; run++) {
    await hub.crash();
    if (run === 1) process.kill(aaa, 'SIGKILL'); // its replacement starts only once the reconnect wait is over
    await until(() => output.status !== 'online', { what: 'the link to drop' });
    const t0 = Date.now();
    await hub.start();
    await until(() => output.status === 'online', { timeout: 20_000, what: `the output online\n${hub.log()}` });
    const took = Date.now() - t0;
    assert.ok(took < 8000, `online after ${took} ms: a dead backend's reconnect wait (12 s) held the state back`);
    assert.deepEqual(await output.kv.fetch('show/live'), { text: 'on air' }, `run ${run}: the record is there as soon as the station is online`);
    await wait(500);
    assert.ok(!got.includes('EMPTY'), `run ${run}: the output saw its record vanish (${got.join(', ')})`);
    if (run === 1) await hub.running(output, 'aaa');
  }
});

test('after a restart of the machine nothing is waited for', { timeout: 60_000, skip: process.platform === 'win32' && 'no boot id on Windows' }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-launch-'));
  const extDir = path.join(home, 'ext');
  await extension(extDir, 'keeper');
  const hub = await crashableHub({ home, extDir });
  t.after(() => hub.cleanup());
  await hub.start();
  let bus = await hub.connect();
  const keeper = await hub.running(bus, 'keeper');
  bus.close();

  // A power cut: the hub and its backends are gone at once, and the marker names the boot that ended.
  await hub.crash();
  process.kill(keeper, 'SIGKILL');
  await until(() => !alive(keeper), { what: 'keeper to die' });
  await fsp.writeFile(path.join(home, 'data', 'run', 'running'), 'another-boot');
  const before = hub.log().length;
  const t0 = Date.now();
  await hub.start();
  bus = await hub.connect();
  assert.notEqual(await hub.running(bus, 'keeper'), keeper);
  const took = Date.now() - t0;
  bus.close();
  assert.ok(took < 8000, `running after ${took} ms: the reconnect wait (12 s) ran although the machine had restarted`);
  assert.match(hub.log().slice(before), /the machine restarted since the last run/);
});
