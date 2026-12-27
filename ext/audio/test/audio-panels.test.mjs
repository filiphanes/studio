/**
 * The three panels in headless Chromium against the desk on loopback: what the operator sees and touches is asserted on the
 * page and on the desk itself. Real touch points, several at once. The Find button is never pressed here: it broadcasts.
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/audio/test/audio-panels.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { startStation } from '../../../test/helpers/station.mjs';
import { CHROME, diagnose, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { startDesk } from './fake-wing.mjs';
import { deskSeed } from './hub.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel }], activePanel: `${id}t` });
const near = (got, want, by, what) => assert.ok(Math.abs(got - want) <= by, `${what}: ${got}, not ${want}`);

async function open(t, tree, { width = 1280, height = 900, none = false, desk = {} } = {}) {
  const fake = await startDesk(desk);
  t.after(() => fake.stop());
  const station = await startStation(t, {
    prefix: 'studio-audio-panels-',
    layout: 'audio-test',
    width,
    height,
    seed: { ...deskSeed(none ? {} : { desk: { type: 'wing', address: fake.address, name: 'WING' } }), 'layout/audio-test': { id: 'audio-test', name: 'Desk', order: 0, tree } },
    ready: (bus) => none || until(async () => (await bus.kv.fetch('audio/desk/status').catch(() => null))?.state === 'online', { timeout: 30_000, what: 'the desk' }),
  });
  const { page } = station;
  const at = async (selector) => {
    const p = await page.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; e.scrollIntoView({ block: 'nearest', inline: 'nearest' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2, r.width, r.height]; })()`);
    assert.ok(p, `${selector} is on the page`);
    return p;
  };
  const touch = (type, points) => page.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([id, x, y]) => ({ id, x, y })) });
  return {
    ...station,
    desk: fake,
    at,
    touch,
    text: (selector) => page.eval(`document.querySelector(${JSON.stringify(selector)})?.textContent`),
    has: (selector) => page.eval(`!!document.querySelector(${JSON.stringify(selector)})`),
    click: (selector) => page.eval(`document.querySelector(${JSON.stringify(selector)}).click()`),
    shows: (js, what) => until(() => page.eval(js), { timeout: 10_000, interval: 50, what }),
    async tap(selector, ms = 40) {
      const [x, y] = await at(selector);
      await touch('touchStart', [[1, x, y]]);
      await wait(ms);
      await touch('touchEnd', []);
    },
  };
}
const noErrors = (page) => assert.deepEqual(page.errors(), [], 'console errors');

const strip = (id) => `.wm-bank [data-strip="${id}"]`;

test('mixer: faders, mutes and sends by touch, and what the desk does by itself', { timeout: 100_000, skip }, async (t) => {
  const { hub, page, desk, at, touch, tap, text, has, click, shows } = await open(t, pane('p1', 'audio/mixer'), { width: 1024, height: 700 });
  const sel = (id, part) => JSON.stringify(`${strip(id)} ${part}`);
  await shows(`document.querySelectorAll('.wm-bank .wm-strip').length === 16 && document.querySelector(${sel('ch/1', 'b')}).textContent === 'Kick'`, 'the first bank');
  assert.equal(await text(`${strip('ch/1')} .wm-name small`), 'CH 1');
  desk.change('/ch/16/name', '');
  await shows(`document.querySelector(${sel('ch/16', '.wm-name')}).textContent === 'CH 16'`, 'the code once on a strip without a name');
  for (const [n, db] of [[1, -5], [2, -8], [3, -12], [5, 0], [6, 3], [10, -20]]) desk.change(`/ch/${n}/fdr`, db);
  desk.change('/main/1/fdr', 0);
  desk.change('/ch/4/mute', 1);
  desk.change('/ch/7/$mute', 1); // by its mute group
  desk.change('/ch/9/$solo', 1);
  for (let i = 0; i < 16; i++) for (const w of [0, 1]) desk.level(i * 8 + w, -40 + i * 2.6), desk.level(i * 8 + 2 + w, -44 + i * 2.6);
  await shows(`document.querySelector(${sel('ch/1', '.wg-db')}).textContent === '-5.0'`, 'a level changed on the desk');
  await shows(`document.querySelector(${sel('ch/4', '.wg-mute')}).textContent === 'Muted' && document.querySelector(${sel('ch/7', '.wg-mute')}).textContent === 'By group'`, 'the mutes');
  assert.equal(await text(`${strip('ch/1')} .wg-mute`), 'On');
  await shows(`document.querySelector(${sel('ch/10', '.wf-meter > i')}).style.transform !== 'scaleY(0)'`, 'the meters');
  await page.shot('mixer-tablet');
  assert.deepEqual(desk.sets, [], 'looking changes nothing');

  // A tap on the column, far from the cap, moves nothing.
  const [x, y, , height] = await at(`${strip('ch/1')} .wf`);
  await touch('touchStart', [[1, x, y - height * 0.4]]);
  await wait(60);
  await touch('touchEnd', []);
  await wait(200);
  assert.deepEqual(desk.sets, []);

  // Three faders under three fingers, each its own way; a second finger on a held fader is ignored.
  const points = [];
  for (const id of ['ch/1', 'ch/2', 'ch/3']) points.push((await at(`${strip(id)} .wf`)).slice(0, 2));
  const at3 = (d) => points.map(([px, py], i) => [i + 1, px, py + [d, -d, d / 2][i]]);
  await touch('touchStart', at3(0));
  for (let d = 0; d <= 60; d += 5) {
    await touch('touchMove', at3(d));
    await wait(16);
  }
  await touch('touchStart', [...at3(60), [9, points[0][0], points[0][1] - 90]]);
  await touch('touchMove', [...at3(60), [9, points[0][0], points[0][1] - 140]]);
  await wait(300);
  const held = [1, 2, 3].map((n) => desk.get(`/ch/${n}/fdr`));
  assert.ok(held[0] < -9 && held[0] > -40, `the first went down: ${held[0]}`);
  assert.ok(held[1] > -6 && held[1] < 5, `the second went up: ${held[1]}`);
  assert.ok(held[2] < -13 && held[2] > -35, `the third went down half as far: ${held[2]}`);
  // The desk moves one of them meanwhile: the finger keeps it, and the end is what the desk holds.
  desk.change('/ch/2/fdr', -30);
  await wait(200);
  assert.notEqual(await text(`${strip('ch/2')} .wg-db`), '-30.0', 'a held fader does not run away');
  await touch('touchEnd', []);
  await shows(`document.querySelector(${sel('ch/2', '.wg-db')}).textContent === '-30.0'`, 'the desk’s level once released');

  // Mute: the state in words, one press one change.
  await tap(`${strip('ch/1')} .wg-mute`);
  await shows(`document.querySelector(${sel('ch/1', '.wg-mute')}).textContent === 'Muted'`, 'the mute');
  assert.equal(desk.get('/ch/1/mute'), 1);
  await tap(`${strip('ch/1')} .wg-mute`);
  await until(() => desk.get('/ch/1/mute') === 0, { what: 'the unmute' });

  // The keyboard: steps, and no key that goes to the top.
  const before = desk.get('/ch/5/fdr');
  await page.eval(`(() => { const f = document.querySelector(${sel('ch/5', '.wf-keys')}); f.focus(); for (const key of ['End', 'ArrowDown', 'ArrowDown']) f.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); })()`);
  await until(() => desk.get('/ch/5/fdr') < before, { what: 'two steps down' });
  await wait(100);
  near(desk.get('/ch/5/fdr'), before - 1, 0.06, 'the level after two steps');

  // Sends on faders: the panel says so, and the main mix stays where it is.
  const sent = desk.sets.length;
  const mains = desk.get('/ch/3/fdr');
  desk.change('/ch/3/send/3/lvl', -15);
  await page.eval(`(() => { const s = [...document.querySelectorAll('.tb-select')].find((e) => [...e.options].some((o) => o.value === 'bus/3')); s.value = 'bus/3'; s.dispatchEvent(new Event('change')); })()`);
  await shows(`!document.querySelector('.wm-target').hidden && document.querySelector('.wm-target').textContent.includes('IEM Vox')`, 'the target');
  await shows(`document.querySelector(${sel('ch/3', '.wg-db')}).textContent === '-15.0'`, 'the send level');
  assert.equal(await text('.wm-pinned .wm-name small'), 'BUS 3');
  const [sx, sy] = await at(`${strip('ch/3')} .wf`);
  await touch('touchStart', [[1, sx, sy]]);
  for (let d = 0; d <= 40; d += 5) await touch('touchMove', [[1, sx, sy - d]]);
  await touch('touchEnd', []);
  await until(() => desk.get('/ch/3/send/3/lvl') > -14, { what: 'the send to follow' });
  await wait(200); // as a hand does: a tap in the same instant as the end of a drag is not one everywhere
  await page.eval(`(() => { window.__seen = []; for (const type of ['pointerdown', 'pointerup', 'pointercancel', 'click']) addEventListener(type, (e) => window.__seen.push(type + ' ' + e.target.className + (e.target.disabled ? ' disabled' : '')), true); })()`);
  await tap(`${strip('ch/3')} .wg-mute`);
  await until(() => desk.get('/ch/3/send/3/on') === 1, { what: 'the send on' }).catch(async (err) => {
    await diagnose(page, { what: 'the send on', log: hub.logs(), seen: await page.eval('window.__seen'), sets: desk.sets.slice(sent), button: await page.eval(`document.querySelector(${sel('ch/3', '.wg-mute')}).outerHTML`) });
    throw err;
  });
  await shows(`document.querySelector(${sel('ch/3', '.wg-mute')}).textContent === 'Send on'`, 'its state');
  assert.equal(desk.get('/ch/3/fdr'), mains);
  assert.equal(desk.get('/ch/3/mute'), 0);
  assert.ok(desk.sets.slice(sent).every((s) => s.path.startsWith('/ch/3/send/3/')));
  await page.shot('mixer-sends-tablet');

  // Another bank; a bus has no send to itself.
  await page.eval(`[...document.querySelectorAll('.tb-btn')].find((b) => b.textContent.trim() === 'BUS').click()`);
  await shows(`document.querySelector(${sel('bus/3', '.wf-keys')})?.disabled`, 'the bus without a send to itself');
  assert.equal(await page.eval(`document.querySelector(${sel('bus/4', '.wf-keys')}).disabled`), false);

  // The desk goes away under a finger: the drag ends, the level stays on show as the last known, controls are dead.
  await page.eval(`(() => { const s = [...document.querySelectorAll('.tb-select')].find((e) => [...e.options].some((o) => o.value === 'bus/3')); s.value = ''; s.dispatchEvent(new Event('change')); [...document.querySelectorAll('.tb-btn')].find((b) => b.textContent.trim() === '1–16').click(); })()`);
  await shows(`!!document.querySelector(${sel('ch/6', '.wf')})`, 'the first bank again');
  const [hx, hy] = await at(`${strip('ch/6')} .wf`);
  await touch('touchStart', [[1, hx, hy]]);
  for (let d = 0; d <= 20; d += 5) await touch('touchMove', [[1, hx, hy + d]]);
  await wait(200);
  const last = desk.sets.length;
  desk.drop();
  desk.freeze();
  await shows(`document.querySelector(${sel('ch/6', '.wf-keys')}).disabled && !!document.querySelector('.wg-banners').textContent`, 'the lost desk');
  assert.equal(await page.eval(`[...document.querySelectorAll('.wf-meter > i')].every((e) => e.style.transform === 'scaleY(0)')`), true, 'no meter of a lost desk');
  await page.shot('mixer-offline-tablet');
  desk.thaw();
  await shows(`!document.querySelector(${sel('ch/6', '.wf-keys')}).disabled`, 'the desk again');
  for (let d = 20; d <= 60; d += 5) await touch('touchMove', [[1, hx, hy + d]]);
  await touch('touchEnd', []);
  await wait(200);
  assert.equal(desk.sets.length, last, 'a finger still down from before moves nothing');
  assert.ok(await has('.wm-pinned .wm-strip'));

  // A scene takes a second tap.
  await click('.pane-toolbar .tb-btn[title^="Scenes"]');
  await shows(`[...document.querySelectorAll('.picker-item')].some((e) => e.textContent.includes('Sermon'))`, 'the scenes');
  await wait(300);
  await page.shot('mixer-scenes-tablet');
  await page.eval(`(() => { [...document.querySelectorAll('.picker-item')].find((e) => e.textContent.includes('Sermon')).setAttribute('data-test', 'scene'); })()`);
  await tap('[data-test=scene]', 80);
  await shows(`document.querySelector('[data-test=scene].confirming') && document.querySelector('.confirm-hint:popover-open')`, 'the question');
  await wait(350);
  await page.shot('mixer-scenes-confirm');
  assert.equal(desk.get('/$ctl/lib/$actidx'), 0, 'one tap recalls nothing');
  await tap('[data-test=scene]', 80);
  await until(() => desk.get('/$ctl/lib/$actidx') === 3, { what: 'the scene' });
  await shows(`document.querySelector(${sel('ch/12', '.wg-db')}).textContent === '-15.0'`, 'the levels of the scene');
  noErrors(page);
});

test('channel: the selected strip in detail, its curve, and phantom power behind a second click', { timeout: 100_000, skip }, async (t) => {
  const tree = { type: 'split', id: 's', direction: 'horizontal', ratio: 0.36, a: pane('p1', 'audio/mixer'), b: pane('p2', 'audio/channel') };
  const { page, desk, bus, at, touch, text, click, shows } = await open(t, tree, { width: 1600, height: 1000 });
  await shows(`document.querySelectorAll('.wc-sec').length > 8`, 'the sections of the first strip');
  await click(`${strip('ch/10')} .wm-name`);
  await shows(`document.querySelector('.wc-strip small')?.textContent === 'CH 10' && document.querySelectorAll('.wc-sec').length > 8`, 'the selected strip');
  assert.equal(await text('.wc-strip b'), 'Vox 1');
  await until(async () => (await bus.kv.fetch('audio/desk/def/ch/1').catch(() => null)) == null, { timeout: 8000, what: 'the first strip to be let go' });
  assert.deepEqual(desk.sets, []);

  // The curve: a handle dragged sets frequency and gain; the band's form follows.
  await click('[data-section=eq] .wc-switch');
  await until(() => desk.get('/ch/10/eq/on') === 1, { what: 'the equaliser on' });
  for (const [n, hz] of [[1, 200], [3, 3000], [4, 6000]]) desk.change(`/ch/10/eq/${n}f`, hz);
  await wait(200);
  const [x, y] = await at('[data-section=eq] .wc-band[data-band="2"]');
  await touch('touchStart', [[1, x, y]]);
  for (let d = 0; d <= 50; d += 5) {
    await touch('touchMove', [[1, x + d, y - d]]);
    await wait(16);
  }
  await touch('touchEnd', []);
  await until(() => desk.get('/ch/10/eq/2g') > 4 && desk.get('/ch/10/eq/2f') > 1200, { what: 'the band on the desk' });
  near(desk.get('/ch/10/eq/2g'), (50 / 220) * 36, 1, 'the gain');
  assert.equal(desk.get('/ch/10/eq/1g'), 0);
  await shows(`document.querySelectorAll('[data-section=eq] .sf-form .sf-slider').length >= 3`, 'the form of the band');
  desk.change('/ch/10/eq/lg', -6);
  desk.change('/ch/10/eq/hg', 4);

  // A form control: the desk's own names and choices.
  await page.eval(`(() => { const s = [...document.querySelectorAll('[data-section=gate] select')].find((e) => [...e.options].some((o) => o.value === '1:4')); s.value = '1:4'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await until(() => desk.get('/ch/10/gate/ratio') === '1:4', { what: 'the gate ratio' });
  await click('[data-section=dyn] .wc-switch');
  await until(() => desk.get('/ch/10/dyn/on') === 1, { what: 'the dynamics on' });

  // Phantom: one click only asks, a second one switches it. With the mouse: a finger that a slow machine lifts late may be a long press, and no click.
  const press = async () => page.click(...(await at('[data-phantom]')).slice(0, 2));
  await press();
  await shows(`document.querySelector('[data-phantom]').matches('.confirming')`, 'the question').catch(async (err) => assert.fail(`${err.message}: ${await page.eval(`document.querySelector('[data-phantom]')?.outerHTML`)}, ${JSON.stringify(await bus.kv.fetch('audio/desk/status'))}`));
  await wait(350); // counted from the question: a click within 300 ms of it is a double-click, and no answer
  assert.equal(desk.get('/ch/10/in/set/$vph'), 0);
  await press();
  await until(() => desk.get('/ch/10/in/set/$vph') === 1, { what: 'phantom power' });
  await shows(`document.querySelector('[data-phantom]').textContent === '48 V on'`, 'its state');

  // A send row.
  await click('[data-route="send/bus/3"] .wg-mute');
  await until(() => desk.get('/ch/10/send/3/on') === 1, { what: 'the send' });
  desk.change('/ch/10/send/3/lvl', -7);
  await shows(`document.querySelector('[data-route="send/bus/3"] .sf-slider-val').textContent === '-7.0 dB'`, 'the send level');
  await wait(300);
  await page.shot('channel-desktop');

  // Another equaliser model has other parameters: no curve, a plain form.
  desk.change('/ch/10/eq/mdl', 'SOUL');
  await shows(`!document.querySelector('[data-section=eq] .wc-eq') && /lmg/i.test(document.querySelector('[data-section=eq]').textContent)`, 'the parameters of the other model');
  desk.change('/ch/10/eq/mdl', 'STD');
  await shows(`!!document.querySelector('[data-section=eq] .wc-eq')`, 'the curve again');

  // A bus and a matrix have what they have.
  await page.eval(`(() => { const s = [...document.querySelectorAll('.tb-select')].find((e) => [...e.options].some((o) => o.value === 'ch/1')); s.value = 'mtx/1'; s.dispatchEvent(new Event('change')); })()`);
  await shows(`document.querySelector('.wc-strip small')?.textContent === 'MTX 1' && !!document.querySelector('[data-section=eq]') && !document.querySelector('[data-section=sends]') && !document.querySelector('[data-section=gate]')`, 'the matrix');
  noErrors(page);
});

test('channel on a tablet', { timeout: 60_000, skip }, async (t) => {
  const { page, shows } = await open(t, pane('p1', 'audio/channel'), { width: 820, height: 1100 });
  await shows(`document.querySelectorAll('.wc-sec').length > 8`, 'the sections');
  await wait(300);
  await page.shot('channel-tablet');
  assert.equal(await page.eval(`(() => { const b = document.querySelector('.wc-body'); return b.scrollWidth <= b.clientWidth; })()`), true, 'nothing runs out sideways');
  noErrors(page);
});

test('mutes: groups and DCAs say their state, one press one change', { timeout: 60_000, skip }, async (t) => {
  const { page, desk, tap, text, shows } = await open(t, pane('p1', 'audio/mutes'), { width: 1024, height: 700 });
  const button = (id) => `.wu-btn[data-strip="${id}"]`;
  await shows(`document.querySelector(${JSON.stringify(button('mgrp/1'))})?.querySelector('b').textContent === 'Band'`, 'the groups');
  desk.change('/dca/3/mute', 1);
  await shows(`document.querySelector(${JSON.stringify(`${button('dca/3')} .state`)}).textContent === 'Muted'`, 'a DCA muted on the desk');
  await tap(button('mgrp/1'));
  await until(() => desk.get('/mgrp/1/mute') === 1, { what: 'the group' });
  await shows(`document.querySelector(${JSON.stringify(button('mgrp/1'))}).getAttribute('aria-pressed') === 'true'`, 'its state');
  assert.equal(await text(`${button('mgrp/1')} .state`), 'Muted');
  await page.shot('mutes-tablet');
  // Muted meanwhile on the desk, and not reported yet: a press on "On" can only mute.
  desk.quiet('/mgrp/2/mute', 1);
  await tap(button('mgrp/2'));
  await wait(200);
  assert.equal(desk.get('/mgrp/2/mute'), 1);
  assert.equal(desk.sets.filter((s) => s.path === '/mgrp/2/mute').length, 1);
  noErrors(page);
});

test('without a desk every panel asks for one, and the factory layout holds all three', { timeout: 60_000, skip }, async (t) => {
  const { page, desk, bus, shows } = await open(t, pane('p1', 'audio/mixer'), { none: true, width: 1440, height: 1000 });
  await shows(`document.querySelector('.wg-setup input')?.checkVisibility() && !document.querySelector('.wm')`, 'the question');
  await page.shot('setup');
  const enter = (address) => page.eval(`(() => { const i = document.querySelector('.wg-setup input[name=address]'); i.value = '${address}'; i.form.requestSubmit(); })()`);
  // An address that is none is refused where it was typed, and nothing is connected.
  await enter('not an address');
  await shows(`document.querySelector('.wg-setup [role=alert]').textContent.length > 5 && document.activeElement === document.querySelector('.wg-setup [aria-invalid=true]')`, 'what is wrong with it');
  await page.shot('setup-refused');
  assert.equal((await bus.kv.fetchAll('channel/audio/*')).size, 0);
  await enter(desk.address);
  await shows(`document.querySelector('.wg-setup').hidden && document.querySelectorAll('.wm-strip').length > 8`, 'the mixer');
  assert.deepEqual(await bus.kv.fetch('channel/audio/wing'), { name: 'WING', order: 0, type: 'wing', address: desk.address });
  const layout = [...(await bus.kv.fetchAll('layout/*'))].find(([, v]) => v?.name === 'Audio');
  assert.ok(layout, 'the factory layout');
  await page.navigate(`${await page.eval('location.origin')}/${layout[0].slice('layout/'.length)}`);
  await shows(`document.querySelectorAll('.wm-strip').length > 16 && document.querySelectorAll('.wc-sec').length > 8 && document.querySelectorAll('.wu-btn').length === 24`, 'the three panels').catch(async (err) => {
    const seen = await page.eval(`JSON.stringify({ url: location.pathname, strips: document.querySelectorAll('.wm-strip').length, sections: document.querySelectorAll('.wc-sec').length, buttons: document.querySelectorAll('.wu-btn').length, panes: [...document.querySelectorAll('.pane')].map((p) => p.textContent.slice(0, 120)) })`);
    throw new Error(`${err.message}: ${seen}, console: ${JSON.stringify(page.errors())}`);
  });
  for (const [n, db] of [[1, -5], [2, -8], [3, -12]]) desk.change(`/ch/${n}/fdr`, db);
  await wait(500);
  await page.shot('layout-desktop');
  await page.eval(`localStorage.setItem('studio.lang', 'sk')`);
  await page.reload();
  await shows(`document.querySelectorAll('.wc-sec').length > 8 && document.querySelector('[data-section=gate]').textContent.includes('Prah')`, 'the panels in Slovak');
  await wait(500);
  await page.shot('layout-sk');
  assert.deepEqual(desk.sets, []);
  noErrors(page);
});
