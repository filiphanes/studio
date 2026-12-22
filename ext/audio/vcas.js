/**
 * The VCAs of lib/vca.js on the desk that is connected: `audio/vca/<n>/{name,strips,link,linkSends}` is who is in one, `fader` and
 * `mute` what it does now, and `audio/balance` the members' own levels, kept so that a VCA pulled down before a restart still
 * knows its mix. Linked sends have no level to show, so theirs is not kept: it starts from what the desk has.
 *
 * The desk stays the truth. Only an operator's or a cue's set of a VCA, or of a linked member, moves faders. A fader moved on the
 * desk takes nobody along; it only has another level of its own from then on. After a scene, or after the desk was away, a VCA
 * whose members are elsewhere starts again at 0, because its old level would mean a jump by the next touch.
 */
import { fail } from '../../public/codes.js';
import { LEVEL, OFF_DB, PREFIX, VCA, VCAS, check, parseStrip, stripLabel, stripOf } from './lib/model.js';
import { LINKS, canJoin, createBalance, vcasOf } from './lib/vca.js';

const BALANCE = 'audio/balance';
const SEND = /^(\w+\/\d+)\/(send\/\w+\/\d+)\/level$/;
/** A scene's reports may come this much before the desk says that it is another scene. */
const EARLY_MS = 1000;
export const VCA_SCHEMAS = { name: { type: 'string', maxLength: 32 }, fader: LEVEL, mute: { type: 'boolean' } };

/**
 * `about()` the connected desk's description; `writable()` throws while none would take a set; `write(param, value)` → what the desk holds then, or throws; `inChunks(list, fn)`.
 * `put(key, value)` writes one of our keys when it differs.
 */
