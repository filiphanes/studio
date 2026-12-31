/**
 * Undo and redo of what was edited on this page: the records people prepare (cues, fixtures, inputs, rules, layouts), never what is
 * being operated. A take, a fader or BLANK is no edit, and taking one back would be another take. The manifest tells them apart: a
 * property with `"undo": true` is an edit (docs/extensions.md "Undo").
 *
 *   const undo = createUndo({ kv, about, parts, restorable, gesture });   kv.observer = undo.observe;
 *   await undo.undo()   await undo.redo()   → what was done, or null when there is nothing to do:
 *                         { changes: [{ key, value }], clash, error, retry }
 *   undo.next(back)     the step that undo (true) or redo (false) would take: [{ key, value }], or null
 *   undo.created(key)   a record that a backend made because the operator asked it to
 *   undo.did({ title, send })   something that is no record: a song saved, a file deleted. send() takes it back, and resolves to
 *                       the `{ title, send }` that does it again, or null
 *   undo.hold(fn)       fn(key) true: steps with that key are passed over for now (a locked layout)
 *   undo.flush(fn)      fn() runs before a step is taken back: saves what is still waiting to be saved
 *   undo.onChange(fn)   the steps changed
 *
 * Every put and delete of the page goes through `observe`, which notes the value before and after it (after: as the owner applied
 * it). All that one gesture writes is one step, and so is a field being typed in or a fader being dragged.
 *
 * Several people edit one show, so a step never puts a whole record back over what somebody else did since. It takes back the
 * fields it changed, and of those only the ones that still have the value it gave them (`turned`); the others stay, and are
 * reported as a `clash`. There is no compare-and-set, so two stations that do this in the same instant can still cross.
 *
 * An owner deletes more than it was asked to: a channel takes its parameters along, a list its cues. What is below the
 * deleted key (`parts`), and what the caller names with `along` (a pattern, or `{ keys, where }`: those of it with these fields, or
 * that `where(value)` accepts), is
 * therefore kept with the step and written again after the record is back, in the order in which it was written, which is the
 * order the owner once accepted. And a record is not deleted when any of that was written since the step: a channel that went on
 * air, a list that somebody else put cues into (a `clash`). Nor is one that was made here and named by another record since
 * (`users`): an input that somebody put on a layer.
 *
 * The history is the page's own and ends with it. This module has no DOM: public/panel-ctx.js wires it.
 */
import { ownerOf } from './keyexpr.js';
import { newerRevision } from './revision.js';
import { clone, isObj, mergePatch, patchOf, same } from './util.js';

const STEPS = 100;
/** Writes further apart than this are not one step, unless the pointer is still down (ms). */
const PAUSE = 1000;
/** For this long what this page wrote counts as newer than a cache or a storage that does not have it yet (ms). */
const ECHO = 1000;

const NONE = Object.freeze({ value: undefined, revision: null });

/** Two records alike in every field but those left out (`null` in `fields`), each compared its own way where it has one. */
function sameRecord(a, b, fields = {}) {
  if (!isObj(a) || !isObj(b)) return same(a, b);
  for (const name of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (fields[name] !== null && !(fields[name]?.same ?? same)(a[name], b[name])) return false;
  }
  return true;
}

function turnFields(now, from, to, fields = {}) {
  const value = { ...now };
  let did = false;
  let clash = false;
  for (const name of new Set([...Object.keys(from), ...Object.keys(to)])) {
    const how = fields[name];
    if (how === null) continue;
    const eq = how?.same ?? same;
    const [n, f, t] = [now[name], from[name], to[name]];
    if (eq(f, t) || eq(n, t)) continue;
    let next;
    if (eq(n, f)) next = how?.back ? how.back(t, n, f) : t;
    else if (!how && isObj(n) && isObj(f) && isObj(t)) {
      const inner = turnFields(n, f, t);
      clash ||= inner.clash;
      if (!inner.did) continue;
      next = inner.value;
    } else {
      clash = true;
      continue;
    }
    if (next === undefined) delete value[name];
    else value[name] = next;
    did = true;
  }
  return { did, clash, value };
}

