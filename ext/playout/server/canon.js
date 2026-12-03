/**
 * A value as canonical JSON, with object keys sorted so equal records compare equal whatever their key order.
 * Written directly (no sorted copy of the value first): the derive step canonicalizes every desired key on
 * every sync, and the copies were most of its time. Same output as `JSON.stringify` of a key-sorted copy:
 * `undefined`, functions and symbols are dropped from objects and are `null` in arrays, non-finite numbers are
 * `null`, and a value's `toJSON` is not called.
 */
export function canon(value) {
  return write(value);
}

function write(value) {
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'number':
      return Number.isFinite(value) ? JSON.stringify(value) : 'null';
    case 'boolean':
      return value ? 'true' : 'false';
    case 'bigint':
      return JSON.stringify(value); // throws, as JSON.stringify does
    case 'object':
      if (value === null) return 'null';
      if (Array.isArray(value)) {
        let out = '[';
        for (let i = 0; i < value.length; i += 1) {
          const item = write(value[i]);
          out += (i ? ',' : '') + (item === undefined ? 'null' : item);
        }
        return `${out}]`;
      } else {
        const keys = sortedKeys(value);
        let out = '{';
        let first = true;
        for (const key of keys) {
          const item = write(value[key]);
          if (item === undefined) continue;
          out += `${first ? '' : ','}${JSON.stringify(key)}:${item}`;
          first = false;
        }
        return `${out}}`;
      }
    default:
      return undefined; // undefined, a function, a symbol
  }
}

const INDEX = /^(?:0|[1-9]\d{0,9})$/;
const isIndex = (key) => INDEX.test(key) && Number(key) <= 4294967294;

/**
 * The keys in the order a key-sorted plain object has them: integer keys first in numeric order (JavaScript
 * puts array-index keys ahead of the others, and `Object.keys` already lists them so), then the rest sorted.
 */
function sortedKeys(value) {
  const keys = Object.keys(value);
  let i = 0;
  while (i < keys.length && isIndex(keys[i])) i += 1;
  if (i === 0) return keys.sort();
  return i === keys.length ? keys : keys.slice(0, i).concat(keys.slice(i).sort());
}
