/**
 * Logic engine benchmark: execution of functions triggered by KV changes.
 *
 * Runs the real ext/logic/backend.js against an in-process KV/bus mock, so the numbers are the engine's
 * own: watch fan-out, scheduling, the sandboxed run, dependency sync and output writes. No hub, no Zenoh,
 * no browser — the real end-to-end path is covered by ext/logic/test/logic\.test.mjs.
 *
 *   node ext/logic/test/logic\.bench.mjs [--json] [--no-timeout]
 *
 * Reported per scenario: trigger→output latency (p50/p95), rule-runs per second and CPU per trigger.
 * `--no-timeout` sets config.timeoutMs = 0: the engine without Node's per-sample watchdog.
 * Run it before and after a change to the engine; the mock's KV notifications are synchronous, so
 * latencies are a floor for a real hub (which adds Zenoh delivery and the storage round trip).
 */
import { activate } from '../backend.js';

const args = new Set(process.argv.slice(2));
const JSON_OUT = args.has('--json');
const TIMEOUT_MS = args.has('--no-timeout') ? 0 : 50;
const now = () => performance.now();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
const round = (n, digits = 2) => Number(n.toFixed(digits));

/** A KV/bus mock with the same call contract the backend sees (ctx.kv, ctx.bus, ctx.params). */
function createHarness() {
  const values = new Map();
  const watchers = new Set();
  const subscribers = new Map();
  const ruleHandlers = new Set();
  const waiters = new Map(); // key → [resolve]
  const writes = new Map(); // key → count
  let revision = 0;
  let writeCount = 0;

  const notifyWaiters = (key) => {
    const list = waiters.get(key);
    if (!list?.length) return;
    waiters.delete(key);
    for (const resolve of list) resolve(now());
  };
  const recordWrite = (key) => {
    writes.set(key, (writes.get(key) ?? 0) + 1);
    writeCount++;
    notifyWaiters(key);
  };

  const watch = (pattern, fn) => {
    const w = { pattern, fn };
    watchers.add(w);
    const off = () => watchers.delete(w);
    off.ready = Promise.resolve();
    return off;
  };
  const kvs = {
    watch,
    async get(key) {
      return values.get(key);
    },
    async put(key, value) {
      return kvs.set(key, value);
    },
    async set(key, value) {
      values.set(key, value);
      recordWrite(key);
      // A real watch delivers live writes after the ack; synchronous here keeps the benchmark deterministic.
      const meta = { operation: 'PUT', revision: ++revision, updated: Date.now(), initial: false };
      for (const w of [...watchers]) if (w.pattern === key) w.fn(key, value, meta);
      return { ok: true, revision };
    },
    async delete(key) {
      values.delete(key);
      const meta = { operation: 'DEL', revision: ++revision, updated: Date.now(), initial: false };
      for (const w of [...watchers]) if (w.pattern === key) w.fn(key, undefined, meta);
      return { ok: true, deleted: true };
    },
  };

  const bus = {
    now: () => performance.timeOrigin + performance.now(),
    subscribe(subject, fn) {
      let set = subscribers.get(subject);
      if (!set) subscribers.set(subject, (set = new Set()));
      set.add(fn);
      return () => set.delete(fn);
    },
    publish(subject, value) {
      const set = subscribers.get(subject);
      if (set) for (const fn of [...set]) fn(value);
      return true;
    },
    serve(subject, fn) {
      const off = () => {};
      off.ready = Promise.resolve();
      off.handler = fn;
      return off;
    },
    async request() {
      return null;
    },
    kv: kvs,
  };

  const params = {
    on(pattern, fn) {
      const h = { pattern, fn };
      ruleHandlers.add(h);
      return () => ruleHandlers.delete(h);
    },
  };

  return {
    bus,
    kv: kvs,
    params,
    values,
    writes,
    get writeCount() {
      return writeCount;
    },
    async putRule(id, record) {
      const key = `logic/rule/${id}`;
      values.set(key, record);
      for (const h of ruleHandlers) if (h.pattern === 'logic/rule/*') await h.fn(record, { key, revision: ++revision, initial: false, own: false, deleted: false, previous: undefined });
    },
    /** A client write to a KV key: stores it and notifies matching watchers. */
    emit(key, value) {
      values.set(key, value);
      const meta = { operation: 'PUT', revision: ++revision, updated: Date.now(), initial: false };
      for (const w of [...watchers]) if (w.pattern === key) w.fn(key, value, meta);
    },
    nextWrite(key) {
      return new Promise((resolve) => {
        let list = waiters.get(key);
        if (!list) waiters.set(key, (list = []));
        list.push(resolve);
      });
    },
    clearCounts() {
      writes.clear();
      writeCount = 0;
    },
    count(key) {
      return writes.get(key) ?? 0;
    },
  };
}

const codeFor = ({ deps = 1, outputs = 1, distinct = false, index = 0, outputPrefix = 'bench/out' }) => {
  const reads = [];
  for (let d = 0; d < deps; d++) reads.push(`input['bench/in${distinct ? `/${d}` : ''}']`);
  const expr = deps === 1 ? reads[0] : reads.join(' + ');
  const lines = [];
  for (let o = 0; o < outputs; o++) lines.push(`  '${outputPrefix}/${o}': ${expr} + ${o},`);
  return `return {\n${lines.join('\n')}\n};`;
};

async function start({ rules = 1, deps = 1, outputs = 1, shared = true, enabled = true }) {
  const h = createHarness();
  const errors = [];
  const cleanup = await activate({
    bus: h.bus,
    kv: h.kv,
    params: h.params,
    commands: { registerAll: async () => {} },
    events: { error: (level, message) => errors.push({ level, message }) },
    config: { timeoutMs: TIMEOUT_MS, maxRules: 500, maxDeps: 64, maxOutputs: 64 },
    log: () => {},
    warn: () => {},
  });
  const depKeys = [];
  for (let d = 0; d < deps; d++) {
    const key = `bench/in${shared ? '' : `/${d}`}`;
    depKeys.push(key);
    h.values.set(key, 0);
  }
  for (let r = 0; r < rules; r++) {
    await h.putRule(`r${r}`, {
      name: `Rule ${r}`,
      enabled,
      code: codeFor({ deps, outputs, distinct: !shared, outputPrefix: `bench/out/${r}` }),
    });
  }
  await sleep(60); // the initial run after loading
  h.clearCounts();
  return { h, errors, cleanup, depKeys };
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
    { name: '1 rule · 16 deps', rules: 1, deps: 16, outputs: 1 },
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
