/**
 * The rule format of a parameter link: a link is a Logic rule, `logic/rule/<id>`, applied by the
 * Logic engine (ext/logic; rule.js is the rule format). Shared by the shell's link chrome (public/param-links.js) and the Logic extension.
 *
 * Pure (browser and Node): an extension imports it as `@studio/link-rule`, in a page and in a backend, and
 * modules inside public/ by relative path.
 */
import { parseLink } from './link.js';

export const RULE_PREFIX = 'logic/rule/';

/** The KV key of a rule. */
export const ruleKey = (id) => `${RULE_PREFIX}${id}`;

/** The BroadcastChannel one pane of a browser uses to ask the Logic panel to open a rule. */
export const REVEAL_CHANNEL = 'studio-logic';

/** A short, stable id for one target address (FNV-1a, base 36): the generated link rule's id. */
export function linkRuleId(target) {
  let h = 0x811c9dc5;
  for (let i = 0; i < target.length; i++) {
    h ^= target.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `link-${h.toString(36)}`;
}

/** The rule of a link: the target follows the source. null when an address is invalid. */
export function linkRule(target, source, name = `Link · ${target}`) {
  if (!parseLink(target) || !parseLink(source)) return null;
  return { name, enabled: true, in: { src: source }, then: [{ to: target, from: 'src' }], link: { target, source } };
}

/**
 * Whether a rule holds `target` at its value: it writes the parameter, a record around it or a field of it, and keeps
 * following. A link only drives its own target, a `once` rule acts at one moment and leaves the parameter free, and a `hold` rule
 * gives way to a hand (held.js shows it).
 */
export function drives(rule, target) {
  if (!rule || typeof rule !== 'object' || rule.once || rule.hold) return false;
  if (rule.link) return rule.link.target === target;
  const own = parseLink(target);
  if (!own || !Array.isArray(rule.then)) return false;
  return rule.then.some(({ to }) => {
    const other = parseLink(to);
    if (other?.key !== own.key) return false;
    return !own.path || !other.path || `${own.path}.`.startsWith(`${other.path}.`) || `${other.path}.`.startsWith(`${own.path}.`);
  });
}
