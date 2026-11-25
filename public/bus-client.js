/**
 * The studio bus: the official NATS JavaScript client (nats.js, vendored unmodified in vendor/node_modules),
 * connected over WebSocket straight to the hub's NATS server, with the small API panels use. Browsers and Node
 * extension backends (sdk/node/host.js) use this same file.
 *
 *   bus.subscribe('dmx.*.output', (data, subject, reply) => …) → unsubscribe()
 *   bus.publish('meters.main', levels)                    dropped while offline (ephemeral data); JSON, a
 *                                                         Uint8Array goes as raw bytes (payload.js)
 *   const res = await bus.request('hub.ext.restart', 'lyrics') rejects on timeout, when nobody serves it, or with the
 *                                                         service's error (message + code)
 *   bus.serve('my.service', async (data, subject) => result)   an endpoint of this client's NATS service (services.js)
 *   await bus.services()                                  every service in the studio: info + live stats ($SRV)
 *   bus.kv.watch / put / delete / fetch / get / entries   the hub's KV bucket (kv.js)
 *   bus.now()                  the hub's clock (ms), sampled over NATS (hub.time) with the lowest round trip
 *   bus.on('status', s => …)   'connecting' | 'online' | 'reconnecting' | 'idle';  'hello', 'latency', 'clock' too
 *   bus.scope({ onError })     → tracked API whose dispose() releases everything
 *
 * This file is the connection: discovery (hub-info.js), connect and reconnect, status, latency, pub/sub and
 * request. KV and services are their own modules, attached while connected.
 */
import { headers as natsHeaders, NoRespondersError, TimeoutError, wsconnect } from './vendor/node_modules/@jsr/nats-io__nats-core/src/mod.js';
import { jetstream } from './vendor/node_modules/@jsr/nats-io__jetstream/src/mod.js';
import { fetchHubInfo, natsUrl } from './hub-info.js';
import { Kv } from './kv.js';
import { decodeMsg, encodePayload } from './payload.js';
import { listServices, serviceError, Services } from './services.js';
import { isValidSubject, matchSubject } from './subject.js';

export { matchSubject };
export const VERSION = '3.0.0';

/**
 * NATS's own traffic, which wildcard subscriptions also receive: JetStream API calls and advisories, KV writes and
 * every KV watch delivery ($JS…, $KV…), JetStream acknowledgements, service discovery ($SRV…).
 */
export function isInternal(subject, data) {
  if (subject.startsWith('$')) return true;
  return !!data && typeof data === 'object' && ((typeof data.stream === 'string' && 'seq' in data) || String(data.type).startsWith('io.nats.'));
}

const pageOrigin = () => (typeof location === 'undefined' ? 'http://localhost:8080' : location.origin);

/** A monotonic wall clock: immune to the local clock being stepped; the hub offset is added to it. */
const monoNow = () => performance.timeOrigin + performance.now();

/** Clock sampling: a burst when connected, then one sample per period; the lowest-RTT sample of the window wins. */
const CLOCK = { burst: 4, burstGap: 250, every: 15_000, window: 8 };

/** Encodes a payload and the headers that mark it (raw bytes); JSON needs none. */
function wire(data) {
  const { data: out, type } = encodePayload(data);
  if (!type) return { data: out };
  const h = natsHeaders();
  h.set('Content-Type', type);
  return { data: out, headers: h };
}

export class BusClient {
  /**
   * @param {string|null} url  a fixed NATS WebSocket URL; null (default) discovers it from the hub
   * @param {{ hub?: string, name?: string, service?: { name, version?, description? } }} opts
   *   hub: the hub's HTTP origin (default: this page's) · service: how this client's serve() endpoints are announced
   */
  constructor(url = null, { hub, name = 'studio-browser', service = {} } = {}) {
    this._fixedUrl = url;
    this.hub = hub ?? pageOrigin();
    this.name = name;
    this.url = url;
    this.status = 'idle';
    this.latency = null;
    this.server = null; // /api/info of the hub
    this.clientId = null;
    this.clock = { offset: 0, rtt: null, samples: 0, source: 'local' }; // offset: hub clock − monotonic local clock
    this._clockSamples = [];
    this._clockTimer = null;
    this.stats = { rx: 0, tx: 0 };
    this.nc = null; // the nats.js connection
    this.kv = new Kv({ whenOnline: () => this._whenOnline() });
    this._services = new Services({ name: 'studio-browser', ...service });
    this._subs = new Set(); // { subject, fn, sub }
    this._listeners = new Map();
    this._onlineWaiters = new Set();
    this._retry = 0;
    this._timer = null;
    this._pinger = null;
    this._manualClose = false;
    this._opening = false;
  }

  /** The watch cache (key → { value, revision, updated }). */
  get cache() {
    return this.kv.cache;
  }

  // ── events ──
  on(event, fn) {
    let set = this._listeners.get(event);
    if (!set) this._listeners.set(event, (set = new Set()));
    set.add(fn);
    return () => set.delete(fn);
  }

