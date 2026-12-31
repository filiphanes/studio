/**
 * The Logic engine: rules (public/rule.js) evaluated whenever one of their sources changes, and the backend that feeds it
 * the records `logic/rule/<id>`.
 *
 * The engine works on a transport (transport.js in the studio, an in-memory one in the benchmark):
 *
 *   sub(key, (value, key) => void) => () => void          undefined on a delete
 *   get(key) => Promise<any>                              the value when a rule starts to read a key
 *   pub(key, { path, onError }) => (value) => void        writes a state key (or one field of it), publishes on a
 *                                                         stream (which does not come back through sub), or runs a
 *                                                         command with the value as its argument. One with release()
 *                                                         holds a field at the value: called when no enabled rule
 *                                                         writes it any longer
 *   flush?() => void                                      a batch is done: what it wrote can go out now
 *   serve?(key, fn) => () => void                         answers a get on a stream a rule publishes
 *   now?() => ms
 *
 * A rule that holds (`hold: true`) writes nothing: while its conditions are met it is a playback (`playback/logic/<rule>`,
 * docs/MESH.md "Held values"), and the owners of its targets work out the values from its sources themselves.
 *
 * What arrives together is one batch: every rule with a source that changed runs once when it is taken in, and a rule
 * fed by another's target runs in the same batch. A rule that runs more than `maxRunsPerSecond` times a second is
 * stopped as a loop until it is edited.
 *
 * A stored value is a state: only its newest value matters. A message on a stream may be a button, so a rule that acts
 * once looks at every message in turn: the same value again is another message, and a press is seen although its
 * release came in the same batch. A rule that follows takes the newest value of either.
 *
 * At a fader's rate the processor sleeps between two changes, and every step costs several times what it does in a busy
 * loop. So a rule keeps its sources' values, a change puts the new one in place, and a batch goes out in the event-loop
 * turn its cause came in.
 */
import { createRequire } from 'node:module';
import { compileRule, GIVEN, isOldRule, ruleProblems, valueIn } from '@studio/rule';
import { fail } from '@studio/codes';
import { isStateKey } from '@studio/keyexpr';
import { same as sameRecord } from '@studio/util';
import { linkRule, ruleKey, RULE_PREFIX } from '@studio/link-rule';
import { cleanupEntries, cleanupTarget, isGone, matchTemplate, watchPatternOf } from './cleanup.js';
import { READ_AGAIN_MS, zenohTransport } from './transport.js';

const TEXTS = createRequire(import.meta.url)('./locales/en.json');
/** A rule's problems as one English text, for the status, the events and a refused command. */
const problemText = (problems) => problems.map((p) => `${p.field}: ${(TEXTS[p.key] ?? p.key).replace(/\{(\w+)\}/g, (_, k) => p.params[k] ?? '')}`).join('; ');

