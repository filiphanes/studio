/** Which cues are running (running.js, cues.js onAirOf), without a hub:  node test/run.mjs ext/rundown/test/running.test.mjs */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { cueItemsFrom, newActions, onAirOf, withTransition } from '../cues.js';
import { wayInto } from '@studio/rundown-format';
import { createRunning } from '../running.js';

const EXT = new URL('../../', import.meta.url);
const entries = fs.readdirSync(EXT).flatMap((extension) => {
  const file = new URL(`${extension}/manifest.json`, EXT);
  const cues = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).contributes?.['rundown.cue'] : null;
  return Object.entries(cues ?? {}).map(([id, entry]) => ({ extension, id, ...entry }));
});
const items = cueItemsFrom(entries, { channelOf: () => 'main' });
const cue = (id, ...actions) => ({ id, actions: actions.map(([key, value]) => ({ op: 'set', key, value })) });
const graphic = (id, source, name = 'title') => cue(id, [`ograf/main/${source}/graphic`, name], [`ograf/main/${source}/playing`, true]);
const clip = (id, file) => cue(id, ['media/main/file', file]);

/** A tracker over a KV of its own: `put` is what an owner publishes, `last()` the record. */
function station({ kv = new Map(), at = 1000 } = {}) {
  const watchers = new Map();
  const clock = { now: at };
  let record = null;
  const released = [];
  const running = createRunning({
    release: (name) => released.push(name),
    now: () => clock.now,
    publish: (next) => (record = next),
    watch: (key, fn) => {
      watchers.set(key, fn);
      const off = () => watchers.delete(key);
      off.ready = Promise.resolve().then(() => kv.has(key) && fn(key, kv.get(key)));
      return off;
    },
  });
  const put = (key, value) => {
    kv.set(key, value);
    watchers.get(key)?.(key, value);
  };
  const fire = (c, { failed = [], effect, holds = false } = {}) => {
    const playback = holds ? { name: `show.${c.id}`, key: `playback/rundown/show.${c.id}`, startedAt: clock.now } : null;
    if (playback) put(playback.key, { startedAt: playback.startedAt, then: [] });
    running.fired('show', c, items, clock.now, Promise.resolve().then(effect).then(() => new Set(failed)), playback);
    return wait(420); // the settling time and one report
  };
  return { running, released, clock, kv, put, fire, watchers, last: () => record, ids: () => (record ?? []).map((r) => r.cue) };
}
const plays = (s, source, instance) => () => {
  s.put(`ograf/main/${source}/state`, { instanceId: instance });
  s.put(`ograf/main/${source}/playing`, true);
};
const shows = (s, file, more = {}) => () => s.put('media/main/live', { file, itemKind: 'video', visible: true, paused: false, position: 0, startedAt: s.clock.now, duration: 90, ...more });

test('what a cue puts on air comes from the items it uses; a fader, a volume and an unchosen place put nothing there', () => {
  assert.deepEqual(onAirOf(graphic('a', 'lower'), items).map((x) => x.on), ['ograf/main/lower/playing']);
  assert.deepEqual(onAirOf(clip('b', '/files/a.mp4'), items)[0], {
    address: 'media/main/file',
    on: 'media/main/live#visible',
    content: 'media/main/live#file',
    clock: 'media/main/live',
    stop: { op: 'get', key: 'media/@command/stop', value: { channel: 'main' } },
    pause: 'media/main/paused',
    next: null,
    more: null,
  });
  assert.deepEqual(onAirOf(cue('l', ['playout/main/layer/10/producer', {}]), items)[0].stop, { op: 'get', key: 'playout/@command/stop', value: { channel: 'main', layer: 10 } });
  for (const [key, value] of [['audio/foh/ch/1/fader', 0], ['media/main/volume', 50], ['playout/{channel}/layer/10/producer', {}], ['ograf/main/cue/data/name', 'Ada'], ['lyrics/@command/next', null]]) assert.deepEqual(onAirOf(cue('x', [key, value]), items), [], key);
});

