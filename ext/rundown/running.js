/**
 * The cues that are running: those whose content is still on air, whoever put something else there since. The record
 * `rundown/running` is read off what the owners publish (`running` of a cue item, cues.js onAirOf), so a clip stopped in
 * the Player ends its cue as well as a stop from the Rundown does.
 *
 * A cue takes a place (a media channel, a graphics source: the address that says whether it is on) from the cue that had
 * it. It runs while that address is on and the place still holds what the cue put there; hidden content that is shown
 * again runs again. An action that puts nothing on air (a fader, a command) is over at once.
 *
 * A cue that holds values (docs/MESH.md "Held values") has its playback as one more place: it runs while that holds, also
 * when the cue has nothing on air. The values go with what the cue put on air: they are released when all of that is
 * stopped, replaced or over. Hiding it (BLANK) releases nothing, since it may be shown again.
 */
import { splitLink, resolveLink } from '@studio/link';
import { isMediaTransport, mediaCarries, mediaElapsed, mediaEnded, mediaItemKind, mediaLimit } from '@studio/media-channel';
import { isPlayback } from '@studio/playback';
import { onAirOf } from './cues.js';
import { same } from '@studio/util';

/** After the last action has been answered, how long the owner's records may still change to the cue's own content (ms). */
const SETTLE = 300;
/** Changes that come together (a graphic that loads and plays) are one record (ms). */
const GATHER = 40;
/** What a station needs to show where a clip is (public/media-channel.js mediaElapsed). */
const CLOCK = ['file', 'position', 'startedAt', 'start', 'end', 'duration', 'speed', 'loop', 'paused'];

/**
 * `watch(key, fn)` follows a KV key (→ off), `now()` is the show clock, `publish(record)` writes the record, `changed()`
 * is called after every look at what the owners publish, whether the record changed or not, `lost(list, cue)` when another cue has taken a place of that one,
 * and `release(name)` when nothing that belongs to the playback of that name is on air any more.
 * The record: `[{ list, cue, since, of, on: { "<address>": <content> }, held?, clock?, pausedAt? }]` in the order they were fired;
 * `of` is how many things the cue puts on air, `on` those that are, `clock` the transport of the first clip among them,
 * `held` is when the values it holds were set, and `pausedAt` since when its clip is paused: the cue's time stands still, and
 * `since` moves on by the pause when it goes on.
 */
