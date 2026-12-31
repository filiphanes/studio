/**
 * Song files → one song model: { title?, sections: [{ name, body, note?, at? }] }, in the order they are sung; name ''
 * when the file gives none. Read: plain text, Markdown, OpenLyrics, OpenSong, ProPresenter JSON, ChordPro, SongBeamer,
 * EasySlides, Quelea, VideoPsalm, VerseVIEW and MediaShout. In text and
 * Markdown a heading names all that is under it, up to the next one, and with nothing under it repeats what was under
 * the last one of that name, so a chorus is written once; `at` is where the section's words start in the file. toSections() makes the verses shown of a model, toText() writes verses
 * as plain text. No Node modules here: the song editor (inspect-song.js) reads what is typed with the same code.
 */

/** A filename regex for `extensions` (`.txt`, `.vpc` …), case-insensitive. */
export const extensionRe = (extensions) => new RegExp(`\\.(?:${extensions.join('|')})$`, 'i');
/** The text song formats the Library uploads and the backend reads, in upload order. */
export const SONG_EXTENSIONS = Object.freeze(['txt', 'md', 'xml', 'json', 'cho', 'crd', 'chopro', 'chordpro', 'chord', 'onsong', 'pro', 'sng', 'vpc', 'ssc']);
/** The song libraries importers.js turns into text songs: SQLite databases and zipped or XML songbooks. */
export const SONG_DATABASE_EXTENSIONS = Object.freeze(['db', 'sps', 'sqlite']);
export const SONG_LIBRARY_EXTENSIONS = Object.freeze([...SONG_DATABASE_EXTENSIONS, 'qsp', 'vpc']);
/** A song file the backend lists: a text format, or a `.qsp` plain XML songbook. */
export const SONG_READ_EXTENSIONS = Object.freeze([...SONG_EXTENSIONS, 'qsp']);
export const SONG_FILE_RE = extensionRe(SONG_READ_EXTENSIONS);
export const SONG_LIBRARY_RE = extensionRe(SONG_LIBRARY_EXTENSIONS);
export const SONG_DATABASE_RE = extensionRe(SONG_DATABASE_EXTENSIONS);

function decodeEntities(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&ndash;/g, '–')
    .replace(/&mdash;/g, '—')
    .replace(/&hellip;/g, '…')
    .replace(/&lsquo;/g, '‘')
    .replace(/&rsquo;/g, '’')
    .replace(/&ldquo;/g, '“')
    .replace(/&rdquo;/g, '”')
    .replace(/&bull;/g, '•')
    .replace(/&copy;/g, '©')
    .replace(/&reg;/g, '®')
    .replace(/&euro;/g, '€')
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

// HTML and XML markup as plain lines: <br> and block ends become line breaks, tags are removed.
// Entities are left to parseXml or toSections; decoding here too would decode twice.
const htmlToPlain = (s) =>
  String(s ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h\d|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '');

// ── a small XML reader for the song formats that are XML ──
// Elements become { name, attrs, children } (children are elements and strings); CDATA is text without entity decoding.
// Tolerant of declarations, comments and doctypes, as song files from older programs are often not quite XML.
export function parseXml(raw) {
  const s = String(raw ?? '').replace(/^\uFEFF/, '');
  const root = { name: '#root', attrs: {}, children: [] };
  const stack = [root];
  let i = 0;
  const tagEnd = (from) => {
    let quote = '';
    for (let p = from; p < s.length; p++) {
      const c = s[p];
      if (quote) {
        if (c === quote) quote = '';
      } else if (c === '"' || c === "'") quote = c;
      else if (c === '>') return p;
    }
    return -1;
  };
  const addText = (text, decode = true) => {
    if (!text) return;
    const value = decode ? decodeEntities(text) : text;
    const kids = stack[stack.length - 1].children;
    if (typeof kids[kids.length - 1] === 'string') kids[kids.length - 1] += value;
    else kids.push(value);
  };
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt < 0) {
      addText(s.slice(i));
      break;
    }
    if (lt > i) addText(s.slice(i, lt));
    if (s.startsWith('<!--', lt)) {
      const e = s.indexOf('-->', lt + 4);
      i = e < 0 ? s.length : e + 3;
      continue;
    }
    if (s.startsWith('<![CDATA[', lt)) {
      const e = s.indexOf(']]>', lt + 9);
      addText(s.slice(lt + 9, e < 0 ? s.length : e), false);
      i = e < 0 ? s.length : e + 3;
      continue;
    }
    if (s.startsWith('<?', lt)) {
      const e = s.indexOf('?>', lt + 2);
      i = e < 0 ? s.length : e + 2;
      continue;
    }
    if (s.startsWith('<!', lt)) {
      const e = tagEnd(lt + 2);
      i = e < 0 ? s.length : e + 1;
      continue;
    }
    const gt = tagEnd(lt + 1);
    if (gt < 0) {
      addText(s.slice(lt));
      break;
    }
    const tag = s.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!tag) continue;
    if (tag.startsWith('/')) {
      const name = tag.slice(1).trim().split(/\s+/)[0].toLowerCase().split(':').pop();
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === name) {
          stack.length = k;
          break;
        }
      }
      continue;
    }
    const selfClose = /\/\s*$/.test(tag);
    const body = selfClose ? tag.replace(/\/\s*$/, '').trim() : tag;
    const m = /^([^\s>]+)/.exec(body);
    if (!m) continue;
    const rawName = m[1];
    const name = rawName.toLowerCase().split(':').pop();
    const attrs = {};
    for (const a of body.slice(rawName.length).matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
      attrs[a[1].toLowerCase().split(':').pop()] = decodeEntities(a[2] ?? a[3] ?? a[4] ?? '');
    }
    const node = { name, attrs, children: [] };
    stack[stack.length - 1].children.push(node);
    if (!selfClose) stack.push(node);
  }
  return root;
}

