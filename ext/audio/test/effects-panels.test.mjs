/**
 * The Effects panel, and the graphic equaliser wherever a desk has one, in headless Chromium against desks on loopback.
 *   HUB_BIN=dist/studio-agent node --test ext/audio/test/effects-panels.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { startStation } from '../../playout/test/helpers/browser-harness.mjs';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { startDesk as startOsc } from './fake-osc.mjs';
import { startSq } from './fake-sq.mjs';
import { startDesk as startWing } from './fake-wing.mjs';
import { deskSeed } from './hub.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel }], activePanel: `${id}t` });
const near = (got, want, by, what = '') => assert.ok(Math.abs(got - want) <= by, `${what} ${got}, not ${want}`);

async function open(t, type, desk, tree, size) {
  t.after(() => desk.stop());
  const station = await startStation(t, {
    prefix: `studio-effects-${type}-`,
    layout: 'desk',
    ...size,
    seed: { ...deskSeed({ desk: { type, address: desk.address } }), 'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree } },
    ready: (bus) => until(async () => (await bus.kv.fetch('audio/desk/status').catch(() => null))?.state === 'online', { timeout: 30_000, what: 'the desk' }),
  });
  const { page } = station;
  const q = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
  const touch = (type_, points) => page.send('Input.dispatchTouchEvent', { type: type_, touchPoints: points.map(([id, x, y]) => ({ id, x, y })) });
  const at = (selector) => page.eval(`(() => { const e = ${q(selector)}; e.scrollIntoView({ block: 'nearest', inline: 'nearest' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  return {
    ...station,
    q,
    touch,
    at,
    shows: (js, what) => until(() => page.eval(js), { timeout: 10_000, interval: 50, what }),
    click: (selector) => page.eval(`${q(selector)}.click()`),
    text: (selector) => page.eval(`${q(selector)}?.textContent`),
    async hold(selector, ms = 1200) {
      const [x, y] = await at(selector);
      await touch('touchStart', [[1, x, y]]);
      await wait(ms);
      await touch('touchEnd', []);
    },
  };
}
const pick = (q, selector, value) => `(() => { const s = ${q(selector)}; s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change')); })()`;

test('X32: a unit’s effect, another model by a hold, and its graphic equaliser by touch', { timeout: 60_000, skip }, async (t) => {
  const desk = await startOsc('x32');
  desk.quiet('/ch/10/config/name', 'Pastor');
  desk.quiet('/ch/10/insert/sel', 9); // FX5L
  const { page, bus, q, shows, click, text, hold, touch, at } = await open(t, 'x32', desk, pane('p1', 'audio/effects'), { width: 1100, height: 760 });
  await shows(`document.querySelectorAll('.we-slot').length === 8 && ${q('[data-slot="1"] span')}.textContent === 'Hall Reverb'`, 'the units');
  await shows(`${q('[data-slot="5"] small')}.textContent === 'Pastor'`, 'where the fifth is inserted');
  await shows(`document.querySelectorAll('.wc-sec .sf-slider').length >= 12 && ${q('[data-section=feed]')}`, 'the reverb');
  assert.deepEqual(await page.eval(`['.wy', '[data-load]'].map((s) => document.querySelector(s).checkVisibility())`), [false, false]);
  // What comes out of each, and both sides of the open one.
  for (const [at_, v] of [[0, 0.5], [1, 0.25], [2, 0.1], [3, 0.1], [4 * 4 + 2, 0.7]]) desk.level('/meters/9', at_, v);
  const scale = (selector) => `Number(/scaleX\\((.*)\\)/.exec(${q(selector)}.style.transform)?.[1] ?? 0)`;
  await shows(`${scale('[data-slot="5"] .wf-meter > i')} > 0.9 && ${scale('[data-slot="2"] .wf-meter > i')} === 0`, 'the fifth is heard');
  assert.deepEqual((await page.eval(`[...document.querySelectorAll('.we-levels .wf-meter > i')].map((e) => Number(/scaleX\\((.*)\\)/.exec(e.style.transform)[1]))`)).map((v) => Math.round(v * 60 - 60)), [-6, -12, -20, -20]);
  assert.equal(await page.eval(`${q('.we-takes')}.checkVisibility()`), false, 'a reverb takes nothing away');
  await page.shot('effects-reverb');
  assert.deepEqual(desk.sets, [], 'looking changes nothing');

  // Another model: chosen first, loaded only by a hold.
  await page.eval(pick(q, '.we-head select', 'DLY'));
  await shows(`!${q('[data-load]')}.hidden && /Stereo Delay/.test(${q('[data-load]')}.textContent)`, 'the question');
  await click('[data-load]');
  await wait(300);
  assert.equal(desk.get('/fx/1/type'), 0, 'a press is not enough');
  await hold('[data-load]');
  await until(() => desk.get('/fx/1/type') === 10, { what: 'the delay on the desk' });
  await shows(`${q('[data-slot="1"] span')}.textContent === 'Stereo Delay' && ${q('[data-load]')}.hidden && [...document.querySelectorAll('.wc-sec select')].some((s) => [...s.options].some((o) => o.text === '3/8'))`, 'its settings');

  // A combinator: its five bands while its own meter shows them, and otherwise why there are none.
  for (const [at_, v] of [[0, 0.5], [2, 1], [4, 2]]) desk.level('/meters/14', at_, v);
  desk.change('/fx/1/type', 39);
  await shows(`${q('.we-takes')}.checkVisibility() && ${q('.we-takes')}.textContent === '12345' && [...document.querySelectorAll('.we-takes i')].map((e) => Math.round(Number(/scaleX\\((.*)\\)/.exec(e.style.transform)?.[1] ?? 0) * 24)).join() === '3,6,12,0,0'`, 'the bands');
  await page.shot('effects-combinator');
  desk.change('/fx/1/par/29', 2);
  await shows(`!${q('.we-takes')}.checkVisibility() && /GR/.test(${q('.we-levels .sc-hint')}.textContent) && ${q('.we-levels .sc-hint')}.checkVisibility()`, 'why there are none');

  // The dual graphic equaliser: a tap moves nothing, two fingers move two bands.
  await click('[data-slot="5"]');
  await shows(`document.querySelectorAll('.wz').length === 2 && document.querySelectorAll('.wz-band').length === 62`, 'both sides');
  assert.match(await text('.we-uses'), /CH 10 · Pastor/);
  desk.sets.length = 0;
  const band = (side, hz) => `[data-section=${side}geq] [data-hz="${hz}"]`;
  const [x1, y1] = await at(band('a', 250));
  const [x2] = await at(band('a', 2500));
  await touch('touchStart', [[1, x1, y1 - 60]]);
  await touch('touchEnd', []);
  await wait(200);
  assert.deepEqual(desk.sets, []);
  await touch('touchStart', [[1, x1, y1], [2, x2, y1]]);
  for (const d of [6, 20, 40, 60]) await touch('touchMove', [[1, x1, y1 + d], [2, x2, y1 - d / 2]]);
  await touch('touchEnd', []);
  await until(() => desk.get('/fx/5/par/12') < 0.45 && desk.get('/fx/5/par/22') > 0.5, { what: 'both bands' });
  await wait(300);
  assert.deepEqual([...new Set(desk.sets.map((s) => s.address))].sort(), ['/fx/5/par/12', '/fx/5/par/22']);
  const onDesk = () => Math.round((desk.get('/fx/5/par/12') * 30 - 15) * 2) / 2;
  await until(async () => (await page.eval(`${q(band('a', 250))}.querySelector('input').getAttribute('aria-valuetext')`)) === `${onDesk().toFixed(1)} dB`, { what: 'the panel and the desk at the same level' });
  const db = onDesk();
  assert.ok(db < 0 && db > -12, `${db}`);
  await page.eval(`${q(`${band('a', 250)} input`)}.focus()`);
  await shows(`${q('.wz output')}.textContent === '250 Hz ${db.toFixed(1)} dB'`, 'the readout');
  await page.shot('effects-geq');

  // Keys: beside, and by a step.
  const key = (selector, k) => page.eval(`${q(selector)}.dispatchEvent(new KeyboardEvent('keydown', { key: '${k}', bubbles: true, cancelable: true }))`);
  await key(`${band('a', 250)} input`, 'ArrowRight');
  assert.equal(await page.eval(`document.activeElement.closest('.wz-band').dataset.hz`), '315');
  await key(`${band('a', 315)} input`, 'ArrowUp');
  await until(() => Math.abs(desk.get('/fx/5/par/13') - 15.5 / 30) < 0.001, { what: 'half a decibel' });

  // Flat holds, touches one side only, and can be taken back.
  desk.quiet('/fx/5/par/44', 0.7);
  await hold('[data-section=ageq] [data-flat]');
  await until(() => desk.get('/fx/5/par/12') === 0.5 && desk.get('/fx/5/par/13') === 0.5 && desk.get('/fx/5/par/22') === 0.5, { what: 'flat' });
  near(desk.get('/fx/5/par/44'), 0.7, 0.001);
  await shows(`!${q('[data-section=ageq] [data-back]')}.hidden`, 'the way back');
  await hold('[data-section=ageq] [data-back]');
  await until(() => Math.abs(desk.get('/fx/5/par/12') - (db + 15) / 30) < 0.001 && desk.get('/fx/5/par/22') > 0.5, { what: 'the bands as before' });

  // A strip it is inserted in opens in Channel: the selection of the layout.
  assert.equal(await page.eval(`document.querySelectorAll('.we-uses .sc-btn').length`), 1);
  assert.ok((await bus.kv.fetchAll('audio/desk/def/rack/*')).size >= 1);
  assert.deepEqual(desk.unknown, []);
  assert.deepEqual(page.errors(), []);
});

test('Wing: an effect kept as a preset and put on another unit; a phone’s width', { timeout: 60_000, skip }, async (t) => {
  const desk = await startWing();
  desk.quiet('/fx/2/1k', -6);
  const { page, bus, q, shows, click, text, hold } = await open(t, 'wing', desk, pane('p1', 'audio/effects'), { width: 390, height: 780 });
  await shows(`document.querySelectorAll('.we-slot').length === 16`, 'the units');
  // The five bands of the combinator.
  for (const [i, word] of [-5 * 256, -6 * 256, -9 * 256, -8 * 256, 1365, 2731, 0, 4096, 683].entries()) desk.effect(1, i, word);
  await bus.kv.put('audio/desk/rack/1/model', 'C5-CMB');
  await shows(`${q('.we-takes')}.checkVisibility() && [...document.querySelectorAll('.we-takes i')].map((e) => Math.round(Number(/scaleX\\((.*)\\)/.exec(e.style.transform)?.[1]) * 24)).join() === '4,8,0,12,2'`, 'what each band takes away');
  await page.shot('effects-bands');
  await click('[data-slot="2"]');
  await shows(`!${q('.we-takes')}.checkVisibility() && document.querySelectorAll('.wz-band').length === 31 && ${q('[data-hz="1000"] input')}.value === '-6'`, 'the equaliser');
  await page.shot('effects-phone');
  assert.equal(await page.eval(`document.documentElement.scrollWidth <= innerWidth`), true, 'only the bands scroll sideways');

  await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => /^(Copy this effect|Kopírovať tento efekt)/.test(b.title)).click()`);
  await shows(`document.querySelectorAll('.wy [data-pick]').length === 15`, 'the other units');
  await page.eval(`[...document.querySelectorAll('.wy .sc-btn')].find((b) => /^(Save as preset|Uložiť ako predvoľbu)/.test(b.textContent)).click()`);
  await shows(`${q('.sc-prompt input')}?.value === 'GEQ'`, 'its name');
  await page.eval(`(() => { const i = ${q('.sc-prompt input')}; i.value = 'Hall ring'; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
  const presets = async () => [...(await bus.kv.fetchAll('config/audio/presets/*')).values()];
  await until(async () => (await presets()).length === 1, { what: 'the preset' });
  const [preset] = await presets();
  assert.deepEqual([preset.name, preset.desk, preset.values.model, preset.values['par/geq/1000']], ['Hall ring', 'wing', 'GEQ', -6]);
  assert.ok(Object.keys(preset.values).every((leaf) => /^(model|mix|par\/.+)$/.test(leaf)), 'nothing of what feeds it');

  await click('[data-pick="rack/9"]');
  await page.shot('effects-copy');
  assert.match(await text('[data-copy]'), /EFFECT 9/, 'the unit, not what it holds');
  await hold('[data-copy]');
  await until(() => desk.get('/fx/9/mdl') === 'GEQ' && desk.get('/fx/9/1k') === -6, { what: 'the copy' });
  await shows(`/EFFECT 9/.test(${q('.wy [role=status]')}.textContent)`, 'what was done');
  // The same by a cue.
  await bus.request('audio/@command/presetApply', { preset: 'Hall ring', strip: 'rack/3' }, { timeout: 10_000 });
  assert.deepEqual([desk.get('/fx/3/mdl'), desk.get('/fx/3/1k')], ['GEQ', -6]);
  assert.deepEqual(page.errors(), []);
});

test('X-Air: the graphic equaliser of a bus, in effect only in its mode; an SQ has no effects to show', { timeout: 60_000, skip }, async (t) => {
  const desk = await startOsc('xair');
  const tree = { type: 'split', id: 's', direction: 'horizontal', ratio: 0.5, a: pane('p1', 'audio/channel'), b: pane('p2', 'audio/effects') };
  const { page, bus, q, shows, at, touch } = await open(t, 'xair', desk, tree, { width: 1400, height: 900 });
  await shows(`${q('.wc-strip')} && document.querySelectorAll('.we-slot').length === 4`, 'both panels');
  await page.eval(`(() => { const s = [...document.querySelectorAll('.pane-toolbar select')].find((e) => [...e.options].some((o) => o.value === 'main/1')); s.value = 'main/1'; s.dispatchEvent(new Event('change')); })()`);
  await shows(`!!${q('[data-section=geq]')} && !!${q('[data-section=eq] .wc-eq')}`, 'both equalisers');
  await page.eval(`${q('[data-section=geq]')}.open = true`);
  assert.equal(await page.eval(`${q('[data-section=geq] .wz')}.classList.contains('bypassed')`), true);
  await bus.kv.put('audio/desk/main/1/eq/on', true);
  await bus.kv.put('audio/desk/main/1/eq/mode', 'GEQ');
  await shows(`!${q('[data-section=geq] .wz')}.classList.contains('bypassed') && ${q('[data-section=eq] .wc-eq')}.classList.contains('bypassed')`, 'the one that is heard');
  const [x, y] = await at('[data-section=geq] [data-hz="4000"]');
  await touch('touchStart', [[1, x, y]]);
  for (const d of [6, 30]) await touch('touchMove', [[1, x, y + d]]);
  await touch('touchEnd', []);
  await until(() => desk.get('/lr/geq/4k') < 0.5, { what: 'the band' });
  await page.shot('channel-geq');

  const sq = await startSq();
  t.after(() => sq.stop());
  await bus.kv.put('channel/audio/desk', { type: 'sq', address: sq.address }, { merge: true });
  await shows(`!document.querySelector('.we')?.checkVisibility() && /effects|efekty/.test([...document.querySelectorAll('.pane')].at(-1)?.textContent ?? document.body.textContent)`, 'the reason');
  assert.deepEqual(page.errors(), []);
});
