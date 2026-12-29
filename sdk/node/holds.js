/**
 * Held values on the owner's side (docs/MESH.md "Held values"; public/playback.js has the records and the arithmetic). The
 * parameter pipeline (params.js) has one of these: it follows the playbacks of the whole show, and gives this extension's
 * keys the value they add up to, through the same handlers as a set request.
 *
 * - A key moves in steps, STEP_MS apart and in its lane's turn, so a slow device gets fewer of them and a set request comes
 *   in between. At the end of a fade it has the exact value.
 * - `held/<key>` is written before the key itself, so what was under a held value is known after a crash too.
 * - What the owner writes itself is a report: of what was just sent (a desk that repeats a step of a fade), or of somebody's
 *   hand on the device or a change of the extension's own. The latter ends the hold on that key; nothing is sent back. An owner
 *   that writes reports later than they come says so at once (`heard`): the next step would come first and hide the hand.
 * - A device that is away is held by nothing that starts meanwhile: it is not caught up later. A key that was held goes on
 *   when its device comes back with the value it should have, else it is let go.
 */
import { fail } from '../../public/codes.js';
import { byOrder, compilePlayback, endOf, HELD_PREFIX, heldKey, isMoving, isPlayback, playbackOf, PLAYBACK_PREFIX, releaseOf, resolve, valueIn } from '../../public/playback.js';
import { isObj, same } from '../../public/util.js';

/** Between two steps of a fade: about what a finger on a fader sends. */
const STEP_MS = 40;
/** How long a device may take to repeat a value it was sent. */
const ECHO_MS = 400;
/** A timer's longest wait; a playback may start later than that. */
const LONGEST = 60_000;

/**
 * `mine(key)`: whether it is one of this extension's keys. `holdOf(key)`: how it may be held ({ mix, formula }), or null. `state`: values.js.
 * `apply(key, value)`: gives the key a value, handlers and all (undefined removes it), and throws when they refuse. `run(key, fn)`: `fn` in the
 * key's turn. `watch(pattern, fn)` follows KV, `follow(key, fn)` any key a formula may read. `report(key, err)`: a value that could not be held.
 */
