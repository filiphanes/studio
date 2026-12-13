/**
 * Browser test of the schema-driven KV Browser: an extension's `properties` entry turns a record into a form
 * in the expanded row, edits go through revision-checked KV writes, and external writes update the form.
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
import { CHROME, cdp, freePort, startHub, until, wait } from './helpers/browser-harness.mjs';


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
      },
      prefix: 'studio-kv-',
      setup: (home) => fsp.mkdir(path.join(home, 'files', 'ograf'), { recursive: true }),
      env: (home) => ({ LYRICS_ROOT: path.join(home, 'lenverse'), BIBLE_ROOT: path.join(home, 'bible') }),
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

    assert.deepEqual(page.errors(), []);
    page.close();
  },
);
