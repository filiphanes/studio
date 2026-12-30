/**
 * The Library panel itself, with libraries made for the test: one search over all of them, the gestures, the keys, the place
 * it remembers, a library that is broken or slow. What each real library has is tested beside it (library-*.test.mjs).
 *
 *   node test/run.mjs ext/shell/test/library.test.mjs     (SHOTS=<dir> for screenshots)
 */
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { CHROME, ROOT, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { startStation } from '../../../test/helpers/station.mjs';

const skip = !CHROME && 'no Chromium-based browser found (set CHROME_BIN)';

/** Two libraries: `window.lib` is what the test sees and steers. */
const FRUIT = `
export function mount(_el, ctx, library) {
  const lib = (globalThis.lib ??= { log: [], asked: [], mark: null, title: 'Apple', library: null });
  lib.library = library;
  const say = (...x) => lib.log.push(x.join(' '));
  const Fruit = (name) => ({
    id: name,
    title: name === 'Apple' ? lib.title : name,
    mark: lib.mark === name ? 'live' : null,
    use: { icon: 'play', label: 'Eat', run: () => { if (name === 'Bad') throw new Error('rotten'); say('eat', name); } },
    select: () => say('select', name),
    cue: () => ({ item: 'fruit.eat', value: name, title: name }),
    drop: (cue) => say('drop', cue.value, 'on', name),
    actions: name === 'Pear' ? [{ id: 'peel', icon: 'edit', title: 'Peel', run: () => say('peel', name) }] : [],
    menu: () => [{ icon: 'edit', label: 'Wash', run: () => say('wash', name) }],
    rename: { save: async (to) => say('rename', name, to) },
    remove: { label: 'Delete', run: () => say('delete', name) },
  });
  const all = { '': ['Apple', 'Bad', 'Pear', 'Plum', 'Quince', 'Fig'], red: ['Cherry'] };
  library.provide({
    async list(path) {
      lib.asked.push('list ' + path);
      if (path === 'slow') await new Promise((r) => (lib.go = r));
      if (path === 'broken') throw new Error('no basket');
      return { entries: () => [...(path ? [] : ['red', 'slow', 'broken'].map((folder) => ({ folder, title: folder }))), ...(all[path] ?? ['Late']).map(Fruit)] };
    },
    async search(query) {
      lib.asked.push('search ' + query);
      return { entries: () => Object.values(all).flat().filter((x) => x.toLowerCase().includes(query)).map(Fruit) };
    },
    tools: [{ icon: 'plus', label: 'New fruit', make: true, run: (_anchor, path) => say('new in', path || 'top') }],
    upload: { label: 'Upload', run: (files, path) => say('upload', files.length, 'to', path || 'top') },
  });
}`;
const NUTS = `
export function mount(_el, ctx, library) {
  library.provide({
    view: 'rows',
    list: () => [],
    search: (q) => (q.includes('p') ? { entries: () => { globalThis.nutsBuilt = (globalThis.nutsBuilt ?? 0) + 1; return [{ id: 'pecan', title: 'Pecan', snippet: 'a nut' }]; } } : []),
  });
}`;
const WEB = `
export function mount(_el, ctx, library) {
  library.provide({ offer: (q) => 'Ask the web for ' + q, search: async (q) => { globalThis.lib.asked.push('web ' + q); if (q === 'fail') throw new Error('no web'); return [{ id: 'w', title: 'Web ' + q }]; } });
}`;

async function station(t, more = '') {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-library-',
    layout: `panel.html?panel=shell/library${more}`,
    width: 700,
    height: 500,
    setup: async (home) => {
      const dir = path.join(home, 'ext', 'fruit');
      await fsp.mkdir(path.join(dir, 'locales'), { recursive: true });
      const point = { fruit: { icon: 'plus', module: 'library-fruit.js', order: 1 }, nuts: { icon: 'dot', module: 'library-nuts.js', order: 2 }, web: { icon: 'external', module: 'library-web.js', order: 3, onEnter: true } };
      await fsp.writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ id: 'fruit', name: 'Fruit', version: '1.0.0', contributes: { 'shell.library': point } }));
      await fsp.writeFile(path.join(dir, 'locales', 'en.json'), JSON.stringify({ 'contributes.shell.library.fruit': 'Fruit', 'contributes.shell.library.nuts': 'Nuts', 'contributes.shell.library.web': 'Web' }));
      for (const [name, text] of [['fruit', FRUIT], ['nuts', NUTS], ['web', WEB]]) await fsp.writeFile(path.join(dir, `library-${name}.js`), text);
    },
    seed: Object.fromEntries(['media', 'ograf', 'lyrics'].map((id) => [`config/ext/${id}`, { enabled: false }])),
    ready: (b) => until(() => b.status === 'online', { what: 'the hub' }),
  });
  await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  const sees = (js, what) => until(() => page.eval(js), { timeout: 8000, interval: 30, what });
  const item = (name) => `[...document.querySelectorAll('.lib-item')].find((e) => e.querySelector('.lib-name').textContent === ${JSON.stringify(name)})`;
  return {
    page,
    bus,
    sees,
    item,
    names: () => page.eval(`[...document.querySelectorAll('.lib-item .lib-name')].map((e) => e.textContent).join()`),
    log: () => page.eval(`lib.log.splice(0)`),
    type: (text) => page.eval(`(() => { const i = document.querySelector('input[type=search]'); i.focus(); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`),
    /** `clicks` presses of the mouse at the place where the item is now. */
    async press(name, clicks = 1) {
      const [x, y] = await until(() => page.eval(`(() => { const r = ${item(name)}?.getBoundingClientRect(); return r && [r.x + 20, r.y + r.height / 2]; })()`), { what: name });
      for (let clickCount = 1; clickCount <= clicks; clickCount++) for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount });
    },
  };
}

