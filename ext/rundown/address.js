/**
 * The cue action address grammar (this file), for the engine and the panels. No dependencies.
 *
 * An address is a Zenoh key expression, verbatim:
 *
 *   kv/<key>              stored state (a parameter: a `set` request to its owner, which applies, stores and answers)
 *   command/<ext>/<id>    an operator command (a query; the value is its argument)
 *   <any other key>       a bus key (a plain put, dropped when congested)
 *
 * An action is the operation it performs: `{ op: 'set' | 'put' | 'delete' | 'get', key, value }`: `set` for a
 * parameter, `get` for a command, `put` for a bus key (a missing op follows from the key, opOf). Files written
 * before one writer per key (docs/MESH.md "Rule 1") say `put` for a parameter: normalizeAction reads it as `set`.
 *
 * The key rules are public/keyexpr.js (`#keyexpr`, the same module in the browser and in Node).
 *
 * Records and files written before the wire addresses hold `address` strings in a dotted or sugar form
 * (`lyrics.song`, `$command.lyrics.clear`, `$bus.event.x`): normalizeAddress and normalizeList read them. New
 * writes always use `{ op, key, value }`.
 */
import { isValidKey, keyKind } from '#keyexpr';

/** 'note' (no address yet) | 'param' (kv/) | 'command' | 'bus' (any other key). */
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
 * A legacy address in the wire grammar: `lyrics.song` → `kv/lyrics/song`, `lyrics.>` → `kv/lyrics/**`,
 * `$command.lyrics.clear` → `command/lyrics/clear`, `$bus.event.x` → `event/x`. A dotted key becomes its slash
 * form (the field path after `#` stays dotted); an address already in the wire form is returned as it is.
 */
export function normalizeAddress(address) {
  if (typeof address !== 'string') return address;
  const a = address.trim();
  if (!a) return a;
  if (a.startsWith('$command.')) return `command/${a.slice('$command.'.length).replace('.', '/')}`;
  if (a.startsWith('$bus.')) return slashForm(a.slice('$bus.'.length));
  if (keyKind(a) !== 'bus') return a;
  // A plain address named stored state in the old grammar: it is the key under the KV subtree now.
  return `kv/${slashForm(a)}`;
}

/** Dotted legacy chunks to the slash form, the field path after # kept dotted. */
function slashForm(body) {
  const cut = body.indexOf('#');
  const key = cut < 0 ? body : body.slice(0, cut);
  const field = cut < 0 ? '' : body.slice(cut);
  return `${key.split('.').map((c) => (c === '>' ? '**' : c)).join('/')}${field}`;
}

/**
 * One action in the current shape. A legacy `{ address, value }` becomes `{ op, key, value }` (opOf), and a
 * legacy `put` of a parameter becomes a `set`. Any other action (or one without an address) is returned as it is.
 */
export function normalizeAction(action) {
  if (action && typeof action === 'object' && typeof action.key === 'string') {
    return action.op === 'put' && addressKind(action.key) === 'param' ? { ...action, op: 'set' } : action;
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

/** A complete, usable key (no wildcards, no field path, not empty). */
export const isValidAddress = (address) => {
  const key = typeof address === 'string' ? address.trim() : '';
  return !!key && isValidKey(key);
};
