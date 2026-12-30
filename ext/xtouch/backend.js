/**
 * X-Touch backend: a Behringer X-Touch in Xctl mode over Ethernet (UDP port 10111), bound to the studio's values and
 * commands.
 *
 * A binding is a document `xtouch/bind/<id>`: a `control` (controls.js) and a `key` (a KV value), a `command`, or both
 * for a button whose LED shows a value while it runs a command. Faders and dials write their `key` in the range
 * `min`..`max` (a dial by `step`); buttons write `value` or toggle it, and run their command when pressed. Work in
 * both directions: changes of the bound values move the motor faders, light the buttons, draw the LED rings and fill
 * the scribble strips (one strip per channel, from its highest-priority binding: fader, dial, then a button).
 *
 * The controller is found by its own Xctl probe: no address is configured. The first packet from it tells this
 * machine where it is, and its source port (10111 on the controller, unless `devicePort` says another) where packets
 * go. The timecode display shows show time (`bus.now()`). Raw input is published on `xtouch/@in/<control>` for Logic.
 *
 * Configuration (`config.agent/<machine>.config.xtouch`, or a release's config): `port` (10111), `host` (the local
 * interface to bind), `devicePort` (where the controller listens; default `port`), `timeoutMs` (8000).
 *
 *   command xtouch/@command/refresh          resend every bound control and the clock to the controller
 *   request xtouch/@controls                 { q, limit } → controls for a binding's `control` field
 *           xtouch/@commands                 { q, limit } → commands for a binding's `command` field
 *   status  xtouch/status                    { state: listening | connected | error, port, address?, error? }
 */
import dgram from 'node:dgram';
import { fail } from '@studio/codes';
import { commandKey, isStateKey, isValidKey } from '@studio/keyexpr';
import { createPacer } from '@studio/node/pace';
import { buttonLed, faderFromValue, nextButtonValue, rangeOf, ringMask, stripsOf, valueFromDial, valueFromFader } from './bindings.js';
import { CONTROL_IDS, FADER_MAX, buttonOf, controlOf, dialOf, faderOf } from './controls.js';
import { ButtonState, XTOUCH_PORT, XTouch } from './xtouch.js';

const BINDINGS = 'xtouch/bind/';
const STATUS = 'xtouch/status';
const IN = 'xtouch/@in/';
const RETRY_MS = 5000;
const RECONNECT_MS = 4000;
const DEFAULT_TIMEOUT_MS = 8000;
const TICK_MS = 1000;
const POSITION_MS = 20;
const REPEAT_MS = 5000;
const COMMAND_TIMEOUT_MS = 10_000;

