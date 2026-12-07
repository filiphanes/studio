/**
 * Pub/sub fan-out through a real hub: paced loads, then a flood. The clients are BusClients on zenoh-ts over the
 * WebSocket (the browsers' path), or on the Node SDK's native session over TCP or UDP (BENCH_LINK).
 * Subscribers run in worker processes (several clients each), the publisher(s) in others; latency is publish →
 * delivery on the machine clock (performance.timeOrigin + now), sampled every 7th delivery. Results and the NATS-era
 * baseline are in docs/BENCHMARKS.md.
 *
 *   node test/fanout.bench.mjs              HUB_BIN=… another hub build (default dist/studio-hub)
 *   SCENARIO=200k node test/fanout.bench.mjs   only the scenarios whose name contains this
 *   BENCH_SECONDS=30 …                      a longer publishing window (to profile the hub meanwhile)
 *   BENCH_LINK=tcp|udp …                    native sessions (sdk/node/zenoh) instead of zenoh-ts over WebSocket
 *
 * The hub runs in a scratch root with only the shell extension (public/ and sdk/ symlinked) and a scratch home, on
 * random ports with scouting and mDNS off: nothing of the user's state or live hub is touched.
 *
 * Reported per scenario: deliveries per second, the share of offered deliveries that arrived, p50/p99 latency and the
 * hub's CPU (100 % = one core) over the publishing window.
 */
import { execFileSync, fork, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BusClient } from '../public/bus-client.js';
import { NativeSession } from '../sdk/node/zenoh/session.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SELF = fileURLToPath(import.meta.url);
const KEY = 'bench/fan';
const LINK = process.env.BENCH_LINK || 'ws';
/** A bus client on the chosen link (BENCH_URL: the router's tcp/udp locator, set by the main process). */
const busClient = (hub, name) =>
  LINK === 'ws' ? new BusClient(null, { hub, name }) : new BusClient(process.env.BENCH_URL, { hub, name, openSession: () => NativeSession.open(process.env.BENCH_URL) });
const clock = () => performance.timeOrigin + performance.now();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 20000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await wait(20);
  }
  throw new Error('timeout');
};
const quiet = () => {
  // zenoh-ts logs every session open; keep the report readable.
  const log = console.log;
  console.log = (...a) => (typeof a[0] === 'string' && /^(Connected to|Successfully opened)/.test(a[0]) ? undefined : log(...a));
  console.warn = () => {};
};

