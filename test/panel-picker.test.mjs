/**
 * The panel picker: grouped by extension, searchable as it opens. A scratch hub, headless Chromium over CDP.
 * Clicking the pane header's panel menu focuses the search field so the operator can type at once; typing
 * filters the panels (and hides extensions with no match), Enter picks the first match, Escape closes.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CHROME, cdp, freePort, startHub, until, wait } from './helpers/browser-harness.mjs';

const menuOpen = `document.querySelector('.picker:not(.ac)')?.matches(':popover-open') === true`;
const click = async (page, selector) => {
  const r = await page.eval(`(() => { const b = document.querySelector(${JSON.stringify(selector)}); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  assert.ok(r, `${selector} exists`);
  await page.click(r.x, r.y);
};

test(
  'panel picker: grouped by extension, opens with its search field focused and filters as you type',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const hub = await startHub({
      seed: {
        'layout/picker-test': {
          id: 'picker-test',
          name: 'Picker test',
          order: 1,
          tree: { type: 'pane', id: 'p', tabs: [{ id: 't', panel: 'shell/clock' }], activePanel: 't' },
        },
      },
      env: { STUDIO_WATCH_MS: '0' },
    });
    const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-picker-chrome-'));
    const DEBUG_PORT = await freePort();
    const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', `--user-data-dir=${profile}`, 'about:blank']);
    chrome.stderr.on('data', () => {});
    let page;
    t.after(async () => {
      page?.close();
      chrome.kill('SIGKILL');
      await wait(200);
      await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
      await hub.stop();
    });
    const target = await until(async () => (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page target' });
    page = await cdp(target.webSocketDebuggerUrl).init();
    await page.addInitScript(`localStorage.setItem('studio.lang', 'en')`);
    await page.navigate(`http://127.0.0.1:${hub.port}/picker-test`);
    await until(() => page.eval(`document.querySelector('.panel-menu .pm-title')?.textContent === 'Clock & On-Air'`), { what: 'the clock panel in its pane' });
    await wait(1200); // boot settles: the layout echo and catalog updates have rendered

    // The panel dropdown opens with the search field focused: clicking it and typing needs no second click.
    await click(page, '.panel-menu');
    await until(() => page.eval(menuOpen), { what: 'the panel menu' });
    const opened = await page.eval(`(() => {
      const m = document.querySelector('.picker:not(.ac):popover-open');
      return {
        focused: document.activeElement === m.querySelector('.picker-search'),
        placeholder: m.querySelector('.picker-search')?.placeholder,
        groups: [...m.querySelectorAll('.picker-group')].map((g) => g.textContent),
        hints: [...m.querySelectorAll('.picker-item')].map((b) => [b.textContent.trim(), b.querySelector('.ac-hint')?.textContent ?? null]),
      };
    })()`);
    assert.equal(opened.focused, true, 'the search field has focus as the menu opens');
    assert.equal(opened.placeholder, 'Search panels…');
    assert.ok(opened.groups.includes('Shell'), 'panels are grouped by extension');
    assert.ok(!opened.groups.includes('System') && !opened.groups.includes('Operate'), 'groups are extension names, not roles');
    assert.ok(opened.hints.some(([label, hint]) => label.startsWith('Commands') && hint === 'System'), 'a panel keeps its role as its hint');

    await page.send('Input.insertText', { text: 'commands' });
    await wait(100);
    const filtered = await page.eval(`(() => {
      const m = document.querySelector('.picker:not(.ac):popover-open');
      return {
        groups: [...m.querySelectorAll('.picker-group:not(.is-filtered)')].map((g) => g.textContent),
        items: [...m.querySelectorAll('.picker-item:not(.is-filtered)')].map((b) => ({ label: b.textContent.trim(), search: b.dataset.search })),
        emptyHidden: m.querySelector('.picker-empty').hidden,
      };
    })()`);
    assert.deepEqual(filtered.groups, ['Shell'], 'only the matching extension heading stays');
    assert.ok(filtered.items.length > 0 && filtered.items.every((it) => it.search.includes('commands')), 'only matching panels stay');
    assert.ok(filtered.items.some((it) => it.label.startsWith('Commands')), 'Commands matches');
    assert.equal(filtered.emptyHidden, true);

    // Enter runs the first match without leaving the keyboard.
    await page.key('Enter');
    await until(() => page.eval(`studio.engine.getTree().tabs?.[0]?.panel === 'shell/commands'`), { what: 'Commands picked by Enter' });
    // Wait for the layout save's echo: a re-render closes an open menu, and the picker guard suppresses a
    // reopen for a moment after that.
    await until(() => page.eval(`JSON.stringify(studio.engine.getTree()) === JSON.stringify(studio.layouts.get('picker-test')?.tree)`), { what: 'the layout echo' });
    await wait(500);

    // The add-tab picker is searchable too, and the extension's name finds all of its panels.
    await page.eval(`studio.engine.setMode('tabs')`);
    await until(() => page.eval(`!!document.querySelector('.tab-add')`), { what: 'the add-tab button' });
    await click(page, '.tab-add');
    await until(() => page.eval(menuOpen), { what: 'the add-tab panel menu' });
    assert.equal(await page.eval(`document.activeElement?.classList.contains('picker-search')`), true, 'the add-tab search field is focused');
    await page.send('Input.insertText', { text: 'shell' });
    await wait(100);
    const groupMatch = await page.eval(`(() => {
      const m = document.querySelector('.picker:not(.ac):popover-open');
      const items = [...m.querySelectorAll('.picker-item:not(.is-filtered)')];
      return {
        groups: [...m.querySelectorAll('.picker-group:not(.is-filtered)')].map((g) => g.textContent),
        items: items.map((b) => b.dataset.search),
        total: m.querySelectorAll('.picker-item').length,
      };
    })()`);
    assert.deepEqual(groupMatch.groups, ['Shell'], 'typing an extension name narrows to that extension');
    assert.ok(groupMatch.items.length > 1 && groupMatch.items.every((s) => s.includes('shell')), 'every panel of the extension matches, across roles');
    assert.ok(groupMatch.items.length <= groupMatch.total);

    // A query with no match hides every heading and says so; Escape closes the menu.
    await page.eval(`(() => { const s = document.querySelector('.picker-search'); s.value = 'zzzzzz'; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    const none = await page.eval(`(() => { const m = document.querySelector('.picker:not(.ac):popover-open'); return { groups: m.querySelectorAll('.picker-group:not(.is-filtered)').length, items: m.querySelectorAll('.picker-item:not(.is-filtered)').length, empty: m.querySelector('.picker-empty').hidden ? null : m.querySelector('.picker-empty').textContent }; })()`);
    assert.deepEqual(none, { groups: 0, items: 0, empty: 'No matches' });
    await page.key('Escape');
    await until(() => page.eval(`!(${menuOpen})`), { what: 'Escape closing the menu' });

    // In another language the English names are found as well as the shown ones.
    await page.eval(`import('./i18n.js').then((m) => m.setLocale('sk'))`);
    await wait(500);
    await click(page, '.tab-add');
    await until(() => page.eval(menuOpen), { what: 'the menu in Slovak' });
    for (const query of ['commands', 'príkazy']) {
      const found = await page.eval(`(() => { const s = document.querySelector('.picker:popover-open .picker-search'); s.value = ${JSON.stringify(query)}; s.dispatchEvent(new Event('input', { bubbles: true })); return [...document.querySelectorAll('.picker:popover-open .picker-item:not(.is-filtered)')].map((b) => b.textContent.trim()); })()`);
      assert.ok(found.some((label) => label.startsWith('Príkazy')), `${query}: ${found}`);
    }
    assert.deepEqual(page.errors(), [], 'zero console errors');
  },
);
