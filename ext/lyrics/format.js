/**
 * Song files → one song model: { title?, sections: [{ name, body, note? }] }, in the order they are sung; name ''
 * when the file gives none. Read: plain text, Markdown, OpenLyrics, OpenSong and ProPresenter JSON.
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

// Plain text: one block per verse, blocks separated by a blank line,
// each block optionally starting with `[NAME]`. Existing .txt files may also
// contain raw HTML (`<p>`, `<h2>`); that is preserved verbatim in the body.
function readText(raw) {
  const sections = [];
  for (const block of raw.split(/\n\s*\n/)) {
    const m = block.match(/^\s*\[([^\]]*)\]\s*([\s\S]*)/);
    const name = m ? m[1].trim() : '';
    const body = normalizeBody([m ? m[2] : block]);
    if (body || name) sections.push({ name, body });
  }
  return { sections };
}

// Markdown: a `#`-prefixed line starts a new section (its name); following
// non-empty lines are the body. Inline `[Chord]` notation is preserved.
function readMarkdown(raw) {
  const sections = [];
  let cur = null;
  const flush = () => {
    if (!cur) return;
    const body = normalizeBody(cur.lines);
    if (body || cur.name) sections.push({ name: cur.name, body });
  };
  for (const line of raw.split('\n')) {
    if (line.startsWith('#')) {
      flush();
      cur = { name: line.replace(/^#+\s*/, '').trim(), lines: [] };
    } else {
      if (!cur) cur = { name: '', lines: [] };
      cur.lines.push(line);
    }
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