export const xmlElements = (node) => (node?.children ?? []).filter((c) => typeof c !== 'string');
export const xmlChildren = (node, name) => xmlElements(node).filter((c) => c.name === name);
export const xmlChild = (node, name) => xmlElements(node).find((c) => c.name === name) ?? null;
export const xmlFind = (node, name) => {
  for (const child of xmlElements(node)) {
    if (child.name === name) return child;
    const found = xmlFind(child, name);
    if (found) return found;
  }
  return null;
};
export const xmlFindAll = (node, name, out = []) => {
  for (const child of xmlElements(node)) {
    if (child.name === name) out.push(child);
    xmlFindAll(child, name, out);
  }
  return out;
};
/** The text of an XML node; `br` turns <br/> into a newline. */
export function xmlText(node, { br = false } = {}) {
  if (typeof node === 'string') return node;
  if (!node) return '';
  if (br && node.name === 'br') return '\n';
  return node.children.map((c) => xmlText(c, { br })).join('');
}

// The spans of actual XML elements with these local names in raw text: contents and closing tag offsets.
// CDATA and comments are skipped, so a literal `<slide>` inside CDATA is not mistaken for an element.
export function xmlSpans(raw, names) {
  const s = String(raw ?? '');
  const wanted = new Set(names.map((n) => n.toLowerCase()));
  const spans = [];
  const stack = [];
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt < 0) break;
    if (s.startsWith('<!--', lt)) {
      const e = s.indexOf('-->', lt + 4);
      i = e < 0 ? s.length : e + 3;
      continue;
    }
    if (s.startsWith('<![CDATA[', lt)) {
      const e = s.indexOf(']]>', lt + 9);
      i = e < 0 ? s.length : e + 3;
      continue;
    }
    if (s.startsWith('<?', lt) || s.startsWith('<!', lt)) {
      const e = s.indexOf('>', lt + 2);
      i = e < 0 ? s.length : e + 1;
      continue;
    }
    let quote = '';
    let gt = -1;
    for (let p = lt + 1; p < s.length; p++) {
      const c = s[p];
      if (quote) {
        if (c === quote) quote = '';
      } else if (c === '"' || c === "'") quote = c;
      else if (c === '>') {
        gt = p;
        break;
      }
    }
    if (gt < 0) break;
    const tag = s.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!tag || tag.startsWith('?') || tag.startsWith('!')) continue;
    if (tag.startsWith('/')) {
      const name = tag.slice(1).trim().split(/\s+/)[0].toLowerCase().split(':').pop();
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].name !== name) continue;
        const open = stack[k];
        stack.length = k;
        if (wanted.has(name)) spans.push({ name, tagStart: open.tagStart, contentStart: open.contentStart, contentEnd: lt, end: gt + 1 });
        break;
      }
      continue;
    }
    const selfClose = /\/\s*$/.test(tag);
    const rawName = /^([^\s/>]+)/.exec(tag)?.[1] ?? '';
    const name = rawName.toLowerCase().split(':').pop();
    if (selfClose) {
      if (wanted.has(name)) spans.push({ name, tagStart: lt, contentStart: gt + 1, contentEnd: gt + 1, end: gt + 1 });
    } else {
      stack.push({ name, tagStart: lt, contentStart: gt + 1 });
    }
  }
  return spans;
}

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

