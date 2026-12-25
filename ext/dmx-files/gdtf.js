/**
 * gdtf.js — GDTF fixture-type import, as a pure function over a .gdtf package.
 *
 *   importGdtf(bytes, existing, { mediaUrl, mode }) → the records the import
 *   creates, the artwork files to store, and the warnings. No I/O, no show
 *   object; the caller stores the media and writes the records.
 *
 * Maps to the C original, which is removed from the native engine:
 *   · ext/dmx/engine/src/server/gdtf_import.{c,h}  the importer: one streaming
 *     pass over description.xml; AttributeDefinitions → feature-group map; each
 *     DMXMode → one fixture type; channel-type aliasing (reusing existing types
 *     by name); 8/16-bit resolution from Offset; RGB split; wheel ChannelSets →
 *     gobo slots; unknown-attribute fallback; warnings.
 *   · ext/dmx/engine/src/server/gdtf_media.{c,h} + media.{c,h}  artwork (the
 *     thumbnail, wheel slot images) and the file-name sanitizers.
 *   · ext/dmx/engine/src/dmx_show.c + dmx_show_internal.h  the create/lookup
 *     calls the importer makes, with their caps and name storage (63 bytes)
 *     and their next-free-id allocation, so the ids match the C.
 *   · ext/dmx/engine/host/commands.c q_import  the media prefix
 *     "<manufacturer>-<fixture>" (sanitized), the artwork attachment to each
 *     created fixture type, and which records get published.
 *   · ext/dmx/engine/host/records.c rec_publish_object  the record shapes.
 *
 * Strings inside the import are byte strings (latin1, one char per byte) so
 * caps and offsets are byte-based as in the C; text is UTF-8 at the edges.
 *
 * Deliberate departures from the C, each one a bug there (see the notes at the
 * sites): artwork URLs are not cut to the show's 95-byte image cap; every new
 * fixture type gets its artwork (the C stops after 16); a self-closing <Wheel/>
 * owns no slots (the C gave it the next wheel's); a slot's Name is matched as
 * a whole attribute (the C also matched the tail of MediaFileName).
 */
import { Buffer } from 'node:buffer';
import { asciiLower, cStrtol, cStrtoul, xmlAttr, xmlNext, xmlOpen } from './xml.js';
import { readZipEntry, toBuffer } from './zip.js';

const DEFAULT_MEDIA_URL = '/files/dmx/media/';

/* caps of the show model (dmx_show_internal.h) and of the importer (gdtf_import.c) */
const CAP = Object.freeze({ families: 32, chtypes: 256, ftypes: 128, ftChannels: 128, ftGobos: 32 });
const NAME_MAX = 63;            /* char name[64]: 63 bytes survive storage */
const WARN_MAX = 8;
const WARN_BYTES = 127;         /* char warnings[][128] */
const MAX_OFFS = 32;
const MAX_FUNCS = 8;
const MAX_SETS = 32;
const MAX_ATTRMAP = 256;
const MAX_GRP = 64;
const MAX_STAGED_SLOTS = 128;
const MAX_STAGED_GOBOS = 32;
const DMX_MAX_CHANNEL = 512;
const RES_8 = '8bit';
const RES_16 = '16bit';
const NONE = 0;

/* artwork (gdtf_media.c, media.c) */
const MEDIA_MAX_BYTES = 2 * 1024 * 1024;
const MEDIA_NAME_MAX = 96;
const MEDIA_EXTS = ['.png', '.svg', '.jpg', '.jpeg', '.gif', '.webp'];
const THUMB_EXTS = ['.png', '.svg', '.jpg'];
const GDTF_MAX_WHEELS = 8;
const GDTF_MAX_SLOTS = 32;
const ENTITIES = [['amp;', '&'], ['lt;', '<'], ['gt;', '>'], ['quot;', '"'], ["apos;", "'"]];

/* GDTF attribute → channel type. Matched on the slugged name, in order: the
   ChannelFunction's sub-Attribute, its Name, then the LogicalChannel Attribute.
   Anything unmatched falls back to a feature-group family (see mapAttr). */
