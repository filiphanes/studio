/** Raw bytes as hex text, for the values and messages that are not JSON. */

const hex = (bytes) => Array.from(bytes, (x) => x.toString(16).padStart(2, '0')).join(' ');

/** In one line, its first `max` bytes: "‹5 B: 01 02 …›". */
export const bytesLine = (bytes, max) => `‹${bytes.length} B${bytes.length ? `: ${hex(bytes.subarray(0, max))}${bytes.length > max ? ' …' : ''}` : ''}›`;

/** All of them, 16 to a line: what parseBytes reads back. */
export function bytesText(bytes) {
  const lines = [];
  for (let i = 0; i < bytes.length; i += 16) lines.push(hex(bytes.subarray(i, i + 16)));
  return lines.join('\n');
}

/** Hex text → bytes, or null when it is not whole bytes. White space means nothing. */
export function parseBytes(text) {
  const digits = text.replace(/\s+/g, '');
  if (digits.length % 2 || /[^0-9a-f]/i.test(digits)) return null;
  return Uint8Array.from({ length: digits.length / 2 }, (_, i) => Number.parseInt(digits.slice(i * 2, i * 2 + 2), 16));
}