// ── ChordPro (.cho .chopro .chordpro .pro .onsong .txt with directives) ──
// Directives ({title: …}, {start_of_chorus}, {soc}…{eoc}, {c: Chorus}) name sections and hold metadata; blank lines
// separate slides as FreeShow's converter does, and inline [C] chords stay in the body (toSections strips them).
const CHORDPRO_STARTS = { soc: 'chorus', sov: 'verse', sob: 'bridge', soi: 'intro', soo: 'outro', sot: 'tag', soe: 'outro' };
const CHORDPRO_ENDS = new Set(['eoc', 'eov', 'eob', 'eoi', 'eoo', 'eot']);
const CHORDPRO_META = new Set(['title', 't', 'subtitle', 'st', 'artist', 'composer', 'lyricist', 'arranger', 'copyright', 'year', 'key', 'k', 'capo', 'tempo', 'time', 'duration', 'ccli', 'publisher', 'su']);
const CHORDPRO_SECTIONS = {
  verse: 'Verse', chorus: 'Chorus', bridge: 'Bridge', pre_chorus: 'Pre-Chorus', prechorus: 'Pre-Chorus', pre_bridge: 'Pre-Bridge',
  intro: 'Intro', outro: 'Outro', ending: 'Outro', tag: 'Tag', interlude: 'Interlude', break: 'Break', solo: 'Tag', part: 'Tag',
  misc: 'Misc', pre_coda: 'Pre-Outro', coda: 'Outro', zwischenspiel: 'Break',
};
const chordProName = (raw) => {
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return CHORDPRO_SECTIONS[key] ?? raw.trim().replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase());
};
const chordProRepeat = (text) => {
  const m = /(?:^|[\s(])(?:x\s*(\d+)|(\d+)\s*x)(?=[\s)]|$)/i.exec(text);
  const count = m ? Math.min(20, Math.max(1, Number(m[1] || m[2]) || 1)) : 1;
  const clean = text
    .replace(/\s*\(\s*(?:x\s*\d+|\d+\s*x|x)\s*\)\s*/i, ' ')
    .replace(/(?:^|\s)(?:x\s*\d+|\d+\s*x)(?=\s|$)/i, ' ')
    .trim();
  return { name: clean || text.trim(), count };
};
const labelKey = (s) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '');
const KNOWN_SECTION = /^(?:verse|vers|chorus|refrain|refren|bridge|most|prechorus|prerefren|predrefren|intro|outro|ending|tag|interlude|break|solo|part|coda|sloha|strofa|couplet|zaver|uvod)\d*$/;

function readChordPro(raw) {
  const s = String(raw ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const sections = [];
  let title;
  let notes = '';
  let cur = null; // { name, lines, at, repeat }
  let env = null; // an open {start_of_*} environment: its name carries across blank lines to {end_of_*}
  let envRepeat = 1;
  let afterBreak = true;

  const flush = () => {
    if (!cur) return;
    let body = normalizeBody(cur.lines);
    if (!body && cur.name) {
      const prev = sections.findLast((x) => nameKey(x.name) === nameKey(cur.name) && x.body);
      if (prev) body = prev.body;
    }
    if (body) {
      for (let k = 0; k < (cur.repeat || 1); k++) sections.push({ name: cur.name, body, at: cur.at });
    }
    cur = null;
  };
  const start = (name, at, repeat = 1) => {
    flush();
    cur = { name, lines: [], at, repeat };
    afterBreak = false;
  };
  const end = () => {
    flush();
    env = null;
    envRepeat = 1;
    afterBreak = true;
  };
  const directive = (key, value, at) => {
    const k = key.toLowerCase().replace(/-/g, '_');
    if (k === 'title' || k === 't') {
      if (value.trim()) title = value.trim();
      return true;
    }
    if (k === 'notes') {
      notes += (notes ? '\n' : '') + value.trim();
      return true;
    }
    if (k === 'c') {
      const { name, count } = chordProRepeat(value);
      if (name) {
        env = null;
        envRepeat = 1;
        start(chordProName(name), at, count);
      }
      return true;
    }
    if (k === 'comment' || k === 'ci') {
      if (value.trim()) notes += (notes ? '\n' : '') + value.trim();
      return true;
    }
    if (CHORDPRO_STARTS[k] || k.startsWith('start_of_')) {
      const suffix = CHORDPRO_STARTS[k] || k.slice(9);
      const { name, count } = chordProRepeat(value);
      env = name ? chordProName(name) : chordProName(suffix);
      envRepeat = count;
      start(env, at, count);
      return true;
    }
    if (CHORDPRO_ENDS.has(k) || k.startsWith('end_of_')) {
      end();
      return true;
    }
    return CHORDPRO_META.has(k) || k.startsWith('x_') || k === 'new_song' || k === 'new_page' || k === 'column_break' || k === 'np';
  };

  let at = 0;
  for (const rawLine of s.split('\n')) {
    const lineStart = at;
    at += rawLine.length + 1;
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (cur?.lines.length) {
        flush();
        afterBreak = true;
      }
      continue;
    }
    const brace = /^\{\s*([A-Za-z_][\w-]*)\s*(?::\s*([^}]*))?\s*\}\s*$/.exec(trimmed);
    if (brace) {
      directive(brace[1], brace[2] ?? '', lineStart);
      continue;
    }
    if (/^\s*#/.test(rawLine)) {
      notes += (notes ? '\n' : '') + trimmed.replace(/^#\s?/, '');
      continue;
    }
    // Loose metadata lines (`Title: …`, `Key: G`), as found in older ChordPro sheets.
    const looseMeta = /^([A-Za-z_][\w-]*)\s*:\s*(.+)$/.exec(trimmed);
    if (looseMeta && CHORDPRO_META.has(looseMeta[1].toLowerCase())) {
      directive(looseMeta[1], looseMeta[2], lineStart);
      continue;
    }
    // A section label line ("Chorus:", "Bridge (x2):") at the start of a block or a known label.
    const head = /^([^:\[\]{}]{1,40}?)\s*(?:\(\s*(?:x\s*\d+|\d+\s*x)\s*\))?\s*:\s*$/.exec(trimmed);
    if (head) {
      const label = head[1].trim();
      if (afterBreak || !cur || !cur.lines.length || KNOWN_SECTION.test(labelKey(label))) {
        const { name, count } = chordProRepeat(trimmed);
        env = null;
        envRepeat = 1;
        start(chordProName(name.replace(/:\s*$/, '')), lineStart, count);
        continue;
      }
    }
    // A lyric line: chords stay inline for the editor; other directives are not part of the words.
    const line = rawLine.replace(/\{[^{}]*\}/g, '').replace(/\[\/\]/g, ' ').replace(/\[\|\]/g, '');
    if (!line.trim()) continue;
    if (!cur) cur = { name: env || '', lines: [], at: lineStart, repeat: env ? envRepeat : 1 };
    cur.lines.push(line.trim());
    afterBreak = false;
  }
  flush();
  return { title: title || undefined, sections, ...(notes ? { notes } : {}) };
}