const ALIASES = new Map([
  ['dimmer', { family: 'Dimmers', ct: 'intensity', blend: 'htp', reactGm: true }],
  ['intensitymaster', { family: 'Dimmers', ct: 'intensity', blend: 'htp', reactGm: true }],
  ['virtualdimmer', { family: 'Dimmers', ct: 'intensity', blend: 'htp', reactGm: true }],
  ['brightness', { family: 'Dimmers', ct: 'intensity', blend: 'htp', reactGm: true }],
  ['coloradd_r', { family: 'Color', ct: 'red', blend: 'ltp', reactGm: false }],
  ['red', { family: 'Color', ct: 'red', blend: 'ltp', reactGm: false }],
  ['coloradd_g', { family: 'Color', ct: 'green', blend: 'ltp', reactGm: false }],
  ['green', { family: 'Color', ct: 'green', blend: 'ltp', reactGm: false }],
  ['coloradd_b', { family: 'Color', ct: 'blue', blend: 'ltp', reactGm: false }],
  ['blue', { family: 'Color', ct: 'blue', blend: 'ltp', reactGm: false }],
  ['coloradd_c', { family: 'Color', ct: 'cyan', blend: 'ltp', reactGm: false }],
  ['cyan', { family: 'Color', ct: 'cyan', blend: 'ltp', reactGm: false }],
  ['coloradd_m', { family: 'Color', ct: 'magenta', blend: 'ltp', reactGm: false }],
  ['magenta', { family: 'Color', ct: 'magenta', blend: 'ltp', reactGm: false }],
  ['coloradd_y', { family: 'Color', ct: 'yellow', blend: 'ltp', reactGm: false }],
  ['yellow', { family: 'Color', ct: 'yellow', blend: 'ltp', reactGm: false }],
  ['coloradd_amber', { family: 'Color', ct: 'amber', blend: 'ltp', reactGm: false }],
  ['amber', { family: 'Color', ct: 'amber', blend: 'ltp', reactGm: false }],
  ['coloradd_lime', { family: 'Color', ct: 'lime', blend: 'ltp', reactGm: false }],
  ['lime', { family: 'Color', ct: 'lime', blend: 'ltp', reactGm: false }],
  ['coloradd_uv', { family: 'Color', ct: 'uv', blend: 'ltp', reactGm: false }],
  ['uv', { family: 'Color', ct: 'uv', blend: 'ltp', reactGm: false }],
  ['coloradd_w', { family: 'Color', ct: 'white', blend: 'ltp', reactGm: false }],
  ['coloradd_white', { family: 'Color', ct: 'white', blend: 'ltp', reactGm: false }],
  ['white', { family: 'Color', ct: 'white', blend: 'ltp', reactGm: false }],
  ['cto', { family: 'Color', ct: 'cto', blend: 'ltp', reactGm: false }],
  ['colortemp_cto', { family: 'Color', ct: 'cto', blend: 'ltp', reactGm: false }],
  ['ctc', { family: 'Color', ct: 'ctc', blend: 'ltp', reactGm: false }],
  ['colortemp_ctc', { family: 'Color', ct: 'ctc', blend: 'ltp', reactGm: false }],
  ['pan', { family: 'Position', ct: 'pan', blend: 'ltp', reactGm: false }],
  ['tilt', { family: 'Position', ct: 'tilt', blend: 'ltp', reactGm: false }],
  ['zoom', { family: 'Beams', ct: 'zoom', blend: 'ltp', reactGm: false }],
  ['focus', { family: 'Beams', ct: 'focus', blend: 'ltp', reactGm: false }],
  ['iris', { family: 'Beams', ct: 'iris', blend: 'ltp', reactGm: false }],
  ['strobe', { family: 'Beams', ct: 'strobe', blend: 'ltp', reactGm: false }],
  ['shutterstrobe', { family: 'Beams', ct: 'strobe', blend: 'ltp', reactGm: false }],
  ['shutter1strobe', { family: 'Beams', ct: 'strobe', blend: 'ltp', reactGm: false }],
  ['shutterstrobe1', { family: 'Beams', ct: 'strobe', blend: 'ltp', reactGm: false }],
  ['shutter', { family: 'Beams', ct: 'shutter', blend: 'ltp', reactGm: false }],
  ['shutter1', { family: 'Beams', ct: 'shutter', blend: 'ltp', reactGm: false }],
  ['prism1', { family: 'Beams', ct: 'prism1', blend: 'ltp', reactGm: false }],
  ['prismfront1', { family: 'Beams', ct: 'prism1', blend: 'ltp', reactGm: false }],
  ['prism2', { family: 'Beams', ct: 'prism2', blend: 'ltp', reactGm: false }],
  ['shaper', { family: 'Beams', ct: 'shaper', blend: 'ltp', reactGm: false }],
  ['framing', { family: 'Beams', ct: 'shaper', blend: 'ltp', reactGm: false }],
  ['gobo1', { family: 'Gobos', ct: 'gobo1', blend: 'ltp', reactGm: false }],
  ['gobo1posonwheel', { family: 'Gobos', ct: 'gobo1', blend: 'ltp', reactGm: false }],
  ['gobo2', { family: 'Gobos', ct: 'gobo2', blend: 'ltp', reactGm: false }],
  ['gobo2posonwheel', { family: 'Gobos', ct: 'gobo2', blend: 'ltp', reactGm: false }],
  ['gobo3', { family: 'Gobos', ct: 'gobo3', blend: 'ltp', reactGm: false }],
  ['gobo4', { family: 'Gobos', ct: 'gobo4', blend: 'ltp', reactGm: false }],
]);

/* ── byte-string helpers ───────────────────────────────────────────── */

/** A JS string as its UTF-8 bytes, one char per byte. */
function fromUtf8(text) {
  return Buffer.from(String(text ?? ''), 'utf8').toString('latin1');
}

/** A byte string decoded back to JS text. */
function toUtf8(bytes) {
  return Buffer.from(bytes, 'latin1').toString('utf8');
}

