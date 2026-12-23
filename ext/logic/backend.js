/**
 * The Logic engine: rules (common.js) evaluated whenever one of their sources changes, and the backend that feeds it
 * the records `logic/rule/<id>`.
 *
 * The engine works on a transport (transport.js in the studio, an in-memory one in the benchmark):
 *
 *   sub(key, (value, key) => void) => () => void          undefined on a delete
 *   get(key) => Promise<any>                              the value when a rule starts to read a key
 *   pub(key, { path, onError }) => (value) => void        writes a state key (or one field of it), publishes on a
 *                                                         stream (which does not come back through sub), or runs a
 *                                                         command with the value as its argument
 *   serve?(key, fn) => () => void                         answers a get on a stream a rule publishes
 *   now?() => ms
 *
 * Every due rule runs once per event-loop turn, and a rule fed by another's target runs in the same turn. A rule that
 * runs more than `maxRunsPerSecond` times a second is stopped as a loop until it is edited.
 *
 * A stored value is a state: only its newest value matters. A message on a stream may be a button, so a rule that acts
 * once looks at every message in turn: the same value again is another message, and a press is seen although its
 * release came in the same turn. A rule that follows takes the newest value of either.
 */
import { createRequire } from 'node:module';
import { compileRule, isOldRule, ruleProblems } from './common.js';
import { isStateKey } from '../../public/keyexpr.js';
import { linkRule, ruleKey, RULE_PREFIX } from '../../public/link-rule.js';
import { zenohTransport } from './transport.js';

const TEXTS = createRequire(import.meta.url)('./locales/en.json');
/** A rule's problems as one English text, for the status, the events and a refused command. */
const problemText = (problems) => problems.map((p) => `${p.field}: ${(TEXTS[p.key] ?? p.key).replace(/\{(\w+)\}/g, (_, k) => p.params[k] ?? '')}`).join('; ');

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