// ── SongBeamer (.sng) ──
// Metadata lines (Title=…, also #Title=… in some exports), sections separated by --- lines. A section's first line
// may be its tag (Verse 1, Refrain, Bridge…) or $$M=; VerseOrder lays the tagged sections out, repeats included.
const SONGBEAMER_GROUPS = {
  unbekannt: '', unbenannt: '', unknown: '', intro: 'Intro', vers: 'Verse', verse: 'Verse', strophe: 'Verse', strofa: 'Verse', sloha: 'Verse',
  'pre-bridge': 'Pre-Bridge', bridge: 'Bridge', most: 'Bridge', misc: 'Misc', 'pre-refrain': 'Pre-Chorus', prerefrain: 'Pre-Chorus',
  predrefren: 'Pre-Chorus', 'pre-chorus': 'Pre-Chorus', prechorus: 'Pre-Chorus', refrain: 'Chorus', chorus: 'Chorus',
  refren: 'Chorus', zwischenspiel: 'Break', instrumental: 'Break', interlude: 'Break', 'pre-coda': 'Pre-Outro',
  coda: 'Outro', ending: 'Outro', outro: 'Outro', zaver: 'Outro', teil: 'Tag', part: 'Tag', chor: 'Tag', solo: 'Tag', tag: 'Tag',
};
export function songBeamerTag(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('$$M=')) return null;
  const [rawTag, ...rest] = trimmed.split(/\s+/);
  const group = SONGBEAMER_GROUPS[rawTag.toLowerCase()];
  if (!group) return null;
  const parsed = rest.length && /^\d+$/.test(rest[0]) ? Number(rest[0]) : 0;
  const number = parsed >= 1 ? parsed : null;
  return { group, number, keyId: `${group}${number ?? ''}`, name: `${group}${number ? ` ${number}` : ''}` };
}

