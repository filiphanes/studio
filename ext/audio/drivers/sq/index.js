/**
 * Allen & Heath SQ-5, SQ-6, SQ-7: MIDI over TCP, from "SQ MIDI Protocol" issue 5 (firmware 1.5). It covers mutes, levels, pan,
 * assignments and scenes by number, and nothing else: no names, colours, meters, solo, preamps or processing.
 *
 * Two settings on the desk change what the messages mean, and neither can be asked for. So both are found out:
 *   the MIDI channel      a question is sent on all sixteen, and the desk answers on its own
 *   the NRPN fader law    the two scales give a level other numbers (0 dB of one is +6 dB of the other), and only the linear one
 *                         uses the low bits. Until the levels read have told which it is, no level is shown or set.
 */
import net from 'node:net';
import { LEVEL, MAKES, OFF_DB, along } from '../../lib/model.js';
import { createQueries, createTable, flag } from '../table.js';

const CONNECT_MS = 3000;
const IDLE_MS = 1500;
const SILENT_MS = 5000;
const fail = (code, message) => Object.assign(new Error(message), { code });
const range = (n) => Array.from({ length: n }, (_, i) => i + 1);

// ── parameter numbers: MSB and LSB as one number of 14 bits; the document's tables are these formulas ──

const at = (msb, lsb) => msb * 128 + lsb;
const SOURCES = { ch: [0, 48], grp: [48, 12], fx: [60, 8] }; // their place among the 68 rows of a send table, and how many
const BUSES = 12;
const FX_SENDS = 4;
const MATRICES = 3;
const PAN = at(0x10, 0);
const ASSIGN = at(0x20, 0);

/** Every parameter as [parameter, number, 'mute' | 'level' | 'pan' | 'assign']. */
export function* numbers() {
  const rows = Object.entries(SOURCES).flatMap(([kind, [first, count]]) => range(count).map((n) => [`${kind}/${n}`, first + n - 1]));
  for (const [strip, row] of rows) {
    yield [`${strip}/mute`, at(0x00, row), 'mute'];
    const main = at(0x40, row);
    yield [`${strip}/fader`, main, 'level'];
    yield [`${strip}/pan`, main + PAN, 'pan'];
    yield [`${strip}/send/main/1/on`, main + ASSIGN, 'assign'];
    // The desk has twelve mixes to share between groups and buses, so a group reaches only those that can exist beside it.
    for (const bus of range(strip.startsWith('grp') ? BUSES - (row - 47) : BUSES)) {
      const send = at(0x40, 0x44) + row * BUSES + bus - 1;
      yield [`${strip}/send/bus/${bus}/level`, send, 'level'];
      yield [`${strip}/send/bus/${bus}/on`, send + ASSIGN, 'assign'];
      yield [`${strip}/send/bus/${bus}/pan`, send + PAN, 'pan'];
    }
    for (const fx of range(FX_SENDS)) {
      const send = at(0x4c, 0x14) + row * FX_SENDS + fx - 1;
      yield [`${strip}/send/fxs/${fx}/level`, send, 'level'];
      yield [`${strip}/send/fxs/${fx}/on`, send + ASSIGN, 'assign'];
    }
    if (!strip.startsWith('grp')) {
      const first = at(0x66, 0x74) + (strip.startsWith('fx') ? row - 12 : row) * 12; // this table has no rows for the groups
      for (const group of range(12)) yield [`${strip}/send/grp/${group}/on`, first + group - 1, 'assign'];
    }
  }
  // The strips that feed the matrices: LR, the buses, the groups.
  const feeds = ['main/1', ...range(BUSES).map((n) => `bus/${n}`), ...range(12).map((n) => `grp/${n}`)];
  for (const [i, strip] of feeds.entries())
    for (const mtx of range(MATRICES)) {
      const send = at(0x4e, 0x24) + i * MATRICES + mtx - 1;
      yield [`${strip}/send/mtx/${mtx}/level`, send, 'level'];
      yield [`${strip}/send/mtx/${mtx}/on`, send + ASSIGN, 'assign'];
      yield [`${strip}/send/mtx/${mtx}/pan`, send + PAN, 'pan'];
    }
  yield ['main/1/mute', at(0x00, 0x44), 'mute'];
  yield ['main/1/fader', at(0x4f, 0x00), 'level'];
  yield ['main/1/pan', at(0x5f, 0x00), 'pan'];
  const masters = [['bus', BUSES, 0x45, 0x01], ['fxs', FX_SENDS, 0x51, 0x0d], ['mtx', MATRICES, 0x55, 0x11]];
  for (const [kind, count, mute, level] of masters)
    for (const n of range(count)) {
      yield [`${kind}/${n}/mute`, at(0x00, mute + n - 1), 'mute'];
      yield [`${kind}/${n}/fader`, at(0x4f, level + n - 1), 'level'];
      if (kind !== 'fxs') yield [`${kind}/${n}/pan`, at(0x5f, level + n - 1), 'pan'];
    }
  for (const n of range(8)) {
    yield [`dca/${n}/mute`, at(0x02, n - 1), 'mute'];
    yield [`dca/${n}/fader`, at(0x4f, 0x20 + n - 1), 'level'];
    yield [`mgrp/${n}/mute`, at(0x04, n - 1), 'mute'];
  }
}

