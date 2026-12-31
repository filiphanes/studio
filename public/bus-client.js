/**
 * The studio bus: a native Zenoh session (zenoh-native/, the Zenoh wire protocol in plain JavaScript) connected to
 * the hub's router, with the small API panels use. Browsers and Node extension backends (sdk/node/host.js) use this
 * same file.
 *
 *   bus.subscribe('playout/*\/@meter', (data, key) => …) → unsubscribe()
 *   bus.publish('mine/@levels', levels, { qos: 'stream' }) dropped while offline (ephemeral data); JSON, a
 *                                                         Uint8Array goes as raw bytes (payload.js). The QoS
 *                                                         class (qos.js) picks the Zenoh priority; default event.
 *                                                         Not for a state key: that is a kv.put
 *   const res = await bus.request('hub/ext/restart', 'lyrics') rejects on timeout, when nobody serves it, or with
 *                                                         the service's error (message + code: codes.js)
 *   await bus.requestAll('dmx/effect/*\/@follow/**')       every answer to a get on a pattern, Map key → value: what the
 *                                                         publishers of streams hold now (stored state: kv.fetchAll)
 *   bus.serve('my/service', async (data, key) => result)  a queryable of this client's service (services.js)
 *   await bus.services()                                  every service in the studio and the keys it serves
 *   bus.kv.watch / put / edit / delete / fetch / get / entries   the hub's KV storage (kv.js)
 *   bus.token('presence/main/c1/~Ann') → undeclare()      a liveliness token: alive while this client is connected
 *   bus.alive('presence/**', (key, alive, { initial }) => …) → off()   tokens appearing and vanishing (off.ready)
 *   bus.now()                  the show clock (ms), sampled from clock/time (the elected hub, docs/MESH.md "Clock") at the
 *                              lowest round trip; sampled afresh when another hub becomes the clock
 *   bus.on('status', s => …)   'connecting' | 'online' | 'reconnecting' | 'idle';  'hello', 'clock' too
 *   bus.scope({ onError })     → tracked API whose dispose() releases everything
 *
 * Keys are Zenoh key expressions: chunks separated by "/", "*" one chunk, "**" any number (keyexpr.js).
 *
 * This file is the connection: discovery (hub-info.js), connect and reconnect, status, clock, pub/sub and
 * request. KV and services are their own modules, attached while connected. A lost link ends the session, and
 * this client opens a new one and declares everything again. A page whose hub stays away goes to another hub of the
 * show (other-hubs.js).
 *
 * Browsers use the router's own WebSocket listener (zenoh-native/websocket.js), Node backends a TCP link
 * (openSession, sdk/node/zenoh). Both carry the native protocol: nothing translates.
 */
import { followHubs } from './other-hubs.js'; // first: it stores what a page brought from another hub
import { ConsolidationMode, QueryTarget, SampleKind } from './zenoh.js';
import { openWebSocket } from './zenoh-native/websocket.js';
import { fetchHubInfo, zenohUrl, normalizeLocator } from './hub-info.js';
import { followMap, Kv } from './kv.js';
import { decode, decodeSample, encodePayload } from './payload.js';
import { qos } from './qos.js';
import { collect, listServices, replyError, Services, sessionZid } from './services.js';
import { fail } from './codes.js';
import { isStateKey, isValidKey } from './keyexpr.js';

/** Zenoh's own key space, which a "**" subscription does not receive anyway: the admin space (@/…). */
export function isInternal(key) {
  return key.startsWith('@');
}

const pageOrigin = () => (typeof location === 'undefined' ? 'http://localhost:8080' : location.origin);

/** A monotonic wall clock: immune to the local clock being stepped; the hub offset is added to it. */
const monoNow = () => performance.timeOrigin + performance.now();

/** Clock sampling: a burst when connected, then one sample per period; the lowest-RTT sample of the window wins. */
const CLOCK = { burst: 4, burstGap: 250, every: 15_000, window: 8 };

/** How long a client waits for the hub it connected to to say that its state is back (`_stateBack`). */
const STATE_WAIT = 20_000;

/**
 * The winner among election token keys that end in `<rank>/<zid>` (`clock/<rank>/<zid>`, the show clock;
 * `lead/<id>/<rank>/<zid>`, a controller's leader): the lowest rank, then the lowest zid (the hubs' own rule,
 * core/src/clock.rs). null without tokens.
 */