test('library: gestures, buttons and the menu', { timeout: 60_000, skip }, async (t) => {
  const { page, sees, item, names, log, press } = await station(t);
  await sees(`document.querySelectorAll('.lib-item').length === 2`, 'the libraries');
  assert.equal(await names(), 'Fruit,Nuts', 'a search on the web is no folder');

  // One click opens a folder. The second click of a double-click there meets the path that came up, or an item, and does nothing.
  await press('Fruit', 2);
  await sees(`!!${item('Apple')}`, 'the folder');
  await wait(300);
  assert.deepEqual(await log(), []);
  assert.equal(await names(), 'red,slow,broken,Apple,Bad,Pear,Plum,Quince,Fig');

  await press('Apple');
  await wait(150);
  assert.deepEqual([await log(), await page.eval(`${item('Apple')}.getAttribute('aria-selected')`)], [['select Apple'], 'true']);
  await press('Apple', 2);
  await wait(150);
  assert.deepEqual((await log()).filter((x) => x.startsWith('eat')), ['eat Apple'], 'a double-click uses it once');
  await press('Bad', 2);
  await sees(`document.querySelector('.toast.error')?.textContent.includes('Fruit: rotten')`, 'what it refused');
  await log();

  // A button does its own thing, and is no click on the item.
  await page.eval(`${item('Pear')}.querySelector('[data-act=peel]').click()`);
  assert.deepEqual(await log(), ['peel Pear']);
  const menu = async (name) => {
    await page.eval(`${item(name)}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 100 }))`);
    await sees(`!!document.querySelector('.picker:popover-open .picker-item')`, 'the menu');
  };
  const choice = (label) => `[...document.querySelectorAll('.picker:popover-open .picker-item')].find((b) => b.textContent.trim() === '${label}')`;
  await menu('Pear');
  assert.deepEqual(await page.eval(`[...document.querySelectorAll('.picker:popover-open .picker-item')].map((b) => b.textContent.trim())`), ['Eat', 'Add to the Rundown', 'Wash', 'Rename', 'Delete']);
  await page.eval(`${choice('Wash')}.click()`);
  await menu('Pear');
  await page.confirm(choice('Delete'));
  await until(async () => (await page.eval(`lib.log.join()`)) === 'wash Pear,delete Pear', { what: 'both' });
  await log();

  // A drag is a cue; dropped on an item that takes one, it is that item's.
  const drag = await page.eval(`(() => {
    const data = new DataTransfer();
    const send = (el, type) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data }));
    send(${item('Plum')}, 'dragstart');
    const took = !send(${item('Pear')}, 'dragover');
    const marked = ${item('Pear')}.classList.contains('is-over');
    send(${item('Pear')}, 'drop');
    return [data.getData('application/x-studio-cue'), took, marked, document.querySelectorAll('.is-over').length];
  })()`);
  assert.deepEqual([JSON.parse(drag[0]), ...drag.slice(1)], [{ item: 'fruit.eat', value: 'Plum', title: 'Plum' }, true, true, 0]);
  assert.deepEqual(await log(), ['drop Plum on Pear']);

  // Files from the computer go into the open folder.
  await press('red');
  await sees(`!!${item('Cherry')}`, 'the red ones');
  await page.eval(`(() => { const data = new DataTransfer(); data.items.add(new File(['x'], 'x.txt')); const el = document.querySelector('.lib-list'); for (const type of ['dragover', 'drop']) el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data })); })()`);
  assert.deepEqual(await log(), ['upload 1 to red']);
  assert.deepEqual(page.errors(), []);
});

