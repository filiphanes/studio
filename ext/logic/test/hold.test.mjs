/** A Logic rule that holds, through a real hub on a simulated X32.   node test/run.mjs ext/logic/test/hold.test.mjs */
import assert from 'node:assert/strict';
import test from 'node:test';
import { until, wait } from '../../../test/helpers/browser-harness.mjs';
import { startDesk } from '../../audio/test/fake-osc.mjs';
import { WAIT, startAudio } from '../../audio/test/hub.mjs';

const MUSIC = 'audio/desk/ch/1/fader';
const MIC = 'audio/desk/ch/5/mute';

test('speech takes the music down as long as the microphone is open; a cue goes over the rule', { timeout: 60_000 }, async (t) => {
  const desk = await startDesk('x32');
  desk.quiet('/ch/01/mix/fader', 0.75);
  desk.quiet('/ch/05/mix/on', 0);
  const audio = await startAudio('x32', desk.address, { 'rundown/list/show': { name: 'Show' }, 'rundown/active': 'show', 'rundown/list/show/cues/out': { order: 1, actions: [{ op: 'hold', key: MUSIC, value: -60 }] } });
  t.after(async () => {
    await audio.stop();
    await desk.stop();
  });
  const { bus, get, nears, reads } = audio;
  for (const ext of ['rundown', 'logic']) await until(async () => (await get(`ext/${ext}/${bus.server.name}`))?.status === 'running', { ...WAIT, what: ext });
  const rule = { name: 'Duck', enabled: true, hold: true, fadeIn: 0.2, in: { off: MIC }, when: { all: [{ value: 'off', is: '=', to: false }] }, then: [{ to: MUSIC, formula: 'under - 12' }] };
  const held = async () => (await get(`held/${MUSIC}`))?.by ?? [];
  await bus.kv.put('logic/rule/duck', rule);
  await wait(200);
  assert.deepEqual(await held(), [], 'the microphone is off');

  await audio.set(MIC, false);
  await nears(MUSIC, -12, 0.1);
  assert.deepEqual(await held(), ['logic/duck']);
  await bus.kv.put('rundown/cue', 'out');
  await nears(MUSIC, -60, 0.1);
  await audio.set(MIC, true);
  await until(async () => (await held()).join() === 'rundown/show.out', { ...WAIT, what: 'only the cue' });
  await nears(MUSIC, -60, 0.1);
  await audio.set(MIC, false);
  await bus.request('rundown/@command/stop', null);
  await nears(MUSIC, -12, 0.1);

  // The engine goes away while it holds: nothing moves, and it goes on when it is back.
  const { startedAt } = await get('playback/logic/duck');
  const pidOf = async () => (await get(`ext/logic/${bus.server.name}`))?.pid;
  const pid = await pidOf();
  desk.sets.length = 0;
  process.kill(pid, 'SIGKILL');
  await until(async () => (await get(`ext/logic/${bus.server.name}`))?.status === 'running' && (await pidOf()) !== pid, { ...WAIT, timeout: 15_000, what: 'the engine again' });
  await wait(300);
  assert.equal((await get('playback/logic/duck')).startedAt, startedAt);
  assert.deepEqual(desk.sets.filter((s) => s.address === '/ch/01/mix/fader'), []);
  await bus.kv.put('logic/rule/duck', { enabled: false }, { merge: true });
  await nears(MUSIC, 0, 0.05);
  await reads('playback/logic/duck', undefined);
});
