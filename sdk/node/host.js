/**
 * Node extension host: runs one `backend.js` as a Zenoh client of the hub, imports the module and calls
 * `activate(ctx)` (`deactivate(ctx)` is optional). `ctx` services: bus, kv, params, channels, events, files,
 * commands, config/env, log/warn, createPresenter; session/onSession/kvPrefix for direct Zenoh access. Lifecycle: the liveliness token `ext/<id>/ready/<pid>` once
 * activated, then shutdown on a put to `ext/<id>/shutdown`, SIGTERM or stdin EOF.
 * The full backend contract: README "Writing an extension".
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BusClient } from '../../public/bus-client.js';
import { NativeSession } from './zenoh/session.js';
import { createCommands } from './commands.js';
import { createEvents } from '../../public/events.js';
import { backendFiles } from './files.js';
import { createChannels } from './channels.js';
import { createParams } from './params.js';
import { createPresenter } from './presenter.js';

const info = JSON.parse(process.env.STUDIO_EXTENSION || '{}');
// The link to the hub's router: the native Zenoh client (sdk/node/zenoh) over UDP when the hub listens on UDP,
// else over TCP; zenoh-ts over the loopback WebSocket only when asked (STUDIO_BUS_LINK=ws) or neither is offered.
// STUDIO_BUS_LINK=udp|tcp|ws picks one.
const links = { udp: process.env.STUDIO_ZENOH_UDP_URL, tcp: process.env.STUDIO_ZENOH_URL, ws: process.env.STUDIO_ZENOH_WS_URL };
const linkKind = process.env.STUDIO_BUS_LINK || ['udp', 'tcp', 'ws'].find((k) => links[k]);
const link = links[linkKind];
if (!info.id || !link) {
  console.error(
    info.id
      ? `sdk/node/host.js: no Zenoh endpoint for STUDIO_BUS_LINK=${linkKind} (STUDIO_ZENOH_UDP_URL, STUDIO_ZENOH_URL or STUDIO_ZENOH_WS_URL)`
      : 'sdk/node/host.js is started by the hub (STUDIO_EXTENSION and the STUDIO_ZENOH_* endpoints are missing)',
  );
  process.exit(1);
}

// The same bus client as the browser, so ctx.bus behaves exactly like a panel's bus; only the session under it
// differs (the native one has zenoh-ts' API). /api/info gives the clock and the KV prefix. Its serve() endpoints
// form the service "<extension id>" (svc/<id>/<instance>, listed by the Extensions panel).
const bus = new BusClient(link, {
  hub: process.env.STUDIO_HTTP_URL,
  name: `ext:${info.id}`,
  service: { name: info.id, version: /^\d+\.\d+\.\d+/.test(info.version ?? '') ? info.version : '0.0.0', description: info.name ?? '' },
  openSession: linkKind === 'ws' ? null : () => NativeSession.open(link),
}).connect();
await new Promise((resolve) => (bus.status === 'online' ? resolve() : bus.on('status', (s) => s === 'online' && resolve())));

/** Log failures of fire-and-forget KV calls instead of crashing on an unhandled rejection. */
const handled = (promise, what) => {
  promise.catch((err) => console.error(`[bus] ${what} failed: ${err.message}`));
  return promise;
};
const kv = {
  put: (key, value, opts) => handled(bus.kv.put(key, value, opts), `kv.put ${key}`),
  set: (key, value) => handled(bus.kv.set(key, value), `kv.set ${key}`),
  delete: (key, opts) => handled(bus.kv.delete(key, opts), `kv.delete ${key}`),
  get: (key) => bus.kv.fetch(key), // backends read the storage directly (async); panels read their watch cache
  keys: (pattern) => bus.kv.keys(pattern), // the storage's matching key names, read from the hub
  watch: (pattern, fn) => bus.kv.watch(pattern, fn),
};
const ctxBus = {
  now: () => bus.now(),
  publish: (key, data, opts) => bus.publish(key, data, opts),
  subscribe: (key, fn) => bus.subscribe(key, fn),
  serve: (key, fn) => bus.serve(key, fn),
  request: (key, data, opts) => bus.request(key, data, opts),
  token: (key) => bus.token(key),
  alive: (pattern, fn) => bus.alive(pattern, fn),
  kv,
};