test('library: one search over all, the web on Enter, and an answer that changes nothing else', { timeout: 60_000, skip }, async (t) => {
  const { page, sees, item, names, log, type, press } = await station(t, '&source=fruit/fruit&path=red');
  await sees(`!!${item('Cherry')}`, 'the folder the URL names');
  const groups = () => page.eval(`[...document.querySelectorAll('.lib-group')].map((g) => g.querySelector('.lib-title').textContent + ': ' + [...g.querySelectorAll('.lib-name, .lib-offer')].map((e) => e.textContent).join())`);
  const shows = (want) => until(async () => JSON.stringify(await groups()) === JSON.stringify(want), { timeout: 6000, what: want.join(' | ') }).catch(async (err) => assert.deepEqual(await groups(), want, err.message));
  const tools = () => page.eval(`[...document.querySelectorAll('.tb-btn')].map((b) => b.title + (b.disabled ? ' (off)' : '')).join()`);
  assert.equal(await tools(), 'Show as rows,New fruit,Upload,Look for new files');
  await type('p');
  await shows(['Fruit: Apple,Pear,Plum', 'Nuts: Pecan', 'Web: Ask the web for p']);
  assert.equal(await tools(), 'Show as rows,New fruit (off),Upload (off),Look for new files', 'what is for a folder is off');
  assert.equal(await page.eval(`document.querySelector('.lib-crumbs').hidden`), true);
  assert.deepEqual(await page.eval(`lib.asked.filter((x) => x.startsWith('web'))`), []);
  await page.shot('library-search');
  await page.key('Enter');
  await shows(['Fruit: Apple,Pear,Plum', 'Nuts: Pecan', 'Web: Web p']);
  await page.key('Enter');
  await page.eval(`document.querySelector('.tb-btn[title="Look for new files"]').click()`);
  await wait(300);
  assert.deepEqual(await page.eval(`lib.asked.filter((x) => x.startsWith('web'))`), ['web p'], 'the web once for each search');
  await type('fail');
  await page.key('Enter');
  await sees(`document.querySelector('[data-source="fruit/web"] .sc-banner')?.textContent.includes('no web')`, 'its error');
  await type('zzz');
  await sees(`document.querySelector('.sc-scroll').innerText.includes('No matches.') && !!document.querySelector('.lib-offer')`, 'nothing here, and the web');

  // An item whose looks change is the same element: its focus and its menu stay. A redraw of one item or one library
  // leaves the other libraries alone.
  await type('p');
  await sees(`!!${item('Apple')} && !${item('Cherry')}`, 'the results again');
  await page.eval(`(() => { window.apple = ${item('Apple')}; window.apple.focus(); window.nutsBefore = globalThis.nutsBuilt; lib.mark = 'Apple'; lib.title = 'Green apple'; lib.library.redraw('Apple'); })()`);
  await sees(`window.apple.classList.contains('is-live') && window.apple.querySelector('.lib-name').textContent === 'Green apple'`, 'the changed item');
  assert.equal(await page.eval(`document.activeElement === window.apple && window.apple.isConnected`), true);
  assert.equal(await page.eval(`globalThis.nutsBuilt`), await page.eval(`window.nutsBefore`), 'one item redrawn, Nuts untouched');
  await page.eval(`lib.library.redraw()`);
  await wait(100);
  assert.equal(await page.eval(`globalThis.nutsBuilt`), await page.eval(`window.nutsBefore`), 'a redraw is scoped to its own library');

  // Emptied, the folder is back; a folder that is slow leaves the old list for a moment, never for long.
  await type('');
  await sees(`!!${item('Cherry')} && !document.querySelector('.lib-crumbs').hidden`, 'the folder again');
  await page.eval(`document.querySelectorAll('.lib-crumb')[1].click()`);
  await press('slow');
  await sees(`!document.querySelector('.lib-item') && document.querySelector('.sc-scroll').innerText.includes('…')`, 'no list of another folder');
  await page.eval(`lib.go()`);
  await sees(`!!${item('Late')}`, 'the slow folder');
  await page.eval(`document.querySelectorAll('.lib-crumb')[1].click()`);
  await press('broken');
  await sees(`document.querySelector('.sc-banner')?.textContent.includes('no basket')`, 'the reason');
  const before = await page.eval(`lib.asked.length`);
  await page.eval(`document.querySelector('.sc-banner button').click()`);
  await sees(`lib.asked.length === ${before + 1}`, 'another try');

  // The place and the look are the panel's; the search is not.
  await page.eval(`document.querySelectorAll('.lib-crumb')[1].click()`);
  await press('red');
  await sees(`!!${item('Cherry')} && !!document.querySelector('.lib-group.cards')`, 'cards');
  await page.eval(`document.querySelector('.tb-btn[title="Show as rows"]').click()`);
  await sees(`!document.querySelector('.lib-group.cards')`, 'rows');
  await type('p');
  await sees(`!!${item('Pear')}`, 'a search');
  await page.eval(`window.leaving = true`);
  await page.reload();
  await sees(`!window.leaving && !!${item('Cherry')} && !document.querySelector('.lib-group.cards')`, 'the same folder in rows');
  assert.equal(await page.eval(`document.querySelector('input[type=search]').value`), '');
  await log();
  assert.equal(await names(), 'Cherry');
  assert.deepEqual(page.errors(), []);
});

