/**
 * MIDI backend: one instance runs on every agent (manifest "instances": "agent"), since a port belongs to a machine.
 * It moves messages and maps nothing: Logic converts and decides.
 *
 * A device is a document `config/midi/<id>` that names a machine, one of its inputs and one of its outputs (either may be
 * empty). That machine opens them, so a rule outlives another computer or another port:
 *
 *   in         what arrives is published on `midi/@in/<id>/…` (messages.js)
 *   out        what is published on `midi/@out/<id>/…`, or given to the command `midi.send`, is sent to the device
 *   timecode   with `timecode`, the device's MIDI Time Code is the lighting's (`dmx/timecode/@qf`). It is asked for, since
 *              the first byte takes a clock that is off
 *
 * `midi/<machine>/status` has the machine's ports and how its devices' are: `open`, `missing` (not plugged in) or `busy`
 * (another program has it: Windows gives a port to one).
 *
 * The system does not say when a device goes. Its connection stays open and is deaf from then on, also when the device
 * is back, so the ports are looked at several times a second: a port that was gone is opened anew. The device has then
 * forgotten its lights and faders, so it is told again what it should show.
 *
 * Every instance hears a command, and the first reply wins: the device's machine sends and answers, and the others
 * answer only for a machine that does not (`offline`).
 */
import { setTimeout as delay } from 'node:timers/promises';
import { fail } from '../../public/codes.js';
import { decode } from '../../public/payload.js';
import { ConsolidationMode, QueryTarget } from '../../public/zenoh.js';
import { createPacer } from '../../sdk/node/pace.js';
import { endsNotes, quarterFrame, read, write } from './messages.js';
import { loadMidi, portsOf } from './native.js';

const DEVICES = 'config/midi/';
const IN = 'midi/@in/';
const OUT = 'midi/@out/';
const TIMECODE = 'dmx/timecode/@qf';
const SIDES = ['input', 'output'];
/** Shorter than any device needs to come back; a look costs microseconds. */
const LOOK_MS = 200;
/** A control is passed on this often: smooth, and half of what Logic takes for a loop. */
const INTERVAL_MS = 20;
/** A fader that moved this recently is still in somebody's hand: where it should go waits. */
const HELD_MS = 250;
/** A port that another program has, and a system without MIDI, are tried again. */
const BUSY_MS = 5000;
const NO_MIDI_MS = 30_000;
/** The machine that sends has answered by then. */
const OTHERS_MS = 1000;
const REPEAT_MS = 5000;
const RECALL_MS = 2000;

