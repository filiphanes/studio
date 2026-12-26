/**
 * Node extension host: runs one `backend.js` as a Zenoh client of the hub, imports the module and calls
 * `activate(ctx)`, which may return a cleanup function. `ctx` services: bus, kv, params, channels, events, files,
 * commands, config/env, log/warn, createPresenter; session/onSession for direct Zenoh access. Lifecycle: the liveliness token `svc/<id>/<zid>` (the service name) once
 * activated, then shutdown on a put to `ext/<id>/@shutdown` naming this process (`{ pid, agent }`) or SIGTERM.
 * It describes itself from the start (sdk/node/describe.js: `<id>/@info`, `<id>/@manifest`, `<id>/@ui/**`) and holds
 * `node/<id>/<instance>` once activated, so an agent that does not have its folder can admit it and serve its UI.
 * The backend owns the keys under its id and its channels (docs/MESH.md "Rule 1"): ctx.params and ctx.channels
 * serve `set/<id>/**` and `set/channel/<id>/*` once activate() is done, and are how it writes them; ctx.kv writes
 * are requests to other owners (a write of its own key there is refused).
 * The backend outlives its agent (docs/MESH.md "Local launch"): it holds run/<agent>/<id>/<pid> from the start, so the
 * agent's next run finds and adopts it instead of starting another; the bus reconnects on its own, and once a new
 * agent's storage is up (its service token svc/studio-agent/<zid>) the backend writes every key it holds again, since
 * the new KV holds only what was saved to disk.
 * One instance of an extension leads in a show (lead/<id>/<rank>/<zid>, below); the others stand by until it goes.
 * An extension whose manifest says `"instances": "agent"` runs one active instance on every agent instead (an output
 * on each machine, such as browser windows): no election, and each owns only `<id>/<agent>/…` (ctx.instance).
 * The full backend contract: docs/extensions.md "The extension model".
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { format } from 'node:util';
import { BusClient, elected } from '../../public/bus-client.js';
import { NativeSession } from './zenoh.js';
import { createCommands } from './commands.js';
import { createEvents } from '../../public/events.js';
import { backendFiles } from './files.js';
import { createChannels } from './channels.js';
import { createSchedule } from './schedule.js';
import { createParams } from './params.js';
import { createPresenter } from './presenter.js';
import { describe, serveDescription } from './describe.js';
import { failure } from './values.js';
import './names.js';

// The hub logs stderr as errors (✖) and a stderr line starting with "⚠ " as a warning: console.warn tags each of its lines.
console.warn = (...args) => void process.stderr.write(`${format(...args).replace(/^/gm, '⚠ ')}\n`);

const info = JSON.parse(process.env.STUDIO_EXTENSION || '{}');
// The link to the hub's router: the native Zenoh client (sdk/node/zenoh) over TCP, else the router's WebSocket
// listener. STUDIO_BUS_LINK=tcp|ws picks one.
const links = { tcp: process.env.STUDIO_ZENOH_URL, ws: process.env.STUDIO_ZENOH_WS_URL };
const linkKind = process.env.STUDIO_BUS_LINK || ['tcp', 'ws'].find((k) => links[k]);
const link = links[linkKind];
if (!info.id || !link) {
  console.error(
    info.id
      ? `sdk/node/host.js: no Zenoh endpoint for STUDIO_BUS_LINK=${linkKind} (STUDIO_ZENOH_URL or STUDIO_ZENOH_WS_URL)`
      : 'sdk/node/host.js is started by the hub (STUDIO_EXTENSION and the STUDIO_ZENOH_* endpoints are missing)',
  );
  process.exit(1);
}

// The same bus client as the browser, so ctx.bus behaves exactly like a panel's bus; only the session under it
// differs (its link). /api/info gives the clock and the session namespace. Its serve() endpoints
// form the service "<extension id>": its token svc/<id>/<zid> is declared once activate() is done, and is the
// backend's ready signal (the hub's status, every client's online state, the Extensions panel's list).
const bus = new BusClient(link, {
  hub: process.env.STUDIO_HTTP_URL,
  name: `ext:${info.id}`,
  service: { name: info.id, deferred: true },
  openSession: (namespace) => NativeSession.open(link, { namespace }),
}).connect();
await new Promise((resolve) => (bus.status === 'online' ? resolve() : bus.on('status', (s) => s === 'online' && resolve())));

/** Log failures of fire-and-forget KV calls instead of crashing on an unhandled rejection. */
const handled = (promise, what) => {
  promise.catch((err) => console.error(`[bus] ${what} failed: ${err.message}`));
  return promise;
};
// The manifest's declaration (properties, commands, events): parameter writes and command arguments are checked
// against it. Without one, parameters are applied and commands run unchecked.
let declared = {};
try {
  declared = JSON.parse(fs.readFileSync(path.join(info.dir, 'manifest.json'), 'utf8'));
} catch {
  /* no manifest */
}
// One instance per agent (manifest "instances": "agent") or one per show (the default, elected below).
const perAgent = declared.instances === 'agent';
/** This instance's name: its agent's, for an extension that runs on every agent; null for one per show. */
const instance = perAgent ? process.env.STUDIO_NAME || 'local' : null;
// The backend's own keys: its parameters and its channel records, written through ctx.params / ctx.channels. An
// instance per agent owns `<id>/<agent>/…` and no channel records.
const ownPrefix = perAgent ? `${info.id}/${instance}/` : `${info.id}/`;
const ownKey = (key) => key.startsWith(ownPrefix);
const ownChannel = (key) => (!perAgent && key.startsWith(`channel/${info.id}/`) ? key.slice(`channel/${info.id}/`.length) : null);
let params = null;
let channels = null;
/**
 * ctx.kv writes are requests to the key's owner (docs/MESH.md "Rule 1"). This backend owns its own keys and writes
 * them itself, with ctx.params (its channel records with ctx.channels): through ctx.kv they are refused.
 */