/** The first `n` bytes (s_copy into a buffer of n + 1). */
function clip(bytes, n) {
  return bytes.length > n ? bytes.slice(0, n) : bytes;
}

function asciiEqCI(a, b) {
  return a.length === b.length && asciiLower(a) === asciiLower(b);
}

function tagIs(tag, lit) {
  return asciiEqCI(tag, lit);
}

function isAlnum(c) {
  return /^[A-Za-z0-9]$/.test(c);
}

/** Lower-cased; runs of non-alphanumerics collapse to one '_' (63 chars max). */
function slugify(input) {
  let out = '';
  for (let i = 0; i < input.length && out.length < 63; i++) {
    const c = input[i];
    if (isAlnum(c)) out += asciiLower(c);
    else if (out.length && out[out.length - 1] !== '_') out += '_';
  }
  while (out.length && out[out.length - 1] === '_') out = out.slice(0, -1);
  return out;
}

function goboish(slug) {
  return slug.startsWith('gobo');
}

function invalid(message) {
  const err = new Error(message);
  err.code = 'invalid';
  return err;
}

/* ── show model: the objects the import creates, with the C's caps ─── */

function seedList(map, make) {
  const list = [];
  for (const [key, rec] of map ?? []) list.push({ ...make(Number(key), rec ?? {}), fresh: false });
  return list;
}

/** The show's current records, as the C model holds them (names cut to 63 bytes). */
function newModel(existing) {
  return {
    families: seedList(existing.families, (id, rec) => ({ id, name: clip(fromUtf8(rec.name), NAME_MAX) })),
    chtypes: seedList(existing.channelTypes, (id, rec) => ({ id, name: clip(fromUtf8(rec.name), NAME_MAX) })),
    ftypes: seedList(existing.fixtureTypes, (id) => ({ id })),
  };
}

/** The smallest id ≥ 1 not in use (next_free_id). */
function nextFreeId(list) {
  const used = new Set(list.map((x) => x.id));
  let id = 1;
  while (used.has(id)) id++;
  return id;
}

function addFamily(model, name, blend, reactGm) {
  if (model.families.length >= CAP.families) return NONE;
  const id = nextFreeId(model.families);
  model.families.push({ id, name: clip(name, NAME_MAX), blend, reactGm: Boolean(reactGm), fresh: true });
  return id;
}

function addChannelType(model, { family, name, blend, reactGm }) {
  if (!model.families.some((f) => f.id === family)) return NONE;
  if (model.chtypes.length >= CAP.chtypes) return NONE;
  const id = nextFreeId(model.chtypes);
  model.chtypes.push({ id, family, name: clip(name, NAME_MAX), blend, reactGm: Boolean(reactGm), defaultValue: 0, fresh: true });
  return id;
}

function addFixtureType(model, name) {
  if (model.ftypes.length >= CAP.ftypes) return null;
  const ft = { id: nextFreeId(model.ftypes), name: clip(name, NAME_MAX), image: '', gobos: [], channels: [], fresh: true };
  model.ftypes.push(ft);
  return ft;
}

function addChannel(model, ft, { ct, chan, res, def }) {
  if (ft.channels.length >= CAP.ftChannels) return false;
  if (!model.chtypes.some((c) => c.id === ct)) return false;
  if (chan < 1 || chan > DMX_MAX_CHANNEL) return false;
  ft.channels.push({ channelType: ct, subId: 0, dmxChannel: chan, res, invert: false, defaultValue: def });
  return true;
}

function addGobo(ft, name, image) {
  if (ft.gobos.length >= CAP.ftGobos) return false;
  ft.gobos.push({ name: clip(name, NAME_MAX), image });
  return true;
}

/** Resolve (family, channel type) by name, the way resolve_ct does: an existing
    channel type of the same name is reused as-is; otherwise the family is
    reused or created, then the channel type is created. NONE when a cap stops it. */
function resolveCt(st, family, ct, blend, reactGm) {
  const m = st.model;
  const existing = m.chtypes.find((c) => c.name !== '' && asciiEqCI(c.name, ct));
  if (existing) return existing.id;
  let famId = m.families.find((f) => asciiEqCI(f.name, family))?.id ?? NONE;
  if (famId === NONE) {
    famId = addFamily(m, family, blend, reactGm);
    if (famId === NONE) return NONE;
  }
  return addChannelType(m, { family: famId, name: ct, blend, reactGm });
}

/* ── parse state ───────────────────────────────────────────────────── */

function newChannel() {
  return { offs: [], brk: 1n, attribute: '', defV: 0, defN: 0, funcs: [] };
}

function newFunc() {
  return { name: '', attr: '', defV: 0, defN: 0, hasDef: false, sets: [] };
}

function newState(model, want, multiMode) {
  return {
    model,
    want,
    multiMode,
    warnings: [],
    manufacturer: '',
    fixture: '',
    grpmap: [],
    amap: [],
    modeName: '',
    importing: false,
    ftName: '',
    ch: newChannel(),
    inChannel: false,
    slots: [],
    gobos: [],
  };
}

