/**
 * The timeline of a Media cue in the Inspector: each cue has a start, an end and a speed of its own, which its channel gets with GO.
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/rundown/test/rundown-clip.test.mjs     (SHOTS=<dir> for screenshots)
 */
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { CHROME, until as untilIn } from '../../../test/helpers/browser-harness.mjs';
import { startStation } from '../../../test/helpers/station.mjs';
import { split } from '../store.js';

const until = (fn, opts) => untilIn(fn, { timeout: 6000, interval: 30, ...opts });
const FILE = '/files/ograf/media/sound.wav';
/** 20 silent seconds. */
function wav(seconds = 20, rate = 8000) {
  const data = Buffer.alloc(44 + seconds * rate, 128);
  data.write('RIFF', 0);
  data.writeUInt32LE(36 + seconds * rate, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24);
  data.writeUInt32LE(rate, 28);
  data.writeUInt16LE(1, 32);
  data.writeUInt16LE(8, 34);
  data.write('data', 36);
  data.writeUInt32LE(seconds * rate, 40);
  return data;
}

test('a media cue has its own start, end and speed', { timeout: 60_000, skip: CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)' }, async (t) => {
  const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel }], activePanel: `${id}t` });
  const cue = (id) => ({ id, title: id, actions: [{ op: 'set', key: 'media/program/file', value: FILE }] });
  const { page, bus } = await startStation(t, {
    prefix: 'studio-rundown-clip-',
    layout: 'desk',
    width: 1200,
    height: 700,
    setup: async (home) => {
      const media = path.join(home, 'files', 'ograf', 'media');
      await fsp.mkdir(media, { recursive: true });
      await fsp.writeFile(path.join(media, 'sound.wav'), wav());
    },
    seed: {
      'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree: { type: 'split', id: 's', direction: 'horizontal', ratio: 0.5, a: pane('a', 'rundown/rundown'), b: pane('b', 'shell/inspector') } },
      'channel/media/program': { name: 'Program', kind: 'any', order: 0 },
      ...Object.fromEntries(split({ id: 'show', name: 'Show', items: [cue('one'), cue('two')] })),
      'rundown/active': 'show',
    },
    ready: (b) => Promise.all(['media', 'rundown'].map((ext) => until(async () => (await b.kv.fetch(`ext/${ext}/${b.server.name}`).catch(() => null))?.status === 'running', { timeout: 20_000, what: ext }))),
  });
  await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  const row = (i) => `document.querySelectorAll('.rd-rows .rd-cue')[${i}]`;
  const sees = (js, what) => until(() => page.eval(js), { what });
  const sets = async (id) => Object.fromEntries((await bus.kv.fetch(`rundown/list/show/cues/${id}`)).actions.slice(1).map((a) => [a.key.split('/').pop(), a.value]));
  const has = (id, want) => until(async () => JSON.stringify(await sets(id)) === JSON.stringify(want), { what: JSON.stringify(want) }).catch(async (err) => assert.fail(`${err.message}: ${JSON.stringify(await sets(id))}`));
  const live = () => bus.kv.fetch('media/program/live');
  const at = (js, x = 0.5) => page.eval(`(() => { const r = ${js}.getBoundingClientRect(); return [r.x + r.width * ${x}, r.y + r.height / 2]; })()`);
  const rail = `document.querySelector('.rd-clip .md-tl-seek')`;
  const drag = async (marker, to) => {
    const [x, y] = await at(`document.querySelector('.rd-clip .md-tl-${marker}')`);
    const [end] = await at(rail, to);
    await page.mouse('mousePressed', x, y);
    await page.mouse('mouseMoved', (x + end) / 2, y);
    await page.mouse('mouseMoved', end, y);
    await page.mouse('mouseReleased', end, y, { buttons: 0 });
  };
  const type = (name, value) => page.eval(`(() => { const i = document.querySelector('.rd-action-b [id*="-clip-${name}-field"]:is(input)') ?? document.querySelector('.rd-action-b [id*="-clip-${name}-field"] input'); i.focus(); i.value = '${value}'; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); })()`);

  await sees(`!!${row(1)}`, 'the cues');
  await page.eval(`${row(0)}.querySelector('.rd-main').click()`);
  await sees(`document.querySelector('.rd-clip .md-tl:not(.empty)') && document.querySelector('.rd-clip-h').textContent === '20'`, 'the timeline of the file');
  assert.equal(await page.eval(`document.querySelector('.rd-clip-h .sc-btn').offsetWidth`), 0, 'nothing to pause before GO');

  await drag('in', 0.25);
  await has('one', { in: 5 });
  await drag('out', 0.75);
  await has('one', { in: 5, out: 15 });
  await page.shot('clip');
  await type('speed', 2);
  await has('one', { in: 5, out: 15, speed: 2 });
  await sees(`document.querySelector('.rd-clip-h').textContent === '5' && ${row(0)}.querySelector('.rd-dur').textContent === '5'`, 'how long it plays, here and in the list');
  assert.equal(await page.eval(`[...document.querySelectorAll('.rd-action-b')].filter((r) => r.offsetWidth).length`), 1, 'one row for the clip');
  assert.equal(await page.eval(`[...document.querySelectorAll('.rd-action-b')].flatMap((r) => [...r.querySelectorAll('.rd-target, .rd-field-add')]).filter((r) => r.offsetWidth).length`), 2, 'its channel and Add field stay');

  // The keyboard moves a marker on and on.
  await page.eval(`document.querySelector('.rd-clip .md-tl-in').focus()`);
  await page.key('ArrowRight');
  await has('one', { in: 5.1, out: 15, speed: 2 });
  await sees(`document.activeElement.matches('.md-tl-in')`, 'the focus stays');

  // The other cue of the same file has none of it, and each plays as it is set.
  assert.deepEqual(await sets('two'), {});
  await bus.kv.put('rundown/cue', 'one');
  await until(async () => { const l = await live(); return l.start === 5.1 && l.end === 15 && l.speed === 2 && l.position === 5.1; }, { what: 'the clip as cue one has it' });
  await sees(`document.querySelector('.rd-clip-h .sc-btn').offsetWidth > 0 && document.querySelector('.rd-clip-h').textContent.includes('/ 20')`, 'its playhead');
  await page.shot('clip-running');
  await page.click(...(await at(`document.querySelector('.rd-clip-h .sc-btn')`)));
  await until(async () => (await live()).paused, { what: 'paused from here' });
  await page.click(...(await at(rail, 0.5)));
  await until(async () => Math.abs((await live()).position - 10) < 0.2, { what: 'the seek' });
  await bus.kv.put('rundown/cue', 'two');
  await until(async () => { const l = await live(); return l.start === 0 && l.end === 0 && l.speed === 1 && !l.paused; }, { what: 'the whole clip for cue two' });

  // What is typed last is of the cue it was typed in; back at the default nothing is left of it.
  await type('end', 0);
  await page.eval(`${row(1)}.querySelector('.rd-main').click()`);
  await has('one', { in: 5.1, speed: 2 });
  assert.deepEqual(await sets('two'), {});
  assert.deepEqual(page.errors(), []);
});
