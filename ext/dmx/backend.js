/**
 * DMX Lighting backend: a simulated Art-Net node running in its own child
 * process. A crash here is isolated, and the hub restarts it automatically.
 *
 * Bus API:
 *   dmx.fader.<n>   0..1              set channel level
 *   dmx.blackout    true | false      set blackout (no payload: toggle)
 *   dmx.master      0..1              grand master
 *   dmx.full                          all channels to full, blackout off
 *   dmx.clear                         all channels to zero
 *   dmx.state.get                     ask for a dmx.state snapshot
 *   → dmx.state     { levels[], output[], blackout, master, universe, target }
 */
import dgram from 'node:dgram';
import { actions as actionDefs } from './actions.js';

function artDmxPacket(sequence, universe, data) {
  const buf = Buffer.alloc(18 + 512);
  buf.write('Art-Net\0', 0, 'ascii');
  buf.writeUInt16LE(0x5000, 8); // OpDmx
  buf.writeUInt16BE(14, 10); // protocol version
  buf[12] = sequence;
  buf[13] = 0; // physical
  buf.writeUInt16LE(universe, 14);
  buf.writeUInt16BE(512, 16);
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(buf, 18);
  return buf;
}

function createArtNetSender(target, log) {
  const [host, port = '6454'] = target.split(':');
  const socket = dgram.createSocket('udp4');
  socket.on('error', (err) => log(`Art-Net socket error: ${err.message}`));
  socket.bind(() => {
    if (host.endsWith('.255')) socket.setBroadcast(true);
  });
  let seq = 0;
  return {
    send(universe, data) {
      seq = (seq % 255) + 1;
      socket.send(artDmxPacket(seq, universe, data), Number(port), host);
    },
    close: () => socket.close(),
  };
}

export async function activate({ bus, kv, log, config, env, actions, cues }) {
  for (const def of actionDefs) await actions.register(def);
  await cues.register({
    id: 'light',
    title: 'Light',
    i18n: { sk: { title: 'Svetlo' } },
    icon: '◐',
    address: 'dmx.fader.1',
    match: 'dmx.>',
    value: 0,
    order: 40,
  });
  const CH = config.channels ?? 8;
  const UNIVERSE = config.universe ?? 0;
  const HZ = config.refreshHz ?? 40;

  const levels = new Array(CH).fill(0);
  let master = 1;
  let blackout = false;
  const saved = await kv.get('dmx.saved').catch(() => null);
  if (saved && typeof saved === 'object') {
    if (Array.isArray(saved.levels)) for (let i = 0; i < CH; i++) levels[i] = clamp(saved.levels[i] ?? 0);
    master = clamp(saved.master ?? 1);
    blackout = !!saved.blackout;
  }
  let saveTimer = null;
  const saveSoon = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => kv.put('dmx.saved', { levels: [...levels], master, blackout }).catch((err) => log(`save failed: ${err.message}`)), 400);
  };

  const universe = new Uint8Array(512);
  const compute = () => {
    for (let i = 0; i < CH; i++) universe[i] = blackout ? 0 : Math.round(levels[i] * master * 255);
  };
  const publishState = () => {
    compute();
    bus.publish('dmx.state', {
      universe: UNIVERSE,
      levels: [...levels],
      output: Array.from(universe.subarray(0, CH), (v) => v / 255),
      blackout,
      master,
      target: env.ARTNET_TARGET ?? 'simulated',
    });
  };
  const changed = () => {
    publishState();
    saveSoon();
  };
  const setLevel = (i, v) => {
    if (i < 0 || i >= CH) return;
    levels[i] = clamp(v);
    changed();
  };
  const setMaster = (v) => {
    master = clamp(v);
    changed();
  };
  const setBlackout = (d) => {
    blackout = d == null ? !blackout : d === true || d === 1 || d === 'true' || d === '1';
    changed();
  };
  const allFull = () => {
    for (let i = 0; i < CH; i++) levels[i] = 1;
    blackout = false;
    changed();
  };
  const allClear = () => {
    for (let i = 0; i < CH; i++) levels[i] = 0;
    changed();
  };

  // Payloads are plain values: dmx.fader.3 0.5 · dmx.master 1 · dmx.blackout true (none = toggle).
  // The same functions serve the operator actions (actions.dmx.*), so there is one implementation.
  const unsubs = [
    bus.subscribe('dmx.fader.*', (d, subject) => setLevel(Number(subject.split('.')[2]) - 1, Number(d))),
    bus.subscribe('dmx.blackout', setBlackout),
    bus.subscribe('dmx.master', setMaster),
    bus.subscribe('dmx.full', allFull),
    bus.subscribe('dmx.clear', allClear),
    bus.subscribe('dmx.state.get', publishState),
    bus.subscribe('actions.dmx.*', (_d, subject) => {
      const id = subject.slice('actions.dmx.'.length);
      if (id === 'blackout') setBlackout(null);
      else if (id === 'blackoutOn') setBlackout(true);
      else if (id === 'blackoutOff') setBlackout(false);
      else if (id === 'full') allFull();
      else if (id === 'clear') allClear();
    }),
  ];

  // Art-Net refresh loop (simulated unless ARTNET_TARGET is set).
  const artnet = env.ARTNET_TARGET ? createArtNetSender(env.ARTNET_TARGET, log) : null;
  const refresh = setInterval(() => {
    compute();
    artnet?.send(UNIVERSE, universe);
  }, Math.round(1000 / HZ));

  publishState();
  log(`Art-Net node online: universe ${UNIVERSE}, ${CH} ch @ ${HZ} Hz → ${artnet ? env.ARTNET_TARGET : 'simulated (set ARTNET_TARGET=ip[:port] for real output)'}`);

  return async () => {
    clearInterval(refresh);
    clearTimeout(saveTimer);
    for (const off of unsubs) off();
    artnet?.close();
    await kv.put('dmx.saved', { levels: [...levels], master, blackout }).catch(() => {});
    log('Art-Net node stopped');
  };
}

const clamp = (v) => Math.max(0, Math.min(1, Number(v) || 0));
