/**
 * Full-text search in one translation: a verse matches when each word of the query starts a word in it; case and
 * diacritics are ignored. Hits come in the order of the Bible.
 */
const wordsOf = (s) =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .match(/[a-z0-9]+/g) ?? [];

/**
 * Index the books (`load(book)` → { "<chapter>": [verse, …] } or null): about 0.15 s for a whole Bible, one book at a
 * time, so the presenter answers in between. → search(query, limit) → [{ book, chapter, verse, text }]
 */
export async function buildSearch(books, load) {
  const verses = [];
  const index = new Map(); // word → indexes into verses, ascending
  for (const book of books) {
    for (const [chapter, texts] of Object.entries((await load(book)) ?? {})) {
      texts.forEach((text, i) => {
        for (const w of new Set(wordsOf(text))) {
          if (!index.has(w)) index.set(w, []);
          index.get(w).push(verses.length);
        }
        verses.push({ book, chapter: Number(chapter), verse: i + 1, text: String(text ?? '') });
      });
    }
    await new Promise((r) => setImmediate(r));
  }
  const sorted = [...index.keys()].sort();

  /** The verses with a word that starts with `prefix`. */
  const startingWith = (prefix) => {
    let lo = 0;
    for (let hi = sorted.length; lo < hi; ) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] < prefix) lo = mid + 1;
      else hi = mid;
    }
    const found = new Set();
    for (; sorted[lo]?.startsWith(prefix); lo++) for (const v of index.get(sorted[lo])) found.add(v);
    return found;
  };

  return (query, limit) => {
    const [first, ...rest] = wordsOf(query).map(startingWith);
    if (!first) return [];
    const hits = [...first].filter((v) => rest.every((found) => found.has(v)));
    return hits.sort((a, b) => a - b).slice(0, limit).map((v) => verses[v]);
  };
}