/** imp_warn: at most 8 warnings, each cut to 127 bytes. */
function warn(st, text) {
  if (st.warnings.length >= WARN_MAX) return;
  st.warnings.push(clip(text, WARN_BYTES));
}

/** Parse a DMXValue "v/n": byte count optional (default 1, 1..4 accepted), a
    trailing 's' is ignored. v keeps the low 32 bits, as the C's unsigned does. */
function parseDmxValue(s) {
  const u = cStrtoul(s, 0, 10);
  if (u.end === 0) return null;
  let n = 1;
  if (s[u.end] === '/') {
    const nn = cStrtol(s, u.end + 1, 10).value;
    if (nn >= 1n && nn <= 4n) n = Number(nn);
  }
  return { v: Number(u.value & 0xffffffffn), n };
}

/** A DMXValue normalized to 0..1 (the ratio of its own byte width), as a float. */
function normValue(v, n) {
  const k = n < 1 || n > 4 ? 1 : n;
  const full = 2 ** (8 * k) - 1;
  const f = Math.min(1, Math.max(0, v / full));
  return Math.fround(f);
}

/** The Offset list "1,2,3". rc: 0 ok, -1 empty or "None" (virtual), -2 malformed.
    Tokens are cut at 23 bytes; values outside 1..512 are malformed. The offsets
    read before a bad token are kept, as the C does. */
function parseOffsets(s) {
  const offs = [];
  let p = 0;
  while (p < s.length) {
    while (s[p] === ' ' || s[p] === '\t') p++;
    let tok = '';
    while (p < s.length && s[p] !== ',' && tok.length < 23) tok += s[p++];
    if (s[p] === ',') p++;
    if (tok === '') continue;
    const t = cStrtol(tok, 0, 10);
    if (t.end === 0 || t.end !== tok.length) {
      return { rc: asciiLower(tok) === 'none' ? -1 : -2, offs };
    }
    if (t.value < 1n || t.value > 512n) return { rc: -2, offs };
    if (offs.length < MAX_OFFS) offs.push(Number(t.value));
  }
  return { rc: offs.length ? 0 : -1, offs };
}

/** The channel type a function resolves to: alias table first, then the
    feature-group family and the slugged channel attribute. */
function mapAttr(st, name, fallback, grpPretty) {
  const alias = ALIASES.get(slugify(name));
  if (alias) return resolveCt(st, alias.family, alias.ct, alias.blend, alias.reactGm);
  const ct = slugify(fallback || name) || 'aux';
  return resolveCt(st, grpPretty || 'Beams', ct, 'ltp', false);
}

/** The feature-group family of an attribute ("" when unknown; the first entry wins). */
function amapFamily(st, name) {
  const hit = st.amap.find((a) => asciiEqCI(a.attr, name));
  return hit ? hit.family : '';
}

function stageSlot(st, slot) {
  if (slot.ct === NONE || st.slots.length >= MAX_STAGED_SLOTS) return;
  st.slots.push(slot);
}

/** The named ChannelSets of a gobo function become gobo slots (deduped, case-blind). */
function stageSets(st, fn) {
  for (const set of fn.sets) {
    if (st.gobos.length >= MAX_STAGED_GOBOS) return;
    if (st.gobos.some((g) => asciiEqCI(g, set))) continue;
    st.gobos.push(clip(set, NAME_MAX));
  }
}

function stageFunction(st, ch, fn, chan, res, key, famPretty) {
  const ct = mapAttr(st, key, ch.attribute, famPretty);
  const useFn = fn.hasDef;
  const def = normValue(useFn ? fn.defV : ch.defV, useFn ? fn.defN : ch.defN);
  stageSlot(st, { ct, chan, res, def });
  if (goboish(slugify(key)) && fn.sets.length) stageSets(st, fn);
}

function skipReason(st, ch) {
  if (ch.brk > 1n) return `mode ${st.modeName}: '${ch.attribute}' on break ${ch.brk} skipped (break 1 only)`;
  if (!ch.attribute) return `mode ${st.modeName}: DMXChannel without Attribute skipped`;
  if (ch.offs.length === 0) return `mode ${st.modeName}: virtual channel '${ch.attribute}' skipped`;
  return null;
}

/** One DMXChannel → staged slots. N functions over exactly N addresses are
    per-byte components (RGB/RGBW); otherwise the whole channel is one value:
    one address → 8-bit, two or more → 16-bit at the first address. */
function stageChannel(st, ch) {
  const famPretty = amapFamily(st, ch.attribute);
  const perByte = ch.funcs.length >= 2 && ch.funcs.length === ch.offs.length;
  if (!perByte) {
    const fn = ch.funcs[0] ?? newFunc();
    const res = ch.offs.length >= 2 ? RES_16 : RES_8;
    stageFunction(st, ch, fn, ch.offs[0], res, fn.attr || ch.attribute, famPretty);
    return;
  }
  for (let i = 0; i < ch.funcs.length && i < ch.offs.length; i++) {
    const fn = ch.funcs[i];
    const key = fn.attr || fn.name || ch.attribute;
    stageFunction(st, ch, fn, ch.offs[i], RES_8, key, famPretty);
  }
}

