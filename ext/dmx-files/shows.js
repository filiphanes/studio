/**
 * Show files: what a save keeps and the order a load writes in. No I/O here (backend.js reads and writes).
 *
 * A show file is `{ "format": 1, "records": { "<key without dmx/>": value }, "links": { "<rule id>": rule } }`. `records` holds every key of the DMX
 * Lighting manifest's properties that is writable and persisted: no read-only outputs (status, live records) and
 * nothing with `persist: false` (the programmer, the timecode position). `links` are the parameter links of those records (what drives
 * a field of an effect): Logic keeps them, and deletes them with their record (`logic.cleanup` in DMX Lighting's manifest), so without
 * them a show would come back with its effects unlinked. A file from before it had them says nothing of links: a load leaves them alone.
 *
 * A load replaces the show through the engine's set requests: the savable keys the file does not hold are deleted
 * (dependents first), then the file's records are written in dependency order (families before channel types before
 * fixture types before fixtures…, a cuelist's `current` last), skipping a value already stored as it is.
 */
import { fail } from '@studio/codes';
import { matchKey } from '@studio/keyexpr';
import { RULE_PREFIX } from '@studio/link-rule';
import { isDeepStrictEqual } from 'node:util';

export const FORMAT = 1;
export const NAME = /^[A-Za-z0-9 _.-]{1,64}$/;

/** The name is one a show file may have: the manifest's pattern, and no hidden file. */
export const validName = (name) => typeof name === 'string' && NAME.test(name) && !name.startsWith('.');

export const showPath = (name) => `shows/${name}.show.json`;

/** `key` (a full dmx/… key) against a property pattern, `*` being one segment. */
function matches(pattern, key) {
  const p = pattern.split('/');
  const k = key.split('/');
  return p.length === k.length && p.every((seg, i) => seg === '*' || seg === k[i]);
}

/** A predicate over full keys: the manifest's writable, persisted properties. */
export function savable(manifest) {
  const props = Object.entries(manifest?.properties ?? {}).filter(([, s]) => s && !s.readOnly && s.persist !== false).map(([p]) => p);
  return (key) => props.some((p) => matches(p, key));
}

/** The order the engine needs (host/records.c rec_rank): what a record names exists before it. */
const RANKS = [
  ['dmx/family/*', 1],
  ['dmx/channel-type/*', 2],
  ['dmx/fixture-type/*', 3],
  ['dmx/fixture/*', 4],
  ['dmx/group/*', 5],
  ['dmx/preset/*', 6],
  ['dmx/effect/*', 8],
  ['dmx/cuelist/*', 9],
  ['dmx/cue/*/*', 10],
  ['dmx/interface/*', 11],
  ['dmx/timecode/source', 19],
  ['dmx/cuelist/*/current', 30],
];
export function rank(key) {
  for (const [p, r] of RANKS) if (matches(p, key)) return r;
  return 20;
}

const byRank = (a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The links of the show's records among the rules of Logic (Map full key → rule): { rule id: rule }. */
export function linksIn(rules, manifest) {
  const targets = Object.values(manifest?.contributes?.['logic.cleanup'] ?? {}).map((e) => String(e?.target ?? '').replace(/\{[^}]*\}/g, '*')).filter(Boolean);
  const goes = (rule) => typeof rule?.link?.target === 'string' && targets.some((p) => matchKey(p, rule.link.target));
  return Object.fromEntries([...rules].filter(([key, rule]) => key.startsWith(RULE_PREFIX) && goes(rule)).map(([key, rule]) => [key.slice(RULE_PREFIX.length), rule]));
}

/** The show file of the stored keys and the rules of Logic (Maps full key → value). */
export function snapshot(stored, manifest, rules = new Map()) {
  const keep = savable(manifest);
  const records = {};
  for (const key of [...stored.keys()].filter(keep).sort(byRank)) records[key.slice(4)] = stored.get(key);
  return { format: FORMAT, records, links: linksIn(rules, manifest) };
}

/** The file's records, checked: throws `invalid` for anything that is not a show file. */
export function recordsOf(doc) {
  if (!doc || typeof doc !== 'object' || doc.format !== FORMAT || !doc.records || typeof doc.records !== 'object' || Array.isArray(doc.records)) {
    throw fail('invalid', `not a show file (format ${FORMAT} with records)`);
  }
  return doc.records;
}

/**
 * What a load does to the links, given the rules that are there: `[[full key, rule, or undefined to delete it]]`. Only links of the
 * show's records are written, whatever the file holds.
 */
export function planLinks(rules, doc, manifest) {
  if (!isObj(doc?.links)) return [];
  const there = linksIn(rules, manifest);
  const wanted = linksIn(new Map(Object.entries(doc.links).map(([id, rule]) => [`${RULE_PREFIX}${id}`, rule])), manifest);
  return [
    ...Object.keys(there).filter((id) => !Object.hasOwn(wanted, id)).map((id) => [`${RULE_PREFIX}${id}`, undefined]),
    ...Object.entries(wanted).filter(([id, rule]) => !isDeepStrictEqual(there[id], rule)).map(([id, rule]) => [`${RULE_PREFIX}${id}`, rule]),
  ];
}

/**
 * What a load does: `deletes` (full keys, dependents first), `puts` ([full key, value], in dependency order) and
 * `skipped` (file keys the manifest does not let a load write).
 */
export function plan(stored, records, manifest) {
  const keep = savable(manifest);
  const wanted = new Map();
  const skipped = [];
  for (const [k, v] of Object.entries(records)) {
    const key = `dmx/${k}`;
    if (keep(key)) wanted.set(key, v);
    else skipped.push(key);
  }
  const deletes = [...stored.keys()].filter((k) => keep(k) && !wanted.has(k)).sort(byRank).reverse();
  const puts = [...wanted.keys()]
    .filter((k) => !(stored.has(k) && isDeepStrictEqual(stored.get(k), wanted.get(k))))
    .sort(byRank)
    .map((k) => [k, wanted.get(k)]);
  return { deletes, puts, skipped };
}
