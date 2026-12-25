/**
 * One TCP connection to a WING: ask for definitions and values, set a value, subscribe to the meters. It knows no
 * strips and no KV, and it does not reconnect: a lost link is over, with everything it had learned and queued, and the
 * backend opens a new one. That is what keeps an old level from reaching a desk that comes back.
 *
 * Parameters are named by path (`/ch/1/fdr`). Their addresses (hashes) come from the desk: `children(path)` asks for a
 * node's children once and remembers them, so a path is found by walking down from the root.
 *
 * Answers carry no request id. The desk answers in order and ends every answer with one byte, while its own reports of
 * changes arrive in between without it. So each request waits in line, and an end mark settles the first one the bytes
 * before it can belong to; the ones it passes over were not answered.
 *
 *   connect({ host, port, onReport, onClose, warn }) → Promise<link>
 *     onReport(path, value, def)   every value the desk sends: an answer, or a change made on the desk or by another client
 *     onClose(message)             once, for whatever reason; every open request has been refused by then
 *   link.define(path) → def | null      link.children(path) → Map(name → def)      link.forget(path)
 *   link.readAll() → how many: every value of the desk, each one a report
 *   link.read(path) → value | undefined        link.write(path, value) → the value the desk holds afterwards
 *   link.send(channel, bytes)      link.localAddress · link.remoteAddress      link.close(message)
 */
import net from 'node:net';
import { ENGINE, createUnstuffer, defineRequest, parseTokens, readAllRequest, readRequest, stuff, writeRequest } from './wing-codec.js';
import { fromDesk, toDesk } from './wing-tree.js';

const CONNECT_MS = 3000;
/** Requests sent and not answered yet; the rest wait here, where a set can pass them. */
const WINDOW = 64;
/** A request unanswered this long means a dead link: also how late a set can still arrive at the desk. */
const ANSWER_MS = 2000;
/** All values together are some 25,000: that answer may take longer, as long as it keeps coming. */
const ALL_MS = 10_000;
/** The desk closes a connection after 10 s without a request, and a silent one may have lost its power. */
const IDLE_MS = 2500;
/** More than any answer: what an endless one from something that is not a WING may cost. */
const MAX_PENDING = 1 << 20;

const failure = (code, message) => Object.assign(new Error(message), { code });

export function connect({ host, port, onReport, onClose, warn = () => {} }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port, noDelay: true });
    const connecting = setTimeout(() => socket.destroy(new Error('no answer')), CONNECT_MS);
    const failed = (err) => (clearTimeout(connecting), reject(failure('offline', err.message)));
    socket.once('error', failed);
    socket.once('connect', () => {
      clearTimeout(connecting);
      socket.off('error', failed);
      resolve(createLink(socket, { onReport, onClose, warn }));
    });
  });
}

