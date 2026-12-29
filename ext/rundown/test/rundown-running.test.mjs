/**
 * Running cues in the browser: several at once, each red with its times and its row as the progress bar; what GO fires
 * next stays green; a cue ends when its content does, by its ■, by the header's, or by hand elsewhere. And Add field: a
 * graphic shows only what the cue sets, and any other field, its layer and its place are one menu away.
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/rundown/test/rundown-running.test.mjs     (SHOTS=<dir> for screenshots)
 */
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { CHROME, ROOT, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { startStation } from '../../../test/helpers/station.mjs';
import { readRundown, split } from '../store.js';

const cue = (id, title, actions, more = {}) => ({ id, title, actions: actions.map(([key, value]) => ({ op: 'set', key, value })), ...more });
/** `seconds` of silence: a clip every browser can measure. */
function wav(seconds, rate = 8000) {
  const data = Buffer.alloc(seconds * rate, 128);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  for (const [value, at] of [[1, 20], [1, 22], [1, 32], [8, 34]]) head.writeUInt16LE(value, at);
  for (const at of [24, 28]) head.writeUInt32LE(rate, at);
  head.write('data', 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

test('rundown: running cues, their progress and stops, and the fields of a graphic', { timeout: 110_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined }, async (t) => {
  const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel }], activePanel: `${id}t` });
  const { hub, page, bus } = await startStation(t, {
    setup: (home) => fsp.cp(path.join(ROOT, 'ograf'), path.join(home, 'files', 'ograf'), { recursive: true }),
    prefix: 'studio-running-',
    layout: 'running',
    width: 1200,
    height: 800,
    ready: async (b) => {
      for (const ext of ['rundown', 'ograf', 'media', 'lyrics']) await until(async () => (await b.kv.fetch(`ext/${ext}/${b.server.name}`).catch(() => null))?.status === 'running', { timeout: 30_000, what: ext });
    },
    seed: {
      'layout/running': { id: 'running', name: 'Running', order: 9, tree: { type: 'split', id: 's', direction: 'horizontal', ratio: 0.5, a: pane('a', 'rundown/rundown'), b: pane('b', 'shell/inspector') } },
      'channel/media/program': { name: 'Main screen', order: 1 },
      ...Object.fromEntries(split({
        id: 'show',
        name: 'Show',
        items: [
          cue('lower', 'Lower third', [['ograf/main/cue/graphic', 'breaking-news'], ['ograf/main/cue/playing', true]]),
          cue('clip', 'Clip', [['media/program/file', '/files/media/tone.wav']]),
          cue('logo', 'Logo', [['ograf/main/logo/graphic', 'logo-bug'], ['ograf/main/logo/playing', true]], { duration: 40 }),
          cue('fade', 'Volume', [['media/program/volume', 50]]),
          cue('new', 'New graphic', [['ograf/main/cue/graphic', 'breaking-news'], ['ograf/main/cue/playing', true]]),
        ],
      })),
      'rundown/active': 'show',
    },
  });
  await fsp.mkdir(path.join(hub.home, 'files', 'media'), { recursive: true });
  await fsp.writeFile(path.join(hub.home, 'files', 'media', 'tone.wav'), wav(90));
  await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await until(() => page.eval(`document.querySelectorAll('.rd-rows .rd-cue').length === 5`), { what: 'the cues' });

  /** Every row: what marks it, its times, its fill and whether it has a stop. */
  const rows = () =>
    page.eval(`[...document.querySelectorAll('.rd-rows .rd-cue')].map((r) => {
      const shown = (e) => (e && !e.hidden ? e : null);
      const fill = shown(r.querySelector('.rd-fill'));
      return {
        on: r.classList.contains('onair'), next: r.classList.contains('up'), last: r.classList.contains('last'),
        time: shown(r.querySelector('.rd-time'))?.textContent ?? '', stop: !!shown(r.querySelector('.rd-act.stop')),
        fill: fill ? fill.getBoundingClientRect().width / r.getBoundingClientRect().width : null, title: r.title,
      };
    })`);
  const on = async () => (await rows()).flatMap((r, i) => (r.on ? [i] : []));
  const runs = (want, what) => until(async () => JSON.stringify(await on()) === JSON.stringify(want), { what }).catch(async (e) => assert.fail(`${e.message}: ${JSON.stringify(await rows())} ${JSON.stringify(await bus.kv.fetch('rundown/running'))}`));
  const go = () => bus.request('rundown/@command/go');

  await t.test('four cues fired: three run, and one was over at once', async () => {
    await go();
    await runs([0], 'the graphic');
    await go();
    await runs([0, 1], 'the graphic and the clip');
    await go();
    await runs([0, 1, 2], 'the second graphic beside the first');
    await go();
    await until(async () => (await rows())[3].last, { what: 'the volume cue marked as the last one' });
    await wait(1600); // the times are redrawn every 250 ms
    const all = await rows();
    assert.deepEqual(all.map((r) => r.on), [true, true, true, false, false]);
    assert.deepEqual(all.map((r) => r.next), [false, false, false, false, true], 'one next');
    assert.deepEqual(all.map((r) => r.stop), [true, true, true, false, false]);
    assert.match(all[0].time, /^\ds$/, 'a graphic: how long it is on');
    assert.equal(all[0].fill, null);
    assert.match(all[1].time, /^\ds \/ −1m2\ds$/, 'a clip: gone and left');
    assert.ok(all[1].fill > 0.005 && all[1].fill < 0.12, `the row is filled as far as the clip is (${all[1].fill})`);
    assert.match(all[2].time, /^\ds \/ −3\ds$/, 'its own duration');
    assert.ok(all[2].fill > all[1].fill, 'the shorter one is further');
    assert.match(all[0].title, /Playing/);
    assert.equal(all[3].time, '');
    await page.shot('30-running');
  });

  await t.test('a seek and a pause show at once', async () => {
    await bus.kv.put('media/program/position', 45);
    await until(async () => (await rows())[1].fill > 0.49, { what: 'half the row' });
    const main = (i) => `document.querySelectorAll('.rd-rows .rd-cue')[${i}].querySelector('.rd-act.fire')`;
    assert.deepEqual(await page.eval(`[0, 1, 3].map((i) => document.querySelectorAll('.rd-rows .rd-cue')[i].querySelector('.rd-act.fire').title.split(':')[0])`), ['Go', 'Pause this cue', 'Go'], 'only what can wait has a Pause');
    await page.eval(`${main(1)}.click()`);
    await until(async () => (await bus.kv.fetch('rundown/running'))[1].clock.paused === true, { what: 'the pause in the record' });
    await wait(300);
    const { time, fill } = (await rows())[1];
    await wait(1300);
    const later = (await rows())[1];
    assert.equal(later.time, time);
    assert.ok(Math.abs(later.fill - fill) < 0.002, `${later.fill} ${fill}`);
    await page.shot('31-paused');
    assert.equal(await page.eval(`${main(1)}.title`), 'Let this cue go on');
    await page.eval(`${main(1)}.click()`);
    await until(async () => (await bus.kv.fetch('media/program/live')).paused === false, { what: 'the clip going on' });
    assert.ok((await bus.kv.fetch('media/program/live')).position >= 45, 'from where it was, not from the beginning');
    await until(() => page.eval(`${main(1)}.title.startsWith('Pause')`), { what: 'Pause again' });
  });

  await t.test('a cue ends when its content is taken off elsewhere, and by its own stop', async () => {
    await bus.kv.put('ograf/main/logo/playing', false);
    await runs([0, 1], 'the logo cue over');
    await page.eval(`document.querySelectorAll('.rd-rows .rd-cue')[1].querySelector('.rd-act.stop').click()`);
    await runs([0], 'the clip cue over');
    assert.equal((await bus.kv.fetch('media/program/live')).visible, false, 'the clip is off air');
    assert.equal((await bus.kv.fetch('rundown/live')).cue, 'fade', 'the playhead stays');
  });

  await t.test('a cue in the same place takes over; the confirmed stop in the header ends them all', async () => {
    await go();
    await runs([4], 'the other graphic in its place');
    await bus.kv.put('rundown/cue', 'clip');
    await runs([1, 4], 'the clip as well');
    const stopAll = `[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title.startsWith('Stop every running cue'))`;
    await page.eval(`${stopAll}.click()`);
    await wait(700);
    assert.deepEqual(await on(), [1, 4], 'one click stops nothing');
    await page.confirm(stopAll);
    await runs([], 'nothing running');
    assert.equal(await bus.kv.fetch('ograf/main/cue/playing'), false);
  });

  await t.test('a value that goes back: chosen in the Inspector, and the cue runs until it is stopped', async () => {
    const fade = async () => (await readRundown(bus.kv, 'show')).items[3];
    const labels = () => page.eval(`[...document.querySelectorAll('.rd-cue-form .sc-field-label b')].map((b) => b.textContent.trim())`);
    await page.eval(`document.querySelectorAll('.rd-rows .rd-cue')[3].querySelector('.rd-main').click()`);
    await until(async () => (await labels()).includes('Goes back'), { what: 'the switch' });
    assert.ok(!(await labels()).some((x) => x.startsWith('Fade')), 'nothing to fade yet');
    await page.eval(`document.querySelector('.rd-action-b input[type=checkbox]').click()`);
    await until(async () => (await fade()).actions[0].op === 'hold', { what: 'the cue holds it' });
    await until(async () => (await labels()).includes('Fade in') && (await labels()).includes('Fade back'), { what: 'the fades' });
    await bus.kv.put('rundown/list/show/cues/fade', { fadeIn: 200 }, { merge: true });
    await bus.kv.put('media/program/volume', 90);
    await bus.kv.put('rundown/cue', 'fade');
    await runs([3], 'the cue that holds');
    await until(async () => (await bus.kv.fetch('media/program/volume')) === 50, { what: 'its value' });
    assert.match((await rows())[3].title, /Holds its values/);
    // How strongly it holds: a fader above the form, there as long as the cue holds.
    const strength = `[...document.querySelectorAll('.live-controls .sc-field')].find((f) => f.textContent.includes('Strength'))`;
    await until(() => page.eval(`!!${strength}`), { what: 'the fader' });
    await page.shot('36-holding');
    const [x, y, width] = await page.eval(`(() => { const r = ${strength}.querySelector('.sf-slider').getBoundingClientRect(); return [r.x, r.y + r.height / 2, r.width]; })()`);
    const at = (part) => Math.round(x + width * part);
    await page.mouse('mouseMoved', at(0.9), y, { buttons: 0 });
    await page.mouse('mousePressed', at(0.9), y); // a drag moves it from where it is: from 100 % by half of the bar
    for (const part of [0.7, 0.5, 0.4]) await page.mouse('mouseMoved', at(part), y), await wait(30);
    await page.mouse('mouseReleased', at(0.4), y, { buttons: 0 });
    const level = await until(async () => { const v = await bus.kv.fetch('playback/rundown/show.fade/level').catch(() => null); return v > 0.4 && v < 0.6 ? v : null; }, { what: 'the strength' });
    await until(async () => Math.abs((await bus.kv.fetch('media/program/volume')) - (90 - 40 * level)) <= 1, { what: 'half way' });
    await bus.kv.put('playback/rundown/show.fade/level', 1);
    await until(async () => (await bus.kv.fetch('media/program/volume')) === 50, { what: 'in full again' });
    await page.eval(`document.querySelectorAll('.rd-rows .rd-cue')[3].querySelector('.rd-act.stop').click()`);
    await runs([], 'stopped');
    await until(async () => (await bus.kv.fetch('media/program/volume')) === 90, { what: 'the value it had' });

    // Counted from what is beneath: the formula takes the place of the value, and emptied gives it back.
    const formula = (text) => page.eval(`(() => { const i = document.querySelector('.rd-formula'); i.focus(); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    assert.ok((await labels()).includes('Volume') && (await labels()).includes('Formula'), (await labels()).join());
    await formula('under - 30');
    await until(async () => !(await labels()).includes('Volume'), { what: 'no value beside a formula' });
    assert.equal((await fade()).actions[0].formula, 'under - 30');
    await bus.kv.put('rundown/cue', 'fade');
    await until(async () => (await bus.kv.fetch('media/program/volume')) === 60, { what: '90 − 30' });
    await bus.request('rundown/@command/stop', 'fade');
    await until(async () => (await bus.kv.fetch('media/program/volume')) === 90, { what: 'back again' });
    await formula('');
    await until(async () => (await labels()).includes('Volume') && !('formula' in (await fade()).actions[0]), { what: 'the value counts again' });
    assert.equal((await fade()).actions[0].value, 50);
    await page.eval(`document.querySelector('.rd-action-b input[type=checkbox]').click()`);
    await until(async () => (await fade()).actions[0].op === 'set', { what: 'it stays again' });
  });

  const actions = async () => (await readRundown(bus.kv, 'show')).items[4].actions.map((a) => [a.key.replace('ograf/main/', ''), a.value]);
  const menu = `[...document.querySelectorAll('.picker:popover-open .picker-item')]`;
  const addField = async (label) => {
    await wait(450); // a just-dismissed trigger ignores clicks for 400 ms
    await page.eval(`document.querySelector('.rd-field-add').click()`);
    await until(() => page.eval(`${menu}.length > 3`), { what: 'the field menu' });
    const labels = await page.eval(`${menu}.map((e) => e.textContent.trim())`);
    if (label) await page.eval(`${menu}.find((e) => e.textContent.trim() === ${JSON.stringify(label)}).click()`);
    return labels;
  };

  await t.test('a graphic shows what the cue sets; Add field offers the rest by name', async () => {
    await page.eval(`document.querySelectorAll('.rd-rows .rd-cue')[4].querySelector('.rd-main').click()`);
    await until(() => page.eval(`document.querySelectorAll('.rd-field-add').length === 1`), { what: 'one Add field for the graphic' });
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('.rd-action-b .sc-field-label b')].map((b) => b.textContent.trim())`), ['Graphic', 'Channel', 'Source', 'Playing']);
    await page.shot('32-graphic-cue');
    const labels = await addField(null);
    assert.ok(labels.includes('Label') && labels.includes('Layer') && labels.includes('Position and size'), labels.join());
    assert.ok(!labels.includes('Playing') && !labels.includes('Graphic'), 'not what the cue sets already');
    await page.shot('33-field-menu');
    await page.key('Escape');

    await addField('Label');
    await until(async () => (await actions()).length === 3, { what: 'the field in the cue' });
    assert.deepEqual((await actions()).map(([key]) => key), ['cue/graphic', 'cue/data/label', 'cue/playing'], 'before the graphic plays');
    await until(() => page.eval(`document.activeElement?.closest('.rd-action-b')?.dataset.address === 'ograf/main/cue/data/label'`), { what: 'the new field focused' });
    await addField('Layer');
    await until(async () => (await actions()).length === 4, { what: 'the layer in the cue' });
    assert.equal(typeof (await actions())[2][1], 'number');
    await addField('Position and size');
    await until(async () => (await actions()).length === 5, { what: 'the place in the cue' });
    assert.equal((await actions())[3][1].w, 1920);
    assert.ok(!(await addField(null)).includes('Label'), 'once each');
    await page.key('Escape');
    await page.shot('34-fields-added');
  });

  await t.test('another graphic keeps the fields it has too; a second one gets its own source', async () => {
    const graphic = `document.querySelector('.rd-action-b input')`;
    await page.eval(`(() => { const i = ${graphic}; i.focus(); i.value = 'logo bug'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(() => page.eval(`[...document.querySelectorAll('.picker.ac .picker-item')].length > 0`), { what: 'the graphic found' });
    await page.key('ArrowDown');
    await page.key('Enter');
    await until(async () => (await actions())[0][1] === 'logo-bug', { what: 'the other graphic' });
    await until(async () => !(await actions()).some(([key]) => key === 'cue/data/label'), { what: 'the field it does not have gone' });
    assert.deepEqual((await actions()).map(([key]) => key), ['cue/graphic', 'cue/layer', 'cue/transform', 'cue/playing']);
    await wait(450);
    await page.eval(`document.querySelector('.rd-cue-form .sf-add').click()`);
    await until(() => page.eval(`${menu}.length > 3`), { what: 'the Add menu' });
    await page.eval(`${menu}.find((e) => e.textContent.trim() === 'Graphic').click()`);
    await until(async () => (await actions()).length === 6, { what: 'the second graphic' });
    assert.deepEqual((await actions()).slice(4).map(([key]) => key), ['cue-2/graphic', 'cue-2/playing']);
    await page.shot('35-two-graphics');
  });
});
