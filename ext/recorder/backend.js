/**
 * Logic backend: reactive functions over KV and bus values.
 *
 * A rule is one KV record, `logic.rule.<id>`:
 *   { name, enabled, code }
 *
 * The body is a function of `input`, `now` and `ctx`, compiled once per record revision by V8. It reads
 * dependencies through `input["…"]` and returns an object of outputs:
 *
 *   return {
 *     "dmx.stage.master": input["dmx.stage.ch.1"] * 0.7,   // KV by default
 *     "bus:probe.out": input["bus:probe.in"],              // bus with the bus: prefix
 *   };
 *
 * The first evaluation is also the dependency registration: every key read through `input` is watched,
 * and a change re-evaluates the function. A dependency that is not loaded yet is hydrated directly from
 * KV before the first output; a missing KV key is `undefined`, and a bus dependency with no message yet
 * keeps the rule waiting until its first message. Returning a key removes the input/output declaration
 * tables entirely; the panel shows the discovered dependencies and last written outputs.
 *
 * Commands
 *   command.logic.run  { id } → run now and write outputs
 *   command.logic.test { id } → dry run; returns dependencies, outputs, logs and a possible error
 * Service
 *   logic.status { rules, engine }  in-memory status (deps, runs, errors, last outputs)
 * Events
 *   event.logic.error  a compile/run/write error; throttled per rule
 */
import { compileFunction, createContext, Script } from 'node:vm';
import { isValidSubject } from '../../public/subject.js';

const RULE_PREFIX = 'logic.rule.';
const EMPTY_ARRAY = Object.freeze([]);
const RESOLVED_EMPTY_WRITES = Promise.resolve({ written: EMPTY_ARRAY, error: null });
const MAX_REF_CACHE = 10_000;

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
const fingerprint = (value) => (value !== null && typeof value === 'object' ? jsonOf(value) : value);

// Bounded LRU cache of parsed addresses (`kind`, `address`, and precomputed `key`).
const refCache = new Map();