  _emit(event, ...args) {
    for (const fn of this._listeners.get(event) ?? []) {
      try {
        fn(...args);
      } catch (err) {
        console.error(`[bus] "${event}" listener threw`, err);
      }
    }
  }

  _setStatus(s) {
    if (this.status === s) return;
    this.status = s;
    this._emit('status', s);
    if (s === 'online') for (const w of this._onlineWaiters) w();
  }

  /** The hub's wall clock (ms): every station and backend computes positions and timers from it. */
  now() {
    return monoNow() + this.clock.offset;
  }

  /** hub clock − this machine's Date.now() (ms). */
  get serverOffset() {
    return this.now() - Date.now();
  }

  _setClock(offset, rtt, source) {
    this.clock = { offset, rtt, samples: this._clockSamples.length, source };
    this._emit('clock', this.clock);
  }

  /** One NTP-style sample: hub time at the midpoint of the round trip. */
  async _sampleClock(nc) {
    const t0 = performance.now();
    const m = await nc.request('hub.time', undefined, { timeout: 2000 });
    const t1 = performance.now();
    const hub = decodeMsg(m);
    if (typeof hub !== 'number' || this.nc !== nc) return;
    const rtt = t1 - t0;
    this._clockSamples.push({ offset: hub + rtt / 2 - (performance.timeOrigin + t1), rtt });
    if (this._clockSamples.length > CLOCK.window) this._clockSamples.shift();
    const best = this._clockSamples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    this._setClock(best.offset, best.rtt, 'nats');
  }

  _followClock(nc) {
    clearTimeout(this._clockTimer);
    this._clockSamples = [];
    let n = 0;
    const tick = () => {
      if (this.nc !== nc) return;
      this._sampleClock(nc)
        .catch(() => {}) // a hub without hub.time keeps the /api/info estimate
        .finally(() => {
          if (this.nc === nc) this._clockTimer = setTimeout(tick, ++n < CLOCK.burst ? CLOCK.burstGap : CLOCK.every);
        });
    };
    tick();
  }

