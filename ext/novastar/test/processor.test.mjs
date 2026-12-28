/** One processor over TCP and over a bare stream, without a hub: processor.js and link.js against a simulated one. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { Duplex, duplexPair } from 'node:stream';
import { describe, test } from 'node:test';
import { autoWire, grid, sameLayout, wire } from '../layout.js';
import { nova, openLink, parseAddress } from '../link.js';
import { cabinetsOf, createProcessor, screenOf } from '../processor.js';
import { startFake, createFake } from './fake-processor.mjs';

/** The part of ctx.params and ctx.files that a processor uses. */
function stand() {
  const kv = new Map();
  const files = new Map();
  return {
    kv,
    files,
    get: (name) => kv.get(`novastar/led/${name}`),
    params: { get: (key) => kv.get(key), set: async (key, value) => void kv.set(key, structuredClone(value)), delete: async (key) => void kv.delete(key) },
    fileApi: { put: async (path, body) => void files.set(path, Buffer.from(body)), url: (path) => `/files/novastar/${path}` },
  };
}
const until = async (test, what) => {
  for (let i = 0; i < 400; i++, await new Promise((r) => setTimeout(r, 25))) if (test()) return;
  assert.fail(`timed out: ${what}`);
};
async function connected(t, options, open) {
  const fake = await startFake(options);
  const at = stand();
  const warnings = [];
  const processor = createProcessor('led', { params: at.params, files: at.fileApi, log() {}, warn: (text) => warnings.push(text), ...(open && { open }) });
  t.after(async () => {
    await processor.stop();
    await fake.stop();
  });
  await processor.use({ name: 'LED', address: fake.address }, parseAddress(fake.address));
  await until(() => at.get('status')?.state === 'online', `online: ${JSON.stringify(at.get('status'))} ${warnings}`);
  const edit = (cabinets) => at.params.set('novastar/led/layout', { cabinets });
  return { fake, processor, edit, warnings, ...at };
}
/** A pseudo-terminal that leads to a TCP port. */
const BRIDGE = `
import os, pty, socket, sys, threading, tty
net = socket.create_connection(('127.0.0.1', int(sys.argv[1])))
ours, theirs = pty.openpty()
tty.setraw(theirs)
print(os.ttyname(theirs), flush=True)
def up():
    while True: net.sendall(os.read(ours, 4096))
threading.Thread(target=up, daemon=True).start()
while True:
    data = net.recv(4096)
    if not data: break
    os.write(ours, data)
`;
const NO_PTY = process.platform === 'win32' || spawnSync('python3', ['-c', 'import pty']).status !== 0;

const set = (processor, name, value) => processor.change(name, value, {});