function createLink(socket, { onReport, onClose, warn }) {
  const nodes = new Map(); // path of a node → Promise<Map(name → def)>
  const byHash = new Map(); // hash → { path, def } of every parameter learned
  const waiting = []; // not sent yet
  const sent = []; // sent, in order: { hash, kind, resolve, reject, at }
  const unstuff = createUnstuffer();
  let pending = Buffer.alloc(0);
  let current = null; // the hash the stream's next value belongs to
  let answer = { values: new Map(), defs: [] }; // since the last end mark
  let lastAsked = Date.now();
  let lastHeard = 0;
  let closed = false;

  const send = (channel, bytes) => {
    if (!closed) socket.write(stuff(channel, bytes));
  };

  const transmit = (request) => {
    request.at = lastAsked = Date.now();
    sent.push(request);
    send(ENGINE, request.bytes);
  };
  const pump = () => {
    while (waiting.length && sent.length < WINDOW) transmit(waiting.shift());
  };
  /** `now`: ahead of the line and the window. A set goes out at once or not at all. */
  const ask = (kind, hash, bytes, { now = false } = {}) =>
    new Promise((resolve, reject) => {
      if (closed) return reject(failure('offline', 'the desk is not connected'));
      const request = { kind, hash, bytes, resolve, reject };
      if (now) transmit(request);
      else {
        waiting.push(request);
        pump();
      }
    });

  const answers = ({ kind, hash }) => {
    if (kind === 'defs') return answer.defs.some((d) => d.parent === (hash ?? 0) || d.hash === hash);
    return kind === 'all' ? answer.values.size > 0 : answer.values.has(hash);
  };

  function settle() {
    const empty = !answer.values.size && !answer.defs.length;
    const at = empty ? 0 : sent.findIndex(answers);
    if (at >= 0)
      for (const request of sent.splice(0, at + 1)) {
        const answered = !empty && answers(request);
        request.resolve({ defs: answered ? answer.defs : [], all: answer.values.size, value: answered ? answer.values.get(request.hash) : undefined }[request.kind]);
      }
    answer = { values: new Map(), defs: [] };
    pump();
  }

  function take(token) {
    if ('hash' in token) current = token.hash;
    else if (token.moved) current = null;
    else if (token.def) answer.defs.push(token.def);
    else if (token.bad) warn(`a definition was not understood: ${token.bad}`);
    else if (token.end) settle();
    else if ('value' in token && current !== null) {
      const known = byHash.get(current);
      const value = known ? fromDesk(known.def, token.value) : token.value;
      answer.values.set(current, value);
      if (known) onReport(known.path, value, known.def);
    }
  }

  function close(message = 'closed') {
    if (closed) return;
    closed = true;
    clearInterval(watch);
    // A reset, not an orderly close: that would still deliver what the network has been holding back.
    socket.resetAndDestroy();
    for (const request of [...sent.splice(0), ...waiting.splice(0)]) request.reject(failure('offline', `the desk is not connected (${message})`));
    onClose(message);
  }

  socket.on('data', (chunk) => {
    lastHeard = Date.now();
    for (const run of unstuff(chunk)) {
      if (run.channel !== ENGINE) continue;
      const { tokens, used } = parseTokens((pending = pending.length ? Buffer.concat([pending, run.data]) : run.data));
      pending = pending.subarray(used);
      for (const token of tokens) take(token);
    }
    if (pending.length > MAX_PENDING) close('this is not a WING');
  });
  socket.on('error', (err) => close(err.message));
  socket.on('close', () => close('the desk closed the connection'));

  const watch = setInterval(() => {
    const now = Date.now();
    const [first] = sent;
    const since = first?.kind === 'all' && now - first.at < ALL_MS ? Math.max(first.at, lastHeard) : first?.at;
    if (first && now - since > ANSWER_MS) close('no answer');
    // The root's definitions are always there to ask for; the answer is thrown away.
    else if (now - lastAsked > IDLE_MS) ask('defs', null, defineRequest(null)).catch(() => {});
  }, 250);

  const hashOf = async (path) => {
    if (path === '') return null;
    const def = await link.define(path);
    return def?.type === 'node' ? def.hash : undefined;
  };

  const link = {
    localAddress: socket.localAddress,
    remoteAddress: socket.remoteAddress,
    send,
    close,
    children(path) {
      let known = nodes.get(path);
      if (!known) {
        known = (async () => {
          const hash = await hashOf(path);
          if (hash === undefined) return new Map();
          const defs = await ask('defs', hash, defineRequest(hash));
          // By hash: a report that arrives before the first read is already this parameter's.
          for (const def of defs) if (def.type !== 'node') byHash.set(def.hash, { path: `${path}/${def.name}`, def });
          return new Map(defs.map((def) => [def.name, def]));
        })();
        known.catch(() => nodes.delete(path));
        nodes.set(path, known);
      }
      return known;
    },
    async define(path) {
      const cut = path.lastIndexOf('/');
      return (await link.children(path.slice(0, cut))).get(path.slice(cut + 1)) ?? null;
    },
    /** Drops what was learned under a node: the next use asks the desk again (a processor's model changes its parameters). */
    forget(path) {
      for (const known of nodes.keys()) if (known === path || known.startsWith(`${path}/`)) nodes.delete(known);
      for (const [hash, { path: p }] of byHash) if (p.startsWith(`${path}/`)) byHash.delete(hash);
    },
    readAll: () => ask('all', null, readAllRequest()),
    async read(path) {
      const def = await link.define(path);
      if (!def || def.type === 'node') return undefined;
      return ask('value', def.hash, readRequest(def.hash));
    },
    async write(path, value) {
      const def = await link.define(path);
      if (!def || def.type === 'node') throw failure('not-found', `the desk has no ${path}`);
      return ask('value', def.hash, writeRequest(def, toDesk(def, value)), { now: true });
    },
  };
  return link;
}