/** Whether two JSON values are equal, whatever the order of their fields. */
const same = (a, b) => {
  if (a === b) return true;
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

/** What a rule holds while its conditions are met. */
const playbackOf = ({ name, fadeIn = 0, fadeOut = fadeIn, in: sources, then }) => ({ name, band: 'auto', fadeIn, fadeOut, ...(sources && { in: sources }), then });

/** `hold(id, playback)`: what a rule holds from now on, null when nothing. */
export function createLogicEngine(transport, { debounceMs = 0, maxRunsPerSecond = 200, hold: keep = () => {}, onError = (id, err) => console.warn(`[logic:${id}]`, err?.message ?? err) } = {}) {
  const clock = transport.now ?? (() => performance.now());
  const delay = Math.max(0, Math.floor(Number(debounceMs) || 0));
  const burst = Math.max(1, Math.floor(Number(maxRunsPerSecond) || 200));

  const topics = new Map(); // key → { key, stream, value (undefined: none), hydrated, readers, unsub }
  const outputs = new Map(); // target address → { target, value, written, rule (the last writer), refs, holders (its enabled rules), put, unserve }
  const rules = new Map(); // id → rule
  const due = [];
  let scheduled = false; // a batch is waiting or running
  let timer = null; // it waits this long (debounceMs)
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
  const isListening = (rule) => rule.enabled && !rule.tripped && !disposed && (rule.hydrated ||= rule.readers.every((r) => r.topic.hydrated));
  const schedule = (rule) => {
    if (rule.queued || !isListening(rule)) return;
    rule.queued = true;
    due.push(rule);
    if (scheduled) return;
    scheduled = true;
    // A microtask runs when everything that was read with this change has been taken in.
    if (delay) timer = setTimeout(flush, delay);
    else queueMicrotask(flush);
  };

  function flush() {
    if (disposed) return;
    const now = clock();
    // A rule's writes add the rules they feed to the same batch.
    for (let i = 0; i < due.length; i++) {
      const rule = due[i];
      rule.queued = false;
      if (rules.get(rule.id) !== rule) continue;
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
    due.length = 0;
    scheduled = false;
    transport.flush?.();
  }

  // ── one rule ────────────────────────────────────────────────────────
  const current = (key) => topics.get(key)?.value;

  /**
   * Whether a rule has seen where its sources stand. A stored key without a value has not said yet, so its first value
   * is no change; a stream's first message is one. A rule that follows only has to look.
   */
  const isPrimed = ({ plan }) => !plan.once || plan.sources.every((s) => s.hasDefault || s.kind === 'bus' || current(s.key) !== undefined);

  function step(rule) {
    const { plan, values } = rule;
    // The first look only says where things stand: starting, or editing a rule, never fires it. A message that came
    // before it waits for the next step.
    const message = rule.looked ? rule.messages.shift() : undefined;
    rule.looked = true;
    if (message) fill(message.reader, message.value);
    const met = plan.met(values);
    const began = met && !rule.met;
    rule.met = met;
    if (plan.hold) {
      if (met === rule.holds) return;
      rule.holds = met;
      if (met) rule.acted++;
      return keep(rule.id, met ? rule.playback : null);
    }
    const counts = message !== undefined || rule.primed;
    rule.primed ||= isPrimed(rule);
    if (!plan.once) {
      if (met) apply(rule, values, began);
    } else if (counts && (plan.conditional ? began : true)) apply(rule, values, true);
  }

  /** Write a rule's targets; `all`: also the values that did not change (an operator may have moved the target since). */
  function apply(rule, values, all) {
    const writes = rule.plan.writes(values); // all of them first: a target may be one of the rule's own sources
    let acted = false;
    for (let i = 0; i < writes.length; i++) {
      const out = rule.outputs[i];
      const value = writes[i];
      if (value === undefined || (!all && out.written && same(out.value, value))) continue;
      write(out, value, rule);
      acted = true;
    }
    if (acted) rule.acted++;
  }

  function write(out, value, rule) {
    if (out.put.release && !out.holders) return; // run by hand while it is off: nothing would give the field back
    out.value = value;
    out.written = true;
    out.rule = rule;
    // The rules this target feeds see it at once, not after the round trip. A field is merged by the key's owner,
    // and a command has no value: those come back as the change they cause.
    const topic = out.target.kind === 'command' || out.target.path ? undefined : topics.get(out.target.key);
    if (topic) take(topic, value);
    out.put(value);
  }

  // ── sources and targets, shared by the rules ────────────────────────
  /** Put a key's value in place for one rule: whether any source it reads there changed. */
  const fill = ({ rule: { plan, values }, sources }, value) => {
    let changed = false;
    for (let i = 0; i < sources.length; i++) {
      const at = sources[i];
      const next = valueIn(plan.sources[at], value);
      if (same(values[at], next)) continue;
      values[at] = next;
      changed = true;
    }
    return changed;
  };

  /** A key's new value; `message`: it came on a stream (not read when a rule started, and not a deletion). */
  const take = (topic, value, message = topic.stream && value !== undefined) => {
    topic.hydrated = true;
    topic.value = value;
    const { readers } = topic;
    for (let i = 0; i < readers.length; i++) {
      const reader = readers[i];
      const { rule } = reader;
      if (message && rule.plan.once && isListening(rule)) {
        rule.messages.push({ reader, value });
        schedule(rule);
      } else if (fill(reader, value) || !rule.primed) schedule(rule);
    }
  };

  const acquireTopic = (key) => {
    let topic = topics.get(key);
    if (topic) return topic;
    topic = { key, stream: !isStateKey(key), value: undefined, hydrated: false, readers: [], unsub: null };
    topics.set(key, topic);
    const mine = () => !disposed && topics.get(key) === topic;
    topic.unsub = transport.sub(key, (value) => mine() && take(topic, value));
    const read = () => {
      if (!mine() || topic.hydrated) return;
      Promise.resolve(transport.get(key)).then(
        (value) => mine() && !topic.hydrated && take(topic, value, false),
        () => setTimeout(read, READ_AGAIN_MS), // not read is not "no value": the rule waits
      );
    };
    read();
    return topic;
  };

  const acquireOutput = (target) => {
    let out = outputs.get(target.to);
    if (out) {
      out.refs++;
      return out;
    }
    out = { target, value: undefined, written: false, rule: null, refs: 1, holders: 0, put: null, unserve: null };
    out.put = transport.pub(target.key, { path: target.path, onError: (err) => out.rule && reportError(out.rule, err) });
    if (target.kind === 'bus') out.unserve = transport.serve?.(target.key, () => out.value);
    outputs.set(target.to, out);
    return out;
  };

  /** An enabled rule writes a target, or (`by` -1) no longer does. The last one gives a followed field back. */
  const hold = (out, by) => {
    out.holders += by;
    if (out.holders || disposed || !out.put.release) return;
    out.value = undefined;
    out.written = false;
    out.put.release();
  };

  const deleteRule = (id, { by = null } = {}) => {
    if (!disposed && !(by?.enabled && by.plan.hold)) keep(id, null); // a new version that holds takes over from this one
    const rule = rules.get(id);
    if (!rule) return;
    rules.delete(id);
    if (rule.enabled) for (const out of rule.outputs) hold(out, -1);
    for (const { topic } of rule.readers) {
      topic.readers = topic.readers.filter((r) => r.rule !== rule);
      if (topic.readers.length) continue;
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
      values: plan.sources.map((s) => s.def), // each source's value for this rule: a stream's is that of the message it is at
      readers: [], // { rule, topic, sources }: the keys it reads, and which of its sources (by position) are in each
      outputs: plan.hold ? [] : plan.targets.map(acquireOutput),
      playback: plan.hold ? playbackOf(record) : null,
      holds: null,
      messages: [], // the stream messages a rule that acts once has still to look at: { reader, value }
      hydrated: false,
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
    for (const key of new Set(plan.sources.map((s) => s.key))) {
      const topic = acquireTopic(key);
      const reader = { rule, topic, sources: plan.sources.flatMap((s, i) => (s.key === key ? [i] : [])) };
      rule.readers.push(reader);
      topic.readers.push(reader);
      fill(reader, topic.value);
    }
    if (rule.enabled) for (const out of rule.outputs) hold(out, 1);
    deleteRule(id, { by: rule }); // after the new version has its keys: what both use stays subscribed
    rules.set(id, rule);
    schedule(rule);
  };

  const ruleOf = (id) => {
    const rule = rules.get(id);
    if (!rule) throw fail('not-found', `no rule "${id}"`);
    return rule;
  };

  /** What a rule would write now, writing nothing: `given` replaces sources by name or address, and says `under` and `t` of one that holds. */
  const evaluate = (id, given) => {
    const { plan } = ruleOf(id);
    const values = plan.read(current);
    plan.sources.forEach((s, i) => {
      for (const k of [s.path ? `${s.key}#${s.path}` : s.key, s.name]) if (Object.hasOwn(given ?? {}, k)) values[i] = given[k];
    });
    const writes = plan.hold ? plan.results(values, () => GIVEN.map((name) => given?.[name])) : plan.writes(values);
    return { met: plan.met(values), outputs: plan.targets.map((t, i) => ({ to: t.to, value: writes[i] })).filter((o) => o.value !== undefined) };
  };

  /** Write a rule's targets now, whatever its conditions say and also when it is disabled. */
  const run = (id) => {
    const rule = ruleOf(id);
    if (rule.plan.hold) throw fail('unsupported', `${id} holds its targets while its conditions are met: there is nothing to run`);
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
        { enabled: r.enabled, ready: r.values.every((v) => v !== undefined), met: r.met, tripped: r.tripped, runs: r.runs, acted: r.acted, lastError: r.lastError },
      ]),
    ),
  });

  const close = () => {
    disposed = true;
    clearTimeout(timer);
    due.length = 0;
    for (const id of [...rules.keys()]) deleteRule(id);
  };

  return { setRule, deleteRule, evaluate, run, status, close };
}

