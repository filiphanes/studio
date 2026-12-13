/**
 * Bible backend. Reads the Bible data of web-overlays (`static/bible/`):
 *   {t}.json.js                 translation index (bookslist with names, abbreviations, aliases)
 *   {t}/{book}.json             { "<chapter>": ["verse 1", "verse 2", …] }
 *   search/{t}.binverted.bin    prebuilt binary inverted index (decoded by its own binverted.mjs)
 *   search/{t}.addr.bin         3 bytes per verse: [bookIdx, chapter, verse]
 * Book files and search indexes load lazily and are cached.
 *
 * Requests (Zenoh endpoints of the bible service; `bus.request(key, data)`)
 *   bible/@translations                    → { translations:[{ id, name, copyright, books:[{ id, name, abb }] }], default }
 *   bible/@lookup { q, t } | { t, book, chapter } → { t, book, bookName, chapter, chapters, verse, vcount, verses:[…], suggestions:[…] }
 *   bible/@search { q, t, limit? }         → { hits:[{ book, bookName, chapter, verse, ref, text }], ms }
 * Parameters (KV; any client sets them, this backend applies and writes them — a set is a take)
 *   bible/ref           "Jn 3,16-18"  show that passage ("" clears the output); a write by a panel or a cue also
 *                                     unblanks, NEXT/PREV keep the blank state. Book ids work too ("1Kor 13,4").
 *   bible/translation   "seb"         translation of the passage (re-shows the live passage)
 *   bible/translation2  "kjv" | null  parallel translation shown next to the primary one
 *   bible/blank         true          hide the output (keeps the passage)
 *   bible/per           2             verses on screen at a time when a passage is longer (0: the whole passage)
 * Output (KV, read-only)
 *   bible/live { t, t2, book, chapter, verse, vcount, ref, verses:[{ n, text }], ref2, verses2, page, pages, blank,
 *                updated } — page/pages: where NEXT is inside the passage last taken (null outside it)
 * Commands bible/@command/next | prev (the next/previous verse range) | blank (arg true/false, none toggles) | clear
 *   NEXT/PREV page through the passage a take (a cue, the panel) asked for, `bible/per` verses at a time. NEXT on its
 *   last page asks the Rundown to go on (`rundown/@continue`): when the cue on air wrote that passage, the show's
 *   next cue follows; otherwise NEXT pages on past the passage, as it does without one.
 * Events   event/bible/error (a reference that does not resolve, an unknown translation)
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Must match web-overlays' SHARED_TOKENIZE (search.worker.js), the tokenizer the index was built with.
const tokenize = (s) =>
  (s || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
const norm = (s) => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[.\s]+/g, '');

/** "Jn 3,16-18" | "1 Kor 13" | "ž 23 1" | "gn 1:1" → { bookQuery, chapter, verse, vcount } (after web-overlays' parseFilter). */
export function parseReference(str) {
  const tokens = String(str ?? '').trim().split(/\s+/).filter(Boolean);
  const addr = [];
  while (tokens.length > 1 && /^[\d:,.-]+$/.test(tokens.at(-1))) addr.unshift(tokens.pop());
  // "Jn3,16" written without a space
  if (!addr.length && tokens.length) {
    const m = tokens.at(-1).match(/^(\d?\D+?)(\d+(?:[:,.]\d+(?:-\d+)?)?)$/);
    if (m && !/^\d+$/.test(tokens.at(-1))) {
      tokens[tokens.length - 1] = m[1];
      addr.push(m[2]);
    }
  }
  let chapter;
  let verse;
  let vcount;
  const cv = (t) => t.match(/^(\d+)(?:[:,.](\d+)(?:-(\d+))?)?$/);
  if (addr.length === 1) {
    const m = cv(addr[0]);
    if (m) {
      chapter = +m[1];
      if (m[2] !== undefined) {
        verse = +m[2];
        vcount = m[3] !== undefined ? Math.max(1, +m[3] - +m[2] + 1) : 1;
      }
    }
  } else if (addr.length >= 2) {
    const cm = cv(addr[0]);
    if (cm) chapter = +cm[1];
    const vm = addr[1].match(/^(\d+)(?:-(\d+))?$/);
    if (vm) {
      verse = +vm[1];
      vcount = vm[2] !== undefined ? Math.max(1, +vm[2] - +vm[1] + 1) : 1;
    }
  }
  return { bookQuery: tokens.join(' ').trim(), chapter, verse, vcount };
}

