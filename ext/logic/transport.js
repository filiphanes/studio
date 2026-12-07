/**
 * The Logic engine's transport (backend.js createLogicEngine) straight on a Zenoh session: the Node SDK's native
 * one (sdk/node/zenoh) under the backend's bus, or a zenoh-ts session (both have the same API). No BusClient on the
 * hot path: a sample is decoded once and handed to the engine.
 *
 * Keys follow the studio's Logic addresses: a plain key is a KV key (`<kv prefix>/<key>` on the wire), `bus:<key>`
 * a bus key. Values are JSON (public/payload.js), a `Uint8Array` raw bytes.
 *
 *   sub(key, fn)   fn(value, key); undefined on a delete. A KV subscription also reads the storage: at once for a
 *                  pattern (the rules), and again after every reconnect, so nothing changed while away is missed
 *   get(key)       a KV key's stored value, or a bus key's queryable answer (another rule's bus output)
 *   pub(key)       val => write: a KV put (blocking congestion control) or a bus publish (dropped when congested)
 *   serve(key, fn) a queryable on a bus key or on one of `queryKeys` (logic/status, logic/eval/*); a KV key
 *                  needs none, the storage answers it
 *   now()          the hub clock
 *
 * attach(session) after every (re)connect declares everything again; detach() when the session is gone.
 */
import { CongestionControl, ConsolidationMode, QueryTarget, SampleKind } from '../../public/zenoh.js';
import { decode, encodePayload, JSON_ENCODING } from '../../public/payload.js';

const BUS = 'bus:';
const GET_TIMEOUT_MS = 2000;
const te = new TextEncoder();

export function zenohTransport({ kvPrefix = 'kv', now = () => Date.now(), queryKeys = [] } = {}) {
  const raw = new Set(queryKeys);
  const wire = (key) => (key.startsWith(BUS) ? key.slice(BUS.length) : `${kvPrefix}/${key}`);
  const isKv = (key) => !key.startsWith(BUS);
  const fromWire = (wkey, key) => (isKv(key) ? wkey.slice(kvPrefix.length + 1) : `${BUS}${wkey}`);

  let session = null;
  let nextId = 1;
  const subs = new Map(); // id → { key, fn, decl, revs: Map<key, ntp64> | null }
  const serves = new Map(); // id → { key, wkey, fn, decl }

  const valueOf = (sample) => (sample.kind() === SampleKind.DELETE ? undefined : decode(sample.payload().toBytes(), sample.encoding()));

  /** A pattern's newer-only filter: a stored value read after a live write must not overwrite it. */
  const newer = (s, key, sample) => {
    if (!s.revs) return true;
    const t = sample.timestamp?.()?.getNtp64?.();
    if (t == null) return true;
    const seen = s.revs.get(key);
    if (seen != null && seen >= t) return false;
    s.revs.set(key, t);
    return true;
  };

  /** Every stored value of a KV subscription, read after (re)declaring it. */
  const replay = (s, sess) => {
    sess
      .get(wire(s.key), {
        consolidation: ConsolidationMode.NONE,
        target: QueryTarget.ALL,
        timeout: GET_TIMEOUT_MS,
        handler: [
          (reply) => {
            const r = reply.result();
            if (typeof r.keyexpr !== 'function' || subs.get(s.id) !== s || session !== sess) return;
            const key = fromWire(String(r.keyexpr()), s.key);
            if (newer(s, key, r)) s.fn(valueOf(r), key);
          },
          () => {},
        ],
      })
      .catch(() => {});
  };

  const declareSub = (s, sess) => {
    s.decl = sess
      .declareSubscriber(wire(s.key), {
        handler: (sample) => {
          if (subs.get(s.id) !== s) return;
          const key = fromWire(String(sample.keyexpr()), s.key);
          if (newer(s, key, sample)) s.fn(valueOf(sample), key);
        },
      })
      .catch(() => null);
    // A pattern (the rules) is read at once; a single key only after a reconnect (the engine gets it itself).
    if (isKv(s.key) && (s.key.includes('*') || s.replayed)) s.decl.then(() => replay(s, sess));
    s.replayed = true;
  };

  const declareServe = (q, sess) => {
    q.decl = sess
      .declareQueryable(q.wkey, {
        handler: async (query) => {
          const bytes = query.payload()?.toBytes();
          const arg = bytes?.length ? decode(bytes, query.encoding()) : undefined;
          const key = String(query.keyExpr());
          try {
            const res = await q.fn(arg, q.wkey === q.key ? key : `${BUS}${key}`);
            if (res !== undefined) {
              const { data, encoding } = encodePayload(res);
              await query.reply(key, data, { encoding });
            }
          } catch (err) {
            await query.replyErr(te.encode(JSON.stringify({ message: String(err?.message ?? err), code: err?.code ?? 500 })), { encoding: JSON_ENCODING });
          } finally {
            await query.finalize();
          }
        },
      })
      .catch(() => null);
  };

  const undeclare = (decl) => decl?.then((d) => d?.undeclare().catch(() => {}));

  return {
    now,

    sub(key, fn) {
      const s = { id: nextId++, key, fn, decl: null, revs: key.includes('*') ? new Map() : null, replayed: false };
      subs.set(s.id, s);
      if (session) declareSub(s, session);
      return () => {
        if (!subs.delete(s.id)) return;
        if (session) undeclare(s.decl);
      };
    },

    async get(key) {
      const sess = session;
      if (!sess) return undefined;
      return new Promise((resolve) => {
        let best;
        let bestTs = -1n;
        sess
          .get(wire(key), {
            consolidation: ConsolidationMode.NONE,
            target: QueryTarget.ALL,
            timeout: GET_TIMEOUT_MS,
            handler: [
              (reply) => {
                const r = reply.result();
                if (typeof r.keyexpr !== 'function') return;
                const t = r.timestamp?.()?.getNtp64?.() ?? 0n;
                if (t >= bestTs) {
                  bestTs = t;
                  best = valueOf(r);
                }
              },
              () => resolve(best),
            ],
          })
          .catch(() => resolve(undefined));
      });
    },

    pub(key) {
      const wkey = wire(key);
      const congestionControl = isKv(key) ? CongestionControl.BLOCK : CongestionControl.DROP;
      return (value) => {
        if (!session) return;
        const { data, encoding } = encodePayload(value);
        return session.put(wkey, data, { encoding, congestionControl });
      };
    },

    serve(key, fn) {
      if (isKv(key) && !raw.has(key)) return () => {}; // the storage answers a get on a KV key
      const q = { id: nextId++, key, wkey: raw.has(key) ? key : wire(key), fn, decl: null };
      serves.set(q.id, q);
      if (session) declareServe(q, session);
      return () => {
        if (!serves.delete(q.id)) return;
        if (session) undeclare(q.decl);
      };
    },

    /** A new session (first connect or a reconnect): declare every subscription and queryable on it. */
    attach(sess) {
      session = sess;
      for (const s of subs.values()) declareSub(s, sess);
      for (const q of serves.values()) declareServe(q, sess);
    },

    detach() {
      session = null;
      for (const s of subs.values()) s.decl = null;
      for (const q of serves.values()) q.decl = null;
    },
  };
}