/**
 * What becomes of a key that holds `now` when the change `from` → `to` is made on it: `{ did, clash, value }`. Records field by
 * field: one that has the value `to` already is done, one that no longer has the value `from` was changed by somebody else and
 * stays (`clash`). `fields` names those that need more: `null` is no part of the change (a time stamp), `{ same, back(to, now, from) }`
 * compares and restores its own way.
 */
export function turned(now, from, to, fields) {
  if (isObj(now) && isObj(from) && isObj(to)) return turnFields(now, from, to, fields);
  if (sameRecord(now, to, fields)) return { did: false, clash: false, value: now };
  if (!sameRecord(now, from, fields)) return { did: false, clash: true, value: now };
  return { did: true, clash: false, value: to };
}

/** A write that never got an answer may work later; one that was refused will be refused again. */
const unanswered = (err) => (!err?.code && !err?.status) || err.code === 'offline' || err.code === 'timeout';
/** What a backend or the file storage (an HTTP status) says when it is no longer as the step left it. */
const OVERTAKEN = new Set(['exists', 'not-found', 'busy', 404, 409, 412]);

/**
 * @param {{
 *   kv: import('./kv.js').Kv,
 *   about: (key: string) => null | { fields?: object, stamp?: (value: any) => any },
 *   parts?: (key: string) => string[],
 *   restorable?: (key: string) => boolean,
 *   users?: (key: string) => Promise<{ key: string, revision: string }[]>,
 *   gesture?: () => { id: number, held: boolean },
 *   now?: () => number,
 * }} opts  about: null for a key that is no edit, else how its record is compared (`turned`) and stamped · parts: the patterns of
 *   the keys that go with a deleted one · restorable: whether a client may write such a key · users: the records that name this
 *   one · gesture: the operator's last one
 */