export function elected(keys) {
  let best = null;
  for (const key of keys) {
    const parts = String(key).split('/');
    const [rank, zid] = parts.slice(-2);
    const r = parts.length >= 3 ? Number(rank) : NaN;
    if (!Number.isInteger(r) || !zid) continue;
    if (!best || r < best.r || (r === best.r && zid < best.zid)) best = { r, zid, key };
  }
  return best?.key ?? null;
}

export class BusClient {
  /**
   * @param {string|null} url  a fixed WebSocket URL of the router (ws://host:port or the Zenoh locator
   *   ws/host:port); null (default) discovers it from the hub
   * @param {{ hub?: string, name?: string, service?: { name, deferred? }, openSession?: Function }} opts
   *   hub: the hub's HTTP origin (default: this page's) · service: { name, deferred? }, the name of this client's serve() endpoints (svc/<name>/<zid>; deferred: declared at announce()) ·
   *   openSession: (namespace) => Promise<session>, a session on another link (the Node SDK's TCP/WebSocket
   *   links, sdk/node/zenoh): same API, plus onClose(fn) to report a lost link; url is then a label
   */
  constructor(url = null, { hub, name = 'studio-browser', service = {}, openSession = null } = {}) {
    this._openSession = openSession;
    this._fixedUrl = url ? (openSession ? url : normalizeLocator(url)) : null;
    this.hub = hub ?? pageOrigin();
    this.name = name;
    this.url = this._fixedUrl;
    this.status = 'idle';
    this.server = null; // /api/info of the hub
    this.clock = { offset: 0, rtt: null, samples: 0, source: 'local' }; // offset: hub clock − monotonic local clock
    this._clockSamples = [];
    this._clockTimer = null;
    this._clockFailures = 0;
    this.session = null; // the native Zenoh session (zenoh-native)
    this.kv = new Kv({ whenOnline: () => this._whenOnline(), request: (k, d, o) => this.request(k, d, o), clock: () => this.now() });
    this._services = new Services({ name: 'studio-browser', ...service });
    this._subs = new Set(); // { key, fn, active, sub: Promise<Subscriber>|null }
    this._tokens = new Set(); // { key, decl: Promise<LivelinessToken>|null }
    this._alive = new Set(); // liveliness watches
    this._listeners = new Map();
    this._onlineWaiters = new Set();
    this._retry = 0;
    this._timer = null;
    this._manualClose = false;
    this._opening = false;
    this._stopWaiting = null; // ends the wait of `_stateBack`
    if (!url && !openSession && this.hub === pageOrigin()) followHubs(this);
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

  /** One NTP-style sample: the master's time at the midpoint of the round trip (clock/time → { t, by }). */
  async _sampleClock(session) {
    const t0 = performance.now();
    const reply = await this.request('clock/time', null, { timeout: 2000 });
    const t1 = performance.now();
    const hub = reply?.t;
    if (typeof hub !== 'number' || this.session !== session) return;
    // Another master: its clock may differ by the sync error between machines, so the old samples go.
    if (this._clockBy && reply.by !== this._clockBy) this._clockSamples = [];
    this._clockBy = reply.by;
    const rtt = t1 - t0;
    this._clockSamples.push({ offset: hub + rtt / 2 - (performance.timeOrigin + t1), rtt });
    if (this._clockSamples.length > CLOCK.window) this._clockSamples.shift();
    const best = this._clockSamples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    this._setClock(best.offset, best.rtt, 'zenoh');
  }

  _followClock(session) {
    // The election (clock/<rank>/<zid> tokens): when the master changes, sample the new one at once.
    this._clockWatch ??= (() => {
      const tokens = new Set();
      let master = null;
      return this.alive('clock/*/*', (key, alive) => {
        if (alive) tokens.add(key);
        else tokens.delete(key);
        const next = elected(tokens);
        if (next === master) return;
        const moved = master !== null;
        master = next;
        if (moved && next && this.session) this._followClock(this.session);
      });
    })();
    clearTimeout(this._clockTimer);
    this._clockSamples = [];
    this._clockFailures = 0;
    let n = 0;
    const tick = () => {
      if (this.session !== session) return;
      this._sampleClock(session)
        .then(
          () => (this._clockFailures = 0),
          (err) => {
            // The clock doubles as the keepalive: a hub that stops answering is a dead link.
            if (err?.code === 'timeout' && ++this._clockFailures >= 3) this._dropped(session);
          },
        )
        .finally(() => {
          if (this.session === session) this._clockTimer = setTimeout(tick, ++n < CLOCK.burst ? CLOCK.burstGap : CLOCK.every);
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
        reject(fail('offline', 'bus offline'));
      }, timeout);
      this._onlineWaiters.add(done);
    });
  }