test('a second graphic in one cue gets a source of its own, a second song does not', () => {
  const item = items.find((x) => x.id === 'ograf.graphic');
  const first = newActions(item, [], items);
  const second = newActions(item, first, items);
  const third = newActions(item, [...first, ...second], items);
  assert.deepEqual([first, second, third].map((a) => a.map((x) => x.key)), [
    ['ograf/main/cue/graphic', 'ograf/main/cue/playing'],
    ['ograf/main/cue-2/graphic', 'ograf/main/cue-2/playing'],
    ['ograf/main/cue-3/graphic', 'ograf/main/cue-3/playing'],
  ]);
  const song = items.find((x) => x.id === 'lyrics.song');
  assert.deepEqual(newActions(song, newActions(song, [], items), items), song.actions);
});

test('any number of cues run at once; each until its own content goes', async () => {
  const s = station();
  await s.fire(graphic('a', 'lower'), { effect: plays(s, 'lower', 'g1') });
  await s.fire(clip('b', '/files/a.mp4'), { effect: shows(s, '/files/a.mp4') });
  await s.fire(cue('mute', ['audio/foh/ch/1/mute', true]));
  assert.deepEqual(s.ids(), ['a', 'b']);
  assert.equal(s.last()[1].clock.duration, 90);
  assert.equal(s.last()[0].clock, undefined, 'a graphic has no transport');

  s.put('media/main/live', { ...s.kv.get('media/main/live'), visible: false }); // stopped in the Player
  await wait(60);
  assert.deepEqual(s.ids(), ['a']);
  s.clock.now = 5000;
  shows(s, '/files/a.mp4')(); // and shown again: the cue's own clip, from now
  await wait(60);
  assert.deepEqual(s.ids(), ['a', 'b']);
  assert.equal(s.last()[1].since, 5000);
  shows(s, '/files/other.mp4')(); // another file by hand is not the cue's
  await wait(60);
  assert.deepEqual(s.ids(), ['a']);
  s.running.close();
  assert.equal(s.watchers.size, 0);
});

test('a cue in the same place takes over, one that is refused does not', async () => {
  const s = station();
  await s.fire(graphic('a', 'lower'), { effect: plays(s, 'lower', 'g1') });
  await s.fire(graphic('b', 'lower'), { effect: plays(s, 'lower', 'g2') });
  assert.deepEqual(s.ids(), ['b']);
  await s.fire(graphic('c', 'lower'), { failed: ['ograf/main/lower/graphic'] });
  assert.deepEqual(s.ids(), ['b']);
  s.running.close();
});

test('part of a cue: how many of its things are still on, and what stops them', async () => {
  const s = station();
  const both = cue('both', ...[graphic('', 'one'), graphic('', 'two')].flatMap((c) => c.actions.map((a) => [a.key, a.value])));
  await s.fire(both, { effect: () => (plays(s, 'one', 'g1')(), plays(s, 'two', 'g2')()) });
  assert.deepEqual([s.last()[0].of, Object.keys(s.last()[0].on).length], [2, 2]);
  s.put('ograf/main/one/playing', false);
  await wait(60);
  assert.deepEqual([s.last()[0].of, s.last()[0].on], [2, { 'ograf/main/two/playing': 'g2' }]);
  const stop = [{ list: 'show', cue: 'both', actions: [{ op: 'set', key: 'ograf/main/two/playing', value: false }] }];
  assert.deepEqual(s.running.stops(['both']), stop);
  assert.deepEqual(s.running.stops(), stop);
  assert.deepEqual(s.running.stops(['other']), []);
  s.running.close();
});

test('a sound is over at its end; a picture stays until something replaces it', async () => {
  const s = station();
  await s.fire(clip('b', '/files/a.mp3'), { effect: shows(s, '/files/a.mp3', { itemKind: 'audio', duration: 1 }) });
  assert.deepEqual(s.ids(), ['b']);
  setTimeout(() => (s.clock.now += 2000), 300);
  await wait(1100);
  assert.deepEqual(s.ids(), []);
  await s.fire(clip('b', '/files/b.mp4'), { effect: shows(s, '/files/b.mp4', { stream: 'audio', duration: 1 }) });
  assert.deepEqual(s.ids(), ['b']);
  s.clock.now += 2000;
  await wait(1100);
  assert.deepEqual(s.ids(), [], 'only the sound of a video is a sound too');
  await s.fire(clip('c', '/files/a.mp4'), { effect: shows(s, '/files/a.mp4', { duration: 1 }) });
  s.clock.now += 5000;
  await wait(100);
  assert.deepEqual(s.ids(), ['c']);
  s.running.close();
});