  _whenOnline(timeout = 10_000) {
    if (this.status === 'online') return Promise.resolve();
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        this._onlineWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(() => {
        this._onlineWaiters.delete(done);
        reject(new Error('bus offline'));
      }, timeout);
      this._onlineWaiters.add(done);
    });
  }

  // ── connection ──
  connect() {
    if (this.nc || this._opening) return this;
    this._manualClose = false;
    this._opening = true;
    this._setStatus(this._retry ? 'reconnecting' : 'connecting');
    this._open().finally(() => (this._opening = false));
    return this;
  }

  close() {
    this._manualClose = true;
    clearTimeout(this._timer);
    clearInterval(this._pinger);
    clearTimeout(this._clockTimer);
    this.nc?.close();
  }

  /** Hub info and clock (discovery): needed to find NATS, refreshed after reconnects. */
  async _hello() {
    const hello = await fetchHubInfo(this.hub);
    if (hello) {
      this.server = hello.info;
      // A first estimate from /api/info until NATS samples are in.
      if (!this._clockSamples.length) this._setClock(Date.now() + hello.offset - monoNow(), null, 'http');
    } else if (!this._fixedUrl) console.warn(`[bus] hub ${this.hub} not reachable`);
    return hello?.info ?? null;
  }

  async _open() {
    const info = await this._hello();
    if (this._manualClose) return this._setStatus('idle');
    if (!this._fixedUrl && !info) return this._retryLater();
    const url = this._fixedUrl ?? natsUrl(this.hub, info);
    this.url = url;
    let nc;
    try {
      nc = await wsconnect({ servers: url, name: this.name, maxReconnectAttempts: -1, reconnectTimeWait: 1000, pingInterval: 3000, maxPingOut: 3, ignoreClusterUpdates: true });
    } catch (err) {
      console.warn(`[bus] cannot connect to ${url}: ${err.message}`);
      return this._retryLater();
    }
    if (this._manualClose) return nc.close();
    this.nc = nc;
    this.clientId = nc.info?.client_id ?? null;
    this._js = jetstream(nc);
    for (const s of this._subs) this._attach(s);
    this._services.attach(nc);
    this._retry = 0;
    this._online();
    this._followStatus(nc);
    nc.closed().then(() => {
      if (this.nc !== nc) return;
      this.nc = null;
      clearInterval(this._pinger);
      clearTimeout(this._clockTimer);
      for (const s of this._subs) s.sub = null;
      this.kv.detach();
      this._services.detach();
      if (this._manualClose) return this._setStatus('idle');
      this._setStatus('reconnecting');
      this._retryLater();
    });
  }

  _retryLater() {
    clearTimeout(this._timer);
    const delay = Math.min(8000, 250 * 2 ** this._retry++) * (0.75 + Math.random() * 0.5);
    this._timer = setTimeout(() => {
      this._opening = false;
      if (!this._manualClose) this.connect();
    }, delay);
  }

  _online() {
    this._setStatus('online');
    if (this.server) this._emit('hello', this.server);
    this.kv.attach(this._js, this.server?.nats?.bucket ?? 'studio'); // (re)sync every watch
    this._followClock(this.nc);
    clearInterval(this._pinger);
    const ping = () =>
      this.nc?.rtt().then(
        (ms) => {
          this.latency = ms;
          this._emit('latency', ms);
        },
        () => {},
      );
    ping();
    this._pinger = setInterval(ping, 2500);
  }

  async _followStatus(nc) {
    for await (const s of nc.status()) {
      if (this.nc !== nc) return;
      if (s.type === 'disconnect') this._setStatus('reconnecting');
      else if (s.type === 'reconnect') {
        await this._hello(); // fresh hub info and clock (the hub may have restarted)
        this._online();
      }
    }
  }

  // ── pub/sub, request ──
  _attach(s) {
    s.sub = this.nc.subscribe(s.subject, {
      callback: (err, m) => {
        if (err) return console.warn(`[bus] subscription "${s.subject}": ${err.message}`);
        this.stats.rx++;
        try {
          s.fn(decodeMsg(m), m.subject, m.reply || undefined);
        } catch (e) {
          console.error(`[bus] subscriber for "${s.subject}" threw`, e);
        }
      },
    });
  }

  subscribe(subject, fn) {
    if (!isValidSubject(subject, true)) throw new TypeError(`invalid subject "${subject}"`);
    const s = { subject, fn, sub: null };
    this._subs.add(s);
    if (this.nc) this._attach(s);
    return () => {
      if (!this._subs.delete(s)) return;
      s.sub?.unsubscribe();
    };
  }

  /**
   * Fire-and-forget. Messages published while offline are dropped (ephemeral data).
   * @param {string|{ reply?: string }} [opts]  a reply subject, or options
   */
  publish(subject, data, opts) {
    const { reply } = typeof opts === 'string' ? { reply: opts } : (opts ?? {});
    if (!isValidSubject(subject) || (reply && !isValidSubject(reply))) {
      console.warn(`[bus] invalid publish subject "${subject}"`);
      return false;
    }
    if (this.status !== 'online') return false;
    this.stats.tx++;
    const w = wire(data);
    this.nc.publish(subject, w.data, reply || w.headers ? { reply: reply || undefined, headers: w.headers } : undefined);
    return true;
  }

  /** Request/reply. Rejects on timeout, when offline, at once when nobody serves the subject, or with the service's error. */
  async request(subject, data, { timeout = 5000 } = {}) {
    if (this.status !== 'online') throw new Error('bus offline');
    this.stats.tx++;
    let m;
    try {
      const w = wire(data);
      m = await this.nc.request(subject, w.data, { timeout, headers: w.headers });
    } catch (err) {
      if (err instanceof NoRespondersError || err?.cause instanceof NoRespondersError) throw new Error(`no responders for "${subject}"`);
      if (err instanceof TimeoutError || err?.cause instanceof TimeoutError) throw new Error(`request "${subject}" timed out`);
      throw err;
    }
    const failure = serviceError(m);
    if (failure) throw failure;
    return decodeMsg(m);
  }

  /** Answer requests as an endpoint of this client's NATS service; returns stop() (stop.ready: registered). */
  serve(subject, fn) {
    return this._services.serve(subject, fn);
  }

  /** Every NATS service in the studio with live stats. */
  async services(opts) {
    return this.status === 'online' ? listServices(this.nc, opts) : [];
  }

  /** A tracked view of the bus. dispose() releases every subscription it created. */
  scope({ onError } = {}) {
    const self = this;
    const disposers = new Set();
    const guard = (fn) => (...args) => {
      try {
        return fn(...args);
      } catch (err) {
        if (onError) onError(err);
        else throw err;
      }
    };
    const track = (off) => {
      const wrapped = () => {
        disposers.delete(wrapped);
        off();
      };
      disposers.add(wrapped);
      if (off.ready) wrapped.ready = off.ready;
      return wrapped;
    };
    return {
      get status() {
        return self.status;
      },
      get server() {
        return self.server;
      },
      get latency() {
        return self.latency;
      },
      get clock() {
        return self.clock;
      },
      now: () => self.now(),
      publish: (subject, data, opts) => self.publish(subject, data, opts),
      request: (subject, data, opts) => self.request(subject, data, opts),
      services: (opts) => self.services(opts),
      serve: (subject, fn) => track(self.serve(subject, guard(fn))),
      subscribe: (subject, fn) => track(self.subscribe(subject, guard(fn))),
      on: (event, fn) => track(self.on(event, guard(fn))),
      kv: {
        get: (k) => self.kv.get(k),
        entry: (k) => self.kv.entry(k),
        entries: (p) => self.kv.entries(p),
        put: (k, v, o) => self.kv.put(k, v, o),
        set: (k, v) => self.kv.set(k, v),
        delete: (k) => self.kv.delete(k),
        fetch: (k) => self.kv.fetch(k),
        watch: (p, fn) => track(self.kv.watch(p, guard(fn))),
      },
      dispose() {
        for (const d of [...disposers]) {
          try {
            d();
          } catch {
            /* ignore */
          }
        }
      },
    };
  }
}

/** The shell-wide singleton. */
export const bus = new BusClient();
export default bus;
