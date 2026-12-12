/**
 * KV write timestamps come from the writer's hybrid logical clock (public/kv.js _stamp): the show clock (the bus's
 * estimate of the hub's), but never older than the writer's last write or the newest revision it has seen. No
 * hub: a fake session records the writes (kv.write, an owner's direct write).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { Kv } from '../public/kv.js';
import { newerRevision } from '../public/revision.js';

function kvWithClock(clock) {
  const puts = [];
  const kv = new Kv({ whenOnline: async () => {}, request: async () => ({}), clock: () => clock.now });
  kv.attach({ put: async (key, data, opts) => puts.push({ key, ts: opts.timestamp }) });
  return { kv, puts };
}

test('a write is stamped with the show clock and returns that revision', async () => {
  const clock = { now: 1_765_000_000_250 }; // ms since the epoch
  const { kv, puts } = kvWithClock(clock);
  const { revision } = await kv.write('a', 1);
  assert.equal(puts.length, 1);
  assert.equal(puts[0].key, 'kv/a');
  assert.equal(revision, puts[0].ts.getNtp64().toString());
  assert.ok(puts[0].ts.getMsSinceUnixEpoch() - clock.now < 1); // the tie-breaker stays in the sub-millisecond fraction
});

test('timestamps strictly increase even when the clock stands still or steps back', async () => {
  const clock = { now: 1_765_000_000_000 };
  const { kv } = kvWithClock(clock);
  const a = (await kv.write('k', 1)).revision;
  const b = (await kv.write('k', 2)).revision; // same clock reading
  clock.now -= 50; // the estimate stepped back (a better clock sample)
  const c = (await kv.write('k', 3)).revision;
  assert.ok(newerRevision(b, a));
  assert.ok(newerRevision(c, b));
});

test('a write after seeing a revision is newer than it, whatever the local clock says', async () => {
  const clock = { now: 1_765_000_000_000 };
  const { kv } = kvWithClock(clock);
  const seen = ((BigInt(Math.floor(clock.now / 1000)) + 2n) << 32n).toString(); // a write 2 s ahead of us
  kv._observeRevision(seen);
  const { revision } = await kv.write('k', 1);
  assert.ok(newerRevision(revision, seen));
});

test('a write can be stamped at a given show time (a request applied at its arrival)', async () => {
  const clock = { now: 1_765_000_000_500 };
  const { kv, puts } = kvWithClock(clock);
  await kv.write('k', 1, { at: 1_765_000_000_100 });
  assert.ok(Math.abs(puts[0].ts.getMsSinceUnixEpoch() - 1_765_000_000_100) < 1);
});

test('two clients never produce the same revision, even in the same millisecond', async () => {
  const clock = { now: 1_765_000_000_000 };
  const one = kvWithClock(clock);
  const two = kvWithClock(clock);
  await one.kv.write('k', 1);
  await two.kv.write('k', 2);
  // The NTP64 differs by a per-client tie-breaker (a watch takes an equal revision for a repeat and
  // would miss the second write) …
  assert.notEqual(one.puts[0].ts.getNtp64(), two.puts[0].ts.getNtp64());
  // … and the source ids differ too (Zenoh's Timestamp is (ZenohId, NTP64)).
  assert.notDeepEqual(one.puts[0].ts.getId().toLeBytes(), two.puts[0].ts.getId().toLeBytes());
});