test('a paused clip stops the time of its cue, and only what is on air can be paused', async () => {
  const s = station();
  const file = '/files/a.mp4';
  await s.fire(clip('b', file), { effect: shows(s, file) });
  const { since } = s.last()[0];
  assert.equal(s.running.paused('show', 'b'), false);
  assert.deepEqual(s.running.pauses('show', 'b', true), [{ op: 'set', key: 'media/main/paused', value: true }]);
  s.clock.now += 5000;
  shows(s, file, { paused: true, position: 5 })();
  await wait(100);
  assert.equal(s.running.paused('show', 'b'), true);
  assert.equal(s.last()[0].pausedAt, since + 5000);
  s.clock.now += 60_000;
  shows(s, file, { position: 5 })();
  await wait(100);
  assert.deepEqual([s.last()[0].since, s.last()[0].pausedAt], [since + 60_000, undefined]);
  shows(s, '/files/other.mp4')(); // an operator's own clip is not the cue's to pause
  await wait(100);
  assert.equal(s.running.paused('show', 'b'), null);
  assert.deepEqual(s.running.pauses('show', 'b', true), []);
  s.running.close();
});

test('a restarted engine keeps what still runs, with its start', async () => {
  const s = station();
  const cues = { a: graphic('a', 'lower'), b: clip('b', '/files/a.mp4') };
  await s.fire(cues.a, { effect: plays(s, 'lower', 'g1') });
  await s.fire(cues.b, { effect: shows(s, '/files/a.mp4') });
  s.running.close();
  const kv = new Map(s.kv).set('media/main/live', { file: '/files/other.mp4', visible: true }); // changed while it was down
  const again = station({ kv, at: 9000 });
  again.running.restore(s.last(), (_list, id) => cues[id] ?? null, items);
  await wait(100);
  assert.deepEqual(again.ids(), ['a']);
  assert.equal(again.last()[0].since, 1000);
  again.running.close();
});

test('the way into a cue: its own, its group\'s, its rundown\'s; each owner is told in its own terms', () => {
  const fade = { transition: 'fade', transitionDuration: 0.5 };
  assert.deepEqual(wayInto({}, null, {}), { transition: null, transitionDuration: null });
  assert.deepEqual(wayInto({ transition: '' }, { transition: '' }, fade), fade);
  assert.deepEqual(wayInto({ transition: 'cut' }, fade, { transition: 'dip' }), { transition: 'cut', transitionDuration: 0.5 });

  const way = { style: 'fade', duration: 0.5 };
  const set = (key, value) => ({ op: 'set', key, value });
  assert.deepEqual(withTransition(set('media/screen/file', '/files/a.png'), way, items), {
    op: 'get',
    key: 'media/@command/take',
    value: { channel: 'screen', file: '/files/a.png', transition: way },
  });
  assert.deepEqual(withTransition(set('playout/main/layer/10/producer', { type: 'color', color: '#fff' }), way, items).value, { type: 'color', color: '#fff', transition: { style: 'mix', duration: 0.5 } });
  // As it is: a cut, a value with a transition of its own, an address that shows nothing, one still empty, an owner without any.
  const own = set('playout/main/layer/10/producer', { type: 'color', transition: { style: 'wipe', duration: 1 } });
  assert.equal(withTransition(set('media/screen/file', 'a.png'), null, items).key, 'media/screen/file');
  for (const action of [own, set('media/screen/volume', 40), set('media/screen/file', ''), set('playout/main/layer/10/on', true), set('lyrics/song', 'a')]) assert.equal(withTransition(action, way, items), action);
});

const lets = (s, id) => s.put(`playback/rundown/show.${id}`, { ...s.kv.get(`playback/rundown/show.${id}`), releasedAt: s.clock.now });

