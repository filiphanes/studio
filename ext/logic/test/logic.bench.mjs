/**
 * Logic engine benchmark: execution of rules triggered by value changes.
 *
 * Runs the real engine (ext/logic/backend.js createLogicEngine) against an in-memory transport, so the numbers
 * are the engine's own: input fan-out, the batch scheduler, the compiled run and output writes. No hub, no Zenoh,
 * no browser: the end-to-end path is ext/logic/test/logic.hub.bench.mjs, the behaviour ext/logic/test/logic.test.mjs.
 *
 *   node ext/logic/test/logic.bench.mjs [--json]
 *
 * Reported per scenario: trigger→output latency (p50/p95), rule-runs per second and CPU per trigger.
 * The transport delivers synchronously, so latencies are a floor for a real hub (which adds Zenoh delivery and
 * the storage round trip).
 */
import { createLogicEngine } from '../backend.js';

const args = new Set(process.argv.slice(2));
const JSON_OUT = args.has('--json');
const now = () => performance.now();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
const round = (n, digits = 2) => Number(n.toFixed(digits));

/** An in-memory transport with the engine's contract (sub/get/pub/serve/now), counting output writes. */
function createHarness() {
  const values = new Map();
  const subs = new Map(); // key → Set<fn>
  const waiters = new Map(); // key → [resolve]
  const writes = new Map(); // key → count

  const notify = (key, value) => {
    const set = subs.get(key);
    if (set) for (const fn of [...set]) fn(value, key);
  };

  const transport = {
    now,
    sub(key, fn) {
      let set = subs.get(key);
      if (!set) subs.set(key, (set = new Set()));
      set.add(fn);
      return () => set.delete(fn);
    },
    get: (key) => values.get(key),
    pub: (key) => (value) => {
      values.set(key, value);
      writes.set(key, (writes.get(key) ?? 0) + 1);
      const list = waiters.get(key);
      if (list) {
        waiters.delete(key);
        for (const resolve of list) resolve(now());
      }
      notify(key, value);
    },
    serve: () => () => {},
  };

  return {
    transport,
    values,
    /** A client write to an input key. */
    emit(key, value) {
      values.set(key, value);
      notify(key, value);
    },
    nextWrite(key) {
      return new Promise((resolve) => {
        let list = waiters.get(key);
        if (!list) waiters.set(key, (list = []));
        list.push(resolve);
      });
    },
    clearCounts: () => writes.clear(),
    count: (key) => writes.get(key) ?? 0,
  };
}

/** A rule reading `deps` inputs (one shared key, or distinct ones) and writing `outputs` outputs. */
const ruleFor = ({ r, deps, outputs, shared, enabled }) => {
  const inp = {};
  for (let d = 0; d < deps; d++) inp[`a${d}`] = shared ? 'bench/in' : `bench/in/${d}`;
  const out = {};
  for (let o = 0; o < outputs; o++) out[`o${o}`] = `bench/out/${r}/${o}`;
  const sum = Object.keys(inp).map((a) => `inp.${a}`).join(' + ');
  const code = Object.keys(out).map((a, o) => `out.${a} = ${sum} + ${o};`).join('\n');
  return { name: `Rule ${r}`, enabled, in: inp, out, code };
};

async function start({ rules = 1, deps = 1, outputs = 1, shared = true, enabled = true }) {
  const h = createHarness();
  const errors = [];
  for (let d = 0; d < deps; d++) h.values.set(shared ? 'bench/in' : `bench/in/${d}`, 0);
  const engine = createLogicEngine(h.transport, { maxRunsPerSecond: 100, onError: (id, err) => errors.push({ id, err }) });
  for (let r = 0; r < rules; r++) engine.setRule(`r${r}`, ruleFor({ r, deps, outputs, shared, enabled }));
  await sleep(60); // the initial run after loading
  h.clearCounts();
  return { h, errors, cleanup: () => engine.close() };
}

/**
 * Trigger one change and wait until every rule's first output was written; repeat.
 * Spaced at 12 ms (≈83 triggers/s): above a 60 Hz fader, below the engine's 100 runs/s loop guard, so
 * the guard does not pause the rule and stop the measurement.
 */
