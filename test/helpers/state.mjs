/**
 * The hub's saved state (`data/state/<owner>.cbor`, see core/src/persist.rs and core/src/cbor.rs) for tests:
 * `writeState` seeds a home before the hub starts, `readState` reads what it saved after it stopped.
 *
 * A file is a CBOR sequence: `["studio-state", 4]`, then `[key, value bytes | null, timestamp bytes]` entries
 * replayed in order (null: a tombstone). Values are JSON text. A timestamp is the NTP64 time (8 bytes, big-endian:
 * seconds since 1970 << 32 plus the fraction), then the writer's id (1–16 little-endian bytes, not zero).
 */
import fsp from 'node:fs/promises';
import path from 'node:path';

const FORMAT = 4;
const MAGIC = 'studio-state';
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
/** The names no extension may take (core/src/manifest.rs `RESERVED`). */
const RESERVED = new Set(['agent', 'bus', 'catalog', 'channel', 'clock', 'command', 'config', 'core', 'domain', 'event', 'ext', 'files', 'held', 'hub', 'keymap', 'kv', 'layout', 'lead', 'node', 'palette', 'panel', 'playback', 'presence', 'run', 'set', 'shared', 'studio', 'svc', 'timer']);

/** The file a key is saved in (mirrors `owner` in core/src/persist.rs): an extension's, else core's. */
export function stateOwner(key) {
  const [first, id, rest] = key.split('/');
  const ext = ['config', 'channel', 'playback', 'held'].includes(first) ? (rest === undefined ? 'core' : id) : first;
  return ID_RE.test(ext) && !RESERVED.has(ext.toLowerCase()) ? ext : 'core';
}

function head(out, major, n) {
  const m = major << 5;
  if (n < 24) out.push(Buffer.from([m | n]));
  else if (n < 0x100) out.push(Buffer.from([m | 24, n]));
  else if (n < 0x10000) out.push(Buffer.from([m | 25, n >> 8, n & 0xff]));
  else {
    const b = Buffer.alloc(5);
    b[0] = m | 26;
    b.writeUInt32BE(n, 1);
    out.push(b);
  }
}

function text(out, s) {
  const b = Buffer.from(s, 'utf8');
  head(out, 3, b.length);
  out.push(b);
}

/** A timestamp's bytes: `ms` since 1970 by writer 1. */
export function stateTimestamp(ms = Date.now()) {
  const b = Buffer.alloc(9);
  b.writeBigUInt64BE((BigInt(Math.floor(ms)) << 32n) / 1000n);
  b[8] = 1;
  return b;
}

/** Seeds `<home>/data/state/` with `kv` (key → JSON value), written now; `file` puts every key in that one file
 * (`<file>.cbor`) instead of its owner's, as an older hub may have. */
export async function writeState(home, kv, { file } = {}) {
  const ts = stateTimestamp();
  const files = new Map();
  for (const [key, value] of Object.entries(kv)) {
    const owner = file ?? stateOwner(key);
    if (!files.has(owner)) {
      const out = [Buffer.from([0x82])];
      text(out, MAGIC);
      head(out, 0, FORMAT);
      files.set(owner, out);
    }
    const out = files.get(owner);
    out.push(Buffer.from([0x83]));
    text(out, key);
    const bytes = Buffer.from(JSON.stringify(value), 'utf8');
    head(out, 2, bytes.length);
    out.push(bytes);
    head(out, 2, ts.length);
    out.push(ts);
  }
  const dir = path.join(home, 'data', 'state');
  await fsp.mkdir(dir, { recursive: true });
  for (const [owner, out] of files) await fsp.writeFile(path.join(dir, `${owner}.cbor`), Buffer.concat(out));
}

/** Every saved key → its JSON value, from all of `<home>/data/state/`. */
export async function readState(home) {
  const dir = path.join(home, 'data', 'state');
  const kv = {};
  for (const name of (await fsp.readdir(dir)).filter((n) => n.endsWith('.cbor')).sort()) {
    const buf = await fsp.readFile(path.join(dir, name));
    let pos = 0;
    const len = (major) => {
      const b = buf[pos++];
      if (b >> 5 !== major) throw new Error(`${name}: unexpected CBOR item at ${pos - 1}`);
      const v = b & 0x1f;
      const size = v < 24 ? 0 : 1 << (v - 24);
      let n = size ? 0 : v;
      for (let i = 0; i < size; i++) n = n * 256 + buf[pos++];
      return n;
    };
    const str = (major) => {
      const n = len(major);
      const s = buf.subarray(pos, pos + n);
      pos += n;
      return s;
    };
    if (buf[pos++] !== 0x82 || str(3).toString() !== MAGIC || len(0) !== FORMAT) throw new Error(`${name}: not a format ${FORMAT} state file`);
    while (pos < buf.length) {
      if (buf[pos++] !== 0x83) throw new Error(`${name}: unexpected CBOR item at ${pos - 1}`);
      const key = str(3).toString();
      if (buf[pos] === 0xf6) {
        pos++;
        delete kv[key];
      } else kv[key] = JSON.parse(str(2).toString());
      str(2);
    }
  }
  return kv;
}
