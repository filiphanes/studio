/**
 * The audio backend: one mixing desk mirrored into `audio/**`, and every set of those keys passed on to it. The desk's make is a
 * driver's business (drivers/index.js); the names and units here are the same for all (lib/model.js).
 *
 * The desk is the truth. Connecting reads it and publishes what it says; nothing held here is ever sent to a desk that
 * comes (back) online, because a level that jumps in a room is dangerous. So the mirrored keys are not persisted, a set
 * without a connected desk is refused at once instead of kept for later, and the only writes a desk ever receives are a
 * set request and the commands.
 *
 *   KV      audio/<kind>/<n>/<leaf>  the mirror: what the desk last reported
 *           audio/vca/<n>/…          the DCAs made here, and audio/balance what they need to remember (vcas.js)
 *           audio/desk               what the desk has: its strips and what they can do (lib/model.js)
 *           audio/status             { state, address, type, name, model, firmware, serial, locked, error }
 *           audio/scenes             { show, index, active, list: [{ index, name }] }
 *           audio/def/<kind>/<n>     { "<leaf>": JSON Schema } of a strip somebody has open
 *   tokens  audio/@open/<kind>/<n>/* a view of that strip: all its parameters are mirrored while one is held
 *           audio/@watch/*           a view of the meters: they are asked for while one is held
 *           audio/@watchfx/*         a view of the effect units' meters, likewise
 *           audio/@watchrta/*        a view of the spectrum, likewise
 *   stream  audio/@meter             a frame of every strip's levels (lib/model.js), about 20 times a second
 *           audio/@fxmeter           a frame of every effect unit's
 *           audio/@rta               a frame of the desk's spectrum (lib/model.js), as often as the desk sends one
 *   request audio/@discover          { address } or { network: true } → { desks } that answer: one host, or every network
 *                                    this machine is on, which only an operator's press may ask for
 *           audio/@schema            the JSON Schema of one parameter, for the cue editor
 *           audio/@apply             { strip, values: { "<leaf>": value } } → { set, refused: [leaf], before }: a copy, a preset, or the
 *                                    undo of either, which is the same with `before`
 *           audio/@alone             { key, value }: a set that takes no linked fader or send along: a musician's, who moves their own
 *                                    mix and nobody else's channels
 *           audio/@scenes, @presets, @strips     { q } → what a text field completes
 *   config  config/audio/desk        { type, address: "host[:port]" }
 *           config/audio/presets/<id> { name, desk, values }: settings of a strip (lib/parts.js)
 */
import dgram from 'node:dgram';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { fail } from '../../public/codes.js';
import { DRIVERS } from './drivers/index.js';
import { PRESETS, SHAPES, partOf } from './lib/parts.js';
import { METERING, PATCH, PREFIX, RACK, RTA, check, detailed, meterFrame, mirrorOf, opens, stripLabel, stripOf, took, withVcas } from './lib/model.js';
import { createVcas } from './vcas.js';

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

/** `host[:port]` as { host, port }, or null; `port` is the one of the desk's driver. */
export function parseAddress(address, port) {
  const m = /^\s*([A-Za-z0-9.-]+)(?::(\d{1,5}))?\s*$/.exec(address ?? '');
  const at = Number(m?.[2] ?? port);
  return m && at > 0 && at < 65536 ? { host: m[1], port: at } : null;
}

/** The IPv4 broadcast address of every network this machine is on: a show machine has several. */
export function broadcastAddresses(interfaces = os.networkInterfaces()) {
  const out = new Set();
  for (const { family, internal, address, netmask } of Object.values(interfaces).flat())
    if (family === 'IPv4' && !internal) {
      const mask = netmask.split('.').map(Number);
      out.add(address.split('.').map((part, i) => (Number(part) & mask[i]) | (~mask[i] & 255)).join('.'));
    }
  return [...out];
}

