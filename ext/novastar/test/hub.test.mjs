/** The extension in a hub, on a simulated processor: records, sets, commands, files and the show check. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { BusClient } from '@studio/bus';
import { BIN, startHub, until } from '../../../test/helpers/browser-harness.mjs';
import { autoWire, grid, sameLayout } from '../layout.js';
import { startFake } from './fake-processor.mjs';

const WAIT = { timeout: 20_000, interval: 25 };

test('an LED processor in a hub', { timeout: 90_000, skip: !fs.existsSync(BIN) && 'dist/studio-agent not built (cargo dist)' }, async (t) => {
  const fake = await startFake({ cards: { 1: 6, 2: 6 } });
  const hub = await startHub({ prefix: 'studio-novastar-', seed: { 'config/ext/novastar': { enabled: true }, 'channel/novastar/led': { name: 'Wall', order: 0, address: fake.address } } });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
    await fake.stop();
  });
  const get = (name, id = 'led') => bus.kv.fetch(`novastar/${id}/${name}`).catch(() => undefined);
  const reads = (name, value) => until(async () => JSON.stringify(await get(name)) === JSON.stringify(value), { ...WAIT, what: `${name} = ${JSON.stringify(value)}` });
  const run = (id, arg = null) => bus.request(`novastar/@command/${id}`, arg, { timeout: 30_000 });
  const refused = (promise, code) => assert.rejects(promise, (err) => err.code === code || assert.fail(`${err.code} instead of ${code}: ${err.message}`));
  const checks = async () => (await bus.request('novastar/@check', null)).map(({ code }) => code);
  await until(async () => (await get('status'))?.state === 'online', { ...WAIT, what: 'online' });
  assert.deepEqual(fake.writes, [], 'connecting only reads');

  await bus.kv.put('novastar/led/brightness', 40);
  await reads('brightness', 40);
  assert.deepEqual(fake.card(2, 6, 0x02000001), [102]);
  await bus.kv.put('novastar/led/display', 'black');
  await reads('display', 'black');
  await bus.kv.put('novastar/led/display', 'normal');
  await refused(bus.kv.put('novastar/led/display', 'off'), 'invalid');
  await refused(bus.kv.put('novastar/led/status', {}), 'read-only');

  const cabinets = autoWire(grid({ cols: 6, rows: 2, width: 128, height: 128 }), { limit: 6 * 128 * 128 });
  await bus.kv.put('novastar/led/layout', { cabinets });
  assert.deepEqual(await checks(), ['unsent']);
  await run('send');
  assert.deepEqual(await checks(), ['unsaved']);
  await run('save', { channel: 'led' });
  assert.deepEqual(await checks(), []);
  assert.ok(sameLayout((await get('device')).cabinets, cabinets));
  assert.deepEqual(await run('check'), { cards: 12, missing: 0 });

  // A copy goes to a file, and comes back as an arrangement to edit.
  const { file, url } = await run('backup');
  assert.equal((await fetch(`http://127.0.0.1:${hub.port}${url}`)).status, 200);
  const opened = await bus.request('novastar/@arrangement', { file });
  assert.ok(sameLayout(opened.cabinets, cabinets));
  await refused(bus.request('novastar/@arrangement', { file: 'arrangements/none.scr' }), 'not-found');
  await refused(run('configure', { file: 'none.rcfgx', all: true }), 'not-found');
  await refused(run('configure', { file: '../../data/x', all: true }), 'invalid');
  assert.deepEqual(await bus.request('novastar/@files', { q: '' }), { items: [] });

  // Addresses: none that cannot be one, and no processor twice.
  await refused(bus.kv.put('channel/novastar/two', { name: 'Two', address: 'not an address' }), 'invalid');
  await refused(bus.kv.put('channel/novastar/two', { name: 'Two', address: fake.address }), 'exists');

  fake.drop();
  fake.hang(true);
  await until(async () => (await get('status')).state !== 'online', { ...WAIT, what: 'offline' });
  await refused(bus.kv.put('novastar/led/display', 'black'), 'offline');
  await refused(run('send'), 'offline');
  assert.deepEqual(await checks(), ['offline']);
});
