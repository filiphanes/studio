/**
 * Lyrics backend over the show's song library, files/lyrics/songs, and setlists, files/lyrics/lists.
 * Requests: lyrics/@search, suggest, lists, setlists, folders, folder, upload, import, open, save, rename, delete, restore. Parameters:
 * lyrics/song|index|blank. Outputs: lyrics/current|live. Commands: lyrics/@command/next|prev|blank|clear.
 * Events: event/lyrics/error; event/lyrics/renamed { address: 'lyrics/song', from, to, folder } (a cue that loads the
 * song follows it: the Rundown rewrites the value), event/lyrics/deleted { path, folder }, event/lyrics/changed
 * { path? } (a song's words, or without a path anything in the folder).
 * A song whose file changes (the editor, an upload, any program on this machine) changes where it is shown: the loaded
 * song, and the verse on air at once (refresh(), follow.js).
 * The reply to a change of a song file has `undo`, the request that takes it back (docs/extensions.md "Undo").
 * Library layout and parameters: ext/lyrics/README.md.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { codeOf, fail } from '@studio/codes';
import { fold } from '@studio/util';
import { resolveWithin } from '@studio/node/files';
import { firstIndex, followVerse, isEmpty } from './follow.js';
import { SONG_DATABASE_RE, SONG_FILE_RE, SONG_LIBRARY_RE, SONG_READ_EXTENSIONS, detectFormat, isPlain, readSong, readSongs, toSections, toText } from './format.js';
import { emptySong, retitleSong, rewriteSong } from './write.js';
import { importSongs } from './importers.js';

const SONG_RE = SONG_FILE_RE;
const SONG_FILE_LIST = SONG_READ_EXTENSIONS.map((ext) => `.${ext}`).join(', ');
/** The verses of a model without where they start in the file (that is the editor's). */
const versesOf = (model) => toSections(model).map(({ name, text }) => ({ name, text }));

