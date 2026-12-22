/** Open Sound Control 1.0 messages, as far as the X family uses them: int, float, string and blob arguments. */
const pad = (n) => (n + 3) & ~3;

const text = (s) => {
  const bytes = Buffer.from(s);
  const out = Buffer.alloc(pad(bytes.length + 1));
  bytes.copy(out);
  return out;
};
const word = (write) => {
  const b = Buffer.alloc(4);
  write(b);
  return b;
};

/** `args`: [type, value] pairs, type `i`, `f` or `s`. A question has none. */
export function encode(address, args = []) {
  if (!args.length) return text(address);
  const data = args.map(([type, value]) => (type === 's' ? text(value) : word((b) => (type === 'i' ? b.writeInt32BE(value) : b.writeFloatBE(value)))));
  return Buffer.concat([text(address), text(`,${args.map(([type]) => type).join('')}`), ...data]);
}

/** { address, args } of a datagram, or null for one that is not a message. */
export function decode(buf) {
  let at = 0;
  const readText = () => {
    const end = buf.indexOf(0, at);
    if (end < 0) throw new Error('unterminated text');
    const s = buf.toString('utf8', at, end);
    at = pad(end + 1);
    return s;
  };
  try {
    const address = readText();
    if (!address.startsWith('/') && address !== 'node') return null;
    const args = [];
    const types = at < buf.length && buf[at] === 0x2c ? readText().slice(1) : '';
    for (const type of types) {
      if (type === 's') args.push(readText());
      else if (type === 'b') {
        const size = buf.readInt32BE(at);
        if (size < 0 || at + 4 + size > buf.length) return null;
        args.push(buf.subarray(at + 4, at + 4 + size));
        at += 4 + pad(size);
      } else {
        args.push(type === 'f' ? buf.readFloatBE(at) : buf.readInt32BE(at));
        at += 4;
      }
    }
    return { address, args };
  } catch {
    return null;
  }
}