function readSongBeamer(raw) {
  const s = String(raw ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\n[ \t]+\n/g, '\n\n');
  const chunks = [[]];
  for (const line of s.split('\n')) {
    if (/^--(?:-|A)?\s*$/.test(line.trim())) chunks.push([]);
    else chunks[chunks.length - 1].push(line);
  }
  const head = chunks[0];
  const meta = {};
  for (const line of head) {
    const clean = line.trim().replace(/^#/, '');
    const eq = clean.indexOf('=');
    if (eq <= 0) continue;
    meta[clean.slice(0, eq).trim().toLowerCase()] = clean.slice(eq + 1).trim();
  }
  const langCount = Math.max(1, parseInt(meta.langcount, 10) || 1);
  const title = meta.title || undefined;
  const natural = [];
  for (const lines of chunks.slice(1)) {
    if (!lines.some((l) => l.trim())) continue;
    let from = 0;
    let name = '';
    let keyId = '';
    const first = lines[0] ?? '';
    if (first.trim().startsWith('$$M=')) {
      from = 1;
    } else {
      const tag = songBeamerTag(first);
      if (tag) {
        if (tag.group) {
          name = tag.name;
          keyId = tag.keyId;
        }
        from = 1;
      }
    }
    const perLang = Array.from({ length: langCount }, () => []);
    let language = 0;
    let lastLang = -1;
    const markerRe = /^#([a-zA-Z]+)\s+/;
    const langRe = /^#(#)?(\d)?\s+/;
    for (let lineText of lines.slice(from)) {
      if (language >= langCount) language = 0;
      let current = language;
      const marker = markerRe.exec(lineText);
      if (marker) {
        if (marker[1].toUpperCase() === 'H') {
          language++;
          continue;
        }
        lineText = lineText.slice(marker[0].length);
      }
      const overwrite = langRe.exec(lineText);
      if (!overwrite) {
        if (lineText) language++;
      } else {
        lineText = lineText.slice(overwrite[0].length);
        const n = parseInt(overwrite[2], 10);
        if (!overwrite[1]) language++;
        if (!isNaN(n)) {
          if (n < 1 || n > langCount) continue;
          current = n - 1;
        }
      }
      lineText = lineText.trim();
      if (langCount > 1 && current === lastLang) {
        const target = perLang[current];
        if (target.length) target[target.length - 1] += `\n${lineText}`;
        else target.push(lineText);
      } else {
        perLang[current].push(lineText);
      }
      lastLang = current;
    }
    const outLines = [];
    const max = Math.max(0, ...perLang.map((l) => l.length));
    for (let i = 0; i < max; i++) {
      for (const langLines of perLang) {
        if (i < langLines.length) outLines.push(...langLines[i].split('\n'));
        else outLines.push('');
      }
    }
    const body = normalizeBody(outLines);
    if (body) natural.push({ name, body, keyId });
  }

  const order = (meta.verseorder || '')
    .split(',')
    .map((x) => songBeamerTag(x))
    .filter((x) => x && x.group);
  let sections = natural;
  if (order.length) {
    const byKey = new Map();
    for (const sec of natural) if (sec.keyId) byKey.set(sec.keyId, sec);
    const ordered = [];
    for (const item of order) {
      const sec = byKey.get(item.keyId);
      if (sec) ordered.push({ name: item.name, body: sec.body });
    }
    if (ordered.length) sections = ordered;
  }
  return { title, sections: sections.map(({ name, body }) => ({ name, body })) };
}

// ── EasySlides (.xml with <Easyslides>/<Easylides>/<EasiSlides> items) ──
function easySlidesSong(item) {
  const titleNode = xmlChild(item, 'title1') ?? xmlChild(item, 'title');
  const title = titleNode ? xmlText(titleNode).trim() || undefined : undefined;
  const contentsNode = xmlChild(item, 'contents') ?? xmlChild(item, 'content');
  let lyrics = contentsNode ? xmlText(contentsNode) : '';
  lyrics = lyrics.replace(/\r\n?/g, '\n').replace(/\[/g, '\n\n[').trim();
  lyrics = lyrics.replace(/\n{4,}/g, '\n\n');
  lyrics = lyrics.replace(/\[\d+\]/g, '\n\n').replace(/\n{3,}/g, '\n\n');
  const sections = [];
  for (const block of lyrics.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean)) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    let name = '';
    if (lines[0].includes('[') && lines[0].includes(']')) {
      const m = /^\s*\[([^\]]*)\]/.exec(lines[0]);
      if (m) {
        name = m[1].trim();
        lines.shift();
      }
    }
    const body = normalizeBody(lines.map((l) => htmlToPlain(l)));
    if (body) sections.push({ name, body });
  }
  return { title, sections };
}
function readEasySlidesAll(raw) {
  const root = parseXml(raw);
  const doc = xmlElements(root)[0] ?? root;
  const items = xmlChildren(doc, 'item').length ? xmlChildren(doc, 'item') : xmlFindAll(doc, 'item');
  return items.map(easySlidesSong).filter((s) => s.title || s.sections.length);
}
function readEasySlides(raw) {
  return readEasySlidesAll(raw)[0] ?? { sections: [] };
}

// ── Quelea (.qsp XML: <song><lyrics><section title="…"><lyrics>…) ──
function readQuelea(raw) {
  const root = parseXml(raw);
  const song = xmlFind(root, 'song') ?? root;
  const titleNode = xmlChild(song, 'title');
  const title = titleNode ? xmlText(titleNode).trim() || undefined : undefined;
  const lyricsNode = xmlChild(song, 'lyrics') ?? xmlFind(song, 'lyrics');
  let sectionNodes = lyricsNode ? xmlChildren(lyricsNode, 'section') : [];
  if (!sectionNodes.length) sectionNodes = xmlFindAll(root, 'section');
  const sections = [];
  for (const sec of sectionNodes) {
    const name = (sec.attrs.title ?? sec.attrs.name ?? '').trim();
    const words = xmlChild(sec, 'lyrics') ?? sec;
    let text = xmlText(words, { br: true }).replace(/\r\n?/g, '\n');
    // Quelea stores chord lines above their lyric line; they are not part of the words shown.
    const lines = text.split('\n').filter((line) => !isChordOnlyLine(line));
    const body = normalizeBody(lines.map((l) => htmlToPlain(l)).join('\n').split('\n'));
    if (body || name) sections.push({ name, body });
  }
  return { title, sections };
}

const CHORD_ONE = '[A-H][#b]?(?:m|M|maj|min|dim|aug|sus|add)?\\d*(?:/[A-H][#b]?)?';
const CHORD_ONLY = new RegExp(`^\\s*(?:${CHORD_ONE})(?:\\s+|\\s*[|/]\\s*)*(?:${CHORD_ONE})*\\s*$`);
function isChordOnlyLine(line) {
  const t = line.trim();
  if (!t || !/[A-H]/.test(t)) return false;
  return CHORD_ONLY.test(t) && t.split(/\s+/).length <= 12;
}

// ── VerseVIEW (.xml <songDB><song>… <slide><![CDATA[…<BR>…<slide>…]]>) ──
function verseViewSong(song) {
  const titleNode = xmlChild(song, 'name') ?? xmlChild(song, 'title');
  const title = titleNode ? xmlText(titleNode).trim() || undefined : undefined;
  const slideNodes = xmlElements(song).filter((c) => c.name === 'slide' || c.name === 'slide2');
  const sections = [];
  for (const node of slideNodes) {
    const text = xmlText(node);
    for (const part of text.split(/<slide>/i)) {
      if (!part.trim()) continue;
      const body = normalizeBody(htmlToPlain(part.replace(/<br\s*\/?>/gi, '\n')).split('\n'));
      if (body) sections.push({ name: '', body });
    }
  }
  return { title, sections };
}
function readVerseViewAll(raw) {
  const root = parseXml(raw);
  const db = xmlFind(root, 'songdb') ?? root;
  let songs = xmlChildren(db, 'song');
  if (!songs.length) songs = xmlFindAll(db, 'song');
  return songs.map(verseViewSong).filter((s) => s.title || s.sections.length);
}
function readVerseView(raw) {
  return readVerseViewAll(raw)[0] ?? { sections: [] };
}

