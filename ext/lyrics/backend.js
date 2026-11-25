/**
 * Lyrics backend. It reuses the LenVerse song module (`modules/song/format.mjs`,
 * a pure isomorphic converter) to read the LenVerse song library and setlists.
 *
 * Paths come from manifest `config`, resolved against the hub's project root
 * (default `../lenverse`). Set LYRICS_ROOT=/path/to/lenverse to override.
 *
 * HTTP API (mounted at /lyrics/v1 by the hub, forwarded to ext.lyrics.http)
 *   GET    /lyrics/v1/search?q&limit     → { results:[{ path, title, folder, snippet? }], indexed, total }
 *   GET    /lyrics/v1/lists              → [{ id, name, readonly, songs:[{ path, title, folder, missing? }] }]
 *            (the Rundown imports a setlist as song cues; the hub UI no longer edits lists)
 *   PUT    /lyrics/v1/setlists/<id> { songs:[path] }  → writes the LenVerse list file atomically (not *.readonly.txt)
 *   POST   /lyrics/v1/setlists { name }  → { ok, id }, a new empty list in the first list directory
 *   GET    /lyrics/v1/folders            → [{ folder, count }]     GET /lyrics/v1/folder?folder= → [{ path, title, folder }]
 * Parameters (KV; any client writes them, this backend applies them — a write is a take)
 *   lyrics.song     "path"  load a song into the Verses panel (prepares it; the output does not change)
 *   lyrics.index    3       take verse 3 of the loaded song (−1: clear the output); a write by a panel or a cue
 *                           also unblanks, NEXT/PREV keep the blank state
 *   lyrics.blank    true    hide the output (keeps the verse)
 * Outputs (KV, read-only)
 *   lyrics.current  loaded song  { path, title, folder, format, sections:[{ name, text }] }
 *   lyrics.live     program out  { path, title, index, count, name, text, blank, updated }
 * Actions  action.lyrics.next | prev | blank (arg: true/false, none toggles) | clear
 * Events   event.lyrics.lists { data: "list id"? } (setlists changed) · event.lyrics.error
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { handle } from '../../public/ext-http.js';

const SONG_RE = /\.(txt|md|xml|json)$/i;
const fold = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const decode = (s) =>
  s
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
const htmlToText = (s) => decode(s.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|h\d|li)>/gi, '\n').replace(/<[^>]+>/g, ''));
const stripChords = (s) => s.replace(/\[[A-H][#b]?[^\]\s]{0,8}\]/g, '');

/** Minimal fallback when LenVerse's format.mjs is unavailable: blank-line blocks with optional [NAME]. */
const fallbackFormat = {
  readSong: (raw) => ({
    sections: raw
      .split(/\n\s*\n/)
      .map((block) => {
        const m = block.match(/^\s*\[([^\]]*)\]\s*([\s\S]*)/);
        return { name: m ? m[1].trim() : '', body: (m ? m[2] : block).trim() };
      })
      .filter((s) => s.body),
  }),
  detectFormat: (filename) => (/\.md$/i.test(filename) ? 'markdown' : 'text'),
};

function toSections(model) {
  const out = [];
  for (const s of model.sections ?? []) {
    let name = (s.name ?? '').trim();
    let body = s.body ?? '';
    const heading = !name && body.match(/^\s*<h\d[^>]*>([\s\S]*?)<\/h\d>/i);
    if (heading) {
      name = htmlToText(heading[1]).trim();
      body = body.slice(heading[0].length);
    }
    const text = stripChords(htmlToText(body))
      .split('\n')
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join('\n');
    if (text) out.push({ name, text });
  }
  return out;
}

