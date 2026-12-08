/**
 * The rule format of a parameter link: a link is a Logic function, `logic/rule/<id>`, applied by the
 * Logic engine (ext/logic). This module is the one definition of that record shape, shared by the
 * shell's link chrome (public/param-links.js) and the Logic extension.
 *
 * Pure (browser and Node): pages import it as `#link-rule` (public/importmap.json), Node code the
 * same way (package.json "imports"), and modules inside public/ by relative path.
 */
import { parseLink } from './link.js';

export const RULE_PREFIX = 'logic/rule/';

/** The KV key of a rule. */
export const ruleKey = (id) => `${RULE_PREFIX}${id}`;

/** The BroadcastChannel one pane of a browser uses to ask the Logic panel to open a function. */
export const REVEAL_CHANNEL = 'studio-logic';

/** A short, stable id for one target address (FNV-1a, base 36): the generated link function's id. */
export function linkRuleId(target) {
  let h = 0x811c9dc5;
  for (let i = 0; i < target.length; i++) {
    h ^= target.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `link-${h.toString(36)}`;
}

/** `expr` followed down a dotted path, as code: inp.src?.["a"]?.["b"]. */
const readPath = (expr, path) => (path ? path.split('.').reduce((e, seg) => `${e}?.[${JSON.stringify(seg)}]`, expr) : expr);

/**
 * The Logic function of a link: the source's value, or a field of it, into the target key, or merged into a
 * field of the target's record. null when an address is invalid.
 */
export function linkRule(target, source, name = `Link · ${target}`) {
  const dst = parseLink(target);
  const src = parseLink(source);
  if (!dst || !src) return null;
  const read = readPath('inp.src', src.path);
  const rule = { name, enabled: true, in: { src: src.key }, out: { dst: dst.key }, code: '', link: { target, source } };
  if (!dst.path) {
    rule.code = `out.dst = ${read};`;
    return rule;
  }
  const segs = dst.path.split('.');
  rule.in.cur = dst.key;
  rule.code = [
    `const v = ${read};`,
    `if (v !== undefined && inp.cur !== null && typeof inp.cur === 'object' && !Array.isArray(inp.cur)) {`,
    `  const rec = { ...inp.cur };`,
    `  let at = rec;`,
    `  for (const k of ${JSON.stringify(segs.slice(0, -1))}) at = at[k] = at[k] !== null && typeof at[k] === 'object' && !Array.isArray(at[k]) ? { ...at[k] } : {};`,
    `  at[${JSON.stringify(segs.at(-1))}] = v;`,
    `  out.dst = rec;`,
    `}`,
  ].join('\n');
  return rule;
}

/** Whether a rule writes `target`'s key (a link rule only drives its own target). */
export function drives(rule, target) {
  if (!rule || typeof rule !== 'object') return false;
  if (rule.link) return rule.link.target === target;
  const key = parseLink(target)?.key;
  return !!key && Object.values(rule.out ?? {}).includes(key);
}
