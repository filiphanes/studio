/**
 * The Songs panel's folder path: an icon for the top level (the panel's own name is not repeated), then the folders.
 *
 *   node --test ext/lyrics/test/songs-panel.test.mjs     (SHOTS=<dir> for a screenshot)
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { CHROME, until } from '../../../test/helpers/browser-harness.mjs';
import { startStation } from '../../playout/test/helpers/browser-harness.mjs';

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
