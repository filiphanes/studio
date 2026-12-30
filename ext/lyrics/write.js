/**
 * An edited song in the format its file has: rewriteSong(raw, sections, { filename }) → the file's new text, for the
 * formats that are not edited as they are (format.js isPlain): OpenLyrics, OpenSong, ProPresenter JSON and text with HTML.
 *
 * The file is changed, not made anew: only the verses that were edited, added, moved or removed. Everything else (the
 * title, authors and copyright, a slide's notes and size, chords and formatting of the lines that stay, slides and
 * verses that are not shown) is left as it is, character for character.
 *
 *   HTML text, ProPresenter   a list of blocks or slides in the order they are sung: the edited verses are matched to
 *                             them (align), a new one is made like its neighbour.
 *   OpenLyrics, OpenSong      verses under their names and an order that repeats them: a verse is written once, and the
 *                             order only when what is sung changed. Names follow the format (`Refrén 2` → `c2`), and two
 *                             verses with one name and other words get two names.
 *
 * The result is read again before it is returned: a file that would not show the edited words is refused.
 *
 * retitleSong(raw, title, { stem, filename }) → { raw, stem }: the same for the title, which the last three formats hold.
 */
import { fail } from '@studio/codes';
import { fold } from '@studio/util';
import { alike } from './follow.js';
import { detectFormat, escapeWords, parseLooseJson, readSong, songBeamerTag, toSections, videoPsalmSongs, xmlSpans } from './format.js';

const read = (raw, format) => toSections(readSong(raw, { format }));
const same = (a, b) => a.toUpperCase() === b.toUpperCase();
const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeXml = (s) => xml(escapeWords(s)); // words are read as HTML after the XML

/** Data as JSON, laid out like the file it comes from. */
const jsonLike = (raw, data) => JSON.stringify(data, null, raw.match(/\n([ \t]+)/)?.[1]) + raw.match(/\s*$/)[0];

// ── matching what there is to what there will be ──

/** For each text of `after`, the index in `before` it comes from, in order, or -1 (new): equal ones first, then what changed between them. */
function align(before, after) {
  const [n, m] = [before.length, after.length];
  const common = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) common[i][j] = before[i] === after[j] ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1]);
  const from = new Array(m).fill(-1);
  const between = (i, iEnd, j, jEnd) => {
    if (iEnd - i === jEnd - j) for (; j < jEnd; i++, j++) from[j] = i;
    else {
      for (; j < jEnd; j++) {
        let k = i;
        while (k < iEnd && alike(before[k], after[j]) < 0.5) k++;
        if (k < iEnd) (from[j] = k), (i = k + 1);
      }
    }
  };
  let [i, j, i0, j0] = [0, 0, 0, 0];
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      between(i0, i, j0, j);
      from[j] = i;
      [i0, j0] = [++i, ++j];
    } else if (common[i + 1][j] >= common[i][j + 1]) i++;
    else j++;
  }
  between(i0, n, j0, m);
  return from;
}

/**
 * The items of a list for new texts: `keep(item, j)` for one that stays (edited or not), `make(j, previous)` for a new
 * one. An item with no text is not shown to the editor, so it stays where it is.
 */
function arrange(items, texts, { keep, make }) {
  const shown = items.filter((item) => item.text);
  const from = align(shown.map((item) => item.text), texts);
  const out = [];
  let at = 0;
  for (; at < items.length && !items[at].text; at++) out.push(items[at]); // a new first one goes after an empty opening slide
  for (const j of texts.keys()) {
    if (from[j] < 0) {
      out.push(make(j, out.at(-1)));
      continue;
    }
    for (; items[at] !== shown[from[j]]; at++) if (!items[at].text) out.push(items[at]);
    out.push(keep(items[at++], j));
  }
  return [...out, ...items.slice(at).filter((item) => !item.text)];
}

/** Whether every tag that opens in a piece of markup closes in it. */
function balanced(markup) {
  const open = [];
  for (const [, close, name, alone] of markup.matchAll(/<(\/?)([a-z][\w:-]*)\b[^>]*?(\/?)>/gi)) {
    if (alone || /^br$/i.test(name)) continue;
    if (!close) open.push(name);
    else if (open.pop() !== name) return false;
  }
  return !open.length;
}

/**
 * New lines of words in a piece of markup. `breaks` matches what divides lines, `read` gives a line's words and `escape`
 * writes them. Lines that stay keep their markup, a changed one the tags around it.
 */
function patchLines(markup, lines, { breaks, read, escape, lineBreak }) {
  const pieces = markup.split(breaks);
  const items = [];
  for (let i = 0; i < pieces.length; i += 2) items.push({ before: pieces[i - 1] ?? '', raw: pieces[i], text: read(pieces[i]) });
  const shown = items.filter((item) => item.text);
  const inline = shown.slice(1).find((item) => !/<\/?(?!br\b)/i.test(item.before))?.before ?? lineBreak;
  const out = arrange(items, lines, {
    keep: (item, j) => (item.text === lines[j] ? { ...item, was: item } : { ...item, was: item, text: lines[j], raw: item.raw.replace(/^((?:<[^>]+>)*)[\s\S]*?((?:<[^>]+>)*)$/, (_, a, b) => a + escape(lines[j]) + b) }),
    make: (j) => ({ before: inline, raw: escape(lines[j]), text: lines[j] }),
  });
  // What stands before the first line opens the piece: it goes to whatever is first now.
  const first = out.find((item) => item.text);
  const wasFirst = out.find((item) => item.was === shown[0]);
  if (first && first !== wasFirst) {
    if (wasFirst) wasFirst.before = inline;
    first.before = shown[0]?.before ?? '';
  }
  const patched = out.map((item) => item.before + item.raw).join('');
  if (balanced(patched) || !balanced(markup)) return patched;
  // Formatting that opened or closed inside a line that changed: the words without it.
  const end = items.slice(items.indexOf(shown.at(-1)) + 1).map((item) => item.before + item.raw).join('');
  const plain = (around) => around(shown[0]?.before ?? '') + lines.map(escape).join(inline) + around(end);
  return balanced(plain((x) => x)) ? plain((x) => x) : plain((x) => x.replace(/<[^>]*>/g, ''));
}

// ── text with HTML: blocks divided by an empty line ──

const HTML = {
  breaks: /(\s*(?:(?:<br\s*\/?>|<\/?(?:p|div|li|ul|ol|h\d)\b[^>]*>|\n)\s*)+)/i,
  read: (line) => toSections({ sections: [{ name: 'x', body: line }] })[0]?.text ?? '',
  escape: escapeWords,
  lineBreak: '\n',
};

function htmlHeading(name, was) {
  if (!name) return '';
  if (/^\s*\[/.test(was)) return was.replace(/\[[^\]]*\]/, () => `[${name}]`);
  if (was.trim()) return was.replace(/(<h\d[^>]*>)[\s\S]*?(<\/h\d>)/i, (_, a, b) => a + escapeWords(name) + b);
  return `<h2>${escapeWords(name)}</h2>\n`;
}

function writeHtml(raw, sections) {
  const parts = raw.split(/(\n\s*\n)/);
  const items = [];
  for (let i = 0; i < parts.length; i += 2) items.push({ before: parts[i - 1] ?? '', raw: parts[i], name: '', text: '', ...read(parts[i], 'text')[0] });
  const out = arrange(items, sections.map((s) => s.text), {
    keep(item, j) {
      const { name, text } = sections[j];
      if (name === item.name && text === item.text) return item;
      const [, head, body] = item.raw.match(/^(\s*(?:\[[^\]]*\]\s*|<h\d[^>]*>[\s\S]*?<\/h\d>\s*)?)([\s\S]*)$/i);
      return { ...item, raw: (name === item.name ? head : htmlHeading(name, head)) + (text === item.text ? body : patchLines(body, text.split('\n'), HTML)) };
    },
    make: (j) => ({ before: '\n\n', raw: `${htmlHeading(sections[j].name, '')}<p>${sections[j].text.split('\n').map(escapeWords).join('\n')}</p>` }),
  });
  return out.map((item, i) => (i ? item.before || '\n\n' : '') + item.raw).join('');
}

// ── ProPresenter JSON: slides in groups ──

function writeProPresenter(raw, sections) {
  const data = JSON.parse(raw);
  const groups = data.presentation.groups;
  if (!groups.length) groups.push({ name: '', slides: [] });
  const nameOf = (group) => (group.name ?? '').trim();
  const items = groups.flatMap((group) =>
    (group.slides ?? []).map((slide) => ({ group, slide, name: '', text: '', ...read(JSON.stringify({ presentation: { groups: [{ name: group.name, slides: [slide] }] } }), 'propresenter')[0] })),
  );
  const label = (name, group) => (name === nameOf(group) ? '' : name);
  const lines = (text, was) => text.replaceAll('\n', /\r\n|\r|\n/.exec(was ?? '')?.[0] ?? '\r');
  const out = arrange(items, sections.map((s) => s.text), {
    keep(item, j) {
      const { name, text } = sections[j];
      const slide = { ...item.slide };
      if (text !== item.text) slide.text = lines(text, slide.text);
      if (name !== item.name) slide.label = label(name, item.group);
      return { ...item, slide };
    },
    make(j, near) {
      const { name, text } = sections[j];
      const group = near?.group ?? items[0]?.group ?? groups[0];
      const moved = items.find((item) => item.text === text)?.slide; // moved or repeated: with its notes
      const like = moved ?? { ...(near ?? items[0])?.slide, notes: '' };
      return { group, slide: { ...like, enabled: true, text: moved ? moved.text : lines(text, like.text), label: label(name, group) } };
    },
  });
  for (const group of groups) group.slides = out.filter((item) => item.group === group).map((item) => item.slide);
  return jsonLike(raw, data);
}

// ── OpenLyrics, OpenSong: named verses and an order ──

const KINDS = { v: 'v verse vers sloha strofa', c: 'c chorus refren ref r', p: 'p prechorus predrefren', b: 'b bridge most', e: 'e end ending outro zaver coda', i: 'i intro uvod' };
const kindOf = (word) => Object.keys(KINDS).find((k) => KINDS[k].split(' ').includes(word));

/** A verse name of the format for what the operator typed (`Refrén 2` → `c2`), not one of `taken`. */
function verseName(label, taken) {
  const [, word, number, part] = /^([a-z]*)(\d*)([a-z]?)/.exec(fold(label).replace(/[^a-z0-9]+/g, ''));
  const kind = kindOf(word) ?? (word || 'v');
  let n = Number(number) || 1;
  let name = `${kind}${number || (kindOf(kind) ? n : '')}${part}`;
  while (taken.some((x) => same(x, name))) name = `${kind}${++n}`;
  return name;
}

/**
 * The verses to write for what is sung. `units` are the file's verses in order ({ name, text }, text '' when not shown).
 * → { defs: [{ name, text, unit? }], order: [name] }: each verse once, with the file's verse it comes from.
 */
function assign(units, sections) {
  const defs = [];
  const taken = units.map((u) => u.name);
  const free = (u) => u.text && !defs.some((d) => d.unit === u);
  const order = sections.map(({ name, text }) => {
    let def = defs.find((d) => d.text === text && (!name || same(d.name, name) || same(d.label, name)));
    if (!def) {
      const own = units.find((u) => free(u) && same(u.name, name));
      const renamed = own ?? units.find((u) => free(u) && u.text === text && !sections.some((s) => same(s.name, u.name)));
      def = { name: own?.name ?? verseName(name, taken), label: name, text, unit: renamed };
      taken.push(def.name);
      defs.push(def);
    }
    return def.name;
  });
  return { defs, order };
}

/** `edits` ({ start, end, text }) made in a text; several at one place go in their order, before what is taken out there. */
function applyEdits(raw, edits) {
  let [out, at] = ['', 0];
  for (const e of edits.sort((a, b) => a.start - b.start || a.end - b.end)) {
    out += raw.slice(at, e.start) + e.text;
    at = Math.max(at, e.end);
  }
  return out + raw.slice(at);
}

/**
 * The order element of an edited file. It is written when what is sung changed from `before`, also where this reader would
 * get it right without (it adds verses the order leaves out, other programs do not); else it stays as it was. A file
 * with none gets one only when the verses are not sung as they stand.
 */
function withOrder(raw, order, before, format, tag, after) {
  const sungAs = (list) => list.length === order.length && list.every((s, i) => same(s.name, order[i]));
  if (sungAs(before)) return raw;
  const element = `<${tag}>${order.join(' ')}</${tag}>`;
  const has = new RegExp(`<${tag}\\b[^>]*?(?:/>|>[\\s\\S]*?</${tag}>)`, 'i');
  if (has.test(raw)) return raw.replace(has, () => element);
  if (sungAs(read(raw, format))) return raw;
  return raw.replace(new RegExp(`(\\n[ \\t]*)?(<${after}\\b[^>]*>[\\s\\S]*?</${after}>)`, 'i'), (all, indent = '') => all + indent + element);
}

const XML_LINES = {
  breaks: /(\s*(?:(?:<br\s*\/?>(?:<\/br>)?|\n)\s*)+)/i,
  read: (line) => read(`<verse name="x"><lines>${line}</lines></verse>`, 'openlyrics')[0]?.text ?? '',
  escape: escapeXml,
  lineBreak: '<br/>',
};
const VERSE = /<verse\b([^>]*)>([\s\S]*?)<\/verse>/g;
const nameAttr = (attrs) => attrs.match(/\bname\s*=\s*"([^"]*)"/i)?.[1] ?? '';

/** A verse shown on several slides (page breaks, several <lines>) as a verse for each, named as they are read: V1, V1b. */
function splitPages(raw) {
  const names = new Map(); // NAME → the names of its parts
  const split = raw.replace(VERSE, (all, attrs, inner) => {
    const name = nameAttr(attrs);
    const pages = [...inner.matchAll(/<lines\b([^>]*)>([\s\S]*?)<\/lines>/g)].flatMap(([, a, words]) => words.split(/<p\s+style\s*=\s*["']page-break-after\s*:\s*always;?["']\s*\/?>/gi).map((page) => ({ a, page: page.trim() })));
    const shown = pages.filter(({ page }) => XML_LINES.read(page.replace(/<br\s*\/?>|\n/gi, ' ')));
    if (!name || shown.length < 2) return all;
    const parts = shown.map((_, i) => (i ? `${name}${String.fromCharCode(97 + i)}` : name));
    names.set(name.toUpperCase(), parts);
    return shown.map(({ a, page }, i) => `<verse${attrs.replace(/(\bname\s*=\s*")[^"]*/i, (_, x) => x + parts[i])}><lines${a}>${page}</lines></verse>`).join('\n    ');
  });
  return split.replace(/(<verseOrder[^>]*>)([\s\S]*?)(<\/verseOrder>)/i, (_, a, order, b) => a + order.replace(/\S+/g, (n) => names.get(n.toUpperCase())?.join(' ') ?? n) + b);
}

function writeOpenLyrics(file, sections) {
  const raw = splitPages(file);
  const units = [];
  for (const m of raw.matchAll(VERSE)) {
    const name = nameAttr(m[1]);
    const el = { start: m.index, end: m.index + m[0].length, src: m[0] };
    const unit = units.find((u) => same(u.name, name)); // one verse in several elements (its translations)
    unit ? unit.els.push(el) : units.push({ name, els: [el] });
  }
  for (const u of units) u.text = read(u.els.map((el) => el.src).join(''), 'openlyrics')[0]?.text ?? '';
  const { defs, order } = assign(units, sections);

  const els = units.flatMap((u) => u.els);
  const indent = (at) => raw.slice(0, at).match(/\s*$/)[0];
  const [, open = '\n      ', close = '\n    '] = els[0]?.src.match(/^<verse[^>]*>(\s*)<lines[^>]*>[\s\S]*<\/lines>(\s*)<\/verse>$/) ?? [];
  const edits = [];
  const edit = (start, end, text) => edits.push({ start, end, text });

  for (const u of units) {
    const def = defs.find((d) => d.unit === u);
    if (!def) {
      if (u.text) for (const el of u.els) edit(el.start - indent(el.start).length, el.end, '');
      continue;
    }
    if (def.name !== u.name) for (const el of u.els) edit(el.start, el.start + el.src.indexOf('>'), el.src.slice(0, el.src.indexOf('>')).replace(/(\bname\s*=\s*")[^"]*/i, (_, a) => a + def.name));
    if (def.text === u.text) continue;
    // Several elements keep as many lines each as they had; the last one takes what is left.
    const left = def.text.split('\n');
    const written = u.els.map((el) => ({ el, lines: read(el.src, 'openlyrics')[0]?.text.split('\n').length ?? 0 })).filter((x) => x.lines);
    for (const [i, { el, lines }] of written.entries()) {
      const mine = left.splice(0, i === written.length - 1 ? left.length : lines);
      const [, before, inner] = el.src.match(/^([\s\S]*?<lines\b[^>]*>)([\s\S]*?)<\/lines>/);
      edit(el.start + before.length, el.start + before.length + inner.length, mine.length ? patchLines(inner, mine, XML_LINES) : '');
    }
  }

  const empty = raw.search(/\s*<\/lyrics>/i);
  const between = els.length ? indent(els[0].start) : '\n    ';
  let at = els.length ? els[0].start - between.length : empty;
  for (const def of defs) {
    if (def.unit) at = def.unit.els.at(-1).end;
    else edit(at, at, `${between}<verse name="${def.name}">${open}<lines>${def.text.split('\n').map(escapeXml).join('<br/>')}</lines>${close}</verse>`);
  }
  return withOrder(applyEdits(raw, edits), order, read(raw, 'openlyrics'), 'openlyrics', 'verseOrder', 'titles');
}

function writeOpenSong(raw, sections) {
  const [, before, words] = raw.match(/^([\s\S]*?<lyrics\b[^>]*>)([\s\S]*?)<\/lyrics>/i) ?? [];
  if (words == null) throw new Error('no <lyrics>');
  const units = [{ name: '', head: [], lines: [] }]; // what stands before the first heading
  for (const line of words.split('\n')) {
    if (line.startsWith('[')) units.push({ name: line.replace(/[[\]]/g, '').trim(), head: [line], lines: [] });
    else units.at(-1).lines.push(line);
  }
  const wrap = (u) => `<song><lyrics>${[...u.head, ...u.lines].join('\n')}</lyrics></song>`;
  for (const u of units) u.text = read(wrap(u), 'opensong')[0]?.text ?? '';
  const { defs, order } = assign(units, sections);

  const wordsOf = (line) => (/^[.;|[]/.test(line) ? '' : (read(`<song><lyrics>[X]\n${line}</lyrics></song>`, 'opensong')[0]?.text ?? ''));
  const patch = (u, text) => {
    const items = [];
    let chords = [];
    for (const line of u.lines) {
      if (line.startsWith('.')) chords.push(line);
      else (items.push({ lines: [...chords, line], text: wordsOf(line) }), (chords = []));
    }
    if (chords.length) items.push({ lines: chords, text: '' });
    const lines = text.split('\n');
    return arrange(items, lines, {
      keep: (item, j) => (item.text === lines[j] ? item : { lines: [...item.lines.slice(0, -1), ` ${escapeXml(lines[j])}`] }),
      make: (j) => ({ lines: [` ${escapeXml(lines[j])}`] }),
    }).flatMap((item) => item.lines);
  };
  const out = units.filter((u) => !u.text || defs.some((d) => d.unit === u));
  let at = out[0]?.text ? -1 : 0; // a new first verse goes after what stands before the first heading
  for (const def of defs) {
    const name = def.unit && def.name === def.unit.name ? def.name : def.name.toUpperCase();
    if (def.unit) {
      at = out.indexOf(def.unit);
      if (name !== def.unit.name) def.unit.head = [`[${name}]`];
      if (def.text !== def.unit.text) def.unit.lines = patch(def.unit, def.text);
    } else {
      const end = at === out.length - 1 && !out[at]?.lines.at(-1)?.trim() ? (out[at]?.lines.splice(-1) ?? []) : []; // the end of the last line
      out.splice(++at, 0, { head: [`[${name}]`], lines: [...def.text.split('\n').map((line) => ` ${escapeXml(line)}`), ...end] });
    }
  }
  const text = out.flatMap((u) => [...u.head, ...u.lines]).join('\n');
  const result = before + text + (/\n\s*$/.test(words) && !/\n\s*$/.test(text) ? '\n' : '') + raw.slice(before.length + words.length);
  return withOrder(result, order.map((n) => n.toUpperCase()), read(raw, 'opensong'), 'opensong', 'presentation', 'title');
}

// ── ChordPro: a text format (edited as it is); a rewrite keeps directives, comments and chords where it can ──
const CHORDPRO_META_LINE = /^(?:title|t|subtitle|st|artist|composer|lyricist|arranger|copyright|year|key|k|capo|tempo|time|duration|ccli|publisher|su)\s*:/i;
const chordProHeaderLine = /^([^:\[\]{}]{1,40}?)\s*(?:\(\s*(?:x\s*\d+|\d+\s*x)\s*\))?\s*:\s*$/;
const chordProStructural = (line) => {
  const t = line.trim();
  if (!t) return true;
  if (/^\{\s*[A-Za-z_][\w-]*\s*(?::\s*[^}]*)?\}\s*$/.test(t)) return true;
  if (/^#/.test(t)) return true;
  if (CHORDPRO_META_LINE.test(t)) return true;
  if (chordProHeaderLine.test(t)) return true;
  return false;
};
const chordProLineText = (line) => toSections({ sections: [{ name: '', body: line }] })[0]?.text ?? '';
function chordProDirectiveFor(name) {
  const key = fold(name).replace(/[^a-z]+/g, ' ').trim();
  const kind = { verse: 'verse', chorus: 'chorus', refren: 'chorus', bridge: 'bridge', most: 'bridge', prechorus: 'pre_chorus', predrefren: 'pre_chorus', intro: 'intro', outro: 'outro', zaver: 'outro', tag: 'tag' }[key.replace(/\s+/g, '')];
  return kind ? { start: `{start_of_${kind}}`, end: `{end_of_${kind}}` } : { start: `{c: ${name}}`, end: '' };
}
function chordProBlock({ name, text }) {
  const d = name ? chordProDirectiveFor(name) : { start: '', end: '' };
  return [...(d.start ? [d.start] : []), ...text.split('\n').map(escapeWords), ...(d.end ? [d.end] : []), ''].join('\n');
}
function patchChordProChunk(chunk, newText) {
  const lines = chunk.split('\n');
  let first = -1;
  let last = -1;
  for (let i = 0; i < lines.length; i++) {
    if (!chordProStructural(lines[i])) {
      if (first < 0) first = i;
      last = i;
    }
  }
  if (first < 0) return chunk;
  const prefix = lines.slice(0, first);
  const suffix = lines.slice(last + 1);
  const middle = lines.slice(first, last + 1);
  const items = [];
  let pending = [];
  for (const line of middle) {
    if (chordProStructural(line)) {
      pending.push(line);
      continue;
    }
    items.push({ before: pending, raw: line, text: chordProLineText(line) });
    pending = [];
  }
  const tail = pending;
  const newLines = newText.split('\n');
  const out = arrange(items, newLines, {
    keep(item, j) {
      if (item.text === newLines[j]) return item;
      const lead = item.raw.match(/^(\s*(?:\[[^\]]+\]\s*)*)/)?.[1] ?? '';
      return { before: item.before, raw: lead + escapeWords(newLines[j]), text: newLines[j] };
    },
    make(j) {
      return { before: [], raw: escapeWords(newLines[j]), text: newLines[j] };
    },
  });
  const rebuilt = [...prefix];
  for (const item of out) rebuilt.push(...(item.before ?? []), item.raw);
  rebuilt.push(...tail, ...suffix);
  return rebuilt.join('\n');
}
function writeChordPro(raw, sections) {
  const model = readSong(raw, { format: 'chordpro' });
  const now = toSections(model);
  if (now.length === sections.length && now.every((s, i) => s.text === sections[i].text && (s.name || '') === (sections[i].name || ''))) return raw;
  const crlf = /\r\n/.test(raw) && !/(^|[^\r])\n/.test(raw);
  const text = crlf ? raw.replaceAll('\r\n', '\n') : raw;
  const modelClean = readSong(text, { format: 'chordpro' });
  const ats = modelClean.sections.map((s) => s.at);
  const ordered = ats.length && ats.every((a, i) => a != null && (i === 0 || a > ats[i - 1]));
  if (ordered && ats.length === toSections(modelClean).length) {
    const chunks = [];
    for (let i = 0; i < modelClean.sections.length; i++) {
      const start = ats[i];
      const end = i + 1 < ats.length ? ats[i + 1] : text.length;
      const shown = toSections(modelClean)[i];
      chunks.push({ raw: text.slice(start, end), name: shown.name, text: shown.text });
    }
    const preamble = text.slice(0, ats[0]);
    const out = arrange(chunks, sections.map((s) => s.text), {
      keep(item, j) {
        const want = sections[j];
        if ((want.name || '') !== (item.name || '')) return { raw: chordProBlock(want) };
        if (want.text === item.text) return { raw: item.raw };
        return { raw: patchChordProChunk(item.raw, want.text) };
      },
      make(j) {
        return { raw: chordProBlock(sections[j]) };
      },
    });
    let result = preamble;
    for (const item of out) {
      if (!item.raw) continue;
      if (result && !result.endsWith('\n') && !item.raw.startsWith('\n')) result += '\n';
      result += item.raw;
    }
    if (!result.endsWith('\n') && /\n\s*$/.test(text)) result += '\n';
    return crlf ? result.replaceAll('\n', '\r\n') : result;
  }
  // Unusual structure (repeats without source lines, etc.): write a clean ChordPro file.
  const kept = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    const brace = /^\{\s*([A-Za-z_][\w-]*)\b/.exec(trimmed);
    if (brace) {
      const k = brace[1].toLowerCase().replace(/-/g, '_');
      if (k.startsWith('start_of_') || k.startsWith('end_of_') || ['c', 'comment', 'ci', 'soc', 'eoc', 'sov', 'eov', 'sob', 'eob'].includes(k)) continue;
      kept.push(trimmed);
    } else if (/^#/.test(trimmed)) kept.push(trimmed);
  }
  const outLines = [...kept];
  if (outLines.length) outLines.push('');
  sections.forEach((s, i) => {
    if (s.name) outLines.push(chordProDirectiveFor(s.name).start);
    outLines.push(...s.text.split('\n').map(escapeWords));
    if (s.name && chordProDirectiveFor(s.name).end) outLines.push(chordProDirectiveFor(s.name).end);
    if (i < sections.length - 1) outLines.push('');
  });
  const result = outLines.join('\n') + '\n';
  return crlf ? result.replaceAll('\n', '\r\n') : result;
}

// ── SongBeamer (.sng) ──
function songBeamerLine(name) {
  if (!name) return '';
  const num = name.match(/\d+/)?.[0];
  const base = name.replace(/\d+/g, ' ').trim();
  const vn = verseName(base, []);
  const kind = vn[0];
  const tags = { v: 'Verse', c: 'Chorus', p: 'Pre-Chorus', b: 'Bridge', e: 'Outro', i: 'Intro' };
  const tag = tags[kind] ?? (/tag/i.test(name) || fold(name).includes('tag') ? 'Tag' : 'Verse');
  return `${tag}${num ? ` ${num}` : ''}`;
}
function songBeamerEscape(line) {
  const text = escapeWords(line);
  return text.startsWith('#') ? `&#35;${text.slice(1)}` : text;
}
function writeSongBeamer(raw, sections) {
  const now = read(raw, 'songbeamer');
  if (now.length === sections.length && now.every((s, i) => s.text === sections[i].text && (s.name || '') === (sections[i].name || ''))) return raw;
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const chunks = [];
  let headLines = [];
  let cur = null;
  for (const line of lines) {
    if (/^--(?:-|A)?\s*$/.test(line)) {
      cur = { delim: line, lines: [] };
      chunks.push(cur);
    } else if (cur) cur.lines.push(line);
    else headLines.push(line);
  }
  const meta = {};
  for (const line of headLines) {
    const clean = line.trim().replace(/^#/, '');
    const eq = clean.indexOf('=');
    if (eq > 0) meta[clean.slice(0, eq).trim().toLowerCase()] = clean.slice(eq + 1).trim();
  }
  const langCount = Math.max(1, parseInt(meta.langcount, 10) || 1);
  const parseChunk = (chunk) => toSections(readSong(`LangCount=${langCount}\n---\n${chunk.lines.join('\n')}`, { format: 'songbeamer' }));
  const naturalSections = chunks.flatMap((ch) => (ch.lines.some((l) => l.trim()) ? parseChunk(ch) : []));
  const naturalMatches = naturalSections.length === now.length && naturalSections.every((s, i) => s.text === now[i].text);
  const headWithOrder = headLines.some((l) => /^#?VerseOrder\s*=/i.test(l.trim()));
  const hasOrder = headWithOrder && !naturalMatches;

  const chunkItems = [];
  for (const chunk of chunks) {
    if (!chunk.lines.some((l) => l.trim())) continue;
    const parsed = parseChunk(chunk)[0] ?? { name: '', text: '' };
    const first = chunk.lines[0] ?? '';
    const header = first.trim().startsWith('$$M=') || songBeamerTag(first) ? [first] : [];
    const tag = header.length && !first.trim().startsWith('$$M=') ? songBeamerTag(first) : null;
    chunkItems.push({ chunk, header, content: chunk.lines.slice(header.length), name: parsed.name, text: parsed.text, keyId: tag?.keyId ?? '' });
  }
  const tagOf = (name) => songBeamerLine(name);
  const bodyOf = (text) => text.split('\n').map(songBeamerEscape);

  // VerseOrder repeats tagged sections: patch the sections in place and keep the order line when every occurrence agrees.
  if (hasOrder && sections.length === now.length) {
    const byKey = new Map();
    for (const item of chunkItems) if (item.keyId) byKey.set(item.keyId, item);
    const order = (meta.verseorder || '')
      .split(',')
      .map((x) => songBeamerTag(x))
      .filter((x) => x && x.group)
      .map((tag) => byKey.get(tag.keyId));
    if (order.length === sections.length && order.every(Boolean)) {
      const assigned = new Map();
      let usable = true;
      sections.forEach((sec, i) => {
        const item = order[i];
        const prev = assigned.get(item);
        if (prev && (prev.text !== sec.text || (prev.name || '') !== (sec.name || ''))) usable = false;
        else assigned.set(item, { name: sec.name || '', text: sec.text });
      });
      if (usable) {
        const outLines = [...headLines];
        for (const chunk of chunks) {
          const item = chunkItems.find((it) => it.chunk === chunk);
          if (!item) {
            outLines.push(chunk.delim, ...chunk.lines);
            continue;
          }
          const edit = assigned.get(item);
          if (!edit) {
            outLines.push(chunk.delim, ...chunk.lines);
            continue;
          }
          let header = item.header;
          if (edit.name !== (item.name || '')) {
            const tag = tagOf(edit.name);
            header = tag ? [tag] : [];
          }
          const content = edit.text === item.text ? item.content : bodyOf(edit.text);
          outLines.push(chunk.delim, ...header, ...content);
        }
        const text = outLines.join('\n');
        return text;
      }
    }
  }

  let outChunks = [];
  if (!hasOrder && naturalMatches) {
    const out = arrange(chunkItems, sections.map((s) => s.text), {
      keep(item, j) {
        const { name, text } = sections[j];
        let header = item.header;
        if ((name || '') !== (item.name || '')) {
          const tag = tagOf(name);
          header = tag ? [tag] : [];
        }
        return { delim: item.chunk.delim || '---', header, content: text === item.text ? item.content : bodyOf(text) };
      },
      make(j, previous) {
        const tag = tagOf(sections[j].name);
        return { delim: previous?.delim || '---', header: tag ? [tag] : [], content: bodyOf(sections[j].text) };
      },
    });
    outChunks = out;
  } else {
    // VerseOrder or a structural change: write every section out explicitly in the order sung.
    for (const s of sections) {
      const tag = tagOf(s.name);
      outChunks.push({ delim: '---', header: tag ? [tag] : [], content: bodyOf(s.text) });
    }
  }
  // Keep metadata; update VerseOrder to the sections written, or drop it when they cannot be named by it.
  const nextHead = [];
  let orderLine = null;
  for (const line of headLines) {
    if (/^#?(?:VerseOrder)\s*=/i.test(line.trim())) {
      orderLine = line;
      continue;
    }
    nextHead.push(line);
  }
  while (nextHead.length && !nextHead.at(-1).trim()) nextHead.pop();
  if (orderLine) {
    const tags = [];
    let usable = true;
    const seen = new Map();
    for (const item of outChunks) {
      const header = item.header?.[0] ?? '';
      const tag = header.trim().startsWith('$$M=') ? null : songBeamerTag(header);
      if (!tag || !tag.group) {
        usable = false;
        break;
      }
      if (seen.has(tag.keyId) && seen.get(tag.keyId) !== item.content.join('\n')) {
        usable = false;
        break;
      }
      seen.set(tag.keyId, item.content.join('\n'));
      tags.push(header.trim());
    }
    if (usable && tags.length) {
      const prefix = /^\s*#/.test(orderLine) ? '#' : '';
      nextHead.push(`${prefix}VerseOrder=${tags.join(',')}`);
    }
  }
  const outLines = [...nextHead];
  for (const item of outChunks) outLines.push(item.delim, ...item.header, ...item.content);
  const text = outLines.join('\n');
  return /\n\s*$/.test(raw.replace(/\r\n?/g, '\n')) && !/\n\s*$/.test(text) ? `${text}\n` : text;
}

// ── EasySlides XML ──
function writeEasySlides(raw, sections) {
  const now = read(raw, 'easyslides');
  if (now.length === sections.length && now.every((s, i) => s.text === sections[i].text && (s.name || '') === (sections[i].name || ''))) return raw;
  const contents = sections.map((s) => `${s.name ? `[${s.name.replace(/[[\]]/g, '')}]\n` : ''}${s.text}`).join('\n\n');
  const span = xmlSpans(raw, ['contents'])[0];
  if (!span) throw new Error('no <Contents>');
  const inner = raw.slice(span.contentStart, span.contentEnd);
  const cdata = /<!\[CDATA\[/.test(inner);
  const replacement = cdata ? `<![CDATA[${escapeWords(contents)}]]>` : xml(escapeWords(contents));
  return raw.slice(0, span.contentStart) + replacement + raw.slice(span.contentEnd);
}

// ── Quelea XML ──
function writeQuelea(raw, sections) {
  const song = readSong(raw, { format: 'quelea' });
  const now = toSections(song);
  if (now.length === sections.length && now.every((s, i) => s.text === sections[i].text && (s.name || '') === (sections[i].name || ''))) return raw;
  const spans = xmlSpans(raw, ['lyrics']).filter((sp) => raw.slice(sp.contentStart, sp.contentEnd).includes('<section'));
  const outer = spans.sort((a, b) => b.contentEnd - b.contentStart - (a.contentEnd - a.contentStart)).at(-1) ?? xmlSpans(raw, ['lyrics'])[0];
  if (!outer) throw new Error('no <lyrics>');
  // Same sections in the same order: patch only the words in each changed <lyrics>, keeping everything else.
  if (now.length === sections.length && now.every((s, i) => (s.name || '') === (sections[i].name || ''))) {
    const inner = raw.slice(outer.contentStart, outer.contentEnd);
    const secs = xmlSpans(inner, ['section'])
      .sort((a, b) => a.tagStart - b.tagStart)
      .map((sp) => ({ tagStart: outer.contentStart + sp.tagStart, end: outer.contentStart + sp.end }));
    if (secs.length === now.length) {
      const edits = [];
      for (let i = 0; i < secs.length; i++) {
        if (sections[i].text === now[i].text) continue;
        const sub = raw.slice(secs[i].tagStart, secs[i].end);
        const lyric = xmlSpans(sub, ['lyrics']).sort((a, b) => a.tagStart - b.tagStart)[0];
        if (!lyric) continue;
        const at = secs[i].tagStart;
        edits.push({ start: at + lyric.contentStart, end: at + lyric.contentEnd, text: escapeXml(sections[i].text) });
      }
      if (edits.length) return applyEdits(raw, edits);
    }
  }
  const inner = raw.slice(outer.contentStart, outer.contentEnd);
  const indent = inner.match(/\n([ \t]*)<section/i)?.[1] ?? '';
  const body = sections
    .map((s) => `${indent}<section title="${xml(s.name).replace(/"/g, '&quot;')}"><lyrics>${escapeXml(s.text)}</lyrics></section>`)
    .join('\n');
  const replacement = body ? `\n${body}\n${inner.match(/\n([ \t]*)<\/lyrics>/)?.[1] ?? ''}` : '';
  return raw.slice(0, outer.contentStart) + replacement + raw.slice(outer.contentEnd);
}

// ── VerseVIEW XML ──
function writeVerseView(raw, sections) {
  const now = toSections(readSong(raw, { format: 'verseview' }));
  if (now.length === sections.length && now.every((s, i) => s.text === sections[i].text)) return raw;
  const spans = xmlSpans(raw, ['slide', 'slide2']).sort((a, b) => a.tagStart - b.tagStart);
  // Same slides: rewrite the changed CDATA parts only, keeping the slide/slide2 layout and markup.
  if (spans.length && now.length === sections.length) {
    const blocks = [];
    const parts = spans.map((sp) => {
      const inner = raw.slice(sp.contentStart, sp.contentEnd);
      const cdata = /^\s*<!\[CDATA\[/.exec(inner)?.[0] ?? '';
      if (!cdata) return null;
      const body = inner.slice(cdata.length, inner.lastIndexOf(']]>'));
      const pieces = body.split(/(<slide>)/i);
      const list = pieces.map((piece, i) => (i % 2 === 1 ? { sep: piece } : { text: piece }));
      for (const item of list) {
        if (item.sep != null) continue;
        const shown = toSections({ sections: [{ name: '', body: item.text }] })[0]?.text ?? '';
        item.block = blocks.length;
        blocks.push({ item, text: shown });
      }
      return { sp, pieces: list, cdata };
    });
    if (parts.every(Boolean) && blocks.length === now.length && blocks.every((b, i) => b.text === now[i].text)) {
      let out = raw;
      const edits = [];
      for (const part of parts) {
        let changed = false;
        for (const piece of part.pieces) {
          if (piece.sep != null) continue;
          const j = piece.block;
          const want = sections[j]?.text ?? '';
          if (want === blocks[j].text) continue;
          const sep = /<br\s*\/?>/i.exec(piece.text)?.[0] ?? '<BR>';
          piece.text = want.split('\n').map(escapeWords).join(sep);
          changed = true;
        }
        if (!changed) continue;
        const body = part.pieces.map((p) => (p.sep != null ? p.sep : p.text)).join('');
        const inner = `${part.cdata}${body}]]>`;
        edits.push({ start: part.sp.contentStart, end: part.sp.contentEnd, text: inner });
      }
      if (edits.length) return applyEdits(out, edits);
    }
  }
  const block = sections.map((s) => s.text.split('\n').map(escapeWords).join('<BR>')).join('<slide>');
  if (!spans.length) return `<songDB><song><slide><![CDATA[${block}]]></slide></song></songDB>\n`;
  let out = raw;
  for (let i = spans.length - 1; i >= 0; i--) {
    const sp = spans[i];
    const old = raw.slice(sp.contentStart, sp.contentEnd);
    const cdata = /<!\[CDATA\[/.test(old);
    const value = i === 0 ? block : '';
    const replacement = cdata ? `<![CDATA[${value}]]>` : xml(value);
    out = out.slice(0, sp.contentStart) + (value ? replacement : '') + out.slice(sp.contentEnd);
  }
  return out;
}

// ── MediaShout 5 XML ──
function writeMediaShout(raw, sections) {
  const now = toSections(readSong(raw, { format: 'mediashout' }));
  if (now.length === sections.length && now.every((s, i) => s.text === sections[i].text)) return raw;
  const contents = xmlSpans(raw, ['content']).sort((a, b) => a.tagStart - b.tagStart);
  const content = contents.find((sp) => /<text\b/i.test(raw.slice(sp.contentStart, sp.contentEnd))) ?? contents[0];
  if (!content) throw new Error('no <Content>');
  const inner = raw.slice(content.contentStart, content.contentEnd);
  // Same slides: patch each changed <Text>, keeping the cue's other markup and fields.
  if (now.length === sections.length) {
    const textSpans = xmlSpans(inner, ['text'])
      .sort((a, b) => a.tagStart - b.tagStart)
      .filter((sp) => (toSections({ sections: [{ name: '', body: inner.slice(sp.contentStart, sp.contentEnd) }] })[0]?.text ?? '') !== '');
    if (textSpans.length === now.length) {
      const edits = [];
      for (let i = 0; i < textSpans.length; i++) {
        if (sections[i].text === now[i].text) continue;
        edits.push({
          start: content.contentStart + textSpans[i].contentStart,
          end: content.contentStart + textSpans[i].contentEnd,
          text: escapeXml(sections[i].text),
        });
      }
      if (edits.length) return applyEdits(raw, edits);
    }
  }
  const indent = inner.match(/\n([ \t]*)<element/i)?.[1] ?? '';
  const elements = sections
    .map((s, i) => `${indent}<Element><Number>${i + 1}</Number><Type>0</Type><Text>${escapeXml(s.text)}</Text></Element>`)
    .join('\n');
  const replacement = elements ? `\n${elements}\n${inner.match(/\n([ \t]*)<\/content>/i)?.[1] ?? ''}` : '';
  return raw.slice(0, content.contentStart) + replacement + raw.slice(content.contentEnd);
}

// ── VideoPsalm JSON ──
function videoPsalmBase(name) {
  const vn = verseName(name || '', []);
  return { v: 'V', c: 'C', b: 'B', p: 'P', e: 'O', i: 'I' }[vn[0]] ?? (/tag/i.test(name || '') ? 'T' : /break/i.test(name || '') ? 'N' : 'V');
}
function videoPsalmDisplay(text) {
  return String(text ?? '')
    .replace(/<fNirmala UI>/gi, '')
    .replace(/<\/f>/gi, '')
    .replace(/\r\n?/g, '\n')
    .split(/<br\s*\/?>/gi)
    .map((line) => toSections({ sections: [{ name: '', body: line.replace(/\[\/\]/g, ' ').replace(/\[\|\]/g, '') }] })[0]?.text ?? '')
    .filter(Boolean)
    .join('\n');
}
function writeVideoPsalm(raw, sections) {
  const now = read(raw, 'videopsalm');
  if (now.length === sections.length && now.every((s, i) => s.text === sections[i].text && (s.name || '') === (sections[i].name || ''))) return raw;
  const data = parseLooseJson(raw);
  const song = videoPsalmSongs(data).find((s) => s.Text || s.Verses) ?? videoPsalmSongs(data)[0];
  if (!song) throw new Error('no VideoPsalm song');
  const oldVerses = Array.isArray(song.Verses) ? song.Verses : song.Verses ? [song.Verses] : [];
  const byText = new Map(); // displayed text → an old verse (its inline chords and formatting kept)
  for (const verse of oldVerses) {
    const shown = videoPsalmDisplay(verse?.Text);
    if (shown && !byText.has(shown)) byText.set(shown, verse);
  }
  const byKey = new Map(); // name + text → token (a repeated verse is written once and sung again in the sequence)
  const tokenCount = {};
  const used = new Set();
  const verses = [];
  const tokens = [];
  sections.forEach((s, i) => {
    const key = `${s.name ?? ''}\u0000${s.text}`;
    let token = byKey.get(key);
    if (!token) {
      const base = videoPsalmBase(s.name);
      const num = Number(String(s.name ?? '').match(/\d+/)?.[0]);
      let n = (tokenCount[base] ?? 0) + 1;
      if (num > n) n = num;
      token = num && n === num ? `${base}${num}` : n === 1 ? base : `${base}${n}`;
      while (used.has(token)) {
        n++;
        token = `${base}${n}`;
      }
      tokenCount[base] = n;
      used.add(token);
      byKey.set(key, token);
      const kept = byText.get(s.text);
      const verse = kept
        ? { ...kept }
        : { ...(oldVerses[i] ?? oldVerses[0] ?? {}), Text: s.text.split('\n').map(escapeWords).join('<br>') };
      verses.push({ token, verse });
    }
    tokens.push(token);
  });
  song.Verses = verses.map((v) => v.verse);
  song.Sequence = tokens.join(' ');
  return jsonLike(raw, data);
}

const WRITERS = {
  text: writeHtml,
  propresenter: writeProPresenter,
  openlyrics: writeOpenLyrics,
  opensong: writeOpenSong,
  chordpro: writeChordPro,
  songbeamer: writeSongBeamer,
  easyslides: writeEasySlides,
  quelea: writeQuelea,
  verseview: writeVerseView,
  mediashout: writeMediaShout,
  videopsalm: writeVideoPsalm,
};

/** The edited verses ([{ name, text }]) written into a song file; see above. */
export function rewriteSong(raw, sections, { filename }) {
  const format = detectFormat(filename, raw);
  const crlf = /\r\n/.test(raw) && !/(^|[^\r])\n/.test(raw); // Windows line ends, kept
  const written = WRITERS[format](crlf ? raw.replaceAll('\r\n', '\n') : raw, sections);
  const out = crlf ? written.replaceAll('\n', '\r\n') : written;
  const shown = toSections(readSong(out, { filename }));
  if (shown.length !== sections.length || shown.some((s, i) => s.text !== sections[i].text)) throw fail('failed', `the song cannot be written as ${format}`);
  return out;
}

const TITLE = /(<title(?:\s[^>]*)?>)([\s\S]*?)(<\/title>)/gi;
/** What a file's name has after the title (`Title (Authors)`, where a character no file name may have is `_`), or null when it is not named after it. */
function afterTitle(stem, title) {
  const [name, words] = [[...stem.normalize()], [...title.normalize()]];
  if (!words.every((c, i) => name[i] === '_' || fold(name[i] ?? '') === fold(c)) || /[\p{L}\p{N}]/u.test(name[words.length] ?? '')) return null;
  return name.slice(words.length).join('');
}
/**
 * A new title for a song file, and its name for it (`stem`: the name without its extension). A format that holds no
 * title is named by its file alone. A title in another language, and what the name has after the title, stay.
 */
export function retitleSong(raw, title, { stem, filename }) {
  const format = detectFormat(filename, raw);
  const was = readSong(raw, { filename }).title;
  if (was == null) return { raw, stem: title };
  let out;
  if (format === 'propresenter' && raw.trim().startsWith('{')) {
    const data = JSON.parse(raw);
    data.presentation.id.name = title;
    out = jsonLike(raw, data);
  } else if (format === 'chordpro') {
    const directive = /^(\s*\{\s*(?:title|t)\s*:\s*)([^}\r\n]*)(\s*\}\s*)$/im;
    const loose = /^(\s*(?:title|t)\s*:\s*)([^\r\n]*)$/im;
    if (directive.test(raw)) out = raw.replace(directive, (all, a, _, c) => a + title.replaceAll('}', '') + c);
    else if (loose.test(raw)) out = raw.replace(loose, (all, a) => a + title);
    else out = raw;
  } else if (format === 'songbeamer') {
    out = raw.replace(/^(\s*#?Title\s*=\s*).*$/im, (all, a) => a + title);
  } else if (format === 'easyslides') {
    out = raw.replace(/(<Title1(?:\s[^>]*)?>)([\s\S]*?)(<\/Title1>)/i, (all, a, _, c) => a + xml(title) + c);
    if (out === raw) out = raw.replace(/(<Title(?:\s[^>]*)?>)([\s\S]*?)(<\/Title>)/i, (all, a, _, c) => a + xml(title) + c);
  } else if (format === 'verseview') {
    out = raw.replace(/(<name(?:\s[^>]*)?>)([\s\S]*?)(<\/name>)/i, (all, a, _, c) => a + xml(title) + c);
  } else if (format === 'videopsalm') {
    const data = parseLooseJson(raw);
    const song = videoPsalmSongs(data).find((s) => s.Text || s.Verses) ?? videoPsalmSongs(data)[0];
    if (song) song.Text = title;
    out = jsonLike(raw, data);
  } else {
    const first = raw.matchAll(TITLE).next().value?.[2];
    if (first == null) throw fail('failed', 'the title cannot be written into the file');
    out = raw.replace(TITLE, (all, open, words, close) => (words === first ? open + xml(title) + close : all));
  }
  if (readSong(out, { filename }).title !== title) throw fail('failed', 'the title cannot be written into the file');
  return { raw: out, stem: title.replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '_') + (afterTitle(stem, was) ?? '') };
}

/** A file with no verses yet, for a song in one of these formats whose file is gone. */
export function emptySong(filename, title) {
  const name = filename.toLowerCase();
  if (name.endsWith('.sng')) return `#Title=${title}\nLangCount=1\n`;
  if (/\.(cho|crd|chopro|chordpro|chord|onsong)$/.test(name) || name.endsWith('.pro')) return `{title: ${title}}\n`;
  if (name.endsWith('.vpc')) return `${JSON.stringify({ Text: '', Songs: [{ Text: title, Verses: [], Sequence: '' }] }, null, 2)}\n`;
  if (name.endsWith('.ssc')) return `<MediaShout5_Document><Cues><Cue><Title>${xml(title)}</Title><Content></Content></Cue></Cues></MediaShout5_Document>\n`;
  if (/\.json$/i.test(filename)) return `${JSON.stringify({ presentation: { id: { name: title }, groups: [{ name: '', slides: [] }] } }, null, 2)}\n`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<song xmlns="http://openlyrics.info/namespace/2009/song" version="0.8">\n  <properties>\n    <titles>\n      <title>${xml(title)}</title>\n    </titles>\n  </properties>\n  <lyrics>\n  </lyrics>\n</song>\n`;
}
