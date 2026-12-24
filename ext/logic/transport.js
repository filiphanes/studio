/**
 * The Logic engine's transport (backend.js createLogicEngine) straight on a Zenoh session: the Node SDK's native
 * one (sdk/node/zenoh) under the backend's bus, on whichever link it uses. No BusClient on the
 * hot path: a sample is decoded once and handed to the engine.
 *
 * Keys are Zenoh keys as they go on the wire: state (`media/main/live`, stored by its domain's storage) or a bus
 * key (a stream, with an `@` chunk: `dmx/@frame`; public/keyexpr.js keyKind). Values are JSON (public/payload.js), a `Uint8Array` raw bytes.
 *
 *   sub(key, fn)   fn(value, key); undefined on a delete. A KV subscription also reads the storage: at once for a
 *                  pattern (the rules), and again after every reconnect, so nothing changed while away is missed
 *   get(key)       a KV key's stored value, or a bus key's queryable answer (another rule's bus output)
 *   pub(key, { path, onError })   value => write: a request on set/<key> to the owner of a KV key (one in flight, the
 *                  newest value waiting; docs/MESH.md "Rule 1"; with `path`, only that field: `?merge`), a put of a
 *                  document, a publish on the bus (dropped when congested, and not delivered to this session's own
 *                  sub: the engine hands it to its rules itself), or a command run with the value as its
 *                  argument (never kept for later: a cue that comes late is worse than none). onError gets a refusal;
 *                  close() on a state writer once nothing writes with it
 *   flush()        send what was written now, not at the end of the next event-loop turn: the engine's batch is done
 *   serve(key, fn) a queryable on a bus key (logic/@status, logic/@eval/*, a stream a rule publishes)
 *   now()          the hub clock
 *
 * attach(session) after every (re)connect declares everything again; detach() when the session is gone.
 */
import { CongestionControl, ConsolidationMode, Locality, QueryTarget, SampleKind } from '../../public/zenoh.js';
import { codeOf } from '../../public/codes.js';
import { decode, encodePayload, JSON_ENCODING } from '../../public/payload.js';
import { isCommandKey, isStateKey, ownerOf, setKey } from '../../public/keyexpr.js';
import { mergePatch } from '../../sdk/node/values.js';
import { atPath } from './common.js';

const GET_TIMEOUT_MS = 2000;
const COMMAND_TIMEOUT_MS = 10_000;
const te = new TextEncoder();

export function zenohTransport({ now = () => Date.now() } = {}) {
  const isKv = isStateKey;

  let session = null;
  let nextId = 1;
  const subs = new Map(); // id → { key, fn, decl, revs: Map<key, ntp64> | null }
  const pumps = new Set(); // the state writers, resumed when a session is back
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
          // A question with wildcards (every stream of a device) is answered with the key it is about.
          const key = q.key.includes('*') ? String(query.keyExpr()) : q.key;
          try {
            const res = await q.fn(arg, key);
            if (res !== undefined) {
              const { data, encoding } = encodePayload(res);
              await query.reply(key, data, { encoding });
            }
          } catch (err) {
            await query.replyErr(te.encode(JSON.stringify({ message: String(err?.message ?? err), code: codeOf(err?.code) })), { encoding: JSON_ENCODING });
          } finally {
            await query.finalize();
          }
        },
      })
      .catch(() => null);
  };

  /** A request to whoever serves `key` (a set request's owner, a command's extension); `done` after the last answer. */
  const ask = (key, value, { parameters = '', timeout = GET_TIMEOUT_MS, onError }, done) => {
    const refused = (message) => onError?.(new Error(`${key}: ${message}`));
    const { data, encoding } = value == null ? {} : encodePayload(value);
    let answered = false;
    session
      .get(key, {
        payload: data,
        encoding,
        parameters,
        target: QueryTarget.ALL,
        consolidation: ConsolidationMode.NONE,
        timeout,
        handler: [
          (reply) => {
            answered = true;
            const r = reply.result();
            if (typeof r.keyexpr === 'function') return;
            const v = decode(r.payload().toBytes(), r.encoding());
            refused(typeof v?.message === 'string' ? v.message : String(v));
          },
          () => {
            if (!answered) refused('nobody answers');
            done?.();
          },
        ],
      })
      .catch((err) => {
        refused(err?.message ?? err);
        done?.();
      });
  };

  /** Latest wins: `send(value, done)` one at a time; until `done`, or without a session, only the newest value waits. */
  const latest = (send) => {
    let busy = false;
    let waiting = false;
    let next;
    const pump = () => {
      if (busy || !waiting || !session || session.isClosed) return;
      busy = true;
      waiting = false;
      send(next, done);
    };
    const done = () => {
      busy = false;
      pump();
    };
    pumps.add(pump);
    const put = (value) => {
      next = value;
      waiting = true;
      pump();
    };
    return Object.assign(put, { close: () => pumps.delete(pump) });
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

    pub(key, { path = '', onError } = {}) {
      if (isCommandKey(key)) return (value) => (session ? ask(key, value, { timeout: COMMAND_TIMEOUT_MS, onError }) : onError?.(new Error(`${key}: offline`)));
      const put = (value, congestionControl, allowedDestination) => {
        const { data, encoding } = encodePayload(value);
        session?.put(key, data, { encoding, congestionControl, allowedDestination }).catch((err) => onError?.(err));
      };
      if (!isKv(key)) return (value) => put(value, CongestionControl.DROP, Locality.REMOTE);
      if (ownerOf(key) != null) {
        const request = { parameters: path ? 'merge' : '', onError };
        return latest((value, done) => ask(setKey(key), path ? atPath(path, value) : value, request, done));
      }
      return latest(async (value, done) => {
        put(path ? mergePatch(await this.get(key), atPath(path, value)) : value, CongestionControl.BLOCK);
        done();
      });
    },

    flush: () => session?.flush(),

    serve(key, fn) {
      if (isKv(key)) return () => {}; // the storage answers a get on a KV key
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
      for (const pump of pumps) pump();
    },

    detach() {
      session = null;
      for (const s of subs.values()) s.decl = null;
      for (const q of serves.values()) q.decl = null;
    },
  };
}
