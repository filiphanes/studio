/**
 * OSC backend: one instance runs on every agent (manifest "instances": "agent"), since a UDP port and the way to a
 * device belong to a machine. It moves messages and maps nothing: Logic converts, the Rundown sends.
 *
 *   in    every message this machine receives is published on `osc/@in/<address>`, and two addresses also act:
 *           /set/<key> <value>        asks the key's owner for the value (a `set/<key>` request)
 *           /command/<ext>/<id> …     runs a command
 *   out   a device is a document `config/osc/<id>` that names the machine it is reached from. That machine sends it
 *           what is published on `osc/@out/<id>/<address>`, and what the command `osc.send` is given.
 *
 * Every instance hears a command, and the first reply wins: the device's machine sends and answers, and the others
 * answer only for a machine that does not (`offline`). `osc/<machine>/status` says whether the machine listens.
 * How values and arguments correspond: values.js. How often a fader is passed on: sdk/node/pace.js.
 */
import dgram from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { isIPv4 } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { commandKey, isStateKey } from '../../public/keyexpr.js';
import { fail } from '../../public/codes.js';
import { decodePacket, encode } from '../../sdk/node/osc.js';
import { createPacer } from '../../sdk/node/pace.js';
import { argsOf, commandArg, isPosition, keyOf, valueOf } from './values.js';

const DEVICES = 'config/osc/';
const IN = 'osc/@in/';
const OUT = 'osc/@out/';
/** A fader is passed on this often: smooth, and half of what Logic takes for a loop. */
const INTERVAL_MS = 20;
/** A control that was moved this recently is still in somebody's hand: what it should show waits. */
const HELD_MS = 250;
/** The machine that sends has answered by then. */
const OTHERS_MS = 1000;
const RETRY_MS = 5000;
const NAME_TTL_MS = 30_000;
const REPEAT_MS = 5000;
const COMMAND_TIMEOUT_MS = 10_000;
const HEARD_MAX = 2000;

const isPort = (v) => Number.isInteger(v) && v > 0 && v < 65536;

