/**
 * Closing a pane removes it for every station: the toast's Undo puts it back where it was, also after the layout
 * changed or another layout was opened. One station in headless Chromium; what another station changes is written to
 * the shared record.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CHROME, cdp, freePort, startHub, until, wait } from './helpers/browser-harness.mjs';

const pane = (id, ...panels) => ({ type: 'pane', id, tabs: panels.map((panel, i) => ({ id: `${id}-t${i}`, panel, state: { channel: id } })), activePanel: `${id}-t0` });
const split = (id, direction, ratio, a, b) => ({ type: 'split', id, direction, ratio, a, b });
const tree = () => split('s1', 'horizontal', 0.3, pane('p1', 'shell/clock'), split('s2', 'vertical', 0.6, pane('p2', 'shell/commands', 'shell/channels'), pane('p3', 'shell/kv-browser')));

test('undo of a closed pane or tab: the shared layout, a changed one, another layout open', { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined }, async (t) => {
  const seed = { 'layout/one': { id: 'one', name: 'One', order: 0, tree: tree() }, 'layout/two': { id: 'two', name: 'Two', order: 1, tree: pane('q1', 'shell/clock') } };
  const hub = await startHub({ seed, env: { STUDIO_WATCH_MS: '0' } });
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-undo-chrome-'));
  const port = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  let page;
  t.after(async () => {
    page?.close();
    chrome.kill('SIGKILL');
    await wait(200);
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
    await hub.stop();
  });
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page target' });
  page = await cdp(target.webSocketDebuggerUrl, { width: 1200, height: 800 }).init();
  await page.addInitScript(`localStorage.setItem('studio.lang', 'en')`);
  await page.navigate(`http://127.0.0.1:${hub.port}/one`);

  const stored = (id) => page.eval(`import('/bus-client.js').then(({ bus }) => bus.kv.fetch('layout/${id}')).then((l) => l.tree)`);
  const shown = () => page.eval(`[...document.querySelectorAll('.pane')].map((p) => p.dataset.pane).sort().join(' ')`);
  const close = (id) =>
    page.eval(`(async () => {
      const el = document.querySelector('.pane[data-pane="${id}"]');
      el.dispatchEvent(new PointerEvent('pointerenter')); el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      const { run } = await import('@studio/commands');
      return run('shell.closePane');
    })()`);
  const undo = () => page.eval(`(() => { const b = [...document.querySelectorAll('.toast:not(.out) .toast-action')].at(-1); b.click(); return b.textContent; })()`);
  const same = async (id, want, what) => {
    await until(async () => JSON.stringify(await stored(id)) === JSON.stringify(want), { what }).catch(() => {});
    assert.deepEqual(await stored(id), want, what);
  };
  await until(async () => (await shown()) === 'p1 p2 p3', { what: 'the layout' });
  const before = await stored('one');

  await t.test('a right-click on a layout tab opens its menu, which outlives the release, and selects no text', async () => {
    await until(() => page.eval(`import('/bus-client.js').then(({ bus }) => bus.kv.fetch('config/shell/layouts')).then((l) => !!l?.seeded)`), { what: 'the factory tabs, which move this one' });
    await wait(1000); // …and settle
    const [x, y] = await page.eval(`(() => { const r = document.querySelector('.ltab[data-layout="two"] .ltab-name').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    const menu = () => page.eval(`document.querySelector('.picker:popover-open')?.querySelectorAll('.picker-item').length ?? 0`);
    await page.click(x, y, 'right');
    await wait(500);
    assert.ok((await menu()) >= 4, 'still open');
    // A headless browser neither dismisses on the release nor selects a word: check what stops a real one.
    assert.equal(await page.eval(`document.querySelector('.picker:popover-open').popover`), 'manual', 'the browser closes an auto popover on the release');
    assert.equal(await page.eval(`getSelection().toString()`), '');
    assert.equal(await page.eval(`getComputedStyle(document.querySelector('.ltab-name')).userSelect`), 'none');
    assert.equal(await page.eval(`location.pathname`), '/one', 'the tab is not switched to');
    await page.key('Escape');
    assert.equal(await menu(), 0);
  });

  await t.test('a closed pane comes back as it was, for every station', async () => {
    await close('p3');
    await until(async () => (await shown()) === 'p1 p2', { what: 'the pane gone' });
    await until(async () => !JSON.stringify(await stored('one')).includes('p3'), { what: 'the pane gone from the shared layout' });
    assert.match(await page.eval(`[...document.querySelectorAll('.toast-msg')].at(-1).textContent`), /^KV Browser closed for every station$/);
    assert.equal(await undo(), 'Undo');
    await same('one', before, 'the same tree: place, size and the panel’s own state');
    assert.equal(await shown(), 'p1 p2 p3');
  });

  await t.test('from another layout, into the one it was closed in, which changed meanwhile', async () => {
    await close('p2'); // two tabs
    await until(async () => (await shown()) === 'p1 p3', { what: 'the pane gone' });
    await until(async () => !JSON.stringify(await stored('one')).includes('"p2"'), { what: 'saved' });
    await page.eval(`import('/bus-client.js').then(async ({ bus }) => { const l = await bus.kv.fetch('layout/one'); l.tree.ratio = 0.5; await bus.kv.put('layout/one', { ...l, updated: Date.now() }); })`);
    await page.eval(`[...document.querySelectorAll('.ltab')].find((b) => b.textContent.trim() === 'Two').click()`);
    await until(async () => (await shown()) === 'q1', { what: 'the other layout' });
    await undo();
    const want = structuredClone(before);
    want.ratio = 0.5;
    await same('one', want, 'the pane is back and the other change is kept');
    assert.equal(await shown(), 'q1', 'the open layout is untouched');
  });

  await t.test('the tree operation', async () => {
    const op = (tr, closed) => page.eval(`import('@studio/layout-engine').then(({ reopen }) => reopen(${JSON.stringify(tr)}, ${JSON.stringify(closed)}))`);
    const p9 = pane('p9', 'shell/web');
    // The neighbour is gone: at the edge of the layout, nothing else moves.
    const lost = await op(tree(), { pane: p9, first: true, beside: 'gone', split: { id: 's9', direction: 'vertical', ratio: 0.2 } });
    assert.deepEqual(lost, split('s9', 'vertical', 0.2, p9, tree()));
    // One tab of several goes back to its place; without its pane it becomes a pane.
    const tab = p9.tabs[0];
    const back = await op(tree(), { pane: { ...p9, id: 'p2' }, tab, index: 1, first: false, beside: 'p3', split: { id: 's2', direction: 'vertical', ratio: 0.6 } });
    assert.deepEqual(back.b.a.tabs.map((x) => x.id), ['p2-t0', 'p9-t0', 'p2-t1']);
    assert.equal(back.b.a.activePanel, 'p9-t0');
    // The only pane of the layout.
    assert.deepEqual(await op({ type: 'pane', id: 'e', tabs: [{ id: 'et', panel: null }], activePanel: 'et' }, { pane: p9 }), p9);
  });
  assert.deepEqual(page.errors(), []);
});