function emitChannel(st) {
  const ch = st.ch;
  st.ch = newChannel();
  st.inChannel = false;
  if (!st.importing) return;
  const skip = skipReason(st, ch);
  if (skip) warn(st, skip);
  else stageChannel(st, ch);
}

/** Create the fixture type from the staged slots: channels in DMX address order (a
    stable sort), then the gobos. Nothing is cleared when the cap refuses the type. */
function flushFixtureType(st) {
  const slots = [...st.slots].sort((a, b) => a.chan - b.chan);
  const ft = addFixtureType(st.model, st.ftName);
  if (!ft) return;
  for (const slot of slots) addChannel(st.model, ft, slot);
  for (const name of st.gobos) addGobo(ft, name, '');
  st.slots = [];
  st.gobos = [];
}

/* ── XML events ────────────────────────────────────────────────────── */

function onFixtureType(st, r) {
  const mfr = xmlAttr(r, 'Manufacturer', 128);
  if (mfr !== null) st.manufacturer = clip(mfr, 95);
  const name = xmlAttr(r, 'Name', 128);
  if (name !== null) st.fixture = clip(name, 95);
}

function onFeatureGroup(st, r) {
  const name0 = xmlAttr(r, 'Name', 128);
  const name = name0 === null ? '' : clip(name0, NAME_MAX);
  const pretty0 = xmlAttr(r, 'Pretty', 128);
  const pretty = pretty0 === null ? '' : clip(pretty0, NAME_MAX);
  if (name && st.grpmap.length < MAX_GRP) st.grpmap.push({ name, pretty: pretty || name });
}

/** Attribute → family: "Group.Feature" maps through the group's pretty name. */
function onAttribute(st, r) {
  const name0 = xmlAttr(r, 'Name', 128);
  const name = name0 === null ? '' : clip(name0, NAME_MAX);
  const feat0 = xmlAttr(r, 'Feature', 128);
  const feat = feat0 === null ? '' : clip(feat0, 95);
  if (!name || st.amap.length >= MAX_ATTRMAP) return;
  let family = '';
  const dot = feat.indexOf('.');
  const groupLen = dot >= 0 ? dot : feat.length;
  if (groupLen > 0 && groupLen < 64) {
    const group = feat.slice(0, groupLen);
    const hit = st.grpmap.find((g) => asciiEqCI(g.name, group));
    if (hit) family = hit.pretty;
  }
  st.amap.push({ attr: name, family });
}

function onDmxMode(st, r) {
  const name = xmlAttr(r, 'Name', 128);
  st.modeName = name === null ? '' : clip(name, NAME_MAX);
  st.importing = !st.want || asciiEqCI(st.want, st.modeName);
  if (!st.importing) return;
  /* "Manufacturer Fixture", plus " Mode" when the file has several modes or one was picked */
  const withMode = st.multiMode || st.want !== '';
  const sep = st.manufacturer && st.fixture ? ' ' : '';
  const modeSuffix = withMode ? ` ${st.modeName}` : '';
  st.ftName = clip(`${st.manufacturer}${sep}${st.fixture}${modeSuffix}`, 95);
  st.slots = [];
  st.gobos = [];
}

function onDmxChannel(st, r) {
  st.ch = newChannel();
  st.inChannel = true;
  const brk = xmlAttr(r, 'DMXBreak', 128);
  if (brk !== null) {
    const b = cStrtol(brk, 0, 10).value;
    if (b >= 1n) st.ch.brk = b;
  }
  const offset = xmlAttr(r, 'Offset', 128);
  if (offset !== null) {
    const parsed = parseOffsets(offset);
    st.ch.offs = parsed.offs;
    if (parsed.rc === -2) warn(st, `mode ${st.modeName}: bad Offset '${offset}'`);
  }
  const dflt = xmlAttr(r, 'Default', 128);
  const dv = dflt === null ? null : parseDmxValue(dflt);
  if (dv) {
    st.ch.defV = dv.v;
    st.ch.defN = dv.n;
  }
}

function onLogicalChannel(st, r) {
  const attr = xmlAttr(r, 'Attribute', 128);
  if (attr !== null) st.ch.attribute = clip(attr, NAME_MAX);
}

function onChannelFunction(st, r) {
  if (st.ch.funcs.length >= MAX_FUNCS) return;
  const fn = newFunc();
  st.ch.funcs.push(fn);
  const name = xmlAttr(r, 'Name', 128);
  if (name !== null) fn.name = clip(name, NAME_MAX);
  const attr = xmlAttr(r, 'Attribute', 128);
  if (attr !== null) fn.attr = clip(attr, NAME_MAX);
  const dflt = xmlAttr(r, 'Default', 128);
  const dv = dflt === null ? null : parseDmxValue(dflt);
  if (dv) {
    fn.hasDef = true;
    fn.defV = dv.v;
    fn.defN = dv.n;
  }
}