export async function activate(ctx) {
  const machine = ctx.instance;
  const port = Number(ctx.config.port);
  const devices = new Map(); // id → { id, record, ip, fresh, looking, unsubscribe }
  const inputs = new Map(); // ext → its commands' declarations (catalog/<ext>)
  const heard = new Map(); // "<ip> <address>" → when it was last received
  let closed = false;

  // ── what goes wrong ──
  const said = new Map(); // text → when: a fader that is refused is refused sixty times a second
  const once = (text, say) => {
    const now = performance.now();
    if (now - (said.get(text) ?? -Infinity) < REPEAT_MS) return;
    if (said.size > 200) said.clear();
    said.set(text, now);
    say();
  };
  /** For the operators: something somebody pressed, or a rule sent, had no effect. */
  const refused = (what, err, address) => once(`${what}: ${err.message}`, () => ctx.events.error('error', `${what}: ${err.message}`, { code: err.code, address }));
  /** For the log: something on the network does not speak OSC. */
  const ignored = (text) => once(text, () => ctx.warn(text));

  // ── the socket ──
  let socket = null; // bound to the port
  let spare = null; // sends while the port is somebody else's
  let retry = null;
  const status = (value) => ctx.params.set(`osc/${machine}/status`, { port, ...value }).catch((err) => ctx.warn(`status: ${err.message}`));

  const listen = () =>
    new Promise((settled) => {
      if (!isPort(port)) {
        status({ state: 'error', error: 'port-invalid' });
        return settled();
      }
      const s = dgram.createSocket('udp4');
      s.on('error', (err) => {
        s.close();
        const worked = socket === s;
        socket = null;
        if (!closed) {
          if (!worked) status({ state: 'error', error: err.code === 'EADDRINUSE' ? 'port-in-use' : err.message });
          retry = setTimeout(listen, worked ? INTERVAL_MS : RETRY_MS);
        }
        settled();
      });
      s.on('message', (bytes, from) => {
        const messages = decodePacket(bytes);
        if (!messages) return ignored(`${from.address} sent something that is not OSC`);
        for (const { address, args } of messages) receive(address, args, from.address);
      });
      s.bind(port, ctx.config.host || undefined, () => {
        if (closed) return s.close();
        s.setBroadcast(true);
        socket = s;
        spare?.close();
        spare = null;
        status({ state: 'listening' });
        settled();
      });
    });

  // The port is also where messages are sent from: many devices answer to where a message came from.
  const sender = () => {
    if (socket) return socket;
    if (!spare) {
      spare = dgram.createSocket('udp4');
      spare.on('error', (err) => ctx.warn(`sending: ${err.message}`));
      spare.bind(() => spare?.setBroadcast(true));
    }
    return spare;
  };

  // ── in ──
  const incoming = createPacer({ interval: INTERVAL_MS, send: (key, value) => ctx.bus.publish(IN + key, value) });

  function receive(address, args, ip) {
    const key = keyOf(address);
    if (!key) return ignored(`${ip} sent ${JSON.stringify(address)}, which cannot be a key`);
    if (heard.size >= HEARD_MAX) heard.clear();
    heard.set(`${ip} ${address}`, performance.now());
    const value = valueOf(args);
    incoming.push(key, value, { position: isPosition(value) });
    const [root, ...rest] = key.split('/');
    if (root === 'set') setValue(address, rest.join('/'), value);
    else if (root === 'command') runCommand(address, rest, value);
  }

  function setValue(address, key, value) {
    if (!isStateKey(key)) return refused(address, fail('invalid', 'not the key of a value'));
    if (value === null || value instanceof Uint8Array) return refused(address, fail('invalid', 'needs a value'), key);
    ctx.kv.set(key, value).catch((err) => refused(address, err, key)); // the newest value wins while one is on its way
  }

  function runCommand(address, [ext, id, ...more], value) {
    if (!id || more.length) return refused(address, fail('invalid', 'a command is /command/<extension>/<command>'));
    const arg = commandArg(value, inputs.get(ext)?.[id]?.input);
    if (arg === undefined) return;
    const key = commandKey(`${ext}.${id}`);
    ctx.bus.request(key, arg, { timeout: COMMAND_TIMEOUT_MS }).catch((err) => refused(address, err, key));
  }

  // ── out ──
  /** The device's address: a name is looked up now and then, and the last answer serves meanwhile. */
  function ipOf(device) {
    const { host } = device.record;
    if (isIPv4(host)) return host;
    if (performance.now() >= device.fresh && !device.looking) {
      device.looking = lookup(host, { family: 4 })
        .then(({ address }) => {
          device.fresh = performance.now() + NAME_TTL_MS;
          return (device.ip = address);
        })
        .catch(() => {
          if (device.ip) return device.ip;
          throw fail('failed', `no address for "${host}"`);
        })
        .finally(() => (device.looking = null));
      device.looking.catch(() => {});
    }
    return device.ip ?? device.looking;
  }

  async function transmit(device, address, value, types) {
    const { host, port: to, numbers } = device.record;
    if (!host || !isPort(to)) throw fail('invalid', `${device.record.name || device.id} has no address and port yet`);
    const packet = encode(address, argsOf(value, { numbers, types }));
    const ip = await ipOf(device);
    await new Promise((resolve, reject) => sender().send(packet, to, ip, (err) => (err ? reject(fail('failed', err.message)) : resolve())));
  }

  const outgoing = createPacer({
    interval: INTERVAL_MS,
    send: (_key, { device, address, value }) => transmit(device, address, value).catch((err) => refused(`${device.record.name || device.id} ${address}`, err, OUT + device.id + address)),
  });
  /** Until when a device's own control is in somebody's hand: a motor fader must not pull against it. */
  const heldUntil = (device, address) => (heard.get(`${isIPv4(device.record.host) ? device.record.host : device.ip} ${address}`) ?? -Infinity) + HELD_MS;

  const drop = (id) => {
    devices.get(id)?.unsubscribe?.();
    devices.delete(id);
  };
  const offDevices = ctx.kv.watch(`${DEVICES}*`, (key, record) => {
    const id = key.slice(DEVICES.length);
    drop(id);
    if (!record || typeof record !== 'object') return;
    const device = { id, record, ip: null, fresh: 0, looking: null, unsubscribe: null };
    devices.set(id, device);
    if (record.machine !== machine) return;
    const prefix = `${OUT}${id}`;
    device.unsubscribe = ctx.bus.subscribe(`${prefix}/**`, (value, k) => {
      const address = k.slice(prefix.length);
      if (address) outgoing.push(`${id} ${address}`, { device, address, value }, { position: isPosition(value), until: () => heldUntil(device, address) });
    });
    if (record.host && !isIPv4(record.host)) Promise.resolve(ipOf(device)).catch(() => {}); // known before it is needed
  });

  const offCatalog = ctx.kv.watch('catalog/*', (key, value) => {
    const ext = key.slice('catalog/'.length);
    if (value?.admitted === true) inputs.set(ext, value.manifest?.commands ?? {});
    else inputs.delete(ext);
  });
  await Promise.all([offDevices.ready, offCatalog.ready]);

  await ctx.commands.registerAll({
    send: async ({ device: id, address, args, types }) => {
      const device = devices.get(id);
      if (!device) throw fail('not-found', `no OSC device "${id}"`);
      if (device.record.machine !== machine) {
        await delay(OTHERS_MS);
        throw fail('offline', `${device.record.machine || 'no machine'} does not send for ${device.record.name || id}`);
      }
      if (!keyOf(address)) throw fail('invalid', `${JSON.stringify(address)} is no OSC address`);
      await transmit(device, address, args, types);
    },
  });

  /** For the Rundown's show check: what this machine could not do now. */
  ctx.bus.serve(`osc/${machine}/@check`, async () => {
    const mine = [...devices.values()].filter(({ record }) => record.machine === machine);
    const found = await Promise.all(
      mine.map(async (device) => {
        const { host, port: to, name } = device.record;
        const code = !host || !isPort(to) ? 'device-incomplete' : await Promise.resolve(ipOf(device)).then(() => null, () => 'device-unknown');
        return code && { code, device: name || device.id, host };
      }),
    );
    return [...(socket ? [] : [{ code: 'not-listening', port }]), ...found.filter(Boolean)].map((p) => ({ ...p, machine }));
  });

  await listen();

  return () => {
    closed = true;
    clearTimeout(retry);
    offDevices();
    offCatalog();
    for (const id of [...devices.keys()]) drop(id);
    incoming.close();
    outgoing.close();
    socket?.close();
    spare?.close();
  };
}
