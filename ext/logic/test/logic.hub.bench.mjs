/**
 * Logic end-to-end benchmark through a real hub: a station's KV write → the router and its storage → the Logic
 * backend's watch → the rule run → the backend's KV write → the station's watch. Everything is a Zenoh client over
 * the hub's router, exactly as in production (ext/logic/test/logic\.bench.mjs measures the engine alone): the
 * backend on the Node SDK's native session (TCP, or UDP with ZENOH_UDP_PORT; STUDIO_BUS_LINK=ws for zenoh-ts), the
 * station on zenoh-ts over the WebSocket like a browser (BENCH_LINK=tcp|udp: a native session too).
 *
 *   node ext/logic/test/logic.hub.bench.mjs [--json] [--quick] [--saturate]
 *     --saturate      capacity instead of latency: unpaced writes, loop guard lifted (see saturate())
 *     HUB_BIN=…       another hub build (default dist/studio-hub)
 *     STUDIO_BUS_LINK=udp|tcp|ws   the backend's link (default: UDP when ZENOH_UDP_PORT is set, else TCP)
 *     BENCH_LINK=tcp|udp           the station on a native session instead of zenoh-ts
 *     SCENARIO=…      only the scenarios whose name contains this
 *     PROFILE_DIR=…   write a V8 CPU profile of the Logic backend there (--cpu-prof)
 *
 * The hub runs in a scratch root with only the shell and logic extensions (copied from this checkout; public/ and
 * sdk/ are symlinked) and a scratch home: no other backend adds traffic, and nothing of the user's state is touched.
 *
 * Reported per scenario:
 *   floor     one KV hop: the station's write seen by its own watch (what any reaction costs at least)
 *   e2e       trigger → every output seen by the station (two hops plus the engine)
 *   loaded    e2e while the input changes every 12 ms (≈83 Hz, under the 100 runs/s loop guard)
 *   runs/s    outputs the station saw per second under that load, summed over rules
 *   cpu       backend and hub CPU (µs) per trigger under load
 */
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BusClient } from '../../../public/bus-client.js';
import { NativeSession } from '../../../sdk/node/zenoh/session.js';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-hub'));
const args = new Set(process.argv.slice(2));
const JSON_OUT = args.has('--json');
const QUICK = args.has('--quick');
const SATURATE = args.has('--saturate');
class Done extends Error {}
const ITER = QUICK ? 60 : 200;
const LOAD_MS = QUICK ? 1000 : 2000;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
const r3 = (n) => (n == null ? null : Number(n.toFixed(3)));
const stats = (samples) => {
  const s = [...samples].sort((a, b) => a - b);
  return { p50: r3(pct(s, 0.5)), p95: r3(pct(s, 0.95)), max: r3(s.at(-1)) };
};

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function until(fn, { timeout = 15_000, interval = 20, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await wait(interval);
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}

/** CPU time of a process in µs (ps: [[dd-]hh:]mm:ss.cc). */
function cpuUs(pid) {
  try {
    const text = execFileSync('ps', ['-o', 'time=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    let [days, rest] = text.includes('-') ? text.split('-') : [0, text];
    const parts = rest.split(':').map(Number);
    let sec = 0;
    for (const p of parts) sec = sec * 60 + p;
    return (Number(days) * 86400 + sec) * 1e6;
  } catch {
    return null;
  }
}

async function startHub(configPatch = {}) {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-logic-bench-'));
  const root = path.join(scratch, 'root');
  const home = path.join(scratch, 'home');
  await fs.mkdir(path.join(root, 'ext'), { recursive: true });
  await fs.mkdir(home);
  for (const name of ['public', 'sdk', 'package.json']) await fs.symlink(path.join(ROOT, name), path.join(root, name));
  for (const id of ['shell', 'logic']) await fs.cp(path.join(ROOT, 'ext', id), path.join(root, 'ext', id), { recursive: true });
  if (Object.keys(configPatch).length) {
    const file = path.join(root, 'ext', 'logic', 'manifest.json');
    const manifest = JSON.parse(await fs.readFile(file, 'utf8'));
    Object.assign(manifest.config, configPatch);
    await fs.writeFile(file, JSON.stringify(manifest, null, 2));
  }
  const port = await freePort();
  let log = '';
  const hub = spawn(BIN, [], {
    env: { ...process.env, ...(process.env.PROFILE_DIR ? { NODE_OPTIONS: `--cpu-prof --cpu-prof-dir=${process.env.PROFILE_DIR}` } : {}), PORT: String(port), ZENOH_PORT: '0', ZENOH_WS_PORT: '0', ZENOH_REST_PORT: '0', ZENOH_SCOUTING: '0', STUDIO_MDNS: '0', STUDIO_ROOT: root, STUDIO_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hub.stdout.on('data', (d) => (log += String(d)));
  hub.stderr.on('data', (d) => (log += String(d)));
  try {
    await until(async () => (await fetch(`http://127.0.0.1:${port}/api/info`)).ok, { what: 'hub HTTP' });
  } catch (err) {
    hub.kill('SIGKILL');
    throw new Error(`${err.message}\n${log}`);
  }
  return {
    port,
    pid: hub.pid,
    logs: () => log,
    async stop() {
      if (hub.exitCode == null) {
        hub.kill('SIGINT');
        await Promise.race([once(hub, 'exit'), wait(3000)]);
        if (hub.exitCode == null) hub.kill('SIGKILL');
      }
      await fs.rm(scratch, { recursive: true, force: true });
    },
  };
}

/** A rule record (ext/logic/backend.js): `deps` inputs, the first one copied to `outputs` outputs. */
const ruleFor = ({ id, deps, outputs, rule, distinct, source }) => {
  const inp = {};
  for (let d = 0; d < deps; d++) inp[`i${d}`] = source ?? `bench/in${distinct ? `/${rule}` : ''}${deps > 1 ? `/d${d}` : ''}`;
  const expr = deps === 1 ? 'inp.i0' : `inp.i0 + 0 * (${Object.keys(inp).slice(1).map((a) => `inp.${a}`).join(' + ')})`;
  const out = {};
  const lines = [];
  for (let o = 0; o < outputs; o++) {
    out[`o${o}`] = `bench/out/${rule}/${o}`;
    lines.push(`out.o${o} = ${expr};`);
  }
  return { name: id, enabled: true, in: inp, out, code: lines.join('\n') };
};

const SCENARIOS = [
  { name: '1 rule · 1 dep · 1 output', rules: 1, deps: 1, outputs: 1 },
  { name: '10 rules · shared dep', rules: 10, deps: 1, outputs: 1 },
  { name: '100 rules · shared dep', rules: 100, deps: 1, outputs: 1 },
  { name: '1 rule · 16 deps', rules: 1, deps: 16, outputs: 1 },
  { name: '1 rule · 1 dep · 8 outputs', rules: 1, deps: 1, outputs: 8 },
  { name: '100 rules · own dep each (burst)', rules: 100, deps: 1, outputs: 1, distinct: true },
];

async function scenario(bus, hubPid, cfg) {
  const { rules, deps, outputs, distinct = false } = cfg;
  const ids = Array.from({ length: rules }, (_, r) => `b${r}`);
  const allInputs = new Set();
  for (let r = 0; r < rules; r++) for (let d = 0; d < deps; d++) allInputs.add(`bench/in${distinct ? `/${r}` : ''}${deps > 1 ? `/d${d}` : ''}`);
  const primary = (r) => `bench/in${distinct ? `/${r}` : ''}${deps > 1 ? '/d0' : ''}`;
  const triggers = distinct ? ids.map((_, r) => primary(r)) : [primary(0)];

  // Station side: one watch over every output and one over the inputs (the one-hop floor).
  const expected = new Map(); // output key → value awaited
  let pendingOutputs = 0;
  let resolveRound = null;
  let outputsSeen = 0;
  const offOut = bus.kv.watch('bench/out/**', (key, value, meta) => {
    if (meta.initial) return;
    outputsSeen++;
    if (expected.get(key) === value) {
      expected.delete(key);
      if (--pendingOutputs === 0 && resolveRound) resolveRound(now());
    }
  });
  let floorWaiter = null;
  const offIn = bus.kv.watch(triggers[0], (key, value, meta) => {
    if (!meta.initial && floorWaiter && floorWaiter.value === value) floorWaiter.resolve(now());
  });
  await Promise.all([offOut.ready, offIn.ready]);

  for (const key of allInputs) await bus.kv.put(key, 0);
  for (let r = 0; r < rules; r++) await bus.kv.put(`logic/rule/${ids[r]}`, ruleFor({ id: ids[r], deps, outputs, rule: r, distinct }));
  await until(async () => {
    const s = await bus.request('logic/status', null, { timeout: 2000 });
    return ids.every((id) => s.rules[id]?.ready && s.rules[id].compiled !== false && s.rules[id].runs >= 1);
  }, { what: 'rules ready', timeout: 30_000 });
  await wait(100);

  const outputKeys = [];
  for (let r = 0; r < rules; r++) for (let o = 0; o < outputs; o++) outputKeys.push({ key: `bench/out/${r}/${o}`, rule: r });

  let seq = 1;
  const round = async () => {
    const v = ++seq;
    expected.clear();
    for (const { key } of outputKeys) expected.set(key, v);
    pendingOutputs = outputKeys.length;
    const done = new Promise((resolve) => (resolveRound = resolve));
    const t0 = now();
    if (distinct) for (const key of triggers) bus.kv.put(key, v);
    else bus.kv.put(triggers[0], v);
    const t1 = await Promise.race([done, wait(2000).then(() => null)]);
    resolveRound = null;
    return t1 == null ? null : t1 - t0;
  };

  // Warm-up.
  for (let i = 0; i < 10; i++) {
    await round();
    await wait(12);
  }

  // One-hop floor: the station's own write seen by its own watch.
  const floor = [];
  for (let i = 0; i < ITER; i++) {
    const v = ++seq;
    const seen = new Promise((resolve) => (floorWaiter = { value: v, resolve }));
    const t0 = now();
    bus.kv.put(triggers[0], v);
    floor.push((await seen) - t0);
    await wait(12); // the rules react too: stay under the 100 runs/s loop guard
  }
  floorWaiter = null;
  await wait(50);

  // Idle e2e: one trigger at a time.
  const e2e = [];
  let lost = 0;
  for (let i = 0; i < ITER; i++) {
    const ms = await round();
    if (ms == null) lost++;
    else e2e.push(ms);
    await wait(12);
  }

  // Under load: a trigger every 12 ms, each timed until its outputs appear (or a newer trigger supersedes it).
  await wait(1100); // the loop guard's window is clean
  const loaded = [];
  const sent = new Map(); // value → t0
  const offLoad = bus.kv.watch(`bench/out/${rules - 1}/${outputs - 1}`, (key, value, meta) => {
    if (meta.initial) return;
    const t0 = sent.get(value);
    if (t0 != null) {
      loaded.push(now() - t0);
      sent.delete(value);
    }
  });
  await offLoad.ready;
  const seen0 = outputsSeen;
  const cpuB0 = cpuUs(bus.backendPid);
  const cpuH0 = cpuUs(hubPid);
  const tStart = now();
  let triggered = 0;
  while (now() - tStart < LOAD_MS) {
    const v = ++seq;
    sent.set(v, now());
    triggered++;
    if (distinct) for (const key of triggers) bus.kv.put(key, v);
    else bus.kv.put(triggers[0], v);
    await wait(12);
  }
  await wait(300);
  const elapsed = now() - tStart - 300;
  const cpuB = cpuUs(bus.backendPid) - cpuB0;
  const cpuH = cpuUs(hubPid) - cpuH0;
  offLoad();
  const loadSeen = outputsSeen - seen0;

  const s = await bus.request('logic/status', null, { timeout: 2000 });
  const tripped = ids.filter((id) => s.rules[id]?.tripped).length;

  offOut();
  offIn();
  for (const id of ids) await bus.kv.delete(`logic/rule/${id}`);
  for (const key of allInputs) await bus.kv.delete(key).catch(() => {});
  for (const { key } of outputKeys) await bus.kv.delete(key).catch(() => {});
  await wait(200);

  return {
    scenario: cfg.name,
    floor: stats(floor),
    e2e: stats(e2e),
    lost,
    loaded: loaded.length ? stats(loaded) : null,
    runsPerSecond: Number(((loadSeen / outputs) * 1000 / elapsed).toFixed(1)),
    expectedRunsPerSecond: Number(((triggered * rules) * 1000 / elapsed).toFixed(1)),
    cpuBackendUsPerTrigger: cpuB0 == null ? null : Math.round(cpuB / triggered),
    cpuHubUsPerTrigger: cpuH0 == null ? null : Math.round(cpuH / triggered),
    tripped,
  };
}

/**
 * Capacity: drive the input with a window of writes in flight and no pacing, the loop guard lifted, and count
 * what the engine completes (the status `runs` counter) and what the station sees. The paced scenarios above
 * only echo their own trigger rate.
 */
async function saturate(bus, hubPid, rules, outputs = 1, rate = Infinity, viaBus = false) {
  const ids = Array.from({ length: rules }, (_, r) => `s${r}`);
  let seen = 0;
  const offOut = bus.kv.watch('bench/out/**', (key, value, meta) => {
    if (!meta.initial) seen++;
  });
  await offOut.ready;
  await bus.kv.put('bench/in', 0);
  for (let r = 0; r < rules; r++) await bus.kv.put(`logic/rule/${ids[r]}`, ruleFor({ id: ids[r], deps: 1, outputs, rule: r, distinct: false, source: viaBus ? 'bus:bench/bus' : undefined }));
  if (viaBus) for (let i = 0; i < 5; i++) { bus.publish('bench/bus', 0); await wait(20); }
  const runsOf = async () => {
    const s = await bus.request('logic/status', null, { timeout: 5000 });
    return { runs: ids.reduce((n, id) => n + (s.rules[id]?.runs ?? 0), 0), tripped: ids.filter((id) => s.rules[id]?.tripped).length, ready: ids.every((id) => s.rules[id]?.ready && s.rules[id].compiled !== false) };
  };
  await until(async () => (await runsOf()).ready && (await runsOf()).runs >= rules, { what: 'rules ready', timeout: 30_000 });
  await wait(200);
  const before = await runsOf();
  const seen0 = seen;
  const cpuB0 = cpuUs(bus.backendPid);
  const cpuH0 = cpuUs(hubPid);
  const t0 = now();
  let seq = 0;
  let inflight = 0;
  const WINDOW = 32;
  while (now() - t0 < LOAD_MS) {
    // Unbounded: keep a window of writes in flight. Otherwise send what the offered rate says is due.
    const due = Number.isFinite(rate) ? Math.floor(((now() - t0) * rate) / 1000) - seq : viaBus ? 2000 : WINDOW - inflight;
    if (viaBus) for (let i = 0; i < due && i < 2000; i++) bus.publish('bench/bus', ++seq);
    else for (let i = 0; i < due && inflight < 256; i++) {
      inflight++;
      bus.kv.put('bench/in', ++seq).catch(() => {}).finally(() => inflight--);
    }
    await new Promise((resolve) => setImmediate(resolve)); // not setTimeout(1): ~1.4 ms on macOS, which sends in bursts that KV coalesces
  }
  const sentElapsed = now() - t0;
  const sent = seq;
  await wait(300);
  const after = await runsOf();
  const cpuB = cpuUs(bus.backendPid) - cpuB0;
  const cpuH = cpuUs(hubPid) - cpuH0;
  const runs = after.runs - before.runs;
  offOut();
  for (const id of ids) await bus.kv.delete(`logic/rule/${id}`);
  await bus.kv.delete('bench/in').catch(() => {});
  await wait(300);
  const sec = (sentElapsed + 300) / 1000;
  return {
    scenario: `${viaBus ? 'bus ' : ''}${Number.isFinite(rate) ? `${rate}/s` : 'flood'}: ${rules} rule${rules > 1 ? 's' : ''} · ${outputs} out`,
    writesPerSecond: Math.round(sent / (sentElapsed / 1000)),
    runsPerSecond: Math.round(runs / sec),
    runsPerWritePerRule: Number((runs / rules / sent).toFixed(2)),
    outputsSeenPerSecond: Math.round((seen - seen0) / sec),
    cpuBackendPct: cpuB0 == null ? null : Math.round((cpuB / 1e6 / sec) * 100),
    cpuHubPct: cpuH0 == null ? null : Math.round((cpuH / 1e6 / sec) * 100),
    tripped: after.tripped,
  };
}

const hub = await startHub(SATURATE ? { maxRunsPerSecond: 1_000_000 } : {});
const hubUrl = `http://127.0.0.1:${hub.port}`;
const LINK = process.env.BENCH_LINK;
let bus;
if (LINK === 'tcp' || LINK === 'udp') {
  const { zenoh } = await (await fetch(`${hubUrl}/api/info`)).json();
  const url = `${LINK}/127.0.0.1:${LINK === 'udp' ? zenoh.udpPort : zenoh.port}`;
  bus = new BusClient(url, { hub: hubUrl, name: 'bench-station', openSession: () => NativeSession.open(url) });
} else bus = new BusClient(null, { hub: hubUrl, name: 'bench-station' });
bus.connect();
const results = [];
try {
  await until(() => bus.status === 'online', { what: 'bus' });
  const ext = await until(async () => {
    const rec = await bus.kv.fetch('ext/logic');
    return rec?.status === 'running' && rec;
  }, { what: 'logic backend' });
  bus.backendPid = ext.pid;
  await wait(500); // the backend's clock burst and first watches settle
  if (SATURATE) {
    const sweep = [];
    for (const [rules, outputs] of [[1, 1], [100, 1]]) for (const rate of [500, 2000, 8000, 32000, Infinity]) sweep.push([rules, outputs, rate, false]);
    for (const rate of [8000, 32000]) sweep.push([1, 1, rate, true]);
    if (process.env.SWEEP) { const [r, o, rate, b] = process.env.SWEEP.split(','); sweep.length = 0; sweep.push([Number(r), Number(o), rate === 'inf' ? Infinity : Number(rate), b === 'bus']); }
    for (const [rules, outputs, rate, viaBus] of sweep) {
      const res = await saturate(bus, hub.pid, rules, outputs, rate, viaBus);
      results.push(res);
      if (!JSON_OUT) console.log(`${res.scenario.padEnd(26)} in ${String(res.writesPerSecond).padStart(6)}/s  runs ${String(res.runsPerSecond).padStart(7)}/s (${res.runsPerWritePerRule}/write/rule)  outputs seen ${String(res.outputsSeenPerSecond).padStart(7)}/s  cpu backend ${res.cpuBackendPct}% hub ${res.cpuHubPct}%${res.tripped ? `  tripped ${res.tripped}` : ''}`);
    }
    throw new Done();
  }
  const only = process.env.SCENARIO;
  for (const cfg of SCENARIOS) {
    if (only && !cfg.name.includes(only)) continue;
    const res = await scenario(bus, hub.pid, cfg);
    results.push(res);
    if (!JSON_OUT) {
      const f = (s) => (s ? `${s.p50}/${s.p95}` : '—');
      console.log(
        `${res.scenario.padEnd(34)} floor ${f(res.floor).padEnd(13)} e2e ${f(res.e2e).padEnd(13)} loaded ${f(res.loaded).padEnd(13)} ` +
          `${String(res.runsPerSecond).padStart(7)}/${res.expectedRunsPerSecond} runs/s  cpu be ${res.cpuBackendUsPerTrigger} hub ${res.cpuHubUsPerTrigger} µs/trig` +
          `${res.lost ? `  lost ${res.lost}` : ''}${res.tripped ? `  tripped ${res.tripped}` : ''}`,
      );
    }
  }
} catch (err) {
  if (err instanceof Done) {
    /* saturation mode ends here */
  } else {
  console.error(err);
  console.error(hub.logs().split('\n').slice(-40).join('\n'));
  process.exitCode = 1;
  }
} finally {
  bus.close();
  await hub.stop();
}
if (JSON_OUT) console.log(JSON.stringify(results, null, 2));