/** A named ChannelSet belongs to the most recent ChannelFunction. */
function onChannelSet(st, r) {
  const fn = st.ch.funcs[st.ch.funcs.length - 1];
  if (fn.sets.length >= MAX_SETS) return;
  const name = xmlAttr(r, 'Name', 128);
  if (name) fn.sets.push(clip(name, NAME_MAX));
}

function onStart(st, r) {
  const tag = r.tag;
  if (tagIs(tag, 'FixtureType')) return onFixtureType(st, r);
  if (tagIs(tag, 'FeatureGroup')) return onFeatureGroup(st, r);
  if (tagIs(tag, 'Attribute')) return onAttribute(st, r);
  if (tagIs(tag, 'DMXMode')) return onDmxMode(st, r);
  if (!st.importing) return undefined;
  if (tagIs(tag, 'DMXChannel')) return onDmxChannel(st, r);
  if (!st.inChannel) return undefined;
  if (tagIs(tag, 'LogicalChannel')) return onLogicalChannel(st, r);
  if (tagIs(tag, 'ChannelFunction')) return onChannelFunction(st, r);
  if (tagIs(tag, 'ChannelSet') && st.ch.funcs.length > 0) return onChannelSet(st, r);
  return undefined;
}

function onEnd(st, r) {
  if (tagIs(r.tag, 'DMXChannel')) {
    if (st.inChannel) emitChannel(st);
    return;
  }
  if (tagIs(r.tag, 'DMXMode')) {
    if (st.importing) {
      if (st.slots.length === 0) warn(st, `mode ${st.modeName} produced no channels`);
      else flushFixtureType(st);
    }
    st.importing = false;
  }
}

/** Walk description.xml. Returns null, or the parse error text. */
function parseDescription(st, doc) {
  const r = xmlOpen(doc);
  for (;;) {
    const ev = xmlNext(r);
    if (ev === 'eof') return null;
    if (ev === 'error') return `description.xml: ${r.err}`;
    if (ev === 'start') onStart(st, r);
    else if (ev === 'end') onEnd(st, r);
  }
}

/** The number of "<DMXMode " openers (case-blind, with the space) — more than one means multi-mode naming. */
function countModes(doc) {
  let n = 0;
  for (let i = 0; i + 9 <= doc.length; i++) {
    if (doc[i] === '<' && asciiEqCI(doc.slice(i + 1, i + 9), 'dmxmode ')) n++;
  }
  return n;
}

/* ── artwork: gdtf_media.c + media.c ───────────────────────────────── */

function isIdentChar(c) {
  return /^[A-Za-z0-9._-]$/.test(c);
}

/** Strip directories, keep [A-Za-z0-9._-] (others become '_'), collapse
    repeated '_', drop leading '.' and '_'. Null when nothing survives. */
function sanitizeCore(input, cap) {
  const s = input.split('\0')[0];
  let base = 0;
  for (let i = 0; i < s.length; i++) if (s[i] === '/' || s[i] === '\\') base = i + 1;
  let out = '';
  let prevUs = false;
  for (let i = base; i < s.length && out.length < cap - 1; i++) {
    const c = isIdentChar(s[i]) ? s[i] : '_';
    if (c === '_' && prevUs) continue;
    prevUs = c === '_';
    out += c;
  }
  let off = 0;
  while (off < out.length && (out[off] === '.' || out[off] === '_')) off++;
  out = out.slice(off);
  return out.length > 0 ? out : null;
}

/** media_sanitize_prefix: a sanitized name prefix (null when empty). */
export function mediaSanitizePrefix(input, cap = 64) {
  return sanitizeCore(input, cap);
}

function hasMediaExt(name) {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return false;
  return MEDIA_EXTS.includes(asciiLower(name.slice(dot)));
}

/** media_sanitize: a safe image file name (null when refused). */
export function mediaSanitize(name) {
  const s = sanitizeCore(name, 160);
  if (s === null || s.length > MEDIA_NAME_MAX) return null;
  return hasMediaExt(s) ? s : null;
}

/** The media prefix the host derives: "<manufacturer>-<fixture>", sanitized, else "gdtf". */
function mediaPrefix(manufacturer, fixture) {
  return sanitizeCore(`${manufacturer}-${fixture}`, 96) ?? 'gdtf';
}

/** Decode a tag's attribute value with the media scanner's entity set (no numeric
    references; an unknown '&' passes through). Output is cut to cap - 1 bytes. */
function decodeMedia(raw, cap) {
  const s = raw.split('\0')[0];
  let out = '';
  for (let i = 0; i < s.length && out.length < cap - 1; i++) {
    if (s[i] !== '&') {
      out += s[i];
      continue;
    }
    const hit = ENTITIES.find(([ent]) => s.startsWith(ent, i + 1));
    if (hit) {
      out += hit[1];
      i += hit[0].length;
    } else {
      out += '&';
    }
  }
  return out;
}

