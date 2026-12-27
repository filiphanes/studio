/**
 * gst-host outlives its agent (local launch) and writes what it holds into the next agent's storage, which starts
 * without the gst domain (it is not saved). What it holds includes the specs it only read at start: an engine
 * restarted by its agent replays them from the storage and never writes them, yet after the agent crashes they
 * must be back.
 *
 *   make -C ext/gst/engine && node test/run.mjs ext/gst/test/gst-survive.test.mjs   (HUB_BIN=dist/studio-agent by default)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { BIN, ROOT, until } from '../../../test/helpers/browser-harness.mjs';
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
const SKIP = !fs.existsSync(BIN) ? `${BIN} not found; run cargo dist` : !ENGINE || !fs.existsSync(ENGINE) ? 'gst engine binary not found; run make -C ext/gst/engine' : undefined;

const KEY = 'gst/main/producer/test=bars';
const SPEC = { owner: 'test', id: 'test=bars', pipeline: 'videotestsrc is-live=true', has_video: true, has_audio: false };

test('gst: the specs an engine only replayed are back in the storage of the next agent', { timeout: 150_000, skip: SKIP }, async (t) => {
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
  const first = await hub.running(bus, 'gst');
  await bus.kv.put(KEY, SPEC);
  await until(async () => (await bus.kv.fetch(`${KEY}/status`))?.state === 'playing', { timeout: 30_000, what: 'the producer playing' }).catch(fail);

  // The agent restarts a killed engine; the new one reads the spec from the storage and does not write it.
  process.kill(first, 'SIGKILL');
  await until(
    async () => {
      const rec = await bus.kv.fetch(`ext/gst/${bus.server.name}`);
      return rec?.status === 'running' && rec.pid !== first;
    },
    { timeout: 40_000, what: 'the engine restarted' },
  ).catch(fail);
  const engine = await hub.running(bus, 'gst');
  await until(async () => (await bus.kv.fetch(`${KEY}/status`))?.state === 'playing', { timeout: 30_000, what: 'the producer playing again' }).catch(fail);

  // The agent dies; the next one starts without the gst domain and the engine puts back everything it holds.
  bus.close();
  bus = null;
  await hub.crash();
  assert.ok(alive(engine), 'the engine outlives the agent');
  await hub.start();
  bus = await hub.connect();
  assert.equal(await hub.running(bus, 'gst'), engine, 'adopted, not started again');
  await until(() => /a new hub is up/.test(hub.log().split('--- hub killed ---').at(-1)), { timeout: 15_000, what: 'the engine saw the new agent' }).catch(fail);
  assert.deepEqual(await until(() => bus.kv.fetch(KEY), { timeout: 10_000, what: 'the replayed spec written again' }).catch(fail), SPEC);
  assert.equal((await bus.kv.fetch(`${KEY}/status`))?.state, 'playing');
});
