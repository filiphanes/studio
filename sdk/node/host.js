/**
 * Node extension host: runs one extension backend (`"backend": "backend.js"`) as a NATS client of the hub.
 *
 * The Go hub starts `node sdk/node/host.js` per enabled JavaScript extension. This file connects to the hub's
 * NATS server with the same client as the browser (public/bus-client.js: the official nats.js over WebSocket,
 * STUDIO_NATS_WS_URL), imports the backend's ES module and calls `activate(ctx)`. A crash
 * here only takes down this process; the hub restarts it with backoff.
 *
 * Backend contract (unchanged from the Node hub):
 *   export async function activate(ctx) { ...; return cleanupFn? }
 *   export async function deactivate(ctx) {}   // optional
 *
 * ctx = { extension, config, env, bus, kv, files, actions, cues, log, warn, error, createPresenter(opts) }
 *   bus:   publish(subject, data, reply?) · subscribe(pattern, fn(data, subject, reply)) → off
 *          serve(subject, fn(data, subject) → result) → off   (an endpoint of the NATS service "<id>"; throw to fail)
 *          request(subject, data, { timeout }) → reply   (rejects with a service's error)
 *          now() → hub-synced wall clock (ms), from /api/info
 *   kv:    put(key, value, { expect }) → { revision } · get(key) → value | undefined · delete(key) → { deleted }
 *          watch(pattern, fn(key, value | undefined, { operation, revision, updated, initial })) → off
 *          (the JetStream KV bucket STUDIO_KV_BUCKET; state that must survive restarts goes under this
 *          extension's own id prefix, minus what the manifest lists in "ephemeral")
 *   files: this extension's file storage: { dir, url(p), path(p), list(dir), read(p, enc?), write(p, data|stream), remove(p) }
 *   actions: register(def) → record · unregister(id) · dispose()   (KV actions.<id>.<action>; the shell lists them)
 *   cues:    register(def) → record · unregister(id) · dispose()   (KV cues.<id>.<cue>; the Rundown Add menu)
 *
 * Payloads are native values on the wire (text, numbers, booleans, or a JSON record); a non-JSON payload
 * arrives as a string, and KV values are JSON.
 * Lifecycle: publishes ext.<id>.ready after activate(); stops on ext.<id>.shutdown, SIGTERM or when stdin
 * closes (the hub went away).
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BusClient } from '../../public/bus-client.js';
import { createActions } from './actions.js';
import { createCues } from './cues.js';
import { backendFiles } from './files.js';
import { createPresenter } from './presenter.js';

const info = JSON.parse(process.env.STUDIO_EXTENSION || '{}');
if (!info.id || !process.env.STUDIO_NATS_WS_URL) {
  console.error('sdk/node/host.js is started by the hub (STUDIO_EXTENSION and STUDIO_NATS_WS_URL are missing)');
  process.exit(1);
}

// The same bus client as the browser (the official nats.js over WebSocket), so ctx.bus behaves exactly like a
// panel's bus. The hub's NATS WebSocket listener is on loopback; /api/info gives the clock and the bucket.
// Its serve() endpoints form the NATS service "<extension id>" (see `nats micro ls`).
const bus = new BusClient(process.env.STUDIO_NATS_WS_URL, {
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
  delete: (key) => handled(bus.kv.delete(key), `kv.delete ${key}`),
  get: (key) => bus.kv.fetch(key), // backends read the bucket directly (async); panels read their watch cache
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

const ctx = Object.freeze({
  extension: info,
  config: info.config ?? {},
  env: process.env,
  bus: ctxBus,
  kv,
  files: backendFiles(info.id, { root: process.env.STUDIO_FILES_DIR || path.resolve('files'), hub: process.env.STUDIO_HTTP_URL, bus: ctxBus }),
  actions: createActions(info, kv),
  cues: createCues(info, kv),
  log: (...a) => console.log(...a),
  warn: (...a) => console.warn(...a),
  error: (...a) => console.error(...a),
  /** Shared live-output logic for presentation extensions (see sdk/node/presenter.js). */
  createPresenter: (opts) => createPresenter({ bus: ctxBus, warn: (...a) => console.warn(...a), ...opts }),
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
  await ctx.actions.dispose().catch((err) => console.error(`[bus] unregistering actions failed: ${err.message}`));
  await ctx.cues.dispose().catch((err) => console.error(`[bus] unregistering cues failed: ${err.message}`));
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
  await bus.nc.flush(); // everything activate() published goes out before "ready"
  bus.publish(`ext.${info.id}.ready`, { pid: process.pid });
} catch (err) {
  console.error(`activation failed: ${err?.stack ?? err}`);
  process.exit(1);
}