  // ── connection ──
  connect() {
    if (this.session || this._opening) return this;
    this._manualClose = false;
    this._opening = true;
    this._setStatus(this._retry ? 'reconnecting' : 'connecting');
    this._open().finally(() => (this._opening = false));
    return this;
  }

  close() {
    this._manualClose = true;
    clearTimeout(this._timer);
    clearTimeout(this._clockTimer);
    const session = this.session;
    if (session) this._dropped(session);
    else this._setStatus('idle');
  }

  /** Hub info and clock (discovery): needed to find the router, refreshed after reconnects. */
  async _hello() {
    const hello = await fetchHubInfo(this.hub);
    if (hello) {
      this.server = hello.info;
      // A first estimate from /api/info until the clock/time samples are in.
      if (!this._clockSamples.length) this._setClock(Date.now() + hello.offset - monoNow(), null, 'http');
    } else if (!this._fixedUrl) console.warn(`[bus] hub ${this.hub} not reachable`);
    return hello?.info ?? null;
  }

  async _open() {
    const info = await this._hello();
    if (this._manualClose) return this._setStatus('idle');
    if (!this._fixedUrl && !info) return this._retryLater();
    const namespace = info?.zenoh?.namespace ?? null;
    const url = this._fixedUrl ?? zenohUrl(this.hub, info);
    this.url = url;
    let session;
    try {
      session = await (this._openSession ? this._openSession(namespace) : openWebSocket(url, { namespace }));
    } catch (err) {
      console.warn(`[bus] cannot open a Zenoh session at ${url}: ${err?.message ?? err}`);
      return this._retryLater();
    }
    if (this._manualClose) return void session.close().catch(() => {});
    this.session = session;
    session.onClose((reason) => {
      if (this.session === session && !this._manualClose) console.warn(`[bus] connection to ${url} lost: ${reason}`);
      this._dropped(session);
    });
    for (const s of this._subs) this._attach(s);
    for (const t of this._tokens) this._declareToken(t);
    for (const w of this._alive) this._startAlive(w);
    this._services.attach(session, sessionZid(session));
    const hub = String(session.info().routersZid?.()[0] ?? '');
    if (hub) await this._stateBack(hub);
    if (this.session !== session) return; // dropped or closed meanwhile
    this.kv.attach(session, hub); // (re)sync every watch
    this._retry = 0;
    this._setStatus('online');
    if (this.server) this._emit('hello', this.server);
    this._followClock(session);
  }

  /**
   * Resolves once the hub `zid` has its state back: its token svc/studio-agent/<zid>, which it declares when every
   * saved key is in its storage again (core/src/hub.rs). A restarted hub takes connections before that, and a read
   * would find nothing. So this client counts as online, and reads the KV, only from then on. A hub that never says
   * so is taken as it is after STATE_WAIT.
   */
  _stateBack(zid) {
    return new Promise((resolve) => {
      const done = () => {
        this._stopWaiting = null;
        clearTimeout(timer);
        off();
        resolve();
      };
      const timer = setTimeout(() => {
        console.warn(`[bus] the hub at ${this.url} has not said that its state is back after ${STATE_WAIT / 1000} s; going on`);
        done();
      }, STATE_WAIT);
      this._stopWaiting = done; // the session went meanwhile
      const off = this.alive(`svc/studio-agent/${zid}`, (_key, alive) => alive && queueMicrotask(done));
    });
  }

