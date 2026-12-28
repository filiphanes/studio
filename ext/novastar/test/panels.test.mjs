/**
 * The LED panels in a browser, on a simulated processor: a screen is made, wired by hand and all at once, sent and saved, and what its
 * header shows is what the cards have. SHOTS=<folder> keeps screenshots.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { BIN, CHROME, until } from '../../../test/helpers/browser-harness.mjs';
import { startStation } from '../../../test/helpers/station.mjs';
import { startFake } from './fake-processor.mjs';

const SKIP = (!CHROME && 'no Chromium-based browser found (set CHROME_BIN)') || (!fs.existsSync(BIN) && 'dist/studio-agent not built (cargo dist)');

test('the LED screen is set up in the panels', { timeout: 120_000, skip: SKIP }, async (t) => {
  const fake = await startFake({ cards: { 1: 12, 2: 12 } });
  t.after(() => fake.stop());
  const { bus, page } = await startStation(t, {
    prefix: 'studio-ledpanel-',
    layout: 'led',
    width: 1360,
    height: 820,
    seed: { 'config/ext/novastar': { enabled: true } },
    ready: (bus) => until(async () => (await bus.kv.fetch(`ext/novastar/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 20_000, what: 'running' }),
  });
  const text = () => page.eval('document.body.innerText');
  const shot = async (name) => process.env.SHOTS && fs.writeFileSync(path.join(process.env.SHOTS, `${name}.png`), Buffer.from((await page.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  const js = (code) => page.eval(`(async () => { ${code} })()`);
  /** Presses a button by its words. */
  const press = (label) =>
    until(() => js(`const b = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)} && b.offsetParent); if (!b || b.disabled) return false; b.click(); return true;`), { what: `the button ${label}` });
  const fill = (root, values) => js(`const all = [...document.querySelectorAll('${root} input')]; ${JSON.stringify(values)}.forEach((v, i) => { all[i].value = v; all[i].dispatchEvent(new Event('input', { bubbles: true })); });`);
  /** The middle of cabinets on the page. */
  const middles = (...indexes) => js(`return ${JSON.stringify(indexes)}.map((i) => { const r = document.querySelector('.nv-w-wall rect[data-i="' + i + '"]').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; });`);
  const stroke = async (points) => {
    const mouse = (type, [x, y], buttons) => page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: 1 });
    await mouse('mousePressed', points[0], 1);
    for (const point of points.slice(1)) await mouse('mouseMoved', point, 1);
    await mouse('mouseReleased', points.at(-1), 0);
  };

  // A processor by its address.
  await until(async () => (await text()).includes('No LED processor is set'), { timeout: 20_000, what: 'the form' });
  await shot('1-setup');
  await fill('.nv-setup form', [fake.address, 'Wall']);
  await js(`document.querySelector('.nv-setup form').requestSubmit()`);
  const id = await until(async () => [...(await bus.kv.fetchAll('channel/novastar/*')).keys()][0]?.split('/')[2], { what: 'the record' });
  const at = (name) => bus.kv.fetch(`novastar/${id}/${name}`).catch(() => undefined);
  const layout = async () => (await at('layout'))?.cabinets ?? [];
  await until(async () => (await at('status'))?.state === 'online', { timeout: 20_000, what: 'online' });

  // Cabinets, then a cable over some of them by hand.
  await press('Add');
  await fill('.nv-w-form', [6, 4, 128, 128]);
  await js(`document.querySelector('.nv-w-form').requestSubmit()`);
  await until(async () => (await layout()).length === 24, { what: '24 cabinets' });
  await until(() => js(`return document.querySelectorAll('.nv-w-wall rect[data-i]').length === 24`), { what: 'drawn' });
  await press('Wire');
  for (const i of [0, 1, 2, 8, 7, 6]) {
    const before = (await layout()).filter((c) => c.port).length;
    await stroke(await middles(i));
    await until(async () => (await layout()).filter((c) => c.port).length === before + 1, { what: `cabinet ${i} on the cable` });
  }
  await until(async () => (await layout()).filter((c) => c.port === 1).length === 6, { what: 'a cable by hand' });
  assert.deepEqual((await layout()).slice(0, 9).map((c) => (c.port ? `${c.port}·${c.card}` : '')), ['1·1', '1·2', '1·3', '', '', '', '1·6', '1·5', '1·4']);
  await shot('2-wired-by-hand');

  // All at once by a pattern, off again, by another, and to the processor.
  const pattern = (name) => until(() => js(`const b = document.querySelector('[data-pattern="${name}"]'); if (!b?.offsetParent || b.disabled) return false; b.click(); return true;`), { what: name });
  const order = async () => (await layout()).slice(0, 12).map((c) => c.card ?? 0).join(' ');
  await pattern('topLeft-rows-straight');
  await until(async () => (await order()) === '1 2 3 4 5 6 7 8 9 10 11 12', { what: 'every row the same way' });
  await pattern('none');
  await until(async () => (await layout()).every((c) => !c.port), { what: 'all disconnected' });
  // A box selects, and connects nothing; a pattern then wires those alone, on the chosen port.
  await stroke(await middles(1, 8));
  await until(() => js(`return document.querySelectorAll('.nv-w-wall .mark.sel').length === 4`), { what: 'four selected' });
  assert.ok((await layout()).every((c) => !c.port));
  await js(`document.querySelector('[data-port="1/2"]').click()`);
  await pattern('topLeft-rows-snake');
  await until(async () => (await layout()).filter((c) => c.port === 2).length === 4, { what: 'the selected ones wired' });
  assert.deepEqual((await layout()).flatMap((c, i) => (c.port ? [`${i}:${c.port}·${c.card}`] : [])), ['1:2·1', '2:2·2', '7:2·4', '8:2·3']);
  await shot('2a-selected');
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await until(() => js(`return !document.querySelector('.nv-w-wall .mark.sel')`), { what: 'none selected' });
  await pattern('topLeft-rows-snake');
  await until(async () => (await order()) === '1 2 3 4 5 6 12 11 10 9 8 7', { what: 'a snake' });
  await shot('2b-patterns');
  await press('Wire');
  // They fit on one port, which has 12 cards here: the rest goes to port 2.
  await stroke(await middles(0));
  await bus.kv.put(`novastar/${id}/layout`, { cabinets: (await layout()).map((c, i) => ({ ...c, port: i < 12 ? 1 : 2, card: (i % 12) + 1 })) });
  await shot('3-arranged');
  const confirm = async (label) => {
    await until(() => js(`const b = [...document.querySelectorAll('.tb-btn')].find((b) => b.textContent.trim() === ${JSON.stringify(label)}); if (!b || b.disabled) return false; b.click(); await new Promise((r) => setTimeout(r, 400)); b.click(); return true;`), { what: label });
  };
  await confirm('Send');
  await until(async () => (await at('status')).unsaved === true, { timeout: 30_000, what: 'sent' });
  assert.equal((await at('device')).cabinets.length, 24);
  await confirm('Save');
  await until(async () => (await at('status')).unsaved === false, { timeout: 30_000, what: 'saved' });

  // The processor's picture on this screen of 768 × 512: as large as the input, around all cabinets, aligned, and by a number.
  const layer = async () => { const l = await at('layer'); return [l.x, l.y, l.width, l.height].join(' '); };
  const place = (name) => until(() => js(`const b = document.querySelector('button[data-layer="${name}"]'); if (!b?.offsetParent || b.disabled) return false; b.click(); return true;`), { what: name });
  await press('Layer');
  await js(`const n = document.querySelector('input[data-input=width]'); n.value = 1280; n.dispatchEvent(new Event('change', { bubbles: true }));`);
  await until(async () => (await at('layout')).screen?.width === 1280, { what: 'the size of the input' });
  // The hub has the size a moment before the panel, so it is pressed until it counts.
  await until(async () => (await place('same'), (await layer()) === '0 0 1280 1080'), { what: '1:1' });
  await js(`const n = document.querySelector('input[data-input=width]'); n.value = 1920; n.dispatchEvent(new Event('change', { bubbles: true }));`);
  await until(async () => (await at('layout')).screen.width === 1920, { what: 'Full HD again' });
  await until(async () => (await place('fit'), (await layer()) === '-72 0 912 512'), { what: 'around all cabinets' });
  await place('top-left');
  await until(async () => (await layer()) === '0 0 912 512', { what: 'aligned' });
  await js(`const n = document.querySelector('input[data-layer=y]'); n.value = -20; n.dispatchEvent(new Event('change', { bubbles: true }));`);
  await until(async () => (await layer()) === '0 -20 912 512', { what: 'moved by a number' });
  await shot('3b-picture');
  await press('Layer');

  // What is used in the show, in the header, and a card that is gone.
  await press('Test');
  await until(() => js(`return !!document.querySelector('.nv-live-tests:popover-open')`), { what: 'the test pictures' });
  await until(() => js(`const b = document.querySelector('[data-test=red]'); if (b.disabled) return false; b.click(); return true;`), { what: 'red' });
  await until(() => fake.card(2, 12, 0x02000101)[0] === 2, { what: 'red on the cards' });
  await until(() => js(`return document.querySelector('[data-test=red]').classList.contains('is-active')`), { what: 'red is lit' });
  await shot('4a-tests');
  await js(`document.querySelector('.nv-live-tests').hidePopover()`);
  await until(() => js(`return [...document.querySelectorAll('.tb-btn.active')].some((b) => b.textContent.trim() === 'Red')`), { what: 'the button says which' });
  fake.dead.add('2/5');
  await js(`const n = document.querySelector('.nv-live-level input'); n.value = 40; n.dispatchEvent(new Event('input', { bubbles: true }));`);
  await until(() => fake.card(1, 1, 0x02000001)[0] === 102, { what: '40 % on the cards' });
  await js(`[...document.querySelectorAll('.tb-btn')].find((b) => b.textContent.trim() === '40%').focus()`);
  await until(() => js(`return !!document.querySelector('.nv-live-level:popover-open')`), { what: 'the slider under its button' });
  await shot('4b-brightness');
  const widths = await js(`const label = document.querySelector('.nv-live-dimmer .tb-label'), was = label.textContent;
    const all = ['—', '5%', '40%', '100%'].map((text) => ((label.textContent = text), label.parentElement.offsetWidth)); label.textContent = was; return all;`);
  assert.equal(new Set(widths).size, 1, `the button keeps its width: ${widths}`);
  await js(`document.activeElement.blur()`);
  await until(() => js(`return !document.querySelector('.nv-live-level:popover-open')`), { what: 'the slider is gone' });
  // A menu does not open again in the moment after it closed, so its button is pressed until it does.
  const display = (from, to) =>
    until(() => js(`const named = (all, name) => [...document.querySelectorAll(all)].find((b) => b.textContent.trim() === name);
      const item = named('.picker:popover-open .picker-item', '${to}'); if (item) { item.click(); return true; }
      if (!document.querySelector('.picker:popover-open')) named('.tb-btn', '${from}')?.click(); return false;`), { what: `${to} in the menu` });
  await display('Normal', 'Black');
  await until(() => fake.card(1, 1, 0x02000100)[0] === 0xff, { what: 'black' });
  await until(() => js(`return [...document.querySelectorAll('.tb-btn.active')].some((b) => b.textContent.trim() === 'Black')`), { what: 'black is lit' });
  await display('Black', 'Normal');
  await until(() => fake.card(1, 1, 0x02000100)[0] === 0, { what: 'normal' });

  // Stats checks the cards, and says in the picture how they are.
  const stat = () => js(`return [...document.querySelectorAll('.nv-w-wall text.stat')].map((n) => (n.classList.contains('warn') ? '!' : '') + n.textContent)`);
  assert.deepEqual(await stat(), []);
  fake.pokeCard(1, 1, 0x0a000001, [150]);
  await press('Stats');
  await until(async () => (await stat())[0] === '!75 °C', { timeout: 30_000, what: 'the hot card in the picture' });
  assert.ok(!(await stat()).includes('!offline'), 'the cards that answered are shown while the dead one is waited for');
  const button = () => js(`const b = document.querySelector('.tb-btn[aria-busy]'); return [b.getAttribute('aria-busy'), !!b.querySelector('.spinner'), !!b.querySelector('.sc-ico'), / of 24$/.test(b.title), b.offsetWidth]`);
  const busy = await button();
  assert.deepEqual(busy.slice(0, 4), ['true', true, false, true], 'the check is seen in its button');
  assert.ok(!/Check the cards: /.test(await text()), 'and in no banner');
  await shot('4c-checking');
  await until(async () => (await stat()).includes('!offline'), { timeout: 30_000, what: 'the dead card' });
  const seen = await stat();
  assert.ok(seen.includes('5 V') && seen.includes('!3 err'), seen.join(', '));
  await until(() => js(`return document.querySelectorAll('.nv-w-wall .mark.gone').length === 1`), { what: 'the dead card in the picture' });
  await until(async () => (await text()).includes('23 of 24 answered'), { what: 'the summary' });
  await until(async () => (await button())[0] === 'false', { what: 'the end of the check' });
  assert.deepEqual(await button(), ['false', false, true, false, busy[4]], 'its icon is back, and its width was the same');
  await shot('4-stats');
  await press('Stats');
  await until(async () => (await stat()).length === 0, { what: 'without stats' });

  // One selected: its fields, and moving it with the keys.
  await stroke(await middles(23));
  await until(() => js(`return document.querySelectorAll('.nv-w-foot input').length === 4`), { what: 'the fields' });
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
  await until(async () => (await layout())[23].x === 5 * 128 + 1, { what: 'moved by one pixel' });
  await shot('5-selected');

  // The rectangle behind the cabinets is what the processor puts out. A cabinet can be dragged out of it, and the view follows.
  const behind = () => js(`const r = document.querySelector('.nv-w-wall rect.screen'); return ['x', 'y', 'width', 'height'].map((n) => r.getAttribute(n)).join(' ')`);
  assert.equal(await behind(), await layer());
  const [[x, y]] = await middles(23);
  await stroke([[x, y], [x + 200, y + 100], [x + 900, y + 700]]);
  await until(async () => { const c = (await layout())[23]; return c.x > 912 && c.x <= 1920 - 128 && c.y > 512 && c.y <= 1080 - 128; }, { what: 'outside of the output' });
  assert.equal(await behind(), await layer());
  await shot('5b-moved');

  // Back to what the processor has, from the menu; a copy of it in a file; and, from the header, the form for cabinet files.
  const menu = async (label, twice = false) => {
    await js(`[...document.querySelectorAll('.pane-toolbar [title="More"], .tb-btn[title="More"]')][0].click();`);
    await until(() => js(`const b = [...document.querySelectorAll('[popover] button')].find((b) => b.textContent.includes(${JSON.stringify(label)})); if (!b || b.disabled) return false; b.click(); ${twice ? 'await new Promise((r) => setTimeout(r, 400)); b.click();' : ''} return true;`), { what: label });
  };
  await menu('Back to what the processor has', true);
  await until(async () => (await layout())[23].x === 5 * 128, { what: 'the change dropped' });
  await menu('Save a copy of the arrangement');
  const files = () => js(`return (await (await fetch('/files/novastar/arrangements/')).text())`);
  await until(async () => /Wall .*\.scr/.test(await files()), { what: 'the copy' });
  // One tool at a time: each opens its bar in place of the other's, all of one height.
  const bars = () => js(`return [...document.querySelectorAll('.nv-w-bar.tool')].filter((b) => b.offsetParent).map((b) => b.offsetHeight)`);
  const heights = [];
  for (const tool of ['Wire', 'Layer', 'Add', 'Cards']) {
    await press(tool);
    const open = await bars();
    assert.equal(open.length, 1, tool);
    heights.push(open[0]);
    if (tool === 'Add') await shot('6a-add');
  }
  assert.equal(new Set(heights).size, 1, heights.join(', '));
  await until(async () => js(`return !!document.querySelector('[data-program=selected]')`), { what: 'the form for cabinet files' });
  await shot('6-program');
});
