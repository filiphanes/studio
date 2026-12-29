/**
 * One mixing desk, connected: mirrored into `audio/<desk>/**`, and every set of those keys passed on to it. The desk's make is a
 * driver's business (drivers/index.js); the names and units here are the same for all (lib/model.js). Several desks are several
 * of these, and none knows of another (backend.js).
 *
 * The desk is the truth. Connecting reads it and publishes what it says; nothing held here is ever sent to a desk that
 * comes (back) online, because a level that jumps in a room is dangerous. So the mirrored keys are not persisted, a set
 * without a connected desk is refused at once instead of kept for later, and the only writes a desk ever receives are a
 * set request and the commands.
 *
 *   KV      <kind>/<n>/<leaf>  the mirror: what the desk last reported
 *           vca/<n>/…          the DCAs made here, and `balance` what they need to remember (vcas.js)
 *           layer/<id>         a layer made here (lib/layers.js)
 *           about              what the desk has: its strips and what they can do (lib/model.js)
 *           status             { state, address, type, name, model, firmware, serial, locked, error }
 *           scenes             { show, index, active, list: [{ index, name }] }
 *           def/<kind>/<n>     { "<leaf>": JSON Schema } of a strip somebody has open
 *   tokens  @open/<kind>/<n>/* a view of that strip: all its parameters are mirrored while one is held
 *           @watch/*           a view of the meters: they are asked for while one is held
 *           @watchfx/*         a view of the effect units' meters, likewise
 *           @watchrta/*        a view of the spectrum, likewise
 *   stream  @meter             a frame of every strip's levels (lib/model.js), about 20 times a second
 *           @fxmeter           a frame of every effect unit's
 *           @rta               a frame of the desk's spectrum (lib/model.js), as often as the desk sends one
 *   request @apply             { strip, values: { "<leaf>": value } } → { set, refused: [leaf], before }: a copy, a preset, or the
 *                              undo of either, which is the same with `before`
 *           @alone             { param, value }: a set that takes no linked fader or send along: a musician's, who moves their own
 *                              mix and nobody else's channels
 */
import { setTimeout as delay } from 'node:timers/promises';
import { fail } from '@studio/codes';
import { SHAPES, partOf } from './lib/parts.js';
import { METERING, PATCH, RTA, check, deskKey, hasStrip, meterFrame, mirrorOf, ofDesk, opens, parseStrip, stripOf, took, withVcas } from './lib/model.js';
import { createVcas } from './vcas.js';

const LAYER = /^layer\/[^/]+$/;
const BACKOFF_MS = [500, 1000, 2000, 4000, 8000];
/** Reports are written together this often: a surface fader sends far more of them than a screen can show. */
const FLUSH_MS = 25;
/** A strip stays loaded this long after its last view went, so stepping through strips and back asks the desk once. */
const LINGER_MS = 3000;
/** After a scene, once the desk has settled, everything is read again: it may or may not report each change. */
const SETTLE_MS = 300;
const METER_MS = 50;
/** A frame of levels or of the spectrum that stays the same, a silent one, is sent this seldom: often enough for a view that has just opened. */
const REPEAT_MS = 1000;
/** A processor whose model changed has its other parameters by then (the WING driver learns them anew after 100 ms). */
const RESHAPE_MS = 250;
/** Settings of one strip on their way at once: a desk on UDP drops what it cannot take. */
const AT_ONCE = 8;

/** `fn` for every item, some at once. */
async function inChunks(list, fn) {
  for (let at = 0; at < list.length; at += AT_ONCE) await Promise.all(list.slice(at, at + AT_ONCE).map(fn));
}

