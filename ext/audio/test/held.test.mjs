/**
 * Held values on a desk (docs/MESH.md "Held values"): an X32 on loopback, through a real hub. The playbacks are written here, as
 * the Rundown would.   HUB_BIN=dist/studio-agent node test/run.mjs ext/audio/test/held.test.mjs
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { until, wait } from '../../../test/helpers/browser-harness.mjs';
import { startDesk } from './fake-osc.mjs';
import { WAIT, near, startAudio } from './hub.mjs';

let desk;
let audio;
const FADER = 'audio/desk/ch/1/fader';
const heldOf = (key) => audio.get(`held/${key}`);
const start = (id, record) => audio.bus.kv.store(`playback/test/${id}`, { band: 'cue', startedAt: Math.round(audio.bus.now()), ...record });
const release = async (id) => audio.bus.kv.store(`playback/test/${id}`, { ...(await audio.get(`playback/test/${id}`)), releasedAt: Math.round(audio.bus.now()) });
const gone = (key) => until(async () => (await heldOf(key)) === undefined, { ...WAIT, what: `${key} let go` });

before(async () => {
  desk = await startDesk('x32');
  desk.quiet('/ch/01/mix/fader', 0.75); // 0 dB
  audio = await startAudio('x32', desk.address);
});
after(async () => {
  await audio?.stop();
  await desk?.stop();
});

test('a cue fades a fader down on the desk itself, and brings it back', async () => {
  desk.sets.length = 0;
  await start('duck', { fadeIn: 600, fadeOut: 300, then: [{ to: FADER, value: -30 }, { to: 'audio/desk/ch/2/mute', value: true }] });
  await audio.reads('audio/desk/ch/2/mute', true);
  await audio.nears(FADER, -30, 0.1);
  near(desk.get('/ch/01/mix/fader'), 0.25, 0.001);
  const steps = desk.sets.filter((s) => s.address === '/ch/01/mix/fader').map((s) => s.value);
  assert.ok(steps.length >= 6, `${steps.length} steps`);
  assert.ok(steps.every((v, i) => i === 0 || v <= steps[i - 1]), `only down: ${steps}`);
  assert.deepEqual(await heldOf(FADER), { under: 0, by: ['test/duck'] });
  await release('duck');
  await audio.nears(FADER, 0, 0.05);
  await audio.reads('audio/desk/ch/2/mute', false);
  await Promise.all([gone(FADER), gone('audio/desk/ch/2/mute')]);
  near(desk.get('/ch/01/mix/fader'), 0.75, 0.001);
});

test('a fader moved in a panel midway is not taken back, and goes with the cue', async () => {
  await start('duck', { fadeIn: 2000, then: [{ to: FADER, value: -60 }] });
  await until(async () => (await audio.get(FADER)) < -3, { ...WAIT, what: 'it moves' });
  await audio.set(FADER, -10);
  await wait(300);
  near(desk.get('/ch/01/mix/fader'), 0.5, 0.001, 'where it was put');
  await release('duck');
  await audio.nears(FADER, 0, 0.05);
  await gone(FADER);
});

test('a fader moved on the desk itself ends it there, also during a fade; the desk is sent nothing more', async () => {
  for (const fadeIn of [0, 3000]) {
    await start('duck', { fadeIn, then: [{ to: FADER, value: -30 }, { to: 'audio/desk/ch/3/fader', value: -20 }] });
    await until(async () => (await audio.get(FADER)) < -2, { ...WAIT, what: 'it moves' });
    await wait(500);
    desk.change('/ch/01/mix/fader', 0.8);
    await until(async () => !(await heldOf(FADER))?.by, { ...WAIT, what: 'let go' });
    desk.sets.length = 0;
    await wait(200);
    assert.deepEqual(desk.sets.filter((s) => s.address === '/ch/01/mix/fader'), []);
    assert.ok((await heldOf('audio/desk/ch/3/fader')).by, 'the other fader stays with the cue');
    await release('duck');
    await gone('audio/desk/ch/3/fader');
    near(desk.get('/ch/01/mix/fader'), 0.8, 0.001, 'where the hand left it');
    await audio.set(FADER, 0);
  }
});

test('a rule that follows the show: speech takes the music down by 12 dB from wherever it is', async () => {
  const MIC = 'audio/desk/ch/5/mute';
  await audio.set(FADER, 0);
  await audio.set(MIC, true);
  await start('duck', { band: 'auto', in: { off: MIC }, then: [{ to: FADER, formula: 'if(off, under, under - 12)' }] });
  await until(async () => !!(await heldOf(FADER)), { ...WAIT, what: 'held' });
  near(await audio.get(FADER), 0, 0.05);
  await audio.set(MIC, false);
  await audio.nears(FADER, -12, 0.1);
  await audio.bus.kv.delete(`held/${FADER}`);
  await audio.nears(FADER, 0, 0.05);
  await audio.bus.kv.store('playback/test/duck', undefined);
  await gone(FADER);
});

test('a desk that comes back is sent nothing: a fader that is where it was left stays held, one moved meanwhile does not', async () => {
  const OTHER = 'audio/desk/ch/3/fader';
  await start('duck', { then: [{ to: FADER, value: -30 }, { to: OTHER, value: -30 }] });
  await Promise.all([audio.nears(FADER, -30, 0.1), audio.nears(OTHER, -30, 0.1)]);
  desk.freeze();
  await audio.state('offline');
  desk.quiet('/ch/03/mix/fader', 0.5);
  desk.sets.length = 0;
  desk.thaw();
  await audio.state('online');
  await wait(200);
  assert.deepEqual([desk.sets, !!(await heldOf(FADER))?.by, !!(await heldOf(OTHER))?.by], [[], true, false]);
  await release('duck');
  await audio.nears(FADER, 0, 0.05);
  await gone(FADER);
  assert.equal(desk.get('/ch/03/mix/fader'), 0.5, 'it stays where it was put');
});