// The SDK helpers read the storage without the logging wrapper: they report failures themselves.
const rawKv = { put: (k, v, o) => bus.kv.put(k, v, o), set: (k, v) => bus.kv.set(k, v), delete: (k, o) => bus.kv.delete(k, o), get: (k) => bus.kv.fetch(k), keys: (p) => bus.kv.keys(p), watch: (p, fn) => bus.kv.watch(p, fn) };
const events = createEvents(ctxBus, info.id);
// The manifest's declaration (properties, commands, events): parameter writes and command arguments are checked
// against it. Without one, parameters are applied and commands run unchecked.
let declared = {};
try {
  declared = JSON.parse(fs.readFileSync(path.join(info.dir, 'manifest.json'), 'utf8'));
} catch {
  /* no manifest */
}
const properties = declared.properties ?? {};
const params = createParams({ id: info.id, kv: rawKv, events, properties, warn: (...a) => console.warn(...a) });

/**
 * The Zenoh session under ctx.bus (the native one, or zenoh-ts with STUDIO_BUS_LINK=ws), for a backend whose hot path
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

const ctx = Object.freeze({
  extension: info,
  config: info.config ?? {},
  env: process.env,
  bus: ctxBus,
  session: () => bus.session,
  onSession,
  kvPrefix: bus.server?.zenoh?.kv ?? process.env.STUDIO_KV_PREFIX ?? 'kv',
  kv,
  params,
  // Channels ride on the params pipeline: same manifest schema, echo tracking and CAS restores. The
  // properties give the channel id guard its reserved ids (sdk/node/channels.js).
  channels: createChannels({ id: info.id, kv: rawKv, params, properties, events, warn: (...a) => console.warn(...a) }),
  events,
  files: backendFiles(info.id, { root: process.env.STUDIO_FILES_DIR || path.resolve('files'), hub: process.env.STUDIO_HTTP_URL, bus: ctxBus }),
  commands: createCommands(info, ctxBus, declared, { settled: () => bus.kv.settled() }),
  log: (...a) => console.log(...a),
  warn: (...a) => console.warn(...a),
  /** Shared live-output logic for presentation extensions (see sdk/node/presenter.js). */
  createPresenter: (opts) => createPresenter({ bus: ctxBus, params, commands: ctx.commands, events, warn: (...a) => console.warn(...a), ...opts }),
});

let cleanup = null;
let shuttingDown = false;

/**
 * Waits until what this process sent has been handled by the router: a round trip on the same link (puts are
 * one-way messages, and the hub answers this request only after everything sent before it).
 */
const settle = () => bus.request('hub/time', null, { timeout: 2000 }).catch(() => {});

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  const force = setTimeout(() => process.exit(code), 2000);
  try {
    await cleanup?.();
  } catch (err) {
    console.error('deactivate failed:', err);
  }
  ctx.commands.dispose();
  params.stop();
  await settle(); // what cleanup published goes out first
  bus.close();
  clearTimeout(force);
  process.exit(code);
}

process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => {}); // the hub coordinates shutdown
process.stdin.on('end', () => shutdown(0)); // the hub closed our stdin, or went away
process.stdin.on('error', () => shutdown(0));
process.stdin.resume();
bus.subscribe(`ext/${info.id}/shutdown`, () => shutdown(0));

try {
  const mod = await import(pathToFileURL(info.backendPath).href);
  const activate = mod.activate ?? mod.default;
  if (typeof activate !== 'function') throw new TypeError(`${info.backendPath} must export activate(ctx)`);
  const ret = await activate(ctx);
  cleanup = typeof ret === 'function' ? ret : mod.deactivate ? () => mod.deactivate(ctx) : null;
  await params.start(); // replay the parameters (initial), then apply every write
  await settle(); // everything activate() published goes out before "ready"
  bus.token(`ext/${info.id}/ready/${process.pid}`);
} catch (err) {
  console.error(`activation failed: ${err?.stack ?? err}`);
  process.exit(1);
}
