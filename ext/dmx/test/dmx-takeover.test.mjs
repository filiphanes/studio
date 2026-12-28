/**
 * Two hubs of one show, each with a dmx engine (ext/dmx/engine/host/lead.c, docs/MESH.md "Controller leadership"): the
 * lower rank runs, the other one stands by and takes over when it goes, without a restart. Of two that ran apart, the
 * worse one steps down. The stage is one Art-Net receiver, which tells the engines apart by the sequence numbers of their
 * frames: on Linux both may send from port 6454.
 *
 *   node test/run.mjs ext/dmx/test/dmx-takeover.test.mjs   (HUB_BIN and DMX_HOST_BIN override the installed programs)
 */
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { once } from 'node:events';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '@studio/bus';
import { startHub, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { SKIP, copyExtension } from './dmx-host-bin.mjs';

const skip = SKIP ?? (process.platform === 'win32' ? 'no SIGSTOP' : undefined);
// One dimmer at slot 1, which cue 1 puts at full: slot 1 is the grand master.
const RIG = {
  'dmx/family/1': { name: 'Dimmers', blend: 'htp', reactGm: true },
  'dmx/channel-type/1': { name: 'Intensity', family: 1, blend: 'htp', reactGm: true, defaultValue: 0 },
  'dmx/fixture-type/1': { name: 'Dimmer', image: '', gobos: [], channels: [{ channelType: 1, subId: 0, dmxChannel: 1, res: '8bit', invert: false, defaultValue: 0 }] },
  'dmx/fixture/1': { name: 'Dimmer A', fixtureType: 1, universe: 1, address: 1 },
  'dmx/cuelist/1': { name: 'Main', mode: 'normal', tracking: 'none', fadeSec: 0, offFadeSec: 0, tcEnabled: false, tcOffset: 0 },
  'dmx/cue/1/1': { name: 'full', fadeSec: 0, delaySec: 0, autoFollowSec: 0, timeSec: 0, values: [{ fixtureId: 1, subId: 0, channelType: 1, value: 1 }] },
};

/** A TCP link to `port` that can be cut and healed. */
async function cable(t, port) {
  const open = new Set();
  let up = true;
  const server = net.createServer((near) => {
    if (!up) return near.destroy();
    const far = net.connect(port, '127.0.0.1');
    for (const [from, to] of [[near, far], [far, near]]) {
      open.add(from);
      from.on('error', () => {});
      from.on('close', () => (open.delete(from), to.destroy()));
      from.pipe(to);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const cut = () => {
    up = false;
    for (const socket of open) socket.destroy();
  };
  t.after(() => (cut(), server.close()));
  return { port: server.address().port, cut, heal: () => (up = true) };
}

/** Hubs `a` (rank 10, runs) and `b` (rank 20, stands by) of one show, with cue 1 on stage. */
async function show(t, namespace) {
  const artnet = dgram.createSocket('udp4');
  t.after(() => artnet.close());
  const frames = [];
  const engines = []; // { seq, at } of the last frame of each: the next one has the number after it (1 to 255)
  artnet.on('message', (msg) => {
    if (msg.toString('latin1', 0, 8) !== 'Art-Net\0' || msg.readUInt16LE(8) !== 0x5000) return;
    const [at, seq] = [Date.now(), msg[12]];
    let from = engines.filter((e) => seq === (e.seq % 255) + 1 && at - e.at < 1000).sort((x, y) => y.at - x.at)[0];
    if (!from) engines.push((from = {}));
    Object.assign(from, { seq, at });
    frames.push({ at, from, dimmer: msg[18] });
  });
  artnet.bind(0, '127.0.0.1');
  await once(artnet, 'listening');

  const pids = new Set(); // the engines outlive a killed hub
  t.after(() => pids.forEach((pid) => signal(pid, 'SIGKILL')));
  const start = async (name, rank, connect, more = {}) => {
    const seed = more.home ? {} : { 'config/ext/dmx': { enabled: true } };
    const hub = await startHub({
      ...more,
      seed,
      setup: more.home ? undefined : (home) => copyExtension(path.join(home, 'ext')),
      env: (home) => ({ STUDIO_NAMESPACE: namespace, STUDIO_WATCH_MS: '0', STUDIO_NAME: name, STUDIO_RANK: String(rank), STUDIO_EXT_DIR: path.join(home, 'ext'), ...(connect && { ZENOH_CONNECT: `tcp/127.0.0.1:${connect}` }), ...(more.zenohPort && { ZENOH_PORT: String(more.zenohPort) }) }),
    });
    t.after(() => hub.stop());
    const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
    t.after(() => bus.close());
    await until(() => bus.status === 'online', { what: 'bus', timeout: 30_000 });
    const engine = async () => {
      const pid = (await bus.kv.fetch(`ext/dmx/${name}`).catch(() => null))?.pid;
      if (pid) pids.add(pid);
      return pid;
    };
    return { ...hub, name, bus, engine, dmx: () => hub.logs().split('\n').filter((l) => l.includes('dmx')).join('\n') };
  };
  const a = await start('a', 10);
  await until(() => /dmx-host .* up/.test(a.logs()), { what: `A runs\n${a.logs()}`, timeout: 30_000 });
  for (const [key, value] of Object.entries(RIG)) await a.bus.kv.put(key, value);
  await a.bus.kv.put('dmx/interface/1', { name: 'Local', enabled: true, protocol: 'artnet', host: '127.0.0.1', port: artnet.address().port, net: 0, subnet: 0, artUniverse: 0, universe: 1 });
  await a.bus.request('dmx/@command/go', null);
  const link = await cable(t, a.bus.server.zenoh.port);
  const b = await start('b', 20, link.port);
  await until(() => /standing by: lead\/dmx\/10\//.test(b.logs()), { what: `B stands by\n${b.logs()}`, timeout: 30_000 });
  await until(() => frames.at(-1)?.dimmer === 255, { what: 'cue 1 on stage' });
  await until(async () => (await b.bus.kv.fetch('dmx/cuelist/1/current')) === 1, { what: "the show in B's copy" });
  await wait(1000);
  assert.ok(await a.engine());
  assert.ok(await b.engine());
  /** The engines that sent in the last `ms`. */
  const senders = (ms = 500) => new Set(frames.filter((f) => f.at > Date.now() - ms).map((f) => f.from));
  assert.equal(senders().size, 1, 'one engine sends');
  const gm = (hub, value) => hub.bus.kv.put('dmx/gm', value).then(() => true, () => false);
  const onStage = (level) => frames.at(-1)?.at > Date.now() - 300 && Math.abs(frames.at(-1).dimmer - level * 255) <= 1;
  /** Turns the grand master at `hub` until it is taken and seen on stage; how long that took. */
  const answers = async (hub, value, since, timeout) => {
    await until(() => gm(hub, value), { what: `${hub.name} takes dmx/gm\n${hub.dmx()}`, timeout, interval: 50 });
    await until(() => onStage(value), { what: `${value} on stage, not ${JSON.stringify(frames.at(-1))}\n${hub.dmx()}`, timeout: 5000 });
    return (Date.now() - since) / 1000;
  };
  return { a, b, link, frames, senders, start, answers, gm };
}

const signal = (pid, name) => {
  try {
    process.kill(pid, name);
  } catch {
    /* gone */
  }
};

test('hub A is stopped: B has the look and takes the grand master', { timeout: 120_000, skip }, async (t) => {
  const { a, b, frames, answers } = await show(t, 'dmx-stop');
  const pid = await b.engine();
  await a.bus.kv.put('dmx/gm', 0.8);
  await until(() => frames.at(-1).dimmer === 204, { what: 'the grand master on stage' });
  const mark = Date.now();
  await a.stop();
  const took = await answers(b, 0.4, Date.now(), 10_000);
  t.diagnostic(`B took dmx/gm ${took.toFixed(1)} s after A had stopped`);
  assert.ok(took < 5, `within seconds: ${took}`);
  assert.equal(await b.engine(), pid, 'the same process: nothing restarted it');
  // B may take the change before its first frame: 204 need not be seen again, but nothing else may be, such as a dark frame.
  const levels = new Set([204, ...frames.filter((f) => f.at > mark).map((f) => f.dimmer)]);
  assert.deepEqual([...levels], [204, 102], 'the look stays until the change');
});

test('A is frozen like a power cut: B takes over; A comes back to life: B steps down', { timeout: 180_000, skip }, async (t) => {
  const { a, b, senders, answers } = await show(t, 'dmx-power');
  const [engineA, engineB] = [await a.engine(), await b.engine()];
  t.after(() => [a.pid, engineA].forEach((pid) => signal(pid, 'SIGCONT')));
  const t0 = Date.now();
  for (const pid of [a.pid, engineA]) signal(pid, 'SIGSTOP');
  const took = await answers(b, 0.4, t0, 30_000);
  t.diagnostic(`B took dmx/gm ${took.toFixed(1)} s after the power cut`);
  assert.ok(took < 20, `within the lease and a moment: ${took}`);
  assert.equal(await b.engine(), engineB, 'the same process: nothing restarted it');

  for (const pid of [engineA, a.pid]) signal(pid, 'SIGCONT');
  await until(() => /lead\/dmx\/10\/\w+ leads: stepping down/.test(b.logs()), { what: `B steps down\n${b.dmx()}\n--- A\n${a.dmx()}`, timeout: 40_000 });
  await until(() => b.logs().match(/standing by: lead\/dmx\/10\//g)?.length === 2, { what: `B stands by again\n${b.dmx()}`, timeout: 20_000 });
  await answers(a, 0.6, Date.now(), 20_000);
  await wait(1000);
  assert.equal(senders().size, 1, 'one engine sends');
});

test('a split: each side runs its lights; healed, the worse one steps down, and of each key the newer write stays; then B can take over again', { timeout: 180_000, skip }, async (t) => {
  const { a, b, link, senders, answers, gm } = await show(t, 'dmx-split');
  link.cut();
  const took = await answers(b, 0.4, Date.now(), 30_000).catch(async (err) => {
    // both sides send to the one stage of this test, so the last frame may be A's
    if (!/on stage/.test(err.message)) throw err;
    return NaN;
  });
  t.diagnostic(`B took dmx/gm ${took.toFixed(1)} s after the cut`);
  assert.ok(await gm(a, 0.7), 'A runs on'); // later than B's
  await b.bus.kv.put('dmx/cue/1/2', { ...RIG['dmx/cue/1/1'], name: 'made at B' });
  await b.bus.kv.put('dmx/cue/1/1', { ...RIG['dmx/cue/1/1'], name: 'renamed at B' });
  await until(() => senders().size === 2, { what: 'each side has its engine', timeout: 5000 });

  link.heal();
  await until(() => /leads: stepping down/.test(b.logs()), { what: `B steps down\n${b.dmx()}`, timeout: 60_000 });
  const healed = Date.now();
  await until(() => senders(300).size === 1, { what: 'one engine sends', timeout: 5000 });
  t.diagnostic(`one engine sends ${((Date.now() - healed) / 1000).toFixed(1)} s after B saw A again`);
  for (const hub of [a, b]) {
    await until(async () => (await hub.bus.kv.fetch('dmx/gm')) === 0.7, { what: `A's grand master at ${hub.name}`, timeout: 30_000 });
    for (const [key, name] of [['dmx/cue/1/1', 'renamed at B'], ['dmx/cue/1/2', 'made at B']]) await until(async () => (await hub.bus.kv.fetch(key))?.name === name, { what: `${key} at ${hub.name}\n${a.dmx()}`, timeout: 30_000 });
  }
  await until(() => a.logs().match(/dmx-host .* up/g).length === 2, { what: `A starts over with them\n${a.dmx()}`, timeout: 30_000 });
  await until(() => /leads$|leads\n/.test(b.dmx().split('standing by').at(-1)), { what: `B stands by again\n${b.dmx()}`, timeout: 20_000 });
  await wait(4000);
  assert.equal(senders().size, 1, 'still one');

  await a.stop();
  await answers(b, 0.3, Date.now(), 10_000);
});

test('only hub A crashes: its engine leaves the lights to B, and starts over from the show as it is when the hub is back', { timeout: 180_000, skip }, async (t) => {
  const { a, b, frames, senders, answers, start } = await show(t, 'dmx-crash');
  const zenohPort = a.bus.server.zenoh.port;
  const t0 = Date.now();
  signal(a.pid, 'SIGKILL');
  const took = await answers(b, 0.4, t0, 30_000);
  t.diagnostic(`B took dmx/gm ${took.toFixed(1)} s after hub A was killed`);
  await until(() => senders(300).size === 1, { what: "A's engine, still running, sends nothing", timeout: 5000 }); // Zenoh's lease alone would take up to 10 s
  t.diagnostic(`one engine sends ${((Date.now() - t0) / 1000).toFixed(1)} s after hub A was killed`);

  const mark = Date.now();
  // The port A's surviving engine reconnects to: the hub's own, given again.
  const again = await start('a', 10, b.bus.server.zenoh.port, { home: a.home, zenohPort });
  await until(() => /dmx-host .* up/.test(again.logs()), { what: `A runs again\n${again.dmx()}\n--- B\n${b.dmx()}`, timeout: 60_000 });
  await until(() => /stepping down/.test(b.logs()), { what: 'B steps down', timeout: 20_000 });
  await wait(2000);
  assert.equal(senders().size, 1, 'one engine sends');
  assert.deepEqual([...new Set(frames.filter((f) => f.at > mark).map((f) => f.dimmer))], [102], "B's look never went back");
  assert.ok((await answers(again, 0.6, Date.now(), 10_000)) < 5);
});

test("hub A crashes while B's machine is off; B comes up and runs the show; A's hub is back: what was changed at B stays", { timeout: 120_000, skip }, async (t) => {
  const { a, b, link, senders, answers, start } = await show(t, 'dmx-crash-alone');
  const engineA = await a.engine();
  const zenohPort = a.bus.server.zenoh.port; // its engine reconnects there
  await b.stop({ keep: true });
  await wait(1000); // A's engine knows that no other one stands by
  signal(a.pid, 'SIGKILL');
  await wait(1000);
  assert.equal(senders().size, 1, "A's engine, now the only one, keeps the lights");

  const late = await start('b', 20, link.port, { home: b.home });
  await until(() => /dmx-host .* up/.test(late.logs()), { what: `B runs\n${late.dmx()}`, timeout: 30_000 });
  // A's engine has no link to anything, so both may send now: only what is on the bus tells what B took.
  await until(() => late.bus.kv.put('dmx/gm', 0.4).then(() => true, () => false), { what: `B takes dmx/gm\n${late.dmx()}`, timeout: 10_000 });
  await late.bus.kv.put('dmx/cue/1/2', { ...RIG['dmx/cue/1/1'], name: 'made at B' });
  await wait(1000);
  t.diagnostic(`${senders().size} engine(s) send while hub A is down`);

  const again = await start('a', 10, late.bus.server.zenoh.port, { home: a.home, zenohPort });
  await until(() => /stepping down/.test(late.logs()), { what: `B steps down\n${late.dmx()}\n--- A\n${again.dmx()}`, timeout: 40_000 });
  await until(() => /standing by: lead\/dmx\/10\//.test(late.logs()), { what: `B stands by\n${late.dmx()}`, timeout: 20_000 });
  await wait(3000);
  const now = await again.engine();
  t.diagnostic(`A's engine is ${now === engineA ? 'the same process' : 'a new process'}`);
  assert.equal(senders().size, 1, 'one engine sends');
  const kept = async (hub) => ({ gm: await hub.bus.kv.fetch('dmx/gm'), cue: (await hub.bus.kv.fetch('dmx/cue/1/2'))?.name });
  for (const hub of [again, late]) assert.deepEqual(await kept(hub), { gm: 0.4, cue: 'made at B' }, `B's changes at ${hub.name}\n--- A\n${again.dmx()}\n--- B\n${late.dmx()}`);
  await answers(again, 0.6, Date.now(), 10_000);
});

test('changes made at B while A is off stay when A is switched on first', { timeout: 120_000, skip }, async (t) => {
  const { a, b, start, answers, senders } = await show(t, 'dmx-turns');
  await a.stop({ keep: true });
  await until(() => b.bus.kv.put('dmx/cue/1/2', { ...RIG['dmx/cue/1/1'], name: 'made at B' }).then(() => true, () => false), { what: `B takes a cue\n${b.dmx()}`, timeout: 20_000 });
  await b.bus.kv.put('dmx/cue/1/1', { ...RIG['dmx/cue/1/1'], name: 'renamed at B' });
  await wait(1000);
  await b.stop({ keep: true });

  const a2 = await start('a', 10, undefined, { home: a.home });
  await until(() => /dmx-host .* up/.test(a2.logs()), { what: `A runs\n${a2.dmx()}`, timeout: 30_000 });
  assert.equal(await a2.bus.kv.fetch('dmx/cue/1/2'), undefined, 'A cannot know yet');
  const b2 = await start('b', 20, a2.bus.server.zenoh.port, { home: b.home });
  for (const hub of [a2, b2])
    for (const [key, name] of [['dmx/cue/1/1', 'renamed at B'], ['dmx/cue/1/2', 'made at B']])
      await until(async () => (await hub.bus.kv.fetch(key))?.name === name, { what: `${key} at ${hub.name}\n${a2.dmx()}`, timeout: 30_000 });
  await until(() => a2.logs().match(/dmx-host .* up/g).length === 2, { what: `A starts over with them\n${a2.dmx()}`, timeout: 30_000 });
  await answers(a2, 0.6, Date.now(), 10_000);
  await until(() => senders().size === 1, { what: 'one engine sends', timeout: 5000 }); // A's from before it started over may just have sent
  assert.equal((await a2.bus.kv.fetch('dmx/cue/1/2'))?.name, 'made at B');
});
