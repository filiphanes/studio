/**
 * Local launch (docs/MESH.md "Local launch"): every backend is started detached and outlives its agent. It holds
 * run/<agent>/<id>/<pid>, and that token is the only "already running" signal:
 * - after a crash, the next run waits for its backends to reconnect, adopts each one whose token comes back (same pid)
 *   and starts afresh only what died meanwhile; an adopted backend writes every key it holds into the new storage;
 * - a clean stop ends every backend, and the next start does not wait;
 * - nothing waits for a disabled extension's backend, and a stop during the wait ends it at once and cleanly, keeping
 *   the mark that makes the next start wait.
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
  const keep = setInterval(() => {}, 1000);
  return () => clearInterval(keep);
}
`;

async function extension(dir, id) {
  await fsp.mkdir(path.join(dir, id), { recursive: true });
  const manifest = { id, name: id, backend: 'backend.js', properties: { [`${id}/out`]: { type: 'integer', readOnly: true, persist: false } } };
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
