/**
 * The cue action address grammar (this file), for the engine and the panels. No dependencies.
 *
 *   <key>                  a parameter write (KV), e.g. lyrics/index 3 — the default
 *   $command.<ext>.<id>    run an operator command (a request; the value is its argument). The command id keeps its dot
 *   $bus.<key>             publish a message
 *
 * Import-free on purpose: panels load it from /ext/rundown/ and the engine from disk, so the key rules
 * (public/keyexpr.js, `@studio/keyexpr` in the browser) are passed in: makeAddressCheck(isValidKey).
 *
 * Records and files written before the slash keys hold dotted addresses (`lyrics.song`, `lyrics.>`): normalizeAddress
 * and normalizeList read them in the slash form. New writes always use the slash form.
 */

/** 'note' (no address yet) | 'param' | 'command' | 'bus'. */
export function addressKind(address) {
  const a = typeof address === 'string' ? address.trim() : '';
  if (!a) return 'note';
  if (a.startsWith('$command.')) return 'command';
  if (a.startsWith('$bus.')) return 'bus';
  return 'param';
}

/** The key behind an address: the command's wire key (command/<ext>/<id>), the bus key, or the parameter key. */
export function targetOf(address) {
  const a = String(address ?? '').trim();
  if (a.startsWith('$command.')) return `command/${a.slice('$command.'.length).replace('.', '/')}`;
  if (a.startsWith('$bus.')) return a.slice('$bus.'.length);
  return a;
}

/**
 * An address in the slash grammar. A dotted address from before becomes its slash form: `lyrics.song` → `lyrics/song`,
 * `lyrics.>` → `lyrics/**`, and a one-chunk wildcard keeps its place (the dot-star-dot chunk of `media.<star>.live`
 * becomes slash-star-slash). The part after `#` is a field path and stays dotted, as in `media.<star>.live#title.text`;
 * `$bus.` keys likewise. A `$command.` id stays dotted (command ids are `<ext>.<id>`). An address with a '/' is already
 * in the slash form and is returned as it is.
 */
export function normalizeAddress(address) {
  if (typeof address !== 'string' || address.includes('/') || address.startsWith('$command.')) return address;
  const bus = address.startsWith('$bus.');
  const body = bus ? address.slice('$bus.'.length) : address;
  const cut = body.indexOf('#');
  const key = cut < 0 ? body : body.slice(0, cut);
  const field = cut < 0 ? '' : body.slice(cut);
  return `${bus ? '$bus.' : ''}${key.split('.').map((c) => (c === '>' ? '**' : c)).join('/')}${field}`;
}

/** A rundown record (or a file's record) with every cue action's address normalized; anything else is returned as it is. */
export function normalizeList(rec) {
  if (!rec || typeof rec !== 'object' || !Array.isArray(rec.items)) return rec;
  const items = rec.items.map((cue) =>
    cue && Array.isArray(cue.actions) ? { ...cue, actions: cue.actions.map((a) => (a && typeof a.address === 'string' ? { ...a, address: normalizeAddress(a.address) } : a)) } : cue,
  );
  return { ...rec, items };
}

const KEY_RE = /^[-/_=.a-zA-Z0-9]+$/;

/** isValidAddress(address): a complete, usable address — a valid KV key, a command `<ext>.<id>`, or a valid bus key. */
export const makeAddressCheck = (isValidKey) => (address) => {
  const kind = addressKind(address);
  const target = targetOf(address);
  if (kind === 'note') return false;
  if (kind === 'command') return /^command\/[^/.]+\/[^/.]+$/.test(target) && isValidKey(target);
  if (kind === 'bus') return isValidKey(target);
  return isValidKey(target) && KEY_RE.test(target);
};
