/**
 * The journal: an always-on record on disk of what was shown and when, one JSON object per line in one file per day
 * (`<dir>/2026-12-22.jsonl`, the local day of the show clock).
 *
 *   { "time": <show ms>, "key": "lyrics/live", "value": { … }, "revision": "…", "initial"?: true, "playback"?: true }
 *
 * `time` is when the owner wrote the value, not when it arrived here. `initial` marks a value that was already there
 * when recording began, so it is not a take; every file starts with (or gets) the state it needs to be read alone.
 * `playback` marks what the recorder's own playback caused.
 *
 * Only changes are written: owners write their keys again when a hub restarts, and that is not a take. A deletion is
 * not written either: a live record is never deleted, only missing while a storage starts.
 * Every batch is synced to the disk before it counts as written. After a failure the entries wait in memory and are
 * tried again. A line cut off by a power loss is left behind as one unreadable line: readers skip it.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';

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

/** `onStatus()` runs after every change of `status`; `onError(err)` once per failure, until a write works again. */
export function createJournal({ dir, now, onStatus = () => {}, onError = () => {}, retryMs = 5000 }) {
  const queue = []; // entries not on the disk yet
  const last = new Map(); // key → its last entry on the disk
  let handle = null;
  let day = '';
  let count = 0; // entries in the open file
  let lastAt = null;
  let error = null;
  let running = null;
  let retry = null;

  const close = async () => {
    const h = handle;
    handle = null;
    await h?.close().catch(() => {});
  };

  async function open(today) {
    if (handle && day === today) return;
    await close();
    await fsp.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${today}.jsonl`);
    const text = await fsp.readFile(file, 'utf8').catch((err) => {
      if (err.code === 'ENOENT') return '';
      throw err;
    });
    const entries = parseJournal(text);
    const here = new Set();
    for (const entry of entries) {
      here.add(entry.key);
      last.set(entry.key, entry);
    }
    const h = await fsp.open(file, 'a');
    try {
      // The state this file does not have yet, so it can be read without yesterday's.
      const carried = [...last.values()].filter((e) => !here.has(e.key)).map((e) => ({ ...e, initial: true }));
      const head = (text && !text.endsWith('\n') ? '\n' : '') + carried.map((e) => `${JSON.stringify(e)}\n`).join('');
      if (head) await h.appendFile(head);
      count = entries.length + carried.length;
    } catch (err) {
      await h.close().catch(() => {});
      throw err;
    }
    handle = h;
    day = today;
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
        await handle.appendFile(batch.map((e) => `${JSON.stringify(e)}\n`).join(''));
        await handle.datasync();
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
        await close(); // the next try reads what did reach the disk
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
      await close();
    },
  };
}
