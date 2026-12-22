/**
 * What the drivers of desks with a fixed list of parameters share: the list as a session, and questions to the desk.
 *
 * A codec is { schema, from(raw), to(value) }: the desk's value and ours. `from` gives undefined for a value it cannot tell.
 */
import { took } from '../lib/model.js';

/** `specs`: Map(parameter → { address, codec }). `link`: { query(address, now) → raw | undefined, send(address, raw, codec) }. */
export function createTable({ specs, link, onReport }) {
  const byAddress = new Map(); // address → parameters
  const index = (param, { address }) => byAddress.set(address, [...(byAddress.get(address) ?? []), param]);
  for (const [param, spec] of specs) index(param, spec);
  const ask = async (param, now) => {
    const spec = specs.get(param);
    const raw = spec && (await link.query(spec.address, now));
    return raw === undefined ? undefined : spec.codec.from(raw);
  };
  return {
    has: (param) => specs.has(param),
    /** A parameter the desk has at another address now, or under this one no longer (null). */
    put(param, spec) {
      const held = specs.get(param);
      if (held) byAddress.set(held.address, byAddress.get(held.address).filter((p) => p !== param));
      specs.delete(param);
      if (spec) index(param, (specs.set(param, spec), spec));
    },
    /** A value the desk sent, for whatever reason. */
    report(address, raw) {
      for (const param of byAddress.get(address) ?? []) {
        const value = specs.get(param).codec.from(raw);
        if (value !== undefined) onReport(param, value);
      }
    },
    sync: (params) => Promise.all(params.map((param) => ask(param))),
    define: async (param) => specs.get(param)?.codec.schema ?? null,
    read: (param) => ask(param, true),
    /** The set, then a question for what the desk made of it. A datagram may be lost, so one that changed nothing is sent once more, at once or never. */
    async write(param, value) {
      const { address, codec } = specs.get(param);
      let got;
      for (let attempt = 0; attempt < 2; attempt++) {
        link.send(address, codec.to(value), codec);
        got = await ask(param, true);
        if (got !== undefined && took(codec.schema, value, got)) break;
      }
      return got;
    },
    detail: async (strip) => new Map([...specs].filter(([param]) => param.startsWith(`${strip}/`)).map(([param, { codec }]) => [param, codec.schema])),
  };
}

/**
 * Questions answered by address: at most `window` on their way, each asked `tries` times before it counts as unanswered
 * (undefined: the desk does not have it). One asked `now` passes the line: an operator's set does not wait for a whole desk
 * being read. `answer` settles the ones waiting and says whether any was.
 */
export function createQueries({ ask, window = 24, timeout = 300, tries = 3 }) {
  const waiting = [];
  const open = new Map(); // address → { asked: [{ resolve, reject }], timer }
  let refused = null;
  const start = (next) => {
    const same = open.get(next.address);
    if (same) return void same.asked.push(next);
    const entry = { asked: [next], timer: null };
    open.set(next.address, entry);
    const send = (left) => {
      ask(next.address);
      entry.timer = setTimeout(() => (left > 1 ? send(left - 1) : answer(next.address, undefined)), timeout);
    };
    send(tries);
  };
  const pump = () => {
    while (waiting.length && open.size < window) start(waiting.shift());
  };
  function answer(address, raw) {
    const entry = open.get(address);
    if (!entry) return false;
    clearTimeout(entry.timer);
    open.delete(address);
    for (const { resolve } of entry.asked) resolve(raw);
    pump();
    return true;
  }
  return {
    answer,
    query: (address, now = false) =>
      new Promise((resolve, reject) => {
        if (refused) return reject(refused);
        if (now) return start({ address, resolve, reject });
        waiting.push({ address, resolve, reject });
        pump();
      }),
    close(error) {
      refused = error;
      for (const { asked, timer } of open.values()) {
        clearTimeout(timer);
        for (const { reject } of asked) reject(error);
      }
      for (const { reject } of waiting.splice(0)) reject(error);
      open.clear();
    },
  };
}

// ── codecs ──

export const flag = { schema: { type: 'boolean' }, from: (raw) => raw !== 0, to: Number };
/** The desk stores "on" where we store "muted". */
export const muted = { schema: { type: 'boolean' }, from: (raw) => raw === 0, to: (value) => Number(!value) };
