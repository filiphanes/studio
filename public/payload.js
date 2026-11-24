/**
 * Bus payloads are native values: text is sent as text, numbers and booleans as their literal form, no payload
 * is an empty message, and only real records (objects/arrays) are JSON. A string that JSON would read back as a
 * different type (numbers, true/false/null, empty, objects, quoted strings) is quoted so it stays a string.
 * A non-JSON payload from another NATS client is passed on as a string.
 *
 * KV values are always JSON (`encodeJSON`): KV holds state records, and data/state.json is JSON.
 */
const td = new TextDecoder();

const isJsonText = (s) => {
  if (s === '') return true; // '' would otherwise become an empty payload (null)
  try {
    JSON.parse(s);
    return true;
  } catch {
    return false;
  }
};

export const encode = (data) => {
  if (data === undefined || data === null) return new Uint8Array(0);
  if (typeof data === 'string') return isJsonText(data) ? JSON.stringify(data) : data;
  if (data instanceof Uint8Array) return data;
  return JSON.stringify(data); // numbers, booleans, objects, arrays
};

/** KV values are JSON records (the wire value is still a subject in the bucket). */
export const encodeJSON = (data) => JSON.stringify(data === undefined ? null : data);

export function decode(bytes) {
  if (!bytes?.length) return null;
  const text = td.decode(bytes);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