export function createLogicEngine(transport, { debounceMs = 0, maxRunsPerSecond = 200, onError = (id, err) => console.warn(`[logic:${id}]`, err?.message ?? err) } = {}) {
  const clock = transport.now ?? (() => performance.now());
  const delay = Math.max(0, Math.floor(Number(debounceMs) || 0));
  const burst = Math.max(1, Math.floor(Number(maxRunsPerSecond) || 200));

  const topics = new Map(); // key → { key, stream, value (undefined: none), hydrated, rules, unsub }
  const outputs = new Map(); // target address → { target, value, written, rule (the last writer), refs, put, unserve }
  const rules = new Map(); // id → rule
  const dirty = [];
  let flushHandle = null;
  let flushing = false;
  let disposed = false;

  const reportError = (rule, err) => {
    rule.lastError = String(err?.message ?? err);
    const now = clock();
    if (now - rule.errorAt < 1000) return;
    rule.errorAt = now;
    onError(rule.id, err);
  };

  // ── batches ─────────────────────────────────────────────────────────
  /** Whether a rule runs at all now: enabled, not stopped as a loop, and every source has been asked for its value. */
  const isListening = (rule) => rule.enabled && !rule.tripped && !disposed && rule.topics.every((t) => t.hydrated);
  const schedule = (rule) => {
    if (rule.queued || !isListening(rule)) return;
    rule.queued = true;
    dirty.push(rule);
    if (!flushing && flushHandle === null) flushHandle = delay ? setTimeout(flush, delay) : setImmediate(flush);
  };

  function flush() {
    flushHandle = null;
    if (disposed) return;
    flushing = true;
    // A rule's writes add the rules they feed to the same batch.
    for (let i = 0; i < dirty.length; i++) {
      const rule = dirty[i];
      rule.queued = false;
      if (rules.get(rule.id) !== rule) continue;
      const now = clock();
      rule.tokens = Math.min(burst, rule.tokens + (Math.max(0, now - rule.lastTick) * burst) / 1000) - 1;
      rule.lastTick = now;
      if (rule.tokens < 0) {
        rule.tripped = true;
        rule.messages.length = 0;
        reportError(rule, new Error(`tripped: exceeded ${burst} runs/s (possible feedback loop)`));
        continue;
      }
      try {
        rule.lastError = null;
        step(rule);
        rule.runs++;
      } catch (err) {
        reportError(rule, err);
      }
      if (rule.messages.length) schedule(rule); // the next message, in this batch
    }
    dirty.length = 0;
    flushing = false;
  }

  // ── one rule ────────────────────────────────────────────────────────
  const current = (key) => topics.get(key)?.value;

  /**
   * Whether a rule has seen where its sources stand. A stored key without a value has not said yet, so its first value
   * is no change; a stream's first message is one.
   */
  const isPrimed = (rule) => rule.plan.sources.every((s) => s.hasDefault || s.kind === 'bus' || current(s.key) !== undefined);

  function step(rule) {
    const { plan } = rule;
    // The first look only says where things stand: starting, or editing a rule, never fires it. A message that came
    // before it waits for the next step.
    const message = rule.looked ? rule.messages.shift() : undefined;
    rule.looked = true;
    if (message) rule.at.set(message.key, message.value);
    const values = plan.read((key) => (rule.at.has(key) ? rule.at.get(key) : current(key)));
    const met = plan.met(values);
    const began = met && !rule.met;
    rule.met = met;
    if (plan.once) {
      const counts = !!message || rule.primed;
      rule.primed ||= isPrimed(rule);
      if (counts && (plan.conditional ? began : true)) apply(rule, values, true);
    } else if (met) apply(rule, values, began);
  }

  /** Write a rule's targets; `all`: also the values that did not change (an operator may have moved the target since). */
  function apply(rule, values, all) {
    const writes = rule.plan.writes(rule.plan.results(values));
    let acted = false;
    writes.forEach((value, i) => {
      const out = rule.outputs[i];
      if (value === undefined || (!all && out.written && same(out.value, value))) return;
      write(out, value, rule);
      acted = true;
    });
    if (acted) rule.acted++;
  }

  function write(out, value, rule) {
    deepFreeze(value);
    Object.assign(out, { value, written: true, rule });
    // The rules this target feeds see it at once, not after the round trip. A field is merged by the key's owner,
    // and a command has no value: those come back as the change they cause.
    const topic = out.target.kind === 'command' || out.target.path ? null : topics.get(out.target.key);
    if (topic) take(topic, value);
    out.put(value);
  }

  // ── sources and targets, shared by the rules ────────────────────────
  /** A source's new value; `message`: it came on a stream (not read when a rule started, and not a deletion). */
  const take = (topic, value, message = topic.stream && value !== undefined) => {
    const changed = !topic.hydrated || !same(topic.value, value);
    topic.hydrated = true;
    if (changed) topic.value = deepFreeze(value);
    for (const rule of topic.rules) {
      if (message && rule.plan.once && isListening(rule)) {
        rule.messages.push({ key: topic.key, value: topic.value });
        schedule(rule);
        continue;
      }
      if (topic.stream) rule.at.set(topic.key, topic.value);
      if (changed) schedule(rule);
    }
  };

  const acquireTopic = (key) => {
    let topic = topics.get(key);
    if (topic) return topic;
    topic = { key, stream: !isStateKey(key), value: undefined, hydrated: false, rules: new Set(), unsub: null };
    topics.set(key, topic);
    const mine = () => !disposed && topics.get(key) === topic;
    topic.unsub = transport.sub(key, (value) => mine() && take(topic, value));
    Promise.resolve(transport.get(key))
      .catch(() => undefined)
      .then((value) => mine() && !topic.hydrated && take(topic, value, false));
    return topic;
  };

  const acquireOutput = (target) => {
    let out = outputs.get(target.to);
    if (out) {
      out.refs++;
      return out;
    }
    out = { target, value: undefined, written: false, rule: null, refs: 1, put: null, unserve: null };
    out.put = transport.pub(target.key, { path: target.path, onError: (err) => out.rule && reportError(out.rule, err) });
    if (target.kind === 'bus') out.unserve = transport.serve?.(target.key, () => out.value);
    outputs.set(target.to, out);
    return out;
  };

  const deleteRule = (id) => {
    const rule = rules.get(id);
    if (!rule) return;
    rules.delete(id);
    for (const topic of rule.topics) {
      topic.rules.delete(rule);
      if (topic.rules.size) continue;
      topic.unsub?.();
      topics.delete(topic.key);
    }
    for (const out of rule.outputs) {
      if (--out.refs) continue;
      out.unserve?.();
      out.put.close?.();
      outputs.delete(out.target.to);
    }
  };

  /** Load a rule, or replace it: the old version stops, also when the new one has problems (thrown, `problems`). */
  const setRule = (id, record) => {
    const sig = JSON.stringify(record);
    if (disposed || rules.get(id)?.sig === sig) return;
    const problems = ruleProblems(record);
    if (problems.length) {
      deleteRule(id);
      throw Object.assign(new Error(problemText(problems)), { problems });
    }
    const plan = compileRule(record);
    const rule = {
      id,
      sig,
      enabled: record.enabled !== false,
      plan,
      topics: [...new Set(plan.sources.map((s) => s.key))].map(acquireTopic),
      outputs: plan.targets.map(acquireOutput),
      at: null, // stream key → its value for this rule: that of the message it is at
      messages: [], // the stream messages a rule that acts once has still to look at: { key, value }
      looked: false,
      met: false,
      primed: false,
      queued: false,
      tripped: false,
      tokens: burst,
      lastTick: clock(),
      runs: 0,
      acted: 0,
      lastError: null,
      errorAt: -Infinity,
    };
    rule.at = new Map(rule.topics.filter((topic) => topic.stream).map((topic) => [topic.key, topic.value]));
    for (const topic of rule.topics) topic.rules.add(rule);
    deleteRule(id); // after the new version has its keys: what both use stays subscribed
    rules.set(id, rule);
    schedule(rule);
  };

  const ruleOf = (id) => {
    const rule = rules.get(id);
    if (!rule) throw Object.assign(new Error(`no rule "${id}"`), { code: 'invalid' });
    return rule;
  };

  /** What a rule would write now, writing nothing: `values` replaces sources by name or address. */
  const evaluate = (id, values = {}) => {
    const { plan } = ruleOf(id);
    const now = plan.read(current);
    for (const s of plan.sources) {
      const address = s.path ? `${s.key}#${s.path}` : s.key;
      for (const k of [address, s.name]) if (Object.hasOwn(values ?? {}, k)) now[s.name] = values[k];
    }
    const writes = plan.writes(plan.results(now));
    return { met: plan.met(now), outputs: plan.targets.map((t, i) => ({ to: t.to, value: writes[i] })).filter((o) => o.value !== undefined) };
  };

  /** Write a rule's targets now, whatever its conditions say and also when it is disabled. */
  const run = (id) => {
    const rule = ruleOf(id);
    const result = evaluate(id);
    apply(rule, rule.plan.read(current), true);
    return result;
  };

  const status = () => ({
    topics: topics.size,
    outputs: outputs.size,
    rules: Object.fromEntries(
      [...rules.values()].map((r) => [
        r.id,
        { enabled: r.enabled, ready: Object.values(r.plan.read(current)).every((v) => v !== undefined), met: r.met, tripped: r.tripped, runs: r.runs, acted: r.acted, lastError: r.lastError },
      ]),
    ),
  });

  const close = () => {
    disposed = true;
    clearTimeout(flushHandle);
    clearImmediate(flushHandle);
    dirty.length = 0;
    for (const id of [...rules.keys()]) deleteRule(id);
  };

  return { setRule, deleteRule, evaluate, run, status, close };
}

