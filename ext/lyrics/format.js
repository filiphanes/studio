/**
 * Song files → one song model: { title?, sections: [{ name, body, note?, at? }] }, in the order they are sung; name ''
 * when the file gives none. Read: plain text, Markdown, OpenLyrics, OpenSong and ProPresenter JSON. In text and
 * Markdown a heading names all that is under it, up to the next one, and with nothing under it repeats what was under
 * the last one of that name, so a chorus is written once; `at` is where the section's words start in the file. toSections() makes the verses shown of a model, toText() writes verses
 * as plain text. No Node modules here: the song editor (inspect/song.js) reads what is typed with the same code.
 */

function decodeEntities(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&'); // last, so we don't double-decode
}

// Trim each line and drop blanks: a blank line inside a block would otherwise
// split it into two verses in the block-oriented formats (text / markdown).
function normalizeBody(parts) {
  return parts
    .join('\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length)
    .join('\n');
}

const nameKey = (name) => name.replace(/\s+/g, ' ').toLowerCase();

/** Add a section as Markdown writes it: a name alone repeats the last section of that name. */
function addSection(sections, { name, body, at }) {
  const last = name && !body ? sections.findLast((s) => s.body && nameKey(s.name) === nameKey(name)) : null;
  if (last) sections.push({ name, body: last.body, at: last.at });
  else if (body || name) sections.push({ name, body, at });
}

const HTML_BLOCK = /<(p|h\d|br|div)\b/i;

// Plain text: one block per verse, blocks separated by a blank line. `[NAME]` above a block names it and the blocks
// after it, up to the next `[NAME]` (`[]`: no name); alone, it repeats all that was under the last one of that name.
// Existing .txt files may also contain raw HTML (`<p>`, `<h2>`), preserved verbatim in the body: there every block has
// a heading of its own, so a name is only its block's.
function readText(raw) {
  const own = HTML_BLOCK.test(raw);
  const sections = [];
  const groups = []; // what stands under each heading: { name, sections }
  let group = { name: '', sections: [] };
  let at = 0;
  for (const [i, block] of raw.split(/(\n\s*\n)/).entries()) {
    if (i % 2 === 0) {
      const m = block.match(/^\s*\[([^\]]*)\]\s*([\s\S]*)/);
      const body = normalizeBody([m ? m[2] : block]);
      if (m || own) {
        const name = m ? m[1].trim() : '';
        const last = name && !body ? groups.findLast((g) => g.sections.length && nameKey(g.name) === nameKey(name)) : null;
        group = { name, sections: last ? last.sections.map((s) => ({ ...s, name })) : [] };
        groups.push(group);
        sections.push(...group.sections);
      }
      if (body) {
        const section = { name: group.name, body, at: at + block.search(/\S|$/) };
        group.sections.push(section);
        sections.push(section);
      }
    }
    at += block.length;
  }
  return { sections };
}

