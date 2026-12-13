/**
 * One dmx engine per show. A second dmx-host that finds lead/dmx/<rank>/<zid> taken stays inert until it is stopped,
 * so the universes are not sent twice. A put on ext/dmx/@shutdown stops only the process it names ({ pid, agent }):
 * another machine's hub stopping its own engine leaves this one on air.
 *
 *   node ext/dmx/install.mjs && node --test ext/dmx/test/dmx-one-engine.test.mjs   (HUB_BIN=dist/studio-agent by default)
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BIN, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { alive, crashableHub } from '../../../test/helpers/crash-hub.mjs';

const EXT = fileURLToPath(new URL('..', import.meta.url));
const GOOS = { darwin: 'darwin', linux: 'linux' }[process.platform];
const GOARCH = { x64: 'amd64', arm64: 'arm64' }[process.arch];
const HOST_BIN = path.join(EXT, 'bin', `${GOOS}-${GOARCH}`, 'dmx-host');
const SKIP = !fs.existsSync(BIN) ? `${BIN} not found; run cargo dist` : !fs.existsSync(HOST_BIN) ? `${HOST_BIN} not found; run node ext/dmx/install.mjs` : undefined;

test('dmx: a second engine stays inert, and a shutdown stops only the process it names', { timeout: 90_000, skip: SKIP }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-dmx-one-'));
  const extDir = path.join(home, 'ext');
  await fsp.cp(EXT, path.join(extDir, 'dmx'), { recursive: true, filter: (src) => !src.startsWith(path.join(EXT, 'engine')) && !src.startsWith(path.join(EXT, 'test')) });
  const hub = await crashableHub({ home, extDir });
  let bus = null;
  let twin = null;
  t.after(async () => {
    twin?.kill('SIGKILL');
    bus?.close();
    await hub.cleanup();
  });

  await hub.start();
  bus = await hub.connect();
  const { name } = await (await fetch(`${hub.http}/api/info`)).json();
  await bus.kv.put('config/ext/dmx', { enabled: true });
  const pid = await hub.running(bus, 'dmx');

  // Another agent stopping its own engine: this one does not hear its name.
  bus.publish('ext/dmx/@shutdown', { pid, agent: `${name}-elsewhere` });
  bus.publish('ext/dmx/@shutdown', { pid: pid + 1, agent: name });
  await wait(1500);
  assert.ok(alive(pid), 'the engine ignores a shutdown naming another process');
  assert.equal((await bus.kv.fetch(`ext/dmx/${bus.server.name}`))?.status, 'running');

  // A twin on the same show: it finds the engine token taken and stays inert.
  let out = '';
  const manifest = JSON.parse(await fsp.readFile(path.join(extDir, 'dmx', 'manifest.json'), 'utf8'));
  twin = spawn(HOST_BIN, [], {
    env: {
      ...process.env,
      STUDIO_EXTENSION: JSON.stringify({ id: 'dmx', version: manifest.version, dir: path.join(extDir, 'dmx'), config: {} }),
      STUDIO_ZENOH_URL: `tcp/127.0.0.1:${hub.zenohPort}`,
      STUDIO_HTTP_URL: hub.http,
      STUDIO_NAME: 'twin',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  twin.stdout.on('data', (d) => (out += d));
  twin.stderr.on('data', (d) => (out += d));
  await until(() => /stays inert/.test(out), { timeout: 15_000, what: `the twin stands aside\n${out}` });
  assert.doesNotMatch(out, /dmx-host .* up/, 'the twin serves nothing');

  // Its own shutdown stops the twin, and only the twin.
  const exited = once(twin, 'exit');
  bus.publish('ext/dmx/@shutdown', { pid: twin.pid, agent: 'twin' });
  const [code] = await Promise.race([exited, wait(5000).then(() => ['timeout'])]);
  assert.equal(code, 0, `the twin stops on its own shutdown\n${out}`);
  twin = null;
  assert.ok(alive(pid), 'the first engine is still on air');
  assert.equal((await bus.kv.fetch(`ext/dmx/${bus.server.name}`))?.status, 'running');
});
