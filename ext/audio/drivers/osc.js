/**
 * Behringer X32 and Midas M32, X-Air and M-Air: OSC over UDP. A parameter is asked for by its bare address and set by the
 * address with a value; `/xremote`, renewed within ten seconds, makes the desk report what others change. It does not
 * report our own sets, so each is read back (table.js).
 */
import dgram from 'node:dgram';
import { setTimeout as delay } from 'node:timers/promises';
import { fail } from '@studio/codes';
import { MAKES, spectrumFrame } from '../lib/model.js';
import { createQueries, createTable } from './table.js';
import { GAIN, LAYOUTS, PHANTOM } from './osc-layout.js';
import { decode, encode } from '@studio/node/osc';

/** The desk drops who has not asked for reports in ten seconds. */
const REPORTS_MS = 8000;
const METERS_MS = 8000;
const IDLE_MS = 1500;
const SILENT_MS = 5000;
/** An effect slot has its new model's parameters by then. */
const RESHAPE_MS = 100;
/** A set is in effect by then: what depends on it is asked for afterwards. */
const APPLIED_MS = 5;
/** What the meters of a multiband compressor show, in a unit or in one side of it. */
const METER_SWITCH = /^(rack\/\d+)\/par\/([ab]\/)?meter$/;

const typeOf = (model) => (/^[XM]32/i.test(model) ? 'x32' : /^(XR|MR|X)(12|16|18)/i.test(model) ? 'xair' : null);