function matchBooks(books, query) {
  const q = norm(query);
  if (!q) return [];
  const exact = books.filter((b) => norm(b.id) === q || norm(b.abb) === q || norm(b.name) === q || b.aliases.some((a) => norm(a) === q));
  const prefix = books.filter(
    (b) => !exact.includes(b) && (norm(b.name).startsWith(q) || norm(b.id).startsWith(q) || norm(b.abb).startsWith(q) || b.aliases.some((a) => norm(a).startsWith(q))),
  );
  const contains = q.length >= 2 ? books.filter((b) => !exact.includes(b) && !prefix.includes(b) && norm(b.name).includes(q)) : [];
  return [...exact, ...prefix, ...contains];
}

export async function activate({ bus, log, warn, config, env, params, createPresenter }) {
  // Relative paths resolve against the hub's home (the project root, or the working directory of a single executable).
  const projectRoot = path.resolve(env.STUDIO_HOME);
  const root = path.resolve(projectRoot, env.BIBLE_ROOT || config.webOverlaysRoot || '../web-overlays');
  const bibleDir = path.resolve(root, config.bibleDir ?? 'static/bible');
  const colon = new Set(config.colonTranslations ?? ['kjv']);

  // ── translations (only those with local text) ──
  const translations = new Map(); // id → { id, name, copyright, books:[{ id, name, abb, aliases, idx }], byId }
  let files = [];
  try {
    files = (await fsp.readdir(bibleDir)).filter((f) => f.endsWith('.json.js'));
  } catch (err) {
    warn(`bible directory not found: ${bibleDir} (set config.webOverlaysRoot or BIBLE_ROOT): ${err.message}`);
  }
  for (const f of files.sort()) {
    const id = f.replace(/\.json\.js$/, '');
    if (!fs.existsSync(path.join(bibleDir, id))) continue; // API-only translation without local text
    try {
      const { index } = await import(pathToFileURL(path.join(bibleDir, f)).href);
      const books = index.bookslist.map((b, idx) => ({ id: b.abbreviation, name: String(b.name).trim(), abb: String(b.abb ?? b.abbreviation).trim(), aliases: b.aliases ?? [], idx }));
      translations.set(id, {
        id,
        name: index.name ?? id,
        copyright: String(index.copyright ?? '').replace(/<[^>]+>/g, ''),
        books,
        byId: new Map(books.map((b) => [b.id, b])),
      });
    } catch (err) {
      warn(`translation ${id}: ${err.message}`);
    }
  }
  const defaultT = translations.has(config.defaultTranslation) ? config.defaultTranslation : [...translations.keys()][0];
  log(`loaded ${translations.size} translations from ${bibleDir}: ${[...translations.keys()].join(', ')}`);

  const getT = (t) => translations.get(t) ?? translations.get(defaultT);

  // ── lazy book + search caches ──
  const bookCache = new Map(); // "t/book" → Promise<{ [chapter]: string[] }>
  const loadBook = (t, book) => {
    const key = `${t}/${book}`;
    if (!bookCache.has(key)) {
      const p = fsp.readFile(path.join(bibleDir, t, `${book}.json`), 'utf8').then(JSON.parse);
      p.catch(() => bookCache.delete(key));
      bookCache.set(key, p);
    }
    return bookCache.get(key);
  };

  let decode = null;
  const searchCache = new Map();
  const loadSearch = (t) => {
    if (!searchCache.has(t)) {
      const p = (async () => {
        decode ??= (await import(pathToFileURL(path.join(bibleDir, 'binverted.mjs')).href)).decodeBinaryInverted;
        const read = async (name) => {
          const b = await fsp.readFile(path.join(bibleDir, 'search', name));
          return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); // aligned copy for typed-array views
        };
        const [index, addr] = await Promise.all([read(`${t}.binverted.bin`), read(`${t}.addr.bin`)]);
        return { engine: decode(index, tokenize), addr: new Uint8Array(addr) };
      })();
      p.catch(() => searchCache.delete(t));
      searchCache.set(t, p);
    }
    return searchCache.get(t);
  };

  const refString = (t, book, chapter, verse, vcount) => {
    const tr = getT(t);
    const b = tr.byId.get(book);
    const sep = colon.has(tr.id) ? ':' : ',';
    let s = `${b?.name ?? book} ${chapter}`;
    if (verse) s += `${sep}${verse}${vcount > 1 ? `-${verse + vcount - 1}` : ''}`;
    return s;
  };

  async function passage(t, book, chapter, verse, vcount) {
    const tr = getT(t);
    if (!tr?.byId.has(book)) return null;
    const data = await loadBook(tr.id, book).catch(() => null);
    const verses = data?.[chapter];
    if (!verses) return null;
    const from = Math.max(1, verse ?? 1);
    const to = Math.min(verses.length, from + (vcount ?? 1) - 1);
    return {
      ref: refString(tr.id, book, chapter, from, to - from + 1),
      translation: tr.id.toUpperCase(),
      verses: verses.slice(from - 1, to).map((text, i) => ({ n: from + i, text: String(text ?? '') })),
      chapterLength: verses.length,
      chapters: Object.keys(data).length,
    };
  }

  // ── program state: parameters in, the live record out ──
  const idle = { book: null, ref: '', verses: [], ref2: null, verses2: null, page: null, pages: null, passage: null };
  // Linkable fields are derived into the record (`bible/live#text`, `#text2`, `#visible`): the verse texts joined,
  // and whether something is on air.
  const joined = (verses) => (Array.isArray(verses) ? verses.map((v) => v?.text ?? '').join(' ') : '');
  const p = await createPresenter({
    id: 'bible',
    idle,
    derive: (live) => ({ text: joined(live.verses), text2: joined(live.verses2), visible: !live.blank && !!live.verses?.length }),
    step: (dir) => step(dir),
    clear: () => params.set('bible/ref', ''),
  });
  if (defaultT && !translations.has(p.live.t)) p.update({ t: defaultT }); // none installed: nothing to default to

  /** The translations the next take uses: the parameters once written, else what is live. */
  const tOf = () => getT(params.get('bible/translation') ?? p.live.t)?.id;
  const t2Of = () => {
    const t2 = params.get('bible/translation2');
    return t2 === undefined ? p.live.t2 ?? null : t2 || null;
  };

  // ── passages: what the last take (a cue, the panel) asked for, paged `bible/per` verses at a time ──
  // { source, book, chapter, from, to }: NEXT/PREV page inside it. Kept in the live record, so a restart keeps it.
  let taken = p.live.passage && typeof p.live.passage === 'object' ? p.live.passage : null;
  const perOf = () => {
    const n = Number(params.get('bible/per'));
    return Number.isInteger(n) && n > 0 ? n : 0;
  };
  const inTaken = (book, chapter, verse) => !!taken && book === taken.book && chapter === taken.chapter && verse >= taken.from && verse <= taken.to;
  const pageSize = () => perOf() || taken.to - taken.from + 1;
  /** Where a range starting at `verse` is inside the taken passage: { page, pages }, both null outside it. */
  const pageAt = (book, chapter, verse) => {
    if (!inTaken(book, chapter, verse)) return { page: null, pages: null };
    const size = pageSize();
    return { page: Math.floor((verse - taken.from) / size) + 1, pages: Math.ceil((taken.to - taken.from + 1) / size) };
  };
  /** Ask the show to go on from the cue that took the passage (the Rundown answers; nobody → false). */
  const showContinues = (value) =>
    bus.request('rundown/@continue', { address: 'bible/ref', value }, { timeout: 2000 }).then(
      (r) => r?.advanced === true,
      () => false,
    );

  async function show({ t = tOf(), t2 = t2Of(), book, chapter, verse = 1, vcount = 1 }) {
    t = getT(t)?.id;
    const a = await passage(t, book, chapter, verse, vcount);
    if (!a) throw new Error(`no such passage: ${t} ${book} ${chapter}:${verse}`);
    const b = t2 && t2 !== t && translations.has(t2) ? await passage(t2, book, chapter, verse, vcount) : null;
    p.update({
      t,
      t2: t2 && translations.has(t2) ? t2 : null,
      book,
      chapter,
      verse: a.verses[0].n,
      vcount: a.verses.length,
      ref: a.ref,
      translation: a.translation,
      verses: a.verses,
      ref2: b?.ref ?? null,
      translation2: b?.translation ?? null,
      verses2: b?.verses ?? null,
      ...pageAt(book, chapter, a.verses[0].n),
      passage: taken,
    });
  }

  /** A reference every translation resolves the same way: the book id, chapter and verse range. */
  const canonicalRef = (book, chapter, verse, vcount) => `${book} ${chapter},${verse}${vcount > 1 ? `-${verse + vcount - 1}` : ''}`;

  /** The passage NEXT/PREV take, as a reference, or null at the start/end of the book. */
  async function stepRef(dir) {
    const live = p.live;
    if (!live.book) return null;
    const data = await loadBook(getT(live.t).id, live.book);
    const len = data[live.chapter]?.length ?? 0;
    const n = live.vcount || 1;
    let { chapter, verse } = live;
    if (dir > 0) {
      verse += n;
      if (verse > len) {
        if (!data[chapter + 1]) return null;
        chapter += 1;
        verse = 1;
      }
    } else {
      verse -= n;
      if (verse < 1) {
        if (!data[chapter - 1]) return null;
        chapter -= 1;
        verse = Math.max(1, data[chapter].length - n + 1);
      }
    }
    const len2 = data[chapter]?.length ?? 0;
    return canonicalRef(live.book, chapter, verse, Math.max(1, Math.min(n, len2 - verse + 1)));
  }

  function resolveRef(q, t) {
    const tr = getT(t);
    const r = parseReference(q);
    // A book id ("1Kor", what canonicalRef writes) wins over name/alias matching.
    const byId = tr.byId.get(r.bookQuery);
    const books = byId ? [byId] : matchBooks(tr.books, r.bookQuery);
    return { r, tr, book: books[0] ?? null, suggestions: books.slice(0, 12) };
  }

  // bible/ref: take a passage. An explicit selection shows the output; NEXT/PREV (own writes of the commands)
  // keep the blank state — the same rule as lyrics.
  // A take from outside also sets the passage NEXT pages through: its first `bible/per` verses go on screen.
  params.on('bible/ref', async (q, { initial, own }) => {
    if (initial) return; // the live record already shows what was taken
    if (q == null || !String(q).trim()) {
      if (!own) taken = null;
      return p.clear();
    }
    const { r, book } = resolveRef(String(q), tOf());
    if (!book) throw new Error(`no book matches "${q}"`);
    const chapter = r.chapter ?? 1;
    const verse = r.verse ?? 1;
    let vcount = r.vcount ?? 1;
    if (!own) {
      const len = (await loadBook(getT(tOf()).id, book.id).catch(() => null))?.[chapter]?.length ?? verse + vcount - 1;
      taken = { source: String(q).trim(), book: book.id, chapter, from: verse, to: Math.max(verse, Math.min(len, verse + vcount - 1)) };
      vcount = Math.min(vcount, pageSize());
    }
    await show({ book: book.id, chapter, verse, vcount });
    if (!own) await p.take();
  });
  // bible/per: the passage on screen re-pages from the verse it shows.
  params.on('bible/per', async (_v, { initial }) => {
    const live = p.live;
    if (initial || !inTaken(live.book, live.chapter, live.verse)) return;
    await show({ book: live.book, chapter: live.chapter, verse: live.verse, vcount: Math.min(pageSize(), taken.to - live.verse + 1) });
  });

  // bible/translation / bible/translation2: re-show the live passage in the new translation(s).
  const retranslate = async (value, initial) => {
    if (value && !translations.has(value)) throw new Error(`unknown translation "${value}"`);
    if (initial) return;
    const live = p.live;
    if (live.book) await show({ book: live.book, chapter: live.chapter, verse: live.verse, vcount: live.vcount });
    else p.update({ t: tOf(), t2: t2Of() });
  };
  params.on('bible/translation', (v, { initial }) => retranslate(v, initial));
  params.on('bible/translation2', (v, { initial }) => retranslate(v || null, initial));

  const step = async (dir) => {
    const live = p.live;
    if (inTaken(live.book, live.chapter, live.verse)) {
      const size = pageSize();
      const page = (v) => params.set('bible/ref', canonicalRef(taken.book, taken.chapter, v, Math.min(size, taken.to - v + 1)));
      const last = live.verse + (live.vcount || 1) - 1;
      if (dir > 0 && last < taken.to) return page(last + 1);
      if (dir < 0 && live.verse > taken.from) return page(Math.max(taken.from, live.verse - size));
      // The end of the passage: the show's next cue, when a cue of the show took it.
      if (dir > 0 && (await showContinues(taken.source))) return;
      taken = null; // past the passage: page on as without one
    }
    const ref = await stepRef(dir);
    if (ref) await params.set('bible/ref', ref);
  };
  // blank/clear/next/prev are registered by the presenter; the result is in bible/live, which every station
  // watches. The manifest declares no output, so the reply is null.

  const requests = {
    translations: () => ({
      default: defaultT,
      translations: [...translations.values()].map((t) => ({ id: t.id, name: t.name, copyright: t.copyright, books: t.books.map(({ id, name, abb }) => ({ id, name, abb })) })),
    }),
    lookup: async (d) => {
      const { q, t, book: bookId, chapter: ch } = d ?? {};
      let r;
      let book;
      let suggestions = [];
      let tr;
      if (bookId) {
        tr = getT(t);
        book = tr.byId.get(bookId);
        r = { chapter: ch != null ? Number(ch) : 1 };
      } else {
        ({ r, tr, book, suggestions } = resolveRef(q, t));
      }
      if (!book) return { suggestions: [] };
      const chapter = r.chapter ?? 1;
      const data = await loadBook(tr.id, book.id).catch(() => null);
      const verses = (data?.[chapter] ?? []).map((text, i) => ({ n: i + 1, text: String(text ?? '') }));
      return {
        t: tr.id,
        book: book.id,
        bookName: book.name,
        chapter,
        chapters: data ? Object.keys(data).length : 0,
        verse: r.verse ?? null,
        vcount: r.vcount ?? (r.verse ? 1 : null),
        verses,
        suggestions: suggestions.map(({ id, name }) => ({ id, name })),
      };
    },
    search: async (d) => {
      const { q, t } = d ?? {};
      const limit = d?.limit != null ? Number(d.limit) : 60;
      const tr = getT(t);
      const t0 = performance.now();
      const { engine, addr } = await loadSearch(tr.id);
      const ids = engine.search(q, { limit });
      const hits = [];
      for (const id of ids) {
        const [bookIdx, chapter, verse] = addr.subarray(id * 3, id * 3 + 3);
        const book = tr.books[bookIdx];
        if (!book) continue;
        const data = await loadBook(tr.id, book.id).catch(() => null);
        hits.push({ book: book.id, bookName: book.name, chapter, verse, ref: refString(tr.id, book.id, chapter, verse, 1), text: String(data?.[chapter]?.[verse - 1] ?? '') });
      }
      return { hits, ms: Math.round(performance.now() - t0) };
    },
  };
  for (const [op, fn] of Object.entries(requests)) bus.serve(`bible/@${op}`, fn);

  log(`bible ready (default ${defaultT})`);
}