// Each has a processor of its own, and connecting waits 1.5 s for a second one in the chain.
describe('one processor', { concurrency: true }, () => {
  test('addresses: Ethernet, USB and serial ports', () => {
    assert.deepEqual(parseAddress(' 192.168.0.10 '), { kind: 'network', host: '192.168.0.10', port: 5200 });
    assert.deepEqual(parseAddress('LED.local:5201'), { kind: 'network', host: 'led.local', port: 5201 });
    assert.deepEqual(parseAddress('usb'), { kind: 'usb', path: null });
    assert.deepEqual(parseAddress('usb:USB@1-2.3'), { kind: 'usb', path: 'USB@1-2.3' });
    assert.deepEqual(parseAddress('com4'), { kind: 'serial', path: 'COM4' });
    assert.deepEqual(parseAddress('/dev/tty.SLAB_USBtoUART'), { kind: 'serial', path: '/dev/tty.SLAB_USBtoUART' });
    assert.deepEqual(parseAddress('serial:/dev/ttyUSB0'), { kind: 'serial', path: '/dev/ttyUSB0' });
    for (const wrong of ['', 'a b', '1.2.3.4:99999', '1.2.3.4:0', null]) assert.equal(parseAddress(wrong), null);
  });

  test('the USB and serial libraries load on this machine, and say when nothing is there', async () => {
    assert.ok(Array.isArray(nova.loadUsb().findUsbDevices()));
    await assert.rejects(openLink(parseAddress('usb:USB@99-9')), (err) => err.code === 'offline');
    await assert.rejects(openLink(parseAddress('/dev/tty-no-such-port')), (err) => err.code === 'offline');
  });

  test('connecting reads and never writes', async (t) => {
    const { fake, get } = await connected(t);
    assert.deepEqual(fake.writes, []);
    const { model, vx, ports, cards } = get('status');
    assert.deepEqual({ model, vx, ports, cards }, { model: 'VX400', vx: true, ports: 4, cards: true });
    assert.deepEqual([get('display'), get('test'), get('brightness'), get('labels')], ['normal', 'off', 50, false]);
  });

  test('brightness, black, freeze, test pictures and labels reach every card', async (t) => {
    const { fake, processor, get } = await connected(t, { cards: { 1: 2, 2: 2 } });
    const picture = (port, card) => fake.card(port, card, 0x02000100, 3);
    await set(processor, 'brightness', 100);
    assert.deepEqual([fake.card(1, 1, 0x02000001), fake.card(2, 2, 0x02000001), get('brightness')], [[255], [255], 100]);
    await set(processor, 'test', 'red');
    assert.deepEqual([picture(2, 2), get('test')], [[0, 2, 0], 'red']);
    await set(processor, 'display', 'black');
    assert.deepEqual([picture(1, 2), get('display'), get('test')], [[0xff, 2, 0], 'black', 'red']);
    await set(processor, 'test', 'off');
    assert.deepEqual([picture(1, 2), get('display')], [[0xff, 0, 0], 'black']);
    await set(processor, 'display', 'freeze');
    assert.deepEqual([picture(1, 1), get('display')], [[0, 0, 0xff], 'freeze']);
    await set(processor, 'test', 'white');
    assert.deepEqual([picture(1, 1), get('display')], [[0, 5, 0], 'normal']);
    await set(processor, 'labels', true);
    assert.equal(get('labels'), true);
    await set(processor, 'labels', false);
    assert.equal(get('labels'), false);
  });

  test('a picture of the VX processor crosses the screen, and ends the one of the cards', async (t) => {
    const { fake, processor, get } = await connected(t);
    await set(processor, 'test', 'blue');
    await set(processor, 'test', 'grid');
    assert.deepEqual([fake.sender(0x13000004, 2), fake.card(1, 1, 0x02000101), get('test')], [[6, 0x14], [0], 'grid']);
    await set(processor, 'test', 'off');
    assert.deepEqual([fake.sender(0x13000004, 2), get('test')], [[3, 0], 'off']);
    await processor.preset(3);
    assert.deepEqual(fake.sender(0x13510100, 1), [2]);
    await assert.rejects(processor.preset(11), { code: 'invalid' });
  });

  test('the picture of a VX is placed on the screen, and its place is read back', async (t) => {
    const { fake, processor, get } = await connected(t);
    assert.deepEqual(get('layer'), { x: 0, y: -21, width: 1024, height: 576 });
    await set(processor, 'layer', { x: -7, y: 300, width: 640, height: 360 });
    assert.deepEqual([fake.sender(0x13020015, 16), get('layer')], [[0xf9, 0xff, 0xff, 0xff, 0x2c, 1, 0, 0, 0x80, 2, 0, 0, 0x68, 1, 0, 0], { x: -7, y: 300, width: 640, height: 360 }]);
  });

  test('another model has the pictures of its cards and no more', async (t) => {
    const { processor, get } = await connected(t, { model: 0x1107 });
    assert.equal(get('status').model, 'MCTRL660 PRO');
    assert.throws(() => processor.checkSet('test', 'grid'), { code: 'unsupported' });
    assert.throws(() => processor.checkSet('layer', { x: 0, y: 0, width: 64, height: 64 }), { code: 'unsupported' });
    assert.equal(get('layer'), undefined);
    processor.checkSet('test', 'red');
    await assert.rejects(processor.preset(1), { code: 'unsupported' });
  });

  test('an arrangement is sent, read back and saved', async (t) => {
    const { fake, processor, edit, get, files } = await connected(t, { cards: { 1: 5, 2: 4 } });
    const wall = autoWire(grid({ cols: 4, rows: 2, width: 128, height: 256 }), { ports: 4, corner: 'topLeft', limit: 4 * 128 * 256 });
    await edit(wall);
    assert.deepEqual(await processor.send(), { backup: null, missing: [] }); // it had none
    assert.ok(sameLayout(get('device').cabinets, wall));
    assert.equal(get('status').unsaved, true);
    assert.deepEqual(processor.problems().map((p) => p.code), ['unsaved']);
    await processor.save();
    assert.equal(get('status').unsaved, false);
    assert.equal(fake.sent().filter(({ type, address }) => type === 1 && address === 0x01000011).length, 8, 'every card saved its settings');

    // What was saved is what it says when it is read anew.
    await processor.read();
    assert.ok(sameLayout(get('device').cabinets, wall), JSON.stringify(get('device').cabinets));

    // Another one: the one it had is in a file first.
    const other = wire(wall, [7], 1);
    await edit(other);
    assert.deepEqual(processor.problems().map((p) => p.code), ['unsent']);
    const { backup } = await processor.send();
    assert.match(backup, /^arrangements\/LED \d{4}-/);
    assert.ok(sameLayout(cabinetsOf(nova.decodeScreenConfig(files.get(backup)).screens), wall));
  });

  test('an irregular arrangement survives the processor too', async (t) => {
    const { processor, edit, get } = await connected(t, { cards: { 1: 5 } });
    const stairs = Array.from({ length: 5 }, (_, i) => ({ x: i * 100, y: i * 37, width: 100, height: 64, port: 1, card: i + 1 }));
    await edit(stairs);
    await processor.send();
    await processor.save();
    await processor.read();
    assert.ok(sameLayout(get('device').cabinets, stairs), JSON.stringify(get('device').cabinets));
  });

  test('a grid with a hole in it is a grid', () => {
    const wall = autoWire(grid({ cols: 3, rows: 2, width: 64, height: 64 }).filter((_, i) => i !== 4));
    assert.ok(sameLayout(cabinetsOf([screenOf(wall)]), wall));
    assert.equal(screenOf(wall).ScannerRegionList.length, 6);
  });

  test('what cannot work is refused before anything is written', async (t) => {
    const { fake, processor, edit } = await connected(t);
    await assert.rejects(processor.send(), { code: 'invalid' });
    await edit(grid({ cols: 2, rows: 1, width: 64, height: 64 }));
    await assert.rejects(processor.send(), /no cabinet has a cable/);
    await edit([{ x: 0, y: 0, width: 64, height: 64, port: 5, card: 1 }]);
    await assert.rejects(processor.send(), /port/);
    await assert.rejects(processor.save(), { code: 'invalid' });
    await assert.rejects(async () => processor.configure(Buffer.from('nonsense'), { all: true }), { code: 'invalid' });
    assert.deepEqual(fake.writes, []);
  });

  test('a check says how each card is, and which do not answer', async (t) => {
    const { fake, processor, edit, get } = await connected(t, { cards: { 1: 3 } });
    await edit(autoWire(grid({ cols: 3, rows: 1, width: 64, height: 64 }), { corner: 'topLeft' }));
    await processor.send();
    fake.dead.add('1/3');
    const check = processor.check();
    await until(() => get('cards')?.list.length === 2, 'the two that answered, while the third is waited for');
    assert.equal(get('job')?.what, 'check');
    assert.deepEqual(await check, { cards: 3, missing: 1 });
    const { list } = get('cards');
    assert.deepEqual(list.map(({ port, card, ok, temperature, voltage, bitErrors }) => [port, card, ok, temperature, voltage, bitErrors]), [[1, 1, true, 35, 5, 0], [1, 2, true, 35.5, 5, 1], [1, 3, false, undefined, undefined, undefined]]);
    assert.deepEqual(processor.problems().find((p) => p.code === 'missing'), { code: 'missing', processor: 'LED', cards: '1·3' });
    // The next check keeps what is known of a card until it is asked again.
    fake.dead.clear();
    fake.dead.add('1/1');
    const lists = [];
    const again = processor.check();
    const watch = setInterval(() => lists.push(get('cards').list.length), 5);
    await again;
    clearInterval(watch);
    assert.ok(lists.every((n) => n === 3));
    assert.deepEqual(get('cards').list.map(({ ok }) => ok), [false, true, true]);
    fake.dead.clear();
    fake.dead.add('1/3');
    assert.deepEqual(await processor.save(), { missing: ['1·3'] });
  });

  test('an unfinished screen is sent and saved: cabinets without a cable stay behind, cards that are missing are left out', async (t) => {
    const { fake, processor, edit, get } = await connected(t, { model: 0x620e, cards: { 1: 1 } });
    const wall = autoWire(grid({ cols: 3, rows: 1, width: 128, height: 64, x: 700, y: 300 }), { corner: 'topLeft' });
    await edit([...wall, { x: 0, y: 0, width: 64, height: 64 }]);
    assert.deepEqual(await processor.send(), { backup: null, missing: ['1·2', '1·3'] });
    const told = fake.sent().filter(({ type }) => type === 1);
    assert.ok(told.length > 0 && told.every(({ card }) => card === 0), 'only the card that is there is told its size');
    assert.deepEqual(processor.problems().map((p) => p.code), ['unsaved']);
    assert.deepEqual(await processor.save(), { missing: ['1·2', '1·3'] });
    await processor.read();
    assert.ok(sameLayout(get('device').cabinets, wall), 'at its place in the picture');
    await set(processor, 'brightness', 50); // the connection is as it was
  });

  test('cards that take a moment did take it, and those that never do did not', async (t) => {
    const slow = await connected(t, { lag: 80 });
    await set(slow.processor, 'brightness', 30);
    assert.deepEqual([slow.fake.card(1, 4, 0x02000001), slow.get('brightness')], [[77], 30]);
    const never = await connected(t, { stubborn: true });
    await assert.rejects(set(never.processor, 'brightness', 30), { code: 'failed' });
  });

  test('what is done on the front panel of a VX is mirrored, and can be ended from here', async (t) => {
    const { fake, processor, get } = await connected(t);
    fake.pokeSender(0x13000004, [6, 0x15]);
    await until(() => get('test') === 'crosshatch', 'the picture');
    fake.pokeSender(0x13000004, [5, 0]);
    await until(() => get('display') === 'black', 'black');
    assert.equal(get('test'), 'off');
    await set(processor, 'display', 'normal');
    assert.deepEqual([fake.sender(0x13000004, 2), get('display')], [[3, 0], 'normal']);
  });

  test('a VX without cards is black, frozen and shows its own pictures by itself', async (t) => {
    const { fake, processor, get } = await connected(t, { model: 0x620e, cards: {} });
    assert.deepEqual([get('status').cards, get('display'), get('test'), get('brightness'), get('labels')], [false, 'normal', 'off', undefined, undefined]);
    for (const [name, value, bytes] of [['test', 'chess', [6, 7]], ['display', 'normal', [6, 7]], ['test', 'off', [3, 0]], ['display', 'freeze', [4, 0]], ['display', 'black', [5, 0]], ['test', 'off', [5, 0]], ['display', 'normal', [3, 0]]]) {
      await set(processor, name, value);
      assert.deepEqual([fake.sender(0x13000004, 2), get(name)], [bytes, value], `${name} ${value}`);
    }
    await assert.rejects(set(processor, 'test', 'red'), { code: 'timeout' });
    await assert.rejects(set(processor, 'brightness', 50), { code: 'timeout' });
  });

  test('without cards nothing is claimed of the picture', async (t) => {
    const { processor, get } = await connected(t, { model: 0x1107, cards: {} });
    assert.equal(get('status').cards, false);
    assert.equal(get('display'), undefined);
    await assert.rejects(set(processor, 'display', 'black'), { code: 'timeout' });
  });

  test('it is offline when the processor goes, and nothing is sent when it is back', async (t) => {
    const { fake, processor, get, edit } = await connected(t);
    await edit(autoWire(grid({ cols: 1, rows: 1, width: 64, height: 64 })));
    fake.drop();
    await until(() => get('status').state !== 'online', 'offline');
    assert.throws(() => processor.checkSet('display', 'black'), { code: 'offline' });
    processor.checkSet('layout', {}); // editing goes on
    await until(() => get('status').state === 'online', 'online again');
    assert.deepEqual(fake.writes, []);
  });

  test('the same protocol on another stream: a serial port or USB', async (t) => {
    const fake = createFake({ cards: { 1: 2 } });
    const open = async () => {
      const [here, there] = duplexPair();
      assert.ok(here instanceof Duplex);
      fake.serve(there);
      const gone = new Promise((resolve) => here.once('close', () => resolve('unplugged')));
      return { session: new nova.Session(new nova.Connection(here, { serial: true })), closed: gone, close: () => here.destroy() };
    };
    const { processor, get } = await connected(t, {}, open);
    await set(processor, 'display', 'black');
    assert.deepEqual([fake.card(1, 2, 0x02000100), get('display')], [[0xff], 'black']);
  });

  test('a serial port, through the serial library', { skip: NO_PTY && 'needs python3 and pseudo-terminals' }, async (t) => {
    const wire = await startFake({ cards: { 1: 2 } });
    const bridge = spawn('python3', ['-c', BRIDGE, String(wire.port)], { stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(() => (bridge.kill(), wire.stop()));
    const port = await new Promise((resolve) => bridge.stdout.once('data', (line) => resolve(String(line).trim())));
    const { processor, edit, get } = await connected(t, {}, () => openLink(parseAddress(port)));
    await set(processor, 'brightness', 20);
    assert.deepEqual([wire.card(1, 2, 0x02000001), get('brightness')], [[51], 20]);
    const wall = autoWire(grid({ cols: 2, rows: 1, width: 128, height: 128 }), { corner: 'topLeft' });
    await edit(wall);
    await processor.send(); // with its 4 KB table
    await processor.save();
    await processor.read();
    assert.ok(sameLayout(get('device').cabinets, wall));
  });
});