// ── Studio backend (sdk/node/host.js) ─────────────────────────────────

export async function activate(ctx) {
  const { config = {} } = ctx;
  const errors = new Map(); // id → { message, kind }: records the engine does not hold
  const fail = (id, err, kind) => ctx.events.error('error', String(err?.message ?? err), { code: 'invalid', address: ruleKey(id), data: { rule: id, kind } });

  const transport = zenohTransport({ now: () => ctx.bus.now() });
  const offSession = ctx.onSession((session) => (session ? transport.attach(session) : transport.detach()));
  const engine = createLogicEngine(transport, { debounceMs: config.debounceMs, maxRunsPerSecond: config.maxRunsPerSecond, onError: (id, err) => fail(id, err, 'run') });

  const load = (id, record) => {
    errors.delete(id);
    if (record === undefined) return engine.deleteRule(id);
    if (isOldRule(record)) {
      engine.deleteRule(id);
      // A parameter link is generated, so it is generated again; an old function has to be built anew.
      const link = record.link ? linkRule(record.link.target, record.link.source, record.name) : null;
      if (link) return ctx.params.set(ruleKey(id), { ...link, enabled: record.enabled !== false }).catch((err) => fail(id, err, 'write'));
      errors.set(id, { message: TEXTS.oldFormat, kind: 'format' });
      return;
    }
    try {
      engine.setRule(id, record);
    } catch (err) {
      // A rule somebody is still building is disabled: unfinished, not an error.
      errors.set(id, { message: err.message, kind: record.enabled ? 'rule' : 'draft' });
      if (record.enabled) fail(id, err, 'rule');
    }
  };
  const offs = [
    transport.sub(`${RULE_PREFIX}*`, (record, key) => load(key.slice(RULE_PREFIX.length), record)),
    transport.serve('logic/@status', () => {
      const status = engine.status();
      for (const [id, e] of errors) status.rules[id] = { enabled: false, ready: false, met: false, tripped: false, runs: 0, acted: 0, lastError: e.message, errorKind: e.kind };
      return { ...status, now: ctx.bus.now() };
    }),
    transport.serve('logic/@eval/*', (values, key) => engine.evaluate(key.slice('logic/@eval/'.length), values)),
  ];

  const loaded = ({ id }) => {
    if (errors.has(id)) throw Object.assign(new Error(errors.get(id).message), { code: 'invalid' });
    return id;
  };
  await ctx.commands.registerAll({
    test: (arg) => ({ ok: true, ...engine.evaluate(loaded(arg)) }),
    run: (arg) => ({ ok: true, ...engine.run(loaded(arg)) }),
  });

  return () => {
    engine.close();
    for (const off of offs) off();
    offSession();
    transport.detach();
  };
}