export function createHolds({ mine, holdOf, state, apply, run, watch, follow, now, report }) {
  const playbacks = new Map(); // id → { id, record, level, sig, lines, sources: [{ source, value, off }], waits, entries: Map }; `waits`: until its sources are read
  const levels = new Map(); // id → its level, which may come before the playback
  const onKey = new Map(); // key → Set of the ids that hold it
  const applied = new Map(); // key → { target, sent: [{ value, at }] }: what the holds gave it last, and what it was sent and became
  const applying = new Set(); // keys whose handlers run now: what those write is the result
  const absent = new Set(); // held keys whose device has not said its value yet
  const queued = new Set();
  const timers = new Map(); // key → its next step
  const stepped = new Map(); // key → when it was last worked out
  let started = false;
  let closed = false;
  let offPlaybacks = null;

  const heldOf = (key) => state.get(heldKey(key));
  const writeHeld = (key, record) => (same(heldOf(key), record) ? null : state.write(heldKey(key), record));
  /** What a key's record says of one playback (`hand`, `released`), unless that was started anew since. */
  const ofPlayback = (map, { id, record }) => (map?.[id]?.of === record.startedAt ? map[id] : undefined);
  /** How far a device's own steps may round a number: a small part of a fader's travel, or of the range. */
  const roundingOf = (key) => {
    const { minimum, maximum } = state.schema(key) ?? {};
    return holdOf(key)?.mix === 'fader' ? 0.15 : Number.isFinite(maximum - minimum) ? (maximum - minimum) / 200 : 0;
  };
  const baseOf = (key, under) => (under === undefined ? state.schema(key)?.default : under);

  /** The playbacks that have begun on a key and are not over there, the topmost last. */
  function holdsOn(key, at) {
    const held = heldOf(key);
    const out = [];
    for (const id of onKey.get(key) ?? []) {
      const p = playbacks.get(id);
      const released = ofPlayback(held?.released, p)?.at;
      const entry = p.entries.get(key);
      if ((at < p.record.startedAt && !entry) || at >= endOf(p.record, released)) continue;
      const line = p.lines.get(key);
      const values = p.sources.map((s) => s.value);
      out.push({ id, record: p.record, level: p.level, released, entry, hand: ofPlayback(held?.hand, p), timed: line.timed, value: (under, t) => line.value(values, under, t) });
    }
    return out.sort(byOrder);
  }
  const holdsNow = (h, at) => at < releaseOf(h.record, h.released);

  const touch = (key) => {
    if (!started || closed || queued.has(key)) return;
    queued.add(key);
    clearTimeout(timers.get(key));
    timers.delete(key);
    run(key, () => {
      queued.delete(key);
      return closed ? undefined : step(key);
    }).catch((err) => report(key, err));
  };
  /** A source of a formula changed: at once, then no more often than a fade moves, so two that feed each other cannot run away. */
  const refresh = (key) => {
    const wait = (stepped.get(key) ?? -Infinity) + STEP_MS - now();
    if (wait <= 0) touch(key);
    else if (!queued.has(key)) later(key, wait); // its next step, if it moves, is due by then too
  };
  const later = (key, ms) => {
    clearTimeout(timers.get(key));
    timers.set(key, setTimeout(touch, Math.min(LONGEST, Math.max(1, ms)), key));
  };

  /** A key's record, with only what still matters: of playbacks that are there, as they were started. */
  const recordOf = ({ under, by, hand, released }) => {
    const pick = (map) => {
      const entries = Object.entries(map ?? {}).filter(([id]) => playbacks.has(id) && ofPlayback(map, playbacks.get(id)));
      return entries.length ? Object.fromEntries(entries) : undefined;
    };
    const out = {
      ...(by?.length && { ...(under !== undefined && { under }), by, ...(pick(hand) && { hand: pick(hand) }) }),
      ...(pick(released) && { released: pick(released) }),
    };
    return Object.keys(out).length ? out : undefined;
  };

  /** Bring a key to what it should be now, and come back while it moves. */
  async function step(key) {
    const before = heldOf(key);
    if ((!before && !onKey.has(key)) || absent.has(key)) return; // an absent device says first what it has
    if ([...(onKey.get(key) ?? [])].some((id) => playbacks.get(id).waits)) return; // it stays as it is until the sources are read
    const at = now();
    stepped.set(key, at);
    const holds = holdsOn(key, at);
    const wasHeld = !!before?.by;
    if (holds.length) {
      const base = wasHeld ? before.under : state.get(key);
      const under = baseOf(key, base);
      if (under === undefined) {
        await letGo(key);
        throw fail('failed', `${key} has no value now that could come back after it`);
      }
      await writeHeld(key, recordOf({ under: base, by: holds.map((h) => h.id), hand: before?.hand, released: before?.released }));
      await give(key, resolve(under, holds, at, holdOf(key)), at);
    } else {
      // The last one is over: what was under it, and only then no record of it.
      if (wasHeld) await give(key, before.under, at);
      applied.delete(key);
      await writeHeld(key, recordOf({ released: heldOf(key)?.released }));
    }
    const waits = [...(onKey.get(key) ?? [])].flatMap((id) => {
      const { record } = playbacks.get(id);
      return [record.startedAt - at, releaseOf(record) - at].filter((ms) => ms > 0 && ms < Infinity);
    });
    for (const h of holds) if (isMoving(h.record, at, h)) waits.push(Math.min(STEP_MS - (now() - at), endOf(h.record, h.released) - at));
    if (waits.length) later(key, Math.min(...waits));
  }

  /** Give the key a value unless it has it. One it does not take ends the hold there. */
  async function give(key, value, at) {
    if (same(sentTo(key).target, value)) return;
    applying.add(key);
    sentTo(key, value); // a device may repeat it before the handlers are done
    try {
      await apply(key, value);
      if (heldOf(key)?.by) sentTo(key, state.get(key)).target = value; // else it was let go meanwhile
    } catch (err) {
      await letGo(key);
      throw err;
    } finally {
      applying.delete(key);
    }
  }
  /** What a key was given lately, with one more value: it begins with what it had before that, whose report may still be on its way. */
  function sentTo(key, value) {
    const at = now();
    if (!applied.has(key)) applied.set(key, { target: state.get(key), sent: [{ value: state.get(key), at }] });
    const { sent } = applied.get(key);
    if (value !== undefined) sent.push({ value, at });
    while (sent.length > 1 && at - sent[1].at >= ECHO_MS) sent.shift(); // it had another one since
    return applied.get(key);
  }

  /** Nothing that has begun holds the key any longer: it stays where it is. */
  async function letGo(key) {
    const at = now();
    const released = { ...heldOf(key)?.released };
    for (const id of onKey.get(key) ?? []) {
      const { record } = playbacks.get(id);
      if (record.startedAt <= at) released[id] = { of: record.startedAt, at: 0 };
    }
    applied.delete(key);
    absent.delete(key);
    await writeHeld(key, recordOf({ released }));
  }
  const drop = (key) => void letGo(key).catch((err) => report(key, err));

  /** Whether the owner's own write only repeats what the key was given a moment ago, but for the device's `rounding`. */
  function isEcho(key, value, rounding = 0) {
    const recent = sentTo(key).sent.map((s) => s.value);
    if (![value, ...recent].every((v) => typeof v === 'number')) return recent.some((v) => same(v, value));
    return value >= Math.min(...recent) - rounding && value <= Math.max(...recent) + rounding; // a step in between that was reported late
  }

  // ── the playbacks of the show ──
  function remove(id) {
    const p = playbacks.get(id);
    if (!p) return;
    playbacks.delete(id);
    for (const s of p.sources) s.off();
    for (const key of p.lines.keys()) {
      onKey.get(key).delete(id);
      if (!onKey.get(key).size) onKey.delete(key);
    }
    for (const key of p.lines.keys()) touch(key);
  }

  /** The lines of a record that are for keys of this extension and can be held; the others of its keys are reported. */
  function linesOf(record) {
    const compiled = compilePlayback(record);
    for (const key of [...compiled.lines.keys()]) {
      if (mine(key) && holdOf(key)) continue;
      compiled.lines.delete(key);
      if (mine(key)) report(key, fail('unsupported', `${key} cannot be held`));
    }
    return compiled;
  }

  function setPlayback(id, record) {
    if (!isPlayback(record) || !record.then.some((line) => mine(line?.to))) return remove(id);
    const sig = JSON.stringify([record.in, record.then]);
    const old = playbacks.get(id);
    // Started again while it holds: it goes on from what the key has.
    const entries = new Map(old && old.record.startedAt === record.startedAt ? old.entries : []);
    if (old && old.record.startedAt !== record.startedAt)
      for (const key of old.lines.keys()) if (heldOf(key)?.by?.includes(id)) entries.set(key, { value: applied.get(key)?.target ?? state.get(key) });
    if (old?.sig === sig) Object.assign(old, { record, entries });
    else {
      let compiled;
      try {
        compiled = linesOf(record);
      } catch (err) {
        for (const { to } of record.then) if (mine(to)) report(to, err);
        return remove(id);
      }
      remove(id);
      if (!compiled.lines.size) return;
      const p = { id, record, level: levels.get(id) ?? 1, sig, lines: compiled.lines, sources: [], entries };
      playbacks.set(id, p);
      for (const key of p.lines.keys()) onKey.set(key, (onKey.get(key) ?? new Set()).add(id));
      p.sources = compiled.sources.map((source) => ({ source, value: source.def, off: () => {} }));
      for (const s of p.sources)
        s.off = follow(s.source.key, (value) => {
          const next = valueIn(s.source, value);
          if (same(next, s.value)) return;
          s.value = next;
          for (const key of p.lines.keys()) refresh(key);
        });
      if (p.sources.length)
        p.waits = Promise.allSettled(p.sources.map((s) => s.off?.ready)).then(() => {
          p.waits = null;
          if (playbacks.get(id) === p) for (const key of p.lines.keys()) touch(key);
        });
    }
    for (const key of playbacks.get(id).lines.keys()) touch(key);
  }

  function onRecord(key, value) {
    const at = playbackOf(key);
    if (!at) return;
    if (!at.level) return setPlayback(at.id, value);
    if (Number.isFinite(value)) levels.set(at.id, Math.min(1, Math.max(0, value)));
    else levels.delete(at.id);
    const p = playbacks.get(at.id);
    if (!p) return;
    p.level = levels.get(at.id) ?? 1;
    for (const k of p.lines.keys()) touch(k);
  }

  return {
    /** Follow the playbacks, once the keys have their stored values; what is held goes on. */
    async start() {
      offPlaybacks = watch(`${PLAYBACK_PREFIX}**`, onRecord);
      await offPlaybacks.ready;
      await Promise.all([...playbacks.values()].map((p) => p.waits));
      const keys = new Set([...state.entries(HELD_PREFIX).map(([key]) => key.slice(HELD_PREFIX.length)), ...onKey.keys()]);
      for (const key of keys) {
        if (state.has(key) || state.schema(key)?.persist !== false) continue;
        if (heldOf(key)?.by) absent.add(key);
        else await letGo(key);
      }
      started = true;
      for (const key of keys) touch(key);
    },
    /** Whether a key is held now, so that a set request on it is a hand on what holds it. */
    isHeld: (key) => !!heldOf(key)?.by,
    /**
     * A set request on a held key; `set()` gives the key the value. It then stands in for the value of the topmost playback, as long as
     * that holds, and at once: what is above on its way out goes. When all of them are on their way out, the key keeps the value.
     */
    async hand(key, value, set) {
      applying.add(key);
      sentTo(key, value);
      let reply;
      try {
        reply = await set();
      } finally {
        applying.delete(key);
      }
      const at = now();
      const holds = holdsOn(key, at);
      const top = holds.findLastIndex((h) => holdsNow(h, at));
      if (top < 0) {
        await letGo(key);
        return reply;
      }
      const held = heldOf(key);
      const released = { ...held.released };
      for (const h of holds.slice(top + 1)) released[h.id] = { of: h.record.startedAt, at: 0 };
      sentTo(key, state.get(key)).target = value;
      const { id, record } = holds[top];
      await writeHeld(key, recordOf({ ...held, hand: { ...held.hand, [id]: { of: record.startedAt, value } }, released }));
      touch(key);
      return reply;
    },
    /** The owner is about to write the key itself (`value` undefined: to delete it). */
    wrote(key, value) {
      if (!started || applying.has(key) || !heldOf(key)?.by) return;
      if (!absent.has(key)) return void (value !== undefined && isEcho(key, value) ? null : drop(key));
      if (value === undefined) return;
      absent.delete(key);
      const at = now();
      const holds = holdsOn(key, at);
      const should = resolve(baseOf(key, heldOf(key).under), holds, at, holdOf(key));
      const isThere = same(value, should) || (typeof value === 'number' && typeof should === 'number' && Math.abs(value - should) <= roundingOf(key));
      if (!isThere || !holds.length || holds.some((h) => isMoving(h.record, at, h))) return drop(key);
      applied.set(key, { target: should, sent: [{ value, at }] });
      touch(key);
    },
    /** A device says that it has this value now, whatever is being set there. One it was not given is somebody's hand. */
    heard(key, value) {
      if (started && heldOf(key)?.by && !absent.has(key) && !isEcho(key, value, roundingOf(key))) drop(key);
    },
    /**
     * A set request on `held/<key>`: deleted, what holds the key lets go of it, each with its own fade out; a merge of `{ under }` changes
     * the value beneath, for a change that is to stay (a cue that sets the key).
     */
    async change(key, value, { merge } = {}) {
      const held = heldOf(key);
      if (!held?.by) throw fail('not-found', `${key} is not held`);
      if (value === undefined) {
        const at = now();
        const released = { ...held.released };
        for (const h of holdsOn(key, at)) if (holdsNow(h, at)) released[h.id] = { of: h.record.startedAt, at };
        await writeHeld(key, recordOf({ ...held, released }));
      } else {
        if (!merge || !isObj(value) || Object.keys(value).join() !== 'under') throw fail('unsupported', `${heldKey(key)} takes a merge of { under }, or delete`);
        await writeHeld(key, recordOf({ ...held, under: state.check(key, value.under) }));
      }
      touch(key);
      return heldOf(key);
    },
    stop() {
      closed = true;
      offPlaybacks?.();
      for (const timer of timers.values()) clearTimeout(timer);
      for (const p of playbacks.values()) for (const s of p.sources) s.off();
    },
  };
}