export function createVcas({ params, put, writable, write, inChunks, about, warn }) {
  const list = () => vcasOf(params.get, VCAS.count);
  const key = (n, leaf) => `${PREFIX}${VCA}/${n}/${leaf}`;
  let known = list(); // the members the balance is of: while a set of them is handled, KV has the new ones already
  const remember = () => (known = list());
  let balance = createBalance(() => known);
  let owner = ''; // the desk the balance is of
  const sends = new Map(); // `3 send/bus/7` → { n, balance } of the sends VCA 3 links, from the first that is moved here on

  const fader = (strip) => params.get(`${PREFIX}${strip}/fader`);
  const there = (strip) => canJoin(about(), parseStrip(strip)?.[0]) && fader(strip) !== undefined;
  const store = () => put(BALANCE, { desk: owner, ...balance.save() });

  /** What a VCA shows, or nothing while it has no strips. */
  async function publish() {
    await store();
    for (const { n, strips } of known)
      for (const [leaf, value] of [['fader', balance.level(n)], ['mute', balance.muted(n)]]) {
        if (strips.length) await put(key(n, leaf), value);
        else if (params.get(key(n, leaf)) !== undefined) await params.delete(key(n, leaf));
      }
  }

  /** The balance of the members' sends along `way` (`send/bus/7`): the members are `ch/1/send/bus/7`, as they are on the desk now. `moving` is at `before`: KV has where it is to go. */
  function sendsOf({ n, strips }, way, moving, before) {
    const vca = { n, strips: strips.map((strip) => `${strip}/${way}`), link: true };
    const made = createBalance(() => [vca]);
    for (const at of vca.strips) {
      const db = at === moving ? before : params.get(`${PREFIX}${at}/level`);
      if (typeof db === 'number') made.heard(at, db);
    }
    sends.set(`${n} ${way}`, { n, balance: made });
    return made;
  }
  const forget = (n) => [...sends].forEach(([id, one]) => one.n === n && sends.delete(id));

  /** A send that is linked: moves the same send of the others along, and returns where it is now; else null. */
  async function followSend(strip, way, db, before) {
    const vca = known.find((v) => v.linkSends && v.strips.includes(strip));
    if (!vca) return null;
    writable();
    const at = `${strip}/${way}`;
    let linked = sends.get(`${vca.n} ${way}`)?.balance ?? sendsOf(vca, way, at, before);
    // All were taken to −∞ and others came up since: no VCA fader shows that, so it starts again from where they stand.
    if (linked.risen(vca.n).some((other) => other !== at)) linked = sendsOf(vca, way, at, before);
    const to = linked.follow(at, db);
    if (!to) return null;
    await send(linked.targets(to.n, to.db).filter(([one, next]) => next !== linked.at(one)).map(([one, next]) => [one, 'level', next, (got) => linked.put(one, got)]));
    linked.setLevel(to.n, to.db);
    return linked.at(at);
  }

  /** `changes` [[strip, leaf, value, then]] onto the desk; the ones it refuses are named in the error, after the rest is done. */
  async function send(changes) {
    const failed = [];
    let error = null;
    await inChunks(changes, async ([strip, leaf, value, then]) => {
      try {
        then(await write(`${strip}/${leaf}`, value));
      } catch (err) {
        error = err;
        failed.push(strip);
      }
    });
    await store();
    if (error) throw fail(error.code ?? 'failed', `${failed.map((s) => stripLabel(...parseStrip(stripOf(`${s}/`)))).join(', ')}: ${error.message}`);
  }
  const move = (n, db) => send(balance.targets(n, db).filter(([strip, to]) => there(strip) && to !== balance.at(strip)).map(([strip, to]) => [strip, 'fader', to, (got) => balance.put(strip, got)]));

  function ready(n) {
    writable();
    if (!balance.members(n).length) throw fail('not-found', `${stripLabel(VCA, n)} has no strips`);
  }
  async function setLevel(n, db) {
    ready(n);
    await move(n, db);
    balance.setLevel(n, db);
    await store();
  }
  async function setMute(n, on) {
    ready(n);
    const strips = balance.toMute(n, on, (strip) => params.get(`${PREFIX}${strip}/mute`) === true).filter(there);
    await send(strips.map((strip) => [strip, 'mute', on, () => balance.hold(strip, on)]));
    balance.setMuted(n, on);
    await store();
  }

  /** Every member's fader as KV has it. */
  const learn = () => {
    for (const strip of new Set(known.flatMap((v) => v.strips))) if (there(strip)) balance.heard(strip, fader(strip));
  };

  /** Checks what a set of `strips` or a link would make of VCA n: a strip follows one linked VCA, or it would not be clear which. */
  function agree(n, next) {
    const vcas = list().map((v) => (v.n === n ? { ...v, ...next } : v));
    const mine = vcas.find((v) => v.n === n);
    const other = vcas.find((v) => v.n !== n && LINKS.some((leaf) => mine[leaf] && v[leaf]) && v.strips.some((s) => mine.strips.includes(s)));
    if (other) throw fail('exists', `${stripLabel(...parseStrip(mine.strips.find((s) => other.strips.includes(s))))} is linked in ${stripLabel(VCA, other.n)} already`);
  }

  return {
    /** What was kept, once KV has been read; it holds until a desk is there and says otherwise. */
    start() {
      const held = params.get(BALANCE) ?? {};
      owner = held.desk ?? '';
      remember();
      balance = createBalance(() => known, held);
    },
    owns: (address) => stripOf(address)?.startsWith(`${VCA}/`) === true,
    schema: (param) => VCA_SCHEMAS[param.split('/')[2]] ?? null,

    /** A set of one of a VCA's own keys. */
    async set(address, value, deleted) {
      const [, , number, leaf] = address.split('/');
      const n = Number(number);
      if (deleted || n > VCAS.count || !['name', 'strips', ...LINKS, 'fader', 'mute'].includes(leaf)) throw fail('unsupported', `${address} is not a parameter of a VCA`);
      if (VCA_SCHEMAS[leaf]) check(address, VCA_SCHEMAS[leaf], value);
      if (leaf === 'fader') return setLevel(n, value <= -90 ? OFF_DB : value);
      if (leaf === 'mute') return setMute(n, value);
      if (leaf === 'name') return;
      if (leaf === 'strips') for (const strip of value) if (!parseStrip(strip) || strip.startsWith(`${VCA}/`) || (about() && !canJoin(about(), parseStrip(strip)[0]))) throw fail('invalid', `${strip} cannot be in a VCA`);
      agree(n, { [leaf]: value });
      forget(n);
      if (LINKS.includes(leaf)) return void remember();
      // The balance is worked out between the members as they were and as they are.
      balance.keep(remember);
      learn();
      if (!value.length) balance.reset(n);
      await publish();
    },
    /** A set of a strip's fader or send: when it is linked, moves the others along and returns where it is now; else null. */
    async follow(param, value, previous) {
      const [, sender, way] = SEND.exec(param) ?? [];
      if (way) return typeof value === 'number' ? followSend(sender, way, value, previous) : null;
      const [, strip] = /^(\w+\/\d+)\/fader$/.exec(param) ?? [];
      const to = strip && there(strip) && typeof value === 'number' && balance.follow(strip, value);
      if (!to) return null;
      await setLevel(to.n, to.db);
      await put(key(to.n, 'fader'), to.db);
      return balance.at(strip);
    },

    /** Whatever the desk says, of any parameter, once it has been read. */
    heard(param, value) {
      if (!about()) return;
      if (SEND.test(param)) return typeof value === 'number' && sends.forEach((one) => one.balance.heard(param.slice(0, -'/level'.length), value));
      const [, strip, leaf] = /^(\w+\/\d+)\/(fader|mute)$/.exec(param) ?? [];
      if (strip && balance.isMember(strip) && (leaf === 'fader' ? typeof value === 'number' && balance.heard(strip, value) : balance.heardMute(strip, value))) store()?.catch?.((err) => warn(err.message));
    },
    /** The desk has been read: another one, or the same after a while. */
    async connected(desk) {
      if (desk !== owner) balance = createBalance(() => known); // the levels of other faders
      owner = desk;
      sends.clear();
      const since = Date.now();
      learn();
      for (const strip of new Set(known.flatMap((v) => v.strips))) if (params.get(`${PREFIX}${strip}/mute`) === false) balance.heardMute(strip, false);
      for (const n of balance.movedSince(since)) balance.reset(n);
      await publish();
    },
    /** Another scene, and everything read since. */
    async settled(since) {
      sends.clear();
      for (const n of balance.movedSince(since - EARLY_MS)) balance.reset(n);
      await publish();
    },
  };
}
