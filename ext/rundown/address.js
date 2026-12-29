/**
 * The cue action address grammar (this file), for the engine and the panels. No dependencies.
 *
 * An address is a Zenoh key expression, verbatim:
 *
 *   <key>                 state (a parameter: a `set` request to its owner, which applies, stores and answers;
 *                         a document is written directly)
 *   <ext>/@command/<id>   an operator command (a query; the value is its argument)
 *   <key with an @ chunk> a bus key (a stream: a plain put, dropped when congested), as is a key under one of the
 *                         bus's own roots (event/, …; keyexpr.js keyKind)
 *
 * An action is the operation it performs: `{ op: 'set' | 'hold' | 'put' | 'delete' | 'get', key, value }`: `set` for a
 * parameter, `hold` for one that has the value while the cue runs and then goes back (docs/MESH.md "Held values"; `formula`
 * in place of `value` works it out, "under - 12"), `get` for a command, `put` for a bus key (a missing op follows from the key, opOf). Files written
 * before one writer per key (docs/MESH.md "Rule 1") say `put` for a parameter: normalizeAction reads it as `set`.
 * Files written before Rule 2 (docs/MESH.md) name state `kv/<key>` and commands `command/<ext>/<id>`: read as
 * `<key>` and `<ext>/@command/<id>`.
 *
 * The key rules are public/keyexpr.js (`@studio/keyexpr`, the same module in the browser and in Node).
 *
 * Records and files written before the wire addresses hold `address` strings in a dotted or sugar form
 * (`lyrics.song`, `$command.lyrics.clear`, `$bus.event.x`): normalizeAddress and normalizeList read them. New
 * writes always use `{ op, key, value }`.
 */
import { chunks, commandKey, isValidKey, keyKind, keyOfSet, ownerOf } from '@studio/keyexpr';

/** 'note' (no address yet) | 'param' (state) | 'command' | 'bus' (a stream or another bus key). */
export function addressKind(address) {
  const a = typeof address === 'string' ? address.trim() : '';
  if (!a) return 'note';
  const kind = keyKind(a);
  return kind === 'kv' ? 'param' : kind;
}

/** The operation an address implies when its action does not name one: a parameter is a set, a command a get, a bus key a put. */
export const opOf = (address) => {
  const kind = addressKind(address);
  return kind === 'command' ? 'get' : kind === 'param' ? 'set' : 'put';
};

/**
 * Who carries out an action on `address`: the extension that owns the key, serves the command or takes the message; a
 * document's or a bus root's first chunk. A cue's actions of one owner run in order, different owners' at once.
 */
export const actionOwner = (address) => {
  const key = keyOfSet(address) ?? address;
  return ownerOf(key) ?? chunks(key)[0];
};

/**
 * A legacy address in the current grammar: `lyrics.song` → `lyrics/song`, `lyrics.>` → `lyrics/**`,
 * `$command.lyrics.clear` → `lyrics/@command/clear`, `$bus.event.x` → `event/x`, `kv/lyrics/song` →
 * `lyrics/song`. A dotted key becomes its slash form (the field path after `#` stays dotted); an address already
 * in the current form is returned as it is.
 */
export function normalizeAddress(address) {
  if (typeof address !== 'string') return address;
  const a = address.trim();
  if (!a) return a;
  if (a.startsWith('$command.')) return commandKey(a.slice('$command.'.length));
  if (a.startsWith('$bus.')) return slashForm(a.slice('$bus.'.length));
  const cut = a.indexOf('#');
  // The dotted grammar never had a slash; a key with one is in a wire form already.
  return (cut < 0 ? a : a.slice(0, cut)).includes('/') ? legacyKey(a) : slashForm(a);
}

/** Dotted legacy chunks to the slash form, the field path after # kept dotted. */
function slashForm(body) {
  const cut = body.indexOf('#');
  const key = cut < 0 ? body : body.slice(0, cut);
  const field = cut < 0 ? '' : body.slice(cut);
  return `${key.split('.').map((c) => (c === '>' ? '**' : c)).join('/')}${field}`;
}

/**
 * A key in a file's older wire form, in the current one: `command/<ext>/<id>` → `<ext>/@command/<id>`,
 * `kv/<key>` → `<key>` (rundown files are user content, so they keep loading; docs/MESH.md "Rule 2").
 */
function legacyKey(key) {
  if (key.startsWith('kv/')) return key.slice(3);
  const c = key.split('/');
  return c[0] === 'command' && c.length === 3 ? commandKey(`${c[1]}.${c[2]}`) : key;
}

/**
 * One action in the current shape. A legacy `{ address, value }` becomes `{ op, key, value }` (opOf), and a
 * legacy `put` of a parameter becomes a `set`. Any other action (or one without an address) is returned as it is.
 */
export function normalizeAction(action) {
  if (action && typeof action === 'object' && typeof action.key === 'string') {
    const key = legacyKey(action.key);
    const op = action.op === 'put' && addressKind(key) === 'param' ? 'set' : action.op;
    return key === action.key && op === action.op ? action : { ...action, op, key };
  }
  if (!action || typeof action !== 'object' || typeof action.address !== 'string') return action;
  const { address, ...rest } = action;
  const key = normalizeAddress(address);
  return { ...rest, op: opOf(key), key: typeof key === 'string' ? key : '' };
}

/** A rundown record (or a file's record) with every cue action normalized; anything else is returned as it is. */
export function normalizeList(rec) {
  if (!rec || typeof rec !== 'object' || !Array.isArray(rec.items)) return rec;
  const items = rec.items.map((cue) => (cue && Array.isArray(cue.actions) ? { ...cue, actions: cue.actions.map(normalizeAction) } : cue));
  return { ...rec, items };
}

/** Whether an address still has a `{target}` to choose (`audio/{strip}/fader`, cues.js). */
export const isUnchosen = (address) => /\{[^/]*\}/.test(String(address ?? ''));

/** A complete, usable key (no wildcards, no field path, not empty, every target chosen). */
export const isValidAddress = (address) => {
  const key = typeof address === 'string' ? address.trim() : '';
  return !!key && isValidKey(key) && !isUnchosen(key);
};
