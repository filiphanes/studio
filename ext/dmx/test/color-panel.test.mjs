/**
 * The Color panel in headless Chromium against a real hub and dmx-host: the studio's picker programs the selected fixtures, and
 * a reload of the page finds them selected again.
 *   HUB_BIN=dist/studio-agent node --test ext/dmx/test/color-panel.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { startStation } from '../../playout/test/helpers/browser-harness.mjs';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const demo = Object.entries(JSON.parse(fs.readFileSync(new URL('../demo.show.json', import.meta.url), 'utf8')).records);
const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel, state: {} }], activePanel: `${id}t` });
const split = (id, direction, ratio, a, b) => ({ type: 'split', id, direction, ratio, a, b });
const tree = split('s', 'horizontal', 0.7, split('s1', 'horizontal', 0.5, split('s2', 'vertical', 0.5, pane('p1', 'dmx/fixtures'), { type: 'pane', id: 'p2', tabs: [{ id: 'p2t', panel: 'dmx/cues', state: { tables: [1] } }], activePanel: 'p2t' }), pane('p3', 'dmx/color')), pane('p4', 'shell/inspector'));

test('the picker programs the selected fixtures; a reload keeps them selected', { timeout: 60_000, skip }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-color-',
    layout: 'desk',
    width: 1300,
    height: 760,
    seed: { 'config/ext/dmx': { enabled: true }, 'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree }, ...Object.fromEntries(demo.map(([k, v]) => [`dmx/${k}`, v])) },
    ready: (b) => until(async () => (await b.kv.fetch('dmx/status').catch(() => null))?.compiled, { timeout: 30_000, what: 'the lighting engine' }),
  });
  const sees = (js, what) => until(() => page.eval(js), { timeout: 8000, interval: 30, what });
  const box = (js) => page.eval(`(() => { const r = ${js}.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; })()`);
  const click = async (js, modifiers = 0) => {
    await sees(`!!${js}`, js);
    const [x, y, w, h] = await box(js);
    for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x: x + w / 2, y: y + h / 2, button: 'left', clickCount: 1, modifiers });
  };
  const levels = async (fixture) => Promise.all([2, 3, 4].map((ct) => bus.kv.fetch(`dmx/programmer/${fixture}/0/${ct}`).catch(() => undefined)));
  const holds = (want, what) =>
    until(async () => { const all = await Promise.all([3, 4].map(levels)); return all.every((l) => l.every((v, i) => Math.abs(v - want[i]) < 1e-6)); }, { timeout: 5000, interval: 30, what }).catch(async (err) => assert.fail(`${err.message}: ${JSON.stringify(await Promise.all([3, 4].map(levels)))}`));
  const tile = (name) => `[...document.querySelectorAll('.sc-tile')].find((e) => e.querySelector('.sc-tile-label, b, span')?.closest('.sc-tile').textContent.includes('${name}'))`;
  const picked = `[...document.querySelectorAll('.sc-tile.is-sel')].map((e) => e.dataset.id).join()`;
  const stage = (hex) => `document.querySelector('.dmx-col .sf-cpick-sw[data-color="${hex}"]')`;
  const hex = `document.querySelector('.dmx-col .sf-cpick-hex')`;
  const inspector = (text) => sees(`document.querySelector('.dmx-insp')?.textContent.includes('${text}')`, `the Inspector on ${text}`);
  const type = async (text) => {
    for (const c of text) await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: c, text: c });
  };

  await click(tile('3 - RGB Spot'));
  await click(tile('4 - RGB Spot 2'), 8);
  await sees(`${picked} === '3,4'`, 'two fixtures selected');
  await click(stage('#0000ff'));
  await holds([0, 0, 1], 'a stage color');
  await page.shot('color');

  // The square, with the color unrounded: half of a hue is no step of 1/255.
  const [x, y, w, h] = await box(`document.querySelector('.dmx-col .sf-cpick-sv')`);
  await page.mouse('mousePressed', x + w - 5, y + 1);
  await page.mouse('mouseMoved', x + w / 3, y + h / 3);
  await page.mouse('mouseReleased', x + w / 3, y + h / 3, { buttons: 0 });
  await until(async () => { const [r, g, b] = await levels(3); return Math.abs(b - 2 / 3) < 0.01 && Math.abs(r - 4 / 9) < 0.01 && Math.abs(r - g) < 1e-9; }, { timeout: 3000, what: 'the point of the square' }).catch(async (err) => assert.fail(`${err.message}: ${await levels(3)}`));

  // Text: the lights do not run through #ff8 on the way to a longer one, and Enter takes the short form.
  const before = await levels(3);
  await page.eval(`(${hex}.focus(), ${hex}.select())`);
  await type('#f80');
  await wait(200);
  assert.deepEqual(await levels(3), before, 'half a text is no color');
  await page.key('Enter');
  await holds([1, 0x88 / 255, 0], 'the typed color');
  assert.equal(await page.eval(`${hex}.value`), '#ff8800');
  await page.eval(`${hex}.blur()`);
  await sees(`document.querySelector('.dmx-col .recent .sf-cpick-sw').dataset.color === '#ff8800'`, 'the color among the recent ones');

  // A reload of the page: the same fixtures, their color in the picker, and the next pick is for them.
  const reload = async () => {
    await page.eval(`window.old = true`);
    await page.reload();
    await sees(`!window.old && !!document.querySelector('.dmx-col')`, 'the new page');
  };
  await inspector('Fixture 3–4');
  await reload();
  await sees(`${picked} === '3,4'`, 'the fixtures after a reload');
  await inspector('Fixture 3–4');
  await sees(`${hex}.value === '#ff8800'`, 'the programmed color in the picker');
  await click(stage('#00ff00'));
  await holds([0, 1, 0], 'a pick after the reload');
  await page.shot('color-reloaded');

  // With a cue in the Inspector the fixtures stay the programmer's, over a reload too.
  await click(`[...document.querySelectorAll('.sc-tbl-body .sc-tbl-row')].find((e) => e.textContent.includes('RGB spots red'))`);
  await inspector('RGB spots red');
  await reload();
  await inspector('RGB spots red');
  await sees(`${picked} === '3,4'`, 'the fixtures beside the cue');
  await click(stage('#ff0000'));
  await holds([1, 0, 0], 'a pick for the fixtures beside the cue');

  // In docked tabs the panel has no bar.
  await page.eval(`localStorage.setItem('studio.mode', 'tabs')`);
  await reload();
  await sees(`!!document.querySelector('.pane-tabs')`, 'the tabs');
  assert.equal(await page.eval(`document.querySelector('.dmx-col').closest('.pane').querySelector('.pane-header').offsetHeight`), 0);
});
