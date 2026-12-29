/**
 * A list draws its rows again only when what is in them changed: a step of the show, a keystroke or another
 * extension's texts restyle the rows that are there. A row drawn again loses its focus, its hover and an open field.
 *
 *   node test/run.mjs test/redraws.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { split } from '../ext/rundown/store.js';
import { CHROME, ROOT, until, wait } from './helpers/browser-harness.mjs';
import { startStation } from './helpers/station.mjs';

const BIBLE = path.join(ROOT, 'files', 'bible');
const skip = !CHROME && 'no Chromium found';
const running = (id) => (bus) => until(async () => (await bus.kv.fetch(`ext/${id}/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 20_000, what: `${id} running` });

/** How many elements that match `selector` are put into the page while `act` runs, and until it is quiet. */
async function drawn(page, selector, act) {
  await page.eval(`(() => {
    window.__drawn = 0;
    window.__watch?.disconnect();
    const count = (n) => n.nodeType === 1 ? n.matches(${JSON.stringify(selector)}) + n.querySelectorAll(${JSON.stringify(selector)}).length : 0;
    window.__watch = new MutationObserver((all) => { for (const m of all) for (const n of m.addedNodes) window.__drawn += count(n); });
    window.__watch.observe(document.body, { childList: true, subtree: true });
  })()`);
  await act();
  await wait(500);
  return page.eval('window.__drawn');
}
const otherTexts = (page) => page.eval(`import('@studio/i18n').then(({ register }) => register('some-other-extension', 'en', { a: 'A' }))`);

test('rundown: GO restyles the rows, it does not draw them again', { timeout: 60_000, skip }, async (t) => {
  const items = Array.from({ length: 30 }, (_, i) => ({ id: `c${i}`, title: `Cue ${i}`, duration: 60, actions: [{ address: 'lyrics/song', value: 'one.txt' }, { address: 'lyrics/index', value: i }] }));
  const { page, bus } = await startStation(t, {
    prefix: 'studio-redraw-rundown-',
    layout: 'panel.html?panel=rundown/rundown',
    seed: { ...Object.fromEntries(split({ id: 'show', name: 'Show', items })), 'rundown/active': 'show' },
    ready: async (b) => {
      await running('rundown')(b);
      await running('lyrics')(b);
      await b.request('lyrics/@upload', { folder: '', name: 'one.txt', text: 'First\n\nSecond\n\nThird\n\nFourth' });
    },
  });
  await until(() => page.eval(`document.querySelectorAll('.rd-cue').length === 30`), { what: 'the rows' });
  await wait(800);
  const go = async (n) => {
    await bus.kv.put('rundown/cue', `c${n}`);
    await until(() => page.eval(`document.querySelectorAll('.rd-cue')[${n}].matches('.last.onair')`), { what: `cue ${n} on air` });
  };
  assert.equal(await drawn(page, '.rd-cue', () => go(1)), 0, 'the first cue');
  assert.equal(await drawn(page, '.rd-cue', () => go(2)), 0, 'the next cue');
  assert.ok(await page.eval(`!document.querySelectorAll('.rd-cue')[2].querySelector('.rd-time').hidden`), 'the running cue shows its time');
  assert.equal(await drawn(page, '.rd-cue', () => otherTexts(page)), 0, "another extension's texts");
  assert.deepEqual(page.errors(), []);
});

test('library: typing a search draws the results once at most', { timeout: 60_000, skip }, async (t) => {
  const { page } = await startStation(t, {
    prefix: 'studio-redraw-songs-',
    layout: 'panel.html?panel=shell/library&source=lyrics/songs',
    ready: async (b) => {
      await running('lyrics')(b);
      for (let i = 0; i < 10; i++) await b.request('lyrics/@upload', { folder: '', name: `song ${i}.txt`, text: 'Amazing grace' });
    },
  });
  const rows = `document.querySelectorAll('.lib-item').length`;
  await until(async () => (await page.eval(rows)) === 10, { what: 'the songs' });
  await wait(500);
  const type = (text) => page.eval(`(() => { const i = document.querySelector('input[type=search]'); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await type('a');
  await until(() => page.eval(`[...document.querySelectorAll('.lib-snip')].filter((x) => !x.hidden).length === 10`), { what: 'the results' });
  await wait(300);
  // In the page, so that the letters come faster than the search waits.
  const letters = `(async () => {
    const i = document.querySelector('input[type=search]');
    for (const text of ['am', 'ama', 'amaz', 'amazi', 'amazin']) {
      i.value = text;
      i.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 10));
    }
  })()`;
  const typed = await drawn(page, '.lib-item', () => page.eval(letters));
  assert.ok(typed <= 10, `five letters, at most one answer drawn (${typed} rows)`);
  await type('');
  await until(() => page.eval(`![...document.querySelectorAll('.lib-snip')].some((x) => !x.hidden)`), { what: 'the folder again' });
  await wait(300);
  assert.equal(await drawn(page, '.lib-item', () => otherTexts(page)), 0, "another extension's texts");
  assert.deepEqual(page.errors(), []);
});

test('bible: another verse of the chapter on screen, or a look at the search, leaves its rows and chapters', { timeout: 60_000, skip: skip || (!fs.existsSync(path.join(BIBLE, 'kjv')) && 'no translations in this checkout') }, async (t) => {
  const { page } = await startStation(t, {
    prefix: 'studio-redraw-bible-',
    layout: 'panel.html?panel=bible/operator',
    setup: async (home) => {
      await fsp.mkdir(path.join(home, 'files'), { recursive: true });
      await fsp.symlink(BIBLE, path.join(home, 'files', 'bible'), 'junction');
    },
    ready: running('bible'),
  });
  const type = (field, text) => page.eval(`(() => { const i = document.querySelector('${field}'); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await until(() => page.eval(`!!document.querySelector('.scr-books')`), { what: 'the books' });
  await type('.scr-q', 'gn 1:1');
  await until(() => page.eval(`!!document.querySelector('.scr-v.sel[data-n="1"]')`), { what: 'the chapter' });
  await wait(300);
  const other = () => type('.scr-q', 'gn 1:5').then(() => until(() => page.eval(`!!document.querySelector('.scr-v.sel[data-n="5"]')`), { what: 'verse 5' }));
  assert.equal(await drawn(page, '.scr-v', other), 0, 'another verse');
  assert.match(await page.eval(`document.querySelector('.scr-h').textContent`), /1,5$/);
  const look = async () => {
    await type('.scr-words', 'light');
    await until(() => page.eval(`document.querySelector('.scr-status').hidden`), { what: 'the search' });
    await type('.scr-words', '');
    await until(() => page.eval(`!!document.querySelector('.scr-v') && !document.querySelector('.scr-status').hidden`), { what: 'the chapter again' });
  };
  assert.equal(await drawn(page, '.scr-chaps', look), 0, 'the chapter buttons');
  assert.deepEqual(page.errors(), []);
});