const request = (key, write) => {
  const door = ownKey(key) ? 'params' : ownChannel(key) != null ? 'channels' : null;
  const done = door ? Promise.reject(failure('invalid', `${key} is ${info.id}'s own key: write it with ctx.${door}`)) : write();
  return handled(done, `kv ${key}`);
};
const kv = {
  put: (key, value, opts) => request(key, () => bus.kv.put(key, value, opts)),
  /** A fast control (a fader): the latest value wins, one request per key in flight. */
  set: (key, value) => request(key, () => bus.kv.set(key, value)),
  delete: (key, opts) => request(key, () => bus.kv.delete(key, opts)),
  // Reads are the storage's, of any key (the backend's own keys too: ctx.params.get reads what it holds in memory).
  get: (key) => bus.kv.fetch(key),
  keys: (pattern) => bus.kv.keys(pattern),
  /** Every value under a pattern in one read: Map key → value. */
  getAll: (pattern) => bus.kv.fetchAll(pattern),
  watch: (pattern, fn) => bus.kv.watch(pattern, fn),
};
const ctxBus = {
  now: () => bus.now(),
  publish: (key, data, opts) => bus.publish(key, data, opts),
  subscribe: (key, fn) => bus.subscribe(key, fn),
  serve: (key, fn, opts) => bus.serve(key, fn, opts),
  request: (key, data, opts) => bus.request(key, data, opts),
  alive: (pattern, fn) => bus.alive(pattern, fn),
};

// The pipelines write the backend's keys directly (they are the owner) and report failures themselves.
const ownerKv = {
  write: (k, v, o) => bus.kv.write(k, v, o),
  remove: (k, o) => bus.kv.remove(k, o),
  keys: (p) => bus.kv.keys(p),
  watch: (p, fn) => bus.kv.watch(p, fn),
};
const events = createEvents(ctxBus, info.id);
const properties = declared.properties ?? {};
// What this node is (docs/MESH.md "Self-description"): served at once, so an agent can list it before it is ready.
const backendEntry = path.relative(info.dir, info.backendPath ?? '').split(path.sep).join('/');
const self = describe(info.dir, declared, { id: info.id, backendEntry });
const description = serveDescription(bus, info.id, self);