function isSpaceByte(c) {
  return c === ' ' || c === '\t' || c === '\n' || c === '\r';
}

/** The value of attribute `attr` in the tag text [start, end), or null. Matches the
    name case-blind, and only where it starts an attribute (after white space).
    The C matched any `attr="` substring, which read the tail of MediaFileName as Name. */
function tagAttr(doc, start, end, attr, cap) {
  const pat = `${attr}="`;
  const lpat = asciiLower(pat);
  for (let p = start + 1; p + pat.length <= end; p++) {
    if (!isSpaceByte(doc[p - 1]) || asciiLower(doc.slice(p, p + pat.length)) !== lpat) continue;
    const vs = p + pat.length;
    let ve = vs;
    while (ve < end && doc[ve] !== '"') ve++;
    if (ve >= end) return null;
    return decodeMedia(doc.slice(vs, Math.min(ve, vs + 127)), cap);
  }
  return null;
}

/** save_under + media_save_prefixed: store `data` as "<prefix>-<name>" and return
    the served URL, or null when the store would refuse it (empty, over 2 MB, a bad
    name, or a combined name over 96 bytes). */
function saveArtwork(prefix, name, data, mediaUrl, media) {
  if (data.length === 0 || data.length > MEDIA_MAX_BYTES) return null;
  const pfx = mediaSanitizePrefix(prefix, 64);
  if (pfx === null) return null;
  const safe = mediaSanitize(name);
  if (safe === null) return null;
  const file = `${pfx}-${safe}`;
  if (file.length > MEDIA_NAME_MAX) return null;
  media.push({ name: file, bytes: Buffer.from(data) });
  return `${mediaUrl}${file}`;
}

/** The root thumbnail: "<Thumbnail>.png", then .svg, then .jpg. The first file found
    is the one tried, even when it is refused. */
function thumbnailUrl(zipBuf, doc, prefix, mediaUrl, media) {
  const start = doc.indexOf('<FixtureType');
  const end = start < 0 ? -1 : doc.indexOf('>', start);
  if (end < 0) return '';
  const thumb = tagAttr(doc, start, end, 'Thumbnail', 64);
  if (!thumb) return '';
  for (const ext of THUMB_EXTS) {
    const zpath = clip(`${thumb}${ext}`, 71);
    const img = readZipEntry(zipBuf, zpath);
    if (img) return saveArtwork(prefix, zpath, img, mediaUrl, media) ?? '';
  }
  return '';
}

/** Where a wheel ends. A self-closing <Wheel/> ends at its own tag; the C ran
    to the next "</Wheel>", which gave the next wheel's slots to this one. */
function wheelEndOf(doc, wheel, sectionEnd) {
  const tagEnd = doc.indexOf('>', wheel);
  if (tagEnd >= 0 && tagEnd < sectionEnd && doc[tagEnd - 1] === '/') return tagEnd;
  const close = doc.indexOf('</Wheel>', wheel);
  return close < 0 || close > sectionEnd ? sectionEnd : close;
}

/** The artwork of one slot: "wheels/<MediaFileName>.png" from the package, stored as
    "<wheel>-<slot>-<media>.png". Empty when the slot has no image or it is refused. */
function slotUrl(zipBuf, prefix, wheelName, slotName, file, mediaUrl, media) {
  const zpath = clip(`wheels/${file}.png`, 143);
  const img = readZipEntry(zipBuf, zpath);
  if (!img) return '';
  const name = clip(`${wheelName}-${slotName}-${file}.png`, 143);
  return saveArtwork(prefix, name, img, mediaUrl, media) ?? '';
}

/** The slots of one wheel: from its tag up to its end, in document order. */
function slotArtwork(zipBuf, doc, wheelName, wheel, wheelEnd, prefix, mediaUrl, media) {
  const slots = [];
  let sp = wheel;
  while (slots.length < GDTF_MAX_SLOTS) {
    const a = doc.indexOf('<Slot ', sp);
    const b = doc.indexOf('<WheelSlot', sp);
    const slot = a >= 0 && (b < 0 || a < b) ? a : b;
    if (slot < 0 || slot >= wheelEnd) break;
    let slotEnd = doc.indexOf('>', slot);
    if (slotEnd < 0 || slotEnd > wheelEnd) slotEnd = wheelEnd;
    const name = tagAttr(doc, slot, slotEnd, 'Name', 64) ?? '';
    const file = tagAttr(doc, slot, slotEnd, 'MediaFileName', 64) ?? '';
    const url = file ? slotUrl(zipBuf, prefix, wheelName, name, file, mediaUrl, media) : '';
    slots.push({ name, url });
    sp = slotEnd;
  }
  return slots;
}

/** A wheel's name: its Name attribute within the first 120 bytes of the tag, else "". */
function wheelNameOf(doc, wheel) {
  return tagAttr(doc, wheel, Math.min(wheel + 120, doc.length), 'Name', 64) ?? '';
}

