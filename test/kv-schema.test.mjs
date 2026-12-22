/**
 * Browser test of the schema-driven KV Browser: an extension's `properties` entry turns a record into a form
 * in the expanded row, edits go through revision-checked KV writes, and external writes update the form. A form in use
 * keeps its focus and typing while extensions start, stop or reload.
 *
 *   HUB_BIN=dist/studio-agent CHROME_BIN="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
 *     node --test test/kv-schema.test.mjs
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
  JSON.stringify({ id: 'forms', name: 'Forms', version: '1.0.0', properties: { 'config/forms': { type: 'object', properties: { name: { type: 'string', title: 'Name' }, ...properties } } } });

/** The extensions the test uses (copies, beside links to what they import) and `forms`, in the test's home. */
async function writeExtensions(home) {
  const dir = path.join(home, 'ext');
  for (const id of ['shell', 'media', 'ograf', 'lyrics']) await fsp.cp(path.join(ROOT, 'ext', id), path.join(dir, id), { recursive: true });
  for (const shared of ['public', 'sdk', 'package.json']) await fsp.symlink(path.join(ROOT, shared), path.join(home, shared));
  await fsp.mkdir(path.join(dir, 'forms'));
  await fsp.writeFile(path.join(dir, 'forms', 'manifest.json'), formsManifest());
}

