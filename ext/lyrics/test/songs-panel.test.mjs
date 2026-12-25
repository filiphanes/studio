/**
 * The Songs panel: songs and folders are renamed in their rows. Its folder path: an icon for the top level (the panel's own name is not repeated), then the folders.
 *
 *   node --test ext/lyrics/test/songs-panel.test.mjs     (SHOTS=<dir> for a screenshot)
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { startStation } from '../../../test/helpers/station.mjs';

test('songs: the folder path leads back up, and its top level is an icon', { timeout: 60_000, skip: !CHROME && 'no Chromium found' }, async (t) => {
  const { page } = await startStation(t, {
    prefix: 'studio-songs-',
    layout: 'panel.html?panel=lyrics/songs',
    width: 500,
    height: 400,
    ready: async (bus) => {
      await until(async () => (await bus.kv.fetch(`ext/lyrics/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 20_000, what: 'lyrics running' });
      await bus.request('lyrics/@upload', { folder: 'Band/Slow', name: 'one.txt', text: 'First line\n\nSecond verse' });
    },
  });
  const folders = `[...document.querySelectorAll('.lyr-fname')].map((e) => e.textContent)`;
  const path = `document.querySelector('.lyr-crumbs')?.textContent.trim() ?? null`;
  const open = async (name) => {
    await until(() => page.eval(`${folders}.includes(${JSON.stringify(name)})`), { what: `the folder ${name}` });
    await page.eval(`[...document.querySelectorAll('.lyr-folder')].find((f) => f.querySelector('.lyr-fname').textContent === ${JSON.stringify(name)}).click()`);
  };
  await open('Band');
  assert.equal(await page.eval(path), '›Band');
  await open('Slow');
  await until(() => page.eval(`document.querySelectorAll('.lyr-song').length === 1`), { what: 'the song' });
  assert.equal(await page.eval(path), '›Band›Slow');
  assert.equal(await page.eval(`document.querySelector('.lyr-root').title`), 'All songs');
  await page.shot('songs-path');
  await page.eval(`document.querySelector('button.lyr-crumb').click()`);
  await until(async () => (await page.eval(path)) === '›Band', { what: 'one folder up' });
  await page.eval(`document.querySelector('.lyr-root').click()`);
  await until(async () => (await page.eval(path)) === null && (await page.eval(folders)).includes('Band'), { what: 'the top level' });
  assert.deepEqual(page.errors(), []);
});

test('songs: a song and a folder are renamed in their rows', { timeout: 60_000, skip: !CHROME && 'no Chromium found' }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-songs-rename-',
    layout: 'panel.html?panel=lyrics/songs',
    width: 500,
    height: 400,
    ready: async (b) => {
      await until(async () => (await b.kv.fetch(`ext/lyrics/${b.server.name}`).catch(() => null))?.status === 'running', { timeout: 20_000, what: 'lyrics running' });
      await b.request('lyrics/@upload', { folder: 'Band', name: 'a.txt', text: 'First line' });
      for (const name of ['one.txt', 'two.txt']) await b.request('lyrics/@upload', { folder: '', name, text: 'First line' });
    },
  });
  await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  const names = () => page.eval(`[...document.querySelectorAll('.lyr-fname, .lyr-t')].map((e) => e.querySelector('input') ? '[' + e.querySelector('input').value + ']' : e.textContent)`);
  const shows = (want) => until(async () => JSON.stringify(await names()) === JSON.stringify(want), { timeout: 6000, what: want.join(', ') }).catch(async (err) => assert.deepEqual(await names(), want, err.message));
  const row = (name) => `[...document.querySelectorAll('.lyr-folder, .lyr-song')].find((r) => r.querySelector('.lyr-fname, .lyr-t').textContent === ${JSON.stringify(name)})`;
  const field = `document.querySelector('.lyr-songs .inline-edit')`;
  /** Rename from the row's menu: the field is open, its text selected. */
  const rename = async (name) => {
    await page.eval(`${row(name)}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 100, clientY: 60 }))`);
    const item = `[...document.querySelectorAll('.picker-item')].find((x) => x.offsetHeight && x.textContent.trim() === 'Rename')`;
    await until(() => page.eval(`!!${item}`), { what: 'Rename in the menu' });
    await page.eval(`${item}.click()`);
    await until(() => page.eval(`document.activeElement === ${field} && !document.querySelector('.picker')`), { what: 'the field' });
    assert.equal(await page.eval(`getSelection().toString() || ${field}.value.slice(${field}.selectionStart, ${field}.selectionEnd)`), name);
  };
  const type = (text) => page.send('Input.insertText', { text });
  const loaded = () => bus.kv.fetch('lyrics/song').catch(() => null);
  await shows(['Band', 'one', 'two']);

  // Escape: nothing changes, and the row has the focus again.
  await rename('one');
  await type('Nothing');
  await page.shot('songs-rename');
  await page.key('Escape');
  await shows(['Band', 'one', 'two']);
  assert.equal(await page.eval(`document.activeElement === ${row('one')}`), true);
  await rename('Band');
  await type('Nothing');
  await page.key('Escape');
  await shows(['Band', 'one', 'two']);

  // A click in the field or beside it, in the row, loads nothing; another station's change waits for the name.
  await rename('one');
  await type('Uno');
  for (const target of [field, `${field}.closest('.lyr-song')`]) {
    const at = await page.eval(`(() => { const b = ${target}.getBoundingClientRect(); return { x: b.left + 3, y: b.top + b.height / 2 }; })()`);
    for (const clickCount of [1, 2]) for (const kind of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type: kind, ...at, button: 'left', clickCount });
  }
  await bus.request('lyrics/@upload', { folder: '', name: 'three.txt', text: 'First line' });
  await wait(700);
  assert.deepEqual(await names(), ['Band', '[Uno]', 'two']);
  assert.ok(!(await loaded()), 'no song was loaded');
  await page.key('Enter');
  await shows(['Band', 'three', 'two', 'Uno']);
  await until(async () => (await bus.request('lyrics/@folder', '')).some((x) => x.path === 'Uno.txt'), { what: 'the file renamed' });

  // Leaving the field renames too.
  await rename('Band');
  await type('Choir');
  await page.eval(`${field}.blur()`);
  await shows(['Choir', 'three', 'two', 'Uno']);
  await until(async () => (await bus.request('lyrics/@folder', 'Choir')).length === 1, { what: 'the folder renamed' });

  // The list is drawn again while a row's menu is open: Rename is still of that song, and of none that is gone.
  const open = async (name) => {
    await page.eval(`${row(name)}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 100, clientY: 60 }))`);
    await until(() => page.eval(`!!document.querySelector('.picker:popover-open .picker-item')`), { what: 'the menu' });
  };
  const pressRename = () => page.eval(`[...document.querySelectorAll('.picker:popover-open .picker-item')].find((x) => x.textContent.trim() === 'Rename').click()`);
  await open('two');
  await bus.request('lyrics/@upload', { folder: '', name: 'four.txt', text: 'First line' });
  await shows(['Choir', 'four', 'three', 'two', 'Uno']);
  await pressRename();
  await until(() => page.eval(`document.activeElement === ${field}`), { what: 'the field in the new row' });
  await page.key('Escape');
  await open('four');
  await bus.request('lyrics/@delete', { path: 'four.txt' });
  await shows(['Choir', 'three', 'two', 'Uno']);
  await pressRename();
  assert.equal(await page.eval(`!!${field}`), false);
  await bus.request('lyrics/@upload', { folder: '', name: 'five.txt', text: 'First line' });
  await shows(['Choir', 'five', 'three', 'two', 'Uno']); // it still follows
  await bus.request('lyrics/@delete', { path: 'five.txt' });
  await shows(['Choir', 'three', 'two', 'Uno']);

  // A name that is taken: the old one comes back, and a toast says why.
  await rename('two');
  await type('three');
  await page.key('Enter');
  await until(() => page.eval(`!!document.querySelector('.toast')`), { what: 'the refusal' });
  await shows(['Choir', 'three', 'two', 'Uno']);
  assert.deepEqual(page.errors(), []);
});
