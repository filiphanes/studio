/**
 * Logic backend: reactive functions over KV and bus values.
 *
 * A rule is one KV record, `logic/rule/<id>`:
 *   { name, enabled, code }
 *
 * The body is a function of `input`, `now` and `ctx`, compiled once per record revision by V8. It reads
 * dependencies through `input["…"]` and returns an object of outputs:
 *
 *   return {
 *     "media/background/volume": input["media/program/volume"] * 0.7,   // KV by default
 *     "bus:probe/out": input["bus:probe/in"],                            // bus with the bus: prefix
 *   };
 *
 * The first evaluation is also the dependency registration: every key read through `input` is watched,
 * and a change re-evaluates the function. A dependency that is not loaded yet is hydrated directly from
 * KV before the first output; a missing KV key is `undefined`, and a bus dependency with no message yet
 * keeps the rule waiting until its first message. Returning a key removes the input/output declaration
 * tables entirely; the panel shows the discovered dependencies and last written outputs.
 *
 * Bus outputs are live values: a rule's `bus:<key>` output is published to subscribers on every change, and the
 * backend also answers a get on that key (a Zenoh queryable) with the last value, so a station that starts later,
 * the REST API or another rule reads the current value without waiting for the next change.
 *
 * Commands
 *   command/logic/run  { id } → run now and write outputs
 *   command/logic/test { id } → dry run; returns dependencies, outputs, logs and a possible error
 * Queryables
 *   logic/status        { rules, engine }  in-memory status (deps, runs, errors, last outputs)
 *   logic/fn/<id>       { input?: { <address>: value } } → a dry run of the function with the given inputs over
 *                       the current values: the function as a callable service ({ ok, outputs, deps, logs, ms })
 *   <bus output key>    the last value a rule published there
 * Events
 *   event/logic/error  a compile/run/write error; throttled per rule
 */
import { compileFunction, createContext, Script } from 'node:vm';
import { isValidKey } from '../../public/keyexpr.js';