// ── MediaShout 5 (.ssc / XML <MediaShout5_Document><Cues><Cue>…<Content><Element><Text>) ──
function mediaShoutSong(cue) {
  const titleNode = xmlChild(cue, 'title') ?? xmlChild(cue, 'songtitle');
  const title = titleNode ? xmlText(titleNode).trim() || undefined : undefined;
  const content = xmlFind(cue, 'content');
  let elements = content ? xmlChildren(content, 'element') : [];
  if (!elements.length && content) elements = xmlFindAll(content, 'element');
  const sections = [];
  for (const el of elements) {
    const textNode = xmlChild(el, 'text');
    const rawText = textNode ? xmlText(textNode, { br: true }) : '';
    const body = normalizeBody(htmlToPlain(rawText.replace(/\r\n?/g, '\n')).split('\n'));
    if (body) sections.push({ name: '', body });
  }
  return { title, sections };
}
function readMediaShoutAll(raw) {
  const root = parseXml(raw);
  const doc = xmlFind(root, 'mediashout5_document') ?? root;
  const cuesEl = xmlFind(doc, 'cues') ?? doc;
  const cues = [];
  for (const child of xmlElements(cuesEl)) {
    if (xmlFind(child, 'content')) cues.push(child);
    else for (const inner of xmlElements(child)) if (xmlFind(inner, 'content')) cues.push(inner);
  }
  if (!cues.length) for (const c of xmlFindAll(doc, 'cue')) if (xmlFind(c, 'content')) cues.push(c);
  return cues.map(mediaShoutSong).filter((s) => s.sections.length);
}
function readMediaShout(raw) {
  const all = readMediaShoutAll(raw);
  if (all.length) return all[0];
  const root = parseXml(raw);
  const titleNode = xmlFind(root, 'title') ?? xmlFind(root, 'songtitle');
  return { title: titleNode ? xmlText(titleNode).trim() || undefined : undefined, sections: [] };
}

// ── VideoPsalm (.vpc/.json; JSON with unquoted keys and raw newlines) ──
const skipBalanced = (s, start) => {
  let depth = 0;
  let i = start;
  while (i < s.length) {
    const c = s[i];
    if (c === '"') {
      i++;
      while (i < s.length) {
        if (s[i] === '\\') i += 2;
        else if (s[i] === '"') {
          i++;
          break;
        } else i++;
      }
      continue;
    }
    if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') {
      depth--;
      i++;
      if (depth === 0) return i;
      continue;
    }
    i++;
  }
  return i;
};