function wheelArtwork(zipBuf, doc, prefix, mediaUrl, media) {
  const wheels = [];
  const start = doc.indexOf('<Wheels');
  const end = start < 0 ? -1 : doc.indexOf('</Wheels>', start);
  if (end < 0) return wheels;
  let wp = start;
  while (wheels.length < GDTF_MAX_WHEELS) {
    const wheel = doc.indexOf('<Wheel ', wp);
    if (wheel < 0 || wheel >= end) break;
    const wheelEnd = wheelEndOf(doc, wheel, end);
    const name = wheelNameOf(doc, wheel);
    const slots = slotArtwork(zipBuf, doc, name, wheel, wheelEnd, prefix, mediaUrl, media);
    wheels.push({ name, slots });
    wp = wheelEnd + 1;
  }
  return wheels;
}

/** Artwork for the package: its thumbnail and wheel slot images, each stored in `media`. */
function extractArtwork(zipBuf, prefix, mediaUrl, media) {
  const entry = readZipEntry(zipBuf, 'description.xml');
  if (!entry) return { error: 'no description.xml in package' };
  const doc = Buffer.from(entry).toString('latin1');
  return {
    thumbnail: thumbnailUrl(zipBuf, doc, prefix, mediaUrl, media),
    wheels: wheelArtwork(zipBuf, doc, prefix, mediaUrl, media),
  };
}

/** q_import's attachment: the thumbnail on every new fixture type, then each wheel slot
    image on the gobo of the same name (first match), or as a new gobo. */
function attachArtwork(art, created) {
  for (const ft of created) {
    if (art.thumbnail) ft.image = art.thumbnail;
    for (const wheel of art.wheels) {
      for (const slot of wheel.slots) {
        if (!slot.url) continue;
        const gobo = ft.gobos.find((g) => g.name === slot.name);
        if (gobo) gobo.image = slot.url;
        else addGobo(ft, slot.name, slot.url);
      }
    }
  }
}

/* ── records (rec_publish_object) ──────────────────────────────────── */

function familyRecord(f) {
  return { name: toUtf8(f.name), blend: f.blend, reactGm: f.reactGm };
}

function channelTypeRecord(c) {
  return { name: toUtf8(c.name), family: c.family, blend: c.blend, reactGm: c.reactGm, defaultValue: c.defaultValue };
}

function fixtureTypeRecord(ft) {
  return {
    name: toUtf8(ft.name),
    image: ft.image,
    gobos: ft.gobos.map((g) => ({ name: toUtf8(g.name), image: g.image })),
    channels: ft.channels.map((c) => ({ ...c })),
  };
}

function recordsOf(list, toRecord) {
  return new Map(list.filter((x) => x.fresh).map((x) => [x.id, toRecord(x)]));
}

function resultOf(model, st, media) {
  return {
    families: recordsOf(model.families, familyRecord),
    channelTypes: recordsOf(model.chtypes, channelTypeRecord),
    fixtureTypes: recordsOf(model.ftypes, fixtureTypeRecord),
    media,
    manufacturer: toUtf8(st.manufacturer),
    fixture: toUtf8(st.fixture),
    warnings: st.warnings.map(toUtf8),
  };
}

/**
 * Import the fixture types of a .gdtf package.
 *
 * @param {Buffer|Uint8Array} bytes the .gdtf (ZIP) file
 * @param {{families?: Map, channelTypes?: Map, fixtureTypes?: Map}} [existing]
 *   the show's current records, keyed by id (Map)
 * @param {{mediaUrl?: string, mode?: string}} [options] mediaUrl prefixes the
 *   artwork URLs; mode imports only the DMXMode of that name ('' = all)
 * @returns {{families: Map, channelTypes: Map, fixtureTypes: Map,
 *   media: {name: string, bytes: Buffer}[], manufacturer: string, fixture: string,
 *   warnings: string[]}} only the objects this import created
 * @throws {Error} with code 'invalid' when the package is refused
 */
export function importGdtf(bytes, existing = {}, { mediaUrl = DEFAULT_MEDIA_URL, mode = '' } = {}) {
  const zipBuf = toBuffer(bytes);
  const entry = readZipEntry(zipBuf, 'description.xml');
  if (!entry) throw invalid('no description.xml in package');
  const doc = Buffer.from(entry).toString('latin1');
  const want = clip(fromUtf8(mode), NAME_MAX);
  const model = newModel(existing ?? {});
  const st = newState(model, want, countModes(doc) > 1);

  const failure = parseDescription(st, doc);
  const created = model.ftypes.filter((f) => f.fresh);
  if (failure !== null) {
    if (created.length === 0) throw invalid(failure);
    warn(st, `stopped early: ${failure}`);
  } else if (created.length === 0) {
    throw invalid(want ? `no DMXMode named ${toUtf8(want)} imported` : 'no DMXMode imported');
  }

  const media = [];
  const art = extractArtwork(zipBuf, mediaPrefix(st.manufacturer, st.fixture), mediaUrl, media);
  if (art.error) warn(st, `no artwork (${art.error})`);
  else attachArtwork(art, created);
  return resultOf(model, st, media);
}
