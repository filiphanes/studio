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
 *   publish  lyrics.cmd.load "path" | { path, go }   lyrics.cmd.go 3   lyrics.cmd.blank [true|false]
 *            lyrics.cmd.next / prev / clear (no payload)       (presenter convention; errors → lyrics.error "message")
 *   event    lyrics.lists.changed ["list id"]
 * KV
 *   lyrics.current  loaded song  { path, title, folder, format, sections:[{ name, text }] }
 *   lyrics.live     program out  { path, title, index, count, name, text, blank, updated }
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { actions as actionDefs } from './actions.js';
import { handle } from '../../public/ext-http.js';
import { PRESENTER_VIEWS } from '../../public/presenter-views.js';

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

export async function activate({ bus, log, warn, config, extension, env, actions, cues, createPresenter }) {
  for (const def of actionDefs) await actions.register(def);
  await cues.register({
    id: 'song',
    title: 'Song',
    i18n: { sk: { title: 'Pieseň' } },
    icon: '♪',
    address: 'lyrics.cmd.load',
    value: { path: '', go: 0 },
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
    bus.publish('lyrics.lists.changed'); // setlists resolve against the index (no payload)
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
    bus.publish('lyrics.lists.changed', id);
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
    bus.publish('lyrics.lists.changed', listIdOf(dir, `${base}.txt`));
    return { ok: true, id: listIdOf(dir, `${base}.txt`) };
  }

  const folders = () => {
    const counts = new Map();
    for (const s of library) counts.set(s.folder, (counts.get(s.folder) ?? 0) + 1);
    return [...counts].map(([folder, count]) => ({ folder, count })).sort((a, b) => a.folder.localeCompare(b.folder, undefined, { numeric: true }));
  };

  // ── program state (shared presenter: live record, blank/clear, commands) ──
  let current = (await bus.kv.get('lyrics.current').catch(() => null)) ?? null;

  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const mirror = (live) => {
    if (!config.mirrorToLenverse) return;
    const html = live.blank || live.index < 0 ? '' : `<p>${live.text.split('\n').map(esc).join('<br>')}</p>`;
    fsp.writeFile(path.resolve(root, 'var/song/verse.txt'), html).catch((err) => warn(`mirror failed: ${err.message}`));
  };

  // An explicit selection shows the output; next/prev keep the blank state (same rule as the Bible extension).
  const go = (index, keepBlank = false) => {
    if (!current?.sections?.length) return;
    const i = Math.max(0, Math.min(current.sections.length - 1, index));
    const s = current.sections[i];
    p.update({ path: current.path, title: current.title, index: i, count: current.sections.length, name: s.name, text: s.text, ...(keepBlank ? {} : { blank: false }) });
  };
  const step = (delta) => {
    if (!current) return;
    if (p.live.path !== current.path || p.live.index < 0) return go(delta > 0 ? 0 : current.sections.length - 1, true);
    go(p.live.index + delta, true);
  };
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

  const p = await createPresenter({
    id: 'lyrics',
    idle: { index: -1, name: '', text: '' },
    commands: {
      load: async (d) => {
        await load(d.path ?? d.value);
        if (d.go != null) go(Number(d.go)); // load + go live in one command (a cue can set go)
      },
      go: (d) => {
        const i = Number(d.index ?? d.value);
        if (Number.isFinite(i)) go(i);
      },
      next: () => step(1),
      prev: () => step(-1),
    },
    // Values other extensions can receive (config.lyrics.targets, e.g. OGraf graphic fields); the
    // derivation is shared with OGraf's source links (public/presenter-views.js).
    ...PRESENTER_VIEWS.lyrics,
    onUpdate: mirror,
  });
  p.start();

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
  const unsubs = [
    bus.serve(`ext.${extension.id}.http`, handle(routes)),
    bus.subscribe('actions.lyrics.*', (d, subject) => {
      const id = subject.slice('actions.lyrics.'.length);
      if (id === 'blank') p.blank(typeof d === 'boolean' ? d : undefined);
      else if (id === 'clear') p.clear();
      else if (['next', 'prev'].includes(id)) p.run(id).catch((err) => warn(`action ${id}: ${err.message}`));
      // Context actions: the invoking panel forwards the payload (a verse index, a song path).
      else if (['go', 'load'].includes(id)) p.run(id, d && typeof d === 'object' && !Array.isArray(d) ? d : { value: d }).catch((err) => warn(`action ${id}: ${err.message}`));
    }),
  ];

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
    reindexTimer = setTimeout(() => buildIndex().then(() => bus.publish('lyrics.lists.changed')), 1500);
  });
  for (const d of listDirs) watch(d, () => bus.publish('lyrics.lists.changed'));

  buildIndex().catch((err) => warn(`indexing failed: ${err.message}`));
  log(`lyrics ready: songs=${songsDir}`);

  return () => {
    clearTimeout(reindexTimer);
    for (const w of watchers) w.close();
    for (const off of unsubs) off();
    p.stop();
  };
}
