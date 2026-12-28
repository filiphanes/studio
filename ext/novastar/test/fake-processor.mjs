/**
 * A simulated processor with receiving cards: registers behind the NovaStar protocol, on TCP or on any stream. It parses and answers
 * frames by itself, without the library under test. `writes` is all it was sent, in order.
 */
import net from 'node:net';

const HEAD = 18;
const crc = (bytes) => bytes.reduce((sum, b) => sum + b, 0x5555) & 0xffff;
const SENDER = 0;
const CARD = 1;

/**
 * `cards`: how many hang on each port, `{ 1: 4, 2: 4 }`; `model`: the id of the processor; `lag`: milliseconds until the cards do what
 * was sent to all of them; `stubborn`: they never do.
 */
export function createFake({ model = 0x6211, cards = { 1: 4 }, lag = 0, stubborn = false } = {}) {
  const memory = new Map(); // `0//` or `1/<port>/<card>` → Map address → byte
  const writes = [];
  const dead = new Set(); // `<port>/<card>`, from 1: cards that do not answer
  let silent = false;
  const space = (type, port = '', card = '') => {
    const key = `${type}/${port}/${card}`;
    if (!memory.has(key)) memory.set(key, new Map());
    return memory.get(key);
  };
  const poke = (of, address, bytes) => [...bytes].forEach((byte, i) => of.set(address + i, byte));
  const peek = (of, address, length) => Buffer.from(Array.from({ length }, (_, i) => of.get(address + i) ?? 0));

  poke(space(SENDER), 2, [model & 0xff, model >> 8]);
  poke(space(SENDER), 0x13000004, [3, 5]); // what a VX600 has when it shows its input
  poke(space(SENDER), 0x13020015, [0, 0, 0, 0, 0xeb, 0xff, 0xff, 0xff, 0, 4, 0, 0, 0x40, 2, 0, 0]); // and its picture: 1024 × 576 at 0, -21
  const each = (port, card) =>
    Object.entries(cards).flatMap(([p, count]) => Array.from({ length: count }, (_, c) => [Number(p) - 1, c])).filter(([p, c]) => (port === 0xff || p === port) && (card === 0xffff || c === card) && !dead.has(`${p + 1}/${c + 1}`));
  for (const [p, c] of each(0xff, 0xffff)) {
    poke(space(CARD, p, c), 0x02000001, [128]);
    poke(space(CARD, p, c), 0x0a000000, [0x80, 70 + c, 0, 0x80 | 50]); // 35 °C and up, 5.0 V
    poke(space(CARD, p, c), 0x0200014a, [5, c, 0]); // bit errors
  }

  /** The answer to one frame, or null. */
  function answer(frame) {
    const [dest, type, port] = [frame[5], frame[6], frame[7]];
    const card = frame.readUInt16LE(8);
    const write = frame[10] === 1;
    const address = frame.readUInt32LE(12);
    const length = frame.readUInt16LE(16);
    const data = frame.subarray(HEAD, HEAD + (write ? length : 0));
    if (silent) return null;
    if (dest !== 0 && dest !== 0xff) return null; // one sender only
    const spaces = type === SENDER ? [space(SENDER)] : each(port, card).map(([p, c]) => space(CARD, p, c));
    if (write) writes.push({ type, port, card, address, data: Buffer.from(data) });
    if (!spaces.length && (write || dead.has(`${port + 1}/${card + 1}`))) return null;
    const kept = Buffer.from(data);
    const apply = () => spaces.forEach((one) => poke(one, address, kept));
    if (write && type === CARD && card === 0xffff && (lag || stubborn)) stubborn || setTimeout(apply, lag);
    else if (write) apply();
    const body = write || !spaces.length ? Buffer.alloc(0) : peek(spaces[0], address, length);
    const reply = Buffer.concat([frame.subarray(0, HEAD), body, Buffer.alloc(2)]);
    reply[0] = 0xaa;
    reply[1] = 0x55;
    reply[2] = spaces.length ? 0 : cards[port + 1] ? 1 : 4; // as a VX600: no such card on a port in use, or a port with nothing on it
    reply[4] = 0; // from the sender
    reply[5] = 0xfe; // to the computer
    reply.writeUInt16LE(body.length, 16);
    reply.writeUInt16LE(crc(reply.subarray(2, -2)), reply.length - 2);
    return reply;
  }

  /** Serves the protocol on a duplex stream. */
  function serve(stream) {
    let rest = Buffer.alloc(0);
    stream.on('data', (chunk) => {
      rest = Buffer.concat([rest, chunk]);
      while (rest.length >= HEAD + 2) {
        const size = HEAD + (rest[10] === 1 ? rest.readUInt16LE(16) : 0) + 2;
        if (rest.length < size) break;
        const frame = rest.subarray(0, size);
        rest = rest.subarray(size);
        if (frame[0] !== 0x55 || frame[1] !== 0xaa || frame.readUInt16LE(size - 2) !== crc(frame.subarray(2, -2))) throw new Error(`not a request: ${frame.toString('hex')}`);
        const reply = answer(frame);
        if (reply) stream.write(reply);
      }
    });
    stream.on('error', () => {});
  }

  return {
    writes,
    dead,
    serve,
    sender: (address, length) => [...peek(space(SENDER), address, length)],
    card: (port, card, address, length = 1) => [...peek(space(CARD, port - 1, card - 1), address, length)],
    pokeCard: (port, card, address, bytes) => poke(space(CARD, port - 1, card - 1), address, bytes),
    pokeSender: (address, bytes) => poke(space(SENDER), address, bytes),
    /** What it was sent since the last call. */
    sent: () => writes.splice(0),
    hang: (on) => (silent = on),
  };
}

/** The same, on a TCP port of this machine: `{ …, address, drop(), stop() }`. */
export async function startFake(options) {
  const fake = createFake(options);
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket.on('close', () => sockets.delete(socket)));
    fake.serve(socket);
  });
  await new Promise((resolve) => server.listen(options?.port ?? 0, '127.0.0.1', resolve));
  const drop = () => sockets.forEach((socket) => socket.destroy());
  return {
    ...fake,
    port: server.address().port,
    address: `127.0.0.1:${server.address().port}`,
    drop,
    stop: () => (drop(), new Promise((resolve) => server.close(resolve))),
  };
}
