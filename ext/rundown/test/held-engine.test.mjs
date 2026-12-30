/**
 * Cues that hold values (docs/MESH.md "Held values") in the running engine: a fader of a simulated X32 and a media channel go
 * back when the cue does.   HUB_BIN=dist/studio-agent node test/run.mjs ext/rundown/test/held-engine.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { until, wait } from '../../../test/helpers/browser-harness.mjs';
import { startDesk } from '../../audio/test/fake-osc.mjs';
import { WAIT, startAudio } from '../../audio/test/hub.mjs';

const FADER = 'audio/desk/ch/1/fader';
const VOLUME = 'media/program/volume';
const PIC = '/files/ograf/media/';

test('a cue holds values until it is stopped, or what it put on air is gone', { timeout: 60_000 }, async (t) => {
  const desk = await startDesk('x32');
  desk.quiet('/ch/01/mix/fader', 0.75); // 0 dB
  const audio = await startAudio('x32', desk.address, { 'rundown/list/show': { name: 'Show' }, 'rundown/active': 'show' });
  t.after(async () => {
    await audio.stop();
    await desk.stop();
  });
  const { bus, get, reads, nears } = audio;
  for (const ext of ['rundown', 'media']) await until(async () => (await get(`ext/${ext}/${bus.server.name}`))?.status === 'running', { ...WAIT, what: ext });
  let order = 0;
  const cue = (id, actions, more = {}) => bus.kv.put(`rundown/list/show/cues/${id}`, { title: id, order: ++order, actions, ...more });
  const run = (command, arg = null) => bus.request(`rundown/@command/${command}`, arg);
  const take = (id) => bus.kv.put('rundown/cue', id);
  const set = (key, value) => ({ op: 'set', key, value });
  const hold = (key, value) => ({ op: 'hold', key, value });
  const running = async () => ((await get('rundown/running')) ?? []).map((r) => r.cue);
  const runs = (...cues) => until(async () => JSON.stringify(await running()) === JSON.stringify(cues), { ...WAIT, what: `running: ${cues}` });
  const over = () => until(async () => ![...(await bus.kv.fetchAll('held/**')), ...(await bus.kv.fetchAll('playback/**'))].length, { ...WAIT, what: 'nothing held' });

  await cue('duck', [hold(FADER, -30), hold(VOLUME, 20)], { fadeIn: 0.3 });
  await cue('film', [set('media/program/file', `${PIC}one.png`), { op: 'hold', key: FADER, formula: 'under - 10' }]);
  await cue('other', [set('media/program/file', `${PIC}two.png`)]);
  await cue('level', [set(FADER, -5)]);
  await cue('wrong', [hold('media/program/file', 'x'), hold(VOLUME, 10)]);
  await bus.kv.put(VOLUME, 80);

  // GO, both owners fade; it runs, though it has nothing on air; STOP brings both back.
  const before = desk.sets.length;
  await run('go');
  await runs('duck');
  await nears(FADER, -30, 0.1);
  await reads(VOLUME, 20);
  const record = await get('playback/rundown/show.duck');
  assert.deepEqual([record.name, record.band, record.fadeIn, record.fadeOut, record.then], ['duck', 'cue', 0.3, 0.3, [{ to: FADER, value: -30 }, { to: VOLUME, value: 20 }]]);
  assert.ok(desk.sets.length - before > 3, 'in steps');
  await run('stop', 'duck');
  await runs();
  await nears(FADER, 0, 0.05);
  await reads(VOLUME, 80);
  await over();

  // The playhead goes on without ending it; the next one lies over it, and goes with its picture.
  await take('duck');
  await nears(FADER, -30, 0.1);
  await take('film');
  await nears(FADER, -40, 0.1);
  await runs('duck', 'film');
  await bus.kv.put('media/program/blank', true);
  await until(async () => !Object.keys((await get('rundown/running')).at(-1).on).length, { ...WAIT, what: 'hidden' });
  await wait(150);
  await nears(FADER, -40, 0.1); // it may be shown again
  await bus.kv.put('media/program/blank', false);
  await take('other');
  await nears(FADER, -30, 0.1);
  await runs('duck', 'other');

  // A set of a held value is for good: it counts now, and it is what comes back.
  await take('level');
  await nears(FADER, -5, 0.05);
  await run('stop');
  await runs();
  await over();
  await nears(FADER, -5, 0.05);
  await reads(VOLUME, 80);

  // What cannot be held is an error of that action; the rest of the cue holds.
  const errors = [];
  bus.subscribe('event/rundown/error', (e) => errors.push(e.data ?? e));
  const found = await bus.request('rundown/@check', null);
  assert.deepEqual(found.cues.filter((p) => p.code !== 'file-missing').map((p) => [p.cue, p.address, p.code]), [['wrong', 'media/program/file', 'no-hold']]);
  await wait(50);
  await take('wrong');
  await reads(VOLUME, 10);
  await until(() => errors.length, { ...WAIT, what: 'the error' });

  // The engine starts again while it holds: the cue runs on, and can still be stopped.
  const { pid } = await until(async () => [...(await bus.kv.fetchAll(`ext/rundown/*`))][0]?.[1], { ...WAIT, what: 'its status' });
  process.kill(pid, 'SIGKILL');
  await until(async () => {
    const [, rec] = [...(await bus.kv.fetchAll('ext/rundown/*'))][0] ?? [];
    return rec?.status === 'running' && rec.pid !== pid;
  }, { ...WAIT, timeout: 15_000, what: 'the engine again' });
  await reads(VOLUME, 10);
  await until(async () => (await running()).includes('wrong'), { ...WAIT, what: 'it runs on' });
  await run('stop', 'wrong');
  await reads(VOLUME, 80);
  await over();
});
