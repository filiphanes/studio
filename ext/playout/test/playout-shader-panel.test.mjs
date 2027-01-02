/**
 * A shader input in the browser: its form has the shader's own parameters, which follow the file that is picked.
 *
 *   node test/run.mjs ext/playout/test/playout-shader-panel.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { CHROME, until } from '../../../test/helpers/browser-harness.mjs';
import { startStation } from '../../../test/helpers/station.mjs';

test('the Inspector shows the parameters of a shader, and those of another one once it is picked', { timeout: 90_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined }, async (t) => {
  const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}-t`, panel }], activePanel: `${id}-t` });
  const KEY = 'playout/input/bg';
  const { bus, page } = await startStation(t, {
    prefix: 'studio-playout-shader-',
    layout: 'shader',
    seed: {
      'config/ext/playout': { enabled: true },
      'layout/shader': { id: 'shader', name: 'Shader', order: 0, tree: { type: 'split', id: 's1', direction: 'horizontal', ratio: 0.5, a: pane('p1', 'playout/inputs'), b: pane('p2', 'shell/inspector') } },
      [KEY]: { name: 'Background', order: 0, kind: 'shader', shader: '/ext/playout/shaders/flow.fs' },
    },
  });
  const form = `document.querySelector('.px [data-inspector-record="${KEY}"]')`;
  const says = (text) => page.eval(`${form}?.textContent.includes(${JSON.stringify(text)}) === true`);
  await until(() => page.eval(`!!document.querySelector('.pi-tbl .pi-name')`), { timeout: 20_000, what: 'the input row' });
  await page.eval(`document.querySelector('.pi-tbl .pi-name').click()`);
  await until(() => says('Contrast'), { timeout: 10_000, what: 'the parameters of the shader' });
  await page.shot('shader-flow');

  // Another shader, from the menu behind the file field.
  await page.eval(`${form}.querySelector('[id$="-shader"]').closest('.sc-row, .sc-field, label, div').parentElement.querySelector('button[title], .sc-mini, button').click()`);
  await until(() => page.eval(`[...document.querySelectorAll('.picker .picker-item')].some((e) => e.textContent.trim() === 'beams.fs')`), { timeout: 10_000, what: 'the included shaders' });
  await page.shot('shader-menu');
  await page.eval(`[...document.querySelectorAll('.picker .picker-item')].find((e) => e.textContent.trim() === 'beams.fs').click()`);
  await until(async () => (await bus.kv.fetch(KEY)).shader === '/ext/playout/shaders/beams.fs', { what: 'the picked file' });
  await until(() => says('Softness'), { timeout: 10_000, what: 'the parameters of the other shader' });
  assert.equal(await says('Contrast'), false);
  await page.shot('shader-beams');

  const set = (id, value) =>
    page.eval(`(() => {
      const el = ${form}.querySelector('[id$="-params-${id}"]');
      el.focus(); el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); el.blur();
    })()`);
  await set('reach', '2.5');
  await until(async () => (await bus.kv.fetch(KEY)).params?.reach === 2.5, { what: 'the parameter in the record' });
  await set('center-x', '0.25');
  await until(async () => (await bus.kv.fetch(KEY)).params?.center?.x === 0.25, { what: 'one axis of the point' });
  const { params } = await bus.kv.fetch(KEY);
  assert.equal(params.reach, 2.5, 'the other values stay');
  assert.deepEqual(page.errors(), [], `console errors: ${JSON.stringify(page.errors())}`);
});