export function createUndo({ kv, about, parts = () => [], restorable = () => true, users = async () => [], gesture = () => ({ id: 0, held: false }), now = () => performance.now() }) {
  const done = [];
  const undone = [];
  const own = new Map(); // key → { after: promise of { value, revision }, guess, settled?, at? }: this page's last write of it
  const holds = new Set();
  const flushes = new Set();
  const listeners = new Set();
  let open = null; // the step that the next write may still belong to
  let edits = 0;
  let queue = Promise.resolve();

  const changed = () => {
    for (const fn of [...listeners]) fn();
  };

  // ── what a key holds ──

  /** What was read, or this page's own write when that is newer and its echo is still on the way. */
  const newest = (key, stored) => {
    const mine = own.get(key);
    if (!mine?.settled || now() - mine.at > ECHO) return stored;
    return !stored.revision || !mine.settled.revision || newerRevision(mine.settled.revision, stored.revision) ? mine.settled : stored;
  };

  /**
   * What a key has before a write: `{ state, guess }`. A watched key's is known at once, else `state` is a promise. `guess` is
   * `{ value }` when it is known, or expected while an earlier write is on its way. The value is a copy: whoever holds the record
   * may go on changing it.
   */
  function stateOf(key) {
    const mine = own.get(key);
    if (mine && !mine.settled) return { state: mine.after.catch(() => read(key)), guess: mine.guess };
    if (!kv.watched(key)) return { state: read(key), guess: null };
    const { value, revision } = newest(key, kv.entry(key) ?? NONE);
    const state = { value: clone(value), revision };
    return { state, guess: state };
  }
  const read = async (key) => newest(key, (await kv.fetchEntry(key)) ?? NONE);

  async function current(key) {
    await own.get(key)?.after.catch(() => {});
    return read(key);
  }

  /** Notes a write of this page; resolves with what the key holds after it (as its owner says, else `want()`), rejects when it was refused. */
  function wrote(key, sent, { deleted, want, guess }) {
    const entry = { guess };
    entry.after = sent.then(async (reply) => {
      const value = deleted ? undefined : reply && 'value' in reply ? reply.value : await want();
      entry.settled = { value: clone(value), revision: reply?.revision ?? null };
      entry.at = now();
      return entry.settled;
    });
    entry.after.catch(() => own.get(key) === entry && own.delete(key));
    if (own.size > 500) for (const [k, e] of own) if (e.settled && now() - e.at > ECHO) own.delete(k);
    own.set(key, entry);
    return entry.after;
  }

  /**
   * What an owner deletes along with a key, oldest write first: [{ key, value, revision }]. Asked for before the delete is sent.
   * When the hub does not answer it is what the cache has, or with `sure` a rejection.
   */
  function partsOf(key, along = [], sure = false) {
    const named = [...parts(key), ...along].map((p) => (typeof p === 'string' ? { keys: p } : p));
    if (!named.length) return null;
    const read = named.map(async ({ keys, where = {} }) => {
      const all = new Map(kv.entries(keys).filter((e) => kv.watched(e.key)).map((e) => [e.key, { value: clone(e.value), revision: e.revision }]));
      const stored = kv.fetchEntries(keys);
      for (const [k, e] of await (sure ? stored : stored.catch(() => []))) all.set(k, e);
      const goes = typeof where === 'function' ? where : (v) => Object.entries(where).every(([field, value]) => same(v?.[field], value));
      return [...all].filter(([, e]) => goes(e.value));
    });
    return Promise.all(read).then((found) =>
      [...new Map(found.flat())]
        .filter(([k, e]) => k !== key && e.value !== undefined && restorable(k))
        .sort(([, a], [, b]) => (newerRevision(a.revision, b.revision) ? 1 : newerRevision(b.revision, a.revision) ? -1 : 0))
        .map(([k, e]) => ({ key: k, value: e.value, revision: e.revision })),
    );
  }

  // ── what was edited ──

  /** The step a write belongs to: the last one while the same gesture, or the same field, goes on; else a new one. */
  function stepFor(key, fields) {
    const { id, held } = gesture();
    const soon = open && now() - open.at < PAUSE;
    const sameField = () => open.changes.size === 1 && open.changes.has(key) && (!fields || !open.fields || open.fields === fields);
    const goesOn = open && (open.gesture === id ? held || soon : soon && sameField());
    if (!goesOn) {
      open = { changes: new Map(), gesture: id, writes: new Set(), count: 0 };
      done.push(open);
      if (done.length > STEPS) done.shift();
    }
    open.gesture = id;
    open.fields = fields;
    open.at = now();
    return open;
  }

  const real = (key, c) => !c.lost && !sameRecord(c.was, c.is, about(key)?.fields);

  /** Every write of the step is answered: fills in what each key had and has, and drops what turned out to be no change. */
  async function settle(step) {
    let list;
    let count;
    let values;
    do {
      while (step.writes.size) await Promise.allSettled([...step.writes]);
      count = step.count;
      list = [...step.changes.values()].filter((c) => c.before);
      values = await Promise.all(list.map((c) => Promise.all([c.before, c.after, c.kept]).catch(() => null)));
    } while (step.count !== count); // written to meanwhile
    list.forEach((c, i) => {
      if (!c.before) return; // settled by another caller
      const [was, is, kept] = values[i] ?? [NONE, NONE, null];
      // Read only after the write it should have come before: what the key had is not known.
      const lost = was !== is && !!was.revision && !!is.revision && !newerRevision(is.revision, was.revision);
      Object.assign(c, { was: was.value, is: is.value, rev: is.revision, kept, lost, before: null, after: null });
    });
    for (const [key, c] of [...step.changes]) if (!c.before && !real(key, c)) step.changes.delete(key);
  }

  const drop = (list, step) => {
    const i = list.indexOf(step);
    if (i >= 0) list.splice(i, 1);
    return i;
  };

  function observe(key, value, opts, send) {
    const what = about(key);
    if (!what) return send();
    const asked = clone(value);
    // A key that could be created was not there. Reading it would race with the write, and one read too late loses the step.
    const { state, guess } = opts.create ? { state: NONE, guess: NONE } : stateOf(key);
    if (state instanceof Promise) state.catch(() => {});
    const kept = asked === undefined ? partsOf(key, opts.along) : null; // read before the delete is on its way
    const sent = send();
    const next = asked === undefined ? undefined : opts.merge ? guess && mergePatch(guess.value, asked) : asked;
    const after = wrote(key, sent, {
      deleted: asked === undefined,
      want: async () => (opts.merge ? mergePatch((await state).value, asked) : asked),
      guess: opts.merge && !guess ? null : { value: next },
    });
    // A layout is saved for every tab that is looked at: what changes nothing that counts is no step, and ends no redo.
    if (guess === state && sameRecord(guess.value, next, what.fields)) return sent;

    // Which fields of the record change, or null while that is not known.
    const step = stepFor(key, isObj(guess?.value) && isObj(next) ? Object.keys(patchOf(guess.value, next) ?? {}).sort().join() : null);
    step.count++;
    edits++;
    undone.length = 0;
    let c = step.changes.get(key);
    if (!c) step.changes.set(key, (c = { before: state, after: state }));
    if (!c.before) Object.assign(c, { before: { value: c.was, revision: null }, after: { value: c.is, revision: c.rev } }); // settled already, and written again
    const last = c.after;
    c.after = after.catch(() => last); // refused: it is as it was
    c.shown = next ?? asked ?? guess?.value ?? c.shown;
    if (kept) c.kept = kept;
    if (opts.along) c.along = opts.along;
    step.writes.add(after);
    const answered = () => {
      step.writes.delete(after);
      step.at = now();
      if (step.writes.size) return;
      settle(step).then(() => {
        if (step.changes.size || step.writes.size || !done.includes(step)) return;
        drop(done, step);
        if (open === step) open = null;
        changed();
      });
    };
    after.then(answered, answered);
    changed();
    return sent;
  }

  async function created(key) {
    if (!about(key)) return;
    const e = await kv.fetchEntry(key);
    if (!e) return;
    open = null;
    done.push({ changes: new Map([[key, { was: undefined, is: e.value, rev: e.revision, shown: e.value }]]), writes: new Set() });
    edits++;
    undone.length = 0;
    changed();
  }

  function did(action) {
    open = null;
    done.push({ changes: new Map(), writes: new Set(), action });
    if (done.length > STEPS) done.shift();
    edits++;
    undone.length = 0;
    changed();
  }

  // ── undo and redo ──

  /** Sends what takes an action back (or does it again); `next`: the action that reverses this one. */
  async function act({ title, send }) {
    const out = { changes: [{ title }], clash: false, error: null, retry: false };
    try {
      return { ...out, next: await send() };
    } catch (err) {
      if (OVERTAKEN.has(err.code) || OVERTAKEN.has(err.status)) return { ...out, clash: true };
      return { ...out, error: err, retry: unanswered(err) };
    }
  }

  const top = (list) => list.findLast((step) => ![...step.changes.keys()].some((key) => [...holds].some((fn) => fn(key)))) ?? null;

  /** Writes `value` over what the key holds, as little of it as it can; `undefined` deletes. */
  function write(key, now, value, what) {
    if (value === undefined) return kv.delete(key, { undo: false });
    if (now === undefined) return kv.put(key, what.stamp?.(value) ?? value, { undo: false, create: ownerOf(key) != null });
    if (ownerOf(key) != null && isObj(now) && isObj(value)) {
      const patch = patchOf(now, value);
      if (patch && same(mergePatch(now, patch), value)) return kv.put(key, patch, { undo: false, merge: true });
    }
    return kv.put(key, what.stamp?.(value) ?? value, { undo: false });
  }

  /** Makes a step's changes, the last first when they are taken back. */
  async function apply(step, back) {
    const list = [...step.changes].map(([key, c]) => ({ key, ...c }));
    if (back) list.reverse();
    const out = { changes: [], clash: false, error: null, retry: false };
    const fail = (err) => (out.error ??= err);
    let states;
    let below; // of the keys that this deletes
    let named; // the records that name what this step had made
    try {
      [states, below, named] = await Promise.all([
        Promise.all(list.map((c) => current(c.key))),
        Promise.all(list.map((c) => ((back ? c.was : c.is) === undefined ? partsOf(c.key, c.along, true) : null))),
        Promise.all(list.map((c) => (back && c.was === undefined ? users(c.key) : []))),
      ]);
    } catch (err) {
      return { ...out, error: err, retry: unanswered(err) };
    }
    const turns = list.map((c, i) => {
      const what = about(c.key);
      const [from, to] = back ? [c.is, c.was] : [c.was, c.is];
      return what && { what, had: states[i].value, ...turned(states[i].value, from, to, what.fields) }; // null: its extension is gone
    });
    const stays = new Set(list.filter((_, i) => !turns[i] || turns[i].value !== undefined).map((c) => c.key));
    const made = new Set();
    const waiting = [];
    for (const [i, c] of list.entries()) {
      if (!turns[i]) continue;
      const { what, had, did, clash, value } = turns[i];
      // It would take along what somebody has written since, or what this step itself leaves.
      const since = (e) => newerRevision(e.revision, c.rev);
      const inUse = () => below[i]?.some((e) => (step.changes.has(e.key) ? stays.has(e.key) : since(e))) || named[i].some((e) => !step.changes.has(e.key) && since(e));
      const used = did && value === undefined && inUse();
      out.clash ||= clash || used;
      if (!did || used) continue;
      const answer = wrote(c.key, write(c.key, had, value, what), { deleted: value === undefined, want: () => value, guess: { value } }).then(({ revision }) => {
        if (value === undefined) c.kept = below[i];
        c.rev = revision;
        c.again = had === undefined;
        made.add(c);
      }, fail);
      waiting.push(answer);
      // One owner takes its requests in the order they come. A channel has to be up before anything of it is written.
      if (c.key.startsWith('channel/')) await answer;
    }
    await Promise.all(waiting);
    for (const c of list) {
      if (!made.has(c) || !c.again) continue;
      const again = (c.kept ?? []).filter((e) => !step.changes.has(e.key)).map((e) => kv.put(e.key, e.value, { undo: false }).catch(fail));
      for (const reply of await Promise.all(again)) if (newerRevision(reply?.revision, c.rev)) c.rev = reply.revision;
    }
    out.changes = list.filter((c) => made.has(c));
    if (back) out.changes.reverse();
    out.retry = !!out.error && !out.changes.length && unanswered(out.error);
    return out;
  }

  async function take(back) {
    for (const fn of [...flushes]) fn();
    open = null;
    const [from, to] = back ? [done, undone] : [undone, done];
    for (;;) {
      const step = top(from);
      if (!step) return null;
      await settle(step);
      const at = drop(from, step);
      if (at < 0) continue; // an edit made meanwhile ended the redo
      const since = edits;
      if (step.action) {
        const { next, ...result } = await act(step.action);
        if (result.retry) from.splice(at, 0, step);
        else if (next && (back ? edits === since : true)) to.push({ changes: new Map(), writes: new Set(), action: next });
        changed();
        return result;
      }
      const { changes, ...result } = step.changes.size ? await apply(step, back) : { changes: [] };
      if (result.retry) from.splice(at, 0, step);
      else if (changes.length && (back ? edits === since : true)) {
        to.push({ changes: new Map(changes.map(({ key, was, is, rev, shown, kept, along }) => [key, { was, is, rev, shown, kept, along }])), writes: new Set() });
      }
      changed();
      // Everything was as the step would leave it (another Undo button did it): the next press means the one before.
      if (!changes.length && !result.clash && !result.error) continue;
      return { ...result, changes: shownOf(changes.length ? { changes: new Map(changes.map((c) => [c.key, c])) } : step) };
    }
  }

  const shownOf = (step) => step.action ? [{ title: step.action.title }] : [...step.changes].map(([key, c]) => ({ key, value: c.is ?? c.shown ?? c.was }));
  const queued = (back) => {
    const turn = queue.then(() => take(back));
    queue = turn.catch(() => {});
    return turn;
  };
  const listen = (set) => (fn) => (set.add(fn), () => set.delete(fn));

  return {
    observe,
    created,
    did,
    undo: () => queued(true),
    redo: () => queued(false),
    next: (back) => {
      const step = top(back ? done : undone);
      return step && shownOf(step);
    },
    hold: listen(holds),
    flush: listen(flushes),
    onChange: listen(listeners),
  };
}
