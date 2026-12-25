/** Groups in the running engine: a slideshow plays beside the show, GO steps through a group, one fires all at once. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { BusClient } from '../../../public/bus-client.js';
import { startHub, until, wait } from '../../../test/helpers/browser-harness.mjs';

const PIC = '/files/ograf/media/';

test('groups: a playlist goes on by itself beside GO, is paused, stepped and taken over; step and together', { timeout: 60_000 }, async (t) => {
  const hub = await startHub({ env: { STUDIO_WATCH_MS: '0' } });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  for (const ext of ['rundown', 'media']) await until(async () => (await bus.kv.fetch(`ext/${ext}/${bus.server.name}`).catch(() => null))?.status === 'running', { what: ext });
  const fired = [];
  bus.subscribe('probe/@fire/*', (_data, key) => fired.push(key.split('/').pop()));
  const shown = []; // [file, show ms] as the channel takes them
  bus.kv.watch('media/program/live', (_key, live) => {
    const file = live?.visible ? live.file.slice(PIC.length) : null;
    if (shown.at(-1)?.[0] !== file) shown.push([file, bus.now()]);
  });
  const key = (id) => `rundown/list/show/cues/${id}`;
  const cue = (id, order, more = {}) => bus.kv.put(key(id), { order, actions: [{ op: 'put', key: `probe/@fire/${id}`, value: 1 }], ...more });
  const pic = (id, order, more = {}) => bus.kv.put(key(id), { order, actions: [{ op: 'set', key: 'media/program/file', value: `${PIC}${id}.png` }], ...more });
  const run = (command, arg) => bus.request(`rundown/@command/${command}`, arg);
  const at = async () => (await bus.kv.fetch('rundown/live')).cue;
  const groups = async () => (await bus.kv.fetch('rundown/groups')) ?? [];
  const now = () => shown.at(-1)?.[0];
  const until1 = (file) => until(() => now() === file, { interval: 10, timeout: 5000, what: file });

  await bus.kv.put('rundown/list/show', { name: 'Show' });
  await bus.kv.put('rundown/active', 'show');
  await cue('a', 1);
  await bus.kv.put(key('g'), { order: 2, title: 'Slides', group: 'playlist', loop: true, hold: 0.8, actions: [] });
  await pic('p1', 1, { parent: 'g' });
  await pic('off', 2, { parent: 'g', enabled: false });
  await pic('p2', 3, { parent: 'g', duration: 1.2 });
  await cue('b', 3);
  await bus.kv.put(key('s'), { order: 4, group: 'step', actions: [] });
  await cue('s1', 1, { parent: 's', continue: 'follow', postWait: 100 });
  await cue('s2', 2, { parent: 's' });
  await cue('s3', 3, { parent: 's' });
  await bus.kv.put(key('t'), { order: 5, group: 'together', actions: [] });
  await cue('t1', 1, { parent: 't' });
  await cue('t2', 2, { parent: 't' });
  await pic('last', 6);
  await assert.rejects(bus.kv.put(key('t'), { parent: 'g' }, { merge: true }), (err) => err.code === 'invalid');

  // The slideshow: 0.8 s and 1.2 s, round and round, in step with the clock.
  await run('go');
  await run('go');
  assert.equal(await at(), 'g');
  await until(() => shown.filter(([file]) => file === 'p1.png').length === 2, { interval: 20, what: 'the second round' });
  const [p1, p2, again] = shown.slice(-3);
  assert.deepEqual([p1[0], p2[0], again[0]], ['p1.png', 'p2.png', 'p1.png'], 'the one that is off is left out');
  assert.ok(Math.abs(p2[1] - p1[1] - 800) < 150 && Math.abs(again[1] - p2[1] - 1200) < 150, `${p2[1] - p1[1]} and ${again[1] - p2[1]} ms`);

  // The way in: the group's for its cues, one's own over it, none for what an operator takes by hand.
  const way = async () => (await bus.kv.fetch('media/program/live')).transition;
  assert.equal(await way(), null, 'a cut unless something says otherwise');
  await bus.kv.put(key('g'), { transition: 'fade', transitionDuration: 300 }, { merge: true });
  await bus.kv.put(key('p2'), { transition: 'dip' }, { merge: true });
  await until(async () => (await way())?.style === 'fade', { interval: 20, what: 'the fade of the group' });
  assert.equal(now(), 'p1.png');
  await until(async () => (await way())?.style === 'dip', { interval: 20, what: 'its own way in' });
  assert.deepEqual([now(), (await way()).duration], ['p2.png', 300]);
  await until1('p1.png');

  // GO goes on with the show beside it.
  await run('go');
  assert.equal(await at(), 'b');
  assert.deepEqual(fired, ['a', 'b']);
  await until1('p2.png');

  // Paused it stays; next and previous step it, still paused; its subcue by hand plays on and does not move the playhead.
  await run('playPause');
  const [paused] = await groups();
  assert.ok(paused.paused && paused.followAt === 0 && paused.left > 500, JSON.stringify(paused));
  await wait(1500);
  assert.equal(now(), 'p2.png');
  await run('next');
  await until1('p1.png');
  await run('previous', 'g');
  await until1('p2.png');
  await wait(1400);
  assert.equal(now(), 'p2.png', 'still paused');
  await bus.kv.put('rundown/cue', 'p1');
  await until1('p1.png');
  assert.equal(await at(), 'b');
  await until1('p2.png');

  // An edit counts from the next one on, without a new GO: another picture, and the one on air is taken out.
  await pic('p3', 4, { parent: 'g' });
  await bus.kv.delete(key('p2'));
  await until1('p3.png');
  await until1('p1.png');

  // GO through the step group (its first subcue goes on by itself), then all at once.
  fired.length = 0;
  await run('go');
  await until(() => fired.length === 2, { what: 's1 and s2' });
  assert.equal(await at(), 's2');
  await run('go');
  assert.equal(await at(), 's3');
  await run('go');
  assert.equal(await at(), 't');
  assert.deepEqual(fired.slice(0, 3), ['s1', 's2', 's3']);
  assert.deepEqual(fired.slice(3).sort(), ['t1', 't2']);
  assert.equal((await groups()).length, 1, 'the slideshow plays all along');

  // Another cue takes its channel: the slideshow is over and does not come back.
  await run('go');
  await until1('last.png');
  await until(async () => !(await groups()).length, { what: 'the group to end' });
  await wait(1500);
  assert.equal(now(), 'last.png');

  // Without Loop it is over after its last one, and goes on if it is set to; stopping it takes its picture off.
  await bus.kv.put(key('g'), { loop: false, continue: 'end' }, { merge: true });
  fired.length = 0;
  await bus.kv.put('rundown/cue', 'g');
  await until(() => fired.includes('b'), { what: 'the cue after the group' });
  assert.equal(now(), 'p3.png');
  assert.deepEqual(await groups(), []);
  await bus.kv.put('rundown/cue', 'g');
  await until1('p1.png');
  await wait(500);
  await run('stop', 'g');
  await until1(null);
  assert.deepEqual(await groups(), []);
  await wait(1200);
  assert.equal(now(), null);

  // A clip: the group waits for its length, goes on at its end, and pausing the group pauses it.
  await bus.kv.put(key('c'), { order: 7, group: 'playlist', actions: [] });
  await bus.kv.put(key('c1'), { order: 1, parent: 'c', actions: [{ op: 'set', key: 'media/program/file', value: `${PIC}clip.mp4` }] });
  await pic('c2', 2, { parent: 'c' });
  await bus.kv.put('rundown/cue', 'c');
  await until1('clip.mp4');
  await wait(500);
  assert.equal((await groups())[0].followAt, 0, 'its length is not known');
  await bus.kv.put('media/program/duration', 2);
  await until(async () => (await groups())[0].followDuration === 2000, { what: 'its length' });
  await run('playPause', 'c');
  assert.equal((await bus.kv.fetch('media/program/live')).paused, true);
  await wait(2000);
  assert.equal(now(), 'clip.mp4');
  await run('playPause');
  assert.equal((await bus.kv.fetch('media/program/live')).paused, false);
  await until1('c2.png');
  await run('stop');
  await until1(null);

  // A cue of its own: paused, it waits, and so does the cue after its end; a pause that comes late starts nothing.
  await bus.kv.put(key('v'), { order: 8, duration: 1.5, continue: 'end', actions: [{ op: 'set', key: 'media/program/file', value: `${PIC}clip.mp4` }] });
  await cue('w', 9);
  fired.length = 0;
  await run('playPause', { cue: 'v', paused: true });
  await wait(300);
  assert.equal(now(), null);
  await run('playPause', 'v');
  await until1('clip.mp4');
  await wait(500);
  await run('playPause', { cue: 'v', paused: true });
  await run('playPause', { cue: 'v', paused: true });
  assert.equal((await bus.kv.fetch('media/program/live')).paused, true);
  await wait(1700);
  assert.deepEqual(fired, []);
  assert.equal((await bus.kv.fetch('rundown/live')).followAt, 0);
  const resumed = bus.now();
  await run('playPause', { cue: 'v', paused: false });
  await until(() => fired.length, { interval: 10, what: 'the cue after it' });
  assert.deepEqual(fired, ['w']);
  assert.ok(Math.abs(bus.now() - resumed - 1000) < 300, `${bus.now() - resumed} ms: what was left of it`);
  await run('stop');
  await until1(null);

  // Added from another panel, in the group; deleted, it takes its cues along.
  const added = await bus.request('rundown/@add', { item: 'media.media', value: `${PIC}p4.png`, parent: 'g', at: 1 });
  assert.equal((await bus.kv.fetch(key(added.id))).parent, 'g');
  await bus.kv.delete(key('g'));
  await until(async () => !(await bus.kv.fetch(key('p1'))) && !(await bus.kv.fetch(key(added.id))), { what: 'the subcues to go' });
  assert.ok(await bus.kv.fetch(key('s1')));
});

test('groups: after a restart a playlist goes on by itself, unless it was paused or its place is gone', { timeout: 60_000 }, async (t) => {
  let hub, bus;
  const shown = []; // [file, show ms] as the channel takes them
  const connect = async () => {
    const client = (bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect());
    await until(() => client.status === 'online', { what: 'bus' });
    client.kv.watch('media/program/live', (_key, live) => {
      const file = live?.visible ? live.file.slice(PIC.length) : null;
      if (shown.at(-1)?.[0] !== file) shown.push([file, client.now()]);
    });
  };
  const env = { STUDIO_WATCH_MS: '0' };
  const pic = (id, order) => [`rundown/list/show/cues/${id}`, { order, parent: 'g', actions: [{ op: 'set', key: 'media/program/file', value: `${PIC}${id}.png` }] }];
  hub = await startHub({
    env,
    seed: {
      'config/ext/rundown': { enabled: true },
      'config/ext/media': { enabled: true },
      'rundown/active': 'show',
      'rundown/list/show': { name: 'Show' },
      'rundown/list/show/cues/g': { order: 1, group: 'playlist', loop: true, hold: 2, actions: [] },
      ...Object.fromEntries([pic('p1', 2), pic('p2', 3), pic('p3', 4)]),
    },
  });
  t.after(async () => {
    bus?.close();
    await hub.stop();
  });
  const restart = async (meanwhile = () => {}) => {
    bus.close();
    await hub.stop({ keep: true });
    await meanwhile();
    hub = await startHub({ env, home: hub.home });
    await connect();
  };
  const running = (on) => until(async () => ((await bus.kv.fetch(`ext/rundown/${bus.server.name}`).catch(() => null))?.status === 'running') === on, { interval: 20, what: `the rundown ${on ? 'up' : 'down'}` });
  const enable = async (on) => {
    await bus.kv.put('config/ext/rundown', { enabled: on });
    await running(on);
  };
  const group = async () => (await bus.kv.fetch('rundown/groups'))?.[0];
  const now = () => shown.at(-1)?.[0];
  const until1 = (file) => until(() => now() === file, { interval: 20, timeout: 6000, what: `${file} on air (it is ${now()})` });
  const errors = () => hub.logs().split('\n').filter((line) => /\[rundown\].*(cue "|what was running|rundown\/groups:)/.test(line));

  await connect();
  await running(true);
  await until(() => bus.kv.put('rundown/cue', 'g').then(() => true, () => false), { what: 'the rundown to take a cue' });
  await until1('p2.png');

  // The whole hub: twice in a row, and each time the next picture comes without a hand.
  for (const [at, next] of [['p2.png', 'p3.png'], ['p3.png', 'p1.png']]) {
    assert.equal(now(), at);
    await restart();
    await until1(next);
    assert.deepEqual(errors(), []);
    const { cue, paused, followAt } = await group();
    assert.deepEqual([`${cue}.png`, paused], [next, undefined]);
    assert.ok(followAt > bus.now(), 'the one after it is planned');
  }

  // Paused by the operator, it stays paused, and goes on when it is let go on.
  await bus.request('rundown/@command/playPause', 'g');
  const { left } = await group();
  await restart();
  await wait(2500);
  assert.equal(now(), 'p1.png');
  assert.deepEqual([(await group()).paused, Math.round((await group()).left)], [true, Math.round(left)]);
  await bus.request('rundown/@command/playPause', 'g');
  await until1('p2.png');

  // Only the rundown was away, for longer than the picture had: the next one comes at once.
  await enable(false);
  await wait(2500);
  assert.equal(now(), 'p2.png');
  await enable(true);
  const up = bus.now();
  await until1('p3.png');
  assert.ok(shown.at(-1)[1] - up < 1500, `${shown.at(-1)[1] - up} ms after it is back`);

  // Something else took its place meanwhile: it does not take it back.
  await enable(false);
  await bus.kv.put('media/program/file', `${PIC}other.png`);
  await enable(true);
  await until(async () => !(await group()), { what: 'the group to end' });
  await wait(2500);
  assert.equal(now(), 'other.png');
  assert.deepEqual(errors(), []);
});

test('groups: a restart just after a subcue came on, before the record of what runs says so', { timeout: 30_000 }, async (t) => {
  const pic = (id) => `${PIC}${id}.png`;
  const cues = Object.fromEntries(['p1', 'p2', 'p3'].map((id, i) => [`rundown/list/show/cues/${id}`, { order: i + 2, parent: 'g', actions: [{ op: 'set', key: 'media/program/file', value: pic(id) }] }]));
  const start = Date.now();
  const running = (cue, file) => [{ list: 'show', cue, since: start, of: 1, on: { 'media/program/live#visible': pic(file) } }];
  /** Starts a hub on the state a stop left, with p2 the group's: what is on air 2.5 s later, and whether the group plays. */
  const after = async (record, onAir) => {
    const hub = await startHub({
      env: { STUDIO_WATCH_MS: '0' },
      seed: {
        'config/ext/rundown': { enabled: true },
        'config/ext/media': { enabled: true },
        'rundown/active': 'show',
        'rundown/list/show': { name: 'Show' },
        'rundown/list/show/cues/g': { order: 1, group: 'playlist', loop: true, hold: 60, actions: [] },
        ...cues,
        'channel/media/program': { name: 'Program', kind: 'any', order: 0 },
        'media/program/file': pic(onAir),
        'media/program/live': { file: pic(onAir), itemKind: 'image', visible: true, blank: false, paused: false, position: 0, startedAt: start },
        'rundown/groups': [{ list: 'show', group: 'g', cue: 'p2', followAt: start, followDuration: 60_000 }],
        'rundown/running': record,
      },
    });
    const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
    t.after(async () => {
      bus.close();
      await hub.stop();
    });
    await until(() => bus.status === 'online', { what: 'bus' });
    // It goes on from p2 to the next one and its picture, or it is over: neither while it is still at p2.
    let seen;
    await until(async () => {
      const [group] = await bus.kv.fetch('rundown/groups');
      seen = [group?.cue ?? null, (await bus.kv.fetch('media/program/live')).file.slice(PIC.length)];
      return !group || (group.cue !== 'p2' && seen[1] === `${group.cue}.png`);
    }, { what: 'the group to go on or end' }).catch((err) => assert.fail(`${err.message}: ${JSON.stringify(seen)}`));
    return seen;
  };
  const [behind, half, empty, before, other] = await Promise.all([after(running('p1', 'p1'), 'p2'), after(running('p2', 'p1'), 'p2'), after([], 'p2'), after(running('p1', 'p1'), 'p1'), after(running('p2', 'p2'), 'other')]);
  assert.deepEqual(behind, ['p3', 'p3.png'], 'the record still has the one before it');
  assert.deepEqual(half, ['p3', 'p3.png'], 'the record has it, with what the one before it showed');
  assert.deepEqual(empty, ['p3', 'p3.png'], 'the record is empty');
  assert.deepEqual(before, ['p3', 'p3.png'], 'it never reached the channel, which still has the one before it');
  assert.deepEqual(other, [null, 'other.png'], 'something else is there');
});