// ── levels ──

// Linear in dB: the document's table is this line, to a step or two. Audio: its approximate table, 255 steps of 64.
const LINEAR = [[at(0x24, 0x16), -89], [at(0x76, 0x5c), 0], [at(0x7f, 0x7f), 10]];
const AUDIO = [
  [0x00, 0x00, -90], [0x01, 0x40, -89], [0x02, 0x00, -85], [0x02, 0x40, -80], [0x03, 0x40, -75], [0x04, 0x00, -70], [0x05, 0x00, -65], [0x06, 0x00, -60], [0x07, 0x00, -55], [0x08, 0x00, -50],
  [0x0c, 0x00, -45], [0x0f, 0x40, -40], [0x12, 0x40, -38], [0x15, 0x40, -36], [0x17, 0x00, -35], [0x19, 0x00, -34], [0x1a, 0x40, -33], [0x1c, 0x00, -32], [0x1d, 0x40, -31], [0x1f, 0x00, -30],
  [0x20, 0x40, -29], [0x22, 0x00, -28], [0x23, 0x40, -27], [0x25, 0x00, -26], [0x26, 0x40, -25], [0x28, 0x40, -24], [0x2a, 0x00, -23], [0x2b, 0x40, -22], [0x2d, 0x00, -21], [0x2e, 0x40, -20],
  [0x30, 0x00, -19], [0x31, 0x40, -18], [0x33, 0x00, -17], [0x34, 0x40, -16], [0x36, 0x00, -15], [0x38, 0x00, -14], [0x39, 0x40, -13], [0x3b, 0x00, -12], [0x3c, 0x40, -11], [0x3e, 0x00, -10],
  [0x41, 0x40, -9], [0x44, 0x40, -8], [0x48, 0x00, -7], [0x4b, 0x00, -6], [0x4e, 0x40, -5], [0x52, 0x40, -4], [0x56, 0x40, -3], [0x5a, 0x00, -2], [0x5e, 0x00, -1], [0x62, 0x00, 0],
  [0x65, 0x40, 1], [0x69, 0x00, 2], [0x6c, 0x40, 3], [0x70, 0x00, 4], [0x73, 0x40, 5], [0x75, 0x40, 6], [0x78, 0x00, 7], [0x7a, 0x40, 8], [0x7d, 0x00, 9], [0x7f, 0x40, 10],
].map(([msb, lsb, db]) => [at(msb, lsb), db]);

