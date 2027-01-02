/**
 * A shader input through a scratch hub and the engine: its picture is on the channel, a parameter changes it without a new
 * graph, and a saved file replaces it; one that does not compile says which line is wrong.
 *
 *   node test/run.mjs ext/playout/test/playout-shader-workflow.test.mjs
 *
 * Skipped when the engine binary for this platform is missing (`make -C ext/gst/engine` builds it).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '@studio/bus';
import { startHub, until } from '../../../test/helpers/browser-harness.mjs';

const GST = fileURLToPath(new URL('../../gst/', import.meta.url));
const commands = JSON.parse(fs.readFileSync(path.join(GST, 'manifest.json'), 'utf8')).backend?.command ?? {};
const rel = commands[`${{ win32: 'windows' }[process.platform] ?? process.platform}-${{ x64: 'amd64' }[process.arch] ?? process.arch}`];
const ENGINE = process.env.GST_HOST_BIN || (rel && path.join(GST, rel));
const SKIP = ENGINE && fs.existsSync(ENGINE) ? undefined : 'no engine binary for this platform';

const shader = (color) => `/*{ "INPUTS": [ { "NAME": "level", "TYPE": "float", "MIN": 0, "MAX": 1, "DEFAULT": 0.25 } ] }*/
void main() {
  gl_FragColor = vec4(${color}, 1.0);
}
`;

test('playout: a shader input on a channel follows its parameters and its file', { timeout: 120_000, skip: SKIP }, async (t) => {
  const INPUT = 'playout/input/bg';
  const PRODUCER = 'gst/main/producer/in=bg';
  const hub = await startHub({
    prefix: 'studio-playout-shader-',
    seed: {
      'config/ext/gst': { enabled: true },
      'config/ext/playout': { enabled: true },
      [INPUT]: { name: 'Background', order: 0, kind: 'shader', shader: '/files/playout/shaders/level.fs', width: 320, height: 180, frameRate: 50 },
    },
    setup: (home) => {
      fs.mkdirSync(path.join(home, 'files', 'playout', 'shaders'), { recursive: true });
      fs.writeFileSync(path.join(home, 'files', 'playout', 'shaders', 'level.fs'), shader('level, 0.0, 0.0'));
    },
  });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}`, name: 'playout-shader-test' }).connect();
  const offs = [];
  t.after(async () => {
    for (const off of offs) off();
    bus.close();
    await hub.stop();
  });
  const what = async (text, fn, timeout = 20_000) =>
    until(fn, { timeout, what: text }).catch(async (err) => {
      err.message += `\n${JSON.stringify([await bus.kv.fetch(`${INPUT}/status`), await bus.kv.fetch(`${PRODUCER}/status`), pixel])}\n${hub.logs().slice(-4000)}`;
      throw err;
    });
  let pixel = null;
  const builds = new Set();
  await what('the bus', () => bus.status === 'online');
  await what('the engine', async () => (await bus.kv.fetch('gst/main/status'))?.elements, 30_000);
  offs.push(bus.subscribe('test/@rgb', (data) => (pixel = [...new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, 3)])));
  offs.push(bus.kv.watch(PRODUCER, (_key, value) => value && builds.add(value.pipeline)));
  await bus.kv.put('gst/main/sampler/test', { id: 'test', owner: 'test', source: 'ch=main', areas: [{ x: 0.25, y: 0.25, width: 0.5, height: 0.5, columns: 1, rows: 1 }], frames: 'test/@rgb', rate: 30 });
  await bus.kv.put('playout/main/layer/10/producer', { type: 'input', input: 'bg' });

  const shows = (r, g) => pixel && Math.abs(pixel[0] - r) < 8 && Math.abs(pixel[1] - g) < 8;
  await what('the default of the file', () => shows(64, 0));
  await what('the input live', async () => (await bus.kv.fetch(`${INPUT}/status`))?.state === 'live');
  await bus.kv.put(INPUT, { ...(await bus.kv.fetch(INPUT)), params: { level: 1 } });
  const at = Date.now();
  await what('the new value in the picture', () => shows(255, 0), 5000);
  t.diagnostic(`a parameter shows after ${Date.now() - at} ms`);
  assert.equal(builds.size, 1, 'the graph is the same one');

  const save = async (text) => {
    const res = await fetch(`http://127.0.0.1:${hub.port}/files/playout/shaders/level.fs`, { method: 'PUT', body: text });
    assert.ok(res.ok, `saving answered ${res.status}`);
  };
  await save(shader('0.0, level, 0.0'));
  await what('the saved file in the picture', () => shows(0, 255));
  await save(shader('level, missing, 0.0'));
  const error = await what('the error', async () => (await bus.kv.fetch(`${INPUT}/status`))?.error);
  t.diagnostic(error);
  assert.match(error, /missing/);
  assert.match(error, /\b3\b/, 'the line of the file');
});
