/**
 * Browser-level test of the shared data table (public/table.js): resizing, drag reordering, header
 * titles instead of ellipsis, and the setup saved in the workspace layout's tab state.
 *
 *   HUB_BIN=dist/studio-agent CHROME_BIN="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
 *     node --test test/table-panels.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '../public/bus-client.js';
import { cdp, diagnose, freePort, until, wait } from './helpers/browser-harness.mjs';
import { writeState } from './helpers/state.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));
const CHROME =
  process.env.CHROME_BIN ??
  ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => fs.existsSync(p)) ??
  null;




test('data table: resize, reorder, sort and remember the setup in the layout', { timeout: 90_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-table-'));
  const layoutId = 'table-test';
  await writeState(home, {
    [`layout/${layoutId}`]: {
      id: layoutId,
      name: 'Table test',
      order: 9,
      tree: {
        type: 'pane',
        id: 'p1',
        tabs: [{ id: 't1', panel: 'shell/commands' }],
        activePanel: 't1',
      },
    },
  });
  const PORT = await freePort();
  const WS_PORT = await freePort();
  const hubEnv = { ...process.env, PORT: String(PORT), ZENOH_PORT: '0', ZENOH_WS_PORT: String(WS_PORT), ZENOH_REST_PORT: '0', ZENOH_SCOUTING: '0', STUDIO_MDNS: '0', STUDIO_ROOT: ROOT, STUDIO_HOME: home, STUDIO_WATCH_MS: '0' };
  let hub = spawn(BIN, [], { env: hubEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  hub.stdout.on('data', (d) => (log += d));
  hub.stderr.on('data', (d) => (log += d));
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
  const DEBUG_PORT = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', `--user-data-dir=${profile}`, 'about:blank']);
  chrome.stderr.on('data', () => {});
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${PORT}` });
  t.after(async () => {
    chrome.kill('SIGKILL');
    bus.close();
    hub.kill('SIGINT');
    await Promise.race([once(hub, 'exit'), wait(10_000)]);
    if (hub.exitCode == null) hub.kill('SIGKILL');
    await wait(200);
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {});
  });
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/info`)).ok, { what: `hub HTTP\n${log}` });
  bus.connect();
  await until(() => bus.status === 'online', { what: 'bus' });

  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page' });
  const page = await cdp(target.webSocketDebuggerUrl).init();
  t.after(() => page.close());
  await page.navigate(`http://127.0.0.1:${PORT}/${layoutId}`);
  await until(() => page.eval(`document.querySelectorAll('.sc-tbl-th').length > 1`), { what: `the commands table\n${log}` });
  await until(() => page.eval(`(async () => (await import('/bus-client.js')).bus.status === 'online')()`), { what: 'page bus online' });

  const labels = () => page.eval(`[...document.querySelectorAll('.sc-tbl-th .sc-tbl-label')].map((el) => el.textContent)`);
  const widths = () => page.eval(`[...document.querySelectorAll('.sc-tbl-th')].map((el) => Math.round(el.getBoundingClientRect().width))`);
  const widthByLabel = () =>
    page.eval(`Object.fromEntries([...document.querySelectorAll('.sc-tbl-th')].map((th) => [th.querySelector('.sc-tbl-label').textContent, Math.round(th.getBoundingClientRect().width)]))`);
  const initialLabels = await labels();
  assert.ok(initialLabels.length >= 3, `the table has headers: ${initialLabels.join(' | ')}`);
  assert.equal(await page.eval(`getComputedStyle(document.querySelector('.sc-tbl-label')).textOverflow`), 'clip', 'header labels do not ellipsize');
  assert.ok(await page.eval(`[...document.querySelectorAll('.sc-tbl-th .sc-tbl-label')].every((el) => el.title === el.textContent)`), 'every header has its full name in title');
  assert.ok(await page.eval(`document.querySelectorAll('.sc-tbl-resizer').length > 0`), 'headers have resize handles');
  assert.equal(await page.eval(`document.querySelectorAll('.sc-tbl-sort .sc-caret').length`), 1, 'only the sorted column shows a sort icon');
  assert.ok(await page.eval(`!!document.querySelector('.sc-tbl-th[aria-sort="ascending"] .sc-caret')`), 'the sorted header shows its sort icon');

  // Resize the second column 48px wider with a real browser drag.
  const before = await widths();
  const resizedLabel = initialLabels[1];
  const grip = await page.eval(`(() => {
    const th = document.querySelectorAll('.sc-tbl-th')[1];
    const r = th.querySelector('.sc-tbl-resizer').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await page.mouse('mousePressed', grip.x, grip.y);
  await page.mouse('mouseMoved', grip.x + 24, grip.y);
  await page.mouse('mouseMoved', grip.x + 48, grip.y);
  await page.mouse('mouseReleased', grip.x + 48, grip.y, { buttons: 0 });
  await until(async () => (await widths())[1] >= before[1] + 40, { what: 'the resized column' });
  const afterResize = await widthByLabel();

  // Saving happens on pointerup: the tab state carries the width under the store.
  const savedSetup = () => bus.kv.fetch(`layout/${layoutId}`).then((v) => v?.tree?.tabs?.[0]?.state?.commandCols ?? null);
  const resized = await until(async () => {
    const setup = await savedSetup();
    return setup?.widths && Object.keys(setup.widths).length ? setup : null;
  }, { what: 'the saved column width' });
  const resizedId = Object.keys(resized.widths)[0];
  assert.ok(Math.abs(resized.widths[resizedId] - afterResize[resizedLabel]) <= 1, `the saved width matches the header: ${resized.widths[resizedId]} vs ${afterResize[resizedLabel]}`);
  assert.deepEqual(resized.hidden, ['id'], 'the hidden columns are part of the saved setup');

  // Reorder: drag the first column name onto the third header, to its right half (drop after it).
  const reordered = await page.eval(`(() => {
    const labels = [...document.querySelectorAll('.sc-tbl-label')];
    const from = labels[0];
    const target = labels[2].closest('.sc-tbl-th');
    const data = new DataTransfer();
    from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: data }));
    const r = target.getBoundingClientRect();
    const at = { clientX: r.left + r.width * 0.75, clientY: r.top + r.height / 2 };
    target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: data, ...at }));
    target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data, ...at }));
    from.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: data }));
    return true;
  })()`);
  assert.equal(reordered, true);
  await until(async () => JSON.stringify(await labels()) !== JSON.stringify(initialLabels), { what: 'the reordered headers' });
  const order = await labels();
  const moved = await until(async () => {
    const setup = await savedSetup();
    return setup?.order?.[0] === resizedId ? setup : null;
  }, { what: 'the saved column order' });
  assert.equal(moved.order[0], resizedId, `the dragged-to-front column is first: ${moved.order.join(', ')}`);
  assert.notDeepEqual(order, initialLabels);

  // Click the first sortable header once: the sort direction is saved too.
  // A click within 250 ms of a column drag is taken as the drag's own and ignored (table.js cycleSort). The order
  // is saved 250 ms after the drop, so clicking as soon as it is seen can land on that edge: wait it out.
  await wait(300);
  await page.eval(`document.querySelector('.sc-tbl-sort').click()`);
  const withSort = await until(async () => {
    const setup = await savedSetup();
    return setup?.sort?.dir === -1 ? setup : null;
  }, { what: 'the saved sort direction' }).catch(async (err) => {
    const headers = await page.eval(`[...document.querySelectorAll('.sc-tbl-th')].map((th) => [th.querySelector('.sc-tbl-label')?.textContent, th.getAttribute('aria-sort')])`).catch(() => null);
    await diagnose(page, { what: 'the saved sort direction', saved: await savedSetup().catch((e) => e.message), headers, nodeClockOffsetMs: Math.round(bus.serverOffset ?? 0), log });
    throw err;
  });
  assert.ok(withSort.sort.column, 'the sort column is saved');
  const sortedLabel = await page.eval(`document.querySelector('.sc-tbl-th[aria-sort="descending"] .sc-tbl-label')?.textContent ?? null`);
  assert.ok(sortedLabel != null, 'the sorted header is marked');

  // A reload restores the order, widths and sort from the layout.
  await page.reload();
  await until(() => page.eval(`document.querySelectorAll('.sc-tbl-th').length > 1`), { what: 'the table after reload' });
  // The table can render before the layout's saved setup reaches it: wait for the restored order.
  await until(async () => JSON.stringify(await labels()) === JSON.stringify(order), { what: 'the restored header order' }).catch(() => {});
  assert.deepEqual(await labels(), order, 'the header order is restored');
  const restored = await widthByLabel();
  assert.ok(Math.abs(restored[resizedLabel] - afterResize[resizedLabel]) <= 1, `the width is restored: ${restored[resizedLabel]} vs ${afterResize[resizedLabel]}`);
  assert.equal(
    await page.eval(`[...document.querySelectorAll('.sc-tbl-th')].find((th) => th.getAttribute('aria-sort') === 'ascending' || th.getAttribute('aria-sort') === 'descending')?.querySelector('.sc-tbl-label')?.textContent ?? null`),
    sortedLabel,
    'the sort is restored',
  );

  // Double-clicking a resize handle fits the column to its cells, whatever its header needs.
  await page.eval(`(() => {
    const th = [...document.querySelectorAll('.sc-tbl-th')].find((el) => el.querySelector('.sc-tbl-label')?.textContent === ${JSON.stringify(resizedLabel)});
    th.querySelector('.sc-tbl-resizer').dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  })()`);
  const fitted = await until(async () => {
    const width = (await widthByLabel())[resizedLabel];
    return Math.abs(width - restored[resizedLabel]) > 1 ? width : null;
  }, { timeout: 3000, what: 'the column fitted to its content' });
  assert.ok(fitted >= 24, `never narrower than a column can be: ${fitted}`);
  const cropped = await page.eval(`(() => {
    const ths = [...document.querySelectorAll('.sc-tbl-th')];
    const i = ths.findIndex((el) => el.querySelector('.sc-tbl-label')?.textContent === ${JSON.stringify(resizedLabel)});
    return [...document.querySelectorAll('.sc-tbl-body > .sc-tbl-row')].filter((r) => { const m = r.children[i].querySelector('.sc-cell-main'); return m.scrollWidth > m.clientWidth + 1; }).length;
  })()`);
  assert.equal(cropped, 0, 'every cell of the column shows all of its text');

  // Dragging goes on below the header's own width.
  const edge = await page.eval(`(() => {
    const th = [...document.querySelectorAll('.sc-tbl-th')].find((el) => el.querySelector('.sc-tbl-label')?.textContent === ${JSON.stringify(resizedLabel)});
    const r = th.querySelector('.sc-tbl-resizer').getBoundingClientRect();
    return [r.x + r.width / 2, r.y + r.height / 2];
  })()`);
  await page.mouse('mouseMoved', ...edge, { buttons: 0 });
  await page.mouse('mousePressed', ...edge);
  await page.mouse('mouseMoved', 2, edge[1]);
  await page.mouse('mouseReleased', 2, edge[1], { buttons: 0 });
  await until(async () => (await widthByLabel())[resizedLabel] === 24, { timeout: 3000, what: 'the narrowest column' });

  assert.deepEqual(page.errors(), [], `no console errors: ${page.errors().join('\n')}`);
});