export async function activate({ bus, kv, params, commands, log, warn }) {
  let core = new Set(); // what the mixer shows of this desk
  const extra = new Set(); // parameters a set named that no view mirrors (a cue switching an EQ on)
  const open = new Map(); // `ch/1` → { tokens, timer, params }
  const dirty = new Map(); // parameter → value reported and not written yet
  const setting = new Set(); // parameters a set is waiting for: their reports are written once it is settled
  let session = null; // the connected desk, once it has been read
  let status = {};
  let flushing = null;
  let resyncing = null;
  let listing = null;

  const same = (key, value) => {
    const held = params.get(key);
    return held === value || (typeof value === 'object' && JSON.stringify(held) === JSON.stringify(value));
  };
  const put = (key, value) => (same(key, value) ? null : params.set(key, value));
  const setStatus = (next) => put('audio/status', (status = next));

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
      writes.push(put(PREFIX + param, value));
      vcas.heard(param, value);
    }
    await Promise.all(writes);
    if (dirty.size) flushSoon();
  }
  const flushSoon = () => (flushing ??= setTimeout(() => flush().catch((err) => warn(err.message)), FLUSH_MS));

  function onReport(param, value) {
    if (!mirrored(param)) return;
    dirty.set(param, value);
    flushSoon();
  }

  const vcas = createVcas({
    params,
    put,
    warn,
    inChunks,
    writable,
    about: () => session?.desk,
    async write(param, value) {
      const got = await set(param, value, params.get(PREFIX + param), { mirror: false });
      await put(PREFIX + param, got);
      return got;
    },
  });

  const readAll = (desk) => desk.sync([...new Set([...core, ...extra, ...[...open.values()].flatMap((o) => [...o.params])])]);

  let changing = 0; // when the desk last said that everything may be otherwise, until it has been read
  function onEvent(what, strip) {
    if (!session) return;
    if (what === 'locked') setStatus({ ...status, locked: session.locked });
    if (what === 'shape') reshaped(strip).catch(() => {});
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
    await put('audio/scenes', { show, active: list.find((s) => s.index === index)?.name ?? '', list, ...(index !== null && { index }) });
  }

  // ── connection ──

  /** Everything the mixer needs of a new session, and none of what another desk left here. */
  async function sync(desk) {
    core = new Set(mirrorOf(desk.desk));
    await put('audio/desk', withVcas(desk.desk));
    await readAll(desk);
    await Promise.all([...open.keys()].map((strip) => load(strip, desk)));
    await flush();
    const stale = params.entries(PREFIX).filter(([key]) => stripOf(key) && !vcas.owns(key) && !mirrored(key.slice(PREFIX.length)));
    await Promise.all(stale.map(([key]) => params.delete(key)));
    await publishScenes(desk);
  }

  /** Keeps `address` connected until `signal`: every attempt is a new session that starts by reading the desk. */
  async function follow(driver, { host, port }, signal) {
    const known = { type: driver.type, address: port === driver.port ? host : `${host}:${port}` };
    let attempt = 0;
    let error = '';
    while (!signal.aborted) {
      let desk = null;
      const lost = Promise.withResolvers();
      const stop = () => desk?.close('stopped');
      try {
        await setStatus({ state: 'connecting', ...known, error });
        desk = await driver.connect({ host, port, onReport, onEvent, onClose: lost.resolve, warn });
        signal.addEventListener('abort', stop);
        if (signal.aborted) stop();
        await setStatus({ state: 'syncing', ...known, error: '' });
        await sync(desk);
        session = desk;
        await vcas.connected(`${known.type} ${known.address}`);
        attempt = 0;
        const { identity } = desk;
        log(`connected to ${identity.name || known.address} (${identity.model}${identity.firmware && `, firmware ${identity.firmware}`})`);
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
      if (attempt === 0) warn(`${known.address}: ${error}`);
      await setStatus({ state: 'offline', ...known, error });
      await delay(BACKOFF_MS[Math.min(attempt++, BACKOFF_MS.length - 1)], null, { signal }).catch(() => {});
    }
  }

  let following = null; // { stop, done }
  async function useDesk({ type, address }) {
    following?.stop.abort();
    await following?.done;
    following = null;
    if (!address) return setStatus({ state: 'unset' });
    const driver = DRIVERS.find((d) => d.type === type);
    const target = driver && parseAddress(address, driver.port);
    if (!target) return setStatus({ state: 'offline', address, type, error: driver ? 'the address is not valid' : `there is no driver for ${type}` });
    const stop = new AbortController();
    following = { stop, done: follow(driver, target, stop.signal) };
  }

  // ── writes ──

  /** The desk to write to now, or the refusal. */
  function writable() {
    if (!session) throw fail('offline', status.state === 'unset' ? 'no desk is set' : 'the desk is not connected');
    if (session.locked) throw fail('busy', 'the desk is locked for remote control');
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
        if (kept()) throw fail('failed', `the desk kept its value of ${param}`);
      }
      return got;
    } finally {
      setting.delete(param);
    }
  }

  params.on('audio/**', async (value, { key, initial, own, deleted, previous }) => {
    if (initial || own) return; // what the desk said, or an earlier process heard: never sent back
    if (vcas.owns(key)) return vcas.set(key, value, deleted);
    if (deleted || !stripOf(key)) throw fail('unsupported', `${key} is not a parameter of a strip`);
    const param = key.slice(PREFIX.length);
    const got = (await vcas.follow(param, value, previous)) ?? (await set(param, value, previous));
    if (!same(key, got)) await params.set(key, got);
    vcas.heard(param, got);
    if (stripOf(key) === RTA && session) await heard(session);
  });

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
        if (mirrored(param)) await put(PREFIX + param, got);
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
        if (mirrored(param)) await put(PREFIX + param, got);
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
  const stopApply = bus.serve('audio/@apply', async (query) => {
    const { strip, values } = query ?? {};
    if (stripOf(`${strip}/`) !== strip || !values || typeof values !== 'object' || Array.isArray(values)) throw fail('invalid', 'expects { strip, values }');
    return applyInTurn(strip, values);
  });

  const stopAlone = bus.serve('audio/@alone', async (query) => {
    const { key, value } = query ?? {};
    if (typeof key !== 'string' || !key.startsWith(PREFIX) || !stripOf(key) || vcas.owns(key)) throw fail('invalid', 'expects { key, value } of a strip');
    const param = key.slice(PREFIX.length);
    const got = await set(param, value, params.get(key));
    await put(key, got);
    vcas.heard(param, got);
    return got;
  });

  // ── a strip in detail ──

  async function load(strip, desk = session) {
    const entry = open.get(strip);
    if (!desk || !entry || !opens(desk.desk, strip)) return;
    const found = await desk.detail(strip);
    if (open.get(strip) !== entry) return; // closed meanwhile
    const before = entry.params;
    entry.params = new Set(found.keys());
    await Promise.all([...found.keys()].map((param) => desk.read(param)));
    await flush();
    await dropKeys([...before].filter((param) => !entry.params.has(param)));
    await put(`audio/def/${strip}`, Object.fromEntries([...found].map(([param, schema]) => [param.slice(strip.length + 1), schema])));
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

  const dropKeys = (list) => Promise.all(list.filter((param) => !mirrored(param) && params.get(PREFIX + param) !== undefined).map((param) => params.delete(PREFIX + param)));

  const offOpen = bus.alive('audio/@open/*/*/*', (token, alive) => {
    const strip = token.split('/').slice(2, 4).join('/');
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
        Promise.all([dropKeys([...entry.params]), params.get(`audio/def/${strip}`) && params.delete(`audio/def/${strip}`)]).catch((err) => warn(err.message));
      }, LINGER_MS);
  });

  // ── meters ──

  /** Something the desk sends all the time, asked for while somebody holds a token of `pattern`: `start(desk)` → stop, or null. */
  function whileWatched(pattern, start) {
    const watchers = new Set();
    let running = null; // { desk, stop }
    const update = () => {
      if (running && (running.desk !== session || !watchers.size)) {
        running.stop?.();
        running = null;
      }
      if (!running && session && watchers.size) running = { desk: session, stop: start(session) };
    };
    const off = bus.alive(pattern, (token, alive) => {
      if (alive) watchers.add(token);
      else watchers.delete(token);
      update();
    });
    return { update, off };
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
    whileWatched(`${metering.watch}/*`, (desk) => {
      if (!desk[metering.run]) return null;
      const frame = meterFrame(desk.desk, metering);
      const publish = publisher(metering.stream);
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
  const spectrum = whileWatched('audio/@watchrta/*', (desk) => {
    if (!desk.spectrum) return null;
    const stop = desk.spectrum(publisher('audio/@rta'));
    const timer = setInterval(() => heard(desk), REPEAT_MS);
    return () => {
      clearInterval(timer);
      stop();
    };
  });

  const streams = [...metered, spectrum];

  // ── requests ──

  const stopDiscover = bus.serve('audio/@discover', async (query) => {
    const { address, network } = query ?? {};
    if (!parseAddress(address, 1) && network !== true) throw fail('invalid', 'expects { address } or { network: true }');
    const found = new Map();
    const socket = dgram.createSocket('udp4');
    socket.on('error', (err) => warn(`discovery: ${err.message}`));
    socket.on('message', (msg, from) => {
      for (const driver of DRIVERS) {
        // The address it answered from is one that reaches it; the one it names may belong to its other network.
        const desk = driver.parseProbe?.(msg);
        if (desk) found.set(from.address, { ...desk, address: from.port === driver.port ? from.address : `${from.address}:${from.port}` });
      }
    });
    await new Promise((resolve) => socket.bind(0, resolve));
    const hosts = network === true ? broadcastAddresses() : [address];
    if (network === true) socket.setBroadcast(true);
    for (const { port, packet } of DRIVERS.flatMap((d) => d.probes ?? []))
      for (const to of hosts.map((host) => parseAddress(host, port))) socket.send(packet, to.port, to.host, (err) => err && warn(`discovery on ${to.host}: ${err.message}`));
    await delay(1000);
    socket.close();
    return { desks: [...found.values()] };
  });

  const stopSchema = bus.serve('audio/@schema', async (query) => {
    const address = query?.address;
    const param = typeof address === 'string' && stripOf(address) ? address.slice(PREFIX.length) : null;
    const schema = !param ? null : vcas.owns(address) ? vcas.schema(param) : session ? await session.define(param) : null;
    if (!schema) throw fail(session ? 'not-found' : 'offline', `no definition of ${address}`);
    return { schema };
  });

  const stopSceneNames = bus.serve('audio/@scenes', (query) => ({
    items: (params.get('audio/scenes')?.list ?? []).map(({ name }) => name).filter((name) => name.toLowerCase().includes(String(query?.q ?? '').toLowerCase())).map((value) => ({ value })),
  }));

  const stopPresetNames = bus.serve('audio/@presets', async (query) => ({ items: (await presets()).map(({ name }) => name).filter((name) => name.toLowerCase().includes(String(query?.q ?? '').toLowerCase())).sort().map((value) => ({ value })) }));
  const stopStripNames = bus.serve('audio/@strips', (query) => {
    const q = String(query?.q ?? '').toLowerCase();
    const strips = detailed(session?.desk).map(([kind, n]) => ({ value: `${kind}/${n}`, label: [stripLabel(kind, n), params.get(`${PREFIX}${kind}/${n}/${kind === RACK ? 'model' : 'name'}`)].filter(Boolean).join(' · ') }));
    return { items: strips.filter(({ value, label }) => `${value} ${label}`.toLowerCase().includes(q)).slice(0, 50) };
  });
  const presets = async () => [...(await kv.getAll(`${PRESETS}*`)).values()];

  // ── commands ──

  // One at a time: a toggle reads the desk first, so two quick presses are two changes.
  let turn = Promise.resolve();
  const inTurn = (fn) => (arg) => {
    const done = turn.then(() => fn(arg));
    turn = done.catch(() => {});
    return done;
  };
  const setMute = (kind) =>
    inTurn(async ({ n, mute }) => {
      const param = `${kind}/${n}/mute`;
      const desk = writable();
      if (n > (desk.desk.strips[kind]?.count ?? 0)) throw fail('not-found', `the desk has no ${param}`);
      const before = await desk.read(param);
      if (before === undefined) throw fail('failed', `the desk did not say whether ${param} is on`);
      await put(PREFIX + param, await set(param, mute ?? !before, before));
    });
  /** `pick(scenes)` → the number of the scene to recall, from the list the desk has now. */
  const recall = (pick) =>
    inTurn(async (arg) => {
      const desk = writable();
      await publishScenes(desk);
      const index = pick(params.get('audio/scenes'), desk.desk.scenes, arg ?? {});
      await desk.recall(index);
    });
  const step = (by) =>
    recall(({ index, list }, { min, max }) => {
      const order = list.length ? list.map((s) => s.index) : Array.from({ length: max - min + 1 }, (_, i) => min + i);
      if (index === undefined && by < 0) throw fail('not-found', 'no scene is active');
      const next = index === undefined ? order[0] : by > 0 ? order.find((i) => i > index) : order.findLast((i) => i < index);
      if (next === undefined) throw fail('not-found', `there is no ${by > 0 ? 'next' : 'previous'} scene`);
      return next;
    });

  await commands.registerAll({
    muteGroup: setMute('mgrp'),
    dcaMute: setMute('dca'),
    sceneRecall: recall(({ list }, { min, max, names }, { name, index }) => {
      const found = name ? list.find((s) => s.name === name)?.index : names ? list.find((s) => s.index === index)?.index : index >= min && index <= max ? index : undefined;
      if (found === undefined) throw fail('not-found', `the desk has no scene ${name || index}`);
      return found;
    }),
    presetApply: async ({ preset, strip }) => {
      const found = (await presets()).find(({ name }) => name === preset);
      if (!found) throw fail('not-found', `there is no preset ${preset}`);
      const { set: count, refused } = await applyInTurn(strip, found.values);
      if (refused.length) warn(`preset ${preset} on ${strip}: the desk did not take ${refused.join(', ')}`);
      if (refused.length && !count) throw fail('failed', `the desk took nothing of preset ${preset}`);
    },
    sceneNext: step(1),
    scenePrevious: step(-1),
  });

  await params.start();
  vcas.start();
  await put('audio/scenes', { show: '', active: '', list: [] });
  let addressing = Promise.resolve();
  const offConfig = kv.watch('config/audio/desk', (_key, value) => {
    addressing = addressing.then(() => useDesk(value ?? {})).catch((err) => warn(err.message));
  });
  await offConfig.ready;
  await addressing;
  if (!status.state) await setStatus({ state: 'unset' });
  const polling = setInterval(() => session?.pollScenes && publishScenes().catch(() => {}), 10_000);

  return async () => {
    clearInterval(polling);
    clearTimeout(listing);
    clearTimeout(resyncing);
    offConfig();
    offOpen();
    streams.forEach((stream) => stream.off());
    stopDiscover();
    stopSchema();
    stopSceneNames();
    stopPresetNames();
    stopStripNames();
    stopApply();
    stopAlone();
    following?.stop.abort();
    await following?.done;
    await setStatus({ state: 'offline', address: status.address ?? '', type: status.type ?? '', error: '' });
  };
}