export async function activate({ bus, kv, log, warn, config, env, files, params, events, createPresenter }) {
  const songsDir = files.path('songs');
  const listsDir = files.path('lists');
  for (const dir of [songsDir, listsDir]) await fsp.mkdir(dir, { recursive: true }); // a new show: empty, and watched

  // ── library index ──
  let library = []; // [{ path, title, folder, key, foldedTitle }]
  let byPath = new Map();
  const fullText = new Map(); // path → { plain, folded }
  let indexing = 0;

  const under = (p, from, isDir) => p === from || (isDir && p.startsWith(`${from}/`));
  const parentOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
  const songOf = (rel) => {
    const title = path.basename(rel).replace(SONG_RE, '');
    const folder = parentOf(rel);
    return { path: rel, title, folder, key: fold(`${title} ${folder}`), foldedTitle: fold(title) };
  };
  const textRecord = (sections) => {
    const plain = sections
      .map((x) => x.text)
      .join('\n')
      .slice(0, 6000);
    return { plain, folded: fold(plain) };
  };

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
      else if (SONG_RE.test(e.name)) out.push(songOf(r));
    }
    return out;
  }

  const safePath = (rel) => {
    try {
      return resolveWithin(songsDir, rel);
    } catch {
      throw fail('invalid', 'path outside songs directory');
    }
  };

  async function readModel(rel) {
    const raw = await fsp.readFile(safePath(rel), 'utf8');
    return { fmt: detectFormat(rel, raw), model: readSong(raw, { filename: rel }) };
  }

  /** The searchable text of one song, at most 6000 characters. */
  async function textOf(rel) {
    return textRecord(toSections((await readModel(rel)).model));
  }

  async function buildIndex() {
    const run = ++indexing;
    const t0 = Date.now();
    const found = (await walk(songsDir)).sort(byTitle);
    if (run !== indexing) return; // superseded by a newer reindex
    library = found;
    byPath = new Map(library.map((s) => [s.path, s]));
    log(`indexed ${library.length} songs in ${Date.now() - t0} ms; building full-text index…`);
    for (const rel of new Set([current?.path, p.live.path])) {
      if (byPath.has(rel)) await refresh(rel).catch((err) => warn(`${rel} changed on disk: ${err.message}`));
    }
    if (run !== indexing) return;
    fullText.clear();
    // `found`, not `library`: a song written or removed meanwhile makes that another list.
    for (let i = 0; i < found.length; i += 16) {
      if (run !== indexing) return; // superseded by a newer reindex
      await Promise.all(
        found.slice(i, i + 16).map(async (s) => {
          if (run !== indexing || !byPath.has(s.path)) return;
          try {
            const text = await textOf(s.path);
            if (run !== indexing || !byPath.has(s.path)) return; // a newer reindex owns the index now, or the song is gone
            fullText.set(s.path, text);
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

  /** Drops paths that another path in the set already covers (a folder covers everything under it). */
  function prunePaths(paths) {
    const list = [...new Set(paths)].sort();
    const out = [];
    for (const p of list) {
      if (p === '') return [''];
      if (out.some((a) => under(p, a, true))) continue;
      out.push(p);
    }
    return out;
  }

  /**
   * A path as the disk spells it, or null when it is gone. A disk that ignores case, or the form of an accent, still opens a
   * renamed file by its old name, so the folder's own list decides.
   */
  async function pathOnDisk(rel) {
    const name = path.basename(rel);
    const names = await fsp.readdir(path.dirname(safePath(rel))).catch(() => []);
    const found = names.includes(name) ? name : names.find((n) => n.normalize() === name.normalize());
    if (found == null) return null;
    return parentOf(rel) ? `${parentOf(rel)}/${found}` : found;
  }

  /**
   * Updates the index for the paths a file watcher reported: a song file, a folder, or something gone. Only those
   * subtrees are walked and only changed or new songs are re-read, so an edit never re-reads the whole library. When
   * a path disappeared its parent is walked too, to find a rename or a new name; unchanged songs keep their text.
   */
  async function reindexPaths(paths, { reread = false } = {}) {
    const reported = prunePaths(paths);
    if (!reported.length) return;
    const t0 = Date.now();
    const known = new Set(library.map((s) => s.path));
    const changed = new Set();
    const roots = new Set();
    for (const rel of reported) {
      const at = await pathOnDisk(rel);
      if (at != null) changed.add(at);
      roots.add(at ?? parentOf(rel)); // '' is the songs root: a renamed or deleted top-level entry is found there
    }
    const plans = [];
    for (const root of prunePaths([...roots])) {
      const abs = root ? safePath(root) : songsDir;
      const st = await fsp.lstat(abs).catch(() => null);
      let found = [];
      if (st?.isFile()) found = SONG_RE.test(path.basename(root)) ? [songOf(root)] : [];
      else if (st?.isDirectory()) found = await walk(abs, root);
      const oldPaths = library.filter((s) => root === '' || under(s.path, root, true)).map((s) => s.path);
      const texts = new Map();
      for (const s of found) {
        if (!reread && known.has(s.path) && ![...changed].some((c) => under(s.path, c, true))) continue;
        try {
          texts.set(s.path, await textOf(s.path));
        } catch {
          texts.set(s.path, null); // unreadable or malformed: title search still works
        }
      }
      plans.push({ root, found, oldPaths, texts });
    }
    // Apply in one step after the reads, so edits made meanwhile are not half overwritten.
    const drop = new Set(plans.flatMap((p) => p.oldPaths));
    const all = new Map(library.filter((s) => !drop.has(s.path)).map((s) => [s.path, s]));
    for (const { found, oldPaths } of plans) {
      for (const s of found) all.set(s.path, s);
      const foundPaths = new Set(found.map((s) => s.path));
      for (const p of oldPaths) if (!foundPaths.has(p)) fullText.delete(p);
    }
    library = [...all.values()];
    const touchedLoaded = new Set();
    const loaded = new Set([current?.path, p.live.path].filter(Boolean));
    for (const plan of plans) {
      for (const [p, text] of plan.texts) {
        if (text) fullText.set(p, text);
        else fullText.delete(p);
        if (loaded.has(p)) touchedLoaded.add(p);
      }
    }
    reindexed();
    for (const rel of touchedLoaded) if (byPath.has(rel)) await refresh(rel).catch((err) => warn(`${rel} changed on disk: ${err.message}`));
    log(`reindexed ${reported.length} path(s) in ${Date.now() - t0} ms (${fullText.size} songs)`);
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

  // ── setlists: text files with one song path per line ──
  async function readLists() {
    const lists = [];
    const names = (await fsp.readdir(listsDir).catch(() => [])).filter((f) => f.endsWith('.txt') && !f.startsWith('.'));
    for (const f of names.sort()) {
      const lines = (await fsp.readFile(path.join(listsDir, f), 'utf8').catch(() => ''))
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      // An empty file is a fresh setlist; a file whose lines are not songs is not a setlist.
      if (lines.length && !lines.some((p) => byPath.has(p))) continue;
      lists.push({
        id: f,
        name: f.replace(/\.txt$/, '').replace(/\.readonly$/, ''),
        songs: lines.map((p) => {
          const s = byPath.get(p);
          return s ? { path: p, title: s.title, folder: s.folder } : { path: p, title: path.basename(p).replace(SONG_RE, ''), folder: path.dirname(p) };
        }),
      });
    }
    return lists;
  }

  /** A song or folder was renamed: the setlists name songs by their path, one to a line. Every other line stays as it is. */
  async function renameInLists(moved) {
    for (const f of await fsp.readdir(listsDir).catch(() => [])) {
      if (!f.endsWith('.txt') || f.startsWith('.')) continue;
      try {
        const raw = await fsp.readFile(path.join(listsDir, f), 'utf8');
        let n = 0;
        const next = raw.replace(/[^\r\n]+/g, (line) => {
          const to = moved(line.trim());
          return to == null ? line : (n++, line.replace(line.trim(), () => to));
        });
        if (!n) continue;
        await files.put(`lists/${f}`, next);
        log(`setlist ${f}: ${n} line(s) follow the rename`);
      } catch (err) {
        warn(`setlist ${f} does not follow the rename: ${err.message}`);
      }
    }
  }

  const folders = () => {
    const counts = new Map();
    for (const s of library) counts.set(s.folder, (counts.get(s.folder) ?? 0) + 1);
    return [...counts].map(([folder, count]) => ({ folder, count })).sort((a, b) => a.folder.localeCompare(b.folder, undefined, { numeric: true }));
  };

  // ── program state: parameters in, the live record out ──
  let current = (await kv.fetch('lyrics/current')) ?? null; // before the replay: read the storage

  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  // The live verse as HTML in a file another program reads (`config.mirrorFile`; relative to the hub's home).
  const mirror = (live) => {
    if (!config.mirrorFile) return;
    const html = live.blank || live.index < 1 ? '' : `<p>${live.text.split('\n').map(esc).join('<br>')}</p>`;
    fsp.writeFile(path.resolve(env.STUDIO_HOME, config.mirrorFile), html).catch((err) => warn(`mirror failed: ${err.message}`));
  };

  // `visible` is derived into the record, so a graphic can follow the output with the link `lyrics/live#visible`.
  const p = await createPresenter({
    id: 'lyrics',
    idle: { index: 0, name: '', text: '' },
    derive: (live) => ({ visible: !live.blank && live.index > 0 && !!live.text }),
    onUpdate: mirror,
    step: (delta) => step(delta),
    clear: () => params.set('lyrics/index', 0),
  });

  // A song is framed by two empty slides, so the operator clears the screen before the first verse and after the last one
  // by stepping, like any verse: index 0 (the cleared state, the song stays loaded) and the one after the last verse. A
  // song whose own first or last section is already empty needs no frame on that side (numbering: follow.js).
  /** The number of the last verse, which is also how many follow slide 0 (`count`). */
  const lastVerse = (sections) => firstIndex(sections) + sections.length - 1;
  /** The number of the last slide: the empty end slide. */
  const endSlide = (sections) => lastVerse(sections) + (isEmpty(sections.at(-1)) ? 0 : 1);

  // The verses the song on air had when it was last read: where its verse is after an edit is told from them.
  let onAir = p.live.path === current?.path ? (current?.sections ?? null) : null;
  if (!onAir && p.live.path) onAir = await readModel(p.live.path).then(({ model }) => versesOf(model), () => null);

  /** A song as `lyrics/current` holds it, read from its file. */
  async function readRecord(rel) {
    const { fmt, model } = await readModel(rel);
    const meta = byPath.get(rel);
    return {
      path: rel,
      title: model.title || meta?.title || path.basename(rel).replace(SONG_RE, ''),
      folder: meta?.folder ?? path.dirname(rel),
      format: fmt,
      sections: versesOf(model),
    };
  }

  async function load(rel) {
    current = await readRecord(rel);
    await params.set('lyrics/current', current); // the owner writes its read-only output through params
  }

  /**
   * A song's file changed, or moved (`from`: the path it had). The loaded song is read again, and the verse on air
   * shows its new words at once, blanked or not; a verse that is gone stays on the screen until the next take
   * (follow.js). Nothing is written when nothing changed. A file with no verses (another program is writing it) leaves
   * the song as it was read.
   */
  async function refresh(rel, from = rel) {
    if (current?.path !== from && p.live.path !== from) return;
    const next = await readRecord(rel);
    if (!next.sections.length && rel === from) return;
    if (current?.path === from && JSON.stringify(current) !== JSON.stringify(next)) {
      current = next;
      await params.set('lyrics/current', current);
    }
    if (p.live.path !== from) return;
    const { sections } = next;
    const first = firstIndex(sections);
    const count = lastVerse(sections);
    let live = { path: rel, title: next.title, index: 0, count }; // cleared stays cleared
    if (p.live.index > 0) {
      const { index, found } = onAir ? followVerse(onAir, sections, p.live.index - firstIndex(onAir)) : { index: Math.min(p.live.index - first, sections.length), found: false };
      const { name, text } = sections[index] ?? { name: '', text: '' }; // the empty end slide
      live = { ...live, index: index + first, ...(found ? { name, text } : {}) };
    }
    onAir = sections;
    if (Object.entries(live).some(([k, v]) => p.live[k] !== v)) p.update(live);
  }

  // lyrics/song: load a song and take its empty slide before the first verse, so another song's verse leaves the
  // screen and NEXT takes verse 1. Loading the song on air again, or renaming it (own), keeps its verse. Replayed at
  // start only to restore a song that is not loaded yet.
  params.on(
    'lyrics/song',
    async (rel, { initial, own }) => {
      if (typeof rel !== 'string' || !rel) return;
      if (initial && current?.path === rel) return;
      await load(rel);
      if (!initial && !own && p.live.path !== rel) await params.set('lyrics/index', 0);
    },
    {
      async check(rel) {
        if (typeof rel !== 'string' || !rel) return;
        const { model } = await readModel(rel).catch((err) => {
          throw err.code === 'ENOENT' ? fail('invalid', `no song ${rel}`) : fail(codeOf(err.code), `cannot read ${rel} (${err.message})`);
        });
        if (!toSections(model).length) throw fail('invalid', `${rel} has no verses`);
      },
    },
  );

  // lyrics/index: take a verse of the loaded song (0 clears, `count` + 1 is the empty end slide). An explicit
  // selection shows the output; NEXT/PREV (own writes of the commands) keep the blank state — the same rule as
  // the Bible extension.
  params.on('lyrics/index', (index, { initial, own }) => {
    if (initial) return; // the live record already shows what was taken
    const sections = current?.sections ?? [];
    if (sections.length) onAir = sections;
    if (index < 1) {
      p.clear();
      // the loaded song stays the live one, before its first verse: NEXT takes verse 1
      if (sections.length) p.update({ path: current.path, title: current.title, count: lastVerse(sections) });
      return;
    }
    if (!sections.length) throw fail('invalid', 'no song is loaded');
    const i = Math.min(endSlide(sections), index);
    const s = sections[i - firstIndex(sections)] ?? { name: '', text: '' }; // the empty end slide
    p.update({ path: current.path, title: current.title, index: i, count: lastVerse(sections), name: s.name, text: s.text });
    if (!own) p.take();
  });

  /**
   * The slide NEXT/PREV take: from the live one when the loaded song is on air (the empty frame slides included),
   * else its first/last verse. Null when there is nowhere to go.
   */
  const stepTo = (delta) => {
    const sections = current?.sections ?? [];
    if (!sections.length) return null;
    const end = endSlide(sections);
    if (p.live.path !== current.path) return delta > 0 ? Math.min(1, end) : lastVerse(sections);
    const to = Math.max(0, Math.min(end, p.live.index + delta));
    return to === p.live.index ? null : to;
  };
  const step = async (delta) => {
    const i = stepTo(delta);
    if (i != null) await params.set('lyrics/index', i);
  };
  // blank/clear/next/prev are registered by the presenter (keys, scope and input: the manifest's "commands").

  // ── writing songs ──
  const MAX_SONG_BYTES = 512 * 1024;
  const byTitle = (a, b) => a.title.localeCompare(b.title, undefined, { numeric: true });

  /** What was typed or uploaded as the text of a song file; a refusal says what is wrong with it. */
  function songText(value) {
    const text = typeof value === 'string' ? value.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n') : '';
    if (!text.trim()) throw fail('invalid', 'the file is empty');
    if (Buffer.byteLength(text) > MAX_SONG_BYTES) throw fail('too-large', `larger than ${MAX_SONG_BYTES / 1024} KB`);
    return text;
  }

  /**
   * Write one song file through the hub, which tells the show's other hubs (they keep a copy), and index it at once
   * (the folder watcher notices files changed by other programs). A text that reads as no verse is refused, so a wrong
   * file never joins the library as an empty song. → { path, title, folder, verses }
   */
  async function writeSong(rel, text, known = null) {
    let sections = known;
    if (!sections) {
      try {
        sections = versesOf(readSong(text, { filename: rel }));
      } catch (err) {
        throw fail('invalid', `cannot read the song (${err.message})`);
      }
    }
    if (!sections.length) throw fail('invalid', 'no verses found');
    await files.put(`songs/${rel}`, text);

    const song = songOf(rel);
    library = [...library.filter((x) => x.path !== rel), song];
    reindexed();
    fullText.set(rel, textRecord(sections));
    return { path: rel, title: song.title, folder: song.folder, verses: sections.length };
  }

  /** A new .txt path for a song of `title` in `folder` that is not there yet (`Title (2).txt` when taken). */
  async function freeTxtPath(folder, title) {
    const base = String(title || '').trim().replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '_').replace(/^\.+/, '').slice(0, 180) || 'Song';
    let rel = folder ? `${folder}/${base}.txt` : `${base}.txt`;
    for (let n = 2; byPath.has(rel) || (await fsp.lstat(safePath(rel)).catch(() => null)); n++) {
      rel = folder ? `${folder}/${base} (${n}).txt` : `${base} (${n}).txt`;
    }
    return rel;
  }

  /**
   * Add (or replace) one song file in the library: `{ folder, name, text }`, from an upload in the Library. The
   * name keeps its extension (the formats the library reads). A song that is loaded or on air
   * shows the new file. → { path, title, folder, verses }; an error message leaves out the file name (the caller has it).
   */
  async function upload(d) {
    const name = String(d?.name ?? '').trim();
    if (typeof d?.data === 'string' && SONG_LIBRARY_RE.test(name)) return importFile(d);
    if (SONG_DATABASE_RE.test(name) && typeof d?.text === 'string') return importFile({ ...d, data: d.text });
    const folder = String(d?.folder ?? '').trim().replace(/^\/+|\/+$/g, '');
    if (!name || /[\\/]/.test(name) || name.startsWith('.') || name.length > 200) throw fail('invalid', `not a file name: ${name || '(empty)'}`);
    if (!SONG_RE.test(name)) throw fail('invalid', `not a song file: a song is one of ${SONG_FILE_LIST}`);
    if (folder && folder.split('/').some((seg) => !seg || seg.startsWith('.'))) throw fail('invalid', `not a folder: ${folder}`); // no '', '.', '..' or hidden
    const text = songText(d?.text);
    // A songbook file (several songs in one XML/JSON) becomes one song file for each, named after its title.
    // Only those formats can hold several songs; other files are read once, by writeSong below.
    let models = [];
    if (['easyslides', 'verseview', 'videopsalm', 'mediashout'].includes(detectFormat(name, text))) {
      try {
        models = readSongs(text, { filename: name })
          .map((m) => ({ title: m.title, verses: versesOf(m) }))
          .filter((m) => m.verses.length);
      } catch {
        /* the single-file path below reports the read error */
      }
    }
    if (models.length > 1) {
      const stem = path.basename(name).replace(/\.[^.]+$/, '');
      const songs = [];
      for (const [i, m] of models.entries()) {
        const title = String(m.title || `${stem} ${i + 1}`).trim() || `${stem} ${i + 1}`;
        const relSong = await freeTxtPath(folder, title);
        songs.push(await writeSong(relSong, toText(m.verses)));
      }
      const first = songs[0];
      events.emit('changed', { data: { path: first.path } });
      log(`imported ${songs.length} songs from ${name}`);
      return { ...first, songs };
    }
    const rel = folder ? `${folder}/${name}` : name;
    const was = await readRaw(safePath(rel));
    const song = await writeSong(rel, text, models.length === 1 ? models[0].verses : null);
    await refresh(song.path);
    events.emit('changed', { data: { path: song.path } });
    log(`uploaded ${song.path} (${song.verses} verses)`);
    return { ...song, undo: undoWrite(rel, was, text) };
  }

  /**
   * Import a binary song library (`{ folder, name, data }`, `data` base64: SoftProjector .sps, OpenLP .sqlite,
   * EasyWorship .db, Quelea .qsp, VideoPsalm .vpc). Each song becomes a plain text song in the folder, named after
   * the song. → { path, title, folder, verses, songs }; an error message leaves out the file name.
   */
  async function importFile(d) {
    const name = String(d?.name ?? '').trim();
    const folder = String(d?.folder ?? '').trim().replace(/^\/+|\/+$/g, '');
    if (!name || /[\\/]/.test(name) || name.startsWith('.') || name.length > 200) throw fail('invalid', `not a file name: ${name || '(empty)'}`);
    if (!SONG_LIBRARY_RE.test(name)) throw fail('invalid', 'not a song library file');
    if (folder && folder.split('/').some((seg) => !seg || seg.startsWith('.'))) throw fail('invalid', `not a folder: ${folder}`);
    if (typeof d?.data !== 'string' || !d.data) throw fail('invalid', 'the file is empty');
    const bytes = Buffer.from(d.data, 'base64');
    if (!bytes.length) throw fail('invalid', 'the file is empty');
    if (bytes.length > 32 * 1024 * 1024) throw fail('too-large', 'larger than 32 MB');
    let models;
    try {
      models = await importSongs(bytes, name);
    } catch (err) {
      throw fail('invalid', `cannot read the song library (${err.message})`);
    }
    const songsIn = models
      .map((m) => ({ title: m.title, verses: versesOf(m) }))
      .filter((m) => m.verses.length);
    if (!songsIn.length) throw fail('invalid', 'no verses found');
    const stem = path.basename(name).replace(/\.[^.]+$/, '');
    const songs = [];
    let firstText = '';
    for (const [i, m] of songsIn.entries()) {
      const title = String(m.title || `${stem} ${i + 1}`).trim() || `${stem} ${i + 1}`;
      const relSong = await freeTxtPath(folder, title);
      const text = toText(m.verses);
      if (!firstText) firstText = text;
      songs.push(await writeSong(relSong, text, m.verses));
    }
    const first = songs[0];
    events.emit('changed', { data: { path: first.path } });
    log(`imported ${songs.length} songs from ${name}`);
    return { ...first, ...(songs.length > 1 ? { songs } : { undo: undoWrite(first.path, null, firstText) }) };
  }

  // ── the song editor (inspect-song.js) ──
  const readRaw = (abs) =>
    fsp.readFile(abs, 'utf8').catch((err) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
  /** What a save was made from: it is refused when the file is another one by then. Null: no file. */
  const versionOf = (raw) => (raw == null ? null : createHash('sha256').update(raw).digest('hex').slice(0, 16));
  /** What takes back that a song's file holds `raw` now: the text it had (`was`), or for a new song its deletion. */
  const undoWrite = (rel, was, raw) => {
    const base = versionOf(raw);
    const title = path.basename(rel).replace(SONG_RE, '');
    return was == null ? { request: 'lyrics/@delete', data: { path: rel, base }, title } : { request: 'lyrics/@restore', data: { path: rel, raw: was, base }, title };
  };
  /** The path of a song that is there or may be made: every part of it is a name, the last a song file's. */
  function songPath(value) {
    const { rel, abs } = libraryPath(value);
    if (!SONG_RE.test(rel) || rel.split('/').some((s) => BAD_NAME.test(s) || s.length > 200)) throw fail('invalid', `not a song: ${rel}`);
    return { rel, abs };
  }

  /**
   * A song as text to edit → { path, title, folder, format: 'text' | 'markdown', text, base }. Text and Markdown are the
   * file itself; a song in another format is its verses as text, which a save puts back into the file (write.js).
   * `base` goes back with the save. `create`: a path with no file yet is a new, empty song (`base` null).
   */
  async function open(d) {
    const { rel, abs } = songPath(d?.path);
    const raw = await readRaw(abs);
    const plainText = raw != null && isPlain(rel, raw);
    const format = plainText ? detectFormat(rel, raw) : 'text';
    const song = { path: rel, title: path.basename(rel).replace(SONG_RE, ''), folder: parentOf(rel), format, text: '', base: versionOf(raw) };
    if (raw == null) {
      if (!d?.create) throw fail('not-found', `no song ${rel}`);
      return song;
    }
    if (isPlain(rel, raw)) return { ...song, text: raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n') };
    const model = readSong(raw, { filename: rel });
    return { ...song, title: model.title || song.title, format: 'text', text: toText(toSections(model)) };
  }

  /**
   * Save an edited song `{ path, text, base, force? }` → the song as `open` gives it, and `verses`. The file keeps its
   * format: in one that is not edited as it is, only the edited verses change. Refused when the file is not the one that
   * was opened (`base`): `exists` when it changed or a new song's name is taken, `not-found` when it is gone; `force`
   * saves anyway.
   */
  async function saveSong(d) {
    const { rel, abs } = songPath(d?.path);
    const text = songText(d?.text);
    const raw = await readRaw(abs);
    if (!d.force && versionOf(raw) !== (d.base ?? null)) throw raw == null ? fail('not-found', `no song ${rel}`) : fail('exists', `${rel} ${d.base == null ? 'is already there' : 'was changed meanwhile'}`);
    const held = raw ?? (isPlain(rel, '') ? null : emptySong(rel, path.basename(rel).replace(SONG_RE, '')));
    let file = text;
    if (held != null && !isPlain(rel, held)) {
      const sections = versesOf(readSong(text, { format: 'text' }));
      if (!sections.length) throw fail('invalid', 'no verses found');
      file = rewriteSong(held, sections, { filename: rel });
    }
    const { verses } = await writeSong(rel, file);
    await refresh(rel);
    events.emit('changed', { data: { path: rel } });
    log(`saved ${rel} (${verses} verses)`);
    return { ...(await open({ path: rel })), verses, undo: undoWrite(rel, raw, file) };
  }
  // One change to a song file at a time: the check of `base` and the write are one step, and a rename waits for a save.
  let writing = Promise.resolve();
  const inTurn = (change) => (d) => {
    const done = writing.then(() => change(d));
    writing = done.catch(() => {});
    return done;
  };

  // ── rename and delete: only inside the songs folder ──
  // A path is a song or folder of the library (no '', '.', '..' or hidden segment), resolved inside songsDir; a new
  // name is one name (no separator), so a rename never leaves its folder.
  const BAD_NAME = /[\\/\x00-\x1f\x7f]/;
  const libraryPath = (rel) => {
    const r = String(rel ?? '').trim().replace(/^\/+|\/+$/g, '');
    if (!r || r.split('/').some((s) => !s || s === '.' || s === '..' || s.startsWith('.'))) throw fail('invalid', `not a song or folder: ${r || '(empty)'}`);
    return { rel: r, abs: safePath(r) };
  };
  const reindexed = () => {
    library.sort(byTitle);
    byPath = new Map(library.map((x) => [x.path, x]));
  };

  /**
   * A new name in place: `{ path, name }` for a song's file (the extension stays) or a folder → { path, from }.
   * `{ path, title }` for a song (the editor): a file that holds the title gets it too (write.js retitleSong) → the song
   * as `open` gives it, with `from` and `was`, the `base` it had before. `create`: a song with no file yet, whose path is
   * only checked. `{ path, name, raw, base }` takes such a retitle back: the file holds `raw` again, unless it is not the
   * one of `base` any more.
   */
  async function rename(d) {
    const { rel: from, abs } = libraryPath(d?.path);
    const st = await fsp.lstat(abs).catch(() => null);
    const retitled = d?.title != null && SONG_RE.test(from) && (st ? st.isFile() : !!d.create);
    if (!retitled && (!st || !(st.isDirectory() || (st.isFile() && SONG_RE.test(from))))) throw fail('not-found', `no song or folder ${from}`);
    const isDir = !!st?.isDirectory();
    const ext = isDir ? '' : from.match(SONG_RE)[0];
    let name = String((retitled ? d.title : d?.name) ?? '').trim();
    if (ext && name.toLowerCase().endsWith(ext.toLowerCase())) name = name.slice(0, -ext.length).trim();
    const restored = !retitled && !isDir && typeof d?.raw === 'string';
    const raw = retitled || restored ? await readRaw(abs) : null;
    let file = raw;
    if (restored) {
      if (versionOf(raw) !== d.base) throw fail('exists', `${from} was changed meanwhile`);
      file = d.raw;
    } else if (raw != null && name) ({ raw: file, stem: name } = retitleSong(raw, name, { stem: path.basename(from).slice(0, -ext.length), filename: from }));
    if (!name || name === '.' || name === '..' || name.startsWith('.') || BAD_NAME.test(name) || name.length > 200) throw fail('invalid', `not a name: ${name || '(empty)'}`);
    name += ext;
    const to = parentOf(from) ? `${parentOf(from)}/${name}` : name;
    const undo = {
      request: 'lyrics/@rename',
      data: { path: to, name: path.basename(from), ...(file === raw ? {} : { raw, base: versionOf(file) }) },
      title: path.basename(to).replace(SONG_RE, ''),
    };
    const reply = async () => (retitled ? { ...(await open({ path: to, create: !st })), from, was: versionOf(raw) } : { path: to, from });
    const renamed = async () => ({ ...(await reply()), undo });
    if (to === from && file === raw) return reply();
    const dst = safePath(to);
    const there = await fsp.lstat(dst).catch(() => null);
    // Never replaces another song or folder; a change of letter case renames the same entry.
    if (there && !(there.ino === st?.ino && there.dev === st?.dev)) throw fail('exists', `"${name}" is already there`);
    if (!st) return reply();
    if (file !== raw) await files.put(`songs/${from}`, file);
    if (to === from) {
      await refresh(from);
      events.emit('changed', { data: { path: from } });
      return renamed();
    }
    await files.rename(`songs/${from}`, name);

    const moved = (p) => (under(p, from, isDir) ? to + p.slice(from.length) : null);
    library = library.map((s) => {
      const np = moved(s.path);
      return np == null ? s : songOf(np);
    });
    reindexed();
    for (const [p, ft] of [...fullText]) {
      const np = moved(p);
      if (np != null) fullText.delete(p), fullText.set(np, ft);
    }
    await renameInLists(moved);
    // The loaded song and the one on air follow, then the parameter names the new path (a restart restores the song).
    for (const song of new Set([current?.path, p.live.path])) if (song != null && moved(song) != null) await refresh(moved(song), song);
    const song = params.get('lyrics/song');
    if (typeof song === 'string' && moved(song) != null) await params.set('lyrics/song', moved(song));
    events.emit('renamed', { data: { address: 'lyrics/song', from, to, folder: isDir } });
    log(`renamed ${from} → ${to}`);
    return renamed();
  }

  /** Which file, or which files of a folder, are there: `base` of a deletion that takes something back. */
  async function versionAt(abs, isDir) {
    if (!isDir) return versionOf(await readRaw(abs));
    const files = await fsp.readdir(abs, { recursive: true, withFileTypes: true });
    const lines = files.filter((e) => e.isFile() && !e.name.startsWith('.')).map(async (e) => {
      const at = path.join(e.parentPath, e.name);
      const { size, mtimeMs } = await fsp.stat(at);
      return `${path.relative(abs, at)} ${size} ${mtimeMs}`;
    });
    return versionOf((await Promise.all(lines)).sort().join('\n'));
  }

  /**
   * Delete a song file, or a folder and the songs in it → { path }. The hub keeps it for a day (`restore`). With `base`, which
   * says what was there, it takes back an upload, a new song or a restore: refused when that changed since (`exists`), or is
   * loaded or on air (`busy`).
   */
  async function remove(d) {
    const { rel, abs } = libraryPath(d?.path);
    const st = await fsp.lstat(abs).catch(() => null);
    if (!st || !(st.isDirectory() || (st.isFile() && SONG_RE.test(rel)))) throw fail('not-found', `no song or folder ${rel}`);
    const isDir = st.isDirectory();
    if (d.base != null) {
      if ((await versionAt(abs, isDir)) !== d.base) throw fail('exists', `${rel} was changed meanwhile`);
      if ([current?.path, p.live.path].some((song) => song != null && under(song, rel, isDir))) throw fail('busy', `${rel} is loaded`);
    }
    const { trash } = await files.remove(`songs/${rel}`);
    library = library.filter((s) => !under(s.path, rel, isDir));
    reindexed();
    for (const p of [...fullText.keys()]) if (under(p, rel, isDir)) fullText.delete(p);
    events.emit('deleted', { data: { path: rel, folder: isDir } });
    log(`deleted ${rel}`);
    return { path: rel, ...(trash && { undo: { request: 'lyrics/@restore', data: { path: rel, trash }, title: path.basename(rel).replace(SONG_RE, '') } }) };
  }

  /**
   * Take back a deletion, `{ path, trash }`, or a save, `{ path, raw, base }`: the file holds `raw` again, unless it is not the one
   * of `base` any more (`exists`, `not-found`) → { path }.
   */
  async function restore(d) {
    const { rel, abs } = libraryPath(d?.path);
    let undo;
    if (d.trash != null) {
      await files.restore(`songs/${rel}`, String(d.trash)).catch((err) => {
        throw fail(codeOf(err.code), err.message);
      });
      const isDir = (await fsp.lstat(abs)).isDirectory();
      undo = { request: 'lyrics/@delete', data: { path: rel, base: await versionAt(abs, isDir) }, title: path.basename(rel).replace(SONG_RE, '') };
      await reindexPaths([rel], { reread: true });
    } else {
      songPath(rel);
      if (typeof d.raw !== 'string' || Buffer.byteLength(d.raw) > MAX_SONG_BYTES) throw fail('invalid', 'not the text of a song');
      const raw = await readRaw(abs);
      if (raw == null) throw fail('not-found', `no song ${rel}`);
      if (versionOf(raw) !== d.base) throw fail('exists', `${rel} was changed meanwhile`);
      await writeSong(rel, d.raw);
      await refresh(rel);
      undo = undoWrite(rel, raw, d.raw);
    }
    events.emit('changed', { data: d.trash != null ? {} : { path: rel } });
    log(`restored ${rel}`);
    return { path: rel, undo };
  }

  // Reads over the library: Zenoh endpoints of this backend's service.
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
    upload: inTurn(upload),
    import: inTurn(importFile),
    open: (d) => open(d),
    save: inTurn(saveSong),
    rename: inTurn(rename),
    delete: inTurn(remove),
    restore: inTurn(restore),
  };
  for (const [op, fn] of Object.entries(requests)) bus.serve(`lyrics/@${op}`, fn);

  // Reindex when the library changes: a song or folder that another program wrote, moved or removed is rescanned
  // by path, not the whole library. A watcher event without a name falls back to a full rebuild after the pause.
  const watchers = [];
  let reindexTimer = null;
  let pendingPaths = new Set();
  let pendingFull = false;
  const watch = (dir, fn) => {
    try {
      const watcher = fs.watch(dir, { recursive: true }, fn);
      watcher.on('error', () => {});
      watchers.push(watcher);
    } catch {
      /* missing dir */
    }
  };
  watch(songsDir, (_event, filename) => {
    if (filename == null) pendingFull = true;
    else {
      const rel = filename.replaceAll('\\', '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
      if (!rel || rel.split('/').some((part) => part.startsWith('.'))) return; // hidden files are not songs
      pendingPaths.add(rel);
    }
    clearTimeout(reindexTimer);
    reindexTimer = setTimeout(async () => {
      const full = pendingFull;
      const paths = [...pendingPaths];
      pendingFull = false;
      pendingPaths = new Set();
      try {
        if (full || !paths.length) await buildIndex();
        else await reindexPaths(paths);
      } catch (err) {
        warn(`reindexing failed: ${err.message}`);
      }
      events.emit('changed', { data: {} });
    }, 1500);
  });

  buildIndex().catch((err) => warn(`indexing failed: ${err.message}`));
  log(`lyrics ready: songs=${songsDir}`);
}