const parseRef = (raw) => {
  const text = typeof raw === 'string' ? raw : String(raw ?? '');
  const cached = refCache.get(text);
  if (cached !== undefined) return cached;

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
  if (!isValidSubject(address)) {
    throw new Error(`invalid ${kind === 'kv' ? 'KV key' : 'bus subject'} "${address}"`);
  }

  const ref = Object.freeze({ kind, address, key: `${kind}:${address}` });
  if (refCache.size >= MAX_REF_CACHE) {
    // Evict oldest entry instead of flushing the entire hot cache
    const oldestKey = refCache.keys().next().value;
    refCache.delete(oldestKey);
  }
  refCache.set(text, ref);
  return ref;
};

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
  const maxRunsPerSecond = Math.max(1, Math.floor(Number(config.maxRunsPerSecond) || 100));
  const rateRingCap = maxRunsPerSecond + 1;
  const debounceMs = Math.max(0, Math.min(1000, Math.floor(Number(config.debounceMs) || 0)));

  const consoleShim = Object.freeze({
    log: (...args) => log('[logic]', ...args),
    info: (...args) => log('[logic]', ...args),
    warn: (...args) => warn('[logic]', ...args),
    error: (...args) => warn('[logic]', ...args),
  });

  const sandbox = {
    console: consoleShim,
    __batchClock: () => bus.now(),
    __perfNow: () => performance.now(),
    __fn: undefined,
    __input: undefined,
    __now: 0,
    __ctx: undefined,
    __batchFns: undefined,
    __batchInputs: undefined,
    __batchCtxs: undefined,
    __batchStart: 0,
    __batchCount: 0,
    __batchResults: undefined,
  };

  const context = createContext(sandbox, {
    name: 'logic',
    codeGeneration: { strings: false, wasm: false },
  });

  const runner = new Script('__fn(__input, __now, __ctx)', { filename: 'logic.rule.run' });

  // Uses __batchStart / __batchCount indices directly to avoid slicing arrays on timeout recovery,
  // and sub-millisecond __perfNow() instead of coarse integer Date.now().
  const batchRunner = new Script(
    `
for (let i = 0; i < __batchCount; i++) {
  const idx = __batchStart + i;
  const started = __perfNow();
  try {
    const value = __batchFns[idx](__batchInputs[idx], __batchClock(), __batchCtxs[idx]);
    __batchResults.push({ ok: true, value, ms: __perfNow() - started });
  } catch (err) {
    __batchResults.push({
      ok: false,
      error: String((err && err.message) || err),
      ms: __perfNow() - started,
    });
  }
}
`,
    { filename: 'logic.rule.batch' },
  );

  const runtimes = new Map();
  const statuses = new Map();
  const rulesView = Object.create(null); // Direct O(1) dictionary served by `logic.status`
  const keyWatches = new Map();
  const busWatches = new Map();
  const emitAt = new Map();
  const pending = new Set();

  // Reusable scratch Set for duplicate output detection (single-threaded synchronous parseOutputs)
  const seenOutputsScratch = new Set();

  // Reusable batch buffers grown lazily to max active batch size
  let batchFnsBuf = [];
  let batchInputsBuf = [];
  let batchCtxsBuf = [];
  let batchRunsBuf = [];

  let flushHandle = null;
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
      rulesView[id] = s;
    }
    return s;
  };

  const deleteStatus = (id) => {
    statuses.delete(id);
    delete rulesView[id];
    emitAt.delete(`${id}:run`);
    emitAt.delete(`${id}:compile`);
    emitAt.delete(`${id}:internal`);
  };

  const patchStatus = (id, patch) => Object.assign(statusOf(id), patch);

  const report = (id, err, code = 'error', kind = 'run') => {
    const now = bus.now();
    const key = `${id}:${kind}`;
    const last = emitAt.get(key);
    if (last !== undefined && now - last < 1000) return;
    emitAt.set(key, now);
    const message = errorText(err);
    warn(`[logic:${id}] ${message}`);
    events.error('error', message, { code, address: `${RULE_PREFIX}${id}`, data: { rule: id, kind } });
  };

  // ── shared input watches ────────────────────────────────────────────
  const ensureKeyWatch = (address) => {
    let entry = keyWatches.get(address);
    if (!entry) {
      entry = { address, listeners: new Set(), value: undefined, has: false, off: null };
      entry.off = kv.watch(address, (_key, value, meta) => {
        entry.value = value;
        entry.has = value !== undefined;
        for (const fn of entry.listeners) fn(value, meta);
      });
      keyWatches.set(address, entry);
    }
    return entry;
  };

  const busValue = (subject) => {
    const entry = busWatches.get(subject);
    return entry?.has ? entry.value : undefined;
  };

  const ensureBusWatch = (subject) => {
    let entry = busWatches.get(subject);
    if (!entry) {
      entry = { subject, listeners: new Set(), value: undefined, has: false, at: null, off: null };
      entry.off = bus.subscribe(subject, (value) => {
        entry.value = value;
        entry.has = true;
        entry.at = bus.now();
        for (const fn of entry.listeners) fn(value);
      });
      busWatches.set(subject, entry);
    }
    return entry;
  };

  // ── rule shape and compilation ──────────────────────────────────────
  const normalize = (_id, raw) => {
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
    compileFunction(code, ['input', 'now', 'ctx'], {
      parsingContext: context,
      filename: `logic.rule.${id}.js`,
    });

  // ── dependency values ───────────────────────────────────────────────
  const depStatus = (rt) => {
    const out = new Array(rt.depsView.length);
    for (let i = 0; i < rt.depsView.length; i++) out[i] = { ...rt.depsView[i] };
    return out;
  };

  const readRef = (rt, ref) => {
    const values = rt.current?.values;
    if (values !== null && values !== undefined && values.has(ref.key)) return values.get(ref.key);
    const dep = rt.deps.get(ref.key);
    if (dep !== undefined) return dep.has ? dep.value : undefined;
    if (ref.kind === 'kv') {
      const entry = keyWatches.get(ref.address);
      return entry?.has ? entry.value : undefined;
    }
    return busValue(ref.address);
  };

  const inputFor = (rt) => {
    if (rt.input) return rt.input;
    rt.input = new Proxy(Object.create(null), {
      get(_target, property) {
        if (typeof property !== 'string') return undefined;
        const run = rt.current;
        if (!run) return undefined;
        const ref = parseRef(property);
        run.reads.set(ref.key, ref);
        return readRef(rt, ref);
      },
      has(_target, property) {
        if (typeof property !== 'string') return false;
        const run = rt.current;
        if (!run) return false;
        const ref = parseRef(property);
        run.reads.set(ref.key, ref);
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
        let logs = run.logs;
        if (logs === null) {
          logs = [];
          run.logs = logs;
        }
        if (logs.length < 100) {
          let line = '';
          for (let i = 0; i < args.length; i++) {
            if (i > 0) line += ' ';
            const a = args[i];
            line += typeof a === 'string' ? a : jsonOf(a);
          }
          logs.push(line);
        }
        if (!run.quiet) log(`[logic:${rt.id}]`, ...args);
      },
      rule: Object.freeze({
        id: rt.id,
        get name() {
          return rt.rule.name;
        },
      }),
    });
    return rt.api;
  };

  // Iterates keys directly without Object.entries tuple allocations and reuses `seenOutputsScratch`
  const parseOutputs = (out) => {
    if (out == null || typeof out !== 'object' || Array.isArray(out)) {
      throw new Error('the function must return an object of outputs');
    }
    if (typeof out.then === 'function') {
      throw new Error('async functions are not supported');
    }

    seenOutputsScratch.clear();
    const list = [];
    try {
      for (const raw in out) {
        if (!Object.hasOwn(out, raw)) continue;
        const value = out[raw];
        if (value === undefined) continue;
        if (list.length >= maxOutputs) throw new Error(`too many outputs (max ${maxOutputs})`);
        const ref = parseRef(raw);
        if (seenOutputsScratch.has(ref.key)) throw new Error(`duplicate output "${raw}"`);
        seenOutputsScratch.add(ref.key);
        list.push({ kind: ref.kind, address: ref.address, key: ref.key, value });
      }
    } finally {
      seenOutputsScratch.clear();
    }
    return list.length ? list : EMPTY_ARRAY;
  };

  const createRunState = (rt, values, quiet) => {
    // Reuse `rt.scratchReads` when available instead of allocating a fresh Map every tick
    let reads = rt.scratchReads;
    if (reads) {
      reads.clear();
      rt.scratchReads = null;
    } else {
      reads = new Map();
    }
    return { reads, values, logs: null, quiet };
  };

  const reclaimRunReads = (rt, reads) => {
    if (rt.scratchReads === null && reads) {
      reads.clear();
      rt.scratchReads = reads;
    }
  };

  const evaluate = (rt, values = null, quiet = false) => {
    const started = performance.now();
    const run = createRunState(rt, values, quiet);
    rt.current = run;
    let out;
    try {
      sandbox.__fn = rt.fn;
      sandbox.__input = inputFor(rt);
      sandbox.__now = bus.now();
      sandbox.__ctx = apiFor(rt);
      out = runner.runInContext(context, runOptions);
    } catch (err) {
      return {
        ok: false,
        error: errorText(err),
        reads: run.reads,
        logs: run.logs ?? EMPTY_ARRAY,
        ms: performance.now() - started,
      };
    } finally {
      rt.current = null;
      sandbox.__fn = sandbox.__input = sandbox.__ctx = undefined;
    }

    try {
      if (run.reads.size > maxDeps) throw new Error(`too many inputs (max ${maxDeps})`);
      const outputs = parseOutputs(out);
      return {
        ok: true,
        reads: run.reads,
        outputs,
        logs: run.logs ?? EMPTY_ARRAY,
        ms: performance.now() - started,
      };
    } catch (err) {
      return {
        ok: false,
        error: errorText(err),
        reads: run.reads,
        logs: run.logs ?? EMPTY_ARRAY,
        ms: performance.now() - started,
      };
    }
  };

  const settleBatchItem = (run, item) => {
    const ms = Number(item?.ms) || 0;
    const logs = run.logs ?? EMPTY_ARRAY;
    if (!item?.ok) {
      return { ok: false, error: item?.error ?? 'the function did not run', reads: run.reads, logs, ms };
    }
    try {
      if (run.reads.size > maxDeps) throw new Error(`too many inputs (max ${maxDeps})`);
      return { ok: true, reads: run.reads, outputs: parseOutputs(item.value), logs, ms };
    } catch (err) {
      return { ok: false, error: errorText(err), reads: run.reads, logs, ms };
    }
  };

  const evaluateBatch = (rts) => {
    const len = rts.length;
    if (len === 1) {
      return [evaluate(rts[0])];
    }

    if (batchFnsBuf.length < len) {
      batchFnsBuf.length = len;
      batchInputsBuf.length = len;
      batchCtxsBuf.length = len;
      batchRunsBuf.length = len;
    }

    const out = new Array(len);
    for (let i = 0; i < len; i++) {
      const rt = rts[i];
      const run = createRunState(rt, null, false);
      batchRunsBuf[i] = run;
      rt.current = run;
      batchFnsBuf[i] = rt.fn;
      batchInputsBuf[i] = inputFor(rt);
      batchCtxsBuf[i] = apiFor(rt);
    }

    sandbox.__batchFns = batchFnsBuf;
    sandbox.__batchInputs = batchInputsBuf;
    sandbox.__batchCtxs = batchCtxsBuf;

    let start = 0;
    try {
      while (start < len) {
        const count = len - start;
        const results = [];
        sandbox.__batchStart = start;
        sandbox.__batchCount = count;
        sandbox.__batchResults = results;

        let failure = null;
        try {
          batchRunner.runInContext(context, runOptions);
        } catch (err) {
          failure = err;
        }

        const doneCount = Math.min(results.length, count);
        for (let i = 0; i < doneCount; i++) {
          out[start + i] = settleBatchItem(batchRunsBuf[start + i], results[i]);
        }

        if (!failure) {
          for (let i = doneCount; i < count; i++) {
            out[start + i] = settleBatchItem(batchRunsBuf[start + i], null);
          }
          break;
        }

        const failed = start + doneCount;
        if (failed < len) {
          // Clear current before potential standalone retry in `evaluate`
          rts[failed].current = null;
          reclaimRunReads(rts[failed], batchRunsBuf[failed].reads);
          batchRunsBuf[failed].reads = null;

          if (failure?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
            out[failed] = evaluate(rts[failed]);
          } else {
            out[failed] = {
              ok: false,
              error: errorText(failure),
              reads: EMPTY_ARRAY,
              logs: batchRunsBuf[failed].logs ?? EMPTY_ARRAY,
              ms: 0,
            };
          }
        }
        start = failed + 1;
      }
    } finally {
      sandbox.__batchFns = sandbox.__batchInputs = sandbox.__batchCtxs = sandbox.__batchResults = undefined;
      for (let i = 0; i < len; i++) {
        rts[i].current = null;
        if (!out[i]) out[i] = settleBatchItem(batchRunsBuf[i], null);
        batchFnsBuf[i] = undefined;
        batchInputsBuf[i] = undefined;
        batchCtxsBuf[i] = undefined;
        batchRunsBuf[i] = undefined;
      }
    }
    return out;
  };

  // ── scheduling, self-echo, & O(1) ring rate limiter ─────────────────
  const depsReady = (rt) => rt.unreadyCount === 0;

  // Check existence and 250ms window BEFORE computing expensive JSON fingerprints on incoming objects!
  const isSelfEcho = (rt, refKeyStr, value) => {
    if (!rt || rt.recentWrites.size === 0) return false;
    const entry = rt.recentWrites.get(refKeyStr);
    if (entry === undefined) return false;
    const age = bus.now() - entry.at;
    if (age >= 250) {
      if (age > 1000) rt.recentWrites.delete(refKeyStr);
      return false;
    }
    if (!entry.fpComputed) {
      entry.fp = fingerprint(entry.rawVal);
      entry.rawVal = undefined;
      entry.fpComputed = true;
    }
    return Object.is(entry.fp, fingerprint(value));
  };

  const recordWrite = (rt, refKeyStr, value, now) => {
    let entry = rt.recentWrites.get(refKeyStr);
    // Lazily defer `fingerprint(value)` until an incoming echo actually arrives within 250ms!
    // If the rule writes to an output it doesn't watch, JSON.stringify is never called at all.
    if (entry) {
      entry.rawVal = value;
      entry.fp = undefined;
      entry.fpComputed = false;
      entry.at = now;
    } else {
      if (rt.recentWrites.size >= maxOutputs * 2) {
        for (const [k, v] of rt.recentWrites) {
          if (now - v.at > 1000) rt.recentWrites.delete(k);
        }
      }
      rt.recentWrites.set(refKeyStr, { rawVal: value, fp: undefined, fpComputed: false, at: now });
    }
  };

  // Fixed-capacity Float64Array circular buffer: O(1) time, 0 dynamic array allocations/splices
  const runRateOk = (rt, automatic) => {
    const now = bus.now();
    const ring = rt.rateRing;
    while (rt.rateLen > 0 && now - ring[rt.rateHead] >= 1000) {
      rt.rateHead = (rt.rateHead + 1) % rateRingCap;
      rt.rateLen--;
    }

    if (automatic && rt.rateLen >= maxRunsPerSecond) {
      rt.tripped = true;
      const err = new Error(`possible loop: more than ${maxRunsPerSecond} runs in one second`);
      patchStatus(rt.id, { tripped: true, lastError: { message: err.message, at: now, kind: 'run' } });
      report(rt.id, err, 'loop', 'run');
      return false;
    }

    if (rt.rateLen < rateRingCap) {
      ring[(rt.rateHead + rt.rateLen) % rateRingCap] = now;
      rt.rateLen++;
    } else {
      ring[rt.rateHead] = now;
      rt.rateHead = (rt.rateHead + 1) % rateRingCap;
    }
    return true;
  };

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

  const canRun = (rt) =>
    !!rt &&
    !disposed &&
    rt.prepared &&
    rt.rule.enabled &&
    !rt.preparing &&
    !rt.tripped &&
    runtimes.get(rt.id) === rt &&
    depsReady(rt);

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
   * Fast-paths synchronous `bus.publish` calls without per-output Promise wrappers, and awaits
   * async `kv.set` writes with minimal closure allocation.
   */
  const startWrites = async (rt, outputs) => {
    if (runtimes.get(rt.id) !== rt) return { written: EMPTY_ARRAY, error: null };

    const now = bus.now();
    const len = outputs.length;
    let asyncJobs = null;
    const written = [];
    let firstError = null;

    for (let i = 0; i < len; i++) {
      if (runtimes.get(rt.id) !== rt) break;
      const output = outputs[i];
      const keyStr = output.key ?? `${output.kind}:${output.address}`;
      recordWrite(rt, keyStr, output.value, now);

      if (output.kind === 'bus') {
        try {
          if (bus.publish(output.address, output.value)) {
            written.push(output);
          } else {
            const err = new Error(`publish to "${output.address}" failed (bus offline?)`);
            firstError ??= err;
            report(rt.id, err, 'write', 'run');
          }
        } catch (err) {
          firstError ??= err;
          report(rt.id, err, 'write', 'run');
        }
      } else {
        let p;
        try {
          p = kv.set(output.address, output.value);
        } catch (err) {
          firstError ??= err;
          report(rt.id, err, 'write', 'run');
          continue;
        }
        if (p && typeof p.then === 'function') {
          asyncJobs ??= [];
          asyncJobs.push(
            p.then(
              () => {
                written.push(output);
              },
              (err) => {
                firstError ??= err;
                report(rt.id, err, 'write', 'run');
              },
            ),
          );
        } else {
          written.push(output);
        }
      }
    }

    if (asyncJobs !== null) {
      await Promise.all(asyncJobs);
    }
    return { written, error: firstError };
  };

  function settleRun(rt, result, source) {
    const now = bus.now();
    if (!result.ok) {
      if (result.reads instanceof Map) reclaimRunReads(rt, result.reads);
      patchStatus(rt.id, {
        lastError: { message: result.error, at: now, kind: source === 'manual' ? 'run' : 'input' },
      });
      report(rt.id, result.error, 'run', 'run');
      return { ok: false, error: result.error };
    }

    let added = EMPTY_ARRAY;
    try {
      added = syncDeps(rt, result.reads);
    } catch (err) {
      reclaimRunReads(rt, result.reads);
      patchStatus(rt.id, { lastError: { message: errorText(err), at: now, kind: 'run' } });
      report(rt.id, err, 'run', 'run');
      return { ok: false, error: errorText(err) };
    }
    reclaimRunReads(rt, result.reads);

    const seq = ++rt.runSeq;
    const hasOutputs = result.outputs.length > 0;
    const writes = hasOutputs ? startWrites(rt, result.outputs) : RESOLVED_EMPTY_WRITES;

    const st = statusOf(rt.id);
    st.runs += 1;
    st.lastRun = now;
    st.lastMs = result.ms;
    st.lastSource = source;
    st.lastOutputs = result.outputs;
    st.lastError = null;
    st.tripped = rt.tripped;

    if (hasOutputs) {
      writes.then(({ written, error }) => {
        if (!error || runtimes.get(rt.id) !== rt || rt.runSeq !== seq) return;
        patchStatus(rt.id, {
          lastOutputs: written,
          lastError: { message: errorText(error), at: bus.now(), kind: 'write' },
        });
      });
    }

    for (let i = 0; i < added.length; i++) added[i].hydrate?.();
    return { ok: true, writes };
  }

  async function finish(rt, result, source) {
    // Snapshot reads before settleRun reclaims `result.reads` if needed on error
    const errorReads = !result.ok && result.reads instanceof Map ? new Map(result.reads) : null;
    const settled = settleRun(rt, result, source);
    if (!settled.ok) {
      return { ok: false, error: settled.error, reads: errorReads ?? new Map(), logs: result.logs, ms: result.ms };
    }
    const { written, error } = await settled.writes;
    return {
      ok: !error,
      error: error ? errorText(error) : undefined,
      deps: depStatus(rt),
      outputs: written,
      logs: result.logs,
      ms: result.ms,
    };
  }

  // ── dependency registration (with O(1) `unreadyCount` tracking) ──────
  const isDepSatisfied = (dep) => dep.ready && dep.has;

  const setDep = (rt, dep, value, ready = true) => {
    const wasSatisfied = isDepSatisfied(dep);
    dep.value = value;
    dep.has = value !== undefined;
    dep.ready = ready;
    const nowSatisfied = isDepSatisfied(dep);

    if (!wasSatisfied && nowSatisfied) rt.unreadyCount--;
    else if (wasSatisfied && !nowSatisfied) rt.unreadyCount++;

    const view = dep.view;
    view.value = dep.has ? value : null;
    view.has = dep.has;
    view.ready = ready;
  };

  function attachDep(rt, ref) {
    const keyStr = ref.key;
    const dep = {
      kind: ref.kind,
      address: ref.address,
      key: keyStr,
      value: undefined,
      has: false,
      ready: false,
      revision: null,
      off: null,
      hydrate: null,
      view: { kind: ref.kind, address: ref.address, value: null, has: false, ready: false },
    };

    rt.unreadyCount++; // starts unsatisfied (`ready: false, has: false`)
    rt.deps.set(keyStr, dep);
    rt.depsView.push(dep.view);

    if (ref.kind === 'kv') {
      const entry = ensureKeyWatch(ref.address);
      if (entry.has) setDep(rt, dep, entry.value, true);

      const listener = (value, meta) => {
        if (runtimes.get(rt.id) !== rt) return;
        const wasReady = dep.ready;
        const revision = meta?.revision ?? null;
        const replayed =
          !!meta?.initial &&
          wasReady &&
          (dep.revision != null ? revision === dep.revision : sameValue(dep.value, value));
        if (revision != null) dep.revision = revision;
        setDep(rt, dep, value, true);
        if (replayed) return;
        if (isSelfEcho(rt, keyStr, value)) return;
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
            setDep(rt, dep, value, true);
            maybeSchedule(rt);
          })
          .catch(() => {
            if (runtimes.get(rt.id) !== rt || dep.ready) return;
            setDep(rt, dep, undefined, true);
            maybeSchedule(rt);
          });
        dep.hydrate = () => hydration;
      }
    } else {
      const entry = ensureBusWatch(ref.address);
      if (entry.has) setDep(rt, dep, entry.value, true);

      const listener = (value) => {
        if (runtimes.get(rt.id) !== rt) return;
        setDep(rt, dep, value, true);
        if (isSelfEcho(rt, keyStr, value)) return;
        maybeSchedule(rt);
      };

      entry.listeners.add(listener);
      dep.off = () => {
        entry.listeners.delete(listener);
        if (!entry.listeners.size) {
          entry.off?.();
          busWatches.delete(entry.subject);
        }
      };
    }
    return dep;
  }

  function syncDeps(rt, reads) {
    // Fast O(D) steady-state check when dependencies haven't changed
    if (rt.deps.size === reads.size) {
      let same = true;
      for (const key of reads.keys()) {
        if (!rt.deps.has(key)) {
          same = false;
          break;
        }
      }
      if (same) return EMPTY_ARRAY;
    }

    for (const [key, dep] of rt.deps) {
      if (reads.has(key)) continue;
      if (!isDepSatisfied(dep)) rt.unreadyCount--;
      dep.off?.();
      rt.deps.delete(key);
      const i = rt.depsView.indexOf(dep.view);
      if (i !== -1) rt.depsView.splice(i, 1);
    }

    let added = null;
    for (const [key, ref] of reads) {
      if (rt.deps.has(key)) continue;
      if (rt.deps.size >= maxDeps) throw new Error(`too many inputs (max ${maxDeps})`);
      added ??= [];
      added.push(attachDep(rt, ref));
    }
    return added ?? EMPTY_ARRAY;
  }

  async function prepare(rt) {
    rt.preparing = true;
    try {
      for (let pass = 0; pass < 4; pass++) {
        if (disposed || runtimes.get(rt.id) !== rt) return false;
        const result = evaluate(rt, null, true);
        if (!result.ok) {
          reclaimRunReads(rt, result.reads);
          patchStatus(rt.id, { lastError: { message: result.error, at: bus.now(), kind: 'run' } });
          report(rt.id, result.error, 'run', 'run');
          return false;
        }
        const added = syncDeps(rt, result.reads);
        reclaimRunReads(rt, result.reads);
        if (!added.length) break;
        await Promise.all(added.map((dep) => dep.hydrate?.()));
      }
      return !disposed && runtimes.get(rt.id) === rt;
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
    rt.unreadyCount = 0;
    rt.recentWrites.clear();
    runtimes.delete(id);
  };

  const sameRawRule = (oldRule, raw) =>
    oldRule &&
    raw &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    typeof raw.name === 'string' &&
    raw.name.trim() === oldRule.name &&
    (raw.enabled !== false) === oldRule.enabled &&
    raw.code === oldRule.code;

  const build = async (id, raw) => {
    const old = runtimes.get(id);
    // Avoid `JSON.stringify(raw)` of 20KB code strings when fields match directly
    if (old && sameRawRule(old.rule, raw)) return old;

    let rule;
    try {
      rule = normalize(id, raw);
      if (!old && runtimes.size >= maxRules) throw new Error(`too many functions (max ${maxRules})`);
    } catch (err) {
      teardown(id);
      patchStatus(id, {
        enabled: raw?.enabled !== false,
        compiled: false,
        lastRun: null,
        lastMs: null,
        lastSource: null,
        lastError: { message: errorText(err), at: bus.now(), kind: 'compile' },
        tripped: false,
        deps: [],
        lastOutputs: [],
      });
      report(id, err, 'compile', 'compile');
      return null;
    }

    // Rename or enable/disable toggle with identical code: keep compiled V8 fn & active watches!
    if (old && old.rule.code === rule.code) {
      const wasEnabled = old.rule.enabled;
      old.rule = rule;
      if (!rule.enabled) {
        cancelScheduled(old);
        old.tripped = false;
      } else if (!wasEnabled) {
        old.tripped = false;
        old.rateLen = 0;
        old.rateHead = 0;
      }
      patchStatus(id, { enabled: rule.enabled, tripped: old.tripped });
      if (rule.enabled && !wasEnabled) maybeSchedule(old);
      return old;
    }

    teardown(id);
    let fn;
    try {
      fn = compile(id, rule.code);
    } catch (err) {
      patchStatus(id, {
        enabled: rule.enabled,
        compiled: false,
        lastRun: null,
        lastMs: null,
        lastSource: null,
        lastError: { message: errorText(err), at: bus.now(), kind: 'compile' },
        tripped: false,
        deps: [],
        lastOutputs: [],
      });
      report(id, err, 'compile', 'compile');
      return null;
    }

    const rt = {
      id,
      rule,
      fn,
      deps: new Map(),
      depsView: [],
      unreadyCount: 0, // O(1) readiness check instead of iterating `deps.values()` on every schedule
      recentWrites: new Map(),
      scratchReads: new Map(),
      current: null,
      input: null,
      api: null,
      scheduled: false,
      runSeq: 0,
      preparing: false,
      prepared: false,
      tripped: false,
      rateRing: new Float64Array(rateRingCap),
      rateHead: 0,
      rateLen: 0,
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
    if (!ok || runtimes.get(id) !== rt || disposed) return null;
    rt.prepared = true;
    if (rt.rule.enabled) maybeSchedule(rt);
    return rt;
  };

  // ── commands ────────────────────────────────────────────────────────
  async function testRule(id) {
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
    const temp = {
      id,
      rule,
      fn,
      deps: new Map(),
      recentWrites: new Map(),
      scratchReads: null,
      current: null,
      input: null,
      api: null,
    };
    const values = new Map();
    let last = null;
    for (let pass = 0; pass < 4; pass++) {
      last = evaluate(temp, values, true);
      if (!last.ok) return { ...last, id };
      const missing = [];
      for (const [key, ref] of last.reads) {
        if (!values.has(key)) missing.push(ref);
      }
      if (!missing.length) break;
      const read = await Promise.all(
        missing.map((ref) => (ref.kind === 'kv' ? kv.get(ref.address).catch(() => undefined) : busValue(ref.address))),
      );
      for (let i = 0; i < missing.length; i++) {
        values.set(missing[i].key, read[i]);
      }
    }

    const deps = [];
    for (const ref of last.reads.values()) {
      const val = values.get(ref.key);
      deps.push({
        kind: ref.kind,
        address: ref.address,
        value: val !== undefined ? val : null,
      });
    }

    return {
      id,
      ok: true,
      deps,
      outputs: last.outputs,
      logs: last.logs,
      ms: last.ms,
    };
  }

  async function runNow(id) {
    const raw = await kv.get(`${RULE_PREFIX}${id}`).catch(() => undefined);
    if (raw === undefined) throw Object.assign(new Error(`rule "${id}" not found`), { code: 404 });
    let rt = runtimes.get(id);
    if (!rt || !sameRawRule(rt.rule, raw)) rt = await build(id, raw);
    if (!rt) {
      throw Object.assign(new Error(statusOf(id).lastError?.message ?? 'rule could not be compiled'), { code: 422 });
    }

    const deps = [...rt.deps.values()];
    const fresh = await Promise.all(
      deps.map((dep) => (dep.kind === 'kv' ? kv.get(dep.address).catch(() => undefined) : null)),
    );
    if (runtimes.get(id) !== rt) throw Object.assign(new Error(`rule "${id}" changed while running`), { code: 409 });

    for (let i = 0; i < deps.length; i++) {
      const dep = deps[i];
      if (dep.kind === 'kv') setDep(rt, dep, fresh[i], true);
      else {
        const entry = busWatches.get(dep.address);
        if (entry?.has) setDep(rt, dep, entry.value, true);
      }
    }

    rt.tripped = false;
    rt.rateLen = 0;
    rt.rateHead = 0;
    cancelScheduled(rt);
    const result = await finish(rt, evaluate(rt), 'manual');
    if (!result.ok) throw Object.assign(new Error(result.error), { code: 422 });
    return { id, ...result };
  }

  const offRule = params.on('logic.rule.*', (value, meta) => {
    const id = String(meta.key).slice(RULE_PREFIX.length);
    if (value === undefined) {
      teardown(id);
      deleteStatus(id);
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

  const statusService = bus.serve('logic.status', () => ({
    now: bus.now(),
    engine: {
      rules: runtimes.size,
      compiled: runtimes.size, // every entry in `runtimes` has a compiled `fn`
      maxRules,
      maxDeps,
      maxOutputs,
      maxRunsPerSecond,
      timeoutMs,
      debounceMs,
    },
    rules: rulesView,
  }));
  await statusService.ready.catch((err) => warn(`logic.status: ${err.message}`));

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
    emitAt.clear();
    statusService();
  };
}