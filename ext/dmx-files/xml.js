/**
 * xml.js — the bounded XML pull reader the GDTF importer scans with.
 *
 * Port of ext/dmx/engine/src/server/xmlread.{c,h}: the same events, the same
 * entity rules (five named entities, &#NN; and &#xNN; references, bare '&' and
 * unknown entities passed through), the same line counting and error texts,
 * and the same attribute lookup (first case-insensitive match; a value whose
 * decoded form does not fit the caller's cap reads as absent).
 *
 * Input is a "byte string": a latin1-decoded buffer, one JS char per byte, so
 * offsets and length caps are byte-based as in the C. Callers turn names back
 * into UTF-8 at the edge. cStrtol/cStrtoul emulate the C library calls the
 * reader and the importer make (C locale, glibc/macOS semantics).
 */

const C_SPACE = new Set([' ', '\t', '\n', '\v', '\f', '\r']);
const TAG_WS = new Set([' ', '\t', '\n', '\r']);
const LONG_MAX = 9223372036854775807n;
const LONG_MIN = -9223372036854775808n;
const ULONG_MAX = 18446744073709551615n;
const ERR_CAP = 95;   /* char err[96] in xmlread.h, NUL-terminated */

function digitValue(c) {
  if (c >= '0' && c <= '9') return c.charCodeAt(0) - 48;
  if (c >= 'a' && c <= 'f') return c.charCodeAt(0) - 87;
  if (c >= 'A' && c <= 'F') return c.charCodeAt(0) - 55;
  return 99;
}

/* strtol/strtoul core: optional blanks, sign, base-16 "0x" prefix, digits.
   Returns the magnitude (BigInt), the sign, and the index after the digits
   (equal to `pos` when nothing converted). */
function scanNumber(s, pos, base) {
  let p = pos;
  while (p < s.length && C_SPACE.has(s[p])) p++;
  let neg = false;
  if (s[p] === '+' || s[p] === '-') {
    neg = s[p] === '-';
    p++;
  }
  if (base === 16 && s[p] === '0' && (s[p + 1] === 'x' || s[p + 1] === 'X') && digitValue(s[p + 2] ?? '') < 16) {
    p += 2;
  }
  const start = p;
  let value = 0n;
  const b = BigInt(base);
  while (p < s.length && digitValue(s[p]) < base) {
    value = value * b + BigInt(digitValue(s[p]));
    p++;
  }
  if (p === start) return { value: 0n, neg, end: pos };
  return { value, neg, end: p };
}

/** strtol(s + pos, &end, base) on a byte string. Clamps to the long range. */
export function cStrtol(s, pos = 0, base = 10) {
  const r = scanNumber(s, pos, base);
  if (r.end === pos) return { value: 0n, end: pos };
  let v = r.neg ? -r.value : r.value;
  if (v > LONG_MAX) v = LONG_MAX;
  if (v < LONG_MIN) v = LONG_MIN;
  return { value: v, end: r.end };
}

/** strtoul(s + pos, &end, base): overflow gives ULONG_MAX, a leading '-'
    negates modulo 2^64, as glibc and macOS do. */
export function cStrtoul(s, pos = 0, base = 10) {
  const r = scanNumber(s, pos, base);
  if (r.end === pos) return { value: 0n, end: pos };
  let v = r.value;
  if (v > ULONG_MAX) v = ULONG_MAX;
  else if (r.neg) v = (ULONG_MAX + 1n - v) & ULONG_MAX;
  return { value: v, end: r.end };
}

/** Code point → its UTF-8 bytes as a byte string (u < 0x10000). */
function utf8Bytes(u) {
  if (u < 0x80) return String.fromCharCode(u);
  if (u < 0x800) {
    return String.fromCharCode(0xc0 | (u >> 6), 0x80 | (u & 0x3f));
  }
  return String.fromCharCode(0xe0 | (u >> 12), 0x80 | ((u >> 6) & 0x3f), 0x80 | (u & 0x3f));
}

const NAMED = { amp: 38, lt: 60, gt: 62, quot: 34, apos: 39 };

/** The code point an entity body ("amp", "#65", "#x41") stands for, or null.
    Bodies are 2..10 bytes; numeric references must be 0 < v < 0x10000. */
function entityValue(body) {
  if (body[0] === '#') {
    const hex = body[1] === 'x' || body[1] === 'X';
    const v = hex ? cStrtol(body, 2, 16).value : cStrtol(body, 1, 10).value;
    return v > 0n && v < 0x10000n ? Number(v) : null;
  }
  return Object.hasOwn(NAMED, body) ? NAMED[body] : null;
}

/** Entity-decode a raw value in full. Unknown or bare '&' passes through
    and the scan resumes at the next character ("AT&T" stays intact). */
export function decodeEntities(raw) {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    if (raw[i] !== '&') {
      const amp = raw.indexOf('&', i);
      const stop = amp < 0 ? raw.length : amp;
      out += raw.slice(i, stop);
      i = stop;
      continue;
    }
    const semi = raw.indexOf(';', i);
    const elen = semi >= 0 ? semi - i - 1 : 0;
    const u = semi >= 0 && elen >= 2 && elen <= 10 ? entityValue(raw.slice(i + 1, semi)) : null;
    if (u !== null) {
      out += utf8Bytes(u);
      i = semi + 1;
    } else {
      out += '&';
      i += 1;
    }
  }
  return out;
}

export function xmlOpen(doc) {
  return {
    doc,
    p: 0,
    end: doc.length,
    tag: '',
    attrsS: 0,
    attrsE: 0,
    selfClosed: false,
    textS: 0,
    textE: 0,
    line: 1,
    err: '',
    pendingEnd: false,
  };
}

function xmlFail(r, msg) {
  r.err = `${msg} (line ${r.line})`.slice(0, ERR_CAP);
  return 'error';
}

function countLines(r, from, to) {
  for (let i = from; i <= to; i++) if (r.doc[i] === '\n') r.line++;
}

function textEvent(r) {
  const start = r.p;
  let p = start;
  while (p < r.end && r.doc[p] !== '<') {
    if (r.doc[p] === '\n') r.line++;
    p++;
  }
  r.textS = start;
  r.textE = p;
  r.p = p;
  return 'text';
}

/** `<!…` after the '!': CDATA yields text, comments and DOCTYPEs are skipped.
    Returns an event, or null when the caller should keep scanning. */
function bangEvent(r) {
  r.p++;
  if (r.end - r.p >= 7 && r.doc.startsWith('[CDATA[', r.p)) {
    r.p += 7;
    r.textS = r.p;
    const e = r.doc.indexOf(']]>', r.p);
    if (e < 0) return xmlFail(r, 'unterminated CDATA');
    r.textE = e;
    r.p = e + 3;
    return 'text';
  }
  /* comments may contain '>', so the "-->" terminator wins over the first '>';
     the C reader steps one past the '-' it matched, leaving "->" as text */
  const e = r.doc.indexOf('-->', r.p);
  const gt = r.doc.indexOf('>', r.p);
  if (e >= 0) {
    countLines(r, r.p, e);
    r.p = e + 1;
  } else if (gt >= 0) {
    countLines(r, r.p, gt);
    r.p = gt + 1;
  } else {
    return xmlFail(r, 'unterminated comment/decl');
  }
  return null;
}

function endTagEvent(r) {
  r.p++;
  const ns = r.p;
  let p = r.p;
  while (p < r.end && r.doc[p] !== '>') p++;
  if (p >= r.end) return xmlFail(r, 'unterminated end tag');
  let ne = p;
  while (ne > ns && TAG_WS.has(r.doc[ne - 1])) ne--;
  r.tag = r.doc.slice(ns, ne);
  r.p = p + 1;
  return 'end';
}

function isSelfClose(r, p) {
  return r.doc[p] === '/' && p + 1 < r.end && r.doc[p + 1] === '>';
}

