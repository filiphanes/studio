/**
 * The error codes of the bus (docs/MESH.md "Node contract"): an error reply is `{ message, code }` with one of these
 * strings as `code`. Only HTTP speaks numbers: a gateway answers a code with its status here. (An event or a status
 * may name what went wrong more finely, `no-space` or `no-encoder`: that is the domain's word, not a reply code.)
 *
 *   invalid       400  the value, argument or request is not accepted
 *   unsupported   400  a parameter or operation this owner does not take
 *   read-only     403  the key is written by its owner only
 *   not-found     404  no such key, command, channel or file
 *   exists        409  `?create` of a key that exists, a name that is taken
 *   busy          409  the owner cannot do it now (it is recording, playing, …)
 *   not-leader    409  the request is not from the leader of the value's owner (fencing)
 *   too-large     413
 *   failed        500  the owner tried and failed
 *   offline       503  nobody serves the key
 *   timeout       504  no answer in time
 */
export const CODES = Object.freeze({
  invalid: 400,
  unsupported: 400,
  'read-only': 403,
  'not-found': 404,
  exists: 409,
  busy: 409,
  'not-leader': 409,
  'too-large': 413,
  failed: 500,
  offline: 503,
  timeout: 504,
});

/** `code` if it is one of CODES, else `failed`. */
export const codeOf = (code) => (typeof code === 'string' && Object.hasOwn(CODES, code) ? code : 'failed');

/** The HTTP status of a code (500 for one that is not in CODES). */
export const httpStatus = (code) => CODES[codeOf(code)];

/** An Error carrying a code: what a handler throws to refuse a request. */
export const fail = (code, message) => Object.assign(new Error(message), { code: codeOf(code) });
