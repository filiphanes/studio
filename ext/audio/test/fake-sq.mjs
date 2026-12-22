/**
 * An SQ on loopback, written from "SQ MIDI Protocol" issue 5 and not from the driver. Parameters are the document's hex pairs
 * (`'40 00'` is Ip1 to LR), values the number of their two data bytes.
 *
 *   const desk = await startSq({ channel: 1…16, law: 'linear' | 'audio', running })        running: uses running status
 *   desk.get('40 00'), desk.change('40 00', [0x76, 0x5c]), desk.sets [[parameter, value]], desk.scene(n), desk.drop(), desk.stop()
 */
import net from 'node:net';

const hex = (n) => n.toString(16).padStart(2, '0').toUpperCase();

export async function startSq({ port = 0, channel = 1, law = 'linear', running = false } = {}) {
  const ZERO = law === 'linear' ? 0x76 * 128 + 0x5c : 0x62 * 128;
  const store = new Map();
  const sets = [];
  const scenes = [];
  const clients = new Set();
  let frozen = false;
  /** Masters and faders stand at 0 dB, sends are off, pans in the middle. */
  const read = (id) => {
    if (!store.has(id)) {
      const msb = parseInt(id.slice(0, 2), 16);
      const lsb = parseInt(id.slice(3), 16);
      store.set(id, msb === 0x4f || (msb === 0x40 && lsb < 0x44) ? ZERO : msb >= 0x50 && msb < 0x60 ? 0x3f * 128 + 0x7f : 0);
    }
    return store.get(id);
  };
  const cc = 0xb0 | (channel - 1);
  const message = (id) => {
    const v = read(id);
    const pairs = [[0x63, parseInt(id.slice(0, 2), 16)], [0x62, parseInt(id.slice(3), 16)], [0x06, v >> 7], [0x26, v & 127]];
    return Buffer.from(pairs.flatMap(([c, d], i) => (running && i ? [c, d] : [cc, c, d])));
  };
  const broadcast = (bytes, except) => {
    for (const c of clients) if (c !== except && !frozen) c.write(bytes);
  };
  const server = net.createServer({ noDelay: true }, (socket) => {
    clients.add(socket);
    let status = 0;
    let args = [];
    let id = [null, null];
    let coarse = 0;
    let bank = 0;
    socket.on('error', () => {});
    socket.on('close', () => clients.delete(socket));
    socket.on('data', (data) => {
      if (frozen) return;
      for (const b of data) {
        if (b & 0x80) {
          status = b;
          args = [];
          continue;
        }
        args.push(b);
        if (status === (0xc0 | (channel - 1))) {
          scenes.push(bank * 128 + b + 1);
          args = [];
          continue;
        }
        if (args.length < 2) continue;
        const [control, value] = args;
        args = [];
        if (status !== cc) continue; // another channel is another device
        const param = id.map((n) => (n === null ? '??' : hex(n))).join(' ');
        if (control === 0x00) bank = value;
        if (control === 0x63) id = [value, null];
        if (control === 0x62) id[1] = value;
        if (control === 0x06) coarse = value;
        if (control === 0x26) {
          store.set(param, coarse * 128 + value);
          sets.push([param, coarse * 128 + value]);
          broadcast(message(param), socket);
        }
        if (control === 0x60 && value === 0x7f) socket.write(message(param));
      }
    });
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const drop = () => clients.forEach((c) => c.destroy());
  return {
    port: server.address().port,
    address: `127.0.0.1:${server.address().port}`,
    sets,
    scenes,
    get: read,
    change(id, [msb, lsb]) {
      store.set(id, msb * 128 + lsb);
      broadcast(message(id));
    },
    scene: (n) => broadcast(Buffer.from([cc, 0x00, (n - 1) >> 7, 0xc0 | (channel - 1), (n - 1) & 127])),
    drop,
    freeze: () => (frozen = true),
    thaw: () => (frozen = false),
    async stop() {
      drop();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
