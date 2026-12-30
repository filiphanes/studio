/**
 * The journal: an always-on record of what was shown and when, one JSON object per line in one file per day
 * (`2026-12-22.jsonl` in the journal folder of the show's file storage, the local day of the show clock).
 *
 *   { "time": <show ms>, "key": "lyrics/live", "value": { … }, "revision": "…", "initial"?: true }
 *
 * `time` is when the owner wrote the value, not when it arrived here. `initial` marks a value that was already there
 * when recording began, so it is not a take; every file starts with (or gets) the state it needs to be read alone.
 *
 * Only changes are written: owners write their keys again when a hub restarts, and that is not a take. A deletion is
 * not written either: a live record is never deleted, only missing while a storage starts.
 * Every batch is written through the injected file store before it counts as written. After a failure the entries
 * wait in memory and are tried again. A line cut off by a power loss is left behind as one unreadable line: readers
 * skip it.
 */

const pad = (n) => String(n).padStart(2, '0');
export function dayOf(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** The entries of a journal file's text; a line that is not one is skipped. */
export function parseJournal(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line);
      if (typeof entry?.key === 'string') out.push(entry);
    } catch {
      /* cut off by a power loss */
    }
  }
  return out;
}

/**
 * `store.read(name)` → the file's text or null when there is none; `store.write(name, text)` → writes the whole
 * file through the hub's file storage (the backend gives it a `ctx.files` adapter). `onStatus()` runs after every
 * change of `status`; `onError(err)` once per failure, until a write works again.
 */
export function createJournal({ store, now, onStatus = () => {}, onError = () => {}, retryMs = 5000 }) {
  const queue = []; // entries not written yet
  const last = new Map(); // key → its last entry written
  let day = '';
  let content = null; // the open day's file as the store has it; null: read it again on the next try
  let count = 0; // entries in the open file
  let lastAt = null;
  let error = null;
  let running = null;
  let retry = null;

  async function open(today) {
    if (content !== null && day === today) return;
    const file = `${today}.jsonl`;
    const text = (await store.read(file)) ?? '';
    const entries = parseJournal(text);
    const here = new Set();
    for (const entry of entries) {
      here.add(entry.key);
      last.set(entry.key, entry);
    }
    // The state this file does not have yet, so it can be read without yesterday's.
    const carried = [...last.values()].filter((e) => !here.has(e.key)).map((e) => ({ ...e, initial: true }));
    let next = text;
    if (carried.length) {
      const head = (next && !next.endsWith('\n') ? '\n' : '') + carried.map((e) => `${JSON.stringify(e)}\n`).join('');
      next += head;
      await store.write(file, next);
    }
    day = today;
    content = next;
    count = entries.length + carried.length;
  }

  async function drain() {
    while (queue.length) {
      await open(dayOf(now()));
      const taken = queue.length;
      const fresh = new Map();
      const batch = [];
      for (const entry of queue.slice(0, taken)) {
        const before = fresh.get(entry.key) ?? last.get(entry.key);
        if (before && JSON.stringify(before.value) === JSON.stringify(entry.value)) continue;
        fresh.set(entry.key, entry);
        batch.push(entry);
      }
      if (batch.length) {
        const prefix = content && !content.endsWith('\n') ? '\n' : '';
        const next = content + prefix + batch.map((e) => `${JSON.stringify(e)}\n`).join('');
        await store.write(`${day}.jsonl`, next);
        content = next;
        for (const [key, entry] of fresh) last.set(key, entry);
        count += batch.length;
        lastAt = batch.at(-1).time;
      }
      queue.splice(0, taken);
      error = null;
      onStatus();
    }
  }

  const flush = () =>
    (running ??= drain()
      .catch(async (err) => {
        content = null; // the next try reads what did reach the store
        const first = !error;
        error = err.message;
        clearTimeout(retry);
        retry = setTimeout(flush, retryMs);
        if (!first) return;
        onStatus();
        onError(err);
      })
      .finally(() => {
        running = null;
        if (queue.length && !error) void flush(); // added just as the loop ended
      }));

  return {
    get status() {
      return { file: day ? `${day}.jsonl` : null, count, lastAt, error };
    },
    add(entry) {
      queue.push(entry);
      if (!error) void flush(); // while failing, the timer tries
    },
    /** One last try to write what waits. */
    async stop() {
      await running;
      clearTimeout(retry);
      if (queue.length) await flush();
      clearTimeout(retry);
    },
  };
}
