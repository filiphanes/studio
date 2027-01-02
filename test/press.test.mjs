/**
 * Presses that end in an unusual way: a menu opened mid-press, a release the page never gets (the browser's own menu
 * keeps it on macOS), a finger that slides off, another station's edit while a menu is open or a splitter is dragged.
 * One station in headless Chromium with real input events; what another station changes is written to the shared record.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CHROME, ROOT, cdp, freePort, startHub, until, wait } from './helpers/browser-harness.mjs';

const pane = (id, ...panels) => ({ type: 'pane', id, tabs: panels.map((panel, i) => ({ id: `${id}-t${i}`, panel, state: {} })), activePanel: `${id}-t0` });
const split = (id, ratio, a, b) => ({ type: 'split', id, direction: 'horizontal', ratio, a, b });
const layout = (tree) => ({ id: 'one', name: 'One', order: 0, tree });
const tree = () => split('s1', 0.4, pane('p1', 'shell/extensions', 'shell/clock'), pane('p2', 'shell/clock', 'shell/channels'));

test('presses: menus, drags and long presses', { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined }, async (t) => {
  const seed = { 'layout/one': layout(tree()), 'config/ext/playout': { enabled: true }, 'config/ext/dmx': { enabled: true } };
  const hub = await startHub({
    seed,
    env: { STUDIO_WATCH_MS: '0' },
    setup: (home) => fsp.cp(path.join(ROOT, 'ograf'), path.join(home, 'files', 'ograf'), { recursive: true }),
  });
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-press-chrome-'));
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
  const origin = `http://127.0.0.1:${hub.port}`;

  const mouse = (type, x, y, { button = 'none', buttons = 0, modifiers = 0 } = {}) => page.send('Input.dispatchMouseEvent', { type, x, y, button, buttons, modifiers, clickCount: button === 'none' ? 0 : 1 });
  const press = async (x, y, { button = 'right', modifiers = 0 } = {}) => {
    await mouse('mouseMoved', x, y);
    await mouse('mousePressed', x, y, { button, buttons: button === 'right' ? 2 : 1, modifiers });
  };
  const touch = (type, ...points) => page.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y]) => ({ x, y })) });
  /** Where to press an element: near its left edge, in the middle of its height. */
  const at = (selector) =>
    until(() => page.eval(`(() => { const r = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect(); return r?.width ? [r.x + Math.min(14, r.width / 2), r.y + r.height / 2, r.width, r.height] : null; })()`), { what: selector });
  const menu = () => page.eval(`document.querySelector('.picker:popover-open')?.popover ?? null`);
  const closed = async () => {
    await page.key('Escape');
    await until(async () => !(await menu()), { what: 'the menu to close' });
  };
  const put = (key, value) => page.eval(`import('/bus-client.js').then(({ BusClient }) => { const bus = (window.other ??= new BusClient(null, { hub: location.origin })); bus.connect(); return bus.kv.put(${JSON.stringify(key)}, ${JSON.stringify(value)}).then(() => true); })`);
  const stored = () => page.eval(`import('/bus-client.js').then(({ bus }) => bus.kv.fetch('layout/one')).then((l) => l.tree)`);
  const width = (id) => page.eval(`document.querySelector('.pane[data-pane="${id}"]').getBoundingClientRect().width`);

  await page.navigate(`${origin}/one`);
  await at('.pane[data-pane="p1"] .sc-tbl-body > .sc-tbl-row');
  await until(() => page.eval(`import('/bus-client.js').then(({ bus }) => bus.kv.fetch('config/shell/layouts')).then((l) => !!l?.seeded)`), { what: 'the factory layouts' });
  await wait(500);

  await t.test("another station's edit leaves an open menu open, unless its item goes with the edit", async () => {
    const edited = tree();
    const [rx, ry] = await at('.pane[data-pane="p1"] .sc-tbl-body > .sc-tbl-row');
    await page.click(rx, ry, 'right');
    assert.equal(await menu(), 'manual');
    edited.ratio = 0.5;
    await put('layout/one', layout(edited));
    await until(async () => Math.abs((await width('p1')) - 600) < 12, { what: 'the other width' });
    assert.equal(await menu(), 'manual', 'the menu of a row');
    await closed();

    const [px, py] = await at('.pane[data-pane="p2"] .panel-menu');
    await page.click(px, py);
    await page.send('Input.insertText', { text: 'clo' });
    edited.a.tabs[0].state = { filter: '' };
    edited.ratio = 0.4;
    await put('layout/one', layout(edited));
    await until(async () => Math.abs((await width('p1')) - 480) < 12, { what: 'the first width' });
    assert.equal(await menu(), 'auto', 'the panel picker');
    assert.equal(await page.eval('document.activeElement.value'), 'clo', 'typing goes on');

    edited.b.activePanel = 'p2-t1'; // its header is another panel's now
    await put('layout/one', layout(edited));
    await until(async () => !(await menu()), { what: 'the menu to go with its header' });
    await page.click(rx, ry, 'right');
    assert.equal(await menu(), 'manual', 'the next menu opens');
    await closed();
  });

  await t.test("a splitter in the hand keeps its place through another station's edit, which is kept too", async () => {
    await put('layout/one', layout(tree()));
    await wait(300);
    const [x, y] = await at('.splitter');
    await press(x, y, { button: 'left' });
    await mouse('mouseMoved', x + 100, y, { button: 'left', buttons: 1 });
    await wait(100);
    const dragged = await width('p1');
    const edited = tree();
    edited.b.activePanel = 'p2-t1';
    await put('layout/one', layout(edited));
    await until(() => page.eval(`document.querySelector('.pane[data-pane="p2"] .pane-hosts > :nth-child(2)').hidden === false`), { what: 'the other edit' });
    assert.ok(Math.abs((await width('p1')) - dragged) < 2, 'no jump back');
    await mouse('mouseMoved', x + 200, y, { button: 'left', buttons: 1 });
    await mouse('mouseReleased', x + 200, y, { button: 'left' });
    const saved = await until(async () => ((await stored()).ratio > 0.5 ? stored() : null), { what: 'the saved ratio' });
    assert.ok(Math.abs(saved.ratio - (0.4 + 200 / 1200)) < 0.02, `saved ${saved.ratio}`);
    assert.equal(saved.b.activePanel, 'p2-t1');
    // The split goes away under the pointer: the drag ends, and nothing is saved over the other station's layout.
    const [x2, y2] = await at('.splitter');
    await press(x2, y2, { button: 'left' });
    await put('layout/one', layout(pane('p1', 'shell/extensions')));
    await until(() => page.eval(`!document.querySelector('.splitter')`), { what: 'one pane' });
    assert.equal(await page.eval(`document.body.classList.contains('resizing')`), false);
    await mouse('mouseReleased', x2, y2, { button: 'left' });
    await wait(700);
    assert.equal((await stored()).type, 'pane');
  });

  await t.test('a right-click selects no text: not on a button, not on a row whose text can be copied', async () => {
    const styles = await page.eval(`(() => { const b = document.createElement('button'); const i = document.createElement('input'); b.append(i); document.body.append(b); const s = [b, i].map((e) => getComputedStyle(e).userSelect); b.remove(); return s; })()`);
    assert.deepEqual(styles, ['none', 'text']);
    const [x, y] = await at('.sc-tbl-body > .sc-tbl-row');
    // Safari selects the word before it asks for the menu; Chromium does not once the menu is ours.
    await page.eval(`window.word = (e) => getSelection().selectAllChildren(e.target.closest('.sc-tbl-row')); addEventListener('contextmenu', word, true); 0`);
    await page.click(x, y, 'right');
    assert.equal(await menu(), 'manual');
    assert.equal(await page.eval('getSelection().toString()'), '');
    await closed();
    await page.eval(`removeEventListener('contextmenu', word, true); getSelection().selectAllChildren(document.querySelector('.sc-tbl-body > .sc-tbl-row .sc-cell')); 0`);
    const mine = await page.eval('getSelection().toString()');
    assert.ok(mine);
    await page.eval(`(() => { const r = document.querySelector('.sc-tbl-body > .sc-tbl-row'); const o = { bubbles: true, cancelable: true, button: 2, clientX: ${x}, clientY: ${y}, pointerType: 'mouse' }; r.dispatchEvent(new PointerEvent('pointerdown', o)); r.dispatchEvent(new PointerEvent('contextmenu', o)); })()`);
    assert.equal(await page.eval('getSelection().toString()'), mine, 'what the operator selected stays');
    await closed();
  });

  await t.test('the tap after a long press whose finger slid off counts', async () => {
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    const [x, y] = await at('.sc-tbl-body > .sc-tbl-row');
    await page.eval(`window.taps = 0; document.querySelector('.sc-tbl-body > .sc-tbl-row').addEventListener('click', () => taps++); 0`);
    await touch('touchStart', [x, y]);
    await until(menu, { what: 'the menu of the long press' });
    for (let d = 40; d <= 160; d += 40) await touch('touchMove', [x + d, y + d]);
    await touch('touchEnd');
    await closed();
    await touch('touchStart', [x, y]);
    await touch('touchEnd');
    await until(() => page.eval('taps === 1'), { what: 'the tap' });
    // One that stays on the row is the menu's: its release is no click.
    await touch('touchStart', [x, y]);
    await until(menu, { what: 'the second menu' });
    await touch('touchEnd');
    await wait(300);
    assert.equal(await page.eval('taps'), 1);
    await closed();
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  });

  await t.test('a panel tab: its menu opens on the press and outlives the release', async () => {
    // Panels as tabs: the Settings, which open in an Inspector that this layout gets for it. Once that is saved the layout is
    // put back, or the save would come after it.
    await page.eval(`document.querySelector('.settings-btn').click()`);
    const docking = `[...document.querySelectorAll('.sf-seg-btn')].find((b) => b.textContent === 'Docking')`;
    await until(() => page.eval(`!!${docking}`), { what: 'the Settings' });
    await page.eval(`${docking}.click()`);
    await until(() => page.eval(`!!document.querySelector('.workspace.mode-tabs')`), { what: 'panels as tabs' });
    await until(async () => JSON.stringify(await stored()).includes('shell/inspector'), { what: 'the Inspector in the saved layout' });
    await put('layout/one', layout(tree()));
    await until(() => page.eval(`document.querySelectorAll('.pane[data-pane="p1"] .tab').length === 2`), { what: 'the layout without the Inspector' });
    const [x, y] = await at('.pane[data-pane="p1"] .tab:nth-child(2)');
    await press(x, y);
    await wait(700);
    assert.equal(await menu(), 'manual', 'the browser closes an auto popover on the release');
    await mouse('mouseReleased', x, y, { button: 'right' });
    await wait(300);
    assert.equal(await menu(), 'manual');
    assert.equal(await page.eval(`document.activeElement.className`), 'picker-search', 'it can be typed into');
    await page.send('Input.insertText', { text: 'channels' });
    await page.key('Enter');
    await until(async () => (await stored()).a.tabs[1].panel !== 'shell/clock', { what: 'the panel picked for that tab' });
    assert.equal(await page.eval(`document.querySelector('.pane[data-pane="p1"] .tab.active').dataset.tab`), 'p1-t0', 'the tab is not switched to');
  });

  await t.test("a menu ends the press that opened it: a control does not follow a mouse whose release never came", async () => {
    await page.eval(`(() => { const f = document.createElement('sc-fader'); f.id = 'probe'; f.setAttribute('orientation', 'horizontal'); f.style.cssText = 'position:fixed;left:300px;top:300px;width:300px;height:30px;z-index:99'; document.body.append(f); f.value = 0.5; })()`);
    const value = () => page.eval(`document.getElementById('probe').value`);
    await press(450, 315, { button: 'left' });
    await mouse('mouseMoved', 480, 315, { button: 'left', buttons: 1 });
    const held = await value();
    assert.ok(held > 0.5, 'the fader is dragged');
    await page.eval(`document.getElementById('probe').dispatchEvent(new PointerEvent('contextmenu', { bubbles: true, cancelable: true }))`);
    await mouse('mouseMoved', 560, 315);
    assert.equal(await value(), held);
    await mouse('mouseReleased', 560, 315, { button: 'left' });
    await page.eval(`document.getElementById('probe').remove()`);
  });

  await t.test('a knob turns by a drag, and its keys are its own only when the keyboard went to it', async () => {
    await page.eval(`(async () => {
      const box = document.createElement('div');
      box.id = 'probe';
      box.style.cssText = 'position:fixed;left:300px;top:300px;z-index:99;background:#000';
      box.innerHTML = '<button>before</button><sc-knob format="pct" default="0.25" style="display:flex"></sc-knob>';
      document.body.append(box);
      window.knob = box.lastChild;
      knob.value = 0.5;
      window.heard = [];
      for (const type of ['input', 'change']) knob.addEventListener(type, (e) => heard.push(type + ' ' + e.detail.value.toFixed(2)));
      const commands = await import('@studio/commands');
      commands.define({ id: 'probe.next', keys: ['arrowright'] });
      window.offProbe = commands.handle('probe.next', () => heard.push('next'));
    })()`);
    const heard = () => page.eval('heard.splice(0).join()');
    const value = () => page.eval('Number(knob.value.toFixed(3))');
    const [x, y] = await page.eval(`(() => { const r = knob.shadowRoot.querySelector('svg').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    await press(x + 6, y + 6, { button: 'left' });
    assert.equal(await value(), 0.5, 'a press alone does not turn it');
    await mouse('mouseMoved', x + 6, y - 10, { button: 'left', buttons: 1 });
    assert.equal(await value(), 0.6, 'up turns it on');
    await page.eval('knob.value = 0.1');
    assert.equal(await value(), 0.6, 'nobody turns it out of the hand');
    await page.shot('knob');
    await mouse('mouseReleased', x + 6, y - 10, { button: 'left' });
    assert.match(await heard(), /^input 0.60,change 0.60$/);
    await until(async () => (await value()) === 0.1, { what: 'what came from outside meanwhile' });
    await page.key('ArrowRight');
    assert.equal(await heard(), 'next', 'after a drag the arrows are the shortcuts');
    await page.eval(`document.querySelector('#probe button').focus()`);
    await page.key('Tab');
    await page.key('ArrowRight');
    assert.deepEqual([await heard(), await value()], ['input 0.11,change 0.11', 0.11], 'reached with the keyboard, they turn it');
    await page.eval(`knob.dispatchEvent(new MouseEvent('dblclick'))`);
    assert.equal(await value(), 0.25, 'its default');
    await page.eval(`offProbe(); document.getElementById('probe').remove()`);
  });

  await t.test('the color area of the lights takes the main button only', async () => {
    await page.navigate(`${origin}/panel.html?panel=dmx/color`);
    const [x, y, w] = await at('.sf-cpick-sv');
    const dot = () => page.eval(`document.querySelector('.sf-cpick-dot').style.cssText`);
    const before = await dot();
    await press(x + w / 2, y);
    await mouse('mouseMoved', x + w / 4, y - 20);
    assert.equal(await dot(), before, 'right button');
    await mouse('mouseReleased', x + w / 4, y - 20, { button: 'right' });
    await press(x + w / 2, y, { button: 'left', modifiers: 2 });
    assert.equal(await dot(), before, "Ctrl, a Mac's right-click");
    await mouse('mouseReleased', x + w / 2, y, { button: 'left' });
    await press(x + w / 2, y, { button: 'left' });
    const picked = await dot();
    assert.notEqual(picked, before);
    await mouse('mouseMoved', x + w / 4, y, { button: 'left', buttons: 1 });
    assert.notEqual(await dot(), picked, 'and follows it');
    await mouse('mouseReleased', x + w / 4, y, { button: 'left' });
  });

  await t.test("a layer's volume follows the other stations after a right-click", async () => {
    await until(() => put('playout/main/layer/10/producer', { type: 'color', color: '#336699' }).catch(() => false), { what: 'playout to take a layer' });
    await page.navigate(`${origin}/panel.html?panel=playout/layers`);
    const [x, y] = await at('[data-volume]');
    const volume = () => page.eval(`Number(document.querySelector('[data-volume]').value)`);
    await put('playout/main/layer/10/volume', -20);
    const low = await until(async () => ((await volume()) < 0.7 ? volume() : null), { what: 'the slider to follow' });
    await press(x, y); // …and no release
    await put('playout/main/layer/10/volume', 0);
    await until(async () => (await volume()) > low + 0.1, { what: 'the slider to follow after the right-click' });
    await mouse('mouseReleased', x, y, { button: 'right' });
  });

  await t.test('a destructive control asks for a second click', async () => {
    await page.eval(`import('@studio/ui-kit').then(({ Btn, openMenu }) => {
      const seen = (window.seen = { done: 0, row: 0, taken: 0, item: 0 });
      const row = document.createElement('div');
      row.id = 'ask';
      row.style = 'position:fixed;left:300px;top:300px;z-index:9;display:flex;gap:40px;padding:20px';
      row.onclick = () => seen.row++;
      row.ondblclick = () => seen.taken++;
      const menuBtn = Btn({ label: 'Menu', class: 'more', onClick: (e) => (e.stopPropagation(), openMenu(menuBtn, [{ label: 'Delete', confirm: true, onClick: () => seen.item++ }, { label: 'Other' }])) });
      row.append(Btn({ label: 'Clear', class: 'clear', confirm: true, onClick: () => seen.done++ }), menuBtn);
      document.body.append(row);
    })`);
    const seen = () => page.eval('Object.values(window.seen).join()');
    const asks = () => page.eval(`document.querySelector('.confirming')?.textContent ?? null`);
    const hint = () => page.eval(`document.querySelector('.confirm-hint:popover-open')?.textContent ?? null`);
    const [x, y] = await at('#ask .clear');
    const click = (clickCount = 1) => Promise.all(['mousePressed', 'mouseReleased'].map((type) => page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount })));

    await click();
    await click(2); // a double-click
    await wait(300);
    assert.deepEqual([await asks(), await hint(), await seen()], ['Clear', 'Click again to confirm', '0,0,0,0']);
    await page.shot('confirm-button');
    await click();
    assert.deepEqual([await asks(), await hint(), await seen()], [null, null, '1,0,0,0'], 'done once, and nothing reached the row');

    // Taken back: by Escape, by a press elsewhere, by no answer.
    await click();
    await page.key('Escape');
    assert.equal(await asks(), null);
    await click();
    await page.click(x, y + 200);
    assert.equal(await asks(), null);
    await click();
    await wait(4400);
    assert.deepEqual([await asks(), await hint(), await seen()], [null, null, '1,0,0,0']);

    // By keyboard: a held Enter is one press.
    await page.eval(`document.querySelector('#ask .clear').focus()`);
    const enter = (type, autoRepeat = false) => page.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r', autoRepeat } : {}) });
    await enter('keyDown');
    for (let i = 0; i < 8; i++) await wait(60), await enter('keyDown', true);
    await enter('keyUp');
    assert.deepEqual([await asks(), await seen()], ['Clear', '1,0,0,0']);
    await enter('keyDown');
    await enter('keyUp');
    assert.deepEqual([await asks(), await seen()], [null, '2,0,0,0']);

    // A menu stays open for the answer, and takes the question with it when it closes.
    await page.click(...(await at('#ask .more')).slice(0, 2));
    await wait(200);
    const item = (await at('.picker:popover-open .picker-item')).slice(0, 2);
    await page.click(...item);
    assert.deepEqual([await menu(), (await asks())?.trim(), await seen()], ['auto', 'Delete', '2,0,0,0']);
    await page.shot('confirm-menu');
    await page.eval(`document.querySelector('.picker:popover-open').hidePopover()`);
    await until(async () => !(await hint()), { what: 'the question gone with the menu' });
    await wait(300);
    await page.click(...(await at('#ask .more')).slice(0, 2));
    await wait(200);
    await page.confirm(`document.querySelector('.picker:popover-open .picker-item')`);
    assert.deepEqual([await menu(), await seen()], [null, '2,0,0,1']);
    await page.eval(`document.querySelector('#ask').remove()`);
  });

  await t.test("a source's menu in the Compositor outlives the release", async () => {
    await page.navigate(`${origin}/panel.html?panel=shell/library&source=ograf/ograf&path=broadcast`);
    const [left, top] = await at('.lib-item');
    for (const clickCount of [1, 2]) for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x: left + 20, y: top + 20, button: 'left', clickCount });
    await wait(1000);
    await page.navigate(`${origin}/panel.html?panel=ograf/compositor`);
    const [x, y, w, h] = await at('.og-box');
    const box = () => page.eval(`(() => { const r = document.querySelector('.og-box').getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round); })()`);
    await press(x + w / 2 - 14, y + h / 8);
    assert.equal(await menu(), 'manual');
    assert.equal(await page.eval(`document.querySelector('.og-box').classList.contains('sel')`), true, 'the source is selected');
    await mouse('mouseReleased', x + w / 2 - 14, y + h / 8, { button: 'right' });
    await wait(300);
    assert.equal(await menu(), 'manual');
    await closed();
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    await wait(300); // the header grows for the finger
    const before = await box();
    await touch('touchStart', [x + w / 2, y]);
    await until(menu, { what: 'the menu of a long press' });
    await touch('touchMove', [x + w / 2 + 60, y + 30]);
    await touch('touchEnd');
    assert.deepEqual(await box(), before, 'the finger that opened the menu does not drag the source');
    await closed();
  });

  assert.deepEqual(page.errors(), []);
});
