/**
 * Browser test of the Tree panel with the Inspector beside it: the state unfolds down to one field, and what is picked is
 * edited as a form of its declared schema or as raw JSON or bytes. A form in use keeps its focus and typing while
 * extensions start, stop or reload.
 *
 *   HUB_BIN=dist/studio-agent CHROME_BIN="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
 *     node --test test/tree.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '../public/bus-client.js';
import { CHROME, cdp, freePort, ROOT, startHub, until, wait } from './helpers/browser-harness.mjs';

/** The manifest of `forms`, an extension of this test's own (UI only) that it edits and reloads. */
const formsManifest = (properties = {}) =>
  JSON.stringify({ id: 'forms', name: 'Forms', version: '1.0.0', properties: {
    'config/forms': { type: 'object', properties: { name: { type: 'string', title: 'Name' }, ...properties } },
    'forms/live': { type: 'object', readOnly: true, properties: { title: { type: 'string', title: 'Title' }, level: { type: 'number', title: 'Level', minimum: 0, maximum: 1 }, on: { type: 'boolean', title: 'On' }, list: { type: 'array', title: 'List', items: { type: 'string' } } } },
    'forms/loose': { type: 'object', readOnly: true },
    'forms/map': { type: 'object', readOnly: true, properties: { error: { type: 'string', title: 'Error', 'x-ui': { whenSet: true } } }, additionalProperties: { type: 'object', properties: { gain: { type: ['number', 'string'], title: 'Gain' } } } },
  } });

/** The extensions the test uses (copies, beside links to what they import) and `forms`, in the test's home. */
async function writeExtensions(home) {
  const dir = path.join(home, 'ext');
  for (const id of ['shell', 'media', 'ograf', 'lyrics']) await fsp.cp(path.join(ROOT, 'ext', id), path.join(dir, id), { recursive: true });
  for (const shared of ['public', 'sdk', 'package.json']) await fsp.symlink(path.join(ROOT, shared), path.join(home, shared));
  await fsp.mkdir(path.join(dir, 'forms'));
  await fsp.writeFile(path.join(dir, 'forms', 'manifest.json'), formsManifest());
}