/** `id`: the desk's own, which its keys begin with. Nothing happens before `use(record)`. */
export function createDesk(id, { bus, kv, params, log, warn }) {
  let core = new Set(); // what the mixer shows of this desk
  const extra = new Set(); // parameters a set named that no view mirrors (a cue switching an EQ on)
  const open = new Map(); // `ch/1` → { tokens, timer, params, desk: the session it was read from }
  const dirty = new Map(); // parameter → value reported and not written yet
  const setting = new Set(); // parameters a set is waiting for: their reports are written once it is settled
  let session = null; // the connected desk, once it has been read
  let status = {};
  let flushing = null;
  let resyncing = null;
  let listing = null;

  let name = id; // what the operator calls it

  const key = (param) => deskKey(id, param);
  const get = (param) => params.get(key(param));
  const same = (param, value) => {
    const held = get(param);
    return held === value || (typeof value === 'object' && JSON.stringify(held) === JSON.stringify(value));
  };
  const put = (param, value) => (same(param, value) ? null : params.set(key(param), value));
  const drop = (param) => params.delete(key(param));
  const setStatus = (next) => put('status', (status = next));

  // ── the desk's reports ──

  const mirrored = (param) => core.has(param) || extra.has(param) || open.get(stripOf(param))?.params.has(param) === true;

  async function flush() {
    clearTimeout(flushing);
    flushing = null;
    const writes = [];
    for (const [param, value] of dirty) {
      if (setting.has(param)) continue;
      dirty.delete(param);
      if (!mirrored(param)) continue;
      writes.push(put(param, value));
      vcas.heard(param, value);
    }
    await Promise.all(writes);
    if (dirty.size) flushSoon();
  }
  const flushSoon = () => (flushing ??= setTimeout(() => flush().catch((err) => warn(err.message)), FLUSH_MS));

  function onReport(param, value) {
    if (!mirrored(param)) return;
    params.heard(key(param), value);
    dirty.set(param, value);
    flushSoon();
  }

  const vcas = createVcas({
    get,
    put,
    drop,
    warn,
    inChunks,
    writable,
    about: () => session?.desk,
    async write(param, value) {
      const got = await set(param, value, get(param), { mirror: false });
      await put(param, got);
      return got;
    },
  });
  const ready = params.start().then(() => vcas.start()); // the desk's stored values are known

  const readAll = (desk) => desk.sync([...new Set([...core, ...extra, ...[...open.values()].flatMap((o) => [...o.params])])]);

  let changing = 0; // when the desk last said that everything may be otherwise, until it has been read
  function onEvent(what, strip) {
    if (!session) return;
    if (what === 'locked') setStatus({ ...status, locked: session.locked });
    if (what === 'shape') reshaped(strip).catch(() => {});
    if (what === 'desk') renew();
    if (what === 'scene' || what === 'scenes') {
      clearTimeout(listing);
      listing = setTimeout(() => session && publishScenes().catch(() => {}), 50);
    }
    if (what === 'scene' || what === 'moved') {
      clearTimeout(resyncing);
      changing ||= Date.now();
      resyncing = setTimeout(async () => {
        if (!session) return;
        const since = changing;
        changing = 0;
        try {
          await readAll(session);
          await flush();
          if (session) await vcas.settled(since);
        } catch {
          /* the desk went away: it is read when it is back */
        }
      }, SETTLE_MS);
    }
  }

  async function publishScenes(desk = session) {
    const { show, index, list } = await desk.scenes();
    await put('scenes', { show, active: list.find((s) => s.index === index)?.name ?? '', list, ...(index !== null && { index }) });
  }

  // ── connection ──

  /** Everything the mixer needs of a session, and none of what another desk, or strips that are gone, left here. */
  async function sync(desk) {
    let about;
    do {
      about = desk.desk;
      core = new Set(mirrorOf(about));
      for (const param of extra) if (!opens(about, stripOf(param)) && !hasStrip(about, ...parseStrip(stripOf(param)))) extra.delete(param);
      await put('about', withVcas(about));
      await readAll(desk);
      await Promise.all([...open.keys()].map((strip) => load(strip, desk)));
      await flush();
      const stale = params.entries(key('')).map(([one]) => ofDesk(one)[1]).filter((param) => stripOf(param) && !vcas.owns(param) && !mirrored(param));
      await Promise.all(stale.map(drop));
      await publishScenes(desk);
    } while (desk.desk !== about); // it changed meanwhile
  }

  let renewing = Promise.resolve();
  /** The desk has other strips now: they are read, and the ones that are gone go from here too. What stays is not touched. */
  function renew() {
    const desk = session;
    renewing = renewing
      .then(async () => {
        if (session !== desk) return;
        streams.forEach((stream) => stream.pause()); // a frame says nothing of whose levels it has: the panels learn that first
        await sync(desk);
        if (session === desk) await vcas.connected(`${status.type} ${status.address}`);
      })
      .catch((err) => session === desk && warn(err.message)) // otherwise it went away, and is read when it is back
      .then(() => streams.forEach((stream) => stream.update()));
  }

  /** Keeps `address` connected until `signal`: every attempt is a new session that starts by reading the desk. */
  async function follow(driver, { host, port }, signal) {
    await ready;
    const known = { type: driver.type, address: port === driver.port ? host : `${host}:${port}` };
    let attempt = 0;
    let error = '';
    while (!signal.aborted) {
      let desk = null;
      const lost = Promise.withResolvers();
      const stop = () => desk?.close('stopped');
      try {
        await setStatus({ state: 'connecting', ...known, error });
        desk = await driver.connect({ host, port, bus, kv, onReport, onEvent, onClose: lost.resolve, warn });
        signal.addEventListener('abort', stop);
        if (signal.aborted) stop();
        await setStatus({ state: 'syncing', ...known, error: '' });
        await sync(desk);
        session = desk;
        // Opened after `sync` had read the open ones: until now there was no session to read them from.
        await Promise.all([...open].filter(([, entry]) => entry.desk !== desk).map(([strip]) => load(strip, desk)));
        await vcas.connected(`${known.type} ${known.address}`);
        attempt = 0;
        const { identity } = desk;
        log(`${name}: connected to ${identity.name || known.address} (${identity.model}${identity.firmware && `, firmware ${identity.firmware}`})`);
        await setStatus({ state: 'online', ...known, ...identity, locked: desk.locked, error: '' });
        streams.forEach((stream) => stream.update());
        error = await lost.promise;
      } catch (err) {
        error = err.message;
        desk?.close(error);
      }
      signal.removeEventListener('abort', stop);
      session = null;
      dirty.clear();
      streams.forEach((stream) => stream.update());
      if (signal.aborted) return;
      if (attempt === 0) warn(`${name}, ${known.address}: ${error}`);
      await setStatus({ state: 'offline', ...known, error });
      await delay(BACKOFF_MS[Math.min(attempt++, BACKOFF_MS.length - 1)], null, { signal }).catch(() => {});
    }
  }

  let following = null; // { of, stop, done }
  /** Lets go of the desk. What it last said stays, marked as offline. */
  async function leave() {
    if (!following) return;
    const { of, stop, done } = following;
    following = null;
    stop.abort();
    await done;
    await setStatus({ state: 'offline', type: of.type, address: of.address, error: '' });
  }

  // ── writes ──

  /** The desk to write to now, or the refusal. */
  function writable() {
    if (!session) throw fail('offline', `${name} is not connected`);
    if (session.locked) throw fail('busy', `${name} is locked for remote control`);
    return session;
  }

  /**
   * Sets one parameter and returns what the desk holds afterwards; a desk that kept its value refuses the set. `mirror`: one no
   * view shows is mirrored from now on, since somebody named its key.
   */
  async function set(param, value, before, { mirror = true } = {}) {
    const desk = writable();
    let schema = await desk.define(param);
    if (schema?.readOnly) schema = await desk.define(param, { fresh: true }); // no fixed property on every desk
    if (!schema) throw fail('not-found', `the desk has no ${param}`);
    if (schema.readOnly) throw fail('read-only', `${param} is read-only on the desk now`);
    check(param, schema, value);
    if (mirror && !mirrored(param)) extra.add(param);
    setting.add(param);
    try {
      let got = await desk.write(param, value);
      const kept = () => got === undefined || (JSON.stringify(got) === JSON.stringify(before) && !took(schema, value, got));
      if (kept()) {
        await delay(100);
        got = await desk.read(param);
        if (kept()) throw fail('failed', got === undefined ? `the desk did not answer for ${param}` : `the desk kept its value of ${param}`);
      }
      return got;
    } finally {
      setting.delete(param);
    }
  }

  /** A set of one of the desk's keys, by an operator or a cue. */
  async function change(param, value, { deleted, previous }) {
    if (LAYER.test(param)) return; // a document of the show: the schema has checked it
    if (vcas.owns(param)) return vcas.set(param, value, deleted);
    if (deleted || !stripOf(param)) throw fail('unsupported', `${param} is not a parameter of a strip`);
    const got = (await vcas.follow(param, value, previous)) ?? (await set(param, value, previous));
    if (!same(param, got)) await params.set(key(param), got);
    vcas.heard(param, got);
    if (stripOf(param) === RTA && session) await heard(session);
  }
  /** Throws when a set could not reach the desk now, or it has no such thing: the show check asks this before GO. */
  async function checkSet(param) {
    if (!stripOf(param)) return;
    if (vcas.owns(param) && !/\/(fader|mute)$/.test(param)) return; // who is in a VCA can be said while the desk is away
    const desk = writable();
    if (!vcas.owns(param) && !(await desk.define(param))) throw fail('not-found', `${name} has no ${param}`);
  }

  // ── many settings at once ──

  /**
   * Puts settings on a strip. What it does not have, or not in that range or choice, is left out and named, never bent to
   * fit. Switches that go off do so first and those that come on last, so no half-set processor is heard; a model goes before
   * its parameters. `before` is everything the touched parts held.
   */
  async function apply(strip, values) {
    const desk = writable();
    if (!opens(desk.desk, strip)) throw fail('not-found', `the desk has no ${strip} to set up`);
    const wanted = Object.entries(values).filter(([leaf]) => partOf(leaf));
    const parts = new Set(wanted.map(([leaf]) => partOf(leaf)));
    const paramOf = (leaf) => `${strip}/${leaf}`;
    let has = await desk.detail(strip);
    const before = {};
    await inChunks([...has].filter(([, schema]) => !schema.readOnly), async ([param]) => {
      const leaf = param.slice(strip.length + 1);
      if (!parts.has(partOf(leaf)) || (partOf(leaf) === 'patch' && !(leaf in values))) return; // one output has nothing to do with the next
      const value = await desk.read(param);
      if (value !== undefined) before[leaf] = value;
    });
    const refused = [];
    let count = 0;
    let reshaped = false;
    const send = async ([leaf, value]) => {
      const param = paramOf(leaf);
      if (!reshaped && JSON.stringify(before[leaf]) === JSON.stringify(value)) return;
      if (!has.has(param)) return void refused.push(leaf);
      try {
        const got = await set(param, value, reshaped ? undefined : before[leaf], { mirror: false });
        if (mirrored(param)) await put(param, got);
        count++;
      } catch (err) {
        if (session !== desk || desk.locked) throw err; // the desk went away: the rest has nowhere to go
        refused.push(leaf);
      }
    };
    const shapes = wanted.filter(([leaf]) => SHAPES.test(leaf));
    let rest = wanted.filter(([leaf]) => !SHAPES.test(leaf));
    // An output that names its source in two, a group and a number, would pass one nobody chose between them: it takes both
    // or neither, and is off meanwhile.
    const inputOf = (leaf) => leaf.replace(/group$/, 'input');
    const pairs = rest.filter(([leaf, value]) => /^to\/.+\/group$/.test(leaf) && value !== before[leaf] && inputOf(leaf) in values && values[inputOf(leaf)] !== before[inputOf(leaf)]);
    const paired = new Set(pairs.flatMap(([leaf]) => [leaf, inputOf(leaf)]));
    await inChunks(pairs, async ([group, value]) => {
      const input = inputOf(group);
      const to = async (leaf, next, from) => {
        const param = paramOf(leaf);
        const got = await set(param, next, from, { mirror: false });
        if (mirrored(param)) await put(param, got);
        if (got !== next) throw fail('failed', `the desk did not take ${param}`);
      };
      let touched = false;
      try {
        for (const leaf of [group, input]) check(leaf, has.get(paramOf(leaf)) ?? { enum: [] }, values[leaf]);
        touched = true;
        if (before[group] !== 'OFF') await to(group, 'OFF', before[group]);
        await to(input, values[input], before[input]);
        if (value !== 'OFF') await to(group, value, 'OFF');
        count += 2;
      } catch (err) {
        if (session !== desk || desk.locked) throw err; // an output that is off now stays off: better than a signal nobody chose
        refused.push(group, input);
        if (touched) await to(input, before[input]).then(() => to(group, before[group])).catch(() => {});
      }
    });
    rest = rest.filter(([leaf]) => !paired.has(leaf));
    await inChunks(rest.filter(([, value]) => value === false), send);
    await inChunks(shapes, send);
    // A model the desk does not have there takes its settings with it: the one that stays may use the same names.
    const without = shapes.map(([leaf]) => leaf).filter((leaf) => refused.includes(leaf) && /(^|\/)model$/.test(leaf)).map((leaf) => leaf.slice(0, -'model'.length));
    const lost = ([leaf]) => without.some((node) => leaf.startsWith(node));
    refused.push(...rest.filter(lost).map(([leaf]) => leaf).filter((leaf) => !refused.includes(leaf)));
    rest = rest.filter((entry) => !lost(entry));
    if (shapes.some(([leaf, value]) => before[leaf] !== value && !refused.includes(leaf))) {
      await delay(RESHAPE_MS);
      reshaped = true; // what the processor holds now is its new model's own
      has = await desk.detail(strip);
    }
    await inChunks(rest.filter(([, value]) => typeof value !== 'boolean'), send);
    await inChunks(rest.filter(([, value]) => value === true), send);
    return { set: count, refused: refused.sort(), before };
  }

  // One strip after another: two copies at once would mix their settings.
  let applying = Promise.resolve();
  const applyInTurn = (strip, values) => {
    const done = applying.then(() => apply(strip, values));
    applying = done.catch(() => {});
    return done;
  };
  const stopApply = bus.serve(key('@apply'), async (query) => {
    const { strip, values } = query ?? {};
    if (stripOf(`${strip}/`) !== strip || !values || typeof values !== 'object' || Array.isArray(values)) throw fail('invalid', 'expects { strip, values }');
    return applyInTurn(strip, values);
  });

  const stopAlone = bus.serve(key('@alone'), async (query) => {
    const { param, value } = query ?? {};
    if (typeof param !== 'string' || !stripOf(param) || vcas.owns(param)) throw fail('invalid', 'expects { param, value } of a strip');
    const got = await set(param, value, get(param));
    await put(param, got);
    vcas.heard(param, got);
    return got;
  });

  // ── a strip in detail ──

  async function load(strip, desk = session) {
    const entry = open.get(strip);
    if (!desk || !entry) return;
    const found = opens(desk.desk, strip) ? await desk.detail(strip) : null;
    if (open.get(strip) !== entry) return; // closed meanwhile
    entry.desk = desk;
    const before = entry.params;
    entry.params = new Set(found?.keys());
    if (!found) return void (await Promise.all([dropKeys([...before]), dropDef(strip)]));
    await Promise.all([...found.keys()].map((param) => desk.read(param)));
    await flush();
    await dropKeys([...before].filter((param) => !entry.params.has(param)));
    await put(`def/${strip}`, Object.fromEntries([...found].map(([param, schema]) => [param.slice(strip.length + 1), schema])));
  }

  /** The strip, or any of them (null: the blocks behind the inputs changed), has other parameters now: what a view shows is loaded anew, and one a cue once set is no longer mirrored when it is gone. */
  async function reshaped(strip) {
    if (!strip) {
      const strips = new Set([...open.keys(), ...[...extra].map(stripOf)].filter((id) => !id.startsWith(`${PATCH}/`)));
      return void (await Promise.all([...strips].map((id) => reshaped(id))));
    }
    for (const param of [...extra].filter((p) => stripOf(p) === strip)) if (session && !(await session.define(param))) extra.delete(param) && !mirrored(param) && (await dropKeys([param]));
    await load(strip);
  }

  const dropDef = (strip) => get(`def/${strip}`) && drop(`def/${strip}`);
  const dropKeys = (list) => Promise.all(list.filter((param) => !mirrored(param) && get(param) !== undefined).map(drop));

  const offOpen = bus.alive(key('@open/*/*/*'), (token, alive) => {
    const strip = token.split('/').slice(3, 5).join('/');
    if (!stripOf(`${strip}/`)) return;
    let entry = open.get(strip);
    if (alive) {
      clearTimeout(entry?.timer);
      if (entry) return void entry.tokens.add(token);
      open.set(strip, { tokens: new Set([token]), params: new Set(), timer: null });
      load(strip).catch((err) => session && warn(`${strip}: ${err.message}`));
    } else if (entry?.tokens.delete(token) && !entry.tokens.size)
      entry.timer = setTimeout(() => {
        open.delete(strip);
        Promise.all([dropKeys([...entry.params]), dropDef(strip)]).catch((err) => warn(err.message));
      }, LINGER_MS);
  });

  // ── meters ──

  /** Something the desk sends all the time, asked for while somebody holds a token of `pattern`: `start(desk)` → stop, or null. */
  function whileWatched(pattern, start) {
    const watchers = new Set();
    let running = null; // { desk, stop }
    const pause = () => {
      running?.stop?.();
      running = null;
    };
    const update = () => {
      if (running && (running.desk !== session || !watchers.size)) pause();
      if (!running && session && watchers.size) running = { desk: session, stop: start(session) };
    };
    const off = bus.alive(pattern, (token, alive) => {
      if (alive) watchers.add(token);
      else watchers.delete(token);
      update();
    });
    return { update, pause, off };
  }

  /** Publishes frames on `stream`; one that is the same as the last goes out once a second, for who has just begun to listen. */
  function publisher(stream) {
    let last = null;
    let sent = 0;
    return (bytes) => {
      const now = Date.now();
      if (last && now - sent < REPEAT_MS && Buffer.compare(last, bytes) === 0) return;
      last = bytes;
      sent = now;
      bus.publish(stream, bytes, { qos: 'stream' });
    };
  }

  const metered = Object.values(METERING).map((metering) =>
    whileWatched(key(`${metering.watch}/*`), (desk) => {
      if (!desk[metering.run]) return null;
      const frame = meterFrame(desk.desk, metering);
      const publish = publisher(key(metering.stream));
      let fresh = false;
      // A desk may send its meters in several parts: they go out as one frame.
      const stop = desk[metering.run]((levels) => {
        for (const [kind, n, values] of levels) frame.set(kind, n, values);
        fresh = true;
      });
      const timer = setInterval(() => {
        if (fresh) publish(frame.bytes());
        fresh = false;
      }, METER_MS);
      return () => {
        clearInterval(timer);
        stop();
      };
    }),
  );

  /** What the analyser listens to, asked for: a desk whose own screens move it may not tell. */
  const heard = (desk) => Promise.all((desk.desk.rta?.has ?? []).filter((leaf) => leaf.startsWith('now')).map((leaf) => desk.read(`${RTA}/${leaf}`))).catch(() => {});
  const spectrum = whileWatched(key('@watchrta/*'), (desk) => {
    if (!desk.spectrum) return null;
    const stop = desk.spectrum(publisher(key('@rta')));
    const timer = setInterval(() => heard(desk), REPEAT_MS);
    return () => {
      clearInterval(timer);
      stop();
    };
  });

  const streams = [...metered, spectrum];

  // ── scenes and mutes, as commands ──

  // One at a time: a toggle reads the desk first, so two quick presses are two changes.
  let turn = Promise.resolve();
  const inTurn = (fn) => (...args) => {
    const done = turn.then(() => fn(...args));
    turn = done.catch(() => {});
    return done;
  };
  /** Mutes, or opens with `on: false`, a strip or group; without `on`, whichever it is not. */
  const mute = inTurn(async (kind, n, on) => {
    const param = `${kind}/${n}/mute`;
    const desk = writable();
    if (!hasStrip(desk.desk, kind, n)) throw fail('not-found', `${name} has no ${param}`);
    const before = await desk.read(param);
    if (before === undefined) throw fail('failed', `${name} did not say whether ${param} is on`);
    await put(param, await set(param, on ?? !before, before));
  });
  /** `pick(scenes, { min, max, names })` → the number of the scene to recall, from the list the desk has now. */
  const recall = inTurn(async (pick) => {
    const desk = writable();
    if (!desk.desk.scenes) throw fail('unsupported', `${name} has no scenes`);
    await publishScenes(desk);
    await desk.recall(pick(get('scenes'), desk.desk.scenes));
  });

  const polling = setInterval(() => session?.pollScenes && publishScenes().catch(() => {}), 10_000);

  return {
    get name() {
      return name;
    },
    /** What the desk has, while it is connected. */
    get about() {
      return session?.desk ?? null;
    },
    get,
    /** Connects to where the record says: `driver` at `target`. Another name alone changes nothing. */
    async use({ name: called, type, address }, driver, target) {
      name = called || id;
      if (following?.of.type === type && following.of.address === address) return;
      await leave();
      const stop = new AbortController();
      if (!get('scenes')) await put('scenes', { show: '', active: '', list: [] });
      await setStatus({ state: 'connecting', type, address, error: '' });
      following = { of: { type, address }, stop, done: follow(driver, target, stop.signal) };
    },
    change,
    check: checkSet,
    /** The definition of a parameter, or null for one the desk has not; it throws while it is away. */
    async schema(param) {
      if (vcas.owns(param)) return vcas.schema(param);
      if (!session) throw fail('offline', `${name} is not connected`);
      return stripOf(param) ? session.define(param) : null;
    },
    apply: applyInTurn,
    mute,
    recall,
    /** Lets go of the desk and of everything served for it. */
    async stop() {
      clearInterval(polling);
      clearTimeout(listing);
      clearTimeout(resyncing);
      offOpen();
      streams.forEach((stream) => stream.off());
      stopApply();
      stopAlone();
      await leave();
      for (const { timer } of open.values()) clearTimeout(timer);
    },
  };
}
