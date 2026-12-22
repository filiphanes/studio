/**
 * Browser-level test of the shell's bus contract, driven over CDP with headless Chromium: binary payloads with raw
 * bytes, the hub clock sampled over Zenoh, events toasted on every station, and commands as requests whose failure
 * is toasted. It mounts only the shell extension's own panels, so the test does not depend on any other extension.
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
import { cdp, freePort, until, wait } from './helpers/browser-harness.mjs';
import { writeState } from './helpers/state.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));
const CHROME =
  process.env.CHROME_BIN ??
  ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => fs.existsSync(p)) ??
  null;




test('shell: binary bytes, the hub clock, events and failing commands on a station', { timeout: 90_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-shell-'));
  const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `t-${id}`, panel }], activePanel: `t-${id}` });
  await writeState(home, {
    'layout/shell-test': {
      id: 'shell-test',
      name: 'Shell test',
      order: 9,
      tree: { type: 'split', id: 's1', direction: 'horizontal', ratio: 0.5, a: pane('p1', 'shell/clock'), b: pane('p2', 'shell/bus-monitor') },
    },
  });
  const PORT = await freePort();
  const WS_PORT = await freePort();
  const ZENOH_PORT = await freePort(); // fixed, so the restarted hub's backends find it again (they outlive a kill)
  const hubEnv = { ...process.env, PORT: String(PORT), ZENOH_PORT: String(ZENOH_PORT), ZENOH_WS_PORT: String(WS_PORT), ZENOH_REST_PORT: '0', ZENOH_SCOUTING: '0', STUDIO_MDNS: '0', STUDIO_ROOT: ROOT, STUDIO_HOME: home, STUDIO_WATCH_MS: '0' };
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
  await page.navigate(`http://127.0.0.1:${PORT}/shell-test`);
  await until(() => page.eval(`!!document.querySelector('.bi-clock')`), { what: 'the clock panel' });
  await until(() => page.eval(`(async () => (await import('/bus-client.js')).bus.status === 'online')()`), { what: 'page bus online' });

  // An empty pane is a tab with no panel: the engine renders the panel picker, and picking one mounts it.
  await page.eval(`studio.engine.setTree({ type: 'pane', id: 'p-empty', tabs: [{ id: 't-empty', panel: null }], activePanel: 't-empty' })`);
  await until(() => page.eval(`document.querySelectorAll('.pane-picker-item').length > 0`), { what: 'the empty pane picker' });
  await page.eval(`document.querySelector('.pane-picker-item[data-panel="shell/clock"]').click()`);
  await until(() => page.eval(`!!document.querySelector('.panel-root[data-panel="shell/clock"]') && !document.querySelector('.pane-picker')`), {
    what: 'a panel picked from the empty pane',
  });

  // A pane too small for the picker scrolls it instead of clipping it.
  await page.eval(`studio.engine.setTree({ type: 'split', id: 'sc-s', direction: 'vertical', ratio: 0.2,
    a: { type: 'pane', id: 'sc-p1', tabs: [{ id: 'sc-t1', panel: null }], activePanel: 'sc-t1' },
    b: { type: 'pane', id: 'sc-p2', tabs: [{ id: 'sc-t2', panel: 'shell/clock' }], activePanel: 'sc-t2' } })`);
  await until(() => page.eval(`!!document.querySelector('.pane[data-pane="sc-p1"] .pane-picker')`), { what: 'the small empty pane' });
  const scroll = await page.eval(`(() => { const p = document.querySelector('.pane[data-pane="sc-p1"] .pane-picker'); p.scrollTop = 100; return { over: p.scrollHeight > p.clientHeight, moved: p.scrollTop > 0, inside: p.getBoundingClientRect().bottom <= document.querySelector('.pane[data-pane="sc-p1"]').getBoundingClientRect().bottom + 1 }; })()`);
  assert.deepEqual(scroll, { over: true, moved: true, inside: true }, 'the picker of a small pane scrolls inside the pane');

  // Docking: a tab's context menu holds the pane actions and the panel list (there is no ⋯ button), only the
  // active tab shows its × (every tab keeps the space, so the strip never shifts), and closing a pane's last
  // tab closes the pane.
  await page.eval(`studio.engine.setMode('tabs')`);
  await page.eval(`studio.engine.setTree({ type: 'split', id: 'dk-s', direction: 'horizontal', ratio: 0.5,
    a: { type: 'pane', id: 'dk-p1', tabs: [{ id: 'dk-t1', panel: 'shell/clock' }, { id: 'dk-t2', panel: 'shell/bus-monitor' }], activePanel: 'dk-t1' },
    b: { type: 'pane', id: 'dk-p2', tabs: [{ id: 'dk-t3', panel: 'shell/extensions' }], activePanel: 'dk-t3' } })`);
  await until(() => page.eval(`document.querySelectorAll('.pane-tabs .tab').length === 3`), { what: 'the docking tab row' });
  assert.equal(await page.eval(`document.querySelectorAll('.pane-menu-btn').length`), 0, 'the tab row has no ⋯ button');
  const closeX = (tab) =>
    page.eval(`(() => { const c = document.querySelector('.tab[data-tab="${tab}"] .tab-close'); return { display: getComputedStyle(c).display, width: c.offsetWidth }; })()`);
  assert.deepEqual(await closeX('dk-t1'), { display: 'grid', width: 16 }, 'the active tab shows its ×');
  assert.deepEqual(await closeX('dk-t2'), { display: 'none', width: 0 }, 'an inactive tab hides its × and its space');
  const tabWidth = (tab) => page.eval(`document.querySelector('.tab[data-tab="${tab}"]').offsetWidth`);
  const wBefore = await tabWidth('dk-t2');
  await page.eval(`studio.engine.activateTab('dk-p1', 'dk-t2')`);
  await until(() => page.eval(`document.querySelector('.tab[data-tab="dk-t2"] .tab-close')?.offsetWidth === 16`), { what: 'the × on the newly active tab' });
  assert.ok((await tabWidth('dk-t2')) > wBefore, 'the active tab makes room for its ×');
  assert.deepEqual(await closeX('dk-t1'), { display: 'none', width: 0 }, 'the tab left behind drops its ×');
  await page.eval(`studio.engine.activateTab('dk-p1', 'dk-t1')`);
  const openTabMenu = (expr, what) =>
    until(() => page.eval(`(() => { const m = document.querySelector('.picker:popover-open'); return m && {
      acts: [...m.querySelectorAll('.picker-act')].map((b) => b.getAttribute('aria-label')),
      active: [...m.querySelectorAll('.picker-item.active')].map((b) => b.textContent),
      items: m.querySelectorAll('.picker-item').length }; })()`), { what }).then((menu) => {
      assert.equal(menu.acts.length, 4, 'the menu holds split, maximize and close');
      assert.equal(menu.items > 0, true, 'the menu lists the panels');
      assert.equal(menu.active.length, 1, 'the clicked tab\'s panel is the active entry');
      return menu;
    });
  // Right-click opens the menu on release (a popover shown during the press is light-dismissed at once)
  // and it stays open after that.
  await page.eval(`(() => { const tab = document.querySelector('.tab[data-tab="dk-t2"]');
    tab.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 2, buttons: 2 }));
    tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
    tab.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 2 })); })()`);
  await openTabMenu(null, 'the tab context menu');
  assert.equal(await page.eval(`document.querySelector('.picker:popover-open')?.querySelectorAll('.picker-item').length > 0`), true, 'the menu stays open after the right-click');
  await page.eval(`document.querySelector('.picker:popover-open')?.hidePopover()`);
  await wait(250);
  // Left-click on the active tab opens the same menu.
  await page.eval(`(() => { const t = studio.engine.getTree().a; studio.engine.activateTab(t.id, 'dk-t1'); })()`);
  await page.eval(`document.querySelector('.tab[data-tab="dk-t1"]').click()`);
  await openTabMenu(null, 'the menu of the left-clicked active tab');
  assert.equal(await page.eval(`studio.engine.getTree().a.activePanel`), 'dk-t1', 'the clicked tab stays active');
  await page.eval(`document.querySelector('.picker:popover-open')?.hidePopover()`);
  await wait(250);
  // Left-click on an inactive tab only switches to it: no menu.
  await page.eval(`document.querySelector('.tab[data-tab="dk-t2"]').click()`);
  await until(() => page.eval(`studio.engine.getTree().a.activePanel === 'dk-t2'`), { what: 'the left-clicked inactive tab active' });
  await wait(250);
  assert.equal(await page.eval(`!!document.querySelector('.picker:popover-open')`), false, 'switching tabs opens no menu');
  // A second click, now on the active tab, opens its menu.
  await page.eval(`document.querySelector('.tab[data-tab="dk-t2"]').click()`);
  await openTabMenu(null, 'the menu of the newly active tab');
  assert.equal(await page.eval(`document.querySelector('.picker:popover-open').previousElementSibling?.dataset.tab`), 'dk-t2', 'the menu sits on the clicked tab');
  await page.eval(`document.querySelector('.picker:popover-open')?.hidePopover()`);
  await wait(250);
  await page.eval(`document.querySelector('.tab[data-tab="dk-t3"] .tab-close').click()`);
  await until(() => page.eval(`!document.querySelector('.pane[data-pane="dk-p2"]')`), { what: 'the pane of a closed last tab gone' });
  assert.equal(await page.eval(`studio.engine.getTree().type`), 'pane', 'the remaining pane takes the split\'s place');
  await page.eval(`studio.engine.setMode('tiles')`);

  // The hub clock: sampled over Zenoh, and the page and this process agree on it.
  await until(() => page.eval(`(async () => (await import('/bus-client.js')).bus.clock.source === 'zenoh')()`), { what: 'Zenoh clock samples' });
  await until(() => bus.clock.source === 'zenoh', { what: 'Zenoh clock samples (node)' });
  const skew = await page.eval(`(async () => { const { bus } = await import('/bus-client.js'); return bus.now() - Date.now(); })()`);
  assert.ok(Math.abs(skew - bus.serverOffset) < 25, `page and node disagree on the hub clock: ${skew} vs ${bus.serverOffset}`);

  // Binary payloads: raw bytes cross from this client to the page as a Uint8Array.
  await page.eval(`(async () => { const { bus } = await import('/bus-client.js'); window.__got = null; bus.subscribe('probe/bytes', (d) => (window.__got = d instanceof Uint8Array ? Array.from(d) : d)); })()`);
  await wait(300);
  bus.publish('probe/bytes', new Uint8Array([0, 255, 7]));
  assert.deepEqual(await until(() => page.eval('window.__got'), { what: 'bytes on the page' }), [0, 255, 7]);

  // Events: a warn/error event from anywhere is toasted on the station.
  bus.publish('event/probe/error', { level: 'error', message: 'the probe failed', address: 'probe/level', time: bus.now() });
  await until(() => page.eval(`[...document.querySelectorAll('.toast')].some((el) => el.textContent.includes('the probe failed'))`), { what: 'event toast' });

  // Commands are the declared commands of running backends (manifest + ext.<id>, nothing in KV). Running one is
  // a request, and a failure (here the command's own error) is toasted on the station.
  const catalog = (expr) => page.eval(`(async () => { const x = await import('/extensions.js'); return ${expr}; })()`);
  const hasCommand = (id) => page.eval(`(async () => (await import('/commands.js')).has(${JSON.stringify(id)}))()`);
  await until(async () => (await bus.kv.fetch(`ext/media/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 20_000, what: 'the media backend' });
  await until(() => hasCommand('media.playPause'), { what: 'a declared command of a running backend' });
  assert.ok(!(await bus.kv.keys('media/**')).some((k) => k.includes('/@')), 'no command records in KV');
  await page.eval(`(async () => (await import('/commands.js')).run('media.playPause', 'no-such-channel'))()`);
  await until(() => page.eval(`[...document.querySelectorAll('.toast')].some((el) => /no-such-channel/.test(el.textContent))`), { what: 'command failure toast' });
  // A served command replies.
  assert.equal(await page.eval(`(async () => (await import('/bus-client.js')).bus.request('media/@command/stop', 'program'))()`), null);
  // A disabled extension's commands disappear at once, and come back with it.
  await bus.kv.put('config/ext/media', { enabled: false });
  await until(async () => !(await hasCommand('media.playPause')), { what: 'commands of a disabled extension removed' });
  assert.equal(await catalog(`x.extensionPanel('media/media')`), null, 'the cached panel catalog drops a disabled extension at once');
  await bus.kv.put('config/ext/media', { enabled: true });
  await until(() => hasCommand('media.playPause'), { timeout: 20_000, what: 'commands back once the backend runs' });
  assert.ok(await catalog(`x.extensionPanel('media/media')`), 'the panel catalog includes the extension again');

  // A crash is one error toast (the hub's event), and the restart is reported once the backend runs again.
  await until(async () => (await bus.kv.fetch(`ext/media/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 20_000, what: 'media running before the crash' });
  await bus.request('hub/ext/kill', 'media');
  await until(async () => (await bus.kv.fetch(`ext/media/${bus.server.name}`).catch(() => null))?.status === 'running' && (await bus.kv.fetch(`ext/media/${bus.server.name}`)).restarts > 0, { timeout: 20_000, what: 'media restarted' });
  await until(() => page.eval(`[...document.querySelectorAll('.toast')].some((el) => /obnovil|recovered/.test(el.textContent))`), { what: 'the recovered toast' });
  assert.equal(await page.eval(`[...document.querySelectorAll('.toast')].filter((el) => /crashed|spadol/.test(el.textContent)).length`), 1, 'one toast per crash');

  // Panels and output pages come from the resolved manifests too; a `"channel": true` output repeats per channel.
  assert.ok(await catalog(`x.extensionPanels().some((p) => p.id === 'shell/inspector' && p.icon === 'sliders' && p.role === 'inspect' && p.title !== 'inspector')`), 'a discovered panel, titled from its catalog, with its role');
  assert.equal(await catalog(`x.extensionPanel('shell/inspector') === x.extensionPanels().find((p) => p.id === 'shell/inspector')`), true, 'a panel lookup finds the cached catalog entry');
  assert.equal(await catalog(`x.extensionPanels() === x.extensionPanels()`), true, 'the derived panel catalog is cached between calls');
  const rendererUrl = (id) => `/n/ograf/renderer.html?renderer=${id}`;
  await until(() => catalog(`x.extensionOutputs().some((o) => o.url === ${JSON.stringify(rendererUrl('main'))} && o.title === 'Program')`), { what: 'the renderer output of channel.ograf.main' });
  await bus.kv.put('channel/ograf/side', { name: 'Side screen', width: 1920, height: 1080, frameRate: 50 });
  await until(() => catalog(`x.extensionOutputs().some((o) => o.url === ${JSON.stringify(rendererUrl('side'))} && o.title === 'Side screen')`), { what: 'an output for an added channel' });
  await bus.kv.delete('channel/ograf/side');
  await until(async () => !(await catalog(`x.extensionOutputs().some((o) => o.url === ${JSON.stringify(rendererUrl('side'))})`)), { what: 'the output of a deleted channel gone' });

  // Key overrides are one KV key per command: keymap/<command id>. A stored override replaces the defaults,
  // a key set on a station is written to its own key, and deleting it brings the defaults back.
  const keysOf = (id) => page.eval(`(async () => (await import('/commands.js')).keysFor(${JSON.stringify(id)}))()`);
  const defaults = await keysOf('shell.layout1');
  assert.deepEqual(defaults, ['alt+1']);
  await bus.kv.put('keymap/shell.layout1', ['ctrl+1']);
  await until(async () => (await keysOf('shell.layout1'))?.[0] === 'ctrl+1', { what: 'the stored override on the station' });
  await page.eval(`(async () => (await import('/commands.js')).setKeys('shell.mode', ['ctrl+m']))()`);
  await until(async () => JSON.stringify(await bus.kv.fetch('keymap/shell.mode').catch(() => null)) === '["ctrl+m"]', { what: 'the override written to its own key' });
  assert.deepEqual(await bus.kv.fetch('keymap/shell.layout1'), ['ctrl+1'], 'other overrides are untouched');
  await bus.kv.delete('keymap/shell.layout1');
  await until(async () => (await keysOf('shell.layout1'))?.[0] === 'alt+1', { what: 'the defaults back' });

  // The command palette (Ctrl/Cmd+K): a searchable list of every active command. Enter and click both
  // close the dialog before running the command, so its own panel or dialog is not hidden behind it.
  assert.deepEqual(await keysOf('shell.palette'), ['ctrl+k', 'meta+k'], 'the palette has the Ctrl/Cmd+K chord');
  await page.eval(`(async () => {
    const c = await import('/commands.js');
    window.__paletteProbe = 0;
    c.define({ id: 'test.paletteProbe', title: 'Palette probe', group: 'Shell', keys: [], scope: 'global' });
    window.__paletteOff = c.handle('test.paletteProbe', () => window.__paletteProbe++);
  })()`);
  // A chord works while a panel input has focus (typing only blocks unmodified keys).
  await page.eval(`(() => {
    const input = document.createElement('input');
    input.className = 'sc-input';
    input.id = 'palette-focus-probe';
    (document.querySelector('.panel-root') ?? document.body).append(input);
    input.focus();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, bubbles: true, cancelable: true }));
  })()`);
  await until(() => page.eval(`!!document.querySelector('dialog.sc-palette[open]')`), { what: 'the palette from Ctrl+K' });
  assert.equal(await page.eval(`document.activeElement?.classList.contains('sc-palette-search')`), true, 'the search input takes focus');
  assert.equal(await page.eval(`[...document.querySelectorAll('.sc-palette-row')].some((r) => r.dataset.command === 'shell.palette')`), false, 'the palette does not list itself');
  assert.ok(await page.eval(`document.querySelectorAll('.sc-palette-row').length > 3`), 'every active command is listed');
  await page.eval(`(() => {
    const input = document.querySelector('.sc-palette-search');
    input.value = 'palette probe';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until(() => page.eval(`document.querySelectorAll('.sc-palette-row').length === 1`), { what: 'one ranked palette row' });
  const paletteGroup = await page.eval(`(async () => (await import('/i18n.js')).t('group.shell'))()`);
  assert.deepEqual(
    await page.eval(`(() => {
      const r = document.querySelector('.sc-palette-row');
      return { command: r?.dataset.command, group: r?.querySelector('.sc-palette-group')?.textContent, title: r?.querySelector('.sc-palette-title')?.textContent, selected: r?.getAttribute('aria-selected') };
    })()`),
    { command: 'test.paletteProbe', group: paletteGroup, title: 'Palette probe', selected: 'true' },
    'the row shows the group, the title and is active',
  );
  await page.eval(`(() => {
    const input = document.querySelector('.sc-palette-search');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  })()`);
  await until(() => page.eval(`window.__paletteProbe === 1`), { what: 'the palette command ran from Enter' });
  await until(() => page.eval(`!document.querySelector('dialog.sc-palette')`), { what: 'the palette closed before running' });
  // The same path with a click on the row.
  await page.eval(`(async () => (await import('/commands.js')).run('shell.palette'))()`);
  await until(() => page.eval(`!!document.querySelector('dialog.sc-palette[open]')`), { what: 'the palette reopened' });
  await page.eval(`(() => {
    const input = document.querySelector('.sc-palette-search');
    input.value = 'palette probe';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until(() => page.eval(`document.querySelectorAll('.sc-palette-row').length === 1`), { what: 'the clicked palette row' });
  await page.eval(`document.querySelector('.sc-palette-row').click()`);
  await until(() => page.eval(`window.__paletteProbe === 2`), { what: 'the palette command ran from a click' });
  await until(() => page.eval(`!document.querySelector('dialog.sc-palette')`), { what: 'the clicked palette closed' });
  await page.eval(`(async () => {
    document.getElementById('palette-focus-probe')?.remove();
    window.__paletteOff?.();
    delete window.__paletteOff;
    delete window.__paletteProbe;
    (await import('/commands.js')).undefine('test.paletteProbe');
  })()`);

  // Layout Lock is per station (localStorage) and protects the shared layout.<id> record from accidental
  // edits. The seeded built-ins already give the strip several tabs; one more layout joins them.
  await bus.kv.put('layout/shell-extra', {
    id: 'shell-extra',
    name: 'Shell extra',
    order: 10,
    tree: { type: 'pane', id: 'p-extra', tabs: [{ id: 't-extra', panel: 'shell/clock' }], activePanel: 't-extra' },
  });
  await until(() => page.eval(`!!document.querySelector('.ltab[data-layout="shell-extra"]')`), { what: 'the second layout tab' });
  // Deleting is in the tab's menu (a hold, then Undo), never an ✕ that reads as "close this tab".
  assert.equal(await page.eval(`document.querySelector('.ltab .ltab-x')`), null, 'layout tabs carry no delete button');
  assert.equal(await page.eval(`(async () => (await import('/commands.js')).has('shell.lockLayout'))()`), true, 'the lock command is registered');

  await page.eval(`(async () => (await import('/commands.js')).run('shell.lockLayout'))()`);
  await until(() => page.eval(`document.body.classList.contains('layout-locked')`), { what: 'the locked station class' });
  assert.equal(await page.eval(`studio.engine.locked`), true, 'the engine is locked');
  assert.equal(await page.eval(`getComputedStyle(document.querySelector('.ltab-add')).display`), 'none', 'the layout add button is hidden');
  assert.equal(await page.eval(`document.querySelector('.ltab[data-layout="shell-test"]').draggable`), false, 'layout tabs are not draggable');
  assert.equal(await page.eval(`document.querySelector('.lock-btn')?.getAttribute('aria-pressed')`), 'true', 'the lock button reports its pressed state');
  assert.equal(await page.eval(`localStorage.getItem('studio.locked')`), '1', 'the lock is stored for the station');

  // Switching layouts stays available (a view change, not an edit), and so does switching back.
  await page.eval(`document.querySelector('.ltab[data-layout="shell-extra"]').click()`);
  await until(() => page.eval(`location.pathname === '/shell-extra'`), { what: 'switching layout tabs while locked' });
  await page.eval(`document.querySelector('.ltab[data-layout="shell-test"]').click()`);
  await until(() => page.eval(`location.pathname === '/shell-test'`), { what: 'switching back while locked' });

  // A deterministic split with two stacked tabs: structural edits must leave it exactly as it is.
  const lockTree = {
    type: 'split',
    id: 'lock-s',
    direction: 'horizontal',
    ratio: 0.35,
    a: {
      type: 'pane',
      id: 'lock-p1',
      tabs: [
        { id: 'lock-t1', panel: 'shell/clock' },
        { id: 'lock-t2', panel: 'shell/bus-monitor' },
      ],
      activePanel: 'lock-t1',
    },
    b: { type: 'pane', id: 'lock-p2', tabs: [{ id: 'lock-t3', panel: 'shell/extensions' }], activePanel: 'lock-t3' },
  };
  await page.eval(`studio.engine.setTree(${JSON.stringify(lockTree)})`);
  await until(() => page.eval(`!!document.querySelector('.splitter') && document.querySelectorAll('.pane').length === 2`), { what: 'the split test layout' });
  const lockedTree = await page.eval(`studio.engine.getTree()`);
  await page.eval(`(() => {
    const e = studio.engine;
    e.closePane('lock-p1');
    e.splitPane('lock-p1', 'vertical');
    e.setPanel('lock-p1', 'lock-t1', 'shell/extensions');
    e.addTab('lock-p1', 'shell/extensions');
    e.closeTab('lock-p1', 'lock-t2');
    e.moveTab('lock-t2', 'lock-p2', 'strip', 0);
  })()`);
  assert.deepEqual(await page.eval(`studio.engine.getTree()`), lockedTree, 'close/split/switch/add/close-tab/move are blocked while locked');

  // Solo and cycling existing tabs are view controls, not layout edits: both keep working while locked.
  await page.eval(`studio.engine.toggleSolo('lock-p1')`);
  assert.equal(await page.eval(`document.querySelector('.pane[data-pane="lock-p1"]').classList.contains('solo')`), true, 'Solo works while locked');
  await page.eval(`studio.engine.toggleSolo('lock-p1')`);
  assert.equal(await page.eval(`document.querySelector('.pane[data-pane="lock-p1"]').classList.contains('solo')`), false, 'Solo toggles back while locked');
  const activeBefore = await page.eval(`studio.engine.getTree().a.activePanel`);
  await page.eval(`studio.engine.cycleTab('lock-p1', 1)`);
  const activeAfter = await page.eval(`studio.engine.getTree().a.activePanel`);
  assert.notEqual(activeAfter, activeBefore, 'cycling stacked tabs works while locked');
  await page.eval(`studio.engine.cycleTab('lock-p1', -1)`);
  assert.equal(await page.eval(`studio.engine.getTree().a.activePanel`), activeBefore, 'cycling back returns to the first tab');

  // The splitter cannot be dragged or double-click-reset while locked.
  await page.eval(`(() => { const b = document.querySelector('.splitter'); const r = b.getBoundingClientRect(); b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: r.left + 2, clientY: r.top + 10 })); })()`);
  await wait(80);
  assert.equal(await page.eval(`studio.engine.getTree().ratio`), 0.35, 'a splitter pointerdown cannot resize while locked');
  await page.eval(`document.querySelector('.splitter').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
  await wait(80);
  assert.equal(await page.eval(`studio.engine.getTree().ratio`), 0.35, 'the splitter double-click reset is blocked');

  // The pane menu keeps Maximize enabled but disables split, close and the panel switch list.
  await page.eval(`document.querySelector('.pane[data-pane="lock-p1"] .panel-menu').click()`);
  await until(() => page.eval(`document.querySelector('.picker:not(.ac)')?.matches(':popover-open') === true`), { what: 'the pane menu' });
  const paneMenu = await page.eval(`(() => {
    const menu = document.querySelector('.picker:not(.ac)');
    return {
      acts: [...menu.querySelectorAll('.picker-act')].map((b) => b.disabled),
      items: [...menu.querySelectorAll('.picker-item')].map((b) => b.disabled),
    };
  })()`);
  assert.deepEqual(paneMenu.acts, [true, true, false, true], 'split side-by-side, split top/bottom and close disabled; Maximize enabled');
  assert.ok(paneMenu.items.length > 0 && paneMenu.items.every(Boolean), 'the panel switch list is disabled while locked');
  await page.eval(`document.querySelector('.picker:not(.ac)')?.hidePopover()`);
  await wait(250);

  // Right-clicking a custom layout tab offers Rename, Duplicate, Restore built-ins and Delete; all are off while locked.
  await page.eval(`document.querySelector('.ltab[data-layout="shell-test"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }))`);
  await until(() => page.eval(`!!document.querySelector('.picker:popover-open')`), { what: 'the layout tab context menu' });
  const tabMenu = await page.eval(`[...document.querySelectorAll('.picker:popover-open .picker-item')].map((b) => ({ label: b.textContent.trim(), disabled: b.disabled }))`);
  assert.equal(tabMenu.length, 4, 'Rename, Duplicate, Restore built-ins and Delete in the layout tab menu');
  assert.deepEqual(tabMenu.map((m) => m.disabled), [true, true, true, true], 'layout edits are disabled while locked');
  assert.ok(tabMenu.every((m) => m.label), 'every context menu item is labelled');
  await page.eval(`document.querySelector('.picker:popover-open')?.hidePopover()`);
  await wait(250);

  // Unlock restores the edit affordances and the structural API.
  await page.eval(`(async () => (await import('/commands.js')).run('shell.lockLayout'))()`);
  await until(() => page.eval(`!document.body.classList.contains('layout-locked')`), { what: 'the unlocked station class' });
  assert.equal(await page.eval(`studio.engine.locked`), false, 'the engine is unlocked');
  assert.notEqual(await page.eval(`getComputedStyle(document.querySelector('.ltab-add')).display`), 'none', 'the layout add button is back');
  assert.equal(await page.eval(`document.querySelector('.ltab[data-layout="shell-test"]').draggable`), true, 'layout tabs are draggable again');
  assert.equal(await page.eval(`document.querySelector('.lock-btn')?.getAttribute('aria-pressed')`), 'false', 'the lock button is released');
  assert.equal(await page.eval(`localStorage.getItem('studio.locked')`), '0', 'the unlocked state is stored for the station');
  await page.eval(`studio.engine.closePane('lock-p1')`);
  const afterClose = await page.eval(`studio.engine.getTree()`);
  assert.equal(afterClose.type, 'pane', 'closePane works after unlock');
  await page.eval(`studio.engine.splitPane(${JSON.stringify(afterClose.id)}, 'horizontal')`);
  assert.equal(await page.eval(`studio.engine.getTree().type`), 'split', 'splitPane works after unlock');

  // Factory layouts are files of their extensions (ext/playout/layouts/td-desk.json), which the shell seeded once
  // into KV and remembers in config/shell/layouts. The context menu's reset reads the file again and puts it back
  // for every station.
  const desk = await bus.kv.fetch('layout/td-desk');
  assert.equal(desk?.builtIn, true, 'td-desk is a built-in layout');
  const factoryDesk = JSON.parse(await fsp.readFile(path.join(ROOT, 'ext', 'playout', 'layouts', 'td-desk.json'), 'utf8'));
  assert.deepEqual(desk.tree, factoryDesk.tree, 'seeded from the extension\'s file');
  const { seeded } = await bus.kv.fetch('config/shell/layouts');
  for (const id of ['td-desk', 'worship', 'graphics', 'audio', 'playout-audio', 'engineering', 'lighting']) assert.ok(seeded.includes(id), `${id} seeded`);
  await bus.kv.put('layout/td-desk', {
    ...desk,
    name: 'Broken desk',
    tree: { type: 'pane', id: 'broken-desk', tabs: [{ id: 'broken-t', panel: 'shell/clock' }], activePanel: 'broken-t' },
  });
  await until(async () => (await bus.kv.fetch('layout/td-desk'))?.name === 'Broken desk', { what: 'the broken built-in layout' });
  const layoutMenuOpen = () => page.eval(`!!document.querySelector('.picker:popover-open')`);
  await until(
    async () => {
      if (await layoutMenuOpen()) return true;
      await page.eval(`document.querySelector('.ltab[data-layout="td-desk"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }))`);
      await wait(300);
      return layoutMenuOpen();
    },
    { what: 'the built-in layout menu' },
  );
  const builtInMenu = await page.eval(`[...document.querySelectorAll('.picker:popover-open .picker-item')].map((b) => b.textContent.trim())`);
  assert.equal(builtInMenu.length, 5, 'Rename, Duplicate, Reset, Restore built-ins and Delete for a built-in layout');
  // Destructive menu items hold (no dialog): press the item and keep it pressed until it fires.
  await page.eval(`(() => {
    const item = document.querySelectorAll('.picker:popover-open .picker-item')[2];
    item.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
  })()`);
  await until(async () => (await bus.kv.fetch('layout/td-desk'))?.name === desk.name, { timeout: 5000, what: 'the factory layout restored' });
  assert.deepEqual((await bus.kv.fetch('layout/td-desk')).tree, desk.tree, 'the reset restores the factory tree');
  assert.notEqual(await page.eval(`document.querySelector('.ltab[data-layout="td-desk"] .ltab-name')?.textContent`), 'Broken desk', 'the tab name follows the reset');
  await page.eval(`document.querySelector('.picker:popover-open')?.hidePopover()`);
  await wait(250);

  // Deleting a layout (a hold on the menu item) is undone from the toast that follows: the record comes back as it was.
  const extraBefore = await bus.kv.fetch('layout/shell-extra');
  await until(
    async () => {
      if (await layoutMenuOpen()) return true;
      await page.eval(`document.querySelector('.ltab[data-layout="shell-extra"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }))`);
      await wait(300);
      return layoutMenuOpen();
    },
    { what: 'the custom layout menu' },
  );
  await page.eval(`(() => {
    const items = document.querySelectorAll('.picker:popover-open .picker-item');
    items[items.length - 1].dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
  })()`);
  await until(async () => (await bus.kv.fetch('layout/shell-extra')) === undefined, { timeout: 5000, what: 'the layout deleted' });
  // The newest toast: the panes closed above left an Undo of their own.
  const undoToast = `[...document.querySelectorAll('.toast:not(.out):has(.toast-action)')].findLast((el) => /deleted|zmazan/.test(el.textContent))`;
  await until(() => page.eval(`!!${undoToast}`), { what: 'the Undo toast' });
  await page.eval(`${undoToast}.querySelector('.toast-action').click()`);
  await until(async () => (await bus.kv.fetch('layout/shell-extra'))?.name === extraBefore.name, { timeout: 5000, what: 'the deleted layout back after Undo' });
  assert.deepEqual((await bus.kv.fetch('layout/shell-extra')).tree, extraBefore.tree, 'Undo puts the same arrangement back');

  // A deleted built-in layout has no tab (and so no menu) left: the restore command brings every missing one back.
  await bus.kv.delete('layout/graphics');
  await until(() => page.eval(`!document.querySelector('.ltab[data-layout="graphics"]')`), { what: 'the built-in layout gone' });
  await page.eval(`(async () => (await import('/commands.js')).run('shell.restoreLayouts'))()`);
  await until(async () => (await bus.kv.fetch('layout/graphics'))?.builtIn === true, { timeout: 5000, what: 'the built-in layout restored' });
  await until(() => page.eval(`!!document.querySelector('.ltab[data-layout="graphics"]')`), { what: 'its tab back' });

  // Browser windows: every window is its own document naming its machine, so two stations adding or editing windows
  // never collide.
  await page.navigate(`http://127.0.0.1:${PORT}/panel.html?panel=browser-windows/windows`);
  await until(() => page.eval(`!!document.querySelector('.disp-add')`), { what: 'the Browser windows panel' });
  const windowKeys = async () => (await bus.kv.keys('config/browser-windows/*')).sort();
  await page.eval(`document.querySelector('.disp-add').click()`);
  await until(async () => (await windowKeys()).length === 1, { what: 'one window document' });
  const [added] = await windowKeys();
  assert.equal((await bus.kv.fetch(added)).machine, bus.server.name, "a new window goes to the station's machine");
  await bus.kv.put('config/browser-windows/other', { name: 'Other station', machine: 'video-b', order: 5, url: '/n/lyrics/output.html', mode: 'window', auto: false });
  await until(() => page.eval(`document.querySelectorAll('.disp-card, .disp-list > *').length >= 2`), { what: 'a window added elsewhere shows up' });
  await until(() => page.eval(`[...document.querySelectorAll('.disp-machine-select option')].some((o) => o.value === 'video-b')`), { what: "the other window's machine, offline" });
  await page.eval(`document.querySelector('.disp-add').click()`);
  await until(async () => (await windowKeys()).length === 3, { what: 'a second window document next to the other one' });
  assert.equal((await bus.kv.fetch('config/browser-windows/other')).name, 'Other station', "the other station's window is untouched");

  // The panel page with no panel is the same picker; the URL carries no panel until one is chosen.
  await page.navigate(`http://127.0.0.1:${PORT}/panel.html`);
  await until(() => page.eval(`document.querySelectorAll('.pane-picker-item').length > 0`), { what: 'the picker on the panel page' });
  await page.eval(`document.querySelector('.pane-picker-item[data-panel="shell/clock"]').click()`);
  await until(() => page.eval(`new URLSearchParams(location.search).get('panel') === 'shell/clock'`), { what: 'the panel page URL' });
  await until(() => page.eval(`!!document.querySelector('.panel-root[data-panel="shell/clock"]')`), { what: 'the clock panel mounted' });

  // Going offline and back: both the shell and the panel page share the same boot, so the banner and
  // the offline class follow the bus and clear again when the hub returns.
  // The backends outlive the kill (local launch); the restarted hub adopts them before the test stops it.
  const ids = (text) => new Set([...text.matchAll(/\[([\w-]+)\] (?:backend running|adopted the backend already running) \(pid/g)].map((m) => m[1]));
  const running = ids(log);
  hub.kill('SIGKILL');
  await Promise.race([once(hub, 'exit'), wait(10_000)]);
  const before = log.length;
  await until(() => page.eval(`document.body.classList.contains('bus-offline')`), { timeout: 20_000, what: 'the offline class' });
  await until(() => page.eval(`!!document.getElementById('workspace')?.dataset.offlineText`), { what: 'the offline banner text' });
  await wait(500);
  hub = spawn(BIN, [], { env: hubEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  hub.stdout.on('data', (d) => (log += d));
  hub.stderr.on('data', (d) => (log += d));
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/info`)).ok, { timeout: 15_000, what: `restarted hub HTTP\n${log}` });
  await until(() => page.eval(`!document.body.classList.contains('bus-offline')`), { timeout: 30_000, what: 'the station back online' });
  await until(() => [...running].every((id) => ids(log.slice(before)).has(id)), { timeout: 30_000, what: `the backends adopted: ${[...running]}\n${log.slice(before)}` });

  assert.deepEqual(page.errors(), []);
});
