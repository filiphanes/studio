/**
 * The engines (ext/gst, ext/dmx) for the tests that start one themselves, beside a hub that has none: the installed programs,
 * or the ones that GST_HOST_BIN and DMX_HOST_BIN name (a build not installed yet). And a link that can be cut.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { BIN, ROOT, exited } from './browser-harness.mjs';

function engineBinary(id) {
  const build = process.env[`${id.toUpperCase()}_HOST_BIN`];
  if (build) return path.resolve(build);
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'ext', id, 'manifest.json'), 'utf8'));
  const goos = { win32: 'windows' }[process.platform] ?? process.platform;
  const goarch = { x64: 'amd64' }[process.arch] ?? process.arch;
  const rel = manifest.backend?.command?.[`${goos}-${goarch}`];
  return rel ? path.join(ROOT, 'ext', id, rel) : null;
}
const missing = (id) => !fs.existsSync(engineBinary(id) ?? '');

/** Why a test that needs the hub and both engines is skipped, or undefined. */
export const SKIP = !fs.existsSync(BIN) ? `${BIN} not found; run cargo dist` : missing('gst') || missing('dmx') ? 'an engine is not installed; run make -C ext/gst/engine and make -C ext/dmx/engine' : undefined;

/** Engine `id` on the hub at `endpoint`, until the test ends. Returns its log as a function, with its process as `proc`. */
export function startEngine(t, { endpoint, namespace }, id, extra = {}) {
  const env = { ...process.env, STUDIO_ZENOH_URL: endpoint, STUDIO_NAMESPACE: namespace, STUDIO_RANK: '7', ...extra };
  delete env.STUDIO_EXTENSION;
  delete env.STUDIO_NAME;
  let log = '';
  const proc = spawn(engineBinary(id), [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.on('data', (d) => (log += String(d)));
  proc.stderr.on('data', (d) => (log += String(d)));
  t.after(async () => {
    if (proc.exitCode == null) {
      proc.kill('SIGTERM');
      await exited(proc, 5000);
      if (proc.exitCode == null) proc.kill('SIGKILL');
    }
  });
  return Object.assign(() => log, { proc });
}

/**
 * A TCP link to `port` that can be cut and healed, and counts its `connections`. What goes through takes `delay` ms each way.
 * `seen` gets what the near side sends, before it goes on.
 */
export async function cable(t, port, { delay = 0, seen } = {}) {
  const open = new Set();
  let up = true;
  const pass = (fn) => (delay ? setTimeout(fn, delay) : fn());
  const server = net.createServer((near) => {
    if (!up) return near.destroy();
    link.connections++;
    const far = net.connect(port, '127.0.0.1');
    for (const [from, to] of [[near, far], [far, near]]) {
      open.add(from);
      from.setNoDelay(true);
      from.on('error', () => {});
      from.on('close', () => (open.delete(from), pass(() => to.destroy())));
      from.on('data', (data) => {
        if (from === near) seen?.(data);
        pass(() => to.write(data));
      });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const cut = () => {
    up = false;
    for (const socket of open) socket.destroy();
  };
  t.after(() => (cut(), server.close()));
  const link = { port: server.address().port, connections: 0, cut, heal: () => (up = true) };
  return link;
}
