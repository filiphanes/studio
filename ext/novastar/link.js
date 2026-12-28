/**
 * The ways to a processor: Ethernet, its USB port, or a serial port. The protocol is the same on all of them, and what comes out
 * of `openLink` is too. The protocol and the USB transport are the vendored library's (THIRD_PARTY.md); USB and serial load a
 * native library, on first use, so a machine without it still has Ethernet.
 *
 *   address  192.168.0.10[:5200]          Ethernet
 *            usb                          the one processor on this machine's USB ports
 *            usb:<path>                   that one of several, as `findUsb` lists them
 *            COM4, /dev/tty…, serial:…    a serial port: processors whose USB port is a serial converter, or RS-232
 */
import dgram from 'node:dgram';
import net from 'node:net';
import os from 'node:os';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { fail } from '@studio/codes';

export const nova = createRequire(import.meta.url)('./vendor/novastar-3.5.0/novastar.cjs');

export const TCP_PORT = 5200;
const UDP_PORT = 3800;
const CONNECT_MS = 3000;
const BAUD = 115_200;
const WAKE_MS = 20;
/** USB to serial converters that processors have inside: a Silicon Labs CP210x. Other devices have the same one. */
const isConverter = ({ vendorId, productId }) => /^10c4$/i.test(vendorId ?? '') && /^ea60$/i.test(productId ?? '');

