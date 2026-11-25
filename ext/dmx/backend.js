/**
 * DMX Lighting backend: a simulated Art-Net node running in its own child process. A crash here is isolated,
 * and the hub restarts it automatically.
 *
 * Instances (one per universe; seeded with `main` from the manifest config on first run)
 *   channel.dmx.<id>   { name, universe, channels, target? }   target: "ip[:port]" (else ARTNET_TARGET, else simulated)
 * Parameters (KV; any client writes them, this backend applies them; faders use kv.set)
 *   dmx.<id>.ch.<n>      0…1   level of channel n (1-based)
 *   dmx.<id>.master      0…1   grand master of the universe
 *   dmx.blackout         true  all outputs to zero (levels are kept)
 * Stream
 *   dmx.<id>.output      the computed universe (Uint8Array, one byte per channel: level × master, 0 in blackout),
 *                        on every change and once a second
 * Actions  action.dmx.blackout (toggle) | blackoutOn | blackoutOff | full | clear   (arg { channel }? — default all)
 */
import dgram from 'node:dgram';

const MAX_CH = 512;
const clamp = (v) => Math.max(0, Math.min(1, Number(v) || 0));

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

export async function activate({ bus, kv, log, config, env, actions, cues, params, channels }) {
  await cues.register({ id: 'light', title: 'Light', i18n: { sk: { title: 'Svetlo' } }, icon: 'faders', address: 'dmx.main.ch.1', value: 0, match: 'dmx.>', order: 40 });
  const HZ = config.refreshHz ?? 40;

  await channels.seed({ main: { name: 'Main', universe: config.universe ?? 0, channels: config.channels ?? 8 } });

  // One-time migration of the single-universe record of earlier versions into parameters.
  const saved = await kv.get('dmx.saved').catch(() => null);
  if (saved && typeof saved === 'object') {
    const levels = Array.isArray(saved.levels) ? saved.levels : [];
    for (let i = 0; i < levels.length; i++) await kv.put(`dmx.main.ch.${i + 1}`, clamp(levels[i]));
    await kv.put('dmx.main.master', clamp(saved.master ?? 1));
    await kv.put('dmx.blackout', !!saved.blackout);
    await kv.delete('dmx.saved');
    log(`migrated dmx.saved (${levels.length} channels) into dmx.main.*`);
  }

  // Universe state, created lazily: parameters may be replayed before their instance record arrives.
  const universes = new Map(); // id → { config, levels, master, data, sender, target }
  let blackout = false;
  const uni = (id) => {
    let u = universes.get(id);
    if (!u) universes.set(id, (u = { config: null, levels: new Float32Array(MAX_CH), master: 1, data: new Uint8Array(MAX_CH), sender: null, target: null }));
    return u;
  };
  const channelsOf = (u) => Math.max(1, Math.min(MAX_CH, Number(u.config?.channels) || 8));
  const compute = (u) => {
    for (let i = 0; i < MAX_CH; i++) u.data[i] = blackout ? 0 : Math.round(u.levels[i] * u.master * 255);
  };
  const publishOutput = (id) => {
    const u = universes.get(id);
    if (!u?.config) return;
    compute(u);
    bus.publish(`dmx.${id}.output`, u.data.slice(0, channelsOf(u)));
  };
  const changed = (id) => (id ? publishOutput(id) : universes.forEach((_u, uid) => publishOutput(uid)));

  const setTarget = (id, u) => {
    const target = u.config?.target || env.ARTNET_TARGET || null;
    if (target === u.target && (u.sender || !target)) return;
    u.sender?.close();
    u.sender = target ? createArtNetSender(target, log) : null;
    u.target = target;
    log(`universe ${id} (${u.config?.universe ?? 0}, ${channelsOf(u)} ch) → ${target ?? 'simulated (set ARTNET_TARGET=ip[:port] or the instance target)'}`);
  };

  channels.watch((id, cfg) => {
    if (cfg === undefined) {
      universes.get(id)?.sender?.close();
      universes.delete(id);
      log(`universe ${id} removed`);
      return;
    }
    const u = uni(id);
    u.config = cfg;
    setTarget(id, u);
    publishOutput(id);
  });

  // ── parameters ──
  params.on('dmx.*.ch.*', (value, { key, deleted }) => {
    const [, id, , n] = key.split('.');
    const i = Number(n) - 1;
    if (!Number.isInteger(i) || i < 0 || i >= MAX_CH) throw new Error(`no DMX channel ${n} (1…${MAX_CH})`);
    uni(id).levels[i] = deleted ? 0 : clamp(value);
    changed(id);
  });
  params.on('dmx.*.master', (value, { key, deleted }) => {
    const id = key.split('.')[1];
    uni(id).master = deleted ? 1 : clamp(value);
    changed(id);
  });
  params.on('dmx.blackout', (value) => {
    blackout = !!value;
    changed();
  });

  // ── actions: each writes parameters ──
  const targets = (arg) => {
    const id = arg && typeof arg === 'object' ? arg.channel : typeof arg === 'string' ? arg : null;
    if (id) {
      if (!universes.get(id)?.config) throw new Error(`unknown DMX universe "${id}"`);
      return [id];
    }
    return [...universes].filter(([, u]) => u.config).map(([uid]) => uid);
  };
  const setAll = async (arg, level) => {
    for (const id of targets(arg)) {
      const u = universes.get(id);
      for (let n = 1; n <= channelsOf(u); n++) await params.set(`dmx.${id}.ch.${n}`, level);
    }
  };
  const run = {
    blackout: () => params.set('dmx.blackout', !blackout),
    blackoutOn: () => params.set('dmx.blackout', true),
    blackoutOff: () => params.set('dmx.blackout', false),
    full: async (arg) => {
      await setAll(arg, 1);
      if (blackout) await params.set('dmx.blackout', false);
    },
    clear: (arg) => setAll(arg, 0),
  };
  // The reply is empty: the result is in the parameters every station watches.
  for (const [id, fn] of Object.entries(run)) await actions.register({ id, run: async (arg) => void (await fn(arg)) }); // declared in the manifest

  // Art-Net refresh loop (simulated unless a target is set), and a once-a-second output frame for late joiners.
  const refresh = setInterval(() => {
    for (const u of universes.values()) {
      if (!u.sender || !u.config) continue;
      compute(u);
      u.sender.send(Number(u.config.universe) || 0, u.data);
    }
  }, Math.round(1000 / HZ));
  const keepalive = setInterval(() => changed(), 1000);

  return () => {
    clearInterval(refresh);
    clearInterval(keepalive);
    for (const u of universes.values()) u.sender?.close();
    log('Art-Net node stopped');
  };
}
