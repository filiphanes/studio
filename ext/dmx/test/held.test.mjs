/**
 * Held values of the lighting engine (docs/MESH.md "Held values"), on a real hub and on the wire: levels and the current cue that go
 * back when what holds them is released. The playbacks are written here, as the Rundown would.
 *   make -C ext/dmx/engine && node test/run.mjs ext/dmx/test/held.test.mjs        (HUB_BIN=dist/studio-agent by default)
 */
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { once } from 'node:events';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '@studio/bus';
import { startHub, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { SKIP, copyExtension } from './dmx-host-bin.mjs';

const cue = (value) => ({ name: '', fadeSec: 0, delaySec: 0, autoFollowSec: 0, timeSec: 0, values: [{ fixtureId: 1, subId: 0, channelType: 1, value }] });
const list = { name: 'Main', mode: 'normal', tracking: 'none', fadeSec: 0, offFadeSec: 0, tcEnabled: false, tcOffset: 0 };
const RIG = {
  'dmx/family/1': { name: 'Dimmers', blend: 'htp', reactGm: true },
  'dmx/channel-type/1': { name: 'Intensity', family: 1, blend: 'htp', reactGm: true, defaultValue: 0 },
  'dmx/fixture-type/1': { name: 'Dimmer', image: '', gobos: [], channels: [{ channelType: 1, subId: 0, dmxChannel: 1, res: '8bit', invert: false, defaultValue: 0 }] },
  'dmx/fixture/1': { name: 'Dimmer', fixtureType: 1, universe: 1, address: 1 },
  'dmx/cuelist/1': list,
  'dmx/cue/1/1': cue(1),
  'dmx/cue/1/2': cue(0.4),
  'dmx/cue/1/3': cue(0.2),
};

test('dmx: levels and cues that are held go back', { timeout: 90_000, skip: SKIP }, async (t) => {
  const extDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-dmx-held-'));
  await copyExtension(extDir);
  const artnet = dgram.createSocket('udp4');
  const slots = []; // { at, value } of the dimmer, every frame
  artnet.on('message', (msg) => msg.readUInt16LE(8) === 0x5000 && slots.push({ at: Date.now(), value: msg[18] }));
  artnet.bind(0, '127.0.0.1');
  await once(artnet, 'listening');
  const route = { name: 'Local', enabled: true, protocol: 'artnet', host: '127.0.0.1', port: artnet.address().port, net: 0, subnet: 0, artUniverse: 0, universe: 1 };
  const hub = await startHub({ prefix: 'studio-dmx-held-', seed: { 'config/ext/dmx': { enabled: true }, ...RIG, 'dmx/interface/1': route }, env: { STUDIO_EXT_DIR: extDir } });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    artnet.close();
    bus.close();
    await hub.stop();
    await fsp.rm(extDir, { recursive: true, force: true });
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  const errors = [];
  bus.subscribe('event/dmx/error', (e) => errors.push(e));
  const get = (key) => bus.kv.fetch(key).catch(() => undefined);
  const slot = () => slots.at(-1)?.value;
  const wire = (value, what = '') => until(() => Math.abs(slot() - value) <= 1, { timeout: 8000, interval: 10, what: `${value} on the wire ${what} (${slot()})` }).catch((err) => assert.fail(`${err.message} ${slot()} ${hub.logs().slice(-600)}`));
  const reads = (key, value) => until(async () => JSON.stringify(await get(key)) === JSON.stringify(value), { timeout: 8000, what: `${key} = ${JSON.stringify(value)}` }).catch(async (err) => assert.fail(`${err.message}: ${JSON.stringify(await get(key))}`));
  const start = (id, record) => bus.kv.store(`playback/test/${id}`, { band: 'cue', startedAt: Math.round(bus.now()), ...record });
  const release = async (id) => bus.kv.store(`playback/test/${id}`, { ...(await get(`playback/test/${id}`)), releasedAt: Math.round(bus.now()) });
  const drop = (id) => bus.kv.store(`playback/test/${id}`, undefined);
  const LEVEL = 'dmx/cuelist/1/level';
  const CURRENT = 'dmx/cuelist/1/current';

  await until(async () => (await get('dmx/status'))?.compiled, { timeout: 20_000, what: 'compiled' });
  await bus.kv.put(CURRENT, 1);
  await wire(255);

  await t.test('a fade moves every frame, down and back; the key was not there and is not there after', async () => {
    slots.length = 0;
    await start('dim', { fadeIn: 500, fadeOut: 500, then: [{ to: LEVEL, value: 0.2 }] });
    await wire(51);
    await reads(LEVEL, 0.2);
    const down = slots.map((s) => s.value).filter((v, i, all) => i && v !== all[i - 1]);
    assert.ok(down.length >= 12 && down.every((v, i) => !i || v < down[i - 1]), `only down, in small steps: ${down}`);
    assert.deepEqual(await get(`held/${LEVEL}`), { by: ['test/dim'] });
    await release('dim');
    await wire(255);
    await reads(LEVEL, undefined);
    await reads(`held/${LEVEL}`, undefined);
  });

  await t.test('a hand counts at once, also during a fade, and goes with what holds the key', async () => {
    await bus.kv.put(LEVEL, 0.8);
    await start('dim', { fadeIn: 3000, then: [{ to: LEVEL, value: 0 }] });
    await until(() => slot() < 195, { what: 'it moves' });
    await bus.kv.put(LEVEL, 0.5);
    await wait(200);
    await wire(128);
    assert.deepEqual((await get(`held/${LEVEL}`)).hand['test/dim'].value, 0.5);
    await release('dim');
    await wire(204);
    await reads(`held/${LEVEL}`, undefined);
    assert.equal(await get(LEVEL), 0.8);
    await bus.kv.put(LEVEL, 1);
  });

  await t.test('the current cue switches, GO moves on inside it, and the list returns to where it was', async () => {
    await start('song', { fadeIn: 400, then: [{ to: CURRENT, value: 2 }] });
    await wire(102);
    await reads(CURRENT, 2);
    await bus.request('dmx/@command/go', null);
    await wire(51);
    await reads(CURRENT, 3);
    await release('song');
    await wire(255);
    await reads(CURRENT, 1);
    assert.equal((await get('dmx/cuelist/1/live')).current, 1);
  });

  await t.test('a cue covers a rule, whichever came first; started again it goes on from where it is', async () => {
    await start('cue', { then: [{ to: LEVEL, value: 0.6 }] });
    await wire(153);
    await start('rule', { band: 'auto', then: [{ to: LEVEL, value: 0.1 }] });
    await until(async () => (await get(`held/${LEVEL}`)).by.join() === 'test/rule,test/cue', { what: 'the rule beneath' });
    await wire(153);
    slots.length = 0;
    await start('cue', { fadeIn: 400, then: [{ to: LEVEL, value: 0.6 }] });
    await wait(500);
    assert.ok(slots.every((s) => Math.abs(s.value - 153) <= 1), `it stays: ${new Set(slots.map((s) => s.value)).size}`);
    await release('cue');
    await wire(26);
    await release('rule');
    await wire(255);
  });

  await t.test('playback/<id>/level mixes it', async () => {
    await start('dim', { then: [{ to: LEVEL, value: 0 }] });
    await wire(0);
    await bus.kv.store('playback/test/dim/level', 0.25);
    await wire(191);
    await bus.kv.store('playback/test/dim/level', undefined);
    await wire(0);
    await release('dim');
    await wire(255);
  });

  await t.test('set/held/<key>: let go, or change what is beneath; anything else is refused', async () => {
    await assert.rejects(bus.kv.delete(`held/${LEVEL}`), { code: 'not-found' });
    await start('dim', { then: [{ to: LEVEL, value: 0.2 }, { to: 'dmx/blackout', value: false }, { to: 'dmx/gm', value: 0.5 }] });
    await wire(26);
    await assert.rejects(bus.kv.put(`held/${LEVEL}`, { by: [] }), { code: 'unsupported' });
    await assert.rejects(bus.kv.put(`held/${LEVEL}`, { under: 'loud' }, { merge: true }), { code: 'invalid' });
    await bus.kv.put(`held/${LEVEL}`, { under: 0.4 }, { merge: true });
    await wait(100);
    await wire(26, 'nothing moves');
    await bus.kv.delete(`held/${LEVEL}`);
    await wire(51, 'the level is back, the grand master is held');
    await reads(LEVEL, 0.4);
    await release('dim');
    await wire(102);
    await bus.kv.put(LEVEL, 1);
  });

  await t.test('what cannot be held is said, and the rest holds', async () => {
    errors.length = 0;
    await start('odd', { then: [{ to: LEVEL, formula: 'under / nobody' }, { to: 'dmx/fixture/1', value: {} }, { to: CURRENT, value: 9 }, { to: 'dmx/gm', value: 0.5 }] });
    await wire(128);
    await until(() => errors.length === 3, { what: `three errors ${JSON.stringify(errors)}` });
    assert.deepEqual(errors.map((e) => e.address).sort(), [CURRENT, LEVEL, 'dmx/fixture/1']);
    assert.match(errors.find((e) => e.address === LEVEL).message, /no source is named "nobody"/);
    assert.equal(await get(CURRENT), 1);
    await release('odd');
    await wire(255);
    errors.length = 0;
    await start('self', { in: { own: LEVEL }, then: [{ to: LEVEL, formula: 'own / 2' }] });
    await until(() => errors.length === 1, { what: 'a level that is worked out from itself' });
    await drop('self');
  });

  await t.test('a formula: over what is beneath, from other values and streams, and with the time', async () => {
    errors.length = 0;
    await bus.kv.put(LEVEL, 0.8);
    await bus.kv.store('config/test/talk', { on: true, by: 0.5 });
    await start('duck', { band: 'auto', in: { talk: 'config/test/talk#on', by: ['config/test/talk#by', 1], voice: ['test/@voice', 1] }, then: [{ to: LEVEL, formula: 'if(talk, under * by * voice, under)' }] });
    await wire(102, 'under × 0.5');
    await reads(LEVEL, 0.4);
    assert.equal((await get(`held/${LEVEL}`)).under, 0.8);
    bus.publish('test/@voice', 0.5);
    await wire(51, 'the stream');
    await start('cue', { fadeIn: 300, then: [{ to: LEVEL, formula: 'under + 0.4' }] });
    await wire(153, 'a formula over a formula');
    await bus.kv.store('config/test/talk', { on: false });
    await wire(255, 'its result stays in the range');
    await reads(LEVEL, 1);
    await release('cue');
    await wire(204);
    await bus.kv.store('config/test/talk', { on: true, by: 0.25 });
    bus.publish('test/@voice', 1);
    await wire(51);
    await bus.kv.put(LEVEL, 0.5);
    await wire(128, 'a hand');
    await bus.kv.store('config/test/talk', { on: true, by: 0 });
    await wait(150);
    await wire(128, 'stays');
    await release('duck');
    await wire(204);
    slots.length = 0;
    await start('ramp', { then: [{ to: LEVEL, formula: 'min(1, t)' }] });
    await wire(255, 'one second later');
    const up = slots.map((s) => s.value).filter((v, i, all) => i && v !== all[i - 1]);
    assert.ok(up.length > 20 && up.slice(1).every((v, i) => v > up[i]), `every frame: ${up}`);
    await release('ramp');
    await wire(204);
    assert.deepEqual(errors, []);
  });

  await t.test("a rule's other conversions: as it is, onto a range, by a table", async () => {
    await bus.kv.store('config/test/pick', { db: -12, scene: 'dark', out: 0.6 });
    const from = async (line, value, what) => {
      await start('rule', { in: { db: 'config/test/pick#db', scene: 'config/test/pick#scene', out: 'config/test/pick#out' }, then: [{ to: LEVEL, ...line }] });
      await wire(value, what);
    };
    await from({ from: 'out' }, 153, 'as it is');
    await from({ from: 'db', scale: { in: [-60, 0], out: [0, 1], digits: 1 } }, 204, 'scaled');
    await from({ from: 'scene', table: [['bright', 1], ['dark', 0.1]] }, 26, 'by a table');
    await from({ from: 'db', table: [['dark', 0.1]], else: 0.5 }, 128, 'what is not in it');
    await from({ from: 'db', table: [['dark', 0.1]] }, 204, 'nothing: what is beneath');
    await start('rule', { in: { scene: 'config/test/pick#scene' }, then: [{ to: CURRENT, from: 'scene', table: [['dark', 3]] }, { to: 'dmx/blackout', formula: 'scene = "bright"' }] });
    await reads(CURRENT, 3);
    await reads('dmx/blackout', false);
    await bus.kv.store('config/test/pick', { scene: 'bright' });
    await reads('dmx/blackout', true);
    await reads(CURRENT, 1);
    await release('rule');
    await reads('dmx/blackout', undefined);
    await wire(204);
    await bus.kv.put(LEVEL, 1);
  });

  await t.test('an object that is deleted takes its level along', async () => {
    await bus.kv.put('dmx/group/5', { name: 'G', lines: [] });
    await start('dim', { then: [{ to: 'dmx/group/5/master', value: 0.5 }] });
    await reads('dmx/group/5/master', 0.5);
    await bus.kv.delete('dmx/group/5');
    await reads('dmx/group/5/master', undefined);
    await drop('dim');
    await reads('held/dmx/group/5/master', undefined);
    assert.equal(await get('dmx/group/5/master'), undefined);
  });

  await t.test('an engine that is started again holds on, and one released meanwhile goes back', async () => {
    const restart = async (meanwhile = async () => {}) => {
      const run = async () => (await bus.kv.fetch(`ext/dmx/${bus.server.name}`)) ?? {};
      const { pid } = await run();
      process.kill(pid, 'SIGKILL');
      await wait(30);
      slots.length = 0; // every frame from here on is the next engine's
      await meanwhile();
      await until(async () => (await run()).status === 'running' && (await run()).pid !== pid, { timeout: 20_000, what: 'another engine' });
      await until(() => slots.length > 3, { timeout: 10_000, what: 'frames' });
    };
    await bus.kv.put(LEVEL, 0.8);
    await start('dim', { then: [{ to: LEVEL, value: 0.2 }] });
    await wire(51);
    await reads(LEVEL, 0.2);
    await restart();
    assert.ok(slots.every((s) => Math.abs(s.value - 51) <= 1), `no other value: ${slots.map((s) => s.value)}`);
    assert.equal((await get(`held/${LEVEL}`)).under, 0.8);
    // A formula: its sources are read before anything moves.
    await bus.kv.store('config/test/talk', { on: true });
    await start('dim', { in: { talk: 'config/test/talk#on' }, then: [{ to: LEVEL, formula: 'if(talk, under / 2, under)' }] });
    await wire(102);
    await reads(LEVEL, 0.4);
    await restart();
    assert.ok(slots.every((s) => Math.abs(s.value - 102) <= 1), `no other value: ${slots.map((s) => s.value)}`);
    await wait(300);
    assert.ok(slots.every((s) => Math.abs(s.value - 102) <= 1), `and none later: ${slots.map((s) => s.value)}`);
    await restart(() => release('dim'));
    await wire(204);
    await reads(LEVEL, 0.8);
    await reads(`held/${LEVEL}`, undefined);
  });
});
