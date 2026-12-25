/**
 * The cues that are running: those whose content is still on air, whoever put something else there since. The record
 * `rundown/running` is read off what the owners publish (`running` of a cue item, cues.js onAirOf), so a clip stopped in
 * the Media panel ends its cue as well as a stop from the Rundown does.
 *
 * A cue takes a place (a media channel, a graphics source: the address that says whether it is on) from the cue that had
 * it. It runs while that address is on and the place still holds what the cue put there; hidden content that is shown
 * again runs again. An action that puts nothing on air (a fader, a command) is over at once.
 */
import { splitLink, resolveLink } from '#link';
import { isMediaTransport, mediaElapsed, mediaEnded, mediaItemKind, mediaLimit } from '../../public/media-channel.js';
import { onAirOf } from './cues.js';
import { same } from '../../public/util.js';

/** After the last action has been answered, how long the owner's records may still change to the cue's own content (ms). */
const SETTLE = 300;
/** Changes that come together (a graphic that loads and plays) are one record (ms). */
const GATHER = 40;
/** What a station needs to show where a clip is (public/media-channel.js mediaElapsed). */
const CLOCK = ['file', 'position', 'startedAt', 'start', 'end', 'duration', 'speed', 'loop', 'paused'];

/**
 * `watch(key, fn)` follows a KV key (→ off), `now()` is the show clock, `publish(record)` writes the record, `changed()`
 * is called after every look at what the owners publish, whether the record changed or not, and `lost(list, cue)` when another cue has taken a place of that one.
 * The record: `[{ list, cue, since, of, on: { "<address>": <content> }, clock?, pausedAt? }]` in the order they were fired;
 * `of` is how many things the cue puts on air, `on` those that are, `clock` the transport of the first clip among them,
 * `pausedAt` since when that is paused: the cue's time stands still, and `since` moves on by the pause when it goes on.
 */
