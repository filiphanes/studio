/**
 * A backend that survives the hub ("survivesHub": true, like gst, dmx and displays): when the hub process dies it
 * keeps running, the next hub adopts it instead of starting a second one, and it writes every key it holds (it is
 * their only writer) into the new hub's storage again. A backend without the flag dies with the hub and is started afresh. A clean hub
 * shutdown still stops every backend.
 *
 *   HUB_BIN=dist/studio-agent node --test test/survive-hub.test.mjs
 */
import assert from 'node:assert/strict';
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

async function extension(dir, id, survives) {
  await fsp.mkdir(path.join(dir, id), { recursive: true });
  const manifest = {
    id,
    name: id,
    backend: 'backend.js',
    ...(survives ? { survivesHub: true } : {}),
    properties: { [`${id}/out`]: { type: 'integer', readOnly: true, persist: false } },
  };
  await fsp.writeFile(path.join(dir, id, 'manifest.json'), JSON.stringify(manifest, null, 2));
  await fsp.writeFile(path.join(dir, id, 'backend.js'), BACKEND);
}

test('a surviving backend outlives a hub crash and is adopted by the next hub', { timeout: 90_000 }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-survive-'));
  const extDir = path.join(home, 'ext');
  await extension(extDir, 'keeper', true);
  await extension(extDir, 'plain', false);
  const hub = await crashableHub({ home, extDir });
  t.after(() => hub.cleanup());

  // First hub: both backends run; the survivor's output goes to a log file the hub follows.
  await hub.start();
  let bus = await hub.connect();
  const keeper = await hub.running(bus, 'keeper');
  const plain = await hub.running(bus, 'plain');
  await until(async () => (await bus.kv.fetch('keeper/out')) === keeper, { what: 'keeper/out' });
  bus.close();

  // The hub crashes: the survivor stays, the other backend goes with it.
  await hub.crash();
  await until(() => !alive(plain), { what: 'the plain backend to stop' });
  await wait(1000);
  assert.ok(alive(keeper), 'the surviving backend is still running');

  // The next hub adopts the survivor (same pid), starts the other one afresh, and gets the survivor's
  // keys back, its read-only output too although it is not persisted.
  await hub.start();
  bus = await hub.connect();
  assert.equal(await hub.running(bus, 'keeper'), keeper, 'adopted, not started again');
  assert.notEqual(await hub.running(bus, 'plain'), plain);
  await until(async () => (await bus.kv.fetch('keeper/out')) === keeper, { timeout: 20_000, what: `keeper/out written again\n${hub.log()}` });
  assert.match(hub.log(), /\[keeper\] adopted the backend the previous hub left running/);
  bus.close();

  // A clean shutdown is an explicit stop: the survivor ends too, and its pid file goes.
  await hub.stop();
  await until(() => !alive(keeper), { what: 'the survivor to stop on a clean shutdown' });
  await assert.rejects(fsp.access(path.join(home, 'data', 'run', 'keeper.json')));
});