const isPort = (v) => Number.isInteger(v) && v > 0 && v < 65536;
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o ?? {}, k);
const keyOf = (record) => (typeof record?.key === 'string' && record.key.trim() ? record.key.trim() : null);
const commandOf = (record) => (typeof record?.command === 'string' && record.command.trim() ? record.command.trim() : null);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export async function activate(ctx) {
  const port = Number(ctx.config.port ?? XTOUCH_PORT);
  const devicePort = Number(ctx.config.devicePort ?? port);
  const configuredTimeout = Number(ctx.config.timeoutMs);
  const timeoutMs = configuredTimeout > 0 ? configuredTimeout : DEFAULT_TIMEOUT_MS;
  const catalog = ctx.kv.map('catalog/*'); // extension id → its record, with its commands' declarations

  const bindings = new Map(); // id → { id, record, value, watchKey, offWatch, lastInput }
  const byControl = new Map(); // control id → binding
  const pressed = new Set(); // controls of buttons held down
  const touched = new Set(); // fader indexes in somebody's hand
  const sent = {
    faders: new Map(), // fader index → level sent
    rings: new Map(), // dial channel index → ring mask
    leds: new Map(), // note → ButtonState sent
    strips: new Map(), // channel index → JSON of the strip sent
  };
  let closed = false;

  // ── what goes wrong ──
  const said = new Map(); // text → when
  function once(text, say) {
    const now = performance.now();
    if (now - (said.get(text) ?? -Infinity) < REPEAT_MS) return;
    if (said.size > 200) said.clear();
    said.set(text, now);
    say();
  }
  /** For the operators: a value, command or control the controller names could not be used. */
  const refused = (what, err, address) => once(`${what}: ${err?.message ?? err}`, () => ctx.events.error('error', `${what}: ${err?.message ?? err}`, { code: err?.code, address }));

  // ── the controller and its socket ──
  let socket = null;
  let retryTimer = null;
  let bindError = '';
  let controller = null; // { address } learned from the first packet
  let connected = false;
  let lastSeen = 0;
  let publishedStatus = '';

  const statusOf = () => ({
    state: bindError ? 'error' : connected ? 'connected' : 'listening',
    port,
    ...(connected && controller && { address: controller.address }),
    ...(bindError && { error: bindError }),
  });
  const publishStatus = () => {
    const status = statusOf();
    const text = JSON.stringify(status);
    if (text === publishedStatus) return;
    publishedStatus = text;
    ctx.params.set(STATUS, status).catch((err) => {
      publishedStatus = '';
      ctx.warn(`status: ${err.message}`);
    });
  };

  /** Sends a packet from the xtouch.js codec to the controller, once its address is known. */
  function sendPacket(packet) {
    if (closed || !socket || !controller) return;
    socket.send(packet, devicePort, controller.address, (err) => {
      if (err) once(`send: ${err.message}`, () => ctx.warn(`send to ${controller.address}:${devicePort}: ${err.message}`));
    });
  }
  const xtouch = new XTouch(sendPacket);

  // ── raw input for Logic, and the controller's own state for bindings ──
  const incoming = createPacer({ interval: POSITION_MS, send: (key, value) => ctx.bus.publish(key, value) });
  const publishInput = (control, value, position = false) => {
    if (position) incoming.push(IN + control, value, { position: true });
    else ctx.bus.publish(IN + control, value);
  };

  function writeBinding(binding, value, { latest = false } = {}) {
    const key = keyOf(binding.record);
    if (!key) return;
    ctx.kv.put(key, value, latest ? { latest: true } : undefined).catch((err) => refused(`${binding.id}: ${key}`, err, key));
  }

  function fireCommand(binding) {
    const command = commandOf(binding.record);
    if (!command) return;
    const arg = hasOwn(binding.record, 'arg') && binding.record.arg !== undefined ? binding.record.arg : null;
    ctx.bus.request(commandKey(command), arg, { timeout: COMMAND_TIMEOUT_MS }).catch((err) => refused(`command ${command}`, err, commandKey(command)));
  }

  // ── the bindings' watches of their values ──
  function syncWatch(binding) {
    const key = keyOf(binding.record);
    if (binding.watchKey === key) return;
    binding.offWatch?.();
    binding.offWatch = null;
    binding.watchKey = key;
    binding.value = undefined;
    if (!key) return;
    binding.offWatch = ctx.kv.watch(key, (_key, value) => {
      if (bindings.get(binding.id) !== binding) return;
      // A value this binding did not just write came from somewhere else: its echo is over.
      if (binding.lastInput !== undefined && !same(value, binding.lastInput)) binding.lastInput = undefined;
      binding.value = value;
      syncSurface();
    });
  }

  // ── what the surface should show, and sending only what changed ──
  function syncSurface() {
    if (closed || !socket || !controller || !connected) return;
    const all = () => [...bindings.values()];

    // Faders: a bound numeric value moves the motor, unless a hand is on it or it just came from this fader.
    const wantedFaders = new Map(); // index → { binding, level }
    for (const binding of all()) {
      const control = controlOf(binding.record.control);
      if (control?.kind !== 'fader' || !keyOf(binding.record)) continue;
      const level = faderFromValue(binding.value, binding.record);
      if (level != null) wantedFaders.set(control.index, { binding, level });
    }
    for (let index = 0; index <= 8; index++) {
      const wanted = wantedFaders.get(index);
      if (!wanted) {
        sent.faders.delete(index);
        continue;
      }
      if (touched.has(index)) continue;
      if (bindingValueEcho(wanted.binding)) continue;
      if (sent.faders.get(index) === wanted.level) continue;
      xtouch.setFaderLevel(index, wanted.level);
      sent.faders.set(index, wanted.level);
    }

    // Dial LED rings: bar or pan mark of a bound numeric value; cleared when the binding goes.
    const wantedRings = new Map(); // channel index → mask
    for (const binding of all()) {
      const control = controlOf(binding.record.control);
      if (control?.kind !== 'dial' || control.cc === 60 || !keyOf(binding.record)) continue;
      const mask = ringMask(binding.value, binding.record);
      if (mask != null) wantedRings.set(control.cc - 16, mask); // cc 16..23 → channel 0..7
    }
    for (let channel = 0; channel < 8; channel++) {
      const wanted = wantedRings.get(channel);
      const had = sent.rings.get(channel);
      if (wanted == null) {
        if (had !== undefined) {
          xtouch.setDialLeds(channel, 0);
          sent.rings.delete(channel);
        }
      } else if (had !== wanted) {
        xtouch.setDialLeds(channel, wanted);
        sent.rings.set(channel, wanted);
      }
    }

    // Scribble strips: the owner binding of each channel (fader, dial, then a button), or blank.
    const strips = stripsOf(all().map((binding) => ({ id: binding.id, record: binding.record, value: binding.value })));
    for (let channel = 0; channel < 8; channel++) {
      const strip = strips[channel];
      const text = JSON.stringify(strip);
      if (sent.strips.get(channel) === text) continue;
      xtouch.setScribble(channel, { topText: strip.top, botText: strip.bottom, colour: strip.colour, inverted: strip.inverted });
      sent.strips.set(channel, text);
    }

    // Button LEDs: a bound key's truth, or on while a command-only button is held down.
    const wantedLeds = new Map(); // note → state
    for (const binding of all()) {
      const control = controlOf(binding.record.control);
      if (control?.kind !== 'button') continue;
      wantedLeds.set(control.note, buttonLed(binding.record, binding.value, pressed.has(control.id)));
    }
    for (const [note, state] of wantedLeds) {
      if (sent.leds.get(note) === state) continue;
      xtouch.setSingleButton(note, state);
      sent.leds.set(note, state);
    }
    for (const note of [...sent.leds.keys()]) {
      if (wantedLeds.has(note)) continue;
      xtouch.setSingleButton(note, ButtonState.OFF);
      sent.leds.delete(note);
    }
  }

  /** A fader whose bound value is the one its own movement just wrote does not need its motor moved to it. */
  const bindingValueEcho = (binding) => binding.lastInput !== undefined && same(binding.value, binding.lastInput);

  /** Forget what the controller was told, so the next sync sends every bound control and every strip again. */
  function resyncSurface() {
    sent.faders.clear();
    sent.rings.clear();
    sent.leds.clear();
    sent.strips.clear();
    syncSurface();
  }

  function sendTime() {
    if (!connected) return;
    xtouch.setTime(new Date(ctx.bus.now()));
  }

  // ── the control surface's input ──

  // xtouch.js calls these while it handles a packet from the controller.
  xtouch.registerFaderCallback((index, level) => {
    const control = faderOf(index);
    if (!control) return;
    publishInput(control.id, Math.round((level / FADER_MAX) * 10000) / 10000, true);
    if (connected) sent.faders.set(index, level); // where the motor really is now
    const binding = byControl.get(control.id);
    if (!binding || binding.record.write === false || !keyOf(binding.record)) return;
    const value = valueFromFader(level, binding.record);
    binding.lastInput = value;
    writeBinding(binding, value, { latest: true });
  });

  xtouch.registerFaderStateCallback((index, isTouched) => {
    const event = index === 8 ? 'touch/main' : `touch/${index + 1}`;
    publishInput(event, isTouched);
    if (isTouched) touched.add(index);
    else {
      touched.delete(index);
      syncSurface();
    }
  });

  xtouch.registerDialCallback((controllerNumber, delta) => {
    const control = dialOf(controllerNumber);
    if (!control) return;
    publishInput(control.id, delta);
    const binding = byControl.get(control.id);
    if (!binding || binding.record.write === false || !keyOf(binding.record)) return;
    const value = valueFromDial(binding.value, delta, binding.record);
    writeBinding(binding, value, { latest: true });
  });

  xtouch.registerButtonCallback((note, isPressed) => {
    const control = buttonOf(note);
    if (!control) return;
    publishInput(control.id, isPressed);
    const binding = byControl.get(control.id);
    if (!binding) return;
    if (isPressed) {
      if (commandOf(binding.record)) fireCommand(binding);
      if (!commandOf(binding.record) && binding.record.write !== false && keyOf(binding.record)) {
        const next = nextButtonValue(binding.value, binding.record);
        binding.lastInput = next;
        writeBinding(binding, next);
      }
      pressed.add(control.id);
    } else {
      pressed.delete(control.id);
    }
    syncSurface();
  });

  // ── the socket ──
  function onMessage(message, from) {
    const now = performance.now();
    const reconnected = !connected || !controller || controller.address !== from.address || now - lastSeen > RECONNECT_MS;
    controller = { address: from.address };
    lastSeen = now;
    if (!connected) {
      connected = true;
      pressed.clear();
      touched.clear();
    }
    if (reconnected) publishStatus();
    const handled = xtouch.handlePacket(message);
    if (reconnected) {
      resyncSurface();
      sendTime();
    }
    if (!handled) once(`unknown packet from ${from.address}`, () => ctx.warn(`ignored ${message.length} byte(s) from ${from.address}`));
  }

  function listen() {
    return new Promise((settled) => {
      if (!isPort(port) || !isPort(devicePort)) {
        bindError = 'port-invalid';
        publishStatus();
        return settled();
      }
      const s = dgram.createSocket('udp4');
      s.on('error', (err) => {
        s.close();
        const worked = socket === s;
        socket = null;
        if (!closed) {
          if (!worked) {
            bindError = err.code === 'EADDRINUSE' ? 'port-in-use' : err.message;
            publishStatus();
          }
          retryTimer = setTimeout(listen, worked ? POSITION_MS : RETRY_MS);
        }
        settled();
      });
      s.on('message', onMessage);
      s.bind(port, ctx.config.host || undefined, () => {
        if (closed) return s.close();
        socket = s;
        bindError = '';
        publishStatus();
        settled();
      });
    });
  }

  // ── the bindings' records ──
  function checkBinding(id, record) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw fail('invalid', 'a binding is an object');
    const control = controlOf(record.control);
    if (!control) throw fail('invalid', `there is no X-Touch control "${record.control ?? ''}"`);
    for (const other of bindings.values()) {
      if (other.id !== id && other.record.control === control.id) throw fail('exists', `${control.id} is bound by "${other.id}" already`);
    }
    const key = keyOf(record);
    if (key && (!isValidKey(key) || !isStateKey(key))) throw fail('invalid', `"${key}" is not a state key`);
    const command = commandOf(record);
    if (command) {
      if (control.kind !== 'button') throw fail('invalid', 'only a button runs a command');
      const match = /^([a-z0-9][a-z0-9_-]{0,63})\.([a-z0-9][a-z0-9_-]{0,63})$/.exec(command);
      if (!match) throw fail('invalid', `"${command}" is not a command (<extension>.<id>)`);
      const known = catalog.get(match[1]);
      // The catalog is authoritative for an installed extension; a command server without a catalog (tests) is allowed.
      if (known && !(match[2] in (known.manifest?.commands ?? {}))) throw fail('invalid', `there is no command "${command}"`);
    }
    const { min, max } = rangeOf(record);
    if (!(max > min)) throw fail('invalid', 'max must be greater than min');
    if (record.step !== undefined && !(typeof record.step === 'number' && Number.isFinite(record.step) && record.step > 0)) throw fail('invalid', 'step must be greater than 0');
    return record;
  }

  function rebuildControls() {
    byControl.clear();
    for (const binding of [...bindings.values()].sort((a, b) => a.id.localeCompare(b.id))) {
      byControl.set(binding.record.control, binding);
    }
  }

  const offBindings = ctx.params.on(
    `${BINDINGS}*`,
    (record, meta) => {
      const id = meta.key.slice(BINDINGS.length);
      if (record === undefined) {
        const old = bindings.get(id);
        if (old) {
          old.offWatch?.();
          bindings.delete(id);
        }
        rebuildControls();
        syncSurface();
        return;
      }
      try {
        checkBinding(id, record);
      } catch (err) {
        if (meta.initial) {
          ctx.warn(`binding ${id}: ${err.message}`);
          return;
        }
        throw err;
      }
      let binding = bindings.get(id);
      if (!binding) {
        binding = { id, record, value: undefined, watchKey: null, offWatch: null, lastInput: undefined };
        bindings.set(id, binding);
      } else {
        binding.record = record;
        binding.lastInput = undefined;
      }
      syncWatch(binding);
      rebuildControls();
      syncSurface();
    },
    {
      check: (value, meta) => {
        if (meta.deleted || value === undefined) return;
        checkBinding(meta.key.slice(BINDINGS.length), value);
      },
    },
  );

  // ── requests and commands ──

  const stops = [
    ctx.bus.serve('xtouch/@controls', (query) => {
      const q = String(query?.q ?? '').toLowerCase();
      const limit = Math.min(50, Math.max(1, Math.trunc(Number(query?.limit) || 12)));
      return { items: CONTROL_IDS.filter((id) => !q || id.toLowerCase().includes(q)).slice(0, limit).map((value) => ({ value })) };
    }),
    ctx.bus.serve('xtouch/@commands', (query) => {
      const q = String(query?.q ?? '').toLowerCase();
      const limit = Math.min(50, Math.max(1, Math.trunc(Number(query?.limit) || 12)));
      const items = [];
      for (const [ext, record] of catalog) {
        for (const id of Object.keys(record?.manifest?.commands ?? {})) {
          const value = `${ext}.${id}`;
          if (!q || value.toLowerCase().includes(q)) items.push({ value });
        }
      }
      return { items: items.sort((a, b) => a.value.localeCompare(b.value)).slice(0, limit) };
    }),
  ];

  await ctx.commands.registerAll({
    refresh: () => {
      resyncSurface();
      sendTime();
    },
  });

  // ── the ticks: keepalive, show time, and noticing the controller went away ──
  const ticker = setInterval(() => {
    if (closed) return;
    const now = performance.now();
    if (connected && now - lastSeen > timeoutMs) {
      connected = false;
      pressed.clear();
      touched.clear();
      publishStatus();
    }
    if (socket) xtouch.checkIdle();
    if (connected) sendTime();
  }, TICK_MS);

  await listen();

  return () => {
    closed = true;
    clearInterval(ticker);
    clearTimeout(retryTimer);
    offBindings();
    for (const stop of stops) stop();
    for (const binding of bindings.values()) binding.offWatch?.();
    catalog.stop();
    incoming.close();
    socket?.close();
    socket = null;
  };
}