export async function activate({ bus, log, warn, config, extension, env, actions, cues, params, events, createPresenter }) {
  await cues.register({
    id: 'song',
    title: 'Song',
    i18n: { sk: { title: 'Pieseň' } },
    icon: 'lyrics',
    // Load the song and take its first verse: two parameter writes, applied in order.
    effects: [
      { address: 'lyrics.song', value: '' },
      { address: 'lyrics.index', value: 0 },
    ],
    match: 'lyrics.>',
    order: 10,
  });
  // Relative paths resolve against the hub's home (the project root, or the working directory of a single executable).
  const projectRoot = env.STUDIO_HOME ? path.resolve(env.STUDIO_HOME) : path.resolve(extension.dir, '..', '..');
  const root = path.resolve(projectRoot, env.LYRICS_ROOT || config.lenverseRoot || '../lenverse');
  const songsDir = path.resolve(root, config.songsDir ?? 'songs');
  const listDirs = (config.listDirs ?? ['var/list', 'lists']).map((d) => path.resolve(root, d));

  let format = fallbackFormat;
  try {
    format = await import(pathToFileURL(path.resolve(root, config.formatModule ?? 'modules/song/format.mjs')).href);
    log(`using LenVerse format.mjs from ${root}`);
  } catch (err) {
    warn(`LenVerse format.mjs not found (${err.message}); falling back to plain-text parsing`);
  }
  if (!fs.existsSync(songsDir)) warn(`songs directory not found: ${songsDir} (set config.lenverseRoot or LYRICS_ROOT)`);

  // ── library index ──
  let library = []; // [{ path, title, folder, key }]
  let byPath = new Map();
  const fullText = new Map(); // path → { plain, folded }
  let indexing = 0;

  async function walk(dir, rel = '') {
    let entries = [];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const out = [];
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) out.push(...(await walk(path.join(dir, e.name), r)));
      else if (SONG_RE.test(e.name)) {
        const title = e.name.replace(SONG_RE, '');
        out.push({ path: r, title, folder: rel, key: fold(`${title} ${rel}`) });
      }
    }
    return out;
  }

  const safePath = (rel) => {
    const abs = path.resolve(songsDir, String(rel ?? ''));
    if (!abs.startsWith(songsDir + path.sep)) throw new Error('path outside songs directory');
    return abs;
  };

  async function readModel(rel) {
    const raw = await fsp.readFile(safePath(rel), 'utf8');
    const fmt = format.detectFormat(rel, raw);
    return { fmt, model: format.readSong(raw, { filename: rel }) };
  }

  async function buildIndex() {
    const run = ++indexing;
    const t0 = Date.now();
    library = (await walk(songsDir)).sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }));
    byPath = new Map(library.map((s) => [s.path, s]));
    log(`indexed ${library.length} songs in ${Date.now() - t0} ms; building full-text index…`);
    events.emit('lists'); // setlists resolve against the index
    fullText.clear();
    for (let i = 0; i < library.length; i++) {
      if (run !== indexing) return; // superseded by a newer reindex
      const s = library[i];
      try {
        const plain = toSections((await readModel(s.path)).model)
          .map((x) => x.text)
          .join('\n')
          .slice(0, 6000);
        fullText.set(s.path, { plain, folded: fold(plain) });
      } catch {
        /* unreadable or malformed file: title search still works */
      }
      if (i % 200 === 0) await new Promise((r) => setImmediate(r));
    }
    log(`full-text index ready (${fullText.size} songs, ${Date.now() - t0} ms)`);
  }

  function search(q, limit = 60) {
    const tokens = fold(String(q ?? '')).split(/\s+/).filter(Boolean);
    if (!tokens.length) return [];
    const titleHits = [];
    const textHits = [];
    for (const s of library) {
      if (tokens.every((t) => s.key.includes(t))) {
        titleHits.push({ s, score: fold(s.title).startsWith(tokens[0]) ? 0 : 1 });
        continue;
      }
      const ft = fullText.get(s.path);
      if (ft && tokens.every((t) => ft.folded.includes(t))) {
        const at = ft.folded.indexOf(tokens[0]);
        const from = ft.plain.lastIndexOf('\n', at) + 1;
        const to = ft.plain.indexOf('\n', at);
        textHits.push({ s, snippet: ft.plain.slice(from, to < 0 ? undefined : to).slice(0, 90) });
      }
    }
    titleHits.sort((a, b) => a.score - b.score);
    return [...titleHits, ...textHits].slice(0, limit).map(({ s, snippet }) => ({ path: s.path, title: s.title, folder: s.folder, ...(snippet ? { snippet } : {}) }));
  }

  // ── setlists: LenVerse list files (one song path per line), editable unless *.readonly.txt ──
  const listIdOf = (dir, file) => `${path.basename(dir)}/${file}`;
  function listFile(id) {
    const [dirName, file] = String(id ?? '').split('/');
    const dir = listDirs.find((d) => path.basename(d) === dirName);
    if (!dir || !file || !/^[^/\\]+\.txt$/.test(file)) throw new Error(`unknown setlist "${id}"`);
    return { dir, file, abs: path.join(dir, file), readonly: file.endsWith('.readonly.txt') };
  }

  async function readLists() {
    const lists = [];
    for (const dir of listDirs) {
      let files = [];
      try {
        files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.txt') && !f.startsWith('.'));
      } catch {
        continue;
      }
      for (const f of files.sort()) {
        const lines = (await fsp.readFile(path.join(dir, f), 'utf8').catch(() => ''))
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean);
        const resolved = lines.filter((p) => byPath.has(p)).length;
        // An empty file is a fresh setlist; a file whose lines are not songs (e.g. LenVerse's path.txt) is not a setlist.
        if (lines.length && !resolved) continue;
        lists.push({
          id: listIdOf(dir, f),
          name: f.replace(/\.txt$/, '').replace(/\.readonly$/, ''),
          readonly: f.endsWith('.readonly.txt'),
          // unresolved lines are kept (marked missing) so saving never drops them
          songs: lines.map((p) => {
            const s = byPath.get(p);
            return s ? { path: p, title: s.title, folder: s.folder } : { path: p, title: path.basename(p).replace(SONG_RE, ''), folder: path.dirname(p), missing: true };
          }),
        });
      }
    }
    return lists;
  }

  async function writeAtomic(abs, text) {
    const tmp = `${abs}.tmp-${process.pid}`;
    await fsp.writeFile(tmp, text);
    await fsp.rename(tmp, abs);
  }

  async function saveList({ id, songs }) {
    const f = listFile(id);
    if (f.readonly) throw new Error(`setlist "${id}" is read-only`);
    if (!Array.isArray(songs) || songs.some((p) => typeof p !== 'string' || p.includes('\n'))) throw new Error('songs must be an array of song paths');
    await writeAtomic(f.abs, songs.length ? `${songs.join('\n')}\n` : '');
    events.emit('lists', { data: id });
    return { ok: true, id, count: songs.length };
  }

  async function createList(d) {
    const name = typeof d === 'string' ? d : d?.name;
    const base = String(name ?? '').trim().replace(/[\\/:*?"<>|\n]+/g, '-').replace(/\.txt$/i, '').slice(0, 80);
    if (!base) throw new Error('a setlist name is required');
    const dir = listDirs[0];
    await fsp.mkdir(dir, { recursive: true });
    const abs = path.join(dir, `${base}.txt`);
    try {
      await fsp.writeFile(abs, '', { flag: 'wx' }); // never overwrite an existing list
    } catch (err) {
      throw new Error(err.code === 'EEXIST' ? `setlist "${base}" already exists` : err.message);
    }
    events.emit('lists', { data: listIdOf(dir, `${base}.txt`) });
    return { ok: true, id: listIdOf(dir, `${base}.txt`) };
  }

  const folders = () => {
    const counts = new Map();
    for (const s of library) counts.set(s.folder, (counts.get(s.folder) ?? 0) + 1);
    return [...counts].map(([folder, count]) => ({ folder, count })).sort((a, b) => a.folder.localeCompare(b.folder, undefined, { numeric: true }));
  };

  // ── program state: parameters in, the live record out ──
  let current = (await bus.kv.get('lyrics.current').catch(() => null)) ?? null;

  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const mirror = (live) => {
    if (!config.mirrorToLenverse) return;
    const html = live.blank || live.index < 0 ? '' : `<p>${live.text.split('\n').map(esc).join('<br>')}</p>`;
    fsp.writeFile(path.resolve(root, 'var/song/verse.txt'), html).catch((err) => warn(`mirror failed: ${err.message}`));
  };

  // `visible` is derived into the record, so a graphic can follow the output with the link `lyrics.live#visible`.
  const p = await createPresenter({
    id: 'lyrics',
    idle: { index: -1, name: '', text: '' },
    derive: (live) => ({ visible: !live.blank && live.index >= 0 && !!live.text }),
    onUpdate: mirror,
  });

  async function load(rel) {
    const { fmt, model } = await readModel(rel);
    const meta = byPath.get(rel);
    current = {
      path: rel,
      title: model.title || meta?.title || path.basename(rel).replace(SONG_RE, ''),
      folder: meta?.folder ?? path.dirname(rel),
      format: fmt,
      sections: toSections(model),
    };
    await bus.kv.put('lyrics.current', current);
  }

  // lyrics.song: load (prepare) a song. Replayed at start only to restore a song that is not loaded yet.
  params.on('lyrics.song', async (rel, { initial }) => {
    if (typeof rel !== 'string' || !rel) return;
    if (initial && current?.path === rel) return;
    await load(rel);
  });

  // lyrics.index: take a verse of the loaded song. An explicit selection shows the output; NEXT/PREV (own
  // writes of the actions) keep the blank state — the same rule as the Bible extension.
  params.on('lyrics.index', (index, { initial, own }) => {
    if (initial) return; // the live record already shows what was taken
    if (index < 0) return p.clear();
    if (!current?.sections?.length) throw new Error('no song is loaded');
    const i = Math.min(current.sections.length - 1, index);
    const s = current.sections[i];
    p.update({ path: current.path, title: current.title, index: i, count: current.sections.length, name: s.name, text: s.text });
    if (!own && p.live.blank) p.setBlank(false);
  });

  /** The verse NEXT/PREV take: from the live verse when the loaded song is on air, else its first/last. */
  const stepTo = (delta) => {
    if (!current?.sections?.length) return null;
    if (p.live.path !== current.path || p.live.index < 0) return delta > 0 ? 0 : current.sections.length - 1;
    return Math.max(0, Math.min(current.sections.length - 1, p.live.index + delta));
  };
  const step = async (delta) => {
    const i = stepTo(delta);
    if (i != null) await params.set('lyrics.index', i);
  };
  const run = { next: () => step(1), prev: () => step(-1), blank: (v) => (typeof v === 'boolean' ? p.setBlank(v) : p.toggleBlank()), clear: () => params.set('lyrics.index', -1) };
  await actions.registerAll(run); // keys, scope and input: the manifest's "actions"

  // The panel API over HTTP (the hub forwards /lyrics/v1 to ext.lyrics.http). All of it is filesystem
  // reads/writes over the LenVerse library and setlist files, so it belongs on HTTP, not request/reply.
  const routes = [
    ['GET', /^\/search$/, (_p, req) => ({ results: search(req.query.q, req.query.limit ? Number(req.query.limit) : undefined), indexed: fullText.size, total: library.length })],
    ['GET', /^\/lists$/, () => readLists()],
    ['GET', /^\/folders$/, () => folders()],
    [
      'GET',
      /^\/folder$/,
      (_p, req) => {
        const f = req.query.folder;
        return library.filter((x) => x.folder === f).map(({ path: p, title, folder }) => ({ path: p, title, folder }));
      },
    ],
    ['PUT', /^\/setlists\/(.+)$/, (m, req) => saveList({ id: m[0], songs: req.body?.songs })],
    ['POST', /^\/setlists$/, (_p, req) => createList(req.body?.name ?? req.body)],
  ];
  const unsubs = [bus.serve(`ext.${extension.id}.http`, handle(routes))];

  // Reindex when the library changes. Notify UIs when setlists change.
  const watchers = [];
  let reindexTimer = null;
  const watch = (dir, fn) => {
    try {
      watchers.push(fs.watch(dir, { recursive: true }, fn));
    } catch {
      /* missing dir */
    }
  };
  watch(songsDir, () => {
    clearTimeout(reindexTimer);
    reindexTimer = setTimeout(() => buildIndex().then(() => events.emit('lists')), 1500);
  });
  for (const d of listDirs) watch(d, () => events.emit('lists'));

  buildIndex().catch((err) => warn(`indexing failed: ${err.message}`));
  log(`lyrics ready: songs=${songsDir}`);

  return () => {
    clearTimeout(reindexTimer);
    for (const w of watchers) w.close();
    for (const off of unsubs) off();
    p.stop();
  };
}
