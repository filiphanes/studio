/**
 * Song libraries that are not a single text file, imported into the library by the backend:
 * SQLite databases (SoftProjector .sps, OpenLP .sqlite, EasyWorship SongWords.db) and zipped songbooks
 * (Quelea .qsp, VideoPsalm .vpc). Every imported song is a model { title?, sections: [{ name, body }] },
 * the same shape as format.js reads, and the upload turns each into a plain text song file.
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { parseXml, readSongs, xmlChild, xmlFind, xmlFindAll, xmlText } from './format.js';

export const BINARY_SONG_FILE = /\.(db|sps|sqlite|qsp|vpc)$/i;

const lowerRow = (row) => {
  const out = {};
  for (const [k, v] of Object.entries(row ?? {})) out[k.toLowerCase()] = v;
  return out;
};
const textOf = (v) => (v == null ? '' : String(v));

/** Read every table of a SQLite database held in `bytes`. */
async function readSqlite(bytes) {
  let sqlite;
  try {
    sqlite = await import('node:sqlite');
  } catch (err) {
    throw new Error(`SQLite is not available in this Node (${err.message})`);
  }
  if (typeof sqlite.DatabaseSync !== 'function') throw new Error('SQLite is not available in this Node');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-lyrics-'));
  const file = path.join(dir, 'songs.sqlite');
  await fsp.writeFile(file, bytes);
  const db = new sqlite.DatabaseSync(file, { readOnly: true });
  try {
    const names = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((r) => textOf(r.name));
    const tables = {};
    for (const name of names) {
      const safe = name.replaceAll('"', '""');
      // Only the song tables matter; an OpenLP or EasyWorship database holds other large libraries too.
      const cols = db.prepare(`PRAGMA table_info("${safe}")`).all().map((r) => textOf(r.name).toLowerCase());
      const lower = name.toLowerCase();
      const wanted =
        cols.includes('song_text') ||
        cols.includes('lyrics') ||
        cols.includes('words') ||
        ((/^songs?$/.test(lower) || cols.includes('title')) && cols.includes('title') && (cols.includes('song_text') || cols.includes('lyrics') || lower === 'song' || lower === 'songs'));
      if (!wanted) continue;
      let rows;
      try {
        rows = db.prepare(`SELECT rowid AS __rowid, * FROM "${safe}"`).all();
      } catch {
        rows = db.prepare(`SELECT * FROM "${safe}"`).all();
      }
      tables[lower] = rows.map(lowerRow);
    }
    return tables;
  } finally {
    db.close();
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const joinLines = (lines) => lines.join('\n').trim();

// ── SoftProjector .sps: table Songs, song_text has blocks separated by an empty line, first line is the group ──
function softProjectorSongs(tables) {
  const rows = Object.values(tables)
    .flatMap((r) => r)
    .filter((r) => 'song_text' in r);
  const songs = [];
  for (const [i, row] of rows.entries()) {
    const text = textOf(row.song_text).replace(/\r\n?/g, '\n');
    if (!text.trim()) continue;
    const sections = [];
    for (const block of text.split(/\n{2,}/)) {
      const lines = block.split('\n').map((l) => l.trim());
      while (lines.length && !lines.at(-1)) lines.pop();
      if (!lines.length) continue;
      const name = (lines.shift() ?? '').trim();
      const body = joinLines(lines);
      if (body) sections.push({ name, body });
    }
    if (!sections.length) continue;
    const title = textOf(row.title).trim() || `Song ${textOf(row.number).trim() || i + 1}`;
    songs.push({ title, sections });
  }
  return songs;
}

// ── OpenLP .sqlite: table songs, lyrics is an OpenLyrics fragment with <verse type="v" label="1"> ──
function openLpSongs(tables) {
  const rows = Object.values(tables)
    .flatMap((r) => r)
    .filter((r) => 'lyrics' in r && textOf(r.lyrics).trim());
  const songs = [];
  for (const row of rows) {
    const title = (textOf(row.alternate_title) || textOf(row.title)).trim();
    const root = parseXml(textOf(row.lyrics));
    let verses = xmlFindAll(root, 'verse');
    if (!verses.length) {
      const song = xmlFind(root, 'song');
      if (song) verses = xmlFindAll(song, 'verse');
    }
    const sections = [];
    for (const verse of verses) {
      const name = `${verse.attrs.type ?? ''}${verse.attrs.label ?? ''}`.toUpperCase();
      const lines = xmlChild(verse, 'lines');
      const body = xmlText(lines ?? verse, { br: true }).trim().replace(/\n\s*\n+/g, '\n');
      if (body) sections.push({ name, body });
    }
    if (sections.length) songs.push({ title: title || undefined, sections });
  }
  return songs;
}

// ── EasyWorship SongWords.db: table word (RTF in words, song_id) and optionally song (title/metadata) ──
function decodeEasyWorshipString(input) {
  let s = String(input ?? '');
  s = s.replace(/\\u(-?\d+)\??/g, (_, n) => {
    let code = Number(n);
    if (code < 0) code += 65536;
    return String.fromCodePoint(code);
  });
  s = s.replace(/\\'([0-9a-fA-F]{2})/g, (_, h) => {
    try {
      return new TextDecoder('windows-1252').decode(Uint8Array.from([parseInt(h, 16)]));
    } catch {
      return String.fromCharCode(parseInt(h, 16));
    }
  });
  return s;
}
function cleanRTFTags(text) {
  let cleaned = decodeEasyWorshipString(text);
  let prev;
  do {
    prev = cleaned;
    cleaned = cleaned.replace(/\{[^{}]*\}/g, ' ');
  } while (cleaned !== prev);
  cleaned = cleaned
    .replace(/\\f\d+\\fntnamaut/gi, ' ')
    .replace(/f\d+fntnamaut/gi, ' ')
    .replace(/\\fntnamaut/gi, ' ')
    .replace(/fntnamaut/gi, ' ')
    .replace(/\\[a-z*]+[0-9-]*\s?/gi, ' ')
    .replace(/[{}]/g, '');
  return cleaned.replace(/\s+/g, ' ').trim();
}
const EW_GROUP = /^(?:verse|vers|chorus|refrain|refren|bridge|most|tag|intro|outro|ending|pre[- ]?chorus|pre[- ]?refrain|interlude|break|solo|part|sloha|strofa)(?:\s*\d+)?\s*:?\s*$/i;
const foldLabel = (s) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
function easyWorshipSections(words) {
  const raw = textOf(words);
  const segments = [];
  const re = /\{\\pard([\s\S]*?)\\par\}/g;
  let m;
  while ((m = re.exec(raw))) segments.push(m[1]);
  if (!segments.length) segments.push(...raw.split(/\\par(?![a-z])/gi));
  const slides = [];
  let lines = [];
  let name = '';
  const flush = () => {
    if (lines.length) slides.push({ name, body: joinLines(lines) });
    lines = [];
    name = '';
  };
  for (const seg of segments) {
    if (seg.includes('sdslidemarker')) {
      flush();
      continue;
    }
    const line = cleanRTFTags(seg);
    if (!line) continue;
    const folded = foldLabel(line.replace(/:\s*$/, '').trim());
    if ((EW_GROUP.test(folded) || EW_GROUP.test(line)) && !name) {
      if (lines.length) flush();
      name = line.replace(/:\s*$/, '').trim();
      continue;
    }
    lines.push(line);
  }
  flush();
  return slides;
}
function easyWorshipSongs(tables) {
  const wordTable = tables.word ?? tables.words ?? Object.values(tables).find((rows) => rows.some((r) => 'words' in r));
  if (!wordTable) return [];
  const songRows = Object.values(tables).flatMap((r) => r).filter((r) => 'title' in r && !('words' in r));
  const byId = new Map();
  for (const row of songRows) {
    const id = row.__rowid ?? row.rowid ?? row.id;
    if (id != null) byId.set(String(id), row);
  }
  const songs = [];
  for (const [i, row] of wordTable.entries()) {
    if (!textOf(row.words).trim()) continue;
    const sections = easyWorshipSections(row.words);
    if (!sections.length) continue;
    const meta = byId.get(String(row.song_id ?? row.songid ?? ''));
    let title = textOf(meta?.title).trim();
    if (!title) {
      const first = sections[0].body.split('\n')[0].replace(/[,.!]+$/g, '').trim();
      title = first.length > 40 ? first.slice(0, first.indexOf(' ', 30) > 0 ? first.indexOf(' ', 30) : 40).trim() : first;
    }
    songs.push({ title: title || `Song ${i + 1}`, sections });
  }
  return songs;
}

// ── ZIP archives: Quelea .qsp and VideoPsalm .vpc songbooks ──
function unzip(bytes) {
  const buf = Buffer.from(bytes);
  if (buf.length < 22 || buf.readUInt32LE(0) !== 0x04034b50) return null;
  let eocd = -1;
  const min = Math.max(0, buf.length - 66000);
  for (let p = buf.length - 22; p >= min; p--) {
    if (buf.readUInt32LE(p) === 0x06054b50) {
      eocd = p;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const lho = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    p += 46 + nlen + elen + clen;
    if (name.endsWith('/') || lho + 30 > buf.length || buf.readUInt32LE(lho) !== 0x04034b50) continue;
    const start = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
    if (start + csize > buf.length) continue;
    const src = buf.subarray(start, start + csize);
    let data;
    if (method === 0) data = src;
    else if (method === 8) {
      try {
        data = zlib.inflateRawSync(src, { maxOutputLength: Math.min(usize + 1, 32 * 1024 * 1024) });
      } catch {
        continue;
      }
      if (data.length > usize && usize > 0) continue;
    } else continue;
    entries.push({ name, data });
  }
  return entries;
}
function decodeTextBytes(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1250').decode(bytes);
  }
}
function zipSongs(bytes, filename) {
  const entries = unzip(bytes);
  if (!entries) return null;
  const songs = [];
  for (const entry of entries) {
    if (!entry.data.length || entry.data.includes(0)) continue;
    const text = decodeTextBytes(entry.data).replace(/^\uFEFF/, '');
    if (!text.trim()) continue;
    let models = [];
    try {
      models = readSongs(text, { filename: entry.name });
    } catch {
      models = [];
    }
    for (const m of models) {
      if (m.sections?.length || m.title) songs.push(m);
    }
  }
  return songs;
}

/**
 * Every song in a binary song file → [{ title?, sections }]. Throws when the file cannot be read.
 */
export async function importSongs(bytes, filename) {
  const name = String(filename || '').toLowerCase();
  const buf = Buffer.from(bytes);
  // A .vpc/.qsp can also arrive as plain text (a single VideoPsalm songbook JSON or a Quelea XML file).
  if (name.endsWith('.qsp') || name.endsWith('.vpc')) {
    const zipped = zipSongs(buf, filename);
    if (zipped) return zipped;
    const text = decodeTextBytes(buf).replace(/^\uFEFF/, '');
    const models = readSongs(text, { filename });
    return models;
  }
  const tables = await readSqlite(buf);
  const soft = softProjectorSongs(tables);
  if (soft.length) return soft;
  const ew = easyWorshipSongs(tables);
  if (ew.length) return ew;
  const olp = openLpSongs(tables);
  if (olp.length) return olp;
  return [];
}
