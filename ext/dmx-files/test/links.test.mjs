/**
 * The links of a show's effects over its show files, with dmx-host and Logic on a real hub: Logic deletes a link with its effect,
 * so a show brings its own back.
 *
 *   make -C ext/dmx/engine && node test/run.mjs ext/dmx-files/test/links.test.mjs        (HUB_BIN=dist/studio-agent by default)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { BusClient } from '@studio/bus';
import { linkRule, ruleKey } from '@studio/link-rule';
import { startHub, until } from '../../../test/helpers/browser-harness.mjs';

const demo = JSON.parse(fs.readFileSync(new URL('../../dmx/demo.show.json', import.meta.url), 'utf8')).records;
const effect = Object.entries(demo).find(([k]) => /^effect\/\d+$/.test(k))[1];

test('a show loaded again has the links of its effects', { timeout: 60_000 }, async (t) => {
  const hub = await startHub({ prefix: 'studio-show-links-', seed: { 'config/ext/dmx': { enabled: true }, 'config/ext/dmx-files': { enabled: true }, 'config/ext/logic': { enabled: true } } });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  for (const id of ['dmx', 'dmx-files', 'logic']) await until(async () => (await bus.kv.fetch(`ext/${id}/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 30_000, what: id });
  const ask = (name, arg) => bus.request(`dmx-files/@command/${name}`, arg, { timeout: 30_000 });
  const read = (key) => bus.kv.fetch(key);

  await ask('load', { name: 'demo' });
  await bus.kv.put('dmx/effect/901', effect);
  const [link, mine] = [ruleKey('link-mine'), ruleKey('mine')];
  const rule = linkRule('dmx/effect/901/@follow/speedHz', 'dmx/gm');
  await bus.kv.put(link, rule);
  await bus.kv.put(mine, { name: 'mine', enabled: false, in: { src: 'dmx/gm' }, then: [{ to: 'dmx/effect/901/@follow/size', from: 'src' }] });
  await ask('save', { name: 'linked' });

  await ask('load', { name: 'demo' });
  await until(async () => (await read(link)) === undefined, { what: 'the link gone with its effect' });
  assert.equal(await read('dmx/effect/901'), undefined);

  await ask('load', { name: 'linked' });
  assert.deepEqual(await read('dmx/effect/901'), effect);
  assert.deepEqual(await read(link), rule);
  assert.ok(await read(mine), 'a rule somebody made is no part of a show');

  // A link made after the save is not the saved show's.
  const later = ruleKey('link-later');
  await bus.kv.put(later, linkRule('dmx/effect/901/@follow/size', 'dmx/gm'));
  await ask('load', { name: 'linked' });
  assert.equal(await read(later), undefined);
  assert.deepEqual(await read(link), rule);
});
