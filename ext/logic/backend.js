/**
 * High-throughput reactive compute engine over Zenoh values.
 *
 * Transport contract (`zenoh`):
 *   sub(key, (value, key) => void) => () => void          // value === undefined means DELETE
 *   get?(key)                      => Promise<any> | any  // initial value hydration
 *   pub(key)                       => ((val) => any) | { put(val): any, close?(): void }
 *   serve?(key, (arg, key) => any) => () => void          // queryable (undefined = no reply)
 *   now?()                         => number              // monotonic/hub clock in ms
 *
 * Rule schema (published at `logic/rule/{id}` or passed to `engine.setRule(id, rule)`):
 *   {
 *     enabled?: boolean,
 *     in?:  { [alias]: "zenoh/key" | ["zenoh/key", defaultValue] },
 *     out?: { [alias]: "zenoh/key" },
 *     code: "out.bg = inp.duck ? inp.prog * 0.2 : inp.prog * 0.7;" // or `fn: (inp, out, state, now) => ...`
 *   }
 *
 * In the studio (activate below) the transport is ext/logic/transport.js straight on the backend's Zenoh session:
 * a plain key is a KV key, `bus:<key>` a bus key; rules are the KV records `logic/rule/<id>` with `name` (and a
 * parameter link's `link`, public/param-links.js) beside the fields above. Commands `run` (evaluate now and write)
 * and `test` (evaluate without writing), queryables `logic/status` and `logic/eval/<id>`, errors as
 * `event/logic/error`.
 */
import { linkRule } from '../../public/param-links.js';
import { zenohTransport } from './transport.js';

const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const KEY_RE = /^[^\s*?$#]+(?:\/[^\s*?$#]+)*$/;
const BANNED = new Set(['__proto__', 'prototype', 'constructor']);

const assertIdent = (name) => {
  if (!IDENT_RE.test(name) || BANNED.has(name)) throw new Error(`invalid alias "${name}"`);
};
const assertKey = (key) => {
  if (typeof key !== 'string' || !KEY_RE.test(key)) throw new Error(`invalid Zenoh key "${key}"`);
};

/** Fast structural equality without JSON.stringify allocations or key-order sensitivity. */
const same = (a, b) => {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!same(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (let i = 0; i < ka.length; i++) {
    const k = ka[i];
    if (!Object.hasOwn(b, k) || !same(a[k], b[k])) return false;
  }
  return true;
};

/** Freeze shared non-primitive payloads once on ingest so rules cannot mutate shared cache in place. */
const deepFreeze = (v) => {
  if (v === null || typeof v !== 'object' || Object.isFrozen(v)) return v;
  Object.freeze(v);
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) deepFreeze(v[i]);
  } else {
    const keys = Object.keys(v);
    for (let i = 0; i < keys.length; i++) deepFreeze(v[keys[i]]);
  }
  return v;
};

