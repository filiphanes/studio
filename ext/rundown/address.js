/**
 * The cue effect address grammar (sdk/node/cues.js), for the engine and the panels. No dependencies.
 *
 *   <key>                  a parameter write (KV), e.g. lyrics.index 3 — the default
 *   $action.<ext>.<id>     run an operator action (a request; the value is its argument)
 *   $bus.<subject>         publish a message
 *
 * A list record carries `format: 2` once its effects use this grammar (migrate.js converts older lists).
 * Import-free on purpose: panels load it from /ext/rundown/ and the engine from disk, so the subject rules
 * (public/subject.js, `@studio/subject` in the browser) are passed in: makeAddressCheck(isValidSubject).
 */

export const FORMAT = 2;

/** 'note' (no address yet) | 'param' | 'action' | 'bus'. */
export function addressKind(address) {
  const a = typeof address === 'string' ? address.trim() : '';
  if (!a) return 'note';
  if (a.startsWith('$action.')) return 'action';
  if (a.startsWith('$bus.')) return 'bus';
  return 'param';
}

/** The subject/key behind an address: the action subject (action.<ext>.<id>), the bus subject, or the key. */
export function targetOf(address) {
  const a = String(address ?? '').trim();
  if (a.startsWith('$action.')) return `action.${a.slice('$action.'.length)}`;
  if (a.startsWith('$bus.')) return a.slice('$bus.'.length);
  return a;
}

const KEY_RE = /^[-/_=.a-zA-Z0-9]+$/;

/** isValidAddress(address): a complete, usable address — a valid KV key, an action `<ext>.<id>`, or a valid subject. */
export const makeAddressCheck = (isValidSubject) => (address) => {
  const kind = addressKind(address);
  const target = targetOf(address);
  if (kind === 'note') return false;
  if (kind === 'action') return /^action\.[^.]+\.[^.]+$/.test(target) && isValidSubject(target);
  if (kind === 'bus') return isValidSubject(target);
  return isValidSubject(target) && KEY_RE.test(target);
};
