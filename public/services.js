/**
 * Services on Zenoh queryables (core/src/services.rs is the Rust half): each client is one service, every serve()
 * an endpoint, a queryable on its key expression, with stats. A service answers its own info and live stats at
 * svc/<name>/<instance>, so `get svc/**` (listServices) lists every service in the studio, the hub's included.
 *
 *   const services = new Services({ name, version, description })
 *   services.attach(session, zid) / detach()          (on connect / disconnect; zid = the session's Zenoh ID)
 *   const stop = services.serve(key, fn)             fn(data, key) → result; throw to fail (err.code = code)
 *   await stop.ready                                 the queryable is declared at the hub
 *   await listServices(session)                      [{ name, id, version, description, endpoints: [{ name, key,
 *                                                     num_requests, num_errors, average_processing_time, last_error }] }]
 *   replyError(replyError)                           the Error an error reply carries
 *
 * Replies are JSON (raw bytes as application/octet-stream); a failure is a Zenoh error reply whose payload is
 * { message, code } (code: an HTTP-style status). Every server of a key receives each request (two renderer pages
 * both execute) and the first reply wins.
 */
import { ConsolidationMode, Duration } from './zenoh.js';
import { decode, encodePayload, JSON_ENCODING } from './payload.js';
import { isValidKey } from './keyexpr.js';

const te = new TextEncoder();

/** The Error a Zenoh error reply carries: { message, code } from a studio service, else its text (code 500). */
export function replyError(err) {
  const v = decode(err.payload().toBytes(), err.encoding());
  if (v && typeof v === 'object' && typeof v.message === 'string') return Object.assign(new Error(v.message), { code: Number(v.code) || 500 });
  return Object.assign(new Error(typeof v === 'string' && v ? v : 'request failed'), { code: 500 });
}

/** Every service in the studio, with live stats. */
export async function listServices(session, { timeout = 800 } = {}) {
  const out = [];
  await new Promise((resolve, reject) => {
    session
      .get('svc/**', {
        consolidation: ConsolidationMode.NONE,
        timeout: Duration.milliseconds.of(timeout),
        handler: [
          (reply) => {
            const r = reply.result();
            if (typeof r.keyexpr !== 'function') return;
            const info = decode(r.payload().toBytes(), r.encoding());
            if (info && typeof info === 'object' && info.name) out.push(info);
          },
          resolve,
        ],
      })
      .catch(reject);
  });
  return out.sort((a, b) => String(a.name).localeCompare(String(b.name)) || String(a.id).localeCompare(String(b.id)));
}

const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');

/**
 * The session's Zenoh ID, the service instance id (the hub's own service is `svc/studio-hub/<session zid>`
 * too). zenoh-ts's info() is async, the native session's is not; a session without one keeps a random id.
 */
export async function sessionZid(session) {
  try {
    const info = session?.info?.();
    const resolved = info && typeof info.then === 'function' ? await info : info;
    const zid = resolved?.zid?.();
    if (zid != null) return String(zid);
  } catch {
    /* no id */
  }
  return randomId();
}

export class Services {
  constructor({ name, version = '1.0.0', description = '' }) {
    this.config = { name, version, description };
    this.id = randomId();
    this._endpoints = new Set(); // { key, fn, name, stats, queryable, ready, resolveReady, gen }
    this._session = null;
    this._info = null; // the svc/<name>/<id> queryable
  }

  get infoKey() {
    return `svc/${this.config.name}/${this.id}`;
  }

  attach(session, zid = randomId()) {
    this._session = session;
    this.id = zid; // the session's Zenoh ID: a new session is a new instance
    this._info = null;
    for (const ep of this._endpoints) this._declare(ep);
  }

  detach() {
    this._session = null;
    this._info = null;
    for (const ep of this._endpoints) {
      ep.gen++;
      ep.queryable = null;
    }
  }

  info() {
    return {
      ...this.config,
      id: this.id,
      endpoints: [...this._endpoints].map((ep) => ({
        name: ep.name,
        key: ep.key,
        num_requests: ep.stats.num_requests,
        num_errors: ep.stats.num_errors,
        average_processing_time: ep.stats.num_requests ? Math.round(ep.stats.processing_time / ep.stats.num_requests) : 0,
        last_error: ep.stats.last_error,
      })),
    };
  }

  serve(key, fn) {
    if (!isValidKey(key, true)) throw new TypeError(`invalid key "${key}"`);
    const ep = { key, fn, name: key.replace(/[^\w-]+/g, '_'), gen: 0, queryable: null, stats: { num_requests: 0, num_errors: 0, processing_time: 0, last_error: '' } };
    ep.ready = new Promise((r) => (ep.resolveReady = r));
    this._endpoints.add(ep);
    if (this._session) this._declare(ep);
    const stop = () => {
      ep.resolveReady();
      if (!this._endpoints.delete(ep)) return;
      ep.gen++;
      ep.queryable?.undeclare().catch(() => {});
      ep.queryable = null;
      if (!this._endpoints.size) {
        this._info?.then((q) => q?.undeclare()).catch(() => {});
        this._info = null;
      }
    };
    stop.ready = ep.ready;
    return stop;
  }

  _announce(session) {
    return (this._info ??= session
      .declareQueryable(this.infoKey, {
        handler: (query) => this._reply(query, this.infoKey, () => this.info()),
      })
      .catch((err) => {
        console.error(`[bus] service "${this.config.name}": ${err.message}`);
        if (this._session === session) this._info = null;
        return null;
      }));
  }

  async _declare(ep) {
    const session = this._session;
    const gen = ep.gen;
    try {
      this._announce(session);
      const q = await session.declareQueryable(ep.key, { handler: (query) => this._handle(ep, query) });
      if (gen !== ep.gen || this._session !== session) return void q.undeclare().catch(() => {});
      ep.queryable = q;
      ep.resolveReady();
    } catch (err) {
      console.error(`[bus] serve "${ep.key}": ${err.message}`);
    }
  }

  _handle(ep, query) {
    const start = performance.now();
    const st = ep.stats;
    st.num_requests++;
    const payload = query.payload();
    const data = payload ? decode(payload.toBytes(), query.encoding()) : null;
    const key = query.keyExpr().toString();
    this._reply(
      query,
      ep.key.includes('*') ? key : ep.key,
      () => ep.fn(data, key),
      (err) => {
        st.processing_time += (performance.now() - start) * 1e6;
        if (err) {
          st.num_errors++;
          st.last_error = err.message ?? String(err);
        }
      },
    );
  }

  /** Runs `work` and answers the query with its result or its error, then finalizes the query. */
  _reply(query, replyKey, work, account) {
    Promise.resolve()
      .then(work)
      .then(
        // Accounted when the work settles, so a reply that then fails to go out still counts its processing time.
        async (out) => {
          account?.();
          const { data, encoding } = encodePayload(out ?? null);
          await query.reply(replyKey, data, { encoding });
        },
        async (err) => {
          account?.(err instanceof Error ? err : new Error(String(err)));
          const code = Number.isInteger(err?.code) ? err.code : 500;
          const message = err?.message ?? String(err);
          await query.replyErr(te.encode(JSON.stringify({ message, code })), { encoding: JSON_ENCODING });
        },
      )
      .catch((err) => console.warn(`[bus] reply on "${replyKey}" failed: ${err?.message ?? err}`))
      .finally(() => query.finalize().catch(() => {}));
  }
}

