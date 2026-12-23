/**
 * The Inspector's live controls in headless Chromium against a real hub and dmx-host: above the form, in its rows and bars,
 * they write the live parameters and follow whoever else writes them. A fixture has none, only the end of its address range.
 *   HUB_BIN=dist/studio-agent node --test ext/dmx/test/inspector-live.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { startStation } from '../../playout/test/helpers/browser-harness.mjs';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const demo = JSON.parse(fs.readFileSync(new URL('../demo.show.json', import.meta.url), 'utf8')).records;
const pane = (id, panel, state = {}) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel, state }], activePanel: `${id}t` });
const split = (id, direction, ratio, a, b) => ({ type: 'split', id, direction, ratio, a, b });
const tree = split('s', 'horizontal', 0.6, split('s1', 'vertical', 0.4, pane('p1', 'dmx/cues'), split('s2', 'horizontal', 0.5, pane('p2', 'dmx/groups'), split('s3', 'vertical', 0.5, pane('p3', 'dmx/effects', { view: 'table' }), pane('p5', 'dmx/speed-masters', { view: 'table' })))), pane('p4', 'shell/inspector'));

test('the live parameters are the form’s bars: typed, stepped, tapped, and they follow', { timeout: 60_000, skip }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-live-',
    layout: 'desk',
    width: 1300,
    height: 760,
    seed: { 'config/ext/dmx': { enabled: true }, 'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree }, ...Object.fromEntries(Object.entries(demo).map(([k, v]) => [`dmx/${k}`, v])) },
    ready: (b) => until(async () => (await b.kv.fetch('dmx/status').catch(() => null))?.compiled, { timeout: 30_000, what: 'the lighting engine' }),
  });
  const bar = (id) => `document.querySelector('.dmx-insp input[id$="-live-${id}"]').closest('.sf-slider')`;
  const text = (id) => page.eval(`document.querySelector('.dmx-insp input[id$="-live-${id}"]')?.closest('.sf-slider').querySelector('.sf-slider-val').textContent`);
  const reads = (id, want) => until(async () => (await text(id)) === want, { timeout: 5000, interval: 30, what: want }).catch(async (err) => assert.fail(`${err.message}, shows ${await text(id)}`));
  const holds = (key, want) => until(async () => isDeepStrictEqual(await bus.kv.fetch(`dmx/${key}`), want), { timeout: 5000, interval: 30, what: `${key} at ${JSON.stringify(want)}` }).catch(async (err) => assert.fail(`${err.message}, holds ${JSON.stringify(await bus.kv.fetch(`dmx/${key}`))}`));
  const press = async (key) => {
    const more = key.length === 1 ? { text: key } : { windowsVirtualKeyCode: { Enter: 13, ArrowRight: 39 }[key] };
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key, ...more });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key });
  };
  const enter = async (id, typed) => {
    await page.eval(`${bar(id)}.focus()`);
    for (const c of typed) await press(c);
    await press('Enter');
  };
  /** Click a row or tile of a panel and wait for its live controls. */
  const pick = async (js, id) => {
    await until(() => page.eval(`!!${js}`), { what: js });
    await page.eval(`${js}.click()`);
    if (id) await until(() => page.eval(`!!document.querySelector('.dmx-insp input[id$="-live-${id}"]')`), { what: `the bar of ${js}` });
  };
  /** A click on a group's tile selects its fixtures; its menu opens the group itself. */
  const editTile = async (label) => {
    const tile = `[...document.querySelectorAll('.sc-tile')].find((e) => e.textContent.includes('${label}'))`;
    await until(() => page.eval(`!!${tile}`), { what: label });
    await page.click(...(await page.eval(`(() => { const r = ${tile}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`)), 'right');
    await pick(`[...document.querySelectorAll('.picker-item')].find((e) => e.textContent.includes('Edit in'))`, 'level');
  };

  // A group's master: the row of the form below it, no fader left.
  await editTile(demo['group/1'].name);
  const look = (js) => page.eval(`(() => { const r = ${js}; const s = getComputedStyle(r); const l = r.querySelector('.sc-field-label').getBoundingClientRect(); return [s.gridTemplateColumns.split(' ')[0], s.minHeight, l.x, r.getBoundingClientRect().width].join(); })()`);
  assert.equal(await look(`${bar('level')}.closest('.sc-field')`), await look(`document.querySelector('.dmx-insp .sc-field:has([id$="root-name"])')`), 'a row as in the form');
  assert.equal(await page.eval(`document.querySelectorAll('.dmx-insp sc-fader').length`), 0);
  await reads('level', '100%');
  await enter('level', '40');
  await holds('group/1/master', 0.4);
  await reads('level', '40%');
  await press('ArrowRight');
  await holds('group/1/master', 0.41);
  await wait(400);
  assert.equal(await text('level'), '41%', 'its own echoes do not move it');
  await bus.kv.put('dmx/group/1/master', 0.75);
  await reads('level', '75%');
  await page.shot('live-group');

  // What another station writes while a value is typed shows when the entry closes.
  await page.eval(`${bar('level')}.focus()`);
  await press('9');
  await bus.kv.put('dmx/group/1/master', 0.2);
  await wait(400);
  assert.equal(await page.eval(`${bar('level')}.querySelector('.sf-slider-edit').value`), '9', 'the entry is left alone');
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 });
  await reads('level', '20%');

  // Every object that has live controls shows them under its name, before what is stored.
  const hasLive = () => page.eval(`!!document.querySelector('.dmx-insp-live')`);
  const liveFirst = async (what) => assert.equal(await page.eval(`(() => { const [a, b] = ['.dmx-insp-live', '.sf-form'].map((s) => document.querySelector('.dmx-insp ' + s).getBoundingClientRect()); return a.height > 0 && a.bottom <= b.top; })()`), true, what);
  await liveFirst('a group');

  // A cuelist: level, current cue, transport.
  await page.eval(`(() => { const s = [...document.querySelectorAll('.pane-toolbar select')].find((e) => [...e.options].some((o) => o.value === '1')); s.value = s.options[0].value; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await pick(`document.querySelector('[data-cuelist="1"]')`, 'level');
  await enter('level', '62.5');
  await holds('cuelist/1/level', 0.625);
  await reads('level', '62.5%');
  const cue = `document.querySelector('.dmx-insp select[id$="-live-current"]')`;
  await page.eval(`(() => { ${cue}.value = '3'; ${cue}.dispatchEvent(new Event('change')); })()`);
  await holds('cuelist/1/current', 3);
  await page.eval(`document.querySelector('.dmx-insp-btns .sc-btn-primary').click()`);
  await holds('cuelist/1/current', 4);
  await until(() => page.eval(`${cue}.value === '4'`), { what: 'the cue after GO' });
  await liveFirst('a cuelist');
  await page.shot('live-cuelist');

  // An effect's level and a speed master's tempo.
  const effects = (label) => `[...document.querySelectorAll('.sc-tbl-body .sc-tbl-row:not([data-cuelist])')].find((e) => e.textContent.includes('${label}'))`;
  await pick(effects(demo['effect/1'].name), 'level');
  await enter('level', '30');
  await holds('effect/1/level', 0.3);
  await liveFirst('an effect');
  await page.shot('live-effect');
  await pick(`[...document.querySelectorAll('.pane')].find((p) => p.textContent.startsWith('Speed masters')).querySelector('.sc-tbl-body .sc-tbl-row')`, 'bpm');
  await reads('bpm', '120 bpm');
  await enter('bpm', '128.5');
  await holds('speed-master/1/bpm', 128.5);
  await reads('bpm', '128.5 bpm');
  await enter('bpm', '5000');
  await holds('speed-master/1/bpm', 999);
  await reads('bpm', '999 bpm');
  await enter('bpm', '120');
  await holds('speed-master/1/bpm', 120);
  const [x, y] = await page.eval(`(() => { const r = ${bar('bpm')}.getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]; })()`);
  await page.mouse('mouseMoved', x, y, { buttons: 0 });
  await page.mouse('mousePressed', x, y);
  for (const dx of [5, 10, 20]) await page.mouse('mouseMoved', x + dx, y), await wait(20);
  await page.mouse('mouseReleased', x + 20, y, { buttons: 0 });
  await holds('speed-master/1/bpm', 140);
  await page.eval(`(async () => { const b = ${bar('bpm')}.closest('.sc-field').querySelector('.sc-btn'); for (let i = 0; i < 3; i++) { b.click(); await new Promise((r) => setTimeout(r, 400)); } })()`);
  await until(async () => { const v = await bus.kv.fetch('dmx/speed-master/1/bpm'); return v > 130 && v < 151; }, { what: 'the tapped tempo' });
  await reads('bpm', `${await bus.kv.fetch('dmx/speed-master/1/bpm')} bpm`);
  await liveFirst('a speed master');
  await page.shot('live-bpm');

  // A fixture has nothing live: its address says where it ends and whom it overlaps. The tile selects fixtures 3 to 6.
  await pick(`[...document.querySelectorAll('.sc-tile')].find((e) => e.textContent.includes('${demo['group/2'].name}'))`);
  const end = () => page.eval(`document.querySelector('.dmx-insp .sc-field:has([id$="root-address"]) .dmx-insp-text')?.innerText.replace(/\\s+/g, ' ').trim()`);
  const ends = (want) => until(async () => (await end()) === want, { timeout: 5000, interval: 30, what: want }).catch(async (err) => assert.fail(`${err.message}, shows ${await end()}`));
  await ends('– 5');
  assert.equal(await hasLive(), false);
  await page.shot('fixture-end');
  await bus.kv.put('dmx/fixture/3', { address: 20 }, { merge: true });
  await ends('– 22');
  await bus.kv.put('dmx/fixture/3', { address: 3 }, { merge: true });
  await ends('– 5');

  // A name typed with pauses is saved in between, and the field keeps the focus and the caret.
  const name = `document.querySelector('.dmx-insp input[id$="root-name"]')`;
  await page.eval(`(() => { const i = ${name}; i.focus(); i.setSelectionRange(0, 0); })()`);
  let typed = '';
  for (const c of 'Rig') {
    await press(c);
    typed += c;
    await holds('fixture/3', { ...demo['fixture/3'], name: typed + demo['fixture/3'].name });
    await wait(100); // the saved name has reached the page
    assert.deepEqual(await page.eval(`[document.activeElement === ${name}, ${name}.value, ${name}.selectionStart]`), [true, typed + demo['fixture/3'].name, typed.length]);
  }

  const spot = demo['fixture-type/2'];
  await bus.kv.put('dmx/fixture-type/2', { ...spot, channels: [...spot.channels, { ...spot.channels[0], channelType: 1, dmxChannel: 4 }] });
  await ends('– 6 ⚠ 4');
  await page.shot('fixture-overlap');
  assert.deepEqual(page.errors(), []);
});