if (process.argv[2] === 'sub') {
  // ── worker: N subscriber clients; reports the delivery count and latency samples ──
  quiet();
  const [, , , hub, n] = process.argv;
  const clients = [];
  let lat = [];
  let count = 0;
  let measuring = false;
  for (let i = 0; i < Number(n); i++) {
    const bus = busClient(hub, `sub-${process.pid}-${i}`).connect();
    await until(() => bus.status === 'online');
    const c = { bus, probed: false };
    bus.subscribe(KEY, (m) => {
      if (m?.probe) c.probed = true;
      else if (measuring && m?.t) {
        count++;
        if (count % 7 === 0) lat.push(clock() - m.t);
      }
    });
    clients.push(c);
  }
  process.send({ type: 'subscribed' });
  process.on('message', async (msg) => {
    if (msg.type === 'probe?') process.send({ type: 'probe', ok: clients.every((c) => c.probed) });
    if (msg.type === 'start') {
      count = 0;
      lat = [];
      measuring = true;
    }
    if (msg.type === 'stop') {
      await wait(500); // in-flight deliveries land
      measuring = false;
      process.send({ type: 'result', count, lat });
    }
    if (msg.type === 'exit') {
      for (const c of clients) c.bus.close();
      process.exit(0);
    }
  });
} else if (process.argv[2] === 'pub') {
  // ── worker: one publisher, paced (messages/s) or flat out ──
  quiet();
  const [, , , hub, rate, seconds] = process.argv;
  const bus = busClient(hub, `pub-${process.pid}`).connect();
  await until(() => bus.status === 'online');
  process.send({ type: 'ready' });
  process.on('message', async (msg) => {
    if (msg.type === 'exit') {
      bus.close();
      process.exit(0);
    }
    if (msg.type !== 'go') return;
    let sent = 0;
    const end = Date.now() + Number(seconds) * 1000;
    if (rate === 'flood') {
      while (Date.now() < end) {
        for (let i = 0; i < 200; i++) bus.publish(KEY, { t: clock(), n: sent++ });
        await new Promise((r) => setImmediate(r));
      }
    } else {
      const start = Date.now();
      while (Date.now() < end) {
        const due = ((Date.now() - start) / 1000) * Number(rate);
        while (sent < due) bus.publish(KEY, { t: clock(), n: sent++ });
        await wait(10);
      }
    }
    await wait(200);
    process.send({ type: 'sent', sent });
  });
} else {
  // ── main ──
  quiet();
  const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-hub'));
  const freePort = () =>
    new Promise((res) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => res(p));
      });
    });
  const port = await freePort();
  const zenohPort = await freePort(); // TCP; the UDP listener takes the same number (UDP and TCP ports are separate)
  process.env.BENCH_URL = `${LINK}/127.0.0.1:${zenohPort}`; // inherited by the workers
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fanout-root-'));
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'fanout-home-'));
  await fs.mkdir(path.join(root, 'ext'));
  await fs.cp(path.join(ROOT, 'ext', 'shell'), path.join(root, 'ext', 'shell'), { recursive: true });
  for (const name of ['public', 'sdk', 'package.json']) await fs.symlink(path.join(ROOT, name), path.join(root, name));
  const hubProc = spawn(BIN, [], {
    env: { ...process.env, PORT: String(port), ZENOH_PORT: String(zenohPort), ZENOH_UDP_PORT: LINK === 'udp' ? String(zenohPort) : '0', ZENOH_WS_PORT: '0', ZENOH_REST_PORT: '0', ZENOH_SCOUTING: '0', STUDIO_MDNS: '0', STUDIO_ROOT: root, STUDIO_HOME: home },
    stdio: 'ignore',
  });
  const hub = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${hub}/api/info`).catch(() => null))?.ok);
  const cpu = () => {
    const t = execFileSync('ps', ['-o', 'time=', '-p', String(hubProc.pid)], { encoding: 'utf8' }).trim();
    const parts = t.split(':').map(Number);
    return parts.reduce((a, x) => a * 60 + x, 0);
  };
  const pct = (a, p) => a[Math.min(a.length - 1, Math.floor(a.length * p))];
  const once = (child, type) =>
    new Promise((r) =>
      child.on('message', function h(m) {
        if (m.type === type) {
          child.off('message', h);
          r(m);
        }
      }),
    );
  const worker = (...args) => fork(SELF, args, { execArgv: ['--disable-warning=ExperimentalWarning'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });

  async function scenario(name, { workers, perWorker, publishers, rate, seconds: planned }) {
    let seconds = planned;
    if (process.env.SCENARIO && !name.includes(process.env.SCENARIO)) return;
    if (process.env.BENCH_SECONDS) seconds = Number(process.env.BENCH_SECONDS);
    const subs = Array.from({ length: workers }, () => worker('sub', hub, String(perWorker)));
    await Promise.all(subs.map((c) => once(c, 'subscribed')));
    const probe = busClient(hub, 'probe').connect();
    await until(() => probe.status === 'online');
    await until(async () => {
      probe.publish(KEY, { probe: true });
      const r = await Promise.all(subs.map((c) => (c.send({ type: 'probe?' }), once(c, 'probe'))));
      return r.every((x) => x.ok);
    });
    probe.close();
    const pubs = Array.from({ length: publishers }, () => worker('pub', hub, String(rate), String(seconds)));
    await Promise.all(pubs.map((c) => once(c, 'ready')));
    for (const c of subs) c.send({ type: 'start' });
    const cpu0 = cpu();
    const t0 = Date.now();
    for (const c of pubs) c.send({ type: 'go' });
    const sent = (await Promise.all(pubs.map((c) => once(c, 'sent')))).reduce((a, m) => a + m.sent, 0);
    const elapsed = (Date.now() - t0) / 1000;
    const cpu1 = cpu();
    const results = await Promise.all(subs.map((c) => (c.send({ type: 'stop' }), once(c, 'result'))));
    for (const c of [...subs, ...pubs]) c.send({ type: 'exit' });
    const delivered = results.reduce((a, r) => a + r.count, 0);
    const lat = results.flatMap((r) => r.lat).sort((a, b) => a - b);
    const clients = workers * perWorker;
    console.log(
      `${name.padEnd(36)} ${String(Math.round(delivered / elapsed)).padStart(9)}/s  ${((delivered / (sent * clients)) * 100).toFixed(1).padStart(5)} %  p50 ${pct(lat, 0.5)?.toFixed(2)} ms  p99 ${pct(lat, 0.99)?.toFixed(2)} ms  hub cpu ${Math.round(((cpu1 - cpu0) / elapsed) * 100)} %  (${sent} sent, ${Math.round(sent / elapsed)}/s)`,
    );
    await wait(1000);
  }

  console.log(`clients: ${LINK === 'ws' ? 'zenoh-ts over WebSocket' : `native sessions over ${LINK.toUpperCase()}`}`);
  try {
    await scenario('3000 pub/s × 20 clients (60k/s)', { workers: 4, perWorker: 5, publishers: 1, rate: 3000, seconds: 6 });
    await scenario('10000 pub/s × 20 clients (200k/s)', { workers: 5, perWorker: 4, publishers: 1, rate: 10000, seconds: 6 });
    await scenario('20000 pub/s × 20 clients (400k/s)', { workers: 5, perWorker: 4, publishers: 2, rate: 10000, seconds: 6 });
    await scenario('flood, 2 publishers × 10 clients', { workers: 5, perWorker: 2, publishers: 2, rate: 'flood', seconds: 5 });
  } finally {
    hubProc.kill('SIGINT');
    await wait(500);
    hubProc.kill('SIGKILL');
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true }).catch(() => {});
  }
  process.exit(0);
}