test('NEXT is for what came on last and has another step', async () => {
  const s = station();
  const song = cue('song', ['lyrics/song', 'a.txt'], ['lyrics/index', 1]);
  await s.fire(song, { effect: () => s.put('lyrics/live', { path: 'a.txt', visible: true }) });
  await s.fire(graphic('points', 'lower'), { effect: () => (plays(s, 'lower', 'one')(), s.put('ograf/main/lower/state', { instanceId: 'one', more: true })) });
  await s.fire(clip('film', '/files/a.mp4'), { effect: shows(s, '/files/a.mp4') });
  const step = (id) => s.running.steps(id) && [s.running.steps(id).cue, s.running.steps(id).action];
  const points = ['points', { op: 'get', key: 'ograf/@command/nextStep', value: { channel: 'main', key: 'lower' } }];
  assert.deepEqual([step(), step('points'), step('film')], [points, points, null], 'a clip has none');
  s.put('ograf/main/lower/state', { instanceId: 'one', more: false });
  assert.deepEqual([step(), step('points')], [['song', { op: 'get', key: 'lyrics/@command/next', value: null }], null], 'a graphic on its last step is passed over');
  s.put('lyrics/live', { path: 'a.txt', visible: false });
  assert.equal(step(), null);
});

test('a cue that only holds values runs until they are released, whoever does that', async () => {
  const s = station();
  await s.fire(cue('duck'), { holds: true });
  assert.deepEqual(s.last(), [{ list: 'show', cue: 'duck', since: 1000, of: 0, on: {}, held: 1000 }]);
  assert.deepEqual(s.running.stops(['duck']), [{ list: 'show', cue: 'duck', actions: [], playback: 'show.duck' }]);
  assert.equal(s.running.holds('show', 'duck'), true);
  lets(s, 'duck');
  await wait(60);
  assert.deepEqual([s.ids(), s.running.stops(), s.running.holds('show', 'duck'), s.released], [[], [], false, []]);
});

test('what a cue holds goes with what it put on air: stopped, replaced or over, but not hidden', async () => {
  const s = station();
  await s.fire(clip('a', '/files/a.mp4'), { holds: true, effect: shows(s, '/files/a.mp4') });
  assert.deepEqual([s.last()[0].of, s.last()[0].held], [1, 1000]);
  s.put('media/main/live', { ...s.kv.get('media/main/live'), visible: false });
  await wait(60);
  assert.deepEqual([s.ids(), s.released], [['a'], []], 'BLANK: it still holds');
  await s.fire(clip('b', '/files/b.mp4'), { effect: shows(s, '/files/b.mp4') });
  assert.deepEqual(s.released, ['show.a']);

  const g = station();
  await g.fire(graphic('t', 'lower'), { holds: true, effect: plays(g, 'lower', 'one') });
  assert.deepEqual(g.released, []);
  g.put('ograf/main/lower/playing', false);
  await wait(60);
  assert.deepEqual(g.released, ['show.t'], 'a graphic that does not play is stopped');

  const two = station();
  await two.fire(cue('x', ['ograf/main/lower/graphic', 'title'], ['media/main/file', '/files/a.mp4']), { holds: true, effect: () => (plays(two, 'lower', 'one')(), shows(two, '/files/a.mp4')()) });
  two.put('ograf/main/lower/playing', false);
  await wait(60);
  assert.deepEqual(two.released, [], 'the clip is still there');
  two.put('media/main/live', { file: '', visible: false });
  await wait(60);
  assert.deepEqual(two.released, ['show.x']);
});

test('after a restart a cue goes on holding, and lets go when its content went meanwhile', async () => {
  const c = clip('a', '/files/a.mp4');
  const record = [{ list: 'show', cue: 'a', since: 500, of: 1, on: { 'media/main/live#visible': '/files/a.mp4' }, held: 500 }];
  const holding = [{ list: 'show', cue: 'a', name: 'show.a', key: 'playback/rundown/show.a', startedAt: 500 }, { list: 'show', cue: 'gone', name: 'show.gone', key: 'playback/rundown/show.gone', startedAt: 600 }];
  for (const file of ['/files/a.mp4', '/files/other.mp4']) {
    const s = station();
    for (const { key, startedAt } of holding) s.kv.set(key, { startedAt, then: [] });
    shows(s, file)();
    s.running.restore(record, (_list, id) => (id === 'a' ? c : null), items, holding);
    await wait(120);
    assert.deepEqual([s.ids(), s.released], [['a', 'gone'], file === '/files/a.mp4' ? [] : ['show.a']], file);
  }
});