// Markdown: a `#`-prefixed line starts a new section (its name); following
// non-empty lines are the body. Inline `[Chord]` notation is preserved.
function readMarkdown(raw) {
  const sections = [];
  let cur = null;
  let at = 0;
  const flush = () => cur && addSection(sections, { name: cur.name, body: normalizeBody(cur.lines), at: cur.at });
  for (const line of raw.split('\n')) {
    if (line.startsWith('#')) {
      flush();
      cur = { name: line.replace(/^#+\s*/, '').trim(), lines: [], at };
    } else {
      if (!cur) cur = { name: '', lines: [], at };
      cur.lines.push(line);
    }
    at += line.length + 1;
  }
  flush();
  return { sections };
}

// Inner text of an OpenLyrics <lines> element: <br> → newline, drop
// <chord>/<comment>, strip any remaining tags, decode entities.
function openLyricsLinesToText(s) {
  return decodeEntities(
    s
      .replace(/<br\s*\/?>(?:<\/br>)?/gi, '\n')
      .replace(/<chord\b[^>]*\/?>/gi, '')
      .replace(/<comment\b[^>]*>[\s\S]*?<\/comment>/gi, '')
      .replace(/<[^>]+>/g, ''),
  );
}

// OpenLyrics XML (namespaced, <verse name="..."><lines>...). The verseOrder
// element drives section order and may repeat names (e.g. V1 C V2 C); those
// repeats are expanded so display reflects the intended presentation.
// A <p style="page-break-after: always"/> inside <lines> marks a page break
// that splits the verse into sub-parts (V1, V1b, V1c, ...); each occurrence
// of the base name in the order expands to all its parts.
function readOpenLyrics(raw) {
  const order = (raw.match(/<verseOrder[^>]*>([\s\S]*?)<\/verseOrder>/)?.[1] || '')
    .trim()
    .toUpperCase()
    .split(/\s+/)
    .filter(Boolean);
  const verses = {}; // NAME -> body
  const docOrder = [];
  const seen = new Set();
  const note = (n) => { if (n && !seen.has(n)) { seen.add(n); docOrder.push(n); } };
  const partsOf = {}; // NAME -> [NAME, NAMEb, NAMEc, ...] for verses split on page breaks
  const breakProbe = /page-break-after\s*:\s*always/i;
  const breakSplit = /<p\s+style\s*=\s*["']page-break-after\s*:\s*always;?["']\s*\/?>/gi;

  const verseRe = /<verse\b([^>]*)>([\s\S]*?)<\/verse>/g;
  let m;
  while ((m = verseRe.exec(raw))) {
    const name = (m[1].match(/name\s*=\s*"([^"]*)"/i)?.[1] || '').toUpperCase();
    const chunks = [];
    const linesRe = /<lines\b[^>]*>([\s\S]*?)<\/lines>/g;
    let lm;
    while ((lm = linesRe.exec(m[2]))) {
      if (breakProbe.test(lm[1])) {
        for (const chunk of lm[1].split(breakSplit)) chunks.push(openLyricsLinesToText(chunk));
      } else {
        chunks.push(openLyricsLinesToText(lm[1])); // no break: one chunk per <lines>, as before
      }
    }
    const bodies = chunks.map((c) => c.trim()).filter(Boolean);
    if (!bodies.length) continue;
    if (name && bodies.length > 1) {
      const parts = bodies.map((_, i) => (i ? `${name}${String.fromCharCode(97 + i)}` : name));
      partsOf[name] = parts;
      for (let i = 0; i < bodies.length; i++) {
        const body = normalizeBody([bodies[i]]);
        verses[parts[i]] = verses[parts[i]] ? verses[parts[i]] + '\n' + body : body;
        note(parts[i]);
      }
    } else {
      const body = normalizeBody(bodies);
      verses[name] = verses[name] ? verses[name] + '\n' + body : body;
      note(name);
    }
  }

  // Split verse names expand everywhere they appear in the order.
  const expand = (n) => partsOf[n] || [n];
  const ordered = order.flatMap(expand);
  const seq = order.length ? [...ordered, ...docOrder.filter((n) => !ordered.includes(n))] : docOrder;
  const sections = seq.filter((n) => verses[n]).map((n) => ({ name: n, body: verses[n] }));
  const title = raw.match(/<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/i)?.[1];
  return { title: title ? decodeEntities(title).trim() : undefined, sections };
}

// OpenSong XML: lyrics live as a text blob in <lyrics> with `[label]` markers
// and line-type prefixes (`.` chords, `;`/`|` comments). <presentation> gives
// the order; repeats are expanded, as with OpenLyrics.
function readOpenSong(raw) {
  const order = (raw.match(/<presentation[^>]*>([\s\S]*?)<\/presentation>/i)?.[1] || '')
    .trim()
    .toUpperCase()
    .split(/\s+/)
    .filter(Boolean);
  const lyrics = decodeEntities(raw.match(/<lyrics[^>]*>([\s\S]*?)<\/lyrics>/i)?.[1] || '');

  const verses = {};
  const docOrder = [];
  const seen = new Set();
  const note = (n) => { if (n && !seen.has(n)) { seen.add(n); docOrder.push(n); } };

  let name = '';
  let lines = [];
  const flush = () => {
    const body = normalizeBody(lines);
    if (body) verses[name] = verses[name] ? verses[name] + '\n' + body : body;
    lines = [];
  };
  for (const lineRaw of lyrics.split('\n')) {
    if (!lineRaw.trim()) continue;
    const c = lineRaw[0];
    if (c === '[') {
      flush();
      name = lineRaw.replace(/[\[\]]/g, '').trim().toUpperCase();
      note(name);
    } else if (c === '.' || c === ';' || c === '|') {
      continue; // chords / comments
    } else {
      lines.push(lineRaw);
    }
  }
  flush();

  const seq = order.length ? [...order, ...docOrder.filter((n) => !order.includes(n))] : docOrder;
  const sections = seq.filter((n) => verses[n]).map((n) => ({ name: n, body: verses[n] }));
  const title = raw.match(/<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/i)?.[1];
  return { title: title ? decodeEntities(title).trim() : undefined, sections };
}

// ProPresenter presentation JSON: groups → slides. Each enabled slide becomes
// a section (name from slide.label, falling back to group.name); slide.text is
// `\r`-separated fields, flattened to newline-separated body lines. slide.notes
// are carried through as the section `note`.
function readProPresenter(data) {
  const obj = typeof data === 'string' ? JSON.parse(data) : data;
  const sections = [];
  for (const group of obj?.presentation?.groups || []) {
    for (const slide of group.slides || []) {
      if (slide.enabled === false) continue;
      const body = normalizeBody([(slide.text || '').replace(/\r/g, '\n')]);
      const note = (slide.notes || '').trim();
      const name = (slide.label || group.name || '').trim();
      if (body || note) sections.push({ name, body, note: note || undefined });
    }
  }
  return { title: obj?.presentation?.id?.name || undefined, sections };
}

// Best-effort detection by content first, then filename. Works even when the
// extension is wrong or missing.
export function detectFormat(filename, raw) {
  const name = (filename || '').toLowerCase();
  const s = typeof raw === 'string' ? raw : '';

  if (/^\s*<\?xml/.test(s) || /<song\b/i.test(s) || /<lyrics\b/i.test(s)) {
    if (/openlyrics\.info\/namespace/.test(s)) return 'openlyrics';
    if (/<verse\b[^>]*\bname\s*=/.test(s)) return 'openlyrics';
    return 'opensong';
  }
  if (name.endsWith('.xml')) {
    return /openlyrics/i.test(s) ? 'openlyrics' : 'opensong';
  }
  if (s.trim().startsWith('{') && /"presentation"\s*:/.test(s) && /"groups"\s*:/.test(s)) {
    return 'propresenter';
  }
  if (name.endsWith('.json') || name.endsWith('.pro.json')) return 'propresenter';
  if (name.endsWith('.md')) return 'markdown';
  return 'text';
}

// Read any supported format into a model.
export function readSong(raw, opts = {}) {
  const format = opts.format || detectFormat(opts.filename || '', raw);
  switch (format) {
    case 'openlyrics': return readOpenLyrics(raw);
    case 'opensong': return readOpenSong(raw);
    case 'markdown': return readMarkdown(raw);
    case 'propresenter': return readProPresenter(raw);
    default: return readText(raw);
  }
}

// ── the verses shown ──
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

/** The verses of a model as they are shown: [{ name, text, at? }], without HTML, chords and sections with no words. */
export function toSections(model) {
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
    if (text) out.push({ name, text, ...(s.at != null ? { at: s.at } : {}) });
  }
  return out;
}

// ── editing ──
/** Whether a file is edited as it is: Markdown, or text without HTML. Any other is edited as toText() of its verses (write.js puts them back). */
export function isPlain(filename, raw) {
  const format = detectFormat(filename, raw);
  return format === 'markdown' || (format === 'text' && !HTML_BLOCK.test(raw));
}

/** Words as they stand in a file that may hold HTML: only what would read as a tag or an entity is escaped. */
export const escapeWords = (s) => s.replace(/&(?=(?:nbsp|lt|gt|quot|amp|#\d+);)/g, '&amp;').replace(/<(?=[^>]+>)/g, '&lt;');

/**
 * Verses → the plain text that reads back as the same verses (readText): an empty line between them, `[Name]` where the
 * name changes. Verses sung again are their name alone, so they are edited in one place.
 */
export function toText(sections) {
  const verses = sections.map(({ name, text }) => ({ name: name.replace(/\s+/g, ' ').replaceAll('[', '(').replaceAll(']', ')'), text }));
  const groups = new Map(); // name → the verses under its last heading
  let group = { name: '', texts: [] };
  const out = [];
  for (let i = 0; i < verses.length; ) {
    const { name, text } = verses[i];
    const last = name ? groups.get(nameKey(name)) : null;
    if (last?.every((words, k) => verses[i + k]?.name === name && verses[i + k].text === words)) {
      group = { name, texts: [...last] };
      out.push(`[${name}]\n`);
      i += last.length;
    } else {
      const under = name === group.name && !text.startsWith('[');
      if (!under) group = { name, texts: [] };
      group.texts.push(text);
      out.push(`${under ? '' : `[${name}]\n`}${escapeWords(text)}\n`);
      i++;
    }
    if (name) groups.set(nameKey(name), group.texts);
  }
  return out.join('\n');
}
