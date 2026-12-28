/**
 * One LED processor, connected: what it says is mirrored into `novastar/<id>/…`, and what an operator or a cue sets is passed on to it.
 *
 * The processor is the truth. Connecting only reads. Nothing held here is sent when it comes back, because a screen that changes by
 * itself in a show is worse than one that stays as it is; so the mirrored keys are not persisted, and a set without a connected
 * processor is refused at once. The arrangement (`layout`) is a document of the show that somebody edits; it goes to the processor
 * with the command `send`, never by itself.
 *
 *   KV   status      { state, address, model, name, ports, vx, cards, error, unsaved }
 *        device      { cabinets }: the arrangement the processor has (layout.js)
 *        layout      { cabinets }: the one being edited; its owner is this module, everybody writes it
 *        brightness  percent    display  normal | freeze | black    test  off or a picture (models.js)    labels  boolean
 *        layer       { x, y, width, height }: where a VX puts its picture (layer 1), in the pixels of the arrangement
 *        cards       { at, list: [{ sender, port, card, ok, temperature?, voltage?, bitErrors?, model? }] }: the last check
 *        job         { what, done, total } while something long runs, else null
 *
 * Sends to all cards at once have no answer. Each is read back from a card, so a set that is answered did arrive. A VX processor can be
 * black, frozen or show a picture by itself too: what is mirrored is both together, and it needs no card for that.
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fail, isCode } from '@studio/codes';
import { cabinetLabel, chains, isWired, problems, sameLayout, senderOf, wiredOf } from './layout.js';
import { nova, openLink } from './link.js';
import { CARD_TESTS, PRESETS, PROCESSOR_TESTS, isVx, modelName } from './models.js';

const BACKOFF_MS = [500, 1000, 2000, 4000, 8000];
/** How often the processor is asked whether it is there, and a card for what it shows: another program or the front panel may change it. */
const POLL_MS = 4000;
/** An answer from a card takes a few milliseconds; one that is not there must not hold up a panel. */
const CARD_MS = 400;
/** How long a card may take to do what was sent to all: it can still answer with the old value some milliseconds later. */
const TAKE_MS = 300;
const LABELS_MS = 3000;
/** How often a check tells what it found so far. */
const TELL_MS = 200;
/** Missing cards in a row before the rest of the cable is taken for missing too: each may cost CARD_MS. */
const ENOUGH = 10;

const ALL = { sender: 0xff, port: 0xff, card: 0xffff }; // the protocol's address for everybody
const RECEIVING_CARD = 1;
const REG = {
  model: 0x02,
  brightness: 0x02000001,
  /** Three bytes: black (0xFF), the self-test, frozen (0xFF). */
  picture: 0x02000100,
  labels: 0x01000088,
  vxDisplay: 0x13000004,
  vxPreset: 0x13510100,
  /** Four signed 32-bit numbers: the window of layer 1, as x, y, width, height. */
  vxLayer: 0x13020015,
};
/** What a VX processor shows, the first of the two bytes at `vxDisplay`; with `test` the second is the picture. */
const VX_MODE = { normal: 3, freeze: 4, black: 5, test: 6 };
const VX_TEST_OF = Object.fromEntries(Object.entries(PROCESSOR_TESTS).map(([name, value]) => [value, name]));
const TEST_OF = Object.fromEntries(Object.entries(CARD_TESTS).map(([name, value]) => [value, name]));

/** A cabinet as the library addresses it, from 0. */
const targetOf = (c) => ({ sender: senderOf(c) - 1, port: c.port - 1, receivingCard: c.card - 1 });

/** The cabinets of a processor's screens; several screens are one list, at their places in the picture. */
export const cabinetsOf = (screens) =>
  screens.flatMap((screen) =>
    nova.getScreenCabinets(screen).map(({ sender, port, receivingCard, left, top, width, height }) => ({ x: left, y: top, width, height, ...(sender > 0 && { sender: sender + 1 }), port: port + 1, card: receivingCard + 1 })),
  );

/**
 * One screen of the library's from cabinets: a grid where they stand in one, else a complex screen. `base` is what the
 * processor has: how its pixels are used (virtual pixels, scaling) stays when it has one screen.
 */