// Outliving the agent: when another agent's storage appears (a new svc/studio-agent/<zid> token, declared once it is
// up), the activated instance writes every key it holds again. It is their only writer, so its values are the truth,
// and the new storage may hold only what was saved to disk. A standby holds nothing and writes nothing: a rewrite
// also removes stored keys the writer does not hold.
let activated = false;
const warn = (...a) => console.warn(...a);
const serve = (key, fn) => bus.serve(key, fn);
const now = () => bus.now();
const schedule = createSchedule(now); // the requests held for their startAt: one order for sets and commands
params = createParams({ id: info.id, kv: ownerKv, events, properties, warn, serve, now, prefix: ownPrefix, channels: !perAgent, schedule });
// Channels share the params' manifest schema and writer (sdk/node/channels.js). The properties give the channel
// id guard its reserved ids. An instance per agent has none: several of them would all own the same records.
channels = perAgent ? null : createChannels({ id: info.id, kv: ownerKv, params, properties, events, warn, serve, schedule });
{
  let hub = null;
  bus.alive('svc/studio-agent/*', (key, alive) => {
    if (!alive) return;
    const restarted = hub !== null && key !== hub;
    hub = key;
    if (restarted && activated) params.rewriteAll().then((n) => console.log(`a new agent is up: wrote ${n} key(s) again`));
  });
  // Admitted while running (docs/MESH.md "Self-description"): what it wrote before any agent stored its domain was
  // lost, so it is written again once its catalog record says admitted.
  let admitted = false;
  bus.kv.watch(`catalog/${info.id}`, (_key, value, meta) => {
    const now = value?.admitted === true;
    const newly = now && !admitted && !meta?.initial;
    admitted = now;
    if (newly && activated) params.rewriteAll().then((n) => console.log(`admitted: wrote ${n} key(s) again`));
  });
}

/**
 * The Zenoh session under ctx.bus (the native one, over the link STUDIO_BUS_LINK picks), for a backend whose hot path
 * talks to Zenoh directly (ext/logic). onSession(fn) calls fn(session) now and after every reconnect, fn(null) while
 * disconnected; the caller declares its own subscriptions again on each new session.
 */
const onSession = (fn) => {
  let last = bus.status === 'online' ? bus.session : null;
  if (last) fn(last);
  return bus.on('status', (s) => {
    const next = s === 'online' ? bus.session : null;
    if (next === last) return;
    last = next;
    fn(next);
  });
};

const commands = createCommands(info, ctxBus, declared, { settled: () => bus.kv.settled(), schedule });
const ctx = Object.freeze({
  extension: info,
  config: info.config ?? {},
  env: process.env,
  bus: ctxBus,
  session: () => bus.session,
  onSession,
  kv,
  // The owner's view of its keys (the host keeps start/stop, the request pipeline and the rewrites).
  params: Object.freeze({ on: params.on, get: params.get, entries: params.entries, set: params.set, delete: params.delete, lanes: params.lanes, start: params.start }),
  channels: channels && Object.freeze({ seed: channels.seed, watch: channels.watch, ready: channels.ready, put: channels.put }),
  /** The agent this instance runs for (manifest "instances": "agent"), else null. */
  instance,
  events,
  files: backendFiles(info.id, { root: process.env.STUDIO_FILES_DIR || path.resolve('files'), hub: process.env.STUDIO_HTTP_URL, bus: ctxBus }),
  commands: Object.freeze({ registerAll: commands.registerAll }),
  log: (...a) => console.log(...a),
  warn: (...a) => console.warn(...a),
  /** Shared live-output logic for presentation extensions (see sdk/node/presenter.js). */
  createPresenter: (opts) => createPresenter({ bus: ctxBus, kv, params, commands, events, warn: (...a) => console.warn(...a), ...opts }),
});