/** JSON as VideoPsalm writes it: keys often bare, text may hold raw newlines, Style blocks are nested noise. */
export function parseLooseJson(input) {
  const raw = String(input ?? '').replace(/^\uFEFF/, '');
  try {
    return JSON.parse(raw);
  } catch {
    /* repair below */
  }
  const s = raw.replace(/[\t\v\f\r]/g, '');
  let out = '';
  let lastSig = '';
  let i = 0;
  const append = (text) => {
    out += text;
    for (let k = text.length - 1; k >= 0; k--) {
      const c = text[k];
      if (c !== ' ' && c !== '\n') {
        lastSig = c;
        break;
      }
    }
  };
  while (i < s.length) {
    const ch = s[i];
    if (ch === '"') {
      let j = i + 1;
      let newline = false;
      while (j < s.length) {
        const c = s[j];
        if (c === '\\') {
          j += 2;
          continue;
        }
        if (c === '"') {
          j++;
          break;
        }
        if (c === '\n') newline = true;
        j++;
      }
      const str = newline ? s.slice(i, j).replaceAll('\n', '<br>') : s.slice(i, j);
      out += str;
      lastSig = '"';
      i = j;
      continue;
    }
    if (ch === '{' || ch === ',' || ch === '[') {
      out += ch;
      lastSig = ch;
      i++;
      continue;
    }
    // A bare key only occurs just after { or , (outside a string).
    if (lastSig === '{' || lastSig === ',') {
      if (ch === ' ' || ch === '\n') {
        i++;
        continue;
      }
      const code = ch.charCodeAt(0);
      const letter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || ch === '_' || ch === '$';
      if (letter) {
        let k = i;
        while (k < s.length && /[A-Za-z0-9_$-]/.test(s[k])) k++;
        const key = s.slice(i, k);
        let c = k;
        while (c < s.length && (s[c] === ' ' || s[c] === '\n')) c++;
        if (s[c] === ':') {
          if (key.toLowerCase() === 'style') {
            let v = c + 1;
            while (v < s.length && (s[v] === ' ' || s[v] === '\n')) v++;
            if (s[v] === '{') {
              const done = skipBalanced(s, v);
              const sep = out[out.length - 1];
              if (sep === ',') {
                out = out.slice(0, -1);
                lastSig = out[out.length - 1] ?? '';
                i = done;
              } else if (sep === '{') {
                let z = done;
                while (z < s.length && (s[z] === ' ' || s[z] === '\n')) z++;
                i = s[z] === ',' ? z + 1 : done;
              } else {
                i = done;
              }
              continue;
            }
          }
          append(JSON.stringify(key));
          i = k;
          continue;
        }
      }
    }
    // Copy ordinary text in one slice up to the next character that needs attention.
    let j = i + 1;
    while (j < s.length) {
      const c = s[j];
      if (c === '"' || c === '{' || c === ',' || c === '[') break;
      j++;
    }
    append(s.slice(i, j));
    i = j;
  }
  let fixed = out;
  for (let tries = 0; tries < 300; tries++) {
    try {
      return JSON.parse(fixed);
    } catch (err) {
      const m = /position (\d+)/i.exec(String(err?.message ?? ''));
      if (!m) break;
      const pos = Number(m[1]);
      const colon = fixed.indexOf(':', pos);
      if (colon < 0) break;
      let start = pos;
      while (start < colon && /\s/.test(fixed[start])) start++;
      let end = colon;
      while (end > start && /\s/.test(fixed[end - 1])) end--;
      const word = fixed.slice(start, end);
      if (!word || /["']/.test(word) || !/^[A-Za-z_$][\w$-]*$/.test(word)) break;
      fixed = fixed.slice(0, start) + JSON.stringify(word) + fixed.slice(end);
    }
  }
  throw new SyntaxError('cannot read VideoPsalm JSON');
}

const VP_GROUPS = { V: 'Verse', S: 'Verse', C: 'Chorus', R: 'Chorus', P: 'Pre-Chorus', B: 'Bridge', T: 'Tag', I: 'Intro', O: 'Outro', N: 'Break' };
function videoPsalmSong(song) {
  if (!song || typeof song !== 'object') return { sections: [] };
  const title = String(song.Text ?? '').replace(/<br\s*\/?>/gi, '').trim() || undefined;
  const verses = Array.isArray(song.Verses) ? song.Verses : song.Verses ? [song.Verses] : [];
  const sequence = String(song.Sequence ?? '').split(/\s+/).filter(Boolean);
  const parsed = [];
  const slots = {}; // sequence key → index in parsed
  verses.forEach((verse, i) => {
    if (!verse || !verse.Text) return;
    const text = String(verse.Text).replace(/<fNirmala UI>/gi, '').replace(/<\/f>/gi, '').replace(/\r\n?/g, '\n');
    const lines = text
      .split(/<br\s*\/?>/gi)
      .map((line) => htmlToPlain(line).replace(/\[\/\]/g, ' ').replace(/\[\|\]/g, '').trim())
      .filter(Boolean);
    const body = normalizeBody(lines);
    if (!body) return;
    let sequenceKey = sequence[i] || '';
    if (sequenceKey) {
      if (slots[sequenceKey] != null) sequenceKey = sequence.find((k) => slots[k] == null) || '';
      if (sequenceKey) slots[sequenceKey] = parsed.length;
    }
    const tag = sequenceKey.replace(/[0-9]/g, '').toUpperCase();
    const base = VP_GROUPS[tag] ?? (sequenceKey ? 'Verse' : 'Verse');
    const num = sequenceKey.match(/\d+/)?.[0];
    const name = sequenceKey ? `${base}${num ? ` ${num}` : ''}`.trim() : '';
    parsed.push({ name: sequenceKey ? name : '', body });
  });
  let sections = parsed;
  if (sequence.length >= parsed.length && sequence.length) {
    const ordered = [];
    for (const key of sequence) if (slots[key] != null) ordered.push(parsed[slots[key]]);
    if (ordered.length) sections = ordered;
  }
  return { title, sections };
}

/** The songs in a parsed VideoPsalm document: Songs may be an array, one song object, or an object of songs. */
export function videoPsalmSongs(data) {
  const payload = Array.isArray(data) ? data : [data];
  const songs = [];
  for (const item of payload) {
    if (!item || typeof item !== 'object') continue;
    if (Array.isArray(item.Songs)) songs.push(...item.Songs);
    else if (item.Songs && typeof item.Songs === 'object') {
      if ('Text' in item.Songs || 'Verses' in item.Songs || 'Sequence' in item.Songs) songs.push(item.Songs);
      else songs.push(...Object.values(item.Songs));
    } else if (item.Verses || item.Text) songs.push(item);
  }
  return songs.filter((s) => s && typeof s === 'object');
}
function readVideoPsalmAll(raw) {
  return videoPsalmSongs(parseLooseJson(raw))
    .map(videoPsalmSong)
    .filter((s) => s.title || s.sections.length);
}
function readVideoPsalm(raw) {
  return readVideoPsalmAll(raw)[0] ?? { sections: [] };
}

// Best-effort detection by content first, then filename. Works even when the extension is wrong or missing.
export function detectFormat(filename, raw) {
  const name = (filename || '').toLowerCase();
  const s = typeof raw === 'string' ? raw.replace(/^\uFEFF/, '') : '';
  const start = s.trimStart();
  const firstTag = /^<\s*([a-zA-Z_][\w:.-]*)/.exec(start)?.[1]?.toLowerCase().split(':').pop() ?? '';
  const xmlLike =
    start.startsWith('<?xml') ||
    start.startsWith('<!DOCTYPE') ||
    /^(?:song|lyrics|songdb|easyslides|easislides|easylides|easilides|mediashout5_document)$/.test(firstTag) ||
    (name.endsWith('.xml') && !!firstTag && !/^(?:p|div|h[1-6]|br|span)$/.test(firstTag));

  // XML song formats, by their roots and markers (before the generic <song> formats).
  if (xmlLike) {
    if (/<(?:easyslides|easislides|easylides|easilides)\b/i.test(s)) return 'easyslides';
    if (/<songdb\b/i.test(s)) return 'verseview';
    if (/<mediashout5_document\b/i.test(s)) return 'mediashout';
    if (/<song\b/i.test(s) && /<lyrics\b[^>]*>[\s\S]*?<section\b/i.test(s)) return 'quelea';
  }
  if (name.endsWith('.ssc') && xmlLike) return 'mediashout';
  if (xmlLike || /^\s*<\?xml/.test(s) || /<song\b/i.test(s) || /<lyrics\b/i.test(s)) {
    if (/openlyrics\.info\/namespace/.test(s)) return 'openlyrics';
    if (/<verse\b[^>]*\bname\s*=/.test(s)) return 'openlyrics';
    if (/<songdb\b/i.test(s)) return 'verseview';
    if (/<mediashout5_document\b/i.test(s)) return 'mediashout';
    if (/<song\b/i.test(s) && /<lyrics\b[^>]*>[\s\S]*?<section\b/i.test(s)) return 'quelea';
    return 'opensong';
  }
  if (name.endsWith('.xml')) {
    if (/openlyrics/i.test(s)) return 'openlyrics';
    if (/<section\b[^>]*\btitle\s*=/i.test(s)) return 'quelea';
    if (/<slide2?\b/i.test(s)) return 'verseview';
    return 'opensong';
  }

  // JSON: ProPresenter or VideoPsalm (the latter may be slightly malformed JSON with bare keys).
  const maybeJson = start.startsWith('{') || start.startsWith('[');
  if (maybeJson && /"presentation"\s*:/.test(s) && /"groups"\s*:/.test(s)) return 'propresenter';
  if (maybeJson && /("Songs"|[{,]\s*Songs)\s*:/.test(s) && /("Verses"|[{,]\s*Verses|"Sequence"|[{,]\s*Sequence)\s*:/.test(s)) return 'videopsalm';
  if (name.endsWith('.vpc')) return 'videopsalm';

  // SongBeamer .sng: Title=… metadata and --- section dividers.
  if (name.endsWith('.sng')) return 'songbeamer';
  if (/(?:^|\n)#?(?:Title|LangCount|VerseOrder|Editor)\s*=/m.test(s) && /(?:^|\n)--(?:-|A)?\s*(?:\n|$)/m.test(s)) return 'songbeamer';

  if (name.endsWith('.md')) return 'markdown';

  // ChordPro: directives in the content or a ChordPro extension. `.pro` can be ProPresenter JSON/XML too.
  if (/^\s*\{\s*(?:start_of_|end_of_|soc\b|eoc\b|sov\b|eov\b|sob\b|eob\b|title\s*:|t\s*:|c\s*:|comment\s*:|subtitle\s*:|key\s*:)/im.test(s)) return 'chordpro';
  if (/\.(cho|crd|chopro|chordpro|chord|onsong)$/i.test(name)) return 'chordpro';
  if (name.endsWith('.pro')) return maybeJson ? 'propresenter' : 'chordpro';

  if (name.endsWith('.json') || name.endsWith('.pro.json')) return 'propresenter';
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
    case 'chordpro': return readChordPro(raw);
    case 'songbeamer': return readSongBeamer(raw);
    case 'easyslides': return readEasySlides(raw);
    case 'quelea': return readQuelea(raw);
    case 'verseview': return readVerseView(raw);
    case 'videopsalm': return readVideoPsalm(raw);
    case 'mediashout': return readMediaShout(raw);
    default: return readText(raw);
  }
}

/** Every song in a file: one for single-song formats, all items/songs/cues for a songbook container. */
export function readSongs(raw, opts = {}) {
  const format = opts.format || detectFormat(opts.filename || '', raw);
  switch (format) {
    case 'easyslides': return readEasySlidesAll(raw);
    case 'verseview': return readVerseViewAll(raw);
    case 'videopsalm': return readVideoPsalmAll(raw);
    case 'mediashout': {
      const all = readMediaShoutAll(raw);
      const song = all.length ? all : [readMediaShout(raw)];
      return song;
    }
    default: return [readSong(raw, opts)];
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
  return format === 'markdown' || format === 'chordpro' || (format === 'text' && !HTML_BLOCK.test(raw));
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