test('library: the keyboard goes everywhere', { timeout: 60_000, skip }, async (t) => {
  const { page, sees, item, log } = await station(t, '&source=fruit/fruit');
  await sees(`!!${item('Fig')}`, 'the folder');
  const at = () => page.eval(`document.activeElement?.closest('.lib-item')?.querySelector('.lib-name').textContent ?? document.activeElement?.tagName`);
  const key = async (name, want) => {
    await page.key(name);
    await until(async () => (await at()) === want, { timeout: 3000, what: `${name} to ${want}` }).catch(async () => assert.equal(await at(), want, name));
  };
  // 700 px: the folders in one row of cards, the fruits four in a row under it.
  const columns = await page.eval(`getComputedStyle(document.querySelector('.lib-items')).gridTemplateColumns.split(' ').length`);
  assert.equal(columns, 4);
  await page.eval(`document.querySelector('input[type=search]').focus()`);
  await key('ArrowDown', 'red');
  await key('ArrowRight', 'slow');
  await key('ArrowLeft', 'red');
  await key('ArrowDown', 'Apple');
  await key('ArrowRight', 'Bad');
  await key('ArrowDown', 'Fig');
  await key('ArrowUp', 'Bad');
  await key('End', 'Fig');
  await key('Home', 'red');
  await key('ArrowDown', 'Apple');
  await wait(400);
  assert.deepEqual((await log()).at(-1), 'select Apple', 'the selection follows where the keys stop');
  assert.equal(await page.eval(`document.querySelectorAll('.lib-item[tabindex="0"]').length`), 1, 'one stop for Tab');
  await page.key('Enter');
  await until(async () => (await log()).includes('eat Apple'), { what: 'Enter uses it' });

  // F2 names it in place; Escape leaves it.
  await page.key('F2');
  await sees(`document.activeElement.matches('.inline-edit') && document.activeElement.value === 'Apple'`, 'the field');
  await page.key('Escape');
  await sees(`!document.querySelector('.inline-edit')`, 'no field');
  assert.equal(await at(), 'Apple');
  await page.key('F2');
  await sees(`document.activeElement.matches('.inline-edit')`, 'the field again');
  await page.send('Input.insertText', { text: 'Pomelo' });
  await page.key('Enter');
  await until(async () => (await log()).includes('rename Apple Pomelo'), { what: 'the new name' });

  // Into a folder and back up, with the focus where it was.
  await key('Home', 'red');
  await key('Enter', 'Cherry');
  await key('Backspace', 'red');
  await key('Backspace', 'Fruit');
  await page.key('/');
  await until(async () => (await at()) === 'INPUT', { what: 'the search' });
  assert.deepEqual(page.errors(), []);
});

test('library: the box an arrow key leads to', async () => {
  const source = await fsp.readFile(path.join(ROOT, 'ext/shell/panels/library.js'), 'utf8');
  const { neighbour } = await import(`data:text/javascript,${encodeURIComponent(source.slice(source.indexOf('export function neighbour'), source.indexOf('/** Puts `els`')))}`);
  const box = (left, top, width = 100, height = 50) => ({ left, top, right: left + width, bottom: top + height });
  // Three wide folders over two rows of four cards; the last row has two.
  const boxes = [box(0, 0, 130, 20), box(131, 0, 130, 20), box(262, 0, 130, 20), box(0, 21), box(101, 21), box(202, 21), box(303, 21), box(0, 72), box(101, 72)];
  const go = (from, key) => neighbour(boxes[from], boxes.map((b, i) => (i === from ? box(NaN, NaN) : b)), key);
  assert.deepEqual([go(0, 'ArrowDown'), go(1, 'ArrowRight'), go(4, 'ArrowDown'), go(3, 'ArrowRight')], [3, 2, 8, 4]);
  assert.equal(go(6, 'ArrowDown'), 8, 'nothing right under it: the nearest below');
  assert.deepEqual([go(3, 'ArrowLeft'), go(0, 'ArrowUp'), go(7, 'ArrowDown')], [-1, -1, -1], 'nothing there');
});