export function screenOf(cabinets, base = []) {
  const { UUID = randomUUID(), VirtualMode = 'Disable', ScrAdjustParams, VirtualModeParams } = base.length === 1 ? base[0] : {};
  const kept = { UUID, VirtualMode, ...(ScrAdjustParams && { ScrAdjustParams }), ...(VirtualModeParams && { VirtualModeParams }) };
  const ranks = (values) => new Map([...new Set(values)].sort((a, b) => a - b).map((v, i) => [v, i]));
  const [cols, rows] = [ranks(cabinets.map((c) => c.x)), ranks(cabinets.map((c) => c.y))];
  const region = (c) =>
    nova.makeStruct(nova.ScanBoardRegionInfo, {
      SenderIndex: senderOf(c) - 1,
      PortIndex: c.port - 1,
      ConnectIndex: c.card - 1,
      X: c.x,
      Y: c.y,
      Width: c.width,
      Height: c.height,
      ColIndexInScreen: cols.get(c.x),
      RowIndexInScreen: rows.get(c.y),
    });
  if (cols.size * rows.size > cabinets.length * 2) return nova.makeStruct(nova.ComplexLEDDisplayInfo, { Type: 'ComplexType', ...kept, ScanBoardRegionInfoList: cabinets.map(region) });
  const at = new Map(cabinets.map((c) => [`${cols.get(c.x)}/${rows.get(c.y)}`, c]));
  const [xs, ys] = [[...cols.keys()], [...rows.keys()]];
  const cells = ys.flatMap((y, row) =>
    xs.map((x, col) => {
      const c = at.get(`${col}/${row}`);
      return c ? region(c) : nova.makeStruct(nova.ScanBoardRegionInfo, { SenderIndex: 0xff, PortIndex: 0xff, ConnectIndex: 0xffff, X: x, Y: y, Width: 0, Height: 0, ColIndexInScreen: col, RowIndexInScreen: row });
    }),
  );
  return nova.makeStruct(nova.StandardLEDDisplayInfo, { Type: 'StandardType', ...kept, X: xs[0], Y: ys[0], ScanBoardCols: xs.length, ScanBoardRows: ys.length, ScannerRegionList: cells });
}

/** The library's, which takes a processor that was never set up for a broken one: its record of a quick setup is empty then. */
class Screens extends nova.ScreenConfigurator {
  async ReadSenderScreenConfigInfo(sender) {
    const reply = await this.session.tryReadSender_ScreenConfigSpace(sender);
    if (reply?.ack === 0 && (reply.data[0] === 0 || reply.data[0] === 0xff)) return;
    await super.ReadSenderScreenConfigInfo(sender);
  }
}

const value = (probe) => (probe?.outcome === 'ok' ? probe.value : undefined);
/** What a check found of one card, as `cards` lists it. */
function cardOf(cabinet, { status, bitErrors, model }) {
  const read = value(status);
  const sensor = (info) => (info?.IsValid ? info.Value : undefined);
  const known = { temperature: sensor(read?.tempInfoInScanCard), voltage: sensor(read?.voltageInfoInScanCard), bitErrors: value(bitErrors), model: value(model)?.models[0]?.name };
  return { ...(senderOf(cabinet) > 1 && { sender: cabinet.sender }), port: cabinet.port, card: cabinet.card, ok: read !== undefined, ...Object.fromEntries(Object.entries(known).filter(([, v]) => v !== undefined)) };
}

