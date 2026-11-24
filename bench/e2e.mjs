/**
 * End-to-end benchmark: a real hub (no extensions), K browser clients (public/bus-client.js: NATS over
 * WebSocket, straight to the hub's NATS server), one publisher flooding M messages. Reports delivered msg/s, p50/p99 latency and
 * the hub's CPU.
 *   go build -o dist/studio-hub ./core/studio-hub && node bench/e2e.mjs
 *   env: CLIENTS=10 M=50000 RATE=0 (msgs/s, 0 = flood) PORT=8099 HUB_BIN=dist/studio-hub BUS=proxy (via /nats)
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BusClient } from '../public/bus-client.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLIENTS = Number(process.env.CLIENTS ?? 10);
const M = Number(process.env.M ?? 50_000);
const PORT = Number(process.env.PORT ?? 8099);
const RATE = Number(process.env.RATE ?? 0);
const BIN = path.resolve(ROOT, process.env.HUB_BIN ?? `dist/studio-hub${process.platform === 'win32' ? '.exe' : ''}`);
if (!fs.existsSync(BIN)) throw new Error(`${BIN} not found: run go build -o dist/studio-hub ./core/studio-hub`);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-bench-'));
fs.mkdirSync(path.join(tmp, 'ext'));
const hub = spawn(BIN, [], {
  env: { ...process.env, PORT: String(PORT), STUDIO_MDNS: '0', STUDIO_ROOT: ROOT, STUDIO_HOME: tmp, STUDIO_EXT_DIR: path.join(tmp, 'ext'), NATS_PORT: '-1', NATS_WS_PORT: process.env.NATS_WS_PORT ?? '-1' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise((resolve) => hub.stdout.on('data', (d) => String(d).includes('ready') && resolve()));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const open = async () => {
  // BUS=proxy measures the /nats fallback; by default browsers connect straight to NATS, as in the UI.
  const c = new BusClient(process.env.BUS === 'proxy' ? `ws://127.0.0.1:${PORT}/nats` : null, { hub: `http://127.0.0.1:${PORT}` }).connect();
  while (c.status !== 'online') await wait(20);
  return c;
};

const subs = await Promise.all(Array.from({ length: CLIENTS }, open));
const lat = [];
let received = 0;
let done;
const allDone = new Promise((r) => (done = r));
for (const c of subs) {
  c.subscribe('bench.*', (d) => {
    received++;
    if (d.i % 100 === 0) lat.push(performance.now() + performance.timeOrigin - d.t);
    if (received === M * CLIENTS) done();
  });
}
const pub = await open();
await wait(300);
const hubCpu = async () => {
  const { cpu } = await (await fetch(`http://127.0.0.1:${PORT}/api/info`)).json();
  return cpu.user + cpu.system;
};
const cpu0 = await hubCpu();
const t0 = performance.now();
for (let i = 0; i < M; i++) {
  pub.publish(`bench.${i % 8}`, { i, t: performance.now() + performance.timeOrigin, v: [0.1, 0.2, 0.3] });
  if (RATE) {
    const due = t0 + ((i + 1) * 1000) / RATE;
    const now = performance.now();
    if (due - now > 2) await wait(due - now);
  } else if (i % 256 === 0) {
    await wait(0); // let the batch go out
    while (pub._ws?.bufferedAmount > 1 << 20) await wait(1);
  }
}
const timeout = setTimeout(() => done(), 60_000);
await allDone;
clearTimeout(timeout);
const cpuUs = (await hubCpu()) - cpu0;
const s = (performance.now() - t0) / 1000;
lat.sort((a, b) => a - b);
const pct = (p) => lat[Math.min(lat.length - 1, Math.floor(lat.length * p))]?.toFixed(1);
const cpuAvg = `${((cpuUs / 1000 / (performance.now() - t0)) * 100).toFixed(1)}%`;
const { stats } = await (await fetch(`http://127.0.0.1:${PORT}/api/info`)).json();
console.log(`clients=${CLIENTS} msgs=${M}${RATE ? ` @${RATE}/s` : ' flood'}: hub cpu ${cpuAvg}, delivered ${received}/${M * CLIENTS} in ${s.toFixed(2)} s → ${Math.round(received / s)} msg/s, latency p50 ${pct(0.5)} ms p99 ${pct(0.99)} ms, slow consumers ${stats.slowConsumers}`);
for (const c of [...subs, pub]) c.close();
hub.kill('SIGINT');
await wait(500);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(0);
