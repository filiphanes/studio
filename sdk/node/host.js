/**
 * Node extension host: runs one `backend.js` as a NATS client of the hub, imports the module and calls
 * `activate(ctx)` (`deactivate(ctx)` is optional). `ctx` services: bus, kv, params, channels, events, files,
 * commands, config/env, log/warn, createPresenter. Lifecycle: `ext.<id>.ready`, then shutdown on
 * `ext.<id>.shutdown`, SIGTERM or stdin EOF.
 * The full backend contract: README "Writing an extension".
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BusClient } from '../../public/bus-client.js';
import { createCommands } from './commands.js';
import { createEvents } from '../../public/events.js';
import { backendFiles } from './files.js';
import { createChannels } from './channels.js';
import { createParams } from './params.js';
import { createPresenter } from './presenter.js';
import { connect as tcpConnect } from './vendor/nats-transport-node.js';

const info = JSON.parse(process.env.STUDIO_EXTENSION || '{}');
if (!info.id || !(process.env.STUDIO_NATS_URL || process.env.STUDIO_NATS_WS_URL)) {
  console.error('sdk/node/host.js is started by the hub (STUDIO_EXTENSION and STUDIO_NATS_URL are missing)');
  process.exit(1);
}

// The same bus client as the browser, so ctx.bus behaves exactly like a panel's bus, but over the hub's loopback
// TCP listener with the official Node transport (a length-prefixed stream straight into nats-server) instead of
// WebSocket framing and masking; STUDIO_NATS_WS_URL remains the fallback for a hub that gives no TCP URL.
// /api/info gives the clock and the bucket. Its serve() endpoints form the NATS service "<extension id>"
// (see `nats micro ls`).
const tcp = !!process.env.STUDIO_NATS_URL;
const bus = new BusClient(tcp ? process.env.STUDIO_NATS_URL : process.env.STUDIO_NATS_WS_URL, {
  connect: tcp ? tcpConnect : undefined,
  hub: process.env.STUDIO_HTTP_URL,
  name: `ext:${info.id}`,
  service: { name: info.id, version: /^\d+\.\d+\.\d+/.test(info.version ?? '') ? info.version : '0.0.0', description: info.name ?? '' },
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
  get: (key) => bus.kv.fetch(key), // backends read the bucket directly (async); panels read their watch cache
  keys: (pattern) => bus.kv.keys(pattern), // the bucket's matching key names, read from the server
  watch: (pattern, fn) => bus.kv.watch(pattern, fn),
};
const ctxBus = {
  now: () => bus.now(),
  publish: (subject, data, reply) => bus.publish(subject, data, reply),
  subscribe: (subject, fn) => bus.subscribe(subject, fn),
  serve: (subject, fn) => bus.serve(subject, fn),
  request: (subject, data, opts) => bus.request(subject, data, opts),
  kv,
};

// The SDK helpers read the bucket without the logging wrapper: they report failures themselves.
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

const ctx = Object.freeze({
  extension: info,
  config: info.config ?? {},
  env: process.env,
  bus: ctxBus,
  kv,
  params,
  // Channels ride on the params pipeline: same manifest schema, echo tracking and CAS restores. The
  // properties give the channel id guard its reserved ids (sdk/node/channels.js).
  channels: createChannels({ id: info.id, kv: rawKv, params, properties, events, warn: (...a) => console.warn(...a) }),
  events,
  files: backendFiles(info.id, { root: process.env.STUDIO_FILES_DIR || path.resolve('files'), hub: process.env.STUDIO_HTTP_URL, bus: ctxBus }),
  commands: createCommands(info, ctxBus, declared),
  log: (...a) => console.log(...a),
  warn: (...a) => console.warn(...a),
  /** Shared live-output logic for presentation extensions (see sdk/node/presenter.js). */
  createPresenter: (opts) => createPresenter({ bus: ctxBus, params, commands: ctx.commands, events, warn: (...a) => console.warn(...a), ...opts }),
});

let cleanup = null;
let shuttingDown = false;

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
  await bus.nc?.flush().catch(() => {}); // what cleanup published goes out first
  bus.close();
  clearTimeout(force);
  process.exit(code);
}

process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => {}); // the hub coordinates shutdown
process.stdin.on('end', () => shutdown(0)); // the hub closed our stdin, or went away
process.stdin.on('error', () => shutdown(0));
process.stdin.resume();
bus.subscribe(`ext.${info.id}.shutdown`, () => shutdown(0));

try {
  const mod = await import(pathToFileURL(info.backendPath).href);
  const activate = mod.activate ?? mod.default;
  if (typeof activate !== 'function') throw new TypeError(`${info.backendPath} must export activate(ctx)`);
  const ret = await activate(ctx);
  cleanup = typeof ret === 'function' ? ret : mod.deactivate ? () => mod.deactivate(ctx) : null;
  await params.start(); // replay the parameters (initial), then apply every write
  await bus.nc.flush(); // everything activate() published goes out before "ready"
  bus.publish(`ext.${info.id}.ready`, { pid: process.pid });
} catch (err) {
  console.error(`activation failed: ${err?.stack ?? err}`);
  process.exit(1);
}
