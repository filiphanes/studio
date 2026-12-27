/**
 * A take made just before the agent crashes stays on air. The gst engine and playout outlive the agent (local
 * launch): the next run adopts both, its storage starts from the state the crashed run saved, and each writes every
 * key it holds again. The saved state must already hold the take (the agent saves a change within milliseconds, not
 * seconds), every record written must be what was on air, and the engine, which ignores a record it already runs,
 * changes nothing.
 *
 *   node test/run.mjs ext/playout/test/playout-survive.test.mjs        (HUB_BIN=dist/studio-agent by default)
 *
 * Skipped when the engine binary for this platform is missing (`make -C ext/gst/engine` builds it).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { BIN, ROOT, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { alive, crashableHub } from '../../../test/helpers/crash-hub.mjs';

function engineBinary() {
  if (process.env.GST_HOST_BIN) return path.resolve(process.env.GST_HOST_BIN);
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'ext', 'gst', 'manifest.json'), 'utf8'));
  const goos = { win32: 'windows' }[process.platform] ?? process.platform;
  const goarch = { x64: 'amd64' }[process.arch] ?? process.arch;
  const rel = manifest.backend?.command?.[`${goos}-${goarch}`];
  return rel ? path.join(ROOT, 'ext', 'gst', rel) : null;
}
const ENGINE = engineBinary();
const SKIP = !fs.existsSync(BIN)
  ? `${BIN} not found; run cargo dist`
  : !ENGINE
    ? `gst has no engine binary for ${process.platform}-${process.arch}`
    : !fs.existsSync(ENGINE)
      ? `gst engine binary not found at ${ENGINE}`
      : undefined;

const RED = { type: 'color', color: '#c02020' };
const BLUE = { type: 'color', color: '#2020c0' };
const LIVE = 'playout/main/layer/10/live';
const isStatus = (key) => key.endsWith('/status');

/** Every gst record (not the engine's status reports) as last seen: what the engine is told to run. */
function follow(bus, writes) {
  const records = new Map();
  const off = bus.kv.watch('gst/main/**', (key, value, meta) => {
    if (isStatus(key) || key === 'gst/main/devices') return;
    const deleted = meta?.operation === 'DEL';
    writes?.push({ key, value: deleted ? undefined : value });
    if (deleted) records.delete(key);
    else records.set(key, value);
  });
  return { records, off };
}

test('playout: a take 200 ms before a hub crash stays on air', { timeout: 180_000, skip: SKIP }, async (t) => {
  const hub = await crashableHub();
  let bus = null;
  t.after(async () => {
    bus?.close();
    await hub.cleanup();
  });
  const fail = (err) => {
    err.message += `\n--- hub log (tail) ---\n${hub.log().slice(-6000)}`;
    throw err;
  };

  await hub.start();
  bus = await hub.connect();
  await bus.kv.put('config/ext/gst', { enabled: true });
  const engine = await hub.running(bus, 'gst');
  await until(async () => (await bus.kv.fetch('gst/main/status'))?.elements, { timeout: 30_000, what: 'gst/main/status' }).catch(fail);
  await bus.kv.put('config/ext/playout', { enabled: true });
  const controller = await hub.running(bus, 'playout');
  const before = follow(bus);

  // Red on air, long enough ago that any save interval has written it.
  await bus.kv.put('playout/main/layer/10/producer', RED);
  await until(async () => (await bus.kv.fetch(LIVE))?.producer?.color === RED.color, { timeout: 20_000, what: 'red on air' }).catch(fail);
  await wait(3000);

  // Blue, and the hub dies 200 ms after the take (or as soon as the take is on air, if that is later).
  const taken = Date.now();
  await bus.kv.put('playout/main/layer/10/producer', BLUE);
  await until(async () => (await bus.kv.fetch(LIVE))?.producer?.color === BLUE.color, { timeout: 5000, interval: 20, what: 'blue on air' }).catch(fail);
  await wait(Math.max(0, taken + 200 - Date.now()));
  const onAir = new Map(before.records);
  before.off();
  bus.close();
  bus = null;
  await hub.crash();
  t.diagnostic(`hub killed ${Date.now() - taken} ms after the take; ${onAir.size} gst records on air`);
  assert.ok([...onAir.values()].some((v) => JSON.stringify(v).includes('2020c0') || JSON.stringify(v).includes(String(0xff2020c0))), 'the blue take reached the engine records');
  assert.ok(alive(engine), 'the engine outlives the agent');
  assert.ok(alive(controller), 'playout outlives the agent');

  // The next run adopts both. Every record written again must be what was on air before the crash, and the engine
  // must not rebuild what it runs.
  await hub.start();
  bus = await hub.connect();
  const writes = [];
  const after = follow(bus, writes);
  // The graphs' statuses: a rebuilt graph reports another state on its way back to playing.
  const statuses = [];
  for (const pattern of ['gst/main/channel/*/status', 'gst/main/producer/*/status']) bus.kv.watch(pattern, (key, value) => statuses.push({ key, value }));
  assert.equal(await hub.running(bus, 'gst'), engine, 'adopted, not started again');
  assert.equal(await hub.running(bus, 'playout'), controller, 'playout adopted, not started again');
  await until(async () => (await bus.kv.fetch(LIVE))?.producer?.color, { timeout: 20_000, what: 'the layer live record' }).catch(fail);
  await until(() => [...onAir.keys()].every((key) => after.records.has(key)), { timeout: 20_000, what: 'the gst records written again' }).catch(fail);
  await wait(3000);

  assert.equal((await bus.kv.fetch(LIVE))?.producer?.color, BLUE.color, 'the take is still on air');
  const changed = writes.filter(({ key, value }) => JSON.stringify(value) !== JSON.stringify(onAir.get(key)));
  assert.deepEqual(changed, [], 'records written again differ from what was on air before the crash');
  assert.deepEqual(Object.fromEntries(after.records), Object.fromEntries(onAir));
  assert.ok(statuses.some(({ key }) => key === 'gst/main/channel/main/status'), 'the engine reported the channel again');
  const rebuilt = statuses.filter(({ value }) => value?.state !== 'playing');
  assert.deepEqual(rebuilt, [], 'the engine rebuilt a graph after the crash');
});