async function measureLatency(h, depKey, outputKeys, iterations = 200) {
  const samples = [];
  for (let i = 0; i < iterations; i++) {
    const waits = outputKeys.map((key) => h.nextWrite(key));
    const t0 = now();
    h.emit(depKey, i + 1);
    await Promise.all(waits);
    samples.push(now() - t0);
    await sleep(12);
  }
  samples.sort((a, b) => a - b);
  return { p50: percentile(samples, 0.5), p95: percentile(samples, 0.95), max: samples.at(-1) };
}

/** Change the dependency every 12 ms for a second; count completed runs and the CPU they cost. */
async function measureThroughput(h, depKey, outputKeys) {
  h.clearCounts();
  const cpu0 = process.cpuUsage();
  const t0 = now();
  let seq = 0;
  let triggers = 0;
  const timer = setInterval(() => {
    triggers++;
    h.emit(depKey, ++seq);
  }, 12);
  await sleep(1000);
  clearInterval(timer);
  await sleep(30); // let the last scheduled run finish
  const elapsed = now() - t0;
  const cpu = process.cpuUsage(cpu0);
  const outputs = outputKeys.reduce((n, key) => n + h.count(key), 0);
  const runs = outputs / outputKeys.length;
  return {
    runs,
    perSecond: (runs * 1000) / elapsed,
    // An enabled rule completes one run per trigger; a disabled one still costs the delivery path.
    cpuUsPerTrigger: triggers ? (cpu.user + cpu.system) / triggers : null,
  };
}

function scenarioConfigs() {
  return [
    { name: '1 rule · 1 dep · 1 output', rules: 1, deps: 1, outputs: 1 },
    { name: '10 rules · shared dep', rules: 10, deps: 1, outputs: 1 },
    { name: '50 rules · shared dep', rules: 50, deps: 1, outputs: 1 },
    { name: '100 rules · shared dep', rules: 100, deps: 1, outputs: 1 },
    { name: '1 rule · 16 deps', rules: 1, deps: 16, outputs: 1, shared: false },
    { name: '1 rule · 1 dep · 8 outputs', rules: 1, deps: 1, outputs: 8 },
    { name: '100 disabled rules · shared dep', rules: 100, deps: 1, outputs: 1, enabled: false },
  ];
}

const results = [];
for (const cfg of scenarioConfigs()) {
  const { h, errors, cleanup } = await start(cfg);
  try {
    const depKey = h.values.has('bench/in') ? 'bench/in' : 'bench/in/0';
    const outputKeys = Array.from({ length: cfg.rules }, (_, r) => `bench/out/${r}/0`);
    // Warm up at the same 12 ms spacing, so the 100 runs/s loop guard never sees a burst.
    for (let i = 0; i < 10; i++) {
      if (cfg.enabled !== false) {
        const waits = outputKeys.map((key) => h.nextWrite(key));
        h.emit(depKey, 1000 + i);
        await Promise.all(waits);
      }
      await sleep(12);
    }
    const latency = cfg.enabled === false ? null : await measureLatency(h, depKey, outputKeys);
    const throughput = await measureThroughput(h, depKey, outputKeys);
    const result = {
      scenario: cfg.name,
      rules: cfg.rules,
      deps: cfg.deps,
      outputs: cfg.outputs,
      enabled: cfg.enabled !== false,
      latency: latency && { p50: round(latency.p50, 3), p95: round(latency.p95, 3), max: round(latency.max, 3) },
      runsPerSecond: round(throughput.perSecond, 1),
      cpuUsPerTrigger: throughput.cpuUsPerTrigger == null ? null : round(throughput.cpuUsPerTrigger, 1),
      errors: errors.length,
    };
    results.push(result);
    if (!JSON_OUT) {
      const lat = result.latency ? `p50 ${result.latency.p50} ms · p95 ${result.latency.p95} ms` : 'disabled (no runs)';
      console.log(`${result.scenario.padEnd(36)} ${lat.padEnd(30)} ${String(result.runsPerSecond).padStart(7)} runs/s  ${String(result.cpuUsPerTrigger).padStart(8)} µs/trigger`);
    }
  } finally {
    cleanup();
  }
}

if (JSON_OUT) console.log(JSON.stringify(results, null, 2));