/** `id`: the processor's own, in its keys. Nothing happens before `use(record)`. */
export function createProcessor(id, { params, files, log, warn, open = openLink }) {
  const key = (name) => `novastar/${id}/${name}`;
  const get = (name) => params.get(key(name));
  const put = (name, next) => (JSON.stringify(get(name)) === JSON.stringify(next) ? null : params.set(key(name), next));

  let name = id;
  let session = null; // { link, screens: ScreenConfigurator, config, sent }: the connected processor, once it has been read
  let status = {};
  let job = null;
  let labels = false; // as last set, for cards that do not tell
  const setStatus = (next) => put('status', (status = next));
  const patchStatus = (patch) => setStatus({ ...status, ...patch });

  // ── registers ──

  const request = (body, { address, sender = 0, port = 0, card = 0, deviceType = 0, timeout }, silent = false) => {
    const req = typeof body === 'number' ? new nova.Request(body, 'studio') : new nova.Request(Buffer.from(body), silent, 'studio');
    return Object.assign(req, { address, destination: sender, port, rcvIndex: card, deviceType, ...(timeout && { timeout }) });
  };
  const send = (body, at, silent) => writable().link.session.connection.send(request(body, at, silent));

  /** Cards to ask what all cards show: the first of each port, and card 1 of port 1 when no arrangement is known. */
  function witnesses() {
    const first = (get('device')?.cabinets ?? []).filter((c) => c.card === 1).slice(0, 3);
    return first.length ? first.map(targetOf) : [{ sender: 0, port: 0, receivingCard: 0 }];
  }
  /** What a card has at `address`; null when none of the asked ones answers. */
  async function readCard(address, length, { link } = writable(), asked = witnesses()) {
    for (const { sender, port, receivingCard } of asked) {
      const reply = await link.session.connection.trySend(request(length, { address, sender, port, card: receivingCard, deviceType: RECEIVING_CARD, timeout: CARD_MS }));
      if (reply?.ack === 0 && reply.data.length === length) return [...reply.data];
    }
    return null;
  }
  /** Writes to every card of every port, and reads it back. */
  async function writeCards(address, bytes) {
    await send(bytes, { ...ALL, address, deviceType: RECEIVING_CARD }, true);
    for (const until = Date.now() + TAKE_MS; ; await delay(20)) {
      const got = await readCard(address, bytes.length);
      if (!got) throw fail('timeout', `no receiving card of ${name} answered`);
      if (got.every((byte, i) => byte === bytes[i])) return;
      if (Date.now() > until) throw fail('failed', `the receiving cards of ${name} did not take it`);
    }
  }

  /** What a VX processor shows by itself, `[mode, picture]`; null for another model. */
  async function readVx({ link } = writable()) {
    const reply = status.vx ? await link.session.connection.trySend(request(2, { address: REG.vxDisplay })) : null;
    return reply?.ack === 0 && reply.data.length === 2 ? [...reply.data] : null;
  }
  async function writeVx(mode, picture = 0) {
    await send([mode, picture], { address: REG.vxDisplay });
    const got = await readVx();
    if (got && (got[0] !== mode || got[1] !== picture)) throw fail('failed', `${name} did not take it`);
  }

  const LAYER = ['x', 'y', 'width', 'height'];
  /** Where a VX processor puts its picture; null for another model. */
  async function readLayer({ link } = writable()) {
    const reply = status.vx ? await link.session.connection.trySend(request(LAYER.length * 4, { address: REG.vxLayer })) : null;
    return reply?.ack === 0 && reply.data.length === LAYER.length * 4 ? Object.fromEntries(LAYER.map((name, i) => [name, reply.data.readInt32LE(i * 4)])) : null;
  }

  /** What the screen shows now, into KV. What nobody answers for is not known, and what was known is not true any more. */
  async function mirror(of = writable()) {
    const vx = await readVx(of);
    const layer = await readLayer(of);
    const picture = await readCard(REG.picture, 3, of);
    const brightness = picture && (await readCard(REG.brightness, 1, of));
    const shown = picture && (await readCard(REG.labels, 1, of));
    if (session && session !== of) return;
    await patchStatus({ cards: !!picture });
    if (layer) await put('layer', layer);
    else if (get('layer') !== undefined) await params.delete(key('layer'));
    const unknown = picture ? [] : ['brightness', 'labels', ...(vx ? [] : ['display', 'test'])];
    for (const one of unknown) if (get(one) !== undefined) await params.delete(key(one));
    if (!picture && !vx) return;
    const [black, test, frozen] = picture ?? [0, 0, 0];
    const [mode, vxTest] = vx ?? [VX_MODE.normal, 0];
    await put('display', black || mode === VX_MODE.black ? 'black' : frozen || mode === VX_MODE.freeze ? 'freeze' : 'normal');
    await put('test', (test ? TEST_OF[test] : mode === VX_MODE.test && VX_TEST_OF[vxTest]) || 'off');
    if (!picture) return;
    if (brightness) await put('brightness', Math.round(brightness[0] / 2.55));
    if (shown) labels = { 1: false, 5: true }[shown[0]] ?? labels;
    await put('labels', labels);
  }

  // ── connection ──

  /** The processor's arrangement and how many ports it has. */
  async function readDevice(of) {
    const { screens } = of;
    of.config = await screens.readTopology();
    of.sent = null;
    const [first] = screens.devices;
    await put('device', { cabinets: cabinetsOf(of.config.screens) });
    await patchStatus({ ports: first?.portCount, senders: screens.devices.length, unsaved: false, unread: '' });
  }

  async function follow(target, address, signal) {
    let attempt = 0;
    let error = '';
    while (!signal.aborted) {
      let link = null;
      const stop = () => link?.close();
      try {
        await setStatus({ state: 'connecting', address, error });
        link = await open(target);
        signal.addEventListener('abort', stop);
        if (signal.aborted) stop();
        const model = await link.session.ReadControllerModelId(0);
        labels = false;
        const next = { link, screens: new Screens(link.session), config: null, sent: null };
        await setStatus({ state: 'reading', address, model: modelName(model), vx: isVx(model), error: '' });
        // One whose stored arrangement cannot be read still has a brightness and test pictures.
        await readDevice(next).catch(async (err) => {
          if (!link.session.connection.isConnected) throw err;
          warn(`${name}: its arrangement cannot be read: ${err.message}`);
          await put('device', { cabinets: [] });
          await patchStatus({ unread: err.message });
        });
        const [first] = next.screens.devices;
        await patchStatus({ model: modelName(model, first?.name) });
        await mirror(next);
        session = next;
        attempt = 0;
        log(`${name}: connected to ${status.model} at ${address}`);
        await patchStatus({ state: 'online' });
        error = await Promise.race([link.closed, poll(next, signal)]);
      } catch (err) {
        error = err.message;
      }
      link?.close();
      signal.removeEventListener('abort', stop);
      session = null;
      if (signal.aborted) return;
      if (attempt === 0) warn(`${name}, ${address}: ${error}`);
      await setStatus({ ...status, state: 'offline', address, error });
      await delay(BACKOFF_MS[Math.min(attempt++, BACKOFF_MS.length - 1)], null, { signal }).catch(() => {});
    }
  }

  /** Until the processor does not answer any more: resolves with why. A long job has the line for itself. */
  async function poll(of, signal) {
    while (!signal.aborted && of.link.session.connection.isConnected) {
      await delay(POLL_MS, null, { signal }).catch(() => {});
      if (signal.aborted) break;
      if (job) continue;
      const reply = await of.link.session.connection.trySend(request(2, { address: REG.model })).catch((err) => err);
      if (reply instanceof Error) return reply.message;
      if (!reply && !job) return 'the processor does not answer';
      if (!job && of === session) await mirror(of).catch(() => {});
    }
    return of.link.closed;
  }

  let following = null; // { address, stop, done }
  async function leave() {
    if (!following) return;
    const { address, stop, done } = following;
    following = null;
    stop.abort();
    await done;
    await setStatus({ ...status, state: 'offline', address, error: '' });
  }

  function writable() {
    if (!session) throw fail('offline', `${name} is not connected`);
    return session;
  }

  // ── sets ──

  const sets = {
    async brightness(percent) {
      await writeCards(REG.brightness, [Math.round(percent * 2.55)]);
    },
    /** By the cards, which works whatever the processor plays; by a VX processor when none answers. */
    async display(mode) {
      const vx = await readVx();
      const own = vx && (vx[0] === VX_MODE.black || vx[0] === VX_MODE.freeze); // somebody did it on the front panel
      const picture = await readCard(REG.picture, 3);
      if (picture || !vx) {
        await writeCards(REG.picture, [mode === 'black' ? 0xff : 0, picture?.[1] ?? 0, mode === 'freeze' ? 0xff : 0]);
        if (own) await writeVx(VX_MODE.normal);
      } else if (mode !== 'normal' || own) await writeVx(VX_MODE[mode]);
    },
    /** A picture is to be seen, so it ends a black or frozen screen. */
    async test(picture) {
      const inProcessor = PROCESSOR_TESTS[picture];
      const vx = await readVx();
      if (inProcessor !== undefined) await writeVx(VX_MODE.test, inProcessor);
      else if (vx && vx[0] !== VX_MODE.normal && (picture !== 'off' || vx[0] === VX_MODE.test)) await writeVx(VX_MODE.normal);
      const shown = await readCard(REG.picture, 3);
      if (!shown && vx && !CARD_TESTS[picture]) return;
      const [black, test, frozen] = shown ?? [0, 0, 0];
      const next = CARD_TESTS[picture] ?? 0;
      if (picture === 'off') await writeCards(REG.picture, [black, 0, frozen]);
      else if (black || frozen || test !== next) await writeCards(REG.picture, [0, next, 0]);
    },
    async layer(next) {
      const bytes = Buffer.alloc(LAYER.length * 4);
      LAYER.forEach((one, i) => bytes.writeInt32LE(next[one], i * 4));
      await send(bytes, { address: REG.vxLayer });
      const got = await readLayer();
      if (got && LAYER.some((one) => got[one] !== next[one])) throw fail('failed', `${name} did not take it: it has ${LAYER.map((one) => got[one]).join(', ')}`);
    },
    async labels(on) {
      await writable().screens.setMapping(on);
      labels = on;
    },
  };

  /** Throws when a set could not reach the screen now: the show check asks this before GO. */
  function checkSet(param, next) {
    if (param === 'layout') return;
    if (!sets[param]) throw fail('read-only', `${key(param)} is the processor's to write`);
    writable();
    if (param === 'layer' && !status.vx) throw fail('unsupported', `${status.model} does not scale its picture from here`);
    if (param === 'test' && next in PROCESSOR_TESTS && !status.vx) throw fail('unsupported', `${status.model} has no test picture ${next}`);
  }
  async function change(param, next, { deleted }) {
    checkSet(param, next);
    if (param === 'layout') return;
    if (deleted) throw fail('unsupported', `${key(param)} is not deleted`);
    if (job) throw fail('busy', `${name} is busy: ${job}`);
    await sets[param](next);
    await mirror();
  }

  // ── long jobs, one at a time ──

  async function during(what, total, fn) {
    const of = writable();
    if (job) throw fail('busy', `${name} is busy: ${job}`);
    job = what;
    const step = (done) => put('job', { what, done, total });
    try {
      await step(0);
      return await fn(of, step);
    } catch (err) {
      throw isCode(err.code) ? err : fail('failed', err.message);
    } finally {
      job = null;
      await params.delete(key('job'));
    }
  }

  const cardsOf = (of) => (of.sent ?? get('device')?.cabinets ?? []).filter(isWired);
  /** The cabinet at an address an operator gave; it need not be in the arrangement, since a card may be tried before it is. */
  const cabinetAt = ({ sender = 1, port, card }) => ({ sender, port, card });

  const stamp = () => new Date().toISOString().slice(0, 19).replace(/:/g, '-').replace('T', ' ');
  async function backup(of) {
    const file = `arrangements/${name.replace(/[^\p{L}\p{N} _-]/gu, '_')} ${stamp()}.scr`;
    await files.put(file, nova.encodeScreenConfig(of.config));
    return { file, url: files.url(file) };
  }

  /** The cabinets whose cards do not answer. */
  async function absent(of, cabinets) {
    const missing = [];
    for (const chain of chains(cabinets).values()) {
      let row = 0;
      for (const c of chain) {
        const there = row < ENOUGH && (await readCard(REG.picture, 3, of, [targetOf(c)]));
        row = there ? 0 : row + 1;
        if (!there) missing.push(c);
      }
    }
    return missing;
  }

  /** Puts an arrangement in use. Each card is told its size, but not the missing ones: waiting for their answer would end it halfway. */
  async function apply(of, config, missing) {
    const skipped = new Set(missing.map((c) => Object.values(targetOf(c)).join('/')));
    const { connection } = of.link.session;
    const { send: pass } = connection;
    connection.send = (req) =>
      req.deviceType === RECEIVING_CARD && skipped.has([req.destination, req.port, req.rcvIndex].join('/')) ? Promise.resolve({ ack: 0, data: Buffer.alloc(0) }) : pass.call(connection, req);
    try {
      await of.screens.applyTopology(config);
    } finally {
      connection.send = pass;
    }
  }

  /** Sends the wired cabinets of the edited arrangement, also when not all of their cards are there. What the processor had goes to a file first. It is used at once, and lost at power-off until `save`. */
  const sendLayout = () =>
    during('send', 3, async (of, step) => {
      const cabinets = wiredOf((get('layout') ?? get('device'))?.cabinets);
      if (!cabinets.length) throw fail('invalid', 'no cabinet has a cable');
      const wrong = problems(cabinets, { ports: status.ports });
      if (wrong.length) throw fail('invalid', `the arrangement cannot be sent: ${wrong.map((p) => `${p.code} (${p.cabinets.slice(0, 3).map((i) => cabinetLabel(cabinets[i]) || i + 1).join(', ')})`).join('; ')}`);
      const missing = await absent(of, cabinets);
      await readDevice(of); // what it has now, whoever changed it
      const kept = of.config.screens.length ? await backup(of) : null;
      await step(1);
      const config = { ...of.config, screens: [screenOf(cabinets, of.config.screens)] };
      try {
        await apply(of, config, missing);
      } catch (err) {
        await patchStatus({ unsaved: true }); // some of it may be in use
        throw err;
      }
      of.config = config;
      of.sent = cabinets;
      await put('device', { cabinets });
      await patchStatus({ unsaved: true });
      await step(2);
      await mirror(of);
      return { backup: kept?.file ?? null, missing: missing.map(cabinetLabel) };
    });

  /** Makes what the processor and the cards do now what they do after power-on. Cards that are not there have nothing to keep. */
  const save = () => {
    const cabinets = session ? cardsOf(session) : [];
    return during('save', cabinets.length + 1, async (of, step) => {
      if (!of.config?.screens.length) throw fail('invalid', `${name} has no arrangement to save`);
      await of.screens.persistTopology(of.config);
      const missing = await absent(of, cabinets);
      const silent = await each(of, cabinets.filter((c) => !missing.includes(c)), step, 1 + missing.length, (c) => of.screens.persistReceivingCardConfig(targetOf(c)));
      if (silent.length) throw fail('failed', `the arrangement is saved, but these cards did not save their settings: ${silent.join(', ')}`);
      await patchStatus({ unsaved: false });
      return { missing: missing.map(cabinetLabel) };
    });
  };

  /**
   * `fn` for every cabinet; returns the names of those where it failed. One that is gone does not keep the others from it, and is asked
   * for a sign of life first: a card may take 15 s to save, so that is how long one would wait for it.
   */
  async function each(of, cabinets, step, from, fn) {
    const failed = [];
    for (const [i, c] of cabinets.entries()) {
      try {
        if (!(await readCard(REG.picture, 3, of, [targetOf(c)]))) throw new Error('no answer');
        await fn(c);
      } catch (err) {
        if (session !== of) throw err;
        warn(`${name}, card ${cabinetLabel(c)}: ${err.message}`);
        failed.push(cabinetLabel(c));
      }
      await step(from + i + 1);
    }
    return failed;
  }

  /** Asks every card of the arrangement for its state, and tells it as they answer: one not asked yet keeps what the check before found. */
  const check = () => {
    const cabinets = session ? cardsOf(session) : [];
    return during('check', cabinets.length, async (of, step) => {
      const before = new Map((get('cards')?.list ?? []).map((c) => [cabinetLabel(c), c]));
      const list = [];
      const tell = async () => {
        const rest = cabinets.slice(list.length).map((c) => before.get(cabinetLabel(c))).filter(Boolean);
        await put('cards', { at: Date.now(), list: [...list, ...rest] });
        await step(list.length);
      };
      // By the clock and not after a card: one that is gone takes long to give up on, and the others are not to wait for it.
      let told = 0;
      let telling = Promise.resolve();
      const timer = setInterval(() => {
        if (told === list.length) return;
        told = list.length;
        telling = telling.then(tell).catch(() => {});
      }, TELL_MS);
      try {
        for (const c of cabinets) list.push(cardOf(c, await of.screens.diagnoseReceivingCard(targetOf(c), { bitErrors: true, model: true })));
      } finally {
        clearInterval(timer);
        await telling;
      }
      await tell();
      return { cards: list.length, missing: list.filter((c) => !c.ok).length };
    });
  };

  /** Programs receiving cards from a cabinet file: which panel is on them, how it is scanned and driven. */
  const configure = (bytes, { all, save: keep = true, ...at }) => {
    const cabinets = session && all ? cardsOf(session) : all ? [] : [cabinetAt(at)];
    let config;
    try {
      config = nova.decodeReceivingCardConfig(bytes);
      if (!config.getParameters().length) throw new Error('it has no settings to send');
    } catch (err) {
      throw fail('invalid', `not a cabinet file that can be sent: ${err.message}`);
    }
    return during('configure', cabinets.length, async (of, step) => {
      if (!cabinets.length) throw fail('invalid', `${name} has no arrangement, so its cards are not known`);
      const failed = await each(of, cabinets, step, 0, async (c) => {
        await of.screens.applyReceivingCardConfig(targetOf(c), config);
        if (keep) await of.screens.persistReceivingCardConfig(targetOf(c));
      });
      await mirror(of);
      if (failed.length) throw fail('failed', `these cards did not take it: ${failed.join(', ')}`);
    });
  };

  return {
    checkSet,
    change,
    get name() {
      return name;
    },
    get online() {
      return session !== null;
    },
    get status() {
      return status;
    },
    get,
    send: sendLayout,
    save,
    check,
    configure,
    read: () => during('read', 1, async (of) => (await readDevice(of), await mirror(of))),
    backup: () => during('backup', 1, async (of) => {
      if (!of.config?.screens.length) throw fail('invalid', `${name} has no arrangement`);
      return backup(of);
    }),
    /** The settings of one card as a cabinet file, for a card that replaces another. */
    copyCard: ({ file, ...at }) =>
      during('copyCard', 1, async (of) => {
        const read = await of.screens.readReceivingCardConfig(targetOf(cabinetAt(at)));
        const path = `cabinets/${file.replace(/\.rcfgx$/i, '')}.rcfgx`;
        await files.put(path, nova.encodeReceivingCardConfig(read));
        return { file: path };
      }),
    identify: async (at) => {
      if (job) throw fail('busy', `${name} is busy: ${job}`);
      await writable().screens.identifyCabinet(targetOf(cabinetAt(at)), { durationMs: LABELS_MS });
    },
    async preset(n) {
      writable();
      if (!status.vx) throw fail('unsupported', `${status.model} takes no presets from here`);
      if (!(n >= 1 && n <= PRESETS)) throw fail('invalid', `presets are 1 to ${PRESETS}`);
      await send([n - 1], { address: REG.vxPreset });
    },
    /** What the show check says of it. */
    problems() {
      const processor = name;
      if (!session) return [{ code: 'offline', processor }];
      const layout = get('layout')?.cabinets;
      const missing = (get('cards')?.list ?? []).filter((c) => !c.ok);
      return [
        !status.cards && { code: 'noCards', processor },
        missing.length > 0 && { code: 'missing', processor, cards: missing.map(cabinetLabel).slice(0, 8).join(', ') },
        (get('test') ?? 'off') !== 'off' && { code: 'test', processor },
        get('labels') === true && { code: 'labels', processor },
        get('display') === 'freeze' && { code: 'freeze', processor },
        layout && !sameLayout(wiredOf(layout), get('device')?.cabinets) && { code: 'unsent', processor },
        status.unsaved && { code: 'unsaved', processor },
      ].filter(Boolean);
    },
    /** Connects to where the record says; a new name alone keeps the connection. */
    async use(record, target) {
      name = record.name || id;
      const address = JSON.stringify(target);
      if (following?.of === address) return;
      await leave();
      const stop = new AbortController();
      following = { of: address, address: record.address, stop, done: follow(target, record.address, stop.signal) };
    },
    stop: leave,
  };
}