test(
  'KV Browser: an extension schema renders an editable form with revision-checked writes',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const hub = await startHub({
      seed: {
        'layout/kv-test': {
          id: 'kv-test',
          name: 'KV test',
          order: 9,
          tree: { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: 'shell/kv-browser' }], activePanel: 't1' },
        },
        'channel/media/program': { name: 'Program', kind: 'any' },
        'config/forms': { name: 'Main' },
      },
      prefix: 'studio-kv-',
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
    await page.navigate(`http://127.0.0.1:${hub.port}/kv-test`);

    const rowExpr = `[...document.querySelectorAll('.sc-tbl-row')].find((r) => r.textContent.includes('channel/media/program'))`;
    await until(() => page.eval(`!!${rowExpr}`), { what: 'the KV row' });
    await page.eval(`(() => { const r = ${rowExpr}; r.scrollIntoView({ block: 'center' }); (r.querySelector('.kv-val') ?? r.querySelectorAll('.sc-cell')[2]).click(); })()`);
    try {
      await until(() => page.eval(`document.querySelectorAll('.bi-kv-detail .sc-field').length >= 2`), { what: 'the generated form' });
    } catch (err) {
      const diag = await page.eval(`JSON.stringify({
        rows: [...document.querySelectorAll('.sc-tbl-row')].map((r) => r.textContent.slice(0, 90)),
        detail: document.querySelector('.sc-tbl-detail')?.innerHTML.slice(0, 2500) ?? null,
        biDetail: document.querySelectorAll('.bi-kv-detail').length,
        fields: document.querySelectorAll('.bi-kv-detail .sc-field').length,
        expandable: document.querySelectorAll('.sc-expandable').length,
      })`);
      throw new Error(`${err.message}\n${diag}\nconsole errors: ${JSON.stringify(page.errors()).slice(0, 3000)}`);
    }

    // The instance schema's labels and the record's values are rendered.
    const labels = await page.eval(`[...document.querySelectorAll('.bi-kv-detail .sc-field-label')].map((e) => e.textContent.trim())`);
    assert.ok(labels.includes('Name') && labels.includes('Kind'), JSON.stringify(labels));
    assert.equal(await page.eval(`[...document.querySelectorAll('.bi-kv-detail select')].map((s) => s.value).join(',')`), 'any');
    await page.shot('kv-01-form');

    // A form edit writes the merged instance record; the media backend keeps it.
    await page.eval(`(() => { const i = [...document.querySelectorAll('.bi-kv-detail input')].find((i) => i.value === 'Program'); i.focus(); i.value = 'Program HD'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch('channel/media/program'))?.name === 'Program HD', { what: 'the KV write' });
    await wait(300);
    assert.equal(await page.eval(`document.activeElement?.value`), 'Program HD', 'the echo does not move focus or overwrite the typing');

    // Another extension stopping (or a backend that starts late) leaves the form in use alone.
    await page.eval(`(async () => {
      window.extChanges = [];
      (await import('@studio/extensions')).onExtensionsChange((id, change) => extChanges.push({ id, ...change }));
    })()`);
    const untouched = async (value, after) => {
      await wait(300); // the table paints at most every 250 ms
      const state = await page.eval(`({ focused: document.activeElement === typing, connected: typing.isConnected, value: typing.value })`);
      assert.deepEqual(state, { focused: true, connected: true, value }, `the form keeps focus and typing after ${after}`);
    };
    await page.eval(`window.typing = [...document.querySelectorAll('.bi-kv-detail input')].find((i) => i.value === 'Program HD')`);
    await bus.kv.put('config/ext/lyrics', { enabled: false });
    await until(() => page.eval(`extChanges.some((c) => c.id === 'lyrics' && c.state)`), { what: 'the state change of lyrics' });
    await untouched('Program HD', "another extension's state change");

    // An external write appears in the open form (focus is elsewhere).
    await page.eval(`document.activeElement?.blur()`);
    await bus.kv.put('channel/media/program', { name: 'External', kind: 'video' });
    await until(() => page.eval(`[...document.querySelectorAll('.bi-kv-detail input')].some((i) => i.value === 'External')`), { what: 'the external value in the form' });

    // JSON mode shows the same record; Form mode comes back.
    await page.eval(`[...document.querySelectorAll('.bi-kv-mode')].find((b) => b.textContent === 'JSON').click()`);
    await until(() => page.eval(`document.querySelector('.bi-kv-json')?.textContent.includes('External')`), { what: 'the JSON view' });
    await page.eval(`[...document.querySelectorAll('.bi-kv-mode')].find((b) => b.textContent === 'Form').click()`);
    await until(() => page.eval(`document.querySelectorAll('.bi-kv-detail .sc-field').length >= 2`), { what: 'the form view again' });

    // The OGraf renderer instance (numeric fields, defaults) renders from the same schema machinery.
    const renderers = `[...document.querySelectorAll('.sc-tbl-row')].find((r) => r.textContent.includes('channel/ograf/main'))`;
    await until(() => page.eval(`!!${renderers}`), { what: 'the renderers row' });
    await page.eval(`(() => { const r = ${renderers}; r.scrollIntoView({ block: 'center' }); (r.querySelector('.kv-val') ?? r.querySelectorAll('.sc-cell')[2]).click(); })()`);
    await until(() => page.eval(`document.querySelectorAll('.bi-kv-detail input[type=number]').length >= 3`), { what: 'the numeric schema form' });
    assert.equal(await page.eval(`[...document.querySelectorAll('.bi-kv-detail input[type=number]')].some((i) => i.value === '1920')`), true);

    // The form's own extension reloads while the operator types: the same schema changes nothing, a changed one shows
    // once the focus leaves the form, with what was typed.
    const forms = `[...document.querySelectorAll('.sc-tbl-row')].find((r) => r.querySelector('.kv-key')?.textContent === 'config/forms')`;
    await until(() => page.eval(`!!${forms}`), { what: 'the forms row' });
    await page.eval(`(() => { const r = ${forms}; r.scrollIntoView({ block: 'center' }); r.querySelector('.kv-val').click(); })()`);
    await until(() => page.eval(`!!(window.typing = [...document.querySelectorAll('.bi-kv-detail input')].find((i) => i.value === 'Main'))`), { what: 'the forms form' });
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
    const noteShown = `[...document.querySelectorAll('.bi-kv-detail .sc-field-label')].some((e) => e.textContent.trim() === 'Test note')`;
    assert.equal(await page.eval(noteShown), false, 'the changed schema waits for the operator');
    await page.eval(`typing.blur()`);
    await until(() => page.eval(noteShown), { what: 'the changed schema in the form' });
    assert.equal(await page.eval(`[...document.querySelectorAll('.bi-kv-detail input')].some((i) => i.value === 'Main HD')`), true, 'the new form shows the typed value');

    assert.deepEqual(page.errors(), []);
    page.close();
  },
);