function startTagEvent(r) {
  const doc = r.doc;
  const ns = r.p;
  let p = r.p;
  while (p < r.end && doc[p] !== '>' && !isSelfClose(r, p) && !TAG_WS.has(doc[p])) p++;
  if (p >= r.end) return xmlFail(r, 'unterminated start tag');
  r.tag = doc.slice(ns, p);
  r.attrsS = p;
  while (p < r.end && doc[p] !== '>' && !isSelfClose(r, p)) {
    if (doc[p] === '"' || doc[p] === "'") {
      const q = doc[p];
      p++;
      while (p < r.end && doc[p] !== q) {
        if (doc[p] === '\n') r.line++;
        p++;
      }
      if (p >= r.end) return xmlFail(r, 'unterminated attribute');
    }
    if (doc[p] === '\n') r.line++;
    p++;
  }
  if (p >= r.end) return xmlFail(r, 'unterminated start tag');
  const closed = doc[p] === '/';
  r.attrsE = p;
  r.selfClosed = closed;
  if (closed) r.pendingEnd = true;
  r.p = p + (closed ? 2 : 1);
  return 'start';
}

/** Next event: 'start' | 'end' | 'text' | 'error' | 'eof'. Self-closing starts
    owe an 'end' on the next call. */
export function xmlNext(r) {
  r.selfClosed = false;
  if (r.pendingEnd) {
    r.pendingEnd = false;
    return 'end';
  }
  for (;;) {
    if (r.p >= r.end) return 'eof';
    if (r.doc[r.p] !== '<') return textEvent(r);
    r.p++;
    if (r.p >= r.end) return xmlFail(r, 'truncated tag');
    const c = r.doc[r.p];
    if (c === '!') {
      const ev = bangEvent(r);
      if (ev) return ev;
      continue;
    }
    if (c === '?') {
      r.p++;
      const e = r.doc.indexOf('?>', r.p);
      if (e < 0) return xmlFail(r, 'unterminated declaration');
      countLines(r, r.p, e);
      r.p = e + 1;
      continue;
    }
    if (c === '/') return endTagEvent(r);
    return startTagEvent(r);
  }
}

/** The current START tag's attribute, entity-decoded. The first case-insensitive
    match decides; null when absent or when the decoded value would not fit `cap`
    (the C returns 0 there, and callers treat that as absent). A NUL byte ends the
    value, as the C callers' strlen() does. */
export function xmlAttr(r, name, cap) {
  const doc = r.doc;
  const end = r.attrsE;
  let p = r.attrsS;
  while (p < end) {
    while (p < end && TAG_WS.has(doc[p])) p++;
    if (p >= end) break;
    const ns = p;
    while (p < end && doc[p] !== '=' && !TAG_WS.has(doc[p])) p++;
    if (p >= end) break;
    const hit = p - ns === name.length && asciiLower(doc.slice(ns, p)) === asciiLower(name);
    while (p < end && (doc[p] === ' ' || doc[p] === '\t')) p++;
    if (p >= end || doc[p] !== '=') continue;
    p++;
    while (p < end && (doc[p] === ' ' || doc[p] === '\t')) p++;
    if (p >= end || (doc[p] !== '"' && doc[p] !== "'")) continue;
    const q = doc[p++];
    const vs = p;
    while (p < end && doc[p] !== q) p++;
    const ve = p;
    if (p < end) p++;
    if (hit) {
      const value = decodeEntities(doc.slice(vs, ve));
      if (value.length > cap - 2) return null;
      return value.split('\0')[0];
    }
  }
  return null;
}

/** The current TEXT event, entity-decoded; null when it would not fit `cap`. */
export function xmlTextCopy(r, cap = 64) {
  const value = decodeEntities(r.doc.slice(r.textS, r.textE));
  return value.length > cap - 2 ? null : value;
}

/** Skip to the matching END of the current START (nested same-name tags count). */
export function xmlSkipElement(r) {
  let depth = 0;
  for (;;) {
    const ev = xmlNext(r);
    if (ev === 'eof' || ev === 'error') return;
    if (ev !== 'start' && ev !== 'end') continue;
    depth += ev === 'start' ? 1 : -1;
    if (depth <= 0) return;
  }
}

/** ASCII-only lower-casing (the C locale's tolower). */
export function asciiLower(s) {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}