  /** The session is gone (closed, or its link dropped): release it and reconnect unless closed on purpose. */
  _dropped(session) {
    if (this.session !== session) return;
    this.session = null;
    this.transport = null;
    this._stopWaiting?.();
    clearTimeout(this._clockTimer);
    for (const s of this._subs) s.sub = null;
    for (const t of this._tokens) t.decl = null;
    for (const w of this._alive) this._stopAlive(w);
    this.kv.detach();
    this._services.detach();
    session.close().catch(() => {});
    if (this._manualClose) return this._setStatus('idle');
    this._setStatus('reconnecting');
    this._retryLater();
  }

  _retryLater() {
    clearTimeout(this._timer);
    const delay = Math.min(8000, 250 * 2 ** this._retry++) * (0.75 + Math.random() * 0.5);
    this._timer = setTimeout(() => {
      this._opening = false;
      if (!this._manualClose) this.connect();
    }, delay);
  }

  // ── pub/sub, request ──
  _attach(s) {
    const session = this.session;
    const sub = session
      .declareSubscriber(s.key, {
        handler: (sample) => {
          // A suspended scope (a hidden tab's panel) drops the sample before it is decoded.
          if (s.active && !s.active()) return;
          const key = sample.keyexpr().toString();
          try {
            s.fn(decodeSample(sample, key), key);
          } catch (e) {
            console.error(`[bus] subscriber for "${s.key}" threw`, e);
          }
        },
      })
      .catch((err) => {
        console.warn(`[bus] subscription "${s.key}": ${err?.message ?? err}`);
        return null;
      });
    s.sub = sub;
    sub.then((x) => {
      // Unsubscribed (or reconnected) while the declaration was on its way.
      if (x && (s.sub !== sub || !this._subs.has(s))) x.undeclare().catch(() => {});
    });
  }

  /**
   * The subscription itself. `active` (when given) is a predicate checked before a sample is decoded
   * and dispatched; false drops it, which is what a suspended scope uses. Samples are ephemeral, so
   * nothing needs replaying when the predicate turns true again.
   */
  _subscribe(key, fn, active = null) {
    if (!isValidKey(key, true)) throw new TypeError(`invalid key expression "${key}"`);
    const s = { key, fn, active, sub: null };
    this._subs.add(s);
    if (this.session) this._attach(s);
    return () => {
      if (!this._subs.delete(s)) return;
      const sub = s.sub;
      s.sub = null;
      sub?.then((x) => x?.undeclare().catch(() => {}));
    };
  }

  subscribe(key, fn) {
    return this._subscribe(key, fn);
  }

  /**
   * Fire-and-forget. Samples published while offline are dropped (ephemeral data); so are those a slow link
   * cannot take. `qos` names the traffic class (qos.js): `event` by default, `stream` for meters and telemetry.
   * A state key is refused: the storage would take the sample for a write, behind the back of the key's owner.
   */
  publish(key, data, { qos: qosName = 'event' } = {}) {
    if (!isValidKey(key) || isStateKey(key)) {
      console.warn(`[bus] ${isValidKey(key) ? `"${key}" is state: write it with kv.put (a stream has a chunk that starts with "@")` : `invalid publish key "${key}"`}`);
      return false;
    }
    if (this.status !== 'online' || !this.session) return false;
    const q = qos(qosName);
    const w = encodePayload(data);
    this.session.put(key, w.data, { encoding: w.encoding, priority: q.priority, congestionControl: q.congestionControl }).catch((err) => console.warn(`[bus] publish "${key}": ${err?.message ?? err}`));
    return true;
  }