test(
  'Tree: the state unfolds, and the Inspector edits what is picked as a form, JSON or bytes',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const hub = await startHub({
      seed: {
        'layout/tree-test': {
          id: 'tree-test',
          name: 'Tree test',
          order: 9,
          tree: {
            type: 'split',
            id: 's1',
            direction: 'horizontal',
            ratio: 0.5,
            a: { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: 'shell/tree' }], activePanel: 't1' },
            b: { type: 'pane', id: 'p2', tabs: [{ id: 't2', panel: 'shell/inspector' }], activePanel: 't2' },
          },
        },
        'channel/media/program': { name: 'Program', kind: 'any' },
        'config/forms': { name: 'Main' },
        'config/plain': { nested: { list: [1, 2] } },
      },
      prefix: 'studio-tree-',
      setup: async (home) => {
        await fsp.mkdir(path.join(home, 'files', 'ograf'), { recursive: true });
        await writeExtensions(home);
      },
      env: (home) => ({ STUDIO_EXT_DIR: path.join(home, 'ext') }),
    });
    const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
    const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
    const DEBUG_PORT = await freePort();
    const chrome = spawn(CHROME, [
      '--headless=new',
      '--remote-debugging-port=' + DEBUG_PORT,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--user-data-dir=' + profile,
      'about:blank',
    ]);
    chrome.stderr.on('data', () => {});
    t.after(async () => {
      chrome.kill('SIGKILL');
      bus.close();
      await wait(200);
      await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
      await hub.stop();
    });

    await until(() => bus.status === 'online', { what: 'bus' });
    const target = await until(
      async () => {
        const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
        return targets.find((x) => x.type === 'page');
      },
      { what: 'CDP page target' },
    );
    const page = await cdp(target.webSocketDebuggerUrl).init();
    await page.send('Emulation.setFocusEmulationEnabled', { enabled: true }); // a page without focus gets no focus events
    await page.navigate(`http://127.0.0.1:${hub.port}/`);
    await until(() => page.eval(`document.readyState === 'complete'`), { what: 'the first page load' });
    await page.eval(`localStorage.setItem('studio.lang', 'en')`);
    await page.navigate(`http://127.0.0.1:${hub.port}/tree-test`);

    const row = (title) => `[...document.querySelectorAll('.tree-row')].find((r) => r.title === ${JSON.stringify(title)})`;
    const there = (title) => until(() => page.eval(`!!${row(title)}`), { what: `the row ${title}` });
    const unfold = async (...titles) => {
      for (const title of titles) {
        await there(title);
        await page.eval(`${row(title)}.querySelector('.tree-fold').click()`);
      }
    };
    const pick = async (title) => {
      await there(title);
      await page.eval(`${row(title)}.click()`);
      await until(() => page.eval(`${row(title)}.getAttribute('aria-selected') === 'true'`), { what: `${title} picked` });
    };
    const inputWith = (value) => `[...document.querySelectorAll('.sc-inspector input')].find((i) => i.value === ${JSON.stringify(value)})`;
    const raw = (prop = 'value') => page.eval(`document.querySelector('.value-raw')?.${prop}`);
    const type = (text) => page.eval(`(() => { const x = document.querySelector('.value-raw'); x.focus(); x.value = ${JSON.stringify(text)}; x.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    const json = () => page.eval(`[...document.querySelectorAll('.pane[data-pane="p2"] .tb-btn')].find((b) => b.textContent === 'JSON').click()`);

    // Nothing below a domain is there until it is unfolded.
    await there('channel');
    assert.equal(await page.eval(`document.querySelectorAll('.tree-row[aria-level="2"]').length`), 0);
    await unfold('channel', 'channel/media');
    await there('channel/media/program');
    await until(() => page.eval(`${row('channel/media/program')}.querySelector('.tree-value').textContent.includes('Program')`), { what: 'the preview' });
    await pick('channel/media/program');
    await until(() => page.eval(`document.querySelectorAll('.sc-inspector .sc-field').length >= 2`), { what: 'the generated form' });

    // The schema's labels and the record's values are rendered.
    const labels = await page.eval(`[...document.querySelectorAll('.sc-inspector .sc-field-label')].map((e) => e.textContent.trim())`);
    assert.ok(labels.includes('Name') && labels.includes('Kind'), JSON.stringify(labels));
    assert.equal(await page.eval(`[...document.querySelectorAll('.sc-inspector select')].map((s) => s.value).join(',')`), 'any');
    await page.shot('tree-01-form');

    // A form edit writes the merged record; the media backend keeps it.
    await page.eval(`(() => { const i = ${inputWith('Program')}; i.focus(); i.value = 'Program HD'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch('channel/media/program'))?.name === 'Program HD', { what: 'the KV write' }).catch(async (err) => {
      const seen = await page.eval(`({ inputs: [...document.querySelectorAll('.sc-inspector input')].map((i) => i.value), toasts: [...document.querySelectorAll('[class*="toast"]')].map((x) => x.textContent) })`);
      throw new Error(`${err.message}: ${JSON.stringify({ ...seen, record: await bus.kv.fetch('channel/media/program') })}`);
    });
    await wait(300);
    assert.equal(await page.eval(`document.activeElement?.value`), 'Program HD', 'the echo does not move focus or overwrite the typing');

    // Another extension stopping (or a backend that starts late) leaves the form in use alone.
    await page.eval(`(async () => {
      window.extChanges = [];
      (await import('@studio/extensions')).onExtensionsChange((id, change) => extChanges.push({ id, ...change }));
    })()`);
    const untouched = async (value, after) => {
      await wait(300);
      const state = await page.eval(`({ focused: document.activeElement === typing, connected: typing.isConnected, value: typing.value })`);
      assert.deepEqual(state, { focused: true, connected: true, value }, `the form keeps focus and typing after ${after}`);
    };
    await page.eval(`(window.typing = ${inputWith('Program HD')}, 0)`);
    await bus.kv.put('config/ext/lyrics', { enabled: false });
    await until(() => page.eval(`extChanges.some((c) => c.id === 'lyrics' && c.state)`), { what: 'the state change of lyrics' });
    await untouched('Program HD', "another extension's state change");

    // A write from elsewhere shows in the form and in the tree.
    await page.eval(`document.activeElement?.blur()`);
    await unfold('channel/media/program');
    await bus.kv.put('channel/media/program', { name: 'External', kind: 'video' });
    await until(() => page.eval(`!!${inputWith('External')}`), { what: 'the external value in the form' });
    await until(() => page.eval(`${row('channel/media/program#name')}.querySelector('.tree-value').textContent === '"External"'`), { what: 'the external value in the tree' });

    // The same record as raw JSON; what cannot be read is not written; and the form again.
    await json();
    await until(async () => (await raw())?.includes('External'), { what: 'the JSON text' });
    await page.shot('tree-02-json');
    await type('{ "name": ');
    assert.match(await page.eval(`document.querySelector('.value-raw + .sf-err').textContent`), /^Invalid JSON/);
    assert.equal((await bus.kv.fetch('channel/media/program')).name, 'External');
    await type('{ "name": "Raw", "kind": "video" }');
    await until(async () => (await bus.kv.fetch('channel/media/program'))?.name === 'Raw', { what: 'the raw write' });

    // The next value picked is a form again, also when it is one that only its owner writes: shown, not edited.
    await bus.kv.write('forms/live', { title: 'Now', level: 0.5, on: true, list: ['a', 'b'] });
    await bus.kv.write('forms/loose', { any: 1 });
    await bus.kv.write('forms/map', {});
    await unfold('forms');
    await pick('forms/live');
    await until(() => page.eval(`document.querySelectorAll('.sc-inspector .sc-field').length === 4 && !!${inputWith('Now')}`), { what: 'the form of a read-only record' });
    await page.shot('tree-05-read-only');
    assert.equal(await page.eval(`[...document.querySelectorAll('.sc-inspector :is(input, textarea, select)')].every((i) => i.disabled || i.readOnly)`), true);
    assert.equal(await page.eval(`[...document.querySelectorAll('.sc-inspector .sf-add')].some((b) => b.checkVisibility())`), false, 'nothing can be added to its list');
    await json();
    await until(async () => (await raw('readOnly')) === true, { what: 'its JSON, to read' });
    // One whose schema names no fields has no form that could show it.
    await pick('forms/loose');
    await until(async () => (await raw('readOnly')) === true, { what: 'the JSON of a record without declared fields' });
    assert.equal(await page.eval(`[...document.querySelectorAll('.pane[data-pane="p2"] .tb-btn')].find((b) => b.textContent === 'JSON').hidden`), true);

    // A map draws an entry for each name it holds, and a `whenSet` field only while it is there; both follow the value.
    const headings = () => page.eval(`[...document.querySelectorAll('.sc-inspector .sf-group-h')].map((h) => h.textContent).join()`);
    const fields = () => page.eval(`document.querySelectorAll('.sc-inspector .sc-field').length`);
    await bus.kv.write('forms/map', { left: { gain: 1 }, right: { gain: 2 } });
    await pick('forms/map');
    await until(async () => (await headings()) === 'left,right' && (await fields()) === 2, { what: 'the entries of a map' });
    await bus.kv.write('forms/map', { right: { gain: 3 }, sub: { gain: 'off' }, error: 'Lost' });
    await until(async () => (await headings()) === 'right,sub' && (await fields()) === 3 && (await page.eval(`!!${inputWith('Lost')}`)), { what: 'the entries it has now' });
    await bus.kv.write('forms/map', { right: { gain: 3 } });
    await until(async () => (await headings()) === 'right' && (await fields()) === 1, { what: 'the field without a value gone' });

    // One field of it: the control of its own schema, and only that field is written.
    await pick('channel/media/program#name');
    await until(() => page.eval(`document.querySelectorAll('.sc-inspector .sc-field').length === 1 && !!${inputWith('Raw')}`), { what: 'the form of the field' });
    await page.eval(`(() => { const i = ${inputWith('Raw')}; i.value = 'Field'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch('channel/media/program'))?.name === 'Field', { what: 'the write of the field' });
    assert.equal((await bus.kv.fetch('channel/media/program')).kind, 'video');

    // Without a schema there is only the text, also of a place deep inside.
    await unfold('config', 'config/plain', 'config/plain#nested');
    await pick('config/plain#nested.list');
    await until(async () => (await raw()) === '[\n  1,\n  2\n]', { what: 'the JSON of the list' });
    await type('[3]');
    await until(async () => JSON.stringify(await bus.kv.fetch('config/plain')) === '{"nested":{"list":[3]}}', { what: 'the write inside the record' });

    // Raw bytes are hex, and stay bytes.
    await bus.kv.put('config/blob', Uint8Array.of(1, 2, 254));
    await pick('config/blob');
    await until(async () => (await raw()) === '01 02 fe', { what: 'the bytes' });
    await page.shot('tree-03-bytes');
    await type('01 0');
    assert.match(await page.eval(`document.querySelector('.value-raw + .sf-err').textContent`), /hex/);
    await type('ff 00');
    await until(async () => Buffer.from((await bus.kv.fetch('config/blob')) ?? []).toString('hex') === 'ff00', { what: 'the written bytes' });
    assert.ok((await bus.kv.fetch('config/blob')) instanceof Uint8Array);

    // What only its owner writes can be read, not typed over.
    await unfold('ext', 'ext/media');
    const status = await page.eval(`[...document.querySelectorAll('.tree-row')].find((r) => r.title.startsWith('ext/media/')).title`);
    await pick(status);
    await until(async () => (await raw())?.includes('"status"'), { what: 'the status record' });

    // The form's own extension reloads while the operator types: the same schema changes nothing, a changed one shows
    // once the focus leaves the form, with what was typed.
    await pick('config/forms');
    await until(() => page.eval(`!!(window.typing = ${inputWith('Main')})`), { what: 'the forms form' });
    await page.eval(`(() => { typing.focus(); typing.value = 'Main HD'; typing.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch('config/forms'))?.name === 'Main HD', { what: 'the write of the forms record' });
    const reload = async (file, text, what) => {
      const count = () => page.eval(`extChanges.filter((c) => c.id === 'forms' && c.manifest).length`);
      const before = await count();
      await fsp.writeFile(path.join(hub.home, 'ext', 'forms', file), text);
      await bus.request('hub/ext/reload', 'forms');
      await until(async () => (await count()) > before, { what });
    };
    await reload('notes.txt', 'a new hash, the same manifest', 'the same manifest again');
    await untouched('Main HD', 'its own manifest arrived again');
    await reload('manifest.json', formsManifest({ note: { type: 'string', title: 'Test note' } }), 'the changed manifest');
    await untouched('Main HD', 'its schema changed');
    const noteShown = `[...document.querySelectorAll('.sc-inspector .sc-field-label')].some((e) => e.textContent.trim() === 'Test note')`;
    assert.equal(await page.eval(noteShown), false, 'the changed schema waits for the operator');
    await page.eval(`typing.blur()`);
    await until(() => page.eval(noteShown), { what: 'the changed schema in the form' });
    assert.equal(await page.eval(`!!${inputWith('Main HD')}`), true, 'the new form shows the typed value');

    // By keyboard: one row is in the tab order, the arrows move and fold, Enter picks.
    const press = (key) => page.eval(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }))`);
    const focused = () => page.eval(`document.activeElement.title`);
    assert.equal(await page.eval(`document.querySelectorAll('.tree-row[tabindex="0"]').length`), 1);
    await page.eval(`document.querySelector('.tree-row[tabindex="0"]').focus()`);
    assert.equal(await focused(), 'config/forms');
    await press('ArrowRight');
    await press('ArrowRight');
    assert.equal(await focused(), 'config/forms#name');
    await press('Enter');
    await until(() => page.eval(`${row('config/forms#name')}.classList.contains('is-sel')`), { what: 'the field picked by Enter' });
    await press('ArrowLeft');
    await press('ArrowLeft');
    assert.equal(await page.eval(`document.activeElement.getAttribute('aria-expanded')`), 'false');
    await press('End');
    await press('Home');
    assert.equal(await focused(), await page.eval(`document.querySelector('.tree-row').title`));

    // A reload finds the picked field again, unfolded.
    await page.eval(`(window.old = true, 0)`);
    await page.reload();
    await until(() => page.eval(`!window.old && ${row('config/forms#name')}?.classList.contains('is-sel') && !!${inputWith('Main HD')}`), { what: 'the picked field after a reload' });

    // The filter reads every domain and unfolds down to what it finds.
    await page.eval(`(() => { const i = document.querySelector('.pane[data-pane="p1"] .sc-input'); i.value = 'media/prog'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await there('channel/media/program');
    await until(() => page.eval(`!${row('config')}`), { what: 'the other keys gone' });

    // A key is deleted from its menu, by a hold.
    await bus.kv.delete('config/blob');
    await page.eval(`(() => { const i = document.querySelector('.pane[data-pane="p1"] .sc-input'); i.value = 'config/plain'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await there('config/plain');
    const [x, y] = await page.eval(`(() => { const r = ${row('config/plain')}.getBoundingClientRect(); return [r.x + 60, r.y + r.height / 2]; })()`);
    await page.click(x, y, 'right');
    await until(() => page.eval(`!!document.querySelector('.picker:popover-open .picker-item')`), { what: 'the menu' });
    await wait(300);
    await page.shot('tree-04-menu');
    assert.equal(await page.eval(`${row('config/plain')}.getAttribute('aria-expanded')`), 'false', 'the menu of a row is not its fold');
    const [dx, dy] = await page.eval(`(() => { const r = [...document.querySelectorAll('.picker:popover-open .picker-item')].at(-1).getBoundingClientRect(); return [r.x + 20, r.y + r.height / 2]; })()`);
    await page.mouse('mousePressed', dx, dy);
    await wait(900);
    await page.mouse('mouseReleased', dx, dy, { buttons: 0 });
    await until(async () => (await bus.kv.fetch('config/plain')) === undefined, { what: 'the key deleted' });
    await until(() => page.eval(`!${row('config/plain')}`), { what: 'its row gone' });

    assert.deepEqual(page.errors(), []);
    page.close();
  },
);