export const LAWS = {
  linear: {
    from: (raw) => (raw < LINEAR[0][0] ? OFF_DB : along(LINEAR, raw, 0, 1)),
    to: (db) => (db < -89 ? 0 : Math.round(along(LINEAR, db, 1, 0))),
  },
  audio: {
    from: (raw) => (raw < AUDIO[1][0] ? OFF_DB : along(AUDIO, raw, 0, 1)),
    to: (db) => (db < -89 ? 0 : Math.round(along(AUDIO, db, 1, 0) / 64) * 64),
  },
};

const pan = {
  schema: { type: 'number', minimum: -100, maximum: 100, 'x-ui': { step: 1 } },
  from: (raw) => Math.round(raw === 16383 ? 100 : ((raw - 8191) / 8192) * 100) || 0,
  to: (value) => (value === 100 ? 16383 : Math.max(0, Math.round(8191 + (value / 100) * 8192))),
};

const TO = { bus: ['on', 'level'], fxs: ['on', 'level'] };
const STRIP = ['fader', 'mute', 'pan'];
const DESK = {
  type: 'sq',
  strips: {
    ch: { count: 48, has: STRIP, detail: true, sends: TO },
    fx: { count: 8, has: STRIP, detail: true, sends: TO },
    grp: { count: 12, has: STRIP, detail: true, sends: { ...TO, mtx: TO.bus } },
    bus: { count: BUSES, has: STRIP, detail: true, sends: { mtx: TO.bus } },
    fxs: { count: FX_SENDS, has: ['fader', 'mute'] },
    main: { count: 1, has: STRIP, detail: true, sends: { mtx: TO.bus } },
    mtx: { count: MATRICES, has: STRIP },
    dca: { count: 8, has: ['fader', 'mute'] },
    mgrp: { count: 8, has: ['mute'] },
  },
  colors: [],
  scenes: { min: 1, max: 300, names: false },
};

const CHANNEL_PROBE = at(0x00, 0x44); // the mute of LR

/** Control changes, program changes and what lies between them, out of a stream that may use running status. */
export function createParser(onControl, onProgram) {
  let status = 0;
  let data = [];
  return (bytes) => {
    for (const b of bytes) {
      if (b >= 0xf8) continue; // real time: may stand anywhere
      if (b >= 0x80) {
        status = b;
        data = [];
        continue;
      }
      if (status >= 0xf0 || !status) continue; // system exclusive: MMC, and the like
      data.push(b);
      const kind = status >> 4;
      if (data.length < (kind === 0xc || kind === 0xd ? 1 : 2)) continue;
      if (kind === 0xb) onControl(status & 15, data[0], data[1]);
      if (kind === 0xc) onProgram(status & 15, data[0]);
      data = [];
    }
  };
}

