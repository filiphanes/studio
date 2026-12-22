/** Planned cues in the running engine: they fire at their time, jump the playhead, wait on hold and never fire twice. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { BusClient } from '../../../public/bus-client.js';
import { startHub, until, wait } from '../../../test/helpers/browser-harness.mjs';

const clock = (ms) => new Date(ms).toTimeString().slice(0, 8);

test('planned cues: fired at their time from the top, on hold, passed by hand', { timeout: 60_000 }, async (t) => {
  const hub = await startHub({ env: { STUDIO_WATCH_MS: '0' } });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(async () => (await bus.kv.fetch(`ext/rundown/${bus.server.name}`).catch(() => null))?.status === 'running', { what: 'rundown engine' });
  const fired = []; // [cue, show ms]
  bus.subscribe('probe/@fire/*', (_data, key) => fired.push([key.split('/').pop(), bus.now()]));
  const names = () => fired.map(([id]) => id);
  const live = () => bus.kv.fetch('rundown/live');
  const planned = () => bus.kv.fetch('rundown/planned');
  const cue = (id, order, extra = {}) => bus.kv.put(`rundown/list/show/cues/${id}`, { order, actions: [{ op: 'put', key: `probe/@fire/${id}`, value: 1 }], ...extra });
  /** A whole second at least `ahead` ms away: planned times have seconds. */
  const inMs = (ahead) => Math.ceil((bus.now() + ahead) / 1000) * 1000;

  await bus.kv.put('rundown/list/show', { name: 'Show' });
  await bus.kv.put('rundown/active', 'show');
  const due = inMs(2000);
  await cue('a', 1);
  await cue('b', 2, { plannedTime: clock(due) });
  await cue('b2', 3, { plannedTime: clock(due) }); // two cues of one moment
  await cue('c', 4);
  await cue('d', 5);
  await assert.rejects(cue('bad', 6, { plannedTime: '25:00' }), (err) => err.code === 'invalid');

  await until(async () => (await planned())?.cue === 'b', { what: 'the next planned cue' });
  assert.deepEqual(await planned(), { list: 'show', cue: 'b', at: due });
  assert.deepEqual(fired, [], 'nothing before its time');
  await until(() => fired.length === 2, { what: 'both planned cues' });
  assert.deepEqual(names(), ['b', 'b2'], 'the cue before them is passed over; each fires once, in order');
  for (const [id, at] of fired) assert.ok(at >= due - 5 && at < due + 500, `${id} fired ${Math.round(at - due)} ms from its time`);
  assert.equal((await live()).cue, 'b2', 'the playhead is on the last one');
  await until(async () => (await planned()) === null, { what: 'nothing planned ahead' });

  // On hold no cue fires, and a time that passed on hold is not made up for.
  await bus.request('rundown/@command/hold', true);
  const held = inMs(1000);
  await cue('c', 4, { plannedTime: clock(held) });
  await wait(held + 700 - bus.now());
  assert.equal(await planned(), null);
  await bus.request('rundown/@command/hold'); // the other way round
  assert.equal(await bus.kv.fetch('rundown/hold'), false);
  await wait(500);
  assert.equal(fired.length, 2, 'not fired late');
  const next = new Date(held);
  next.setDate(next.getDate() + 1);
  assert.equal((await planned()).at, next.getTime(), 'the next time is tomorrow’s');

  // Taken early by hand: its time finds the playhead on it, and nothing happens again.
  const early = inMs(1500);
  await cue('d', 5, { plannedTime: clock(early) });
  await until(async () => (await planned())?.cue === 'd', { what: 'the last cue planned' });
  await bus.kv.put('rundown/cue', 'd');
  await wait(early + 700 - bus.now());
  assert.deepEqual(names(), ['b', 'b2', 'd']);
  assert.equal(await planned(), null);
});