export function createRunning({ watch, now, publish, changed: onChange = () => {}, lost = () => {} }) {
  const places = new Map(); // the address that says it is on → { list, cue, of, since, settling, content, air }
  const values = new Map(); // key → its value
  const watched = new Map(); // key → off
  const held = new Map(); // "<list>/<cue>" → since when its clip is paused
  let loading = 0; // watches whose first value is still to come
  let timer = null;
  let ends = null; // the end of a sound, which leaves nothing on air
  let last = [];
  let closed = false;

  const read = (link) => {
    const { key, path } = splitLink(link);
    return resolveLink(values.get(key), path);
  };
  const clockOf = ({ air }) => {
    const rec = air.clock ? read(air.clock) : null;
    return isMediaTransport(rec) && rec.file && mediaItemKind(rec) !== 'image' ? rec : null;
  };
  const finished = (place) => {
    const clock = clockOf(place);
    return !!clock && mediaItemKind(clock) === 'audio' && mediaEnded(clock, now());
  };
  /** What the place holds while it is the cue's and on air, else undefined. */
  const contentOf = (place) => {
    const content = read(place.air.content);
    if (!read(place.air.on) || content == null || content === '') return undefined;
    if (!place.settling && !same(content, place.content)) return undefined;
    return finished(place) ? undefined : content;
  };

  /** The clips of a cue that are on air and can be paused. */
  const clipsOf = (list, id) => [...places.values()].filter((place) => place.list === list && place.cue === id && place.air.pause && clockOf(place) && contentOf(place) !== undefined);

  const records = () => {
    const cues = new Map();
    for (const [address, place] of places) {
      const content = contentOf(place);
      if (content === undefined) {
        if (!place.settling) place.since = null; // shown again later, it starts then
        continue;
      }
      place.since ??= now();
      const id = `${place.list}/${place.cue}`;
      if (!cues.has(id)) cues.set(id, { list: place.list, cue: place.cue, since: place.since, of: place.of, on: {} });
      const rec = cues.get(id);
      rec.since = Math.min(rec.since, place.since);
      rec.on[address] = content;
      const clock = rec.clock ? null : clockOf(place);
      if (clock) rec.clock = Object.fromEntries(CLOCK.filter((k) => clock[k] !== undefined).map((k) => [k, clock[k]]));
    }
    for (const id of held.keys()) if (!cues.has(id)) held.delete(id);
    for (const [id, rec] of cues) {
      if (rec.clock?.paused) {
        if (!held.has(id)) held.set(id, now());
        rec.pausedAt = held.get(id);
      } else if (held.has(id)) {
        const pause = now() - held.get(id);
        held.delete(id);
        rec.since += pause;
        for (const place of places.values()) if (place.list === rec.list && place.cue === rec.cue && place.since != null) place.since += pause;
      }
    }
    return [...cues.values()];
  };
  const report = () => {
    timer = null;
    if (closed) return;
    follow();
    if (loading) return; // reported when they are there
    const next = records();
    if (!same(next, last)) {
      last = next;
      publish(next);
    }
    onChange();
    clearTimeout(ends);
    const left = [...places.values()].filter((place) => contentOf(place) !== undefined).flatMap((place) => {
      const clock = clockOf(place);
      const limit = clock && !clock.paused && !clock.loop && mediaItemKind(clock) === 'audio' ? mediaLimit(clock) : 0;
      return limit > 0 ? [((limit - mediaElapsed(clock, now())) * 1000) / (Number(clock.speed) || 1)] : [];
    });
    if (left.length) ends = setTimeout(changed, Math.min(2 ** 31 - 1, Math.max(0, Math.min(...left)) + 20));
  };
  const changed = () => {
    if (!closed) timer ??= setTimeout(report, GATHER);
  };
  /** Watch the keys the places read, and only those. */
  const follow = () => {
    const keys = new Set([...places.values()].flatMap(({ air }) => [air.on, air.content, air.clock].filter(Boolean).map((link) => splitLink(link).key)));
    for (const [key, off] of watched) {
      if (keys.has(key)) continue;
      watched.delete(key);
      values.delete(key);
      off();
    }
    for (const key of keys) {
      if (watched.has(key)) continue;
      const off = watch(key, (_key, value) => {
        values.set(key, value);
        changed();
      });
      watched.set(key, off);
      loading++;
      const loaded = () => {
        loading--;
        changed();
      };
      Promise.resolve(off.ready).then(loaded, loaded);
    }
  };

  return {
    /**
     * The cue was fired at `at` (show ms); `done` resolves with the addresses that failed when its owners have answered.
     * What was refused (a file that is gone) took no place: the cue before it keeps it.
     */
    fired(list, cue, items, at, done) {
      const airs = onAirOf(cue, items);
      if (!airs.length) return;
      const mine = airs.map((air) => ({ list, cue: cue.id, of: airs.length, since: at, settling: true, content: undefined, air, before: places.get(air.on) ?? null }));
      for (const place of mine) {
        places.delete(place.air.on); // the newest is the last in the record
        places.set(place.air.on, place);
      }
      follow();
      changed();
      done.then((failed) => {
        for (const place of mine) {
          if (failed.has(place.air.address) && places.get(place.air.on) === place) {
            if (place.before) places.set(place.air.on, place.before);
            else places.delete(place.air.on);
          } else if (place.before) lost(place.before.list, place.before.cue);
          place.before = null;
        }
        changed();
        setTimeout(() => {
          for (const place of mine) {
            place.settling = false;
            place.content = read(place.air.content);
          }
          changed();
        }, SETTLE);
      });
    },
    /**
     * What was running when the engine stopped, from its last record: `cueOf(list, id)` is the cue, or null. Of two cues in
     * one place the later has it, and a cue fired since keeps its own.
     */
    restore(record, cueOf, items) {
      const taken = new Set(places.keys());
      for (const { list, cue: id, since, of, on, pausedAt } of Array.isArray(record) ? record : []) {
        if (pausedAt) held.set(`${list}/${id}`, pausedAt);
        const cue = cueOf(list, id);
        for (const air of cue ? onAirOf(cue, items) : []) {
          if (taken.has(air.on) || !Object.hasOwn(on ?? {}, air.on)) continue;
          places.delete(air.on);
          places.set(air.on, { list, cue: id, of, since, settling: false, content: on[air.on], air });
        }
      }
      last = null; // the record in KV may be out of date: write it once
      follow();
      changed();
    },
    /** The actions that take cues (by id; every running cue without `ids`) off air: [{ list, cue, actions }]. */
    stops(ids = null) {
      const out = new Map();
      for (const place of places.values()) {
        if ((ids && !ids.includes(place.cue)) || contentOf(place) === undefined || !place.air.stop) continue;
        const key = `${place.list}/${place.cue}`;
        if (!out.has(key)) out.set(key, { list: place.list, cue: place.cue, actions: [] });
        out.get(key).actions.push(place.air.stop);
      }
      return [...out.values()];
    },
    /**
     * Whether a cue still has a place it took: `null` while its owners settle or their records are read, else true or false.
     * A sound that is over keeps its place until something else takes it.
     */
    holds(list, id) {
      const mine = [...places.values()].filter((place) => place.list === list && place.cue === id);
      if (loading || mine.some((place) => place.settling)) return null;
      return mine.some((place) => read(place.air.on) && same(read(place.air.content), place.content));
    },
    /** The seconds the first clip of a cue plays for, as its owner knows it, else 0. */
    clipOf(list, id) {
      for (const place of places.values()) {
        const clock = place.list === list && place.cue === id && !place.settling ? clockOf(place) : null;
        if (clock) return Math.max(0, mediaLimit(clock) - (Number(clock.start) || 0)) / (Number(clock.speed) || 1);
      }
      return 0;
    },
    /** Whether the first clip of a cue that can be paused is; null: none of it is on air. */
    paused(list, id) {
      const place = clipsOf(list, id)[0];
      return place ? clockOf(place).paused === true : null;
    },
    /** The actions that pause the clips of a cue (`on`), or let them play on. */
    pauses: (list, id, on) =>
      clipsOf(list, id).map(({ air }) => ({ op: 'set', key: air.pause, value: on })),
    /** The running cues of a list: their ids. */
    of: (list) => [...new Set([...places.values()].filter((place) => place.list === list && contentOf(place) !== undefined).map((place) => place.cue))],
    close() {
      closed = true;
      clearTimeout(timer);
      clearTimeout(ends);
      for (const off of watched.values()) off();
      watched.clear();
    },
  };
}
