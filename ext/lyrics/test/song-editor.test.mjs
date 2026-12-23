/**
 * The Inspector's song editor in the Worship layout: opened from Songs and Song, saved with the keyboard, unsaved
 * text kept over another selection and a reload, a song changed elsewhere, one in another format and a new one.
 *
 *   node --test ext/lyrics/test/song-editor.test.mjs     (SHOTS=<dir> for screenshots)
 */
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { CHROME, until } from '../../../test/helpers/browser-harness.mjs';
import { startStation } from '../../playout/test/helpers/browser-harness.mjs';

const LONG = Array.from({ length: 40 }, (_, i) => `[V${i + 1}]\nverse number ${i + 1}\nand its second line`).join('\n\n');

test('songs are edited in the Inspector', { timeout: 90_000, skip: !CHROME && 'no Chromium found' }, async (t) => {
  const { hub, bus, page } = await startStation(t, {
    prefix: 'studio-song-editor-',
    layout: 'worship',
    width: 1500,
    height: 850,
    ready: async (bus) => {
      await until(async () => (await bus.kv.fetch(`ext/lyrics/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 20_000, what: 'lyrics running' });
      await bus.request('lyrics/@upload', { folder: '', name: 'Long.txt', text: LONG });
      await bus.request('lyrics/@upload', { folder: '', name: 'Chords.md', text: '# refren\n[C]Ako [G]nebo\n\n# sloha\nprvá\n\n# refren\n' });
      await bus.request('lyrics/@upload', { folder: '', name: 'Web.txt', text: '<h2>Chorus</h2>\n<p>sing<br>it</p>' });
      await bus.kv.put('lyrics/song', 'Long.txt');
      await bus.kv.put('lyrics/index', 30);
    },
  });
  const songs = path.join(hub.home, 'files', 'lyrics', 'songs');
  const js = JSON.stringify;
  const area = `document.querySelector('.lyr-ed:not([hidden]) textarea')`;
  const text = () => page.eval(`${area}?.value ?? null`);
  const editorTitle = () => page.eval(`document.querySelector('.lyr-ed-title')?.value || null`);
  const about = () => page.eval(`document.querySelector('.lyr-ed-title').title`);
  const pageHas = (expr, what) => until(() => page.eval(`!!(${expr})`), { what }).catch(async (err) => {
    await page.shot('failed');
    throw new Error(`${err.message}; editor: ${await editorTitle()}, errors: ${js(page.errors())}`);
  });
  const at = (expr) => page.eval(`(() => { const r = (${expr}).getBoundingClientRect(); return { x: r.x + Math.min(60, r.width / 2), y: r.y + r.height / 2 }; })()`);
  const menu = async (target, label) => {
    await pageHas(target, `the row for ${label}`);
    // The list may still be scrolling to its live verse: press where the row has come to rest.
    let was = null;
    const { x, y } = await until(async () => {
      const here = await at(target);
      const still = was && was.y === here.y && here.y > 0 && here.y < 850;
      was = here;
      return still && here;
    }, { interval: 150, what: `the row for ${label} at rest` });
    await page.click(x, y, 'right');
    const item = `[...document.querySelectorAll('.picker:popover-open button')].find((b) => b.textContent.includes(${js(label)}))`;
    await pageHas(item, `the menu item ${label}`);
    const p = await at(item);
    await page.click(p.x, p.y);
  };
  const row = (title) => `[...document.querySelectorAll('.lyr-song')].find((r) => r.querySelector('.lyr-t').textContent === ${js(title)})`;
  const type = (value) => page.send('Input.insertText', { text: value });
  const saveKey = async () => {
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 's', code: 'KeyS', modifiers: 2, windowsVirtualKeyCode: 83 });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 's', code: 'KeyS', modifiers: 2, windowsVirtualKeyCode: 83 });
  };
  const saveBtn = `[...document.querySelectorAll('.pane .tb-btn')].find((b) => b.textContent.trim() === 'Save')`;

  // From a verse: the Inspector opens the song with the caret at that verse, in view, and the song on air marked.
  await menu(`document.querySelectorAll('.lyr-v[data-index="30"]')[0]`, 'Edit lyrics');
  await pageHas(`document.activeElement === ${area}`, 'the editor has the focus');
  assert.equal(await editorTitle(), 'Long');
  assert.equal(await page.eval(`${area}.value.slice(${area}.selectionStart).split('\\n')[0]`), '[V30]');
  const caret = await page.eval(`(() => { const a = ${area}; return { top: a.scrollTop, view: a.clientHeight, full: a.scrollHeight, part: a.selectionStart / a.value.length }; })()`);
  const y = caret.part * caret.full;
  assert.ok(y > caret.top - 40 && y < caret.top + caret.view + 40, `the verse is in view ${js(caret)}`);
  assert.ok(await page.eval(`document.querySelector('.lyr-ed-title').classList.contains('live')`));
  assert.ok(await page.eval(`${saveBtn}.disabled`), 'nothing to save yet');

  // Typing changes nothing on air; Ctrl+S saves it and the screen follows.
  await page.eval(`(() => { const a = ${area}; const i = a.value.indexOf('verse number 30'); a.setSelectionRange(i, i + 5); })()`);
  await type('VERSE');
  await pageHas(`!${saveBtn}.disabled`, 'Save is on');
  await page.shot('song-editor');
  assert.match((await bus.kv.fetch('lyrics/live')).text, /^verse number 30/);
  await saveKey();
  await until(async () => (await bus.kv.fetch('lyrics/live')).text.startsWith('VERSE number 30'), { what: 'the fix on air' });
  await pageHas(`${saveBtn}.disabled`, 'saved');
  assert.equal(await about(), 'Click to rename the song\nLong.txt\n40 verses\nOn air: a saved change to the verse shows on the screen at once.');

  // The help opens over the text, which keeps the caret and its shortcuts; Escape closes it and is not "Clear output".
  const helpBtn = `document.querySelector('.tb-btn[title="How to write a song"]')`;
  const help = `document.querySelector('.lyr-ed-help:popover-open')`;
  const press = async (target) => {
    await pageHas(target, target);
    const p = await at(target);
    await page.click(p.x, p.y);
  };
  assert.ok(!(await page.eval(`!!${help}`)), 'closed until asked for');
  await press(helpBtn);
  await pageHas(help, 'the help');
  assert.match(await page.eval(`${help}.textContent`), /An empty line starts a new verse.*\[V1\] alone repeats/);
  await pageHas(`${help}.style.top`, 'its place');
  const box = await page.eval(`(() => { const r = ${help}.getBoundingClientRect(), b = ${helpBtn}.getBoundingClientRect(); return { left: r.left, right: r.right, gap: r.top - b.bottom, end: b.right, width: innerWidth }; })()`);
  assert.ok(box.left > 0 && box.right <= box.width && Math.abs(box.right - box.end) < 2 && box.gap >= 0 && box.gap < 12, `under its button ${js(box)}`);
  await page.shot('song-editor-help');
  assert.ok(await page.eval(`document.activeElement === ${area}`), 'the caret stays in the text');
  await type('s');
  await saveKey();
  await until(async () => (await bus.kv.fetch('lyrics/live')).text.startsWith('VERSEs number 30'), { what: 'saved with the help open' });
  assert.ok(await page.eval(`!!${help}`), 'the help stays while typing');
  await page.key('Escape');
  await pageHas(`!${help}`, 'the help closed');
  await page.eval(`${area}.blur()`);
  await press(helpBtn);
  await pageHas(help, 'the help again');
  await page.key('Escape');
  await pageHas(`!${help}`, 'closed from outside the text too');
  await press(helpBtn);
  await pageHas(help, 'the help once more');
  await press(helpBtn);
  await pageHas(`!${help}`, 'its button closes it');
  assert.equal((await bus.kv.fetch('lyrics/live')).index, 30, 'still on air');
  await page.eval(`(() => { const a = ${area}; const i = a.value.indexOf('VERSEs'); a.focus(); a.setSelectionRange(i + 5, i + 6); document.execCommand('delete'); })()`);
  await saveKey();
  await until(async () => (await bus.kv.fetch('lyrics/live')).text.startsWith('VERSE number 30'), { what: 'the text as it was' });

  // Unsaved text stays while another song is edited, and over a reload.
  await page.eval(`(() => { const a = ${area}; a.focus(); a.setSelectionRange(0, 0); })()`);
  await type('unsaved words\n\n');
  await menu(row('Chords'), 'Edit lyrics');
  await until(async () => (await editorTitle()) === 'Chords', { what: 'the other song' });
  assert.match(await text(), /\[C\]Ako \[G\]nebo/, 'Markdown keeps its chords');
  assert.match(await about(), /3 verses/);
  await page.reload();
  await menu(row('Long'), 'Edit lyrics');
  await until(async () => (await text())?.startsWith('unsaved words'), { what: 'the unsaved text again' });
  assert.ok(!(await fsp.readFile(path.join(songs, 'Long.txt'), 'utf8')).includes('unsaved'));

  // Changed elsewhere meanwhile: neither version is lost without a choice.
  const theirs = await bus.request('lyrics/@open', { path: 'Long.txt' });
  await bus.request('lyrics/@save', { path: 'Long.txt', text: `${theirs.text}\n\ntheirs`, base: theirs.base });
  await pageHas(`document.querySelector('.lyr-ed .sc-banner')?.textContent.includes('Someone else')`, 'the notice');
  await page.shot('song-editor-conflict');
  await page.eval(`${area}.focus()`);
  await saveKey();
  await until(async () => page.eval(`!${saveBtn}.disabled`), { what: 'the refused save' });
  assert.match(await fsp.readFile(path.join(songs, 'Long.txt'), 'utf8'), /theirs$/);
  const mine = await at(`[...document.querySelectorAll('.lyr-ed .sc-banner button')].find((b) => b.textContent.includes('Save mine'))`);
  await page.mouse('mousePressed', mine.x, mine.y);
  await until(async () => (await fsp.readFile(path.join(songs, 'Long.txt'), 'utf8')).startsWith('unsaved words'), { what: 'mine saved by holding' });
  await page.mouse('mouseReleased', mine.x, mine.y, { buttons: 0 });
  await pageHas(`!document.querySelector('.lyr-ed .sc-banner')`, 'the notice gone');

  // With nothing unsaved, a change made elsewhere is shown.
  const now = await bus.request('lyrics/@open', { path: 'Long.txt' });
  await bus.request('lyrics/@save', { path: 'Long.txt', text: 'short now', base: now.base });
  await until(async () => (await text()) === 'short now', { what: 'their text' });
  // The verse on air is gone from the song: its words stay on the screen, and no other verse is shown as on air.
  await pageHas(`document.querySelectorAll('.lyr-v .txt').length === 1`, 'the short song in the Song panel');
  assert.match((await bus.kv.fetch('lyrics/live')).text, /^VERSE number 30/);
  assert.equal(await page.eval(`document.querySelectorAll('.lyr-v.live').length`), 0);
  assert.equal(await page.eval(`document.querySelectorAll('.lyr-v.next').length`), 1);

  // The pencil in a song's row opens it without loading it; a song in another format is text here and keeps its file's.
  await press(`${row('Web')}.querySelector('.lyr-add[title^="Edit"]')`);
  await until(async () => (await editorTitle()) === 'Web', { what: 'the HTML song' });
  assert.equal(await text(), '[Chorus]\nsing\nit\n');
  assert.equal(await bus.kv.fetch('lyrics/song'), 'Long.txt', 'editing is not loading');
  await pageHas(`document.activeElement === ${area}`, 'the focus');
  await page.eval(`${area}.setSelectionRange(9, 13)`);
  await type('SING');
  await saveKey();
  await until(async () => (await fsp.readFile(path.join(songs, 'Web.txt'), 'utf8')) === '<h2>Chorus</h2>\n<p>SING<br>it</p>', { what: 'the HTML kept' });
  await pageHas(`${saveBtn}.disabled`, 'saved');
  assert.equal(await text(), '[Chorus]\nSING\nit\n');
  // The pencil beside the loaded song's title opens that one.
  await page.shot('song-buttons');
  await press(`document.querySelector('.lyr-head .lyr-edit:not([hidden])')`);
  await until(async () => (await editorTitle()) === 'Long', { what: 'the loaded song' });

  // The title is a field: Enter renames the song, and its unsaved text, what is loaded and the list follow.
  const songFile = (name) => fsp.readFile(path.join(songs, name), 'utf8').catch(() => null);
  const name = `document.querySelector('.lyr-ed-title')`;
  const rename = async (to, key) => {
    await press(name);
    await pageHas(`document.activeElement === ${name}`, 'the title field');
    await page.eval(`${name}.select()`);
    await type(to);
    if (key) await page.key(key);
  };
  await page.eval(`(() => { const a = ${area}; a.focus(); a.setSelectionRange(0, 0); })()`);
  await type('draft ');
  await rename('Short', 'Enter');
  await until(async () => (await songFile('Short.txt')) === 'short now' && (await songFile('Long.txt')) === null, { what: 'the file renamed' });
  await pageHas(row('Short'), 'the new name in the list');
  await until(async () => (await bus.kv.fetch('lyrics/song')) === 'Short.txt', { what: 'the loaded song renamed' });
  await new Promise((r) => setTimeout(r, 400)); // the song read again after the rename
  assert.deepEqual([await editorTitle(), await text(), await page.eval(`document.activeElement === ${area}`)], ['Short', 'draft short now', true]);
  assert.ok(!(await page.eval(`!!document.querySelector('.lyr-ed .sc-banner')`)), 'its own rename is no change by somebody else');
  await rename('Something', 'Escape');
  assert.equal(await editorTitle(), 'Short');
  await rename('Web', 'Enter');
  await pageHas(`document.querySelector('.toasts')?.textContent.includes('already there')`, 'a name that is taken');
  await until(async () => (await editorTitle()) === 'Short', { what: 'the name it has' });
  // Both changed, then saved: by the key from the title, or by the button.
  await rename('Shorter');
  await saveKey();
  await until(async () => (await songFile('Shorter.txt')) === 'draft short now', { what: 'the name and the text' });
  await pageHas(`${saveBtn}.disabled`, 'saved');
  await page.eval(`(() => { const a = ${area}; a.focus(); a.setSelectionRange(0, 0); })()`);
  await type('no ');
  await pageHas(`!${saveBtn}.disabled`, 'Save is on');
  await rename('Shortest');
  await press(saveBtn);
  await until(async () => (await songFile('Shortest.txt')) === 'no draft short now' && (await songFile('Shorter.txt')) === null, { what: 'saved with the button' });
  await pageHas(`${saveBtn}.disabled`, 'saved');

  // A new song: its title, the words, and a file only once it is saved.
  const plus = await at(`document.querySelector('.tb-btn[title="New song"]')`);
  await page.click(plus.x, plus.y);
  await pageHas(`document.querySelector('.sc-prompt:popover-open input')`, 'the title field');
  await type('Nová');
  await page.key('Enter');
  await until(async () => (await editorTitle()) === 'Nová', { what: 'the new song' });
  await pageHas(`document.activeElement === ${area}`, 'the focus');
  await rename('Novšia', 'Enter');
  await until(async () => (await about()).includes('Novšia.txt'), { what: 'the new song under another name' });
  assert.deepEqual([await songFile('Nová.txt'), await songFile('Novšia.txt')], [null, null]);
  await type('[Refrén]\nspievaj\n\n[]\nverš\n\n[Refrén]');
  await saveKey();
  await pageHas(row('Novšia'), 'the new song in the list');
  assert.match(await about(), /3 verses/);
  await page.shot('song-editor-new');
  assert.deepEqual(page.errors(), []);
});
