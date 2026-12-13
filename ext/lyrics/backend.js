/**
 * Lyrics backend over the LenVerse song library and setlists (config paths, LYRICS_ROOT override).
 * Requests: lyrics/@search, suggest, lists, setlists, folders, folder, upload, rename, delete. Parameters:
 * lyrics/song|index|blank. Outputs: lyrics/current|live. Commands: lyrics/@command/next|prev|blank|clear.
 * Events: event/lyrics/error; event/lyrics/renamed { address: 'lyrics/song', from, to, folder } (a cue that loads the
 * song follows it: the Rundown rewrites the value), event/lyrics/deleted { path, folder }.
 * Library layout and parameters: ext/lyrics/README.md.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveWithin } from '../../sdk/node/files.js';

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

export async function activate({ bus, kv, log, warn, config, env, params, events, createPresenter }) {
  // Relative paths resolve against the hub's home (the project root, or the working directory of a single executable).
  const projectRoot = path.resolve(env.STUDIO_HOME);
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
  let library = []; // [{ path, title, folder, key, foldedTitle }]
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
        out.push({ path: r, title, folder: rel, key: fold(`${title} ${rel}`), foldedTitle: fold(title) });
      }
    }
    return out;
  }

  const safePath = (rel) => {
    try {
      return resolveWithin(songsDir, rel);
    } catch {
      throw new Error('path outside songs directory');
    }
  };

  async function readModel(rel) {
    const raw = await fsp.readFile(safePath(rel), 'utf8');
    const fmt = format.detectFormat(rel, raw);
    return { fmt, model: format.readSong(raw, { filename: rel }) };
  }

  async function buildIndex() {
    const run = ++indexing;
    const t0 = Date.now();
    const found = (await walk(songsDir)).sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }));
    if (run !== indexing) return; // superseded by a newer reindex
    library = found;
    byPath = new Map(library.map((s) => [s.path, s]));
    log(`indexed ${library.length} songs in ${Date.now() - t0} ms; building full-text index…`);
    fullText.clear();
    for (let i = 0; i < library.length; i += 16) {
      if (run !== indexing) return; // superseded by a newer reindex
      await Promise.all(
        library.slice(i, i + 16).map(async (s) => {
          if (run !== indexing) return;
          try {
            const plain = toSections((await readModel(s.path)).model)
              .map((x) => x.text)
              .join('\n')
              .slice(0, 6000);
            if (run !== indexing) return; // a newer reindex owns the index now
            fullText.set(s.path, { plain, folded: fold(plain) });
          } catch {
            /* unreadable or malformed file: title search still works */
          }
        }),
      );
      await new Promise((r) => setImmediate(r));
    }
    if (run !== indexing) return;
    log(`full-text index ready (${fullText.size} songs, ${Date.now() - t0} ms)`);
  }

  function search(q, limit = 60) {
    const tokens = fold(String(q ?? '')).split(/\s+/).filter(Boolean);
    if (!tokens.length) return [];
    const titleHits = [];
    const textHits = [];
    for (const s of library) {
      if (tokens.every((t) => s.key.includes(t))) {
        titleHits.push({ s, score: s.foldedTitle.startsWith(tokens[0]) ? 0 : 1 });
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

  // ── setlists: LenVerse list files (one song path per line) ──
  const listIdOf = (dir, file) => `${path.basename(dir)}/${file}`;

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
          songs: lines.map((p) => {
            const s = byPath.get(p);
            return s ? { path: p, title: s.title, folder: s.folder } : { path: p, title: path.basename(p).replace(SONG_RE, ''), folder: path.dirname(p) };
          }),
        });
      }
    }
    return lists;
  }

  const folders = () => {
    const counts = new Map();
    for (const s of library) counts.set(s.folder, (counts.get(s.folder) ?? 0) + 1);
    return [...counts].map(([folder, count]) => ({ folder, count })).sort((a, b) => a.folder.localeCompare(b.folder, undefined, { numeric: true }));
  };

  // ── program state: parameters in, the live record out ──
  let current = (await kv.get('lyrics/current').catch(() => null)) ?? null; // before the replay: read the storage

  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const mirror = (live) => {
    if (!config.mirrorToLenverse) return;
    const html = live.blank || live.index < 0 ? '' : `<p>${live.text.split('\n').map(esc).join('<br>')}</p>`;
    fsp.writeFile(path.resolve(root, 'var/song/verse.txt'), html).catch((err) => warn(`mirror failed: ${err.message}`));
  };

  // `visible` is derived into the record, so a graphic can follow the output with the link `lyrics/live#visible`.
  const p = await createPresenter({
    id: 'lyrics',
    idle: { index: -1, name: '', text: '' },
    derive: (live) => ({ visible: !live.blank && live.index >= 0 && !!live.text }),
    onUpdate: mirror,
    step: (delta) => step(delta),
    clear: () => params.set('lyrics/index', -1),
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
    await params.set('lyrics/current', current); // the owner writes its read-only output through params
  }

  // lyrics/song: load (prepare) a song. Replayed at start only to restore a song that is not loaded yet.
  params.on('lyrics/song', async (rel, { initial }) => {
    if (typeof rel !== 'string' || !rel) return;
    if (initial && current?.path === rel) return;
    await load(rel);
  });

  // A song is framed by two empty slides, so the operator clears the screen before the first verse and after the
  // last one by stepping, like any verse: index -1 (the cleared state, the song stays loaded) and index `count`
  // (the end). A song whose own first or last section is already empty needs no frame on that side.
  const isEmpty = (s) => !String(s?.text ?? '').trim();
  const frame = () => {
    const n = current?.sections?.length ?? 0;
    return { lo: n && isEmpty(current.sections[0]) ? 0 : -1, hi: n && isEmpty(current.sections[n - 1]) ? n - 1 : n };
  };

  // lyrics/index: take a verse of the loaded song (-1 clears, `count` is the empty end slide). An explicit
  // selection shows the output; NEXT/PREV (own writes of the commands) keep the blank state — the same rule as
  // the Bible extension.
  params.on('lyrics/index', (index, { initial, own }) => {
    if (initial) return; // the live record already shows what was taken
    const n = current?.sections?.length ?? 0;
    if (index < 0) {
      p.clear();
      // the loaded song stays the live one, before its first verse: NEXT takes verse 1
      if (n) p.update({ path: current.path, title: current.title, count: n });
      return;
    }
    if (!n) throw new Error('no song is loaded');
    const i = Math.min(frame().hi, index);
    const s = current.sections[i] ?? { name: '', text: '' }; // i === n: the empty end slide
    p.update({ path: current.path, title: current.title, index: i, count: n, name: s.name, text: s.text });
    if (!own) p.take();
  });

  /**
   * The slide NEXT/PREV take: from the live one when the loaded song is on air (the empty frame slides included),
   * else its first/last verse. Null when there is nowhere to go.
   */
  const stepTo = (delta) => {
    const n = current?.sections?.length ?? 0;
    if (!n) return null;
    if (p.live.path !== current.path) return delta > 0 ? 0 : n - 1;
    const { lo, hi } = frame();
    const from = p.live.index < 0 ? -1 : p.live.index;
    const to = Math.max(lo, Math.min(hi, from + delta));
    return to === from ? null : to;
  };
  const step = async (delta) => {
    const i = stepTo(delta);
    if (i != null) await params.set('lyrics/index', i);
  };
  // blank/clear/next/prev are registered by the presenter (keys, scope and input: the manifest's "commands").

  /**
   * Add (or replace) one song file in the library: `{ folder, name, text }`, from the Songs panel's upload. The
   * name keeps its extension (.txt .md .xml .json, the formats the library reads) and the text must read as at
   * least one verse, so a wrong file is refused instead of joining the library as an empty song. Written through
   * a temporary file, then indexed at once (the folder watcher reindexes later as well); a song that is loaded is
   * reloaded. → { path, title, folder, verses }; an error message leaves out the file name (the caller has it).
   */
  const MAX_SONG_BYTES = 512 * 1024;
  async function upload(d) {
    const name = String(d?.name ?? '').trim();
    const folder = String(d?.folder ?? '').trim().replace(/^\/+|\/+$/g, '');
    const text = typeof d?.text === 'string' ? d.text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n') : null;
    if (!name || /[\\/]/.test(name) || name.startsWith('.') || name.length > 200) throw new Error(`not a file name: ${name || '(empty)'}`);
    if (!SONG_RE.test(name)) throw new Error('a song is a .txt, .md, .xml or .json file');
    if (text == null || !text.trim()) throw new Error('the file is empty');
    if (Buffer.byteLength(text) > MAX_SONG_BYTES) throw new Error(`larger than ${MAX_SONG_BYTES / 1024} KB`);
    if (folder && folder.split('/').some((seg) => !seg || seg.startsWith('.'))) throw new Error(`not a folder: ${folder}`); // no '', '.', '..' or hidden
    const rel = folder ? `${folder}/${name}` : name;
    const abs = safePath(rel);
    let sections;
    try {
      sections = toSections(format.readSong(text, { filename: rel }));
    } catch (err) {
      throw new Error(`cannot read the song (${err.message})`);
    }
    if (!sections.length) throw new Error('no verses found');
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    const tmp = path.join(path.dirname(abs), `.${name}.${process.pid}.upload`);
    await fsp.writeFile(tmp, text, 'utf8');
    await fsp.rename(tmp, abs);

    const title = name.replace(SONG_RE, '');
    const entry = { path: rel, title, folder, key: fold(`${title} ${folder}`), foldedTitle: fold(title) };
    library = [...library.filter((x) => x.path !== rel), entry].sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }));
    byPath = new Map(library.map((x) => [x.path, x]));
    const plain = sections.map((x) => x.text).join('\n').slice(0, 6000);
    fullText.set(rel, { plain, folded: fold(plain) });
    if (current?.path === rel) await load(rel);
    log(`uploaded ${rel} (${sections.length} verses)`);
    return { path: rel, title, folder, verses: sections.length };
  }

  // ── rename and delete: only inside the songs folder ──
  // A path is a song or folder of the library (no '', '.', '..' or hidden segment), resolved inside songsDir; a new
  // name is one name (no separator), so a rename never leaves its folder.
  const BAD_NAME = /[\\/\x00-\x1f\x7f]/;
  const libraryPath = (rel) => {
    const r = String(rel ?? '').trim().replace(/^\/+|\/+$/g, '');
    if (!r || r.split('/').some((s) => !s || s === '.' || s === '..' || s.startsWith('.'))) throw new Error(`not a song or folder: ${r || '(empty)'}`);
    return { rel: r, abs: safePath(r) };
  };
  const under = (p, from, isDir) => p === from || (isDir && p.startsWith(`${from}/`));
  const parentOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
  const reindexed = () => {
    library.sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }));
    byPath = new Map(library.map((x) => [x.path, x]));
  };

  /** A new name for a song (its title: the extension stays) or a folder, in place → { path, from }. */
  async function rename(d) {
    const { rel: from, abs } = libraryPath(d?.path);
    const st = await fsp.lstat(abs).catch(() => null);
    if (!st || !(st.isDirectory() || (st.isFile() && SONG_RE.test(from)))) throw new Error(`no song or folder ${from}`);
    const isDir = st.isDirectory();
    const ext = isDir ? '' : from.match(SONG_RE)[0];
    let name = String(d?.name ?? '').trim();
    if (ext && name.toLowerCase().endsWith(ext.toLowerCase())) name = name.slice(0, -ext.length).trim();
    if (!name || name === '.' || name === '..' || name.startsWith('.') || BAD_NAME.test(name) || name.length > 200) throw new Error(`not a name: ${name || '(empty)'}`);
    name += ext;
    const to = parentOf(from) ? `${parentOf(from)}/${name}` : name;
    if (to === from) return { path: to, from };
    const dst = safePath(to);
    const there = await fsp.lstat(dst).catch(() => null);
    // Never replaces another song or folder; a change of letter case renames the same entry.
    if (there && !(there.ino === st.ino && there.dev === st.dev)) throw new Error(`"${name}" is already there`);
    await fsp.rename(abs, dst);

    const moved = (p) => (under(p, from, isDir) ? to + p.slice(from.length) : null);
    library = library.map((s) => {
      const np = moved(s.path);
      if (np == null) return s;
      const folder = parentOf(np);
      const title = np.split('/').pop().replace(SONG_RE, '');
      return { path: np, title, folder, key: fold(`${title} ${folder}`), foldedTitle: fold(title) };
    });
    reindexed();
    for (const [p, ft] of [...fullText]) {
      const np = moved(p);
      if (np != null) fullText.delete(p), fullText.set(np, ft);
    }
    // The loaded song follows: the parameter names the new path (a restart restores it), the live record too.
    const loaded = current?.path != null ? moved(current.path) : null;
    if (loaded != null) {
      await load(loaded);
      await params.set('lyrics/song', loaded);
      if (p.live.path != null && moved(p.live.path) != null) p.update({ path: moved(p.live.path), title: current.title });
    }
    events.emit('renamed', { data: { address: 'lyrics/song', from, to, folder: isDir } });
    log(`renamed ${from} → ${to}`);
    return { path: to, from };
  }

  /** Delete a song file, or a folder and the songs in it → { path }. */
  async function remove(d) {
    const { rel, abs } = libraryPath(d?.path);
    const st = await fsp.lstat(abs).catch(() => null);
    if (!st || !(st.isDirectory() || (st.isFile() && SONG_RE.test(rel)))) throw new Error(`no song or folder ${rel}`);
    const isDir = st.isDirectory();
    await fsp.rm(abs, { recursive: isDir });
    library = library.filter((s) => !under(s.path, rel, isDir));
    reindexed();
    for (const p of [...fullText.keys()]) if (under(p, rel, isDir)) fullText.delete(p);
    events.emit('deleted', { data: { path: rel, folder: isDir } });
    log(`deleted ${rel}`);
    return { path: rel };
  }

  // Reads over the LenVerse library: Zenoh endpoints of this backend's service.
  const requests = {
    search: (d) => ({ results: search(d?.q, d?.limit != null ? Number(d.limit) : undefined), indexed: fullText.size, total: library.length }),
    // The shared suggestion contract (`x-ui.suggest` on lyrics/song): any form that edits a song autocompletes here.
    suggest: (d) => ({
      items: search(d?.q, d?.limit != null ? Number(d.limit) : 12).map((s) => ({ value: s.path, label: s.title, hint: s.folder, title: s.snippet ? `${s.path}\n${s.snippet}` : s.path })),
    }),
    lists: () => readLists(),
    // The Rundown's import contract (`"contributes": { "rundown.import": … }`): each setlist as cue-drop payloads of
    // this extension's own `song` cue item, so the Rundown builds the cues without knowing what a song is.
    setlists: async () => (await readLists()).map((l) => ({ id: l.id, name: l.name, cues: l.songs.map((s) => ({ item: 'lyrics.song', value: s.path, title: s.title || s.path })) })),
    folders: () => folders(),
    folder: (f) => library.filter((x) => x.folder === f).map(({ path: p, title, folder }) => ({ path: p, title, folder })),
    upload: (d) => upload(d),
    rename: (d) => rename(d),
    delete: (d) => remove(d),
  };
  for (const [op, fn] of Object.entries(requests)) bus.serve(`lyrics/@${op}`, fn);

  // Reindex when the library changes.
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
    reindexTimer = setTimeout(() => buildIndex(), 1500);
  });

  buildIndex().catch((err) => warn(`indexing failed: ${err.message}`));
  log(`lyrics ready: songs=${songsDir}`);
}
