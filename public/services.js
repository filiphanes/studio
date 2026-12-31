/**
 * Services on Zenoh queryables (core/src/services.rs is the Rust half): every serve() is a plain queryable on its key
 * expression, and a service is only a name for one session, the liveliness token svc/<name>/<session zid>, held
 * while the client serves something, or from announce() on for good. A deferred service (`deferred: true`, an
 * extension backend) declares it only at announce(): the token is then also the backend's ready signal. The router's admin space lists every queryable with the session that declared
 * it (@/<router>/router/queryable/<key> → { clients: [zid] }), so listServices joins the two. A wildcard never
 * reaches a verbatim chunk (`lyrics/@search`), and the admin space, itself served under a wildcard, never lists
 * one; so with the token a service also answers `svc/<name>/<zid>/@endpoints` with the keys it serves.
 *
 *   const services = new Services({ name })
 *   services.attach(session, zid) / detach()          (on connect / disconnect; zid = the session's Zenoh ID)
 *   const stop = services.serve(key, fn, { reads })  fn(data, key, { parameters, timeout }) → result; throw to fail (err.code =
 *                                                    code). data is null without a payload; timeout is how long the asker
 *                                                    waits (ms from when it asked, null: not said). A query on a wildcard key
 *                                                    runs fn only with `reads: true` (fn changes nothing); any other
 *                                                    endpoint leaves it unanswered
 *   await stop.ready                                 the queryable is declared at the hub
 *   await listServices(session)                      [{ name, id, endpoints: [{ key }] }]
 *   replyError(replyError)                           the Error an error reply carries
 *
 * Replies are JSON (raw bytes as application/octet-stream); a failure is a Zenoh error reply whose payload is
 * { message, code } (code: a string of codes.js; a handler's Error with another code answers `failed`). Every server of a key receives each request (two renderer pages
 * both execute) and the first reply wins.
 */
import { ConsolidationMode } from './zenoh.js';
import { decode, encodePayload, JSON_ENCODING } from './payload.js';
import { isValidKey } from './keyexpr.js';
import { codeOf } from './codes.js';

const te = new TextEncoder();

/** The Error a Zenoh error reply carries: { message, code } from a studio service, else its text (`failed`). */
export function replyError(err) {
  const v = decode(err.payload().toBytes(), err.encoding());
  if (v && typeof v === 'object' && typeof v.message === 'string') return Object.assign(new Error(v.message), { code: codeOf(v.code) });
  return Object.assign(new Error(typeof v === 'string' && v ? v : 'request failed'), { code: 'failed' });
}

// The admin space is served under …/queryable/**, so it never answers for a key with a verbatim chunk: those
// come from the services' own lists.
const ADMIN_QUERYABLES = ['@/*/router/queryable/**'];
const ENDPOINT_LISTS = 'svc/*/*/@endpoints';
/** A Zenoh id as text, without the leading zeros some spellings keep. */
const zidText = (z) => String(z).toLowerCase().replace(/^0+/, '');

/** Collects every reply of a get (or a liveliness get) until it is done. */
export function collect(get, key, timeout) {
  const out = [];
  return new Promise((resolve, reject) => {
    Promise.resolve(
      get(key, {
        consolidation: ConsolidationMode.NONE,
        timeout,
        handler: [
          (reply) => {
            const r = reply.result();
            if (typeof r.keyexpr === 'function') out.push(r);
          },
          () => resolve(out),
        ],
      }),
    ).catch(reject);
  });
}

