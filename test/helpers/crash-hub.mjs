/**
 * A hub that a test can crash (SIGKILL) and start again on the same home and ports, for the backends that survive
 * the hub (`survivesHub`): they reconnect to the same router address, and the next hub adopts them.
 *
 *   const hub = await crashableHub({ extDir });   // a temporary home; extDir: the extensions folder (default ext/)
 *   await hub.start(); … await hub.crash(); await hub.start(); … await hub.stop();
 *   t.after(() => hub.cleanup());                   // kills the hubs and any backend left running, removes the home
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BusClient } from '../../public/bus-client.js';
import { BIN, ROOT, freePort, until, wait } from './browser-harness.mjs';

/** Whether a process runs (EPERM: it runs as someone else). */
export const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};

export async function crashableHub({ extDir, env = {}, home } = {}) {
  home ??= await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-crash-'));
  const [port, zenohPort, wsPort] = [await freePort(), await freePort(), await freePort()];
  const http = `http://127.0.0.1:${port}`;
  const procs = [];
  let current = null;
  let text = '';
  const runDir = path.join(home, 'data', 'run');

  const hub = {
    home,
    http,
    port,
    zenohPort,
    log: () => text,
    /** Starts a hub and waits for its HTTP server. */
    async start() {
      const proc = spawn(BIN, [], {
        env: {
          ...process.env,
          PORT: String(port),
          ZENOH_PORT: String(zenohPort), // fixed: a surviving backend reconnects to the same router address
          ZENOH_WS_PORT: String(wsPort),
          ZENOH_REST_PORT: '0',
          ZENOH_SCOUTING: '0',
          STUDIO_MDNS: '0',
          STUDIO_ROOT: ROOT,
          STUDIO_HOME: home,
          ...(extDir ? { STUDIO_EXT_DIR: extDir } : {}),
          LYRICS_ROOT: path.join(home, 'lenverse'),
          BIBLE_ROOT: path.join(home, 'bible'),
          ...env,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      proc.stdout.on('data', (d) => (text += d));
      proc.stderr.on('data', (d) => (text += d));
      procs.push(proc);
      current = proc;
      await until(async () => (await fetch(`${http}/api/info`)).ok, { timeout: 15_000, what: `hub HTTP\n${text}` });
      text += '\n--- hub started ---\n';
      return proc;
    },
    /** A client of the running hub, online. */
    async connect(name = 'crash-test') {
      const bus = new BusClient(null, { hub: http, name }).connect();
      await until(() => bus.status === 'online', { what: 'bus online' });
      return bus;
    },
    /** Kills the hub as a crash would: no shutdown, no last save. */
    async crash() {
      current.kill('SIGKILL');
      await once(current, 'exit');
      text += '\n--- hub killed ---\n';
    },
    /** A clean shutdown. */
    async stop() {
      if (current?.exitCode == null && current?.signalCode == null) {
        current.kill('SIGINT');
        await Promise.race([once(current, 'exit'), wait(8000)]);
      }
    },
    /** An extension's backend pid, once it runs. */
    async running(bus, id, timeout = 30_000) {
      let rec;
      await until(async () => (rec = await bus.kv.fetch(`ext/${id}/${bus.server.name}`))?.status === 'running', { timeout, what: `${id} running\n${text.slice(-6000)}` });
      return rec.pid;
    },
    async cleanup() {
      for (const proc of procs) if (proc.exitCode == null && proc.signalCode == null) proc.kill('SIGKILL');
      for (const f of await fsp.readdir(runDir).catch(() => [])) {
        if (!f.endsWith('.json')) continue;
        const { pid } = JSON.parse(await fsp.readFile(path.join(runDir, f), 'utf8').catch(() => '{}'));
        if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
      }
      await fsp.rm(home, { recursive: true, force: true });
    },
  };
  return hub;
}