  /**
   * Request/reply: a Zenoh get, answered by every queryable on the key; the first reply wins. Rejects on timeout,
   * when offline, at once when nobody serves the key, or with the service's error. `qos` names the traffic class
   * (qos.js): `control` by default, so a command is not queued behind streams. `parameters` are the selector's
   * (`delete`, `merge`, `create` on a set/<key> request).
   */
  async request(key, data, { timeout = 5000, qos: qosName = 'control', parameters } = {}) {
    if (!isValidKey(key)) throw new TypeError(`invalid key "${key}"`);
    if (this.status !== 'online' || !this.session) throw fail('offline', 'bus offline');
    const session = this.session;
    const q = qos(qosName);
    const w = data === undefined || data === null ? null : encodePayload(data);
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (fn, v) => {
        if (settled) return;
        settled = true;
        fn(v);
      };
      session
        .get(key, {
          payload: w?.data,
          encoding: w?.encoding,
          parameters,
          target: QueryTarget.ALL,
          consolidation: ConsolidationMode.NONE,
          timeout,
          priority: q.priority,
          congestionControl: q.congestionControl,
          handler: [
            (reply) => {
              const r = reply.result();
              if (typeof r.keyexpr === 'function') return settle(resolve, decode(r.payload().toBytes(), r.encoding()));
              const err = replyError(r);
              // zenoh answers a get that ran out of time with an error reply "Timeout".
              if (/^timeout$/i.test(err.message)) return settle(reject, fail('timeout', `request "${key}" timed out`));
              settle(reject, err);
            },
            () => settle(reject, fail('offline', `no responders for "${key}"`)),
          ],
        })
        .catch((err) => settle(reject, err instanceof Error ? err : new Error(String(err))));
    });
  }

  /** Every answer to a get on a pattern: Map key → value, empty when nobody has one. */
  async requestAll(pattern, { timeout = 2000 } = {}) {
    if (!isValidKey(pattern, true)) throw new TypeError(`invalid key expression "${pattern}"`);
    if (this.status !== 'online' || !this.session) throw fail('offline', 'bus offline');
    const session = this.session;
    const samples = await collect((key, opts) => session.get(key, opts), pattern, timeout);
    return new Map(samples.map((s) => [s.keyexpr().toString(), decode(s.payload().toBytes(), s.encoding())]));
  }

  // ── liveliness ──
  /** A liveliness token on `key`: alive while this client is connected (declared again after a reconnect). */
  token(key) {
    if (!isValidKey(key)) throw new TypeError(`invalid key "${key}"`);
    const t = { key, decl: null };
    this._tokens.add(t);
    if (this.session) this._declareToken(t);
    return () => {
      if (!this._tokens.delete(t)) return;
      const decl = t.decl;
      t.decl = null;
      decl?.then((x) => x?.undeclare().catch(() => {}));
    };
  }

  _declareToken(t) {
    const decl = this.session
      .liveliness()
      .declareToken(t.key)
      .catch((err) => {
        console.warn(`[bus] liveliness token "${t.key}": ${err?.message ?? err}`);
        return null;
      });
    t.decl = decl;
    decl.then((x) => x && (t.decl !== decl || !this._tokens.has(t)) && x.undeclare().catch(() => {}));
  }

  /**
   * Follow the liveliness tokens matching a pattern: fn(key, alive, { initial }) for every token that appears or
   * vanishes. The current tokens come first (initial; off.ready resolves after them); after a reconnect the watch
   * reads them again and reports only the difference.
   */
  alive(pattern, fn) {
    if (!isValidKey(pattern, true)) throw new TypeError(`invalid key expression "${pattern}"`);
    const w = { pattern, fn, keys: new Set(), gen: 0, sub: null, resolveReady: null };
    const ready = new Promise((r) => (w.resolveReady = r));
    this._alive.add(w);
    if (this.session) this._startAlive(w);
    const off = () => {
      if (!this._alive.delete(w)) return;
      w.resolveReady();
      this._stopAlive(w);
    };
    off.ready = ready;
    return off;
  }

  _stopAlive(w) {
    w.gen++;
    const sub = w.sub;
    w.sub = null;
    sub?.undeclare().catch(() => {});
  }

  async _startAlive(w) {
    this._stopAlive(w);
    const gen = w.gen;
    const session = this.session;
    const held = [];
    let live = false;
    const call = (key, alive, initial) => {
      if (alive === w.keys.has(key)) return;
      if (alive) w.keys.add(key);
      else w.keys.delete(key);
      try {
        w.fn(key, alive, { initial });
      } catch (err) {
        console.error(`[bus] liveliness watcher for "${w.pattern}" threw`, err);
      }
    };
    try {
      const sub = await session.liveliness().declareSubscriber(w.pattern, {
        handler: (sample) => {
          if (gen !== w.gen) return;
          const ev = [sample.keyexpr().toString(), sample.kind() === SampleKind.PUT];
          if (live) call(...ev, false);
          else held.push(ev);
        },
      });
      if (gen !== w.gen) return void sub.undeclare().catch(() => {});
      w.sub = sub;
      const present = new Set();
      await new Promise((resolve, reject) => {
        session
          .liveliness()
          .get(w.pattern, {
            timeout: 5000,
            handler: [
              (reply) => {
                const r = reply.result();
                if (typeof r.keyexpr === 'function') present.add(r.keyexpr().toString());
              },
              resolve,
            ],
          })
          .catch(reject);
      });
      if (gen !== w.gen) return;
      for (const key of [...w.keys]) if (!present.has(key)) call(key, false, true);
      for (const key of present) call(key, true, true);
      for (const ev of held) call(...ev, true);
      live = true;
      w.resolveReady();
    } catch (err) {
      if (gen !== w.gen) return;
      console.warn(`[bus] liveliness watch "${w.pattern}" failed: ${err?.message ?? err}; retrying`);
      setTimeout(() => gen === w.gen && this.session && this._startAlive(w), 2000);
    }
  }

  /** Declare this client's service name (svc/<name>/<zid>) now and hold it: an extension backend's ready signal. */
  announce() {
    this._services.announce();
  }

  /**
   * Answer requests as a queryable of this client's service; returns stop() (stop.ready: declared). `reads: true` says
   * that `fn` changes nothing: only then does a wildcard query (requestAll) run it.
   */
  serve(key, fn, opts) {
    return this._services.serve(key, fn, opts);
  }

  /** Every service in the studio: [{ name, id, endpoints: [{ key }] }] (liveliness svc/** + the router's admin space). */
  async services(opts) {
    return this.status === 'online' && this.session ? listServices(this.session, opts) : [];
  }

  /**
   * A tracked view of the bus. dispose() releases every subscription it created.
   *
   * setSuspended(true) silences the scope: bus subscriptions drop samples before decoding, KV watches
   * stop delivering to this scope's listeners (the page-level cache keeps updating) and `on` handlers
   * keep working (status is rare and a panel must not miss a transition). setSuspended(false) replays
   * each watch from the cache — only keys whose value changed while suspended — so a panel returns to
   * an up-to-date tab at once. A panel host that is mounted but hidden (an inactive tab) is suspended
   * by the layout engine; nothing about mount/unmount or the panel's own state changes.
   */
  scope({ onError } = {}) {
    const self = this;
    const disposers = new Set();
    let suspended = false;
    const watches = new Set(); // off.refresh of every KV watch of this scope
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
    const kv = {
      get: (k) => self.kv.get(k),
      entry: (k) => self.kv.entry(k),
      entries: (p) => self.kv.entries(p),
      put: (k, v, o) => self.kv.put(k, v, o),
      edit: (k, change, o) => self.kv.edit(k, change, o),
      delete: (k, o) => self.kv.delete(k, o),
      fetch: (k) => self.kv.fetch(k),
      fetchEntry: (k) => self.kv.fetchEntry(k),
      fetchAll: (p) => self.kv.fetchAll(p),
      fetchEntries: (p) => self.kv.fetchEntries(p),
      keys: (p) => self.kv.keys(p),
      map: (p, fn) => followMap(kv.watch, p, fn),
      watch: (p, fn) => {
        const off = self.kv.watch(p, guard(fn), { active: () => !suspended });
        watches.add(off.refresh);
        const release = () => {
          watches.delete(off.refresh);
          off();
        };
        release.ready = off.ready;
        return track(release);
      },
    };
    return {
      now: () => self.now(),
      request: (key, data, opts) => self.request(key, data, opts),
      requestAll: (pattern, opts) => self.requestAll(pattern, opts),
      services: (opts) => self.services(opts),
      subscribe: (key, fn) => track(self._subscribe(key, guard(fn), () => !suspended)),
      token: (key) => track(self.token(key)),
      alive: (pattern, fn) => track(self.alive(pattern, guard(fn))),
      on: (event, fn) => track(self.on(event, guard(fn))),
      kv,
      /** Suspend (a hidden host) or resume this scope's delivery. */
      setSuspended(on) {
        on = !!on;
        if (suspended === on) return;
        suspended = on;
        if (on) return;
        for (const refresh of [...watches]) {
          try {
            refresh();
          } catch (err) {
            if (onError) onError(err);
            else console.error('[bus] KV watch replay threw', err);
          }
        }
      },
      dispose() {
        watches.clear();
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