// ── Studio backend (sdk/node/host.js) ─────────────────────────────────

/** How long a record that a link needs may take to appear before the link goes (ms). */
const LATE_MS = 2000;

export async function activate(ctx) {
  const { config = {} } = ctx;
  const errors = new Map(); // id → { message, kind }: records the engine does not hold
  const report = (id, err, kind) => ctx.events.error('error', String(err?.message ?? err), { code: 'invalid', address: ruleKey(id), data: { rule: id, kind } });

  const transport = zenohTransport({ now: () => ctx.bus.now() });
  const offSession = ctx.onSession((session) => (session ? transport.attach(session) : transport.detach()));
  await ctx.params.start(); // the playbacks that were started before
  /** What is held already goes on as it is: a restart of this backend is not heard or seen. */
  const hold = (id, playback) => {
    const { startedAt, releasedAt, ...now } = ctx.playbacks.get(id) ?? {};
    const holds = startedAt !== undefined && releasedAt == null;
    if (playback ? holds && sameRecord(now, playback) : !holds) return;
    (playback ? ctx.playbacks.start(id, playback) : ctx.playbacks.release(id)).catch((err) => report(id, err, 'write'));
  };
  const engine = createLogicEngine(transport, { debounceMs: config.debounceMs, maxRunsPerSecond: config.maxRunsPerSecond, hold, onError: (id, err) => report(id, err, 'run') });

  // ── logic.cleanup: prune generated parameter links whose record is gone ──
  const cleanups = new Map(); // `${extension}.${id}` → { spec, off }
  const knownRules = new Map(); // rule id → record last loaded
  const deleted = new Set(); // the records whose deletion was seen
  let pruning = Promise.resolve();
  let closed = false;
  /** The generated links whose record is gone: [{ id, rule, key }]. */
  const orphans = async () => {
    const out = [];
    for (const [id, rule] of [...knownRules]) {
      for (const { spec } of [...cleanups.values()]) {
        const key = cleanupTarget(spec, rule)?.key;
        if (!key || !(await isGone(ctx.kv.fetch, key, ruleKey(id)))) continue;
        out.push({ id, rule, key });
        break;
      }
    }
    return out;
  };
  /**
   * Deletes the links whose record has gone, as a `logic.cleanup` contribution declares. At once after a deletion: the next record
   * may get the same number. One that was never seen here may only be late (rules and records reach a new agent one by one): it is
   * looked for again a moment later.
   */
  const pruneOrphans = () => {
    pruning = pruning
      .then(async () => {
        let found = await orphans();
        if (found.some(({ key }) => !deleted.has(key))) {
          for (const link of found.filter(({ key }) => deleted.has(key))) await prune(link);
          await new Promise((resolve) => setTimeout(resolve, LATE_MS));
          const before = new Map(found.map(({ id, rule }) => [id, rule]));
          found = (await orphans()).filter(({ id, rule }) => before.get(id) === rule);
        }
        for (const link of found) await prune(link);
      })
      .catch((err) => ctx.warn?.(`logic.cleanup: ${err.message ?? err}`));
  };
  const prune = async ({ id, rule }) => {
    if (closed || knownRules.get(id) !== rule) return; // changed meanwhile
    knownRules.delete(id);
    await ctx.params.delete(ruleKey(id)).catch((err) => report(id, err, 'write'));
  };
  const setCleanups = (extension, specs) => {
    for (const [key, entry] of [...cleanups]) {
      if (entry.spec.extension !== extension) continue;
      entry.off?.();
      cleanups.delete(key);
    }
    for (const spec of specs) {
      let off = null;
      try {
        off = ctx.kv.watch(watchPatternOf(spec.object), (key, value, meta) => {
          if (!matchTemplate(spec.object, key)) return;
          if (value !== undefined) return void deleted.delete(key);
          if (meta?.revision) deleted.add(key); // else it is only missing since the storage was read again
          pruneOrphans();
        });
      } catch (err) {
        ctx.warn?.(`logic.cleanup ${extension}.${spec.id}: ${err.message ?? err}`);
      }
      cleanups.set(`${extension}.${spec.id}`, { spec, off });
    }
    if (specs.length) pruneOrphans();
  };
  const catalogWatch = ctx.kv.watch('catalog/*', (key, rec) => {
    const extension = key.slice('catalog/'.length);
    setCleanups(extension, cleanupEntries(rec?.manifest, extension));
  });

  const load = (id, record) => {
    errors.delete(id);
    if (record === undefined) {
      knownRules.delete(id);
      return engine.deleteRule(id);
    }
    knownRules.set(id, record);
    if (cleanups.size && record.link) pruneOrphans();
    if (isOldRule(record)) {
      engine.deleteRule(id);
      // A parameter link is generated, so it is generated again; an old function has to be built anew.
      const link = record.link ? linkRule(record.link.target, record.link.source, record.name) : null;
      if (link) return ctx.params.set(ruleKey(id), { ...link, enabled: record.enabled !== false }).catch((err) => report(id, err, 'write'));
      errors.set(id, { message: TEXTS.oldFormat, kind: 'format' });
      return;
    }
    try {
      engine.setRule(id, record);
    } catch (err) {
      // A rule somebody is still building is disabled: unfinished, not an error.
      errors.set(id, { message: err.message, kind: record.enabled ? 'rule' : 'draft' });
      if (record.enabled) report(id, err, 'rule');
    }
  };
  // A rule deleted or switched off while this backend was down holds nothing any more.
  for (const [id] of ctx.playbacks.entries()) {
    const rule = ctx.params.get(ruleKey(id));
    if (!rule?.enabled || !rule.hold) hold(id, null);
  }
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
    if (errors.has(id)) throw fail('invalid', errors.get(id).message);
    return id;
  };
  await ctx.commands.registerAll({
    test: (arg) => ({ ok: true, ...engine.evaluate(loaded(arg)) }),
    run: (arg) => ({ ok: true, ...engine.run(loaded(arg)) }),
  });

  return () => {
    closed = true;
    engine.close();
    for (const off of offs) off();
    for (const { off } of cleanups.values()) off?.();
    cleanups.clear();
    catalogWatch?.();
    offSession();
    transport.detach();
    transport.close();
  };
}