const driver = (type, port) => ({
  type,
  label: MAKES[type],
  port,
  probes: [{ port, packet: encode('/xinfo') }],
  parseProbe(msg) {
    const { address, args } = decode(msg) ?? {};
    return address === '/xinfo' && typeOf(args[2] ?? '') === type ? { type, name: args[1], model: args[2], firmware: args[3] ?? '', serial: '' } : null;
  },

  async connect({ host, port, onReport, onEvent, onClose, warn }) {
    const layout = LAYOUTS[type]();
    const { preamp, scenes } = layout;
    const socket = dgram.createSocket('udp4');
    await new Promise((resolve, reject) => {
      socket.once('error', (err) => reject(fail('offline', err.message)));
      socket.connect(port, host, resolve);
    });
    socket.removeAllListeners('error');

    let closed = false;
    let heard = Date.now();
    const readers = new Map(); // a table of meters asked for → what reads its blob
    let loading = false; // a scene asked for from here that the desk has not yet said it has loaded
    let recalled = null; // the last scene asked for from here, for a desk whose scene page shows something else
    const sources = new Map(); // `ch/1` → the address of its preamp, or null
    const send = (address, args) => !closed && socket.send(encode(address, args), () => {}); // an error comes as an event too
    const queries = createQueries({ ask: (address) => send(address) });
    const link = {
      query: queries.query,
      send: (address, raw, { type }) => send(address, [[type, raw]]),
    };
    const table = createTable({
      specs: layout.specs,
      link,
      onReport(param, value) {
        const [, rack, side = ''] = METER_SWITCH.exec(param) ?? [];
        if (rack) racks.get(rack).meters[side] = value;
        onReport(param, value);
      },
    });

    // What an effect slot holds decides what its numbered values are, so they are known by the model last heard of. A model
    // that changes takes them away at once: what comes in after it belongs to the next one.
    const racks = new Map(); // `rack/1` → { model, params, timer, meters: what its meters are switched to, by side }
    function setModel(rack, model) {
      const held = racks.get(rack);
      if (held?.model === model) return;
      clearTimeout(held?.timer);
      for (const param of held?.params ?? []) table.put(param, null);
      const next = layout.effects(Number(rack.split('/')[1]), model);
      const entry = { model, params: next.map(([param]) => param), timer: null, meters: {} };
      racks.set(rack, entry);
      const know = () => next.forEach(([param, spec]) => table.put(param, spec));
      if (!held) return know();
      entry.timer = setTimeout(() => {
        know();
        onEvent('shape', rack);
      }, RESHAPE_MS);
    }

    function close(message = 'closed') {
      if (closed) return;
      closed = true;
      clearInterval(alive);
      clearInterval(reports);
      for (const { timer } of racks.values()) clearTimeout(timer);
      socket.close();
      queries.close(fail('offline', `the desk is not connected (${message})`));
      onClose(message);
    }

    socket.on('error', (err) => close(err.code === 'ECONNREFUSED' ? 'no answer' : err.message));
    socket.on('message', (msg) => {
      const { address, args } = decode(msg) ?? {};
      if (!address) return;
      heard = Date.now();
      if (address.startsWith('/meters/')) return void (Buffer.isBuffer(args[0]) && args[0].length >= 4 && readers.get(address)?.(args[0]));
      const raw = address === '/xinfo' ? args : args[0];
      const asked = queries.answer(address, raw);
      if (raw === undefined) return;
      table.report(address, raw, !asked);
      const slot = /^\/fx\/(\d)\/type$/.exec(address)?.[1];
      if (slot) setModel(`rack/${slot}`, layout.specs.get(`rack/${slot}/model`)?.codec.from(raw));
      if (asked) return;
      if (address === scenes.done) {
        // Any scene that was loaded, here or on the desk: which one a desk that shows cues does not say, so only ours has a number.
        if (!loading) recalled = null;
        loading = false;
        onEvent('scene');
      } else if (address === scenes.current) onEvent('scene');
      else if (scenes.list.test(address)) onEvent('scenes');
      else if (preamp.moves.test(address)) onEvent('shape', stripAt(address));
    });

    // The first question is also the proof that this is the desk it should be.
    const reports = setInterval(() => send('/xremote'), REPORTS_MS);
    const alive = setInterval(() => {
      const silent = Date.now() - heard;
      if (silent > SILENT_MS) close('no answer');
      else if (silent > IDLE_MS) queries.query('/xinfo').catch(() => {});
    }, 500);
    const info = await queries.query('/xinfo');
    if (!info || typeOf(info[2] ?? '') !== type) {
      const why = info ? `this is a ${info[2]}, not a ${MAKES[type]}` : 'no answer';
      close(why);
      throw new Error(why);
    }
    send('/xremote');

    /** Meter tables, `{ '/meters/1': read(blob) }`, asked for again before the desk's ten seconds are over: it stops by itself. */
    function askMeters(tables) {
      const ids = Object.keys(tables);
      for (const id of ids) readers.set(id, tables[id]);
      const ask = () => ids.forEach((id) => send('/meters', [['s', id]]));
      ask();
      const timer = setInterval(ask, METERS_MS);
      return () => {
        clearInterval(timer);
        for (const id of ids) readers.delete(id);
      };
    }
    /** Tables whose values `layout` turns into levels: their number, then floats or words of 1/256 dB. */
    const askLevels = (tables, onLevels) =>
      askMeters(
        Object.fromEntries(
          Object.entries(tables).map(([id, levelsOf]) => [
            id,
            (blob) => {
              const size = layout.floats ? 4 : 2;
              const count = Math.min(blob.readInt32LE(0), (blob.length - 4) / size);
              const values = Array.from({ length: Math.max(0, Math.floor(count)) }, (_, i) => (layout.floats ? blob.readFloatLE(4 + i * 4) : blob.readInt16LE(4 + i * 2) / 256));
              if (values.length) onLevels(levelsOf(values, (n) => racks.get(`rack/${n}`)).filter(([, , levels]) => Object.values(levels).every((db) => db === null || Number.isFinite(db))));
            },
          ]),
        ),
      );

    const stripAt = (address) => /^\/(ch|auxin)\/0?(\d+)\//.exec(address)?.slice(1).join('/').replace('auxin', 'aux') ?? null;

    /** A channel's gain and phantom power belong to the preamp it is patched to: found by asking, and again when that moves. */
    async function findPreamp(strip) {
      const [kind, n] = strip.split('/');
      const question = preamp.ask(kind, Number(n));
      if (!question) return;
      const at = preamp.at((await queries.query(question)) ?? -1);
      if (sources.get(strip) === at) return;
      sources.set(strip, at);
      for (const [leaf, name, codec] of [['input/gain', 'gain', GAIN], ['input/phantom', 'phantom', PHANTOM]]) {
        table.put(`${strip}/${leaf}`, at ? { address: `${at}/${name}`, codec } : null);
      }
    }
    const ready = async (param) => {
      const strip = /^(\w+\/\d+)\/input\/(gain|phantom)$/.exec(param)?.[1];
      if (strip) await findPreamp(strip);
      const rack = /^(rack\/\d+)\/par\//.exec(param)?.[1];
      if (rack) await table.read(`${rack}/model`); // the answer names the parameters
    };

    return {
      desk: layout.desk,
      identity: { name: info[1], model: info[2], firmware: info[3] ?? '', serial: '' },
      locked: false,
      close,
      sync: async (list) => {
        for (const strip of sources.keys()) await findPreamp(strip);
        await table.sync(list);
      },
      async define(param) {
        await ready(param);
        return table.define(param);
      },
      read: (param) => table.read(param),
      async write(param, value) {
        await ready(param); // the preamp may have been patched elsewhere since, or the effect be another
        if (!table.has(param)) throw fail('not-found', `the desk has no ${param} now`);
        const { address } = layout.specs.get(param);
        const got = await table.write(param, value);
        if (layout.listen && /^rta\/1\/(source|tap)$/.test(param)) {
          const listen = layout.listen(...(await Promise.all(['source', 'tap'].map((leaf) => table.read(`rta/1/${leaf}`)))));
          if (listen) send(...listen), await delay(APPLIED_MS);
        }
        // Another preamp behind a channel: the desk does not report what we set.
        if (preamp.moves.test(address)) onEvent('shape', stripAt(address));
        return got;
      },
      async detail(strip) {
        if (strip.startsWith('rack/')) await table.read(`${strip}/model`);
        else await findPreamp(strip);
        return table.detail(strip);
      },
      async scenes() {
        const [current, show = '', mode] = await Promise.all([scenes.current, scenes.show, scenes.valid?.[0]].map((address) => address && queries.query(address)));
        const filled = await Promise.all(scenes.slots.map((i) => (scenes.used ? queries.query(scenes.used(i)) : 1)));
        const names = await Promise.all(scenes.slots.map((i, at) => (filled[at] ? queries.query(scenes.name(i)) : '')));
        const list = scenes.slots.map((index, at) => ({ index, name: names[at] ?? '' })).filter(({ name }, at) => filled[at] && name);
        return { show, index: (scenes.valid && mode !== scenes.valid[1] ? recalled : current) ?? null, list };
      },
      async recall(index) {
        recalled = index;
        loading = true;
        send(scenes.load, [['i', index]]);
        await delay(200); // the desk is busy loading; what changed is read afterwards
        onEvent('scene');
      },
      meters: (onLevels) => askLevels(layout.meters, onLevels),
      effectMeters: (onLevels) => askLevels(layout.effectMeters, onLevels),
      /** A hundred little endian words of 1/256 dB behind the blob's length, on both families. */
      spectrum(onFrame) {
        const { bands } = layout.desk.rta;
        return askMeters({ [layout.spectrum]: (blob) => blob.length >= 4 + bands * 2 && onFrame(spectrumFrame(bands, (i) => blob.readInt16LE(4 + i * 2))) });
      },
    };
  },
});

export const x32 = driver('x32', 10023);
export const xair = driver('xair', 10024);