export function createLogicEngine(zenoh, config = {}) {
  const clock = zenoh.now ?? (() => performance.now());
  const debounceMs = Math.max(0, Math.floor(Number(config.debounceMs) || 0));
  const maxRunsPerSec = Math.max(1, Math.floor(Number(config.maxRunsPerSecond) || 200));
  const ratePerMs = maxRunsPerSec / 1000;
  const burst = maxRunsPerSec;
  const rulePrefix = config.rulePrefix ?? 'logic/rule/';
  const onError = config.onError ?? ((id, err) => console.warn(`[logic:${id}]`, err?.message ?? err));

  const topics = new Map();  // key -> { key, value, has, hydrated, rules: Rule[], unsub }
  const outputs = new Map(); // key -> { key, value, has, refs, put, closePub, unserve }
  const rules = new Map();   // id  -> Rule
  const dirty = [];
  let flushHandle = null;
  let flushing = false;
  let disposed = false;

  const reportError = (rule, err) => {
    const now = clock();
    const msg = String(err?.message ?? err);
    rule.lastError = msg;
    if (now - rule.errorAt >= 1000) {
      rule.errorAt = now;
      onError(rule.id, err);
    }
  };

  // ── Intrusive Batch Scheduler ───────────────────────────────────────
  const schedule = (rule) => {
    if (rule.queued || !rule.enabled || rule.tripped || rule.disposed || !rule.ready()) return;
    rule.queued = true;
    dirty.push(rule);
    if (!flushing && flushHandle === null && !disposed) {
      flushHandle = debounceMs > 0 ? setTimeout(flush, debounceMs) : setImmediate(flush);
    }
  };

  function flush() {
    flushHandle = null;
    if (disposed) {
      dirty.length = 0;
      return;
    }
    flushing = true;
    try {
      // Drains dynamically appended downstream rules in the same tick for zero-latency DAG chaining.
      for (let i = 0; i < dirty.length; i++) {
        const rule = dirty[i];
        rule.queued = false;
        if (rule.disposed || !rule.enabled || rule.tripped || !rule.ready()) continue;

        const now = clock();
        rule.tokens = Math.min(burst, rule.tokens + Math.max(0, now - rule.lastTick) * ratePerMs) - 1;
        rule.lastTick = now;
        if (rule.tokens < 0) {
          rule.tripped = true;
          reportError(rule, new Error(`tripped: exceeded ${maxRunsPerSec} runs/s (possible feedback loop)`));
          continue;
        }

        try {
          rule.step(now);
          rule.runs++;
          rule.lastError = null;
        } catch (err) {
          reportError(rule, err);
        }
      }
    } finally {
      dirty.length = 0;
      flushing = false;
    }
  }

  // ── Shared Subscriptions & Pre-Declared Outputs ─────────────────────
  const acquireTopic = (key) => {
    let t = topics.get(key);
    if (t) return t;
    const local = outputs.get(key);
    t = {
      key,
      value: local?.has ? local.value : undefined,
      has: !!local?.has,
      hydrated: !!local?.has,
      rules: [],
      unsub: null,
    };
    topics.set(key, t);

    t.unsub = zenoh.sub(key, (val) => {
      if (disposed || topics.get(key) !== t) return;
      if (val === undefined) {
        if (!t.has && t.hydrated) return;
        t.value = undefined;
        t.has = false;
        t.hydrated = true;
      } else {
        deepFreeze(val);
        if (t.has && same(t.value, val)) return;
        t.value = val;
        t.has = true;
        t.hydrated = true;
      }
      for (let i = 0; i < t.rules.length; i++) schedule(t.rules[i]);
    });

    if (!t.has && zenoh.get) {
      Promise.resolve(zenoh.get(key))
        .then((val) => {
          if (disposed || topics.get(key) !== t || t.has || t.hydrated) return;
          if (val !== undefined) {
            t.value = deepFreeze(val);
            t.has = true;
          }
          t.hydrated = true;
          for (let i = 0; i < t.rules.length; i++) schedule(t.rules[i]);
        })
        .catch(() => {
          if (disposed || topics.get(key) !== t || t.hydrated) return;
          t.hydrated = true;
          for (let i = 0; i < t.rules.length; i++) schedule(t.rules[i]);
        });
    } else {
      t.hydrated = true;
    }
    return t;
  };

  const releaseTopic = (t, rule) => {
    const idx = t.rules.indexOf(rule);
    if (idx !== -1) {
      const last = t.rules.pop();
      if (idx < t.rules.length) t.rules[idx] = last;
    }
    if (t.rules.length === 0) {
      t.unsub?.();
      topics.delete(t.key);
    }
  };

  const acquireOutput = (key) => {
    let ch = outputs.get(key);
    if (ch) {
      ch.refs++;
      return ch;
    }
    const handle = zenoh.pub(key);
    const put = typeof handle === 'function' ? handle : (v) => handle.put(v);
    const closePub = typeof handle?.close === 'function' ? () => handle.close() : null;
    ch = {
      key,
      value: undefined,
      has: false,
      refs: 1,
      put,
      closePub,
      unserve: zenoh.serve ? zenoh.serve(key, () => (ch.has ? ch.value : undefined)) : null,
    };
    outputs.set(key, ch);
    return ch;
  };

  const releaseOutput = (ch) => {
    if (--ch.refs > 0) return;
    ch.unserve?.();
    ch.closePub?.();
    outputs.delete(ch.key);
  };

  const writeOutput = (ch, val, rule) => {
    deepFreeze(val);
    ch.value = val;
    ch.has = true;
    // Zero-hop local forwarding so chained rules settle in the same batch
    const t = topics.get(ch.key);
    if (t && (!t.has || !same(t.value, val))) {
      t.value = val;
      t.has = true;
      t.hydrated = true;
      for (let i = 0; i < t.rules.length; i++) schedule(t.rules[i]);
    }
    try {
      const res = ch.put(val);
      if (res && typeof res.then === 'function') res.catch((err) => reportError(rule, err));
    } catch (err) {
      reportError(rule, err);
    }
  };

  // ── Ahead-of-Time Monomorphic Rule Compiler ─────────────────────────
  const deleteRule = (id) => {
    const old = rules.get(id);
    if (!old) return;
    old.disposed = true;
    rules.delete(id);
    for (const t of old.uniqueTopics) releaseTopic(t, old);
    for (const ch of old.channels) releaseOutput(ch);
  };

  const setRule = (id, raw) => {
    if (disposed) return null;
    if (raw === undefined || raw === null) {
      deleteRule(id);
      return null;
    }

    const sig = typeof raw.fn === 'function' ? null : JSON.stringify(raw);
    const old = rules.get(id);
    if (sig !== null && old?.sig === sig) return old;

    // Validate & compile user code before acquiring any subscriptions or publishers
    const enabled = raw.enabled !== false;
    const inSpecs = [];
    const inpInit = Object.create(null);
    for (const [alias, spec] of Object.entries(raw.in ?? {})) {
      assertIdent(alias);
      const hasDefault = Array.isArray(spec);
      const key = hasDefault ? spec[0] : spec;
      const def = hasDefault ? deepFreeze(spec[1]) : undefined;
      assertKey(key);
      inpInit[alias] = def;
      inSpecs.push({ alias, key, hasDefault, def });
    }

    const outSpecs = [];
    const outInit = Object.create(null);
    for (const [alias, key] of Object.entries(raw.out ?? {})) {
      assertIdent(alias);
      assertKey(key);
      outInit[alias] = undefined;
      outSpecs.push({ alias, key });
    }

    const userFn =
      typeof raw.fn === 'function'
        ? raw.fn
        : new Function('inp', 'out', 'state', 'now', `'use strict';\n${raw.code ?? ''}`);

    // Build specialized stepper with hoisted topic/channel references and fixed V8 shapes
    const binds = [];
    const guards = [];
    const loads = [];
    const stores = [];
    const saves = [];

    for (let i = 0; i < inSpecs.length; i++) {
      const { alias, hasDefault } = inSpecs[i];
      binds.push(`const t${i} = t[${i}];`);
      if (hasDefault) {
        binds.push(`const d${i} = d[${i}];`);
        guards.push(`t${i}.hydrated`);
        loads.push(`inp.${alias} = t${i}.has ? t${i}.value : d${i};`);
      } else {
        guards.push(`t${i}.has`);
        loads.push(`inp.${alias} = t${i}.value;`);
      }
    }
    for (let i = 0; i < outSpecs.length; i++) {
      const { alias } = outSpecs[i];
      binds.push(`const c${i} = c[${i}];`);
      stores.push(`out.${alias} = c${i}.value;`);
      saves.push(
        `if (out.${alias} !== undefined && (!c${i}.has || !same(out.${alias}, c${i}.value))) write(c${i}, out.${alias}, rule);`,
      );
    }

    const factory = new Function(
      't', 'd', 'c', 'inp', 'out', 'state', 'userFn', 'same', 'write', 'rule',
      `'use strict';
      ${binds.join('\n')}
      return {
        ready: () => ${guards.length ? guards.join(' && ') : 'true'},
        step: (now) => {
          ${loads.join('\n')}
          ${stores.join('\n')}
          userFn(inp, out, state, now);
          ${saves.join('\n')}
        }
      };`,
    );

    deleteRule(id);

    const topicList = inSpecs.map((s) => acquireTopic(s.key));
    const defaults = inSpecs.map((s) => s.def);
    const channels = outSpecs.map((s) => acquireOutput(s.key));
    const uniqueTopics = [...new Set(topicList)];
    const inp = Object.seal(inpInit);
    const out = Object.seal(outInit);
    const state = Object.create(null);

    const rule = {
      id,
      sig,
      enabled,
      inSpecs,
      outSpecs,
      userFn,
      uniqueTopics,
      channels,
      ready: null,
      step: null,
      queued: false,
      tripped: false,
      disposed: false,
      tokens: burst,
      lastTick: clock(),
      runs: 0,
      lastError: null,
      errorAt: 0,
    };

    const compiled = factory(topicList, defaults, channels, inp, out, state, userFn, same, writeOutput, rule);
    rule.ready = compiled.ready;
    rule.step = compiled.step;

    for (const t of uniqueTopics) t.rules.push(rule);
    rules.set(id, rule);
    schedule(rule);
    return rule;
  };

  /** Synchronous side-effect-free dry run with optional `{ [aliasOrKey]: value }` overrides. */
  const evalRule = (id, overrides = {}) => {
    const rule = rules.get(id);
    if (!rule) throw new Error(`rule "${id}" not found`);
    const inp = Object.create(null);
    for (let i = 0; i < rule.inSpecs.length; i++) {
      const { alias, key, hasDefault, def } = rule.inSpecs[i];
      const t = topics.get(key);
      inp[alias] = Object.hasOwn(overrides, alias)
        ? overrides[alias]
        : Object.hasOwn(overrides, key)
          ? overrides[key]
          : t?.has
            ? t.value
            : def;
      if (inp[alias] === undefined && !hasDefault && !Object.hasOwn(overrides, alias) && !Object.hasOwn(overrides, key)) {
        inp[alias] = undefined;
      }
    }
    const out = Object.create(null);
    for (const { alias } of rule.outSpecs) out[alias] = undefined;
    rule.userFn(Object.seal(inp), Object.seal(out), Object.create(null), clock());
    return out;
  };

  const status = () => ({
    topics: topics.size,
    outputs: outputs.size,
    rules: Object.fromEntries(
      [...rules.values()].map((r) => [
        r.id,
        { enabled: r.enabled, ready: r.ready(), tripped: r.tripped, runs: r.runs, lastError: r.lastError },
      ]),
    ),
  });

  // ── Zenoh Control-Plane Wiring ──────────────────────────────────────
  const unsubRules = zenoh.sub(`${rulePrefix}*`, (val, key) => {
    const id = String(key).slice(rulePrefix.length);
    if (!id) return;
    try {
      setRule(id, val);
    } catch (err) {
      onError(id, err);
    }
  });

  const unserveStatus = zenoh.serve ? zenoh.serve('logic/status', () => status()) : null;
  const unserveEval = zenoh.serve
    ? zenoh.serve('logic/eval/*', (arg, key) => evalRule(String(key).slice('logic/eval/'.length), arg ?? {}))
    : null;

  const close = () => {
    disposed = true;
    if (flushHandle !== null) {
      if (debounceMs > 0) clearTimeout(flushHandle);
      else clearImmediate(flushHandle);
      flushHandle = null;
    }
    dirty.length = 0;
    unsubRules?.();
    unserveStatus?.();
    unserveEval?.();
    for (const id of [...rules.keys()]) deleteRule(id);
  };

  return { setRule, deleteRule, evalRule, status, close };
}