export async function activate(ctx) {
  const machine = ctx.instance;
  const known = new Map(); // id → record: every machine's devices
  const devices = new Map(); // id → this machine's: { id, record, input, output, down, moved, shown, off }
  const lookers = { input: null, output: null }; // open nothing: they list the ports
  let ports = { input: [], output: [] };
  let midi = null;
  let error = '';
  let lookAt = 0;
  let published = '';

  const nameOf = (device) => device.record.name || device.id;
  /** For the operators: something a rule sent had no effect. A fader that is refused is refused fifty times a second. */
  const said = new Map(); // text → when
  const refused = (what, err, address) => {
    const text = `${what}: ${err.message}`;
    const now = performance.now();
    if (now - (said.get(text) ?? -Infinity) < REPEAT_MS) return;
    if (said.size > 200) said.clear();
    said.set(text, now);
    ctx.events.error('error', text, { code: err.code, address });
  };

  // ── in ──
  const incoming = createPacer({ interval: INTERVAL_MS, send: (key, value) => ctx.bus.publish(IN + key, value) });

  function receive(device, bytes) {
    const quarter = quarterFrame(bytes);
    if (quarter !== null) {
      if (device.record.timecode === true) ctx.bus.publish(TIMECODE, quarter);
      return;
    }
    for (const { key, value, position } of read(bytes)) {
      if (key.startsWith('note/')) {
        if (value) device.down.add(key);
        else device.down.delete(key);
      }
      if (position) device.moved.set(key, performance.now());
      incoming.push(`${device.id}/${key}`, value, { position });
    }
    if ((bytes[0] & 0xf0) === 0xb0 && endsNotes(bytes[1])) release(device, `note/${(bytes[0] & 0x0f) + 1}/`);
  }

  /** Notes that nobody will let go any more: what a rule does while a key is down must end. */
  function release(device, prefix = 'note/') {
    for (const key of [...device.down]) {
      if (!key.startsWith(prefix)) continue;
      device.down.delete(key);
      incoming.push(`${device.id}/${key}`, 0);
    }
  }

  // ── out ──
  const transmit = (device, bytes) => device.output.port?.sendMessage(Buffer.from(bytes));
  const outgoing = createPacer({
    interval: INTERVAL_MS,
    send: (_key, { device, bytes, failed }) => {
      try {
        transmit(device, bytes);
      } catch (err) {
        failed(err);
      }
    },
  });

  /** What a rule wants on a device. One that is not there now is told when it is, if it lasts. */
  function show(device, key, value) {
    const failed = (err) => refused(`${nameOf(device)} ${key}`, err, `${OUT}${device.id}/${key}`);
    try {
      const { bytes, position, lasts } = write(key, value);
      if (lasts) device.shown.set(key, bytes);
      if (!device.record.output) throw fail('invalid', 'the device has no output chosen');
      if (!device.output.port && !lasts) throw fail('offline', 'the device is not connected');
      outgoing.push(`${device.id}/${key}`, { device, bytes, failed }, { position, until: () => (device.moved.get(key) ?? -Infinity) + HELD_MS });
    } catch (err) {
      failed(err);
    }
  }

  /** What rules have written before this instance ran: whoever writes a stream answers its last value (ext/logic). */
  function recall(device) {
    const prefix = `${OUT}${device.id}/`;
    const take = (reply) => {
      const sample = reply.result();
      if (typeof sample.keyexpr !== 'function' || devices.get(device.id) !== device) return;
      const key = String(sample.keyexpr()).slice(prefix.length);
      if (device.shown.has(key)) return; // newer
      try {
        const { bytes, lasts } = write(key, decode(sample.payload().toBytes(), sample.encoding()));
        if (!lasts) return;
        device.shown.set(key, bytes);
        transmit(device, bytes);
      } catch {
        /* refused when it was written */
      }
    };
    ctx.session()?.get(`${prefix}**`, { target: QueryTarget.ALL, consolidation: ConsolidationMode.NONE, timeout: RECALL_MS, handler: [take, () => {}] })?.catch?.((err) => ctx.warn(`${nameOf(device)}: ${err.message}`));
  }

  // ── a device's ports ──
  function close(device, side) {
    device[side].port?.destroy();
    device[side].port = null;
    if (side === 'input') release(device);
  }

  function open(device, side, { index, raw }) {
    const at = device[side];
    at.raw = raw;
    try {
      const port = side === 'input' ? new midi.Input((_seconds, bytes) => at.port === port && receive(device, bytes)) : new midi.Output();
      at.port = port;
      if (side === 'input') port.ignoreTypes(true, false, true); // not system exclusive nor active sensing, but timecode
      port.openPort(index);
      // A device that came or went in this very moment gave the number to another one.
      if (lookers[side].getPortName(index) !== raw) throw new Error('the ports changed');
      if (side === 'output') for (const bytes of device.shown.values()) transmit(device, bytes);
      return 'open';
    } catch (err) {
      close(device, side);
      at.retryAt = performance.now() + BUSY_MS;
      ctx.warn(`${nameOf(device)}: cannot open "${device.record[side]}": ${err.message}`);
      return 'busy';
    }
  }

  function settle(device, side) {
    const at = device[side];
    const name = device.record[side];
    const found = name ? ports[side].find((p) => p.name === name) : null;
    if (at.port && found?.raw !== at.raw) close(device, side);
    if (!found) {
      at.state = name ? 'missing' : null;
      at.retryAt = 0;
    } else if (!at.port && performance.now() >= at.retryAt) at.state = open(device, side, found);
  }

  const stateOf = (device) => Object.fromEntries(SIDES.filter((side) => device.record[side]).map((side) => [side, (lookers.input && device[side].state) || 'missing']));

  // ── the machine's ports ──
  function look() {
    const now = performance.now();
    if (!lookers.input && now >= lookAt) {
      lookAt = now + NO_MIDI_MS;
      try {
        midi ??= loadMidi();
        lookers.output = new midi.Output();
        lookers.input = new midi.Input(() => {});
        error = '';
      } catch (err) {
        if (error !== err.message) ctx.warn(`no MIDI on this machine: ${err.message}`);
        error = err.message;
      }
    }
    if (lookers.input) {
      ports = { input: portsOf(lookers.input), output: portsOf(lookers.output) };
      for (const device of devices.values()) for (const side of SIDES) settle(device, side);
    }
    const status = {
      state: error ? 'error' : 'ready',
      ...(error && { error }),
      inputs: ports.input.map((p) => p.name),
      outputs: ports.output.map((p) => p.name),
      devices: Object.fromEntries([...devices.values()].map((d) => [d.id, stateOf(d)])),
    };
    const text = JSON.stringify(status);
    if (text === published) return;
    published = text;
    ctx.params.set(`midi/${machine}/status`, status).catch((err) => {
      published = '';
      ctx.warn(`status: ${err.message}`);
    });
  }

  const offDevices = ctx.kv.watch(`${DEVICES}*`, (key, record) => {
    const id = key.slice(DEVICES.length);
    const device = devices.get(id);
    if (record && typeof record === 'object') known.set(id, record);
    else known.delete(id);
    if (known.get(id)?.machine !== machine) {
      if (!device) return;
      device.off();
      for (const side of SIDES) close(device, side);
      devices.delete(id);
    } else if (device) {
      // Only another port interrupts what is played, not a new name.
      for (const side of SIDES) {
        if (record[side] === device.record[side]) continue;
        close(device, side);
        device[side].retryAt = 0;
      }
      device.record = record;
    } else {
      const side = () => ({ port: null, raw: '', state: null, retryAt: 0 });
      const made = { id, record, input: side(), output: side(), down: new Set(), moved: new Map(), shown: new Map(), off: null };
      const prefix = `${OUT}${id}/`;
      made.off = ctx.bus.subscribe(`${prefix}**`, (value, k) => show(made, k.slice(prefix.length), value));
      devices.set(id, made);
      recall(made);
    }
  });
  await offDevices.ready;

  await ctx.commands.registerAll({
    send: async ({ device: id, message, value }) => {
      const record = known.get(id);
      if (!record) throw fail('not-found', `no MIDI device "${id}"`);
      const device = devices.get(id);
      if (!device) {
        await delay(OTHERS_MS);
        throw fail('offline', `${record.machine || 'no machine'} does not send for ${record.name || id}`);
      }
      const { bytes, lasts } = write(message, value);
      if (!device.record.output) throw fail('invalid', `${nameOf(device)} has no output chosen`);
      if (!device.output.port) throw fail('offline', `${nameOf(device)} is not connected`);
      if (lasts) device.shown.set(message, bytes);
      // Past the pacer's wait, and in place of what a rule still has waiting there, which is older.
      outgoing.push(`${id}/${message}`, {
        device,
        bytes,
        failed: (err) => {
          throw fail('failed', `${nameOf(device)}: ${err.message}`);
        },
      });
    },
  });

  /** For the Rundown's show check: what this machine does not reach now. */
  ctx.bus.serve(`midi/${machine}/@check`, () => {
    if (!devices.size) return [];
    if (error) return [{ code: 'no-midi', machine, error }];
    return [...devices.values()].flatMap((device) => {
      const states = Object.values(stateOf(device));
      const worst = !states.length ? 'incomplete' : ['missing', 'busy'].find((s) => states.includes(s));
      return worst ? [{ code: `device-${worst}`, machine, device: nameOf(device) }] : [];
    });
  });

  look();
  const timer = setInterval(look, LOOK_MS);

  return () => {
    clearInterval(timer);
    offDevices();
    for (const device of devices.values()) {
      device.off();
      for (const side of SIDES) close(device, side);
    }
    for (const side of SIDES) lookers[side]?.destroy();
    incoming.close();
    outgoing.close();
  };
}