let cleanup = null;
let shuttingDown = false;

/**
 * Waits until what this process sent has been handled by the router: a round trip on the same link (puts are
 * one-way messages, and the hub answers this request only after everything sent before it).
 */
const settle = () => bus.request('clock/time', null, { timeout: 2000 }).catch(() => {});

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  const force = setTimeout(() => process.exit(code), 2000);
  try {
    await cleanup?.();
  } catch (err) {
    console.error('cleanup failed:', err);
  }
  commands.dispose();
  params.stop();
  channels?.stop();
  await settle(); // what cleanup published goes out first
  bus.close();
  clearTimeout(force);
  process.exit(code);
}

process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => {}); // the agent coordinates shutdown
// The agent that started this process finds it by this token (local launch): it adopts it after a restart instead of
// starting another. A backend started by hand (no STUDIO_NAME) belongs to no agent.
if (process.env.STUDIO_NAME) bus.token(`run/${process.env.STUDIO_NAME}/${info.id}/${process.pid}`);
// Every instance of this extension in the show hears the put: it names one by its pid and its agent's name.
bus.subscribe(`ext/${info.id}/@shutdown`, (target) => {
  if (target?.pid === process.pid && target?.agent === process.env.STUDIO_NAME) shutdown(0);
});

// Leadership (docs/MESH.md "Controller leadership"): every instance of this extension in the show holds
// lead/<id>/<rank>/<zid> (STUDIO_RANK, its agent's rank). The lowest rank, then the lowest zid, leads and is the only
// one activated; the others stand by, connected and described but writing nothing, while their agents keep a
// replica of the extension's domain. When the leader's token goes, the next one activates from that replica. A
// leader that sees a better one (the two sides of a split meeting again) stops, and its agent starts it again as a
// standby. The leader's set requests carry lead=<zid>, which output nodes check against the token (fencing).
// An instance per agent is not elected: every agent's runs, owning its own keys only.
if (!perAgent) {
  const rank = /^\d+$/.test(process.env.STUDIO_RANK ?? '') ? Number(process.env.STUDIO_RANK) : 100;
  const zid = bus._services.id;
  const leadKey = `lead/${info.id}/${rank}/${zid}`;
  const leaders = new Set();
  let onLeaders = () => {};
  const offLeaders = bus.alive(`lead/${info.id}/*/*`, (key, alive) => {
    if (alive) leaders.add(key);
    else leaders.delete(key);
    onLeaders();
  });
  bus.token(leadKey);
  await offLeaders.ready;
  await new Promise((resolve) => {
    onLeaders = () => leaders.has(leadKey) && resolve();
    onLeaders();
  });
  if (elected(leaders) !== leadKey) {
    console.log(`standing by: ${elected(leaders)} leads`);
    await new Promise((resolve) => {
      onLeaders = () => elected(leaders) === leadKey && resolve();
    });
    console.log('the leader is gone: taking over');
  }
  onLeaders = () => {
    const best = elected(leaders);
    if (!best || best === leadKey || !leaders.has(leadKey) || shuttingDown) return;
    console.warn(`${best} leads: stepping down`);
    shutdown(3); // an exit the agent did not ask for: it starts this backend again, as a standby
  };
  bus.kv.lead = zid;
}

try {
  const mod = await import(pathToFileURL(info.backendPath).href);
  if (typeof mod.activate !== 'function') throw new TypeError(`${info.backendPath} must export activate(ctx)`);
  const ret = await mod.activate(ctx);
  cleanup = typeof ret === 'function' ? ret : null;
  await params.start(); // replay the parameters (initial), then serve set/<id>/** (set/<id>/<agent>/** per agent)
  await channels?.ready(); // the channel records, then serve set/channel/<id>/*
  await settle(); // everything activate() published goes out before "ready"
  bus.announce();
  description.up(bus._services.id);
  activated = true;
} catch (err) {
  console.error(`activation failed: ${err?.stack ?? err}`);
  process.exit(1);
}