/** Every service in the studio: its name, its session and the keys it serves (from the router's admin space). */
export async function listServices(session, { timeout = 800 } = {}) {
  const [tokens, lists, ...admin] = await Promise.all([
    collect((k, o) => session.liveliness().get(k, o), 'svc/**', timeout),
    collect((k, o) => session.get(k, o), ENDPOINT_LISTS, timeout),
    ...ADMIN_QUERYABLES.map((pattern) => collect((k, o) => session.get(k, o), pattern, timeout)),
  ]);
  const queryables = admin.flat();
  const byZid = new Map(); // zid → [service]
  for (const t of tokens) {
    const [, name, id] = String(t.keyexpr()).split('/');
    if (!name || !id) continue;
    const svc = { name, id, endpoints: [] };
    const list = byZid.get(zidText(id));
    if (list) list.push(svc);
    else byZid.set(zidText(id), [svc]);
  }
  const add = (svc, key) => svc && !svc.endpoints.some((e) => e.key === key) && svc.endpoints.push({ key });
  for (const r of lists) {
    const [, name, id] = String(r.keyexpr()).split('/');
    const keys = decode(r.payload().toBytes(), r.encoding());
    const svc = (byZid.get(zidText(id)) ?? []).find((s) => s.name === name);
    for (const key of Array.isArray(keys) ? keys : []) if (typeof key === 'string') add(svc, key);
  }
  for (const r of queryables) {
    const key = String(r.keyexpr()).split('/').slice(4).join('/'); // @/<router>/router/queryable/<key>
    if (!key || key.startsWith('@')) continue;
    const info = decode(r.payload().toBytes(), r.encoding());
    for (const zid of Array.isArray(info?.clients) ? info.clients : []) {
      for (const svc of byZid.get(zidText(zid)) ?? []) if (!svc.endpoints.some((e) => e.key === key)) svc.endpoints.push({ key });
    }
  }
  const out = [...byZid.values()].flat();
  for (const svc of out) svc.endpoints.sort((a, b) => a.key.localeCompare(b.key));
  return out.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');

/**
 * The session's Zenoh ID, the service instance id (the hub's own service is `svc/studio-agent/<session zid>`
 * too). Every session is the native one (zenoh-native/session.js), whose info() is synchronous.
 */
export const sessionZid = (session) => String(session.info().zid());

export class Services {
  constructor({ name, deferred = false }) {
    this.name = name;
    this._deferred = deferred; // no token before announce()
    this._held = false; // announce() was called: the token stays, served endpoints or not
    this.id = randomId();
    this._endpoints = new Set(); // { key, fn, reads, queryable, ready, resolveReady, gen }
    this._session = null;
    this._token = null; // svc/<name>/<id>, held while something is served
  }

  /** Declares the name now and holds it while the session lives (declared again after a reconnect). */
  announce() {
    this._held = true;
    if (this._session) this._name(this._session);
  }

  get tokenKey() {
    return `svc/${this.name}/${this.id}`;
  }

  attach(session, zid = randomId()) {
    this._session = session;
    this.id = zid; // the session's Zenoh ID: a new session is a new instance
    this._token = null;
    if (this._held) this._name(session);
    for (const ep of this._endpoints) this._declare(ep);
  }

  detach() {
    this._session = null;
    this._token = null;
    for (const ep of this._endpoints) {
      ep.gen++;
      ep.queryable = null;
    }
  }

  serve(key, fn, { reads = false } = {}) {
    if (!isValidKey(key, true)) throw new TypeError(`invalid key "${key}"`);
    const ep = { key, fn, reads, gen: 0, queryable: null };
    ep.ready = new Promise((r) => (ep.resolveReady = r));
    this._endpoints.add(ep);
    if (this._session) this._declare(ep);
    const stop = () => {
      ep.resolveReady();
      if (!this._endpoints.delete(ep)) return;
      ep.gen++;
      ep.queryable?.undeclare().catch(() => {});
      ep.queryable = null;
      if (!this._endpoints.size && !this._held) {
        this._token?.then((t) => t?.undeclare()).catch(() => {});
        this._token = null;
      }
    };
    stop.ready = ep.ready;
    return stop;
  }

  _name(session) {
    const listing = () =>
      session
        .declareQueryable(`${this.tokenKey}/@endpoints`, {
          handler: (query) => {
            const { data, encoding } = encodePayload([...this._endpoints].map((ep) => ep.key));
            query
              .reply(`${this.tokenKey}/@endpoints`, data, { encoding })
              .catch(() => {})
              .finally(() => query.finalize().catch(() => {}));
          },
        })
        .catch(() => null);
    return (this._token ??= Promise.all([session.liveliness().declareToken(this.tokenKey), listing()])
      .then(([token, list]) => ({ undeclare: () => Promise.all([token.undeclare(), list?.undeclare()]) }))
      .catch((err) => {
        console.error(`[bus] service "${this.name}": ${err.message}`);
        if (this._session === session) this._token = null;
        return null;
      }));
  }

  async _declare(ep) {
    const session = this._session;
    const gen = ep.gen;
    try {
      if (!this._deferred || this._held) this._name(session);
      const q = await session.declareQueryable(ep.key, { handler: (query) => this._handle(ep, query) });
      if (gen !== ep.gen || this._session !== session) return void q.undeclare().catch(() => {});
      ep.queryable = q;
      ep.resolveReady();
    } catch (err) {
      console.error(`[bus] serve "${ep.key}": ${err.message}`);
    }
  }

  /** Runs the endpoint and answers with its result or its error ({ message, code }), then finalizes the query. */
  _handle(ep, query) {
    const key = query.keyExpr().toString();
    if (key.includes('*') && !ep.reads) return void query.finalize().catch(() => {});
    const payload = query.payload();
    const data = payload ? decode(payload.toBytes(), query.encoding()) : null;
    const replyKey = ep.key.includes('*') ? key : ep.key;
    Promise.resolve()
      .then(() => ep.fn(data, key, { parameters: query.parameters?.() ?? '', timeout: query.timeout?.() ?? null }))
      .then(
        async (out) => {
          const { data: body, encoding } = encodePayload(out ?? null);
          await query.reply(replyKey, body, { encoding });
        },
        async (err) => {
          const code = codeOf(err?.code);
          const message = err?.message ?? String(err);
          await query.replyErr(te.encode(JSON.stringify({ message, code })), { encoding: JSON_ENCODING });
        },
      )
      .catch((err) => console.warn(`[bus] reply on "${replyKey}" failed: ${err?.message ?? err}`))
      .finally(() => query.finalize().catch(() => {}));
  }
}
