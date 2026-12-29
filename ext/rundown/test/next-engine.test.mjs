/** NEXT in the running engine: graphics with steps, a slideshow beside them.   node test/run.mjs ext/rundown/test/next-engine.test.mjs */
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '@studio/bus';
import { ROOT, startHub, until } from '../../../test/helpers/browser-harness.mjs';

test('NEXT steps what came on last, and takes nothing off air', { timeout: 40_000 }, async (t) => {
  const graphic = (id, source, order) => ({ order, actions: [{ op: 'set', key: `ograf/main/${source}/graphic`, value: id }, { op: 'set', key: `ograf/main/${source}/playing`, value: true }] });
  const pic = (id, order) => ({ order, parent: 'g', actions: [{ op: 'set', key: 'media/program/file', value: `/files/ograf/media/${id}.png` }] });
  const cues = { points: graphic('three-steps', 'points', 1), logo: graphic('logo-bug', 'logo', 2), g: { order: 3, group: 'playlist', loop: true, hold: 600, actions: [] }, p1: pic('p1', 1), p2: pic('p2', 2) };
  const hub = await startHub({
    async setup(home) {
      const to = path.join(home, 'files', 'ograf');
      await fsp.cp(path.join(ROOT, 'ograf'), to, { recursive: true });
      const manifest = JSON.parse(await fsp.readFile(path.join(to, 'graphics', 'broadcast', 'logo_bug.ograf.json'), 'utf8'));
      await fsp.writeFile(path.join(to, 'graphics', 'broadcast', 'three_steps.ograf.json'), JSON.stringify({ ...manifest, id: 'three-steps', stepCount: 3 }));
    },
    seed: { 'rundown/active': 'show', 'rundown/list/show': { name: 'Show' }, ...Object.fromEntries(Object.entries(cues).map(([id, cue]) => [`rundown/list/show/cues/${id}`, cue])) },
  });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  const get = (key) => bus.kv.fetch(key).catch(() => undefined);
  for (const ext of ['rundown', 'media', 'ograf']) await until(async () => (await get(`ext/${ext}/${bus.server.name}`))?.status === 'running', { what: ext });
  const next = (id = null) => bus.request('rundown/@command/next', id);
  const state = () => get('ograf/main/points/state');
  const runs = (id) => until(async () => (await get('rundown/running'))?.some((r) => r.cue === id), { what: `${id} runs` });

  await assert.rejects(next(), (err) => err.code === 'not-found');
  await bus.kv.put('rundown/cue', 'points');
  await runs('points');
  await until(async () => (await state())?.step === 0, { what: 'the first step' });
  await bus.kv.put('rundown/cue', 'logo');
  await runs('logo');
  for (const step of [1, 2]) {
    await next();
    await until(async () => (await state()).step === step, { what: `step ${step}` });
  }
  await until(async () => !(await state()).more, { what: 'the last step' });
  await assert.rejects(next(), (err) => err.code === 'not-found');
  assert.equal(await get('ograf/main/points/playing'), true, 'the last step stays on air');

  await bus.kv.put('rundown/cue', 'g');
  await runs('p1');
  await next();
  await until(async () => (await get('media/program/live'))?.file?.endsWith('p2.png'), { what: 'the next picture' });
  await bus.kv.put('ograf/main/points/playing', true); // from its first step again
  await until(async () => (await state()).more, { what: 'the first step again' });
  await next('points');
  await until(async () => (await state()).step === 1, { what: 'the step of the cue that was named' });
});
