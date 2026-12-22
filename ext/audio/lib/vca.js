/**
 * VCAs: eight DCAs that live here and work on every desk. A desk's own DCA leaves its members' faders where they are; this one
 * has to move them. So that the mix comes back after it was pulled down, each member's own level (`base`) is kept: its fader is
 * at base + the levels of the VCAs it is in, as far as a fader goes. Linked sends to one bus are the same thing with a level that
 * nobody sees (vcas.js).
 *
 * Pure: `createBalance` says where faders and mutes belong and learns from what the desk reports; vcas.js does the rest.
 */
import { MAX_DB, OFF_DB, VCA } from './model.js';

const isOff = (db) => db <= -90;
const tidy = (db) => Math.round(db * 100) / 100;

/** A strip that can be a member: whatever has a fader and a mute, but no other VCA. */
export const canJoin = (about, kind) => kind !== VCA && ['fader', 'mute'].every((leaf) => about?.strips[kind]?.has.includes(leaf));

/** What a VCA can link: a member's fader, or its send to any bus, moves the others'. */
export const LINKS = ['link', 'linkSends'];

/** `get(key)` over KV → the VCAs as [{ n, strips: ['ch/1'], link, linkSends }], also the ones without strips. */
export const vcasOf = (get, count) =>
  Array.from({ length: count }, (_, i) => {
    const at = (leaf) => get(`audio/${VCA}/${i + 1}/${leaf}`);
    return { n: i + 1, strips: at('strips') ?? [], ...Object.fromEntries(LINKS.map((leaf) => [leaf, at(leaf) === true])) };
  });

/** `vcas()` → [{ n, strips, link }] as they are now; `memory` what `save()` gave before. */
export function createBalance(vcas, memory = {}) {
  const map = (o) => new Map(Object.entries(o ?? {}));
  const levels = map(memory.levels); // n → dB
  const muted = new Set(memory.muted); // n
  const base = map(memory.base); // strip → dB without any VCA
  const at = map(memory.at); // strip → dB its fader had when last heard of
  const held = new Set(memory.held); // strips that a VCA muted, so that it takes no mute away that was there before
  const moved = new Map(); // n → when a member was moved by somebody else

  const level = (n) => levels.get(String(n)) ?? 0;
  const of = (strip) => vcas().filter((v) => v.strips.includes(strip));
  const members = (n) => vcas().find((v) => v.n === n)?.strips ?? [];
  const sum = (strip, set = {}) => {
    const all = of(strip).map(({ n }) => set[n] ?? level(n));
    return all.some(isOff) ? OFF_DB : all.reduce((a, b) => a + b, 0);
  };
  const place = (own, offset) => (isOff(own) || isOff(offset) || isOff(own + offset) ? OFF_DB : tidy(Math.min(MAX_DB, own + offset)));
  const isUp = (strip) => !isOff(at.get(strip) ?? OFF_DB);
  const mark = (strip) => of(strip).forEach(({ n }) => moved.set(n, Date.now()));

  const balance = {
    level,
    muted: (n) => muted.has(n),
    members,
    isMember: (strip) => of(strip).length > 0,
    at: (strip) => at.get(strip),
    /** The members of VCA n that somebody raised although it is at −∞. */
    risen: (n) => (isOff(level(n)) ? members(n).filter(isUp) : []),
    save: () => ({ levels: Object.fromEntries(levels), muted: [...muted], base: Object.fromEntries(base), at: Object.fromEntries(at), held: [...held] }),

    /** A member's fader is there now because we put it there. */
    put: (strip, db) => at.set(strip, db),
    /** The desk says a member's fader is there. When we did not put it there, that is its new level under the VCAs as they stand. True when something changed. */
    heard(strip, db) {
      if (at.get(strip) === db || !of(strip).length) return false;
      if (at.has(strip)) mark(strip);
      at.set(strip, db);
      const offset = sum(strip);
      if (!isOff(offset)) base.set(strip, isOff(db) ? OFF_DB : tidy(db - offset));
      else if (!isOff(db) || !base.has(strip)) base.set(strip, db);
      return true;
    },
    heardMute(strip, on) {
      if (on || !held.delete(strip)) return false;
      mark(strip); // somebody opened it although its VCA is muted
      return true;
    },

    /** Where the members belong with VCA n at `db`: [[strip, dB]]. */
    targets: (n, db) => members(n).filter((s) => base.has(s)).map((s) => [s, place(base.get(s), sum(s, { [n]: db }))]),
    setLevel: (n, db) => levels.set(String(n), db),
    /**
     * A linked member is to go to `db`: { n, db } of the VCA that takes the others along, or null when it has none, or none that
     * could. What goes beyond the top of the VCA is added to its members' own levels. A VCA at −∞ comes up again by a member
     * only as it went down, with all of them at −∞: once one was raised alone, the others would jump to join it.
     */
    follow(strip, db) {
      const vca = of(strip).find((v) => v.link);
      const others = vca && sum(strip, { [vca.n]: 0 });
      if (!vca || isOff(base.get(strip) ?? OFF_DB) || isOff(others) || balance.risen(vca.n).length) return null;
      const next = isOff(db) ? OFF_DB : tidy(db - base.get(strip) - others);
      if (next > MAX_DB) for (const s of vca.strips) if (!isOff(base.get(s) ?? OFF_DB)) base.set(s, tidy(base.get(s) + next - MAX_DB));
      return { n: vca.n, db: isOff(next) ? OFF_DB : Math.min(MAX_DB, next) };
    },

    /** What a mute of VCA n changes: the strips to mute or to open, of those `isMuted` tells. */
    toMute: (n, on, isMuted) => members(n).filter((s) => (on ? !isMuted(s) : held.has(s) && !of(s).some((v) => v.n !== n && muted.has(v.n)))),
    hold: (strip, on) => (on ? held.add(strip) : held.delete(strip)),
    setMuted: (n, on) => (on ? muted.add(n) : muted.delete(n)),

    /** VCAs one of whose members was moved since `since`: a scene put the faders where it wants them, so these start again. */
    movedSince: (since) => [...moved].filter(([n, when]) => when >= since && (level(n) !== 0 || muted.has(n))).map(([n]) => n),
    /** Runs `change`, which alters who is in which VCA or a VCA's level, and leaves every fader and mute where it is. */
    keep(change) {
      const before = new Map([...at.keys()].map((s) => [s, sum(s)]));
      change();
      for (const [strip, old] of before) {
        if (!of(strip).length) {
          for (const map_ of [base, at]) map_.delete(strip);
          held.delete(strip);
          continue;
        }
        const now = sum(strip);
        const own = base.get(strip);
        if (isOff(now)) base.set(strip, isOff(own) || isOff(old) ? own : tidy(own + old));
        else if (isOff(old)) base.set(strip, isOff(at.get(strip)) ? OFF_DB : tidy(at.get(strip) - now));
        else if (!isOff(own)) base.set(strip, tidy(own + old - now));
        if (!of(strip).some(({ n }) => muted.has(n))) held.delete(strip);
      }
    },
    /** VCA n back at 0 and open, without a change on the desk. */
    reset(n) {
      balance.keep(() => (levels.delete(String(n)), muted.delete(n)));
      moved.delete(n);
    },
  };
  return balance;
}