// ── Studio backend (sdk/node/host.js) ─────────────────────────────────

const RULE_PREFIX = 'logic/rule/';
const LEGACY = 'old rule format (input[...] and return): declare the inputs and outputs, read inp.<alias>, write out.<alias>';

/** A record from before in/out: no in, no out. A parameter link is regenerated; anything else needs editing. */
const isLegacy = (rule) => rule !== null && typeof rule === 'object' && !('in' in rule) && !('out' in rule) && typeof rule.fn !== 'function';

export async function activate(ctx) {
  const { config = {} } = ctx;
  const errors = new Map(); // id → { message, kind, at }: rules the engine does not hold (compile error, old format)
  let engine = null;
  let compiling = null; // the id whose record is being handed to the engine (its errors are compile errors)
  const fail = (id, err, kind = id === compiling ? 'compile' : 'run') => {
    const message = String(err?.message ?? err);
    // A rule that does not compile is reported in the status from here; a running rule keeps its own lastError.
    if (kind !== 'run') errors.set(id, { message, kind, at: ctx.bus.now() });
    ctx.events.error('error', message, { code: 422, address: `${RULE_PREFIX}${id}`, data: { rule: id, kind } });
  };

  const transport = zenohTransport({ kvPrefix: ctx.kvPrefix, now: () => ctx.bus.now(), queryKeys: ['logic/status', 'logic/eval/*'] });
  const offSession = ctx.onSession((session) => (session ? transport.attach(session) : transport.detach()));

  const studio = {
    ...transport,
    sub(key, fn) {
      if (key !== `${RULE_PREFIX}*`) return transport.sub(key, fn);
      return transport.sub(key, (value, k) => {
        const id = k.slice(RULE_PREFIX.length);
        errors.delete(id);
        if (isLegacy(value)) {
          const next = value.link ? linkRule(value.link.target, value.link.source, value.name) : null;
          if (next) {
            next.enabled = value.enabled !== false;
            ctx.kv.put(k, next).catch((err) => fail(id, err, 'write')); // its delivery brings the new record
            return;
          }
          fail(id, LEGACY, 'format');
          return fn(undefined, k);
        }
        compiling = id;
        try {
          fn(value, k);
        } finally {
          compiling = null;
        }
        // The engine keeps the previous version of a rule whose new code does not compile: stop it, the panel shows
        // the error and nothing runs code the operator has replaced.
        if (errors.get(id)?.kind === 'compile') engine.deleteRule(id);
      });
    },
    serve(key, fn) {
      if (key !== 'logic/status') return transport.serve(key, fn);
      return transport.serve(key, () => {
        const status = fn();
        for (const [id, e] of errors) status.rules[id] = { ...(status.rules[id] ?? { enabled: false, ready: false, tripped: false, runs: 0 }), compiled: false, lastError: e.message, errorKind: e.kind };
        return { ...status, now: ctx.bus.now() };
      });
    },
  };

  engine = createLogicEngine(studio, { debounceMs: config.debounceMs, maxRunsPerSecond: config.maxRunsPerSecond, onError: (id, err) => fail(id, err) });

  const ruleOf = (arg) => {
    const id = String(arg?.id ?? '').trim();
    if (!id) throw Object.assign(new Error('id is required'), { code: 400 });
    if (errors.has(id)) throw Object.assign(new Error(errors.get(id).message), { code: 422 });
    return id;
  };
  /** A dry run over the current values: { ok, outputs: [{ alias, key, value }], ms }. */
  const evaluate = (id) => {
    const t0 = performance.now();
    const out = engine.evalRule(id);
    const keys = records.get(id)?.out ?? {};
    const outputs = Object.entries(out)
      .filter(([, v]) => v !== undefined)
      .map(([alias, value]) => ({ alias, key: keys[alias] ?? alias, value }));
    return { ok: true, outputs, ms: performance.now() - t0 };
  };
  const records = new Map(); // id → the rule record (for the output keys of a dry run)
  const offRecords = transport.sub(`${RULE_PREFIX}*`, (value, k) => {
    const id = k.slice(RULE_PREFIX.length);
    if (value === undefined) records.delete(id);
    else records.set(id, value);
  });
  const writers = new Map(); // key → put
  await ctx.commands.registerAll({
    test: (arg) => evaluate(ruleOf(arg)),
    run: (arg) => {
      const res = evaluate(ruleOf(arg));
      for (const o of res.outputs) {
        let put = writers.get(o.key);
        if (!put) writers.set(o.key, (put = transport.pub(o.key)));
        put(o.value);
      }
      return res;
    },
  });

  return () => {
    engine.close();
    offRecords();
    offSession();
    transport.detach();
  };
}
