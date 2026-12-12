/**
 * The Logic engine's transport (backend.js createLogicEngine) straight on a Zenoh session: the Node SDK's native
 * one (sdk/node/zenoh) under the backend's bus, on whichever link it uses. No BusClient on the
 * hot path: a sample is decoded once and handed to the engine.
 *
 * Keys are Zenoh keys as they go on the wire: stored state under `kv/` (`kv/media/main/live`), anything else a
 * bus key (`dmx/frame`). Values are JSON (public/payload.js), a `Uint8Array` raw bytes.
 *
 *   sub(key, fn)   fn(value, key); undefined on a delete. A KV subscription also reads the storage: at once for a
 *                  pattern (the rules), and again after every reconnect, so nothing changed while away is missed
 *   get(key)       a KV key's stored value, or a bus key's queryable answer (another rule's bus output)
 *   pub(key)       val => write: a request on set/<key> to the key's owner for a KV key another extension owns (one in
 *                  flight per key, the newest value waiting; docs/MESH.md "Rule 1"), a KV put for a document, or a
 *                  bus publish (dropped when congested)
 *   serve(key, fn) a queryable on a bus key or on one of `queryKeys` (logic/status, logic/eval/*); a KV key
 *                  needs none, the storage answers it
 *   now()          the hub clock
 *
 * attach(session) after every (re)connect declares everything again; detach() when the session is gone.
 */
import { CongestionControl, ConsolidationMode, QueryTarget, SampleKind } from '../../public/zenoh.js';
import { decode, encodePayload, JSON_ENCODING } from '../../public/payload.js';
import { keyKind, kvKeyOf, ownerOf, setKey } from '../../public/keyexpr.js';

const GET_TIMEOUT_MS = 2000;
const te = new TextEncoder();

export function zenohTransport({ now = () => Date.now(), queryKeys = [] } = {}) {
  const raw = new Set(queryKeys);
  const isKv = (key) => keyKind(key) === 'kv';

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
      .get(s.key, {
        consolidation: ConsolidationMode.NONE,
        target: QueryTarget.ALL,
        timeout: GET_TIMEOUT_MS,
        handler: [
          (reply) => {
            const r = reply.result();
            if (typeof r.keyexpr !== 'function' || subs.get(s.id) !== s || session !== sess) return;
            const key = String(r.keyexpr());
            if (newer(s, key, r)) s.fn(valueOf(r), key);
          },
          () => {},
        ],
      })
      .catch(() => {});
  };

  const declareSub = (s, sess) => {
    s.decl = sess
      .declareSubscriber(s.key, {
        handler: (sample) => {
          if (subs.get(s.id) !== s) return;
          const key = String(sample.keyexpr());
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
      .declareQueryable(q.key, {
        handler: async (query) => {
          const bytes = query.payload()?.toBytes();
          const arg = bytes?.length ? decode(bytes, query.encoding()) : undefined;
          const key = String(query.keyExpr());
          try {
            const res = await q.fn(arg, key);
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

  /**
   * Writes of an owned KV key: a set request to its owner, latest-wins (while one is in flight, only the newest
   * value waits). A refusal is the owner's answer; it is logged once per message, never thrown at the rule.
   */
  const setter = (kvKey) => {
    const wkey = setKey(kvKey);
    let inFlight = false;
    let waiting = false;
    let next;
    let lastError = '';
    const send = () => {
      const sess = session;
      if (!sess) return;
      inFlight = true;
      const value = next;
      waiting = false;
      const { data, encoding } = encodePayload(value ?? null);
      const done = () => {
        inFlight = false;
        if (waiting) send();
      };
      sess
        .get(wkey, {
          payload: value == null ? undefined : data,
          encoding: value == null ? undefined : encoding,
          parameters: value === undefined ? 'delete' : '',
          target: QueryTarget.ALL,
          consolidation: ConsolidationMode.NONE,
          timeout: GET_TIMEOUT_MS,
          handler: [
            (reply) => {
              const r = reply.result();
              if (typeof r.keyexpr === 'function') return;
              const v = decode(r.payload().toBytes(), r.encoding());
              const message = typeof v?.message === 'string' ? v.message : String(v);
              if (message !== lastError) console.warn(`logic: ${kvKey}: ${message}`);
              lastError = message;
            },
            done,
          ],
        })
        .catch(done);
    };
    return (value) => {
      next = value;
      waiting = true;
      if (!inFlight) send();
    };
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
          .get(key, {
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
      const kvKey = isKv(key) ? kvKeyOf(key) : null;
      if (kvKey != null && ownerOf(kvKey) != null) return setter(kvKey);
      const congestionControl = isKv(key) ? CongestionControl.BLOCK : CongestionControl.DROP;
      return (value) => {
        if (!session) return;
        const { data, encoding } = encodePayload(value);
        return session.put(key, data, { encoding, congestionControl });
      };
    },

    serve(key, fn) {
      if (isKv(key) && !raw.has(key)) return () => {}; // the storage answers a get on a KV key
      const q = { id: nextId++, key, fn, decl: null };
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
