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
 *   get(key)       a KV key's stored value, or a bus key's queryable answer (another rule's bus output). undefined: there is
 *                  none. A KV key that could not be read rejects: a rule must not run as if the value were gone
 *   pub(key, { path, onError })   value => write: a request on set/<key> to the owner of a KV key (one in flight, the
 *                  newest value waiting; docs/MESH.md "Rule 1"; with `path`, only that field: `?merge`), a put of a
 *                  document, a publish on the bus (dropped when congested, and not delivered to this session's own
 *                  sub: the engine hands it to its rules itself), a followed field (below), or a command run with the value as its
 *                  argument (never kept for later: a cue that comes late is worse than none). onError gets a refusal;
 *                  close() on a state writer once nothing writes with it
 *                  A followed field (keyexpr.js followKey) is a stream whose owner keeps the last value, so it leaves
 *                  at most FOLLOW_RATE times a second, the newest winning, and once more a second after the last
 *                  change and on a new session, as a message may be dropped. release() deletes the key: the field
 *                  has its stored value again
 *   flush()        send what was written now, not at the end of the next event-loop turn: the engine's batch is done
 *   serve(key, fn) a queryable on a bus key (logic/@status, logic/@eval/*, a stream a rule publishes)
 *   now()          the hub clock
 *
 * attach(session) after every (re)connect declares everything again; detach() when the session is gone.
 */
import { CongestionControl, ConsolidationMode, Locality, QueryTarget, SampleKind } from '@studio/zenoh';
import { codeOf } from '@studio/codes';
import { decode, encodePayload, JSON_ENCODING } from '@studio/payload';
import { isCommandKey, isFollowKey, isStateKey, ownerOf, setKey } from '@studio/keyexpr';
import { createPacer } from '@studio/node/pace';
import { mergePatch } from '@studio/node/values';
import { atPath } from '@studio/rule';

const GET_TIMEOUT_MS = 2000;
/** How long after a read of the storage that failed the next one comes. */
export const READ_AGAIN_MS = 2000;
const COMMAND_TIMEOUT_MS = 10_000;
const FOLLOW_RATE = 44; // a second: the frames of DMX
const FOLLOW_AGAIN_MS = 1000;
const te = new TextEncoder();

export function zenohTransport({ now = () => Date.now() } = {}) {
  const isKv = isStateKey;

  let session = null;
  let nextId = 1;
  const subs = new Map(); // id → { key, fn, decl, revs: Map<key, ntp64> | null }
  const pumps = new Set(); // the state writers, resumed when a session is back
  const serves = new Map(); // id → { key, wkey, fn, decl }

  const valueOf = (sample) => (sample.kind() === SampleKind.DELETE ? undefined : decode(sample.payload().toBytes(), sample.encoding()));
  const messageOf = (error) => {
    const v = decode(error.payload().toBytes(), error.encoding());
    return typeof v?.message === 'string' ? v.message : String(v);
  };

  /** Asks for a key or a pattern: every sample of the answer to `each`. Resolves with why some of it did not come, or null. */
  const read = (sess, key, each) =>
    new Promise((resolve) => {
      let failed = null;
      sess
        .get(key, {
          consolidation: ConsolidationMode.NONE,
          target: QueryTarget.ALL,
          timeout: GET_TIMEOUT_MS,
          handler: [
            (reply) => {
              const r = reply.result();
              if (typeof r.keyexpr === 'function') each(r);
              else failed ??= messageOf(r);
            },
            () => resolve(failed),
          ],
        })
        .catch((err) => resolve(String(err?.message ?? err)));
    });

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

  /** Every stored value of a KV subscription, read after (re)declaring it; again until all of it has come. */
  const replay = async (s, sess) => {
    const wanted = () => subs.get(s.id) === s && session === sess;
    if (!wanted()) return;
    const failed = await read(sess, s.key, (r) => {
      if (!wanted()) return;
      const key = String(r.keyexpr());
      if (newer(s, key, r)) s.fn(valueOf(r), key);
    });
    if (failed) setTimeout(replay, READ_AGAIN_MS, s, sess);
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
            if (typeof r.keyexpr !== 'function') refused(messageOf(r));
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

  /** Publish on a stream; undefined deletes its key. */
  const publish = (key, value, onError, opts = { congestionControl: CongestionControl.DROP, allowedDestination: Locality.REMOTE }) => {
    if (!session) return;
    const { data, encoding } = value === undefined ? {} : encodePayload(value);
    const sent = value === undefined ? session.delete(key, opts) : session.put(key, data, { encoding, ...opts });
    sent.catch((err) => onError?.(err));
  };

  // ── followed fields ──
  const followed = new Map(); // key → { value, onError, again }: what each one was last told, the released ones until told again
  const sayAgain = (key) => {
    const f = followed.get(key);
    f.again = null;
    if (f.value === undefined && session) followed.delete(key);
    publish(key, f.value, f.onError);
  };
  const pacer = createPacer({
    interval: 1000 / FOLLOW_RATE,
    send: (key, { value, onError }) => {
      clearTimeout(followed.get(key)?.again);
      followed.set(key, { value, onError, again: setTimeout(sayAgain, FOLLOW_AGAIN_MS, key) });
      publish(key, value, onError);
    },
  });
  const follow = (key, onError) => {
    const say = (value) => pacer.push(key, { value, onError }, { position: true });
    return Object.assign((value) => say(value), { release: () => say(undefined) });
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
      let best;
      let bestTs = -1n;
      const each = (r) => {
        const t = r.timestamp?.()?.getNtp64?.() ?? 0n;
        if (t < bestTs) return;
        bestTs = t;
        best = valueOf(r);
      };
      const failed = session ? await read(session, key, each) : 'offline';
      if (failed && isKv(key)) throw new Error(`${key} could not be read: ${failed}`);
      return best;
    },

    pub(key, { path = '', onError } = {}) {
      if (isCommandKey(key)) return (value) => (session ? ask(key, value, { timeout: COMMAND_TIMEOUT_MS, onError }) : onError?.(new Error(`${key}: offline`)));
      if (isFollowKey(key)) return follow(key, onError);
      if (!isKv(key)) return (value) => publish(key, value, onError);
      if (ownerOf(key) != null) {
        const request = { parameters: path ? 'merge' : '', onError };
        return latest((value, done) => ask(setKey(key), path ? atPath(path, value) : value, request, done));
      }
      return latest(async (value, done) => {
        try {
          publish(key, path ? mergePatch(await this.get(key), atPath(path, value)) : value, onError, { congestionControl: CongestionControl.BLOCK });
        } catch (err) {
          onError?.(err); // the other fields are not known: nothing is written over them
        }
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
      for (const [key, f] of followed) pacer.push(key, f, { position: true });
    },

    detach() {
      session = null;
      for (const s of subs.values()) s.decl = null;
      for (const q of serves.values()) q.decl = null;
    },

    /** Nothing waits any longer: what the fields follow stays where it is. */
    close() {
      pacer.close();
      for (const f of followed.values()) clearTimeout(f.again);
      followed.clear();
    },
  };
}