export default {
  type: 'sq',
  label: MAKES.sq,
  port: 51325,

  async connect({ host, port, onReport, onEvent, onClose }) {
    const socket = net.connect({ host, port, noDelay: true });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => socket.destroy(new Error('no answer')), CONNECT_MS);
      socket.once('error', (err) => (clearTimeout(timer), reject(fail('offline', err.message))));
      socket.once('connect', () => (clearTimeout(timer), resolve()));
    });
    socket.removeAllListeners('error');

    let closed = false;
    let heard = Date.now();
    let channel = null;
    let law = null; // 'linear' | 'audio', once the levels have told
    let coarse = 0; // levels in a row that both laws could have sent
    let scene = null;
    const nrpn = Array.from({ length: 16 }, () => ({})); // the message each channel is in the middle of
    const banks = new Array(16).fill(0);
    const message = (on, number, tail) => Buffer.from([0xb0 | on, 0x63, number >> 7, 0xb0 | on, 0x62, number & 127, ...tail]);
    const send = (bytes) => !closed && socket.write(bytes);
    const get = (number) => {
      for (const c of channel === null ? range(16).map((n) => n - 1) : [channel]) send(message(c, number, [0xb0 | c, 0x60, 0x7f]));
    };
    const queries = createQueries({ ask: get, window: 16, timeout: 500, tries: 2 });

    const level = {
      schema: LEVEL,
      from: (raw) => (law ? Math.round(LAWS[law].from(raw) * 10) / 10 : undefined),
      to: (value) => LAWS[law].to(value),
    };
    const mute = { ...flag, to: Number };
    const codecs = { level, pan, mute, assign: mute };
    const kinds = new Map();
    const specs = new Map();
    for (const [param, number, kind] of numbers()) {
      kinds.set(number, kind);
      specs.set(param, { address: number, codec: codecs[kind] });
    }
    const link = {
      query: queries.query,
      send: (number, raw) => send(message(channel, number, [0xb0 | channel, 0x06, raw >> 7, 0xb0 | channel, 0x26, raw & 127])),
    };
    const table = createTable({ specs, link, onReport });

    /** What a level says about the law: low bits only the linear one has, or eight in a row without any. */
    function learn(raw) {
      if (raw === 0) return;
      coarse = raw & 63 ? 0 : coarse + 1;
      const next = coarse === 0 ? 'linear' : coarse >= 8 ? 'audio' : law;
      if (next === law) return;
      const changed = law !== null;
      law = next;
      if (changed) onEvent('moved'); // somebody changed the setting: every level means something else now
    }

    function take(on, number, raw) {
      if (channel === null) {
        if (number !== CHANNEL_PROBE) return;
        channel = on;
      } else if (on !== channel) return;
      if (kinds.get(number) === 'level') learn(raw);
      queries.answer(number, raw);
      table.report(number, raw);
    }

    const parse = createParser(
      (on, control, value) => {
        const m = nrpn[on];
        if (control === 0x63) nrpn[on] = { msb: value };
        else if (control === 0x62) m.lsb = value;
        else if (control === 0x06) m.coarse = value;
        else if (control === 0x26 && m.msb !== undefined && m.lsb !== undefined && m.coarse !== undefined) take(on, at(m.msb, m.lsb), at(m.coarse, value));
        else if (control === 0x00) banks[on] = value;
      },
      (on, program) => {
        if (on !== channel) return;
        scene = banks[on] * 128 + program + 1;
        onEvent('scene');
      },
    );

    function close(why = 'closed') {
      if (closed) return;
      closed = true;
      clearInterval(alive);
      socket.resetAndDestroy(); // an orderly close would still deliver what the network holds back
      queries.close(fail('offline', `the desk is not connected (${why})`));
      onClose(why);
    }
    socket.on('data', (data) => {
      heard = Date.now();
      parse(data);
    });
    socket.on('error', (err) => close(err.message));
    socket.on('close', () => close('the desk closed the connection'));
    const alive = setInterval(() => {
      const silent = Date.now() - heard;
      if (silent > SILENT_MS) close('no answer');
      else if (silent > IDLE_MS) queries.query(CHANNEL_PROBE).catch(() => {});
    }, 500);

    if ((await queries.query(CHANNEL_PROBE)) === undefined) {
      close('this does not answer as an SQ');
      throw new Error('this does not answer as an SQ');
    }
    // The masters first: their faders tell the law, and then the sync can report every level.
    const levels = [...specs].filter(([param]) => param.endsWith('/fader')).map(([param]) => param);

    return {
      desk: DESK,
      identity: { name: '', model: 'SQ', firmware: '', serial: '' },
      locked: false,
      close,
      async sync(list) {
        if (!law) await table.sync(levels);
        await table.sync(list);
      },
      define: table.define,
      read: table.read,
      detail: table.detail,
      write(param, value) {
        if (specs.get(param).codec === level && !law) throw fail('busy', 'no level of the desk is up yet, so its fader law (Utility, General, MIDI) is not known');
        return table.write(param, value);
      },
      scenes: async () => ({ show: '', index: scene, list: [] }),
      async recall(index) {
        const [bank, program] = [(index - 1) >> 7, (index - 1) & 127];
        send(Buffer.from([0xb0 | channel, 0x00, bank, 0xc0 | channel, program]));
        scene = index; // the document names no answer; an empty scene is ignored by the desk
        onEvent('scene');
      },
    };
  },
};