/** An address as { kind, … }, or null. */
export function parseAddress(address) {
  const text = String(address ?? '').trim();
  const usb = /^usb(?::(.+))?$/i.exec(text);
  if (usb) return { kind: 'usb', path: usb[1]?.trim() ?? null };
  const serial = /^(?:serial:\s*(\S+)|(COM\d+)|(\/dev\/\S+))$/i.exec(text);
  if (serial) return { kind: 'serial', path: serial[1] ?? serial[2]?.toUpperCase() ?? serial[3] };
  const host = /^([A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(text);
  const port = Number(host?.[2] ?? TCP_PORT);
  return host && port > 0 && port < 65536 ? { kind: 'network', host: host[1].toLowerCase(), port } : null;
}

/** A native library, or an error that says what is missing. */
function native(load, what) {
  try {
    return load();
  } catch (err) {
    throw fail('unsupported', `no ${what} on this machine (${process.platform}-${process.arch}): ${err.message}`);
  }
}
const usbOf = () => native(nova.loadUsb, 'USB library');
const serialOf = () => native(nova.loadSerialPort, 'serial port library');

/** `{ session, closed, close() }`: `closed` resolves with the reason once it is gone, however it went. */
function link(session, closed, close) {
  return { session, closed, close };
}

async function openNetwork({ host, port }) {
  const socket = net.connect({ host, port, noDelay: true, keepAlive: true, keepAliveInitialDelay: 10_000 });
  const gone = Promise.withResolvers();
  let reason = 'the processor closed the connection';
  socket.on('error', (err) => (reason = err.message));
  socket.once('close', () => gone.resolve(reason));
  const slow = setTimeout(() => socket.destroy(new Error('no answer')), CONNECT_MS);
  await Promise.race([new Promise((resolve) => socket.once('connect', resolve)), gone.promise.then((why) => Promise.reject(fail('offline', why)))]).finally(() => clearTimeout(slow));
  return link(new nova.Session(new nova.Connection(socket, { serial: true })), gone.promise, () => socket.destroy());
}

async function openSerial({ path }) {
  const SerialPort = serialOf();
  const port = new SerialPort({ path, baudRate: BAUD, autoOpen: false, lock: true });
  const gone = Promise.withResolvers();
  let reason = 'the serial port was closed';
  port.on('error', (err) => (reason = err.message));
  port.once('close', (err) => gone.resolve(err?.message ?? reason));
  await new Promise((resolve, reject) => port.open((err) => (err ? reject(fail('offline', err.message)) : resolve())));
  // On macOS a tty with something to read does not wake Node (seen on a pseudo-terminal, with serialport alone): a timer does.
  const wake = process.platform === 'darwin' ? setInterval(() => {}, WAKE_MS) : null;
  gone.promise.then(() => clearInterval(wake));
  // 4 KB, the largest write there is, takes 0.4 s at this speed.
  return link(new nova.Session(new nova.Connection(port, { serial: true, timeout: 2000 })), gone.promise, () => port.isOpen && port.close(() => {}));
}

async function openUsb({ path }) {
  const { usb, findUsbDevices } = usbOf();
  const found = findUsbDevices().map((device) => device.path);
  if (path === null && !found.length) {
    const converters = (await serialPorts()).filter(isConverter);
    if (converters.length === 1) return openSerial(converters[0]);
    throw fail('offline', converters.length ? `there are several serial converters: give the port of one (${converters.map((p) => p.path).join(', ')})` : 'no processor on USB');
  }
  if (path === null && found.length > 1) throw fail('invalid', `there are several processors on USB: ${found.map((p) => `usb:${p}`).join(', ')}`);
  const at = path ?? found[0];
  if (!found.includes(at)) throw fail('offline', `no processor on USB at ${at}`);
  const session = await usb.open(at);
  const { stream } = session.connection;
  const gone = Promise.withResolvers();
  let reason = 'the USB cable was unplugged';
  stream.on('error', (err) => (reason = err.message));
  if (stream.destroyed) gone.resolve(reason);
  stream.once('close', () => gone.resolve(reason));
  return link(session, gone.promise, () => usb.close(at).catch(() => {}));
}

/** Opens what `parseAddress` returned; throws with a reason an operator can use. Nothing is sent. */
export const openLink = (target) => ({ network: openNetwork, usb: openUsb, serial: openSerial })[target.kind](target);

const serialPorts = () => serialOf().list();

/**
 * The processors on this machine's USB ports, `[{ address, kind, model? }]`. A native one is asked for its model, which only reads; one that
 * is in use is listed without. A serial converter may belong to any device, so it is listed and not opened.
 */
export async function findUsb(warn = () => {}) {
  const lists = await Promise.all([
    (async () => {
      const { findUsbDevices, discoverUsbDevices } = usbOf();
      const models = new Map((await discoverUsbDevices({ timeout: 800 })).map(({ path, model }) => [path, model]));
      return findUsbDevices().map(({ path }) => ({ address: `usb:${path}`, kind: 'usb', ...(models.has(path) && { model: models.get(path) }) }));
    })(),
    (async () => (await serialPorts()).filter(isConverter).map(({ path }) => ({ address: path, kind: 'serial' })))(),
  ].map((list) => list.catch((err) => (warn(err.message), []))));
  return lists.flat();
}

/** The IPv4 broadcast address of every network this machine is on. */
function broadcastAddresses() {
  const out = new Set();
  for (const { family, internal, address, netmask } of Object.values(os.networkInterfaces()).flat())
    if (family === 'IPv4' && !internal) {
      const mask = netmask.split('.').map(Number);
      out.add(address.split('.').map((part, i) => (Number(part) & mask[i]) | (~mask[i] & 255)).join('.'));
    }
  return [...out];
}

/** The processors that answer NovaStar's search on the networks of this machine: `[{ address, kind }]`. */
export async function findNetwork(warn = () => {}, hosts = broadcastAddresses()) {
  const found = new Set();
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  try {
    socket.on('message', (msg, from) => msg.toString('latin1', 0, 8) === 'rpProMI:' && found.add(from.address));
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(UDP_PORT, resolve); // they answer to this port, not to the one that asked
    });
    socket.on('error', (err) => warn(`search: ${err.message}`));
    socket.setBroadcast(true);
    for (const host of hosts) socket.send('rqProMI:', UDP_PORT, host, (err) => err && warn(`search on ${host}: ${err.message}`));
    await delay(1000);
  } finally {
    socket.close();
  }
  return [...found].map((address) => ({ address, kind: 'network' }));
}
