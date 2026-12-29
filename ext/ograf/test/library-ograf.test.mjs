/**
 * The graphics in the Library: a folder for each category with the presets that come with it, the operator's presets at the
 * top; one makes a source by a double-click, and + makes a cue.
 *
 *   node test/run.mjs ext/ograf/test/library-ograf.test.mjs     (SHOTS=<dir> for screenshots)
 */
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { startStation } from '../../../test/helpers/station.mjs';
import { readRundown } from '../../rundown/store.js';

const MODULE = `export default class extends HTMLElement { async load() { this.textContent = 'x'; return { statusCode: 200 }; } async playAction() { return { statusCode: 200, currentStep: 0 }; } async stopAction() { return { statusCode: 200 }; } async updateAction() { return { statusCode: 200 }; } async dispose() { return { statusCode: 200 }; } }`;
const graphic = (id, name, more = {}) => ({ $schema: 'https://ograf.ebu.io/v1/specification/json-schemas/graphics/schema.json', id, name, version: '1', main: 'main.mjs', supportsRealTime: true, supportsNonRealTime: false, schema: { type: 'object', properties: { text: { type: 'string', default: 'Default' } } }, ...more });

test('library: graphics by category, presets, sources and cues', { timeout: 60_000, skip: !CHROME && 'no Chromium-based browser found (set CHROME_BIN)' }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-library-ograf-',
    layout: 'panel.html?panel=shell/library&source=ograf/ograf',
    width: 700,
    height: 500,
    setup: async (home) => {
      const dir = path.join(home, 'files', 'ograf', 'graphics');
      for (const [folder, g] of [
        ['titles/one', graphic('t-one', 'Title one', { stepCount: 3, v_presets: [{ id: 'red', name: 'Red title', data: { text: 'Red' } }] })],
        ['titles/two', graphic('t-two', 'Title two', { description: 'The other one' })],
        ['bugs/logo', graphic('b-logo', 'Logo')],
      ]) {
        await fsp.mkdir(path.join(dir, folder), { recursive: true });
        await fsp.writeFile(path.join(dir, folder, `${g.id}.ograf.json`), JSON.stringify(g));
        await fsp.writeFile(path.join(dir, folder, 'main.mjs'), MODULE);
      }
    },
    seed: { 'config/ext/ograf': { enabled: true }, 'rundown/list/show': { name: 'Show' }, 'rundown/active': 'show', 'config/shell/layouts': { seeded: true } },
    ready: (b) => Promise.all(['ograf', 'rundown'].map((ext) => until(async () => (await b.kv.fetch(`ext/${ext}/${b.server.name}`).catch(() => null))?.status === 'running', { timeout: 20_000, what: ext }))),
  });
  const sees = (js, what) => until(() => page.eval(js), { timeout: 8000, interval: 30, what });
  const names = `[...document.querySelectorAll('.lib-item .lib-name')].map((e) => e.textContent).join()`;
  const item = (name) => `[...document.querySelectorAll('.lib-item')].find((e) => e.querySelector('.lib-name').textContent === ${JSON.stringify(name)})`;
  const use = async (name) => {
    const [x, y] = await page.eval(`(() => { const r = ${item(name)}.getBoundingClientRect(); return [r.x + 20, r.y + 20]; })()`);
    for (const clickCount of [1, 2]) for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount });
  };
  const choose = async (name, label) => {
    await page.eval(`${item(name)}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 100 }))`);
    const choice = `[...document.querySelectorAll('.picker:popover-open .picker-item')].find((b) => b.textContent.trim() === '${label}')`;
    await sees(`!!${choice}`, label);
    return choice;
  };
  const sources = async () => Object.fromEntries((await bus.kv.keys('ograf/main/*/graphic')).map((k) => [k.split('/')[2], k]));

  await sees(`${names} === 'bugs,titles'`, 'the categories');
  assert.equal(await page.eval(`${item('titles')}.querySelector('.lib-badge').textContent`), '2');
  await page.eval(`${item('titles')}.click()`);
  await sees(`${names} === 'Red title,Title one,Title two'`, 'the graphics, and the preset beside its own');
  assert.equal(await page.eval(`${item('Title one')}.querySelector('.lib-badge').textContent`), '3', 'its steps');
  await sees(`document.querySelectorAll('.lib-item .og-thumb iframe, .lib-item .og-thumb img').length > 0`, 'pictures');
  await page.shot('library-ograf');

  // A click makes nothing; a double-click a source, a preset one with its data and its name.
  await page.eval(`${item('Title two')}.click()`);
  await wait(300);
  assert.deepEqual(await sources(), {});
  await use('Title two');
  await until(async () => Object.keys(await sources()).length === 1, { what: 'a source' });
  assert.equal(await bus.kv.fetch(Object.values(await sources())[0]), 't-two');
  await wait(300);
  await use('Red title');
  await until(async () => Object.keys(await sources()).length === 2, { what: 'the source of the preset' });
  const made = await until(async () => { for (const [id, key] of Object.entries(await sources())) if ((await bus.kv.fetch(key)) === 't-one') return id; }, { what: 'its key' });
  await until(async () => (await bus.kv.fetch(`ograf/main/${made}/data/text`).catch(() => null)) === 'Red', { what: 'its text' });
  assert.equal(await bus.kv.fetch(`ograf/main/${made}/label`), 'Red title');

  // + is the Rundown: the preset's data comes before the play.
  await page.eval(`${item('Red title')}.querySelector('[data-act="+"]').click()`);
  const cue = await until(async () => (await readRundown(bus.kv, 'show')).items[0], { what: 'the cue' });
  assert.equal(cue.title, 'Red title');
  assert.deepEqual(cue.actions.map((a) => [a.key.split('/').slice(3).join('/'), a.value]), [['graphic', 't-one'], ['data/text', 'Red'], ['playing', true]]);

  // A copy of a factory preset is the operator's: at the top, renamed in its place and deleted there.
  await page.eval(`${await choose('Red title', 'Copy to my presets')}.click()`);
  await page.eval(`document.querySelectorAll('.lib-crumb')[1].click()`);
  await sees(`${names} === 'bugs,titles,Red title'`, 'the copy at the top');
  await page.eval(`${await choose('Red title', 'Rename')}.click()`);
  await sees(`document.activeElement.matches('.inline-edit')`, 'the field');
  await page.send('Input.insertText', { text: 'Blood' });
  await page.key('Enter');
  await sees(`${names} === 'bugs,titles,Blood'`, 'the new name');
  await page.confirm(await choose('Blood', 'Delete preset'));
  await sees(`${names} === 'bugs,titles'`, 'gone');

  // A graphic's own name is the operator's, in every list; the search has its description too.
  await page.eval(`${item('titles')}.click()`);
  await sees(`!!${item('Title two')}`, 'the folder');
  await page.eval(`${await choose('Title two', 'Rename')}.click()`);
  await sees(`document.activeElement.matches('.inline-edit')`, 'the field');
  await page.send('Input.insertText', { text: 'Second' });
  await page.key('Enter');
  await sees(`${names} === 'Red title,Second,Title one'`, 'in its place by name');
  await page.eval(`(() => { const i = document.querySelector('input[type=search]'); i.value = 'other'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await sees(`[...document.querySelectorAll('[data-source="ograf/ograf"] .lib-name')].map((e) => e.textContent).join() === 'Second'`, 'found by what it is');
  assert.deepEqual(page.errors(), []);
});
