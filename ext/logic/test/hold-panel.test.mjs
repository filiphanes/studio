/**
 * A rule made to hold in the Logic panel, in headless Chromium: the mode, its fades, what the formula gives before it runs, and what
 * it says of an address that cannot be held.
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/logic/test/hold-panel.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { startStation } from '../../../test/helpers/station.mjs';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const VOLUME = 'media/program/volume';

test('Hold: the mode, the fades, the preview and the way back', { timeout: 60_000, skip }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-logic-hold-',
    layout: 'logic',
    width: 760,
    height: 620,
    seed: {
      'layout/logic': { id: 'logic', name: 'Logic', order: 0, tree: { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: 'logic/logic' }], activePanel: 't1' } },
      'logic/rule/duck': { name: 'Duck', enabled: false, in: { hidden: 'lyrics/blank' }, when: { all: [{ value: 'hidden', is: '=', to: true }] }, then: [{ to: VOLUME, formula: '50' }] },
      'lyrics/blank': false,
      [VOLUME]: 80,
    },
    ready: (b) => Promise.all(['logic', 'media', 'lyrics'].map((ext) => until(async () => (await b.kv.fetch(`ext/${ext}/${b.server.name}`).catch(() => null))?.status === 'running', { timeout: 30_000, what: ext }))),
  });
  const js = (fn, ...args) => page.eval(`(${fn})(...${JSON.stringify(args)})`);
  const count = (selector) => js((sel) => [...document.querySelectorAll(sel)].filter((e) => e.checkVisibility()).length, selector);
  const type = (selector, value) => js((sel, v) => {
    const e = document.querySelector(sel);
    e.value = v;
    e.dispatchEvent(new Event('input', { bubbles: true }));
    e.dispatchEvent(new Event('change', { bubbles: true }));
  }, selector, value);
  const mode = (label) => js((l) => [...document.querySelectorAll('.lg-mode .sf-seg-btn')].find((b) => b.textContent === l).click(), label);
  const result = () => js(() => document.querySelector('.lg-target [data-role="result"]')?.textContent);
  const mistake = () => js(() => document.querySelector('.lg-result:not([hidden])')?.textContent ?? '');
  const rule = () => bus.kv.fetch('logic/rule/duck');
  const volume = (want) => until(async () => (await bus.kv.fetch(VOLUME)) === want, { timeout: 8000, what: `the volume at ${want}` });

  await until(() => count('.lg-fn').then((n) => n === 1), { timeout: 20_000, what: 'the rule' });
  const run = () => count('.lg-fn .lg-run').then((n) => n === 1);
  await js(() => document.querySelector('.lg-fn-toggle').click());
  await until(() => count('.lg-builder').then((n) => n === 1), { what: 'the builder' });
  assert.equal(await run(), true);
  assert.equal(await count('.lg-fades'), 0);

  await mode('Hold');
  await until(() => count('.lg-fades .sc-field').then((n) => n === 2), { what: 'the two fades' });
  await until(async () => !(await run()), { what: 'nothing to run by hand' });
  await type('.lg-target .lg-formula', 'under - 30');
  await until(async () => (await result()) === '50', { what: '80 − 30 in the preview' });
  await until(async () => (await rule()).hold === true && (await rule()).then[0].formula === 'under - 30', { what: 'saved' });
  await page.shot('logic-hold');

  // Enabled: it holds while the condition is met, and what the key had comes back.
  await bus.kv.put('logic/rule/duck', { enabled: true }, { merge: true });
  await wait(300);
  assert.equal(await bus.kv.fetch(VOLUME), 80);
  await bus.kv.put('lyrics/blank', true);
  await volume(50);
  await until(async () => (await result()) === '50', { what: 'the preview counts from what is beneath' });
  await bus.kv.put('lyrics/blank', false);
  await volume(80);

  // An address that nobody can hold is named, and following needs no `under`.
  await type('.lg-target [data-role="address"]', 'media/program/file');
  await until(async () => /hold|held/.test(await mistake()), { what: `the address is refused (${await mistake()})` });
  await type('.lg-target [data-role="address"]', VOLUME);
  await until(async () => (await mistake()) === '', { what: 'fine again' });
  await mode('Follow');
  await until(async () => /under/.test(await mistake()), { what: '`under` is not known to a rule that follows' });
});