export function createRunning({ watch, now, publish, changed: onChange = () => {}, lost = () => {}, release = () => {} }) {
  const places = new Map(); // the address that says it is on → { list, cue, of, since, settling, content, air, playback?, had? }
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
    return !!clock && !mediaCarries(clock).video && mediaEnded(clock, now());
  };
  /** What the place holds while it is the cue's and on air, else undefined. */
  const contentOf = (place) => {
    if (place.playback) {
      const rec = values.get(place.air.on);
      if (!isPlayback(rec) || rec.startedAt !== place.content) return place.settling ? place.content : undefined;
      return rec.releasedAt == null ? place.content : undefined;
    }
    const content = read(place.air.content);
    if (!read(place.air.on) || content == null || content === '') return undefined;
    if (!place.settling && !same(content, place.content)) return undefined;
    return finished(place) ? undefined : content;
  };

  /** Whether what a cue put in a place is still there, shown or hidden. */
  const isThere = (place) => {
    const { on, content, stop } = place.air;
    if (!read(on) && stop?.key === splitLink(on).key) return false; // what a stop turns off is not merely hidden
    return same(read(content), place.content) && !finished(place);
  };
  /** Release the playbacks whose cue has nothing left of what it put on air. */
  const releaseOver = () => {
    for (const place of places.values()) {
      if (!place.playback || !place.of || place.settling || contentOf(place) === undefined) continue;
      const others = [...places.values()].filter((x) => x.list === place.list && x.cue === place.cue && !x.playback);
      if (others.some((x) => x.settling)) continue;
      if (others.some(isThere)) place.had = true;
      else if (place.had) {
        place.had = false;
        release(place.playback);
      }
    }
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
      if (place.playback) {
        rec.held = content;
        continue;
      }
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
    releaseOver();
    const next = records();
    if (!same(next, last)) {
      last = next;
      publish(next);
    }
    onChange();
    clearTimeout(ends);
    const left = [...places.values()].filter((place) => !place.playback && contentOf(place) !== undefined).flatMap((place) => {
      const clock = clockOf(place);
      const limit = clock && !clock.paused && !clock.loop && !mediaCarries(clock).video ? mediaLimit(clock) : 0;
      return limit > 0 ? [((limit - mediaElapsed(clock, now())) * 1000) / (Number(clock.speed) || 1)] : [];
    });
    if (left.length) ends = setTimeout(changed, Math.min(2 ** 31 - 1, Math.max(0, Math.min(...left)) + 20));
  };
  const changed = () => {
    if (!closed) timer ??= setTimeout(report, GATHER);
  };
  /** Watch the keys the places read, and only those. */
  const follow = () => {
    const keys = new Set([...places.values()].flatMap(({ air }) => [air.on, air.content, air.clock, air.more].filter(Boolean).map((link) => splitLink(link).key)));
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

  /** The place of a cue's playback: as long as that holds, `of` being how much the cue puts on air besides. */
  const placeOf = (list, cue, { name, key, startedAt }, of) => ({ list, cue, of, since: startedAt, settling: false, content: startedAt, air: { address: key, on: key, content: `${key}#startedAt`, clock: null, stop: null, pause: null, next: null, more: null }, playback: name });

  return {
    /**
     * The cue was fired at `at` (show ms); `done` resolves with the addresses that failed when its owners have answered.
     * What was refused (a file that is gone) took no place: the cue before it keeps it. `playback`: `{ name, key, startedAt }` of the
     * values it holds.
     */
    fired(list, cue, items, at, done, playback = null) {
      const airs = onAirOf(cue, items);
      if (!airs.length && !playback) return;
      const mine = airs.map((air) => ({ list, cue: cue.id, of: airs.length, since: at, settling: true, content: undefined, air, before: places.get(air.on) ?? null }));
      if (playback) mine.push({ ...placeOf(list, cue.id, playback, airs.length), settling: true, before: null });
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
          } else if (place.before) {
            const { list, cue } = place.before;
            for (const x of places.values()) if (x.playback && x.list === list && x.cue === cue) x.had = true; // it had its place, however shortly
            lost(list, cue);
          }
          place.before = null;
        }
        changed();
        setTimeout(() => {
          for (const place of mine) {
            place.settling = false;
            if (!place.playback) place.content = read(place.air.content);
          }
          changed();
        }, SETTLE);
      });
    },
    /**
     * What was running when the engine stopped, from its last record: `cueOf(list, id)` is the cue, or null. Of two cues in
     * one place the later has it, and a cue fired since keeps its own. `playbacks`: those that hold values, `[{ list, cue, name, key,
     * startedAt }]`.
     */
    restore(record, cueOf, items, playbacks = []) {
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
      for (const playback of playbacks) {
        if (taken.has(playback.key)) continue;
        const cue = cueOf(playback.list, playback.cue);
        const had = [...places.values()].some((x) => x.list === playback.list && x.cue === playback.cue);
        places.set(playback.key, { ...placeOf(playback.list, playback.cue, playback, cue ? onAirOf(cue, items).length : 0), had });
      }
      last = null; // the record in KV may be out of date: write it once
      follow();
      changed();
    },
    /** What takes cues (by id; every running cue without `ids`) off air: [{ list, cue, actions, playback? }]. */
    stops(ids = null) {
      const out = new Map();
      for (const place of places.values()) {
        if ((ids && !ids.includes(place.cue)) || contentOf(place) === undefined || !(place.air.stop || place.playback)) continue;
        const key = `${place.list}/${place.cue}`;
        if (!out.has(key)) out.set(key, { list: place.list, cue: place.cue, actions: [] });
        if (place.playback) out.get(key).playback = place.playback;
        else out.get(key).actions.push(place.air.stop);
      }
      return [...out.values()];
    },
    /**
     * Whether a cue still has a place it took: `null` while its owners settle or their records are read, else true or false.
     * A sound that is over keeps its place until something else takes it.
     */
    holds(list, id) {
      const all = [...places.values()].filter((place) => place.list === list && place.cue === id);
      const mine = all.some((place) => !place.playback) ? all.filter((place) => !place.playback) : all;
      if (loading || mine.some((place) => place.settling)) return null;
      return mine.some((place) => (place.playback ? contentOf(place) !== undefined : read(place.air.on) && same(read(place.air.content), place.content)));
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
    /** The content that has another step and came on last, of one cue or of all: `{ list, cue, since, action }`, or null. */
    steps(id = null) {
      const place = [...places.values()].findLast((x) => x.air.next && (id == null || x.cue === id) && contentOf(x) !== undefined && (!x.air.more || read(x.air.more)));
      return place ? { list: place.list, cue: place.cue, since: place.since ?? 0, action: place.air.next } : null;
    },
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