const RULE_PREFIX = 'logic/rule/';
const jsonOf = (value) => {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
};
/** Value equality for the one replay that can arrive after a direct hydration (primitives never serialize). */
const sameValue = (a, b) => {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  return jsonOf(a) === jsonOf(b);
};
/** The comparison key for self-echo detection: primitives as they are, objects as JSON. */
/** The value at a dotted path inside a record ("gate.openThreshold"); undefined when any step is missing. */
const atPath = (value, path) => {
  let cur = value;
  for (const seg of path.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[seg];
  }
  return cur;
};
/** A copy of `value` with `next` at the dotted path; missing containers along the way become objects. */
const withPath = (value, path, next) => {
  const segs = path.split('.');
  const root = value != null && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
  let cur = root;
  for (let i = 0; i < segs.length - 1; i++) {
    const child = cur[segs[i]];
    cur[segs[i]] = child != null && typeof child === 'object' && !Array.isArray(child) ? { ...child } : {};
    cur = cur[segs[i]];
  }
  cur[segs[segs.length - 1]] = next;
  return root;
};
const PATH_RE = /^[^.#\s]+(?:\.[^.#\s]+)*$/;
const fingerprint = (value) => (value !== null && typeof value === 'object' ? jsonOf(value) : value);
// Addresses are parsed on every proxy read and output; a rule reads the same few keys on every run.
const refCache = new Map();
const errorText = (err) => {
  if (err?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return 'the function timed out';
  return String(err?.message ?? err);
};

export async function activate({ bus, kv, params, commands, events, config, log, warn }) {
  // 0 disables the watchdog: each runInContext({ timeout }) costs Node a watchdog thread handshake.
  const rawTimeout = Math.floor(Number(config.timeoutMs));
  const timeoutMs = Number.isFinite(rawTimeout) ? Math.max(0, Math.min(1000, rawTimeout)) : 50;
  const runOptions = timeoutMs > 0 ? { timeout: timeoutMs, displayErrors: true } : { displayErrors: true };
  const maxRules = Math.max(1, Math.floor(Number(config.maxRules) || 200));
  const maxDeps = Math.max(1, Math.floor(Number(config.maxDeps) || 64));
  const maxOutputs = Math.max(1, Math.floor(Number(config.maxOutputs) || 64));
  // A rule that runs more often than this (per second) is paused as a possible loop. Tune it up for a
  // legitimate fast stream (a bus key at 200 Hz); the pause is the only thing between a feedback loop
  // and a busy backend, so it stays finite.
  const maxRunsPerSecond = Math.max(1, Math.floor(Number(config.maxRunsPerSecond) || 100));
  // 0 schedules the batch in the next event-loop turn (setImmediate). A positive value waits that many
  // milliseconds, coalescing more of a fast stream into one evaluation.
  const debounceMs = Math.max(0, Math.min(1000, Math.floor(Number(config.debounceMs) || 0)));

  const consoleShim = Object.freeze({
    log: (...args) => log(`[logic]`, ...args),
    info: (...args) => log(`[logic]`, ...args),
    warn: (...args) => warn(`[logic]`, ...args),
    error: (...args) => warn(`[logic]`, ...args),
  });
  // __fn/__input/… are set per run; __batch* per batched call. The clock is a host function so every
  // rule still gets the hub time at its own turn, not the batch's start.
  const sandbox = { console: consoleShim, __batchClock: () => bus.now() };
  const context = createContext(sandbox, {
    name: 'logic',
    codeGeneration: { strings: false, wasm: false },
  });
  const runner = new Script('__fn(__input, __now, __ctx)', { filename: 'logic-rule-run' });
  // One sandboxed call for a whole batch: Node's vm watchdog costs a few dozen microseconds per
  // runInContext({ timeout }) call, so batching amortizes it over every function due in the turn.
  const batchRunner = new Script(
    `
__batchResults = [];
for (let i = 0; i < __batchFns.length; i++) {
  const started = Date.now();
  let value, failure = null;
  try {
    value = __batchFns[i](__batchInputs[i], __batchClock(), __batchCtxs[i]);
  } catch (err) {
    failure = String((err && err.message) || err);
  }
  __batchResults.push(failure === null ? { ok: true, value, ms: Date.now() - started } : { ok: false, error: failure, ms: Date.now() - started });
}
`,
    { filename: 'logic-rule-batch' },
  );

  const runtimes = new Map();
  const statuses = new Map();
  const keyWatches = new Map();
  const busWatches = new Map();
  const emitAt = new Map();
  const pending = new Set(); // runtimes due in the next batch
  let flushHandle = null; // setImmediate when debounceMs is 0, otherwise a timer
  let flushIsTimer = false;
  let disposed = false;

  const statusOf = (id) => {
    let s = statuses.get(id);
    if (!s) {
      s = {
        id,
        enabled: false,
        compiled: false,
        runs: 0,
        lastRun: null,
        lastMs: null,
        lastSource: null,
        lastError: null,
        tripped: false,
        deps: [],
        lastOutputs: [],
      };
      statuses.set(id, s);
    }
    return s;
  };
  const patchStatus = (id, patch) => Object.assign(statusOf(id), patch);

  const report = (id, err, code = 'error', kind = 'run') => {
    const now = bus.now();
    const key = `${id}:${kind}`;
    if (now - (emitAt.get(key) ?? 0) < 1000) return;
    emitAt.set(key, now);
    const message = errorText(err);
    warn(`[logic:${id}] ${message}`);
    events.error('error', message, { code, address: `${RULE_PREFIX}${id}`, data: { rule: id, kind } });
  };

  // ── addresses ───────────────────────────────────────────────────────
  // Default is KV. A bus key uses "bus:<key>" or "$<key>" (Zenoh keys never contain "$"). A KV address may
  // name a field inside its record, "<key>#<path>" (the path is dotted: "playout/main/layer/10/gate#openThreshold"):
  // reading gives the field, writing merges
  // the field into the record. Values are kept per whole key; the path is applied at the edges.
  const parseRef = (raw) => {
    const text = String(raw ?? '');
    const cached = refCache.get(text);
    if (cached) return cached;
    let kind = 'kv';
    let address = text;
    if (address.startsWith('bus:')) {
      kind = 'bus';
      address = address.slice(4);
    } else if (address.startsWith('kv:')) {
      address = address.slice(3);
    } else if (address.startsWith('$')) {
      kind = 'bus';
      address = address.slice(1);
    }
    let path = '';
    if (kind === 'kv' && address.includes('#')) {
      path = address.slice(address.indexOf('#') + 1);
      address = address.slice(0, address.indexOf('#'));
      if (!PATH_RE.test(path)) throw new Error(`invalid field path "${path}" in "${text}"`);
    }
    if (!isValidKey(address)) throw new Error(`invalid ${kind === 'kv' ? 'KV key' : 'bus key'} "${address}"`);
    const ref = Object.freeze(path ? { kind, address, path } : { kind, address });
    if (refCache.size >= 10_000) refCache.clear();
    refCache.set(text, ref);
    return ref;
  };
  const refKey = (ref) => `${ref.kind}:${ref.address}${ref.path ? `#${ref.path}` : ''}`;

  // ── shared input watches ────────────────────────────────────────────
  const ensureKeyWatch = (address) => {
    let entry = keyWatches.get(address);
    if (!entry) {
      entry = { address, listeners: new Set(), value: undefined, has: false, off: null };
      entry.off = kv.watch(address, (key, value, meta) => {
        entry.value = value;
        entry.has = value !== undefined;
        // Listeners only update their dependency and schedule; they never add or remove one here.
        for (const fn of entry.listeners) fn(value, meta);
      });
      keyWatches.set(address, entry);
    }
    return entry;
  };

  /** The last message on a watched bus key (undefined before the first), else the last value a rule published there. */
  const busValue = (key) => {
    const entry = busWatches.get(key);
    if (entry?.has) return entry.value;
    const out = served.get(key);
    return out?.has ? out.value : undefined;
  };

  const ensureBusWatch = (key) => {
    let entry = busWatches.get(key);
    if (!entry) {
      entry = { key, listeners: new Set(), value: undefined, has: false, at: null, off: null };
      // A value a rule of this backend already published counts as the first message.
      const out = served.get(key);
      if (out?.has) Object.assign(entry, { value: out.value, has: true, at: out.at });
      entry.off = bus.subscribe(key, (value) => {
        entry.value = value;
        entry.has = true;
        entry.at = bus.now();
        for (const fn of entry.listeners) fn(value);
      });
      busWatches.set(key, entry);
    }
    return entry;
  };

  // ── served bus outputs ──────────────────────────────────────────────
  // Every bus output of a live rule is also a queryable on its key answering the last value, so a get (a station
  // that starts later, the REST API, `z_get`) sees the current value, while subscribers still get every change.
  const served = new Map(); // key → { value, has, at, owners: Set<rule id>, stop }
  const serveOutput = (rt, key, value) => {
    let out = served.get(key);
    if (!out) {
      out = { value: undefined, has: false, at: null, owners: new Set(), stop: null };
      served.set(key, out);
      out.stop = bus.serve(key, () => {
        if (!out.has) throw Object.assign(new Error(`no value published on "${key}" yet`), { code: 404 });
        return out.value;
      });
    }
    out.owners.add(rt.id);
    out.value = value;
    out.has = true;
    out.at = bus.now();
  };
  /** A rule is gone: stop answering for the keys only it published. */
  const releaseOutputs = (id) => {
    for (const [key, out] of served) {
      if (!out.owners.delete(id) || out.owners.size) continue;
      out.stop?.();
      served.delete(key);
    }
  };

  // ── rule shape and compilation ──────────────────────────────────────
  const normalize = (id, raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('rule must be an object');
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!name) throw new Error('name is required');
    if (name.length > 80) throw new Error('name is too long');
    const code = typeof raw.code === 'string' ? raw.code : '';
    if (!code.trim()) throw new Error('the function body is empty');
    if (code.length > 20_000) throw new Error('the function body is too long');
    return { name, enabled: raw.enabled !== false, code };
  };

  const compile = (id, code) =>
    compileFunction(String(code), ['input', 'now', 'ctx'], {
      parsingContext: context,
      filename: `logic-rule-${id}.js`,
    });

  // ── dependency values ───────────────────────────────────────────────
  const depStatus = (rt) => [...rt.deps.values()].map((dep) => ({ ...dep.view }));

  const readRef = (rt, ref) => {
    const whole = readWhole(rt, ref);
    return ref.path ? atPath(whole, ref.path) : whole;
  };
  /** The whole value of a reference's key (every value store holds whole keys). */
  const readWhole = (rt, ref) => {
    const key = refKey(ref);
    const values = rt.current?.values;
    if (values?.has(key)) return values.get(key);
    const dep = rt.deps.get(key);
    if (dep) return dep.has ? dep.value : undefined;
    if (ref.kind === 'kv') {
      const entry = keyWatches.get(ref.address);
      return entry?.has ? entry.value : undefined;
    }
    return busValue(ref.address);
  };

  // One proxy and one ctx object per runtime, reused by every run; the run's reads and logs live in
  // rt.current while the sandbox executes (a run is synchronous, so there is nothing to overlap).
  const inputFor = (rt) => {
    if (rt.input) return rt.input;
    rt.input = new Proxy(Object.create(null), {
      get(_target, property) {
        if (typeof property !== 'string') return undefined;
        const run = rt.current;
        if (!run) return undefined;
        const ref = parseRef(property);
        run.reads.set(refKey(ref), ref);
        return readRef(rt, ref);
      },
      has(_target, property) {
        if (typeof property !== 'string') return false;
        const run = rt.current;
        if (!run) return false;
        const ref = parseRef(property);
        run.reads.set(refKey(ref), ref);
        return readRef(rt, ref) !== undefined;
      },
    });
    return rt.input;
  };

  const apiFor = (rt) => {
    if (rt.api) return rt.api;
    rt.api = Object.freeze({
      log: (...args) => {
        const run = rt.current;
        if (!run) return;
        if (run.logs.length < 100) run.logs.push(args.map((a) => (typeof a === 'string' ? a : jsonOf(a))).join(' '));
        if (!run.quiet) log(`[logic:${rt.id}]`, ...args);
      },
      // A getter, so a rename takes effect without rebuilding the runtime.
      rule: Object.freeze({ id: rt.id, get name() { return rt.rule.name; } }),
    });
    return rt.api;
  };

  const parseOutputs = (out) => {
    if (out && typeof out.then === 'function') throw new Error('async functions are not supported');
    if (out == null || typeof out !== 'object' || Array.isArray(out)) throw new Error('the function must return an object of outputs');
    const list = [];
    const seen = new Set();
    for (const [raw, value] of Object.entries(out)) {
      if (value === undefined) continue;
      if (list.length >= maxOutputs) throw new Error(`too many outputs (max ${maxOutputs})`);
      const ref = parseRef(raw);
      const key = refKey(ref);
      if (seen.has(key)) throw new Error(`duplicate output "${raw}"`);
      seen.add(key);
      list.push({ ...ref, value });
    }
    return list;
  };

  const evaluate = (rt, values = null, quiet = false) => {
    const started = performance.now();
    const run = { reads: new Map(), values, logs: [], quiet };
    rt.current = run;
    let out;
    try {
      sandbox.__fn = rt.fn;
      sandbox.__input = inputFor(rt);
      sandbox.__now = bus.now();
      sandbox.__ctx = apiFor(rt);
      out = runner.runInContext(context, runOptions);
    } catch (err) {
      return { ok: false, error: errorText(err), reads: run.reads, logs: run.logs, ms: performance.now() - started };
    } finally {
      rt.current = null;
    }
    try {
      if (run.reads.size > maxDeps) throw new Error(`too many inputs (max ${maxDeps})`);
      const outputs = parseOutputs(out);
      return { ok: true, reads: run.reads, outputs, logs: run.logs, ms: performance.now() - started };
    } catch (err) {
      return { ok: false, error: errorText(err), reads: run.reads, logs: run.logs, ms: performance.now() - started };
    }
  };

  const settle = (rt, run, item) => {
    const ms = Number(item?.ms) || 0;
    if (!item?.ok) return { ok: false, error: item?.error ?? 'the function did not run', reads: run.reads, logs: run.logs, ms };
    try {
      if (run.reads.size > maxDeps) throw new Error(`too many inputs (max ${maxDeps})`);
      return { ok: true, reads: run.reads, outputs: parseOutputs(item.value), logs: run.logs, ms };
    } catch (err) {
      return { ok: false, error: errorText(err), reads: run.reads, logs: run.logs, ms };
    }
  };

  /**
   * Evaluate every due runtime in one sandbox call, so Node's per-call watchdog is paid once. Rules
   * that throw are reported in place and the batch continues; on a timeout (or an unexpected VM
   * failure) the rules already completed keep their results, the rule at the failure gets the error
   * and the rest run in a fresh batch.
   */
  const evaluateBatch = (rts) => {
    const fns = new Array(rts.length);
    const inputs = new Array(rts.length);
    const ctxs = new Array(rts.length);
    const runs = new Array(rts.length);
    const out = new Array(rts.length);
    for (let i = 0; i < rts.length; i++) {
      const rt = rts[i];
      const run = { reads: new Map(), values: null, logs: [], quiet: false };
      runs[i] = run;
      rt.current = run;
      fns[i] = rt.fn;
      inputs[i] = inputFor(rt);
      ctxs[i] = apiFor(rt);
    }
    let start = 0;
    while (start < rts.length) {
      const count = rts.length - start;
      sandbox.__batchFns = start ? fns.slice(start) : fns;
      sandbox.__batchInputs = start ? inputs.slice(start) : inputs;
      sandbox.__batchCtxs = start ? ctxs.slice(start) : ctxs;
      sandbox.__batchResults = [];
      let failure = null;
      try {
        batchRunner.runInContext(context, runOptions);
      } catch (err) {
        failure = err;
      }
      const results = sandbox.__batchResults ?? [];
      sandbox.__batchFns = sandbox.__batchInputs = sandbox.__batchCtxs = sandbox.__batchResults = undefined;
      for (let i = 0; i < results.length && i < count; i++) out[start + i] = settle(rts[start + i], runs[start + i], results[i]);
      if (!failure) {
        // A completed script produces one result per runtime; anything missing is a VM-level hole.
        for (let i = results.length; i < count; i++) out[start + i] = settle(rts[start + i], runs[start + i], null);
        break;
      }
      // Results are sequential, so the next rule that did not produce one is the one that was running.
      const failed = start + results.length;
      if (failed < rts.length) {
        if (failure?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
          // The batch may have spent the budget on earlier rules. Give this rule its own full budget
          // before blaming it; only a second timeout is its own.
          out[failed] = evaluate(rts[failed]);
        } else {
          out[failed] = settle(rts[failed], runs[failed], { ok: false, error: errorText(failure), ms: 0 });
        }
      }
      start = failed + 1;
    }
    for (let i = 0; i < rts.length; i++) {
      rts[i].current = null;
      if (!out[i]) out[i] = settle(rts[i], runs[i], null);
    }
    return out;
  };

  // ── scheduling ──────────────────────────────────────────────────────
  const depsReady = (rt) => {
    for (const dep of rt.deps.values()) if (!dep.ready || !dep.has) return false;
    return true;
  };
  const isSelfEcho = (rt, kind, address, value) => {
    const entry = rt?.recentWrites.get(`${kind}:${address}`);
    return !!entry && bus.now() - entry.at < 250 && Object.is(entry.fp, fingerprint(value));
  };
  const recordWrite = (rt, kind, address, value) => {
    const at = bus.now();
    rt.recentWrites.set(`${kind}:${address}`, { fp: fingerprint(value), at });
    for (const [key, entry] of rt.recentWrites) if (at - entry.at > 1000) rt.recentWrites.delete(key);
  };

  const runRateOk = (rt, automatic) => {
    const now = bus.now();
    const times = rt.runTimes;
    while (rt.runHead < times.length && now - times[rt.runHead] >= 1000) rt.runHead++;
    if (rt.runHead > 64) {
      times.splice(0, rt.runHead);
      rt.runHead = 0;
    }
    times.push(now);
    if (!automatic) return true;
    if (times.length - rt.runHead <= maxRunsPerSecond) return true;
    rt.tripped = true;
    const err = new Error(`possible loop: more than ${maxRunsPerSecond} runs in one second`);
    patchStatus(rt.id, { tripped: true, lastError: { message: err.message, at: now, kind: 'run' } });
    report(rt.id, err, 'loop', 'run');
    return false;
  };

  // Every due runtime joins one batch, flushed in the next event-loop turn. A burst of KV changes
  // therefore runs each function once, without a timer per rule and without a fixed delay before the
  // sandbox starts. `config.debounceMs` widens the window for streams that change every frame.
  const armFlush = () => {
    if (flushHandle !== null || disposed) return;
    if (debounceMs > 0) {
      flushIsTimer = true;
      flushHandle = setTimeout(flushPending, debounceMs);
    } else {
      flushIsTimer = false;
      flushHandle = setImmediate(flushPending);
    }
  };

  const cancelFlush = () => {
    if (flushHandle === null) return;
    if (flushIsTimer) clearTimeout(flushHandle);
    else clearImmediate(flushHandle);
    flushHandle = null;
  };

  const cancelScheduled = (rt) => {
    if (!rt?.scheduled) return;
    rt.scheduled = false;
    pending.delete(rt);
    if (!pending.size) cancelFlush();
  };

  const canRun = (rt) => !!rt && !disposed && rt.prepared && rt.rule.enabled && !rt.preparing && !rt.tripped && runtimes.get(rt.id) === rt && depsReady(rt);

  function flushPending() {
    flushHandle = null;
    if (disposed) {
      pending.clear();
      return;
    }
    const batch = [];
    for (const rt of pending) {
      rt.scheduled = false;
      if (canRun(rt) && runRateOk(rt, true)) batch.push(rt);
    }
    pending.clear();
    if (!batch.length) return;
    const results = evaluateBatch(batch);
    for (let i = 0; i < batch.length; i++) {
      const rt = batch[i];
      try {
        settleRun(rt, results[i], 'input');
      } catch (err) {
        patchStatus(rt.id, { lastError: { message: errorText(err), at: bus.now(), kind: 'internal' } });
        report(rt.id, err, 'internal', 'run');
      }
    }
  }

  function maybeSchedule(rt) {
    if (!canRun(rt) || rt.scheduled) return;
    rt.scheduled = true;
    pending.add(rt);
    armFlush();
  }

  /**
   * Start a run's writes and settle them together: one round trip instead of one per output. Nothing waits
   * for the acks before the rule may run again: `kv.set` keeps one write in flight per key and writes only
   * the newest value next, so a later run's value of a key always lands after this one's, and a bus
   * publish is sent in call order. Resolves with what was written and the first error.
   */
  const startWrites = async (rt, outputs) => {
    // Field outputs of one key ("k#a", "k#b") become one merged write of that key.
    const fields = new Map(); // address → [output]
    for (const output of outputs) {
      if (output.kind !== 'kv' || !output.path) continue;
      if (!fields.has(output.address)) fields.set(output.address, []);
      fields.get(output.address).push(output);
    }
    const jobs = outputs.map((output) => {
      if (runtimes.get(rt.id) !== rt) return null; // deleted or replaced
      if (output.kind === 'kv' && output.path) {
        const group = fields.get(output.address);
        if (group[0] !== output) return Promise.resolve({ output, merged: true });
        return writeFields(rt, output.address, group).then(
          () => ({ output, group }),
          (error) => ({ output, error }),
        );
      }
      recordWrite(rt, output.kind, output.address, output.value);
      if (output.kind === 'bus') serveOutput(rt, output.address, output.value);
      let write;
      try {
        write = output.kind === 'kv'
          ? kv.set(output.address, output.value)
          : bus.publish(output.address, output.value)
            ? Promise.resolve()
            : Promise.reject(new Error(`publish to "${output.address}" failed (bus offline?)`));
      } catch (err) {
        write = Promise.reject(err);
      }
      return Promise.resolve(write).then(() => ({ output }), (error) => ({ output, error }));
    });
    const settled = await Promise.all(jobs);
    const written = [];
    let firstError = null;
    for (const item of settled) {
      if (!item || item.merged) continue;
      if (item.error) {
        firstError ??= item.error;
        report(rt.id, item.error, 'write', 'run');
      } else if (item.group) {
        for (const o of item.group) written.push({ kind: o.kind, address: `${o.address}#${o.path}`, value: o.value });
      } else {
        written.push(item.output);
      }
    }
    return { written, error: firstError };
  };

  /**
   * Merge field outputs into their record and write it. Writes of one key are chained, so a later run's merge
   * starts from the earlier run's result and lands after it. The record is the watched value (a watch is kept
   * once a key is written by field), else read from the storage; a field write never creates a missing record.
   * A merge that changes nothing is not written.
   */
  const fieldChains = new Map(); // address → the tail of its write chain
  function writeFields(rt, address, group) {
    const entry = ensureKeyWatch(address);
    const prev = fieldChains.get(address) ?? Promise.resolve();
    const job = prev
      .catch(() => {})
      .then(async () => {
        const base = entry.has ? entry.value : await kv.get(address).catch(() => undefined);
        if (base == null || typeof base !== 'object' || Array.isArray(base)) throw new Error(`"${address}" is not a record: a field output needs the record to exist`);
        let merged = base;
        for (const o of group) if (!sameValue(atPath(merged, o.path), o.value)) merged = withPath(merged, o.path, o.value);
        if (merged === base) return;
        entry.value = merged; // the next merge in this chain starts here, before the echo arrives
        entry.has = true;
        recordWrite(rt, 'kv', address, merged);
        await kv.set(address, merged);
      });
    fieldChains.set(address, job);
    job.finally(() => fieldChains.get(address) === job && fieldChains.delete(address)).catch(() => {});
    return job;
  }

  /**
   * Settle a run: register its dependencies and start its writes. Synchronous, so an input that changes while
   * the writes are in flight runs at once instead of a round trip later. Returns `{ ok, error?, writes }`:
   * `writes` resolves with `{ written, error }` once every output is acknowledged.
   */
  function settleRun(rt, result, source) {
    const now = bus.now();
    if (!result.ok) {
      patchStatus(rt.id, { lastError: { message: result.error, at: now, kind: source === 'manual' ? 'run' : 'input' } });
      report(rt.id, result.error, 'run', 'run');
      return { ok: false, error: result.error };
    }
    let added = NO_ADDED;
    try {
      added = syncDeps(rt, result.reads);
    } catch (err) {
      patchStatus(rt.id, { lastError: { message: errorText(err), at: now, kind: 'run' } });
      report(rt.id, err, 'run', 'run');
      return { ok: false, error: errorText(err) };
    }
    const seq = ++rt.runSeq;
    const writes = result.outputs.length ? startWrites(rt, result.outputs) : Promise.resolve({ written: result.outputs, error: null });
    patchStatus(rt.id, {
      runs: statusOf(rt.id).runs + 1,
      lastRun: now,
      lastMs: result.ms,
      lastSource: source,
      lastOutputs: result.outputs,
      lastError: null,
      tripped: rt.tripped,
    });
    // A failed write corrects the status, unless a newer run has replaced it meanwhile.
    writes.then(({ written, error }) => {
      if (!error || runtimes.get(rt.id) !== rt || rt.runSeq !== seq) return;
      patchStatus(rt.id, { lastOutputs: written, lastError: { message: errorText(error), at: bus.now(), kind: 'write' } });
    });
    // New dependencies hydrate in the background; their readiness schedules the next evaluation.
    for (const dep of added) mayHydrate(dep);
    return { ok: true, writes };
  }

  /** A manual run: settled like any other, then answered once its writes are acknowledged. */
  async function finish(rt, result, source) {
    const settled = settleRun(rt, result, source);
    if (!settled.ok) return { ok: false, error: settled.error, reads: result.reads, logs: result.logs, ms: result.ms };
    const { written, error } = await settled.writes;
    return { ok: !error, error: error ? errorText(error) : undefined, deps: depStatus(rt), outputs: written, logs: result.logs, ms: result.ms };
  }

  // ── dependency registration ─────────────────────────────────────────
  const mayHydrate = (dep) => dep.hydrate?.();

  /** Set a dependency's value and its status view together; the view is what `logic/status` serves. */
  const setDep = (dep, value, ready = true) => {
    dep.value = value;
    dep.has = value !== undefined;
    dep.ready = ready;
    const view = dep.view;
    view.value = dep.has ? value : null;
    view.has = dep.has;
    view.ready = ready;
  };

  function attachDep(rt, ref) {
    const dep = { kind: ref.kind, address: ref.address, value: undefined, has: false, ready: false, revision: null, off: null, hydrate: null };
    dep.view = { kind: ref.kind, address: ref.address, value: null, has: false, ready: false };
    rt.deps.set(refKey(ref), dep);
    rt.depsView.push(dep.view);
    if (ref.kind === 'kv') {
      const entry = ensureKeyWatch(ref.address);
      if (entry.has) setDep(dep, entry.value, true);
      const listener = (value, meta) => {
        if (runtimes.get(rt.id) !== rt) return;
        const wasReady = dep.ready;
        const revision = meta?.revision ?? null;
        // A watch replay of what we already have is not a take. Normally the revision says so; the direct
        // hydration can land first and leave no revision, so compare values only in that one case.
        const replayed = !!meta?.initial && wasReady && (dep.revision != null ? revision === dep.revision : sameValue(dep.value, value));
        if (revision != null) dep.revision = revision;
        setDep(dep, value, true);
        if (replayed) return;
        if (isSelfEcho(rt, ref.kind, ref.address, value)) return;
        maybeSchedule(rt);
      };
      entry.listeners.add(listener);
      dep.off = () => {
        entry.listeners.delete(listener);
        if (!entry.listeners.size) {
          entry.off?.();
          keyWatches.delete(entry.address);
        }
      };
      if (!dep.ready) {
        const hydration = kv
          .get(ref.address)
          .then((value) => {
            if (runtimes.get(rt.id) !== rt || dep.ready) return;
            setDep(dep, value, true);
            maybeSchedule(rt);
          })
          .catch(() => {
            if (runtimes.get(rt.id) !== rt || dep.ready) return;
            setDep(dep, undefined, true);
            maybeSchedule(rt);
          });
        dep.hydrate = () => hydration;
      }
    } else {
      const entry = ensureBusWatch(ref.address);
      if (entry.has) setDep(dep, entry.value, true);
      const listener = (value) => {
        if (runtimes.get(rt.id) !== rt) return;
        setDep(dep, value, true);
        if (isSelfEcho(rt, ref.kind, ref.address, value)) return;
        maybeSchedule(rt);
      };
      entry.listeners.add(listener);
      dep.off = () => {
        entry.listeners.delete(listener);
        if (!entry.listeners.size) {
          entry.off?.();
          busWatches.delete(entry.key);
        }
      };
    }
    return dep;
  }

  const NO_ADDED = Object.freeze([]);
  function syncDeps(rt, reads) {
    // The common case: the function reads exactly the dependencies it already has.
    if (rt.deps.size === reads.size) {
      let same = true;
      for (const key of reads.keys()) {
        if (!rt.deps.has(key)) {
          same = false;
          break;
        }
      }
      if (same) return NO_ADDED;
    }
    for (const [key, dep] of rt.deps) {
      if (reads.has(key)) continue;
      dep.off?.();
      rt.deps.delete(key);
      const i = rt.depsView.indexOf(dep.view);
      if (i !== -1) rt.depsView.splice(i, 1);
    }
    const added = [];
    for (const [key, ref] of reads) {
      if (rt.deps.has(key)) continue;
      if (rt.deps.size >= maxDeps) throw new Error(`too many inputs (max ${maxDeps})`);
      added.push(attachDep(rt, ref));
    }
    return added.length ? added : NO_ADDED;
  }

  async function prepare(rt) {
    rt.preparing = true;
    try {
      for (let pass = 0; pass < 4; pass++) {
        const result = evaluate(rt, null, true);
        if (!result.ok) {
          patchStatus(rt.id, { lastError: { message: result.error, at: bus.now(), kind: 'run' } });
          report(rt.id, result.error, 'run', 'run');
          return false;
        }
        const added = syncDeps(rt, result.reads);
        if (!added.length) break;
        await Promise.all(added.map(mayHydrate));
      }
      return true;
    } finally {
      rt.preparing = false;
    }
  }

  // ── runtimes ────────────────────────────────────────────────────────
  const teardown = (id) => {
    const rt = runtimes.get(id);
    if (!rt) return;
    cancelScheduled(rt);
    for (const dep of rt.deps.values()) dep.off?.();
    rt.deps.clear();
    rt.depsView.length = 0;
    runtimes.delete(id);
    releaseOutputs(id);
  };

  const build = async (id, raw) => {
    const hash = jsonOf(raw);
    const old = runtimes.get(id);
    if (old && old.hash === hash) return old;

    let rule;
    try {
      rule = normalize(id, raw);
      if (!runtimes.has(id) && runtimes.size >= maxRules) throw new Error(`too many functions (max ${maxRules})`);
    } catch (err) {
      teardown(id);
      patchStatus(id, { enabled: raw?.enabled !== false, compiled: false, lastRun: null, lastMs: null, lastSource: null, lastError: { message: errorText(err), at: bus.now(), kind: 'compile' }, tripped: false, deps: [], lastOutputs: [] });
      report(id, err, 'compile', 'compile');
      return null;
    }

    // A rename is not a new function: keep the runtime, dependencies and last result.
    if (old && old.rule.code === rule.code && old.rule.enabled === rule.enabled) {
      old.rule = rule;
      old.hash = hash;
      patchStatus(id, { enabled: rule.enabled });
      return old;
    }

    teardown(id);
    let fn;
    try {
      fn = compile(id, rule.code);
    } catch (err) {
      patchStatus(id, { enabled: rule.enabled, compiled: false, lastRun: null, lastMs: null, lastSource: null, lastError: { message: errorText(err), at: bus.now(), kind: 'compile' }, tripped: false, deps: [], lastOutputs: [] });
      report(id, err, 'compile', 'compile');
      return null;
    }

    const rt = {
      id,
      hash,
      rule,
      fn,
      deps: new Map(),
      depsView: [], // the same array `logic/status` serves: dep values update in place
      recentWrites: new Map(),
      current: null, // the running evaluation (reads, values, logs)
      input: null, // the input proxy, one per runtime
      api: null, // the ctx object, one per runtime
      scheduled: false,
      runSeq: 0, // the latest settled run, so a late write failure does not overwrite a newer status
      preparing: false,
      prepared: false,
      tripped: false,
      runTimes: [],
      runHead: 0,
    };
    runtimes.set(id, rt);
    patchStatus(id, {
      enabled: rule.enabled,
      compiled: true,
      lastRun: null,
      lastMs: null,
      lastSource: null,
      lastError: null,
      tripped: false,
      deps: rt.depsView,
      lastOutputs: [],
    });
    const ok = await prepare(rt);
    if (!ok) return null;
    rt.prepared = true;
    if (rule.enabled) maybeSchedule(rt);
    return rt;
  };

  // ── commands ────────────────────────────────────────────────────────
  /** A dry run; `overrides` ({ <address>: value }) replace the current value of those inputs. */
  async function testRule(id, overrides = null) {
    const raw = await kv.get(`${RULE_PREFIX}${id}`).catch(() => undefined);
    if (raw === undefined) throw Object.assign(new Error(`rule "${id}" not found`), { code: 404 });
    let rule;
    let fn;
    try {
      rule = normalize(id, raw);
      fn = compile(id, rule.code);
    } catch (err) {
      return { ok: false, error: errorText(err), deps: [], outputs: [], logs: [], ms: 0, id };
    }
    const temp = { id, rule, fn, deps: new Map(), recentWrites: new Map() };
    const values = new Map();
    if (overrides != null && typeof overrides === 'object' && !Array.isArray(overrides)) {
      for (const [raw, value] of Object.entries(overrides)) {
        let ref;
        try {
          ref = parseRef(raw);
        } catch (err) {
          throw Object.assign(err, { code: 400 });
        }
        // A field override is applied over the whole value when the function reads the key itself.
        if (ref.path) continue;
        values.set(refKey(ref), value);
      }
      for (const [raw, value] of Object.entries(overrides)) {
        const ref = parseRef(raw);
        if (!ref.path) continue;
        const whole = { kind: ref.kind, address: ref.address };
        const key = refKey(whole);
        const base = values.has(key) ? values.get(key) : await kv.get(ref.address).catch(() => undefined);
        values.set(key, withPath(base, ref.path, value));
      }
    }
    let last = null;
    for (let pass = 0; pass < 4; pass++) {
      last = evaluate(temp, values, true);
      if (!last.ok) return { ...last, id };
      const missing = [...last.reads].filter(([key]) => !values.has(key));
      if (!missing.length) break;
      const read = await Promise.all(missing.map(([, ref]) => (ref.kind === 'kv' ? kv.get(ref.address).catch(() => undefined) : busValue(ref.address))));
      missing.forEach(([key], i) => values.set(key, read[i]));
    }
    return {
      id,
      ok: true,
      deps: [...last.reads.values()].map((ref) => ({ ...ref, value: values.has(refKey(ref)) && values.get(refKey(ref)) !== undefined ? values.get(refKey(ref)) : null })),
      outputs: last.outputs,
      logs: last.logs,
      ms: last.ms,
    };
  }

  async function runNow(id) {
    const raw = await kv.get(`${RULE_PREFIX}${id}`).catch(() => undefined);
    if (raw === undefined) throw Object.assign(new Error(`rule "${id}" not found`), { code: 404 });
    let rt = runtimes.get(id);
    if (!rt || rt.hash !== jsonOf(raw)) rt = await build(id, raw);
    if (!rt) throw Object.assign(new Error(statusOf(id).lastError?.message ?? 'rule could not be compiled'), { code: 422 });
    // Fresh values of every KV dependency, read together (one round trip, not one per dependency).
    const deps = [...rt.deps.values()];
    const fresh = await Promise.all(deps.map((dep) => (dep.kind === 'kv' ? kv.get(dep.address).catch(() => undefined) : null)));
    if (runtimes.get(id) !== rt) throw Object.assign(new Error(`rule "${id}" changed while running`), { code: 409 });
    deps.forEach((dep, i) => {
      if (dep.kind === 'kv') setDep(dep, fresh[i], true);
      else {
        const entry = busWatches.get(dep.address);
        if (entry?.has) setDep(dep, entry.value, true);
      }
    });
    rt.tripped = false;
    cancelScheduled(rt); // this run takes the same values; an automatic run due in this turn would repeat it
    const result = await finish(rt, evaluate(rt), 'manual');
    if (!result.ok) throw Object.assign(new Error(result.error), { code: 422 });
    return { id, ...result };
  }

  const offRule = params.on('logic/rule/*', (value, meta) => {
    const id = String(meta.key).slice(RULE_PREFIX.length);
    if (value === undefined) {
      teardown(id);
      statuses.delete(id);
      return;
    }
    return build(id, value).catch((err) => {
      patchStatus(id, { lastError: { message: errorText(err), at: bus.now(), kind: 'internal' } });
      report(id, err, 'internal', 'internal');
    });
  });

  await commands.registerAll({
    run: async (arg) => {
      const id = String(arg?.id ?? '').trim();
      if (!id) throw Object.assign(new Error('id is required'), { code: 400 });
      return runNow(id);
    },
    test: async (arg) => {
      const id = String(arg?.id ?? '').trim();
      if (!id) throw Object.assign(new Error('id is required'), { code: 400 });
      return testRule(id);
    },
  });

  // The function as a callable service: a dry run with the caller's inputs over the current values.
  const fnService = bus.serve('logic/fn/*', (data, key) => {
    const id = key.split('/')[2] ?? '';
    if (!id) throw Object.assign(new Error('the key is logic/fn/<id>'), { code: 400 });
    return testRule(id, data?.input ?? null);
  });

  const statusService = bus.serve('logic/status', () => ({
    now: bus.now(),
    engine: {
      rules: runtimes.size,
      compiled: [...runtimes.values()].filter((rt) => rt.fn).length,
      maxRules,
      maxDeps,
      maxOutputs,
      maxRunsPerSecond,
      timeoutMs,
      debounceMs,
    },
    rules: Object.fromEntries(statuses),
  }));
  await Promise.all([statusService.ready, fnService.ready]).catch((err) => warn(`logic services: ${err.message}`));

  log(`logic ready: ${statuses.size} function(s), ${timeoutMs > 0 ? `timeout ${timeoutMs} ms` : 'no timeout'}`);

  return () => {
    disposed = true;
    cancelFlush();
    offRule();
    for (const id of [...runtimes.keys()]) teardown(id);
    for (const entry of keyWatches.values()) entry.off?.();
    keyWatches.clear();
    for (const entry of busWatches.values()) entry.off?.();
    busWatches.clear();
    for (const out of served.values()) out.stop?.();
    served.clear();
    statusService();
    fnService();
  };
}
