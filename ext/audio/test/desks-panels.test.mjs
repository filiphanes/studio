/**
 * The same three panels on other desks, and the operator's own layers, in headless Chromium against desks on loopback.
 *   HUB_BIN=dist/studio-agent node --test ext/audio/test/desks-panels.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { startStation } from '../../playout/test/helpers/browser-harness.mjs';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { startDesk } from './fake-osc.mjs';
import { startSq } from './fake-sq.mjs';
import { deskSeed } from './hub.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel }], activePanel: `${id}t` });
const both = { type: 'split', id: 's', direction: 'horizontal', ratio: 0.4, a: pane('p1', 'audio/mixer'), b: pane('p2', 'audio/channel') };

async function open(t, type, desk, tree, size) {
  t.after(() => desk.stop());
  const station = await startStation(t, {
    prefix: `studio-desks-${type}-`,
    layout: 'desk',
    ...size,
    seed: { ...deskSeed({ desk: { type, address: desk.address } }), 'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree } },
    ready: (bus) => until(async () => (await bus.kv.fetch('audio/desk/status').catch(() => null))?.state === 'online', { timeout: 30_000, what: 'the desk' }),
  });
  const { page } = station;
  const q = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
  return {
    ...station,
    q,
    shows: (js, what) => until(() => page.eval(js), { timeout: 10_000, interval: 50, what }),
    click: (selector) => page.eval(`${q(selector)}.click()`),
    text: (selector) => page.eval(`${q(selector)}?.textContent`),
    /** A line of the menu a header button opens. */
    async menu(title, line) {
      await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => ${title}.test(b.title)).click()`);
      await until(() => page.eval(`[...document.querySelectorAll('.picker-item')].some((e) => ${line}.test(e.textContent))`), { what: `${line} in the menu` });
      await page.eval(`[...document.querySelectorAll('.picker-item')].find((e) => ${line}.test(e.textContent)).click()`);
    },
  };
}

test('X32: its strips, own layers, and a musician’s mix', { timeout: 60_000, skip }, async (t) => {
  const desk = await startDesk('x32');
  for (const [i, name] of ['Kick', 'Snare', 'Hat', 'Tom', 'Bass', 'Gtr', 'Keys', 'Vox 1', 'Vox 2'].entries()) desk.quiet(`/ch/0${i + 1}/config/name`, name), desk.quiet(`/ch/0${i + 1}/config/color`, (i % 7) + 1);
  desk.quiet('/bus/03/config/name', 'IEM Drums');
  desk.quiet('/dca/2/config/name', 'Band');
  const { page, bus, q, shows, click, text, menu } = await open(t, 'x32', desk, both, { width: 1500, height: 900 });
  await shows(`document.querySelectorAll('.wm-bank .wm-strip').length === 16 && ${q('.wm-bank [data-strip="ch/1"] b')}.textContent === 'Kick'`, 'the first bank');
  assert.deepEqual(await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn .tb-label')].map((e) => e.textContent).filter((s) => /^[A-Z\\d–]+$/.test(s))`), ['1–16', '17–32', 'AUX', 'FX', 'BUS', 'MAIN', 'DCA', 'VCA']);

  // The channel panel: this desk's own processing, and the groups as buttons.
  await shows(`!!${q('[data-section=eq] .wc-eq')} && !!${q('[data-section=groups]')} && !!${q('[data-phantom]')}`, 'the channel');
  await click('[data-group="dca/2"]');
  await until(() => desk.get('/ch/01/grp/dca') === 2, { what: 'the DCA' });
  await shows(`${q('[data-group="dca/2"]')}.getAttribute('aria-pressed') === 'true'`, 'its state');
  assert.equal(await text('[data-group="dca/2"]'), 'Band');
  desk.level('/meters/1', 64, 0.25);
  desk.level('/meters/1', 0, 0.3);
  await shows(`!['', 'scaleX(0)'].includes(${q('[data-section=dyn] .wf-takes > i')}.style.transform)`, 'the gain reduction');
  const note = '[data-section=sends] .sc-hint';
  assert.equal(await page.eval(`${q(note)}.checkVisibility()`), false);
  await bus.kv.put('audio/desk/vca/2/strips', ['ch/1', 'ch/2']);
  await bus.kv.put('audio/desk/vca/2/linkSends', true);
  await shows(`!${q(note)}.hidden && /VCA 2/.test(${q(note)}.textContent)`, 'that its sends are linked');
  await bus.kv.put('audio/desk/vca/2/linkSends', false);
  await shows(`${q(note)}.hidden`, 'that they are not');
  await bus.kv.put('audio/desk/vca/2/strips', []);
  await wait(200);
  await page.shot('x32-desktop');

  // A layer: named, its strips pressed in order, and then the mix of one bus.
  await menu('/^(Layers|Vrstvy)/', '/^(New layer|Nová vrstva)/');
  await shows(`!!${q('.sc-prompt input')}`, 'the question for a name');
  await page.eval(`(() => { const i = ${q('.sc-prompt input')}; i.value = 'Drummer'; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
  await shows(`!${q('.wm-edit')}.hidden && !!${q('[data-pick="ch/2"]')}`, 'the choice of strips');
  const stored = async () => [...(await bus.kv.fetchAll('audio/desk/layer/*')).values()][0];
  // Quick presses build on each other, not on what has been stored so far.
  await page.eval(`for (const id of ['ch/2', 'ch/9', 'ch/1', 'ch/9']) document.querySelector('[data-pick="' + id + '"]').click()`);
  await until(async () => (await stored()).strips.join() === 'ch/2,ch/1', { what: 'the strips stored' });
  await shows(`${q('[data-pick="ch/1"] i')}?.textContent === '2' && !${q('[data-pick="ch/9"] i')}`, 'their places');
  await page.shot('layer-edit');
  await page.eval(`(() => { const s = ${q('.wm-edit select')}; s.value = 'bus/3'; s.dispatchEvent(new Event('change')); })()`);
  await until(async () => (await stored()).to === 'bus/3', { what: 'the bus' });
  await wait(100);
  await page.eval(`[...document.querySelectorAll('.wm-edit:not([hidden]) .sc-btn')].at(-1).click()`);
  await shows(`${q('.wm-edit')}.hidden && [...document.querySelectorAll('.wm-bank .wm-strip')].map((e) => e.dataset.strip).join() === 'ch/2,ch/1' && ${q('.wm-target')}.textContent.includes('IEM Drums')`, 'the layer');
  assert.equal(await text('.wm-pinned .wm-name small'), 'BUS 3');
  await page.shot('layer-mix');
  assert.ok(desk.sets.every((s) => s.address === '/ch/01/grp/dca'), 'making a layer moves nothing on the desk');

  // It is there again after a reload, with its bus; the desk's banks come back to the main mix.
  await page.eval(`window.before = true`);
  await page.reload();
  await shows(`!window.before && ${q('.wm-target')} && !${q('.wm-target')}.hidden && document.querySelectorAll('.wm-bank .wm-strip').length === 2`, 'the layer after a reload');
  await page.eval(`[...document.querySelectorAll('.tb-btn')].find((b) => b.textContent.trim() === '1–16').click()`);
  await shows(`${q('.wm-target')}.hidden && document.querySelectorAll('.wm-bank .wm-strip').length === 16`, 'the main mix');

  // The layout is shared by every station, so what another one shows there must not turn these faders into its mix.
  const [layerKey] = [...(await bus.kv.fetchAll('audio/desk/layer/*')).keys()];
  const [layoutKey, layout] = [...(await bus.kv.fetchAll('layout/*'))].find(([, value]) => JSON.stringify(value.tree).includes('mixer'));
  assert.ok(!JSON.stringify(layout.tree).includes(layerKey.split('/').at(-1)), 'the choice is not in the shared layout');
  const other = (node) => (node.tabs ? { ...node, tabs: node.tabs.map((tab) => ({ ...tab, state: { bank: layerKey.split('/').at(-1) } })) } : { ...node, a: other(node.a), b: other(node.b) });
  await bus.kv.put(layoutKey, { ...layout, tree: other(layout.tree) });
  await wait(400);
  await bus.kv.put(layerKey, { ...(await stored()), name: 'Drums' });
  await shows(`[...document.querySelectorAll('.tb-btn')].some((b) => b.textContent.trim() === 'Drums')`, 'the new name');
  assert.equal(await page.eval(`${q('.wm-target')}.hidden && document.querySelectorAll('.wm-bank .wm-strip').length`), 16, 'still the main mix');
  assert.deepEqual(page.errors(), []);
});

test('a musician’s device: one mix, and no way out of it', { timeout: 60_000, skip }, async (t) => {
  const desk = await startDesk('x32');
  desk.quiet('/bus/03/config/name', 'IEM Drums');
  const { page, bus, hub, q, shows, text, menu } = await open(t, 'x32', desk, pane('p1', 'audio/mixer'), { width: 900, height: 700 });
  const key = 'audio/desk/layer/1234e567'; // reads as a number, and must not become one in the address
  const layer = { name: 'Drummer', order: 1, strips: ['ch/2', 'ch/1', 'dca/1'], to: 'bus/3' };
  await bus.kv.put('audio/desk/layer/other', { name: 'Singer', order: 2, strips: ['ch/8'], to: 'bus/4' });
  await bus.kv.put(key, layer);
  await shows(`[...document.querySelectorAll('.tb-btn')].some((b) => b.textContent.trim() === 'Drummer')`, 'the layer');
  await page.eval(`[...document.querySelectorAll('.tb-btn')].find((b) => b.textContent.trim() === 'Drummer').click()`);
  await menu('/^(Layers|Vrstvy)/', '/^(Give to a musician|Dať hudobníkovi)/');
  await shows(`!!${q('.wq .wq-code svg path, .wq .wq-none')}`, 'the code');
  await page.shot('share');
  const link = await text('.wq-link');
  if (link) assert.match(link, /^http:\/\/[\d.]+:\d+\/panel\.html\?panel=audio%2Fmix&channel=desk&layer=%221234e567%22&kiosk=true$/);

  const at = `http://127.0.0.1:${hub.port}/panel.html?panel=audio/mix&channel=desk&layer=%221234e567%22&kiosk=true`;
  await page.navigate(at);
  const strips = `[...document.querySelectorAll('.wm-strip')].map((e) => e.dataset.strip).join()`;
  await shows(`${strips} === 'ch/2,ch/1,bus/3' && ${q('.wm-pinned .wg-db')}.textContent === '0.0'`, 'the mix alone'); // a DCA has no send
  assert.match(await text('.wx-head'), /Drummer.*BUS 3.*IEM Drums/);
  await page.shot('musician');
  // Whatever can be pressed belongs to the three strips.
  const visible = `[...document.querySelectorAll('button, select, a, input:not(.wf-keys)')].filter((e) => e.checkVisibility({ visibilityProperty: true }) && e.getClientRects().length)`;
  assert.deepEqual(await page.eval(`[...new Set(${visible}.map((e) => e.className.split(' ')[0]))].sort()`), ['wg-db', 'wg-mute']);
  assert.equal(await page.eval(`${visible}.length`), 6);
  // A command key does nothing here, though it would in the shell.
  await page.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', ctrlKey: true, bubbles: true, cancelable: true }))`);
  assert.equal(await page.eval(`!!${q('.has-solo')}`), false);
  // Its presses reach its bus and nothing else.
  desk.sets.length = 0;
  for (const strip of ['ch/2', 'ch/1', 'bus/3']) await page.eval(`${q(`[data-strip="${strip}"] .wg-mute`)}.click()`);
  await page.eval(`(() => { const k = ${q('[data-strip="ch/1"] .wf-keys')}; k.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true, cancelable: true })); })()`);
  await until(() => new Set(desk.sets.map((s) => s.address)).size >= 4, { what: 'its sets' });
  assert.deepEqual([...new Set(desk.sets.map((s) => s.address))].sort(), ['/bus/03/mix/on', '/ch/01/mix/03/level', '/ch/01/mix/03/on', '/ch/02/mix/03/on']);

  // What the engineer links is for the engineer: here one channel moves, and one bus.
  for (const [n, raw] of [[1, 0.5], [2, 0.6], [5, 0.6]]) for (const to of ['03', '04']) desk.change(`/ch/0${n}/mix/${to}/level`, raw);
  await bus.kv.put('audio/desk/vca/1/strips', ['ch/1', 'ch/2', 'ch/5']);
  await bus.kv.put('audio/desk/vca/1/linkSends', true);
  await bus.kv.put('audio/desk/vca/2/strips', ['bus/3', 'bus/4']);
  await bus.kv.put('audio/desk/vca/2/link', true);
  await shows(`${q('[data-strip="ch/1"] .wg-db')}.textContent === '-10.0' && !${q('.wm-name i')}`, 'the levels, without marks');
  desk.sets.length = 0;
  await page.eval(`(() => { const k = ${q('[data-strip="ch/1"] .wf-keys')}; k.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true, cancelable: true })); })()`);
  await page.eval(`(() => { const k = ${q('[data-strip="bus/3"] .wf-keys')}; k.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true, cancelable: true })); })()`);
  await until(() => desk.sets.length >= 2, { what: 'both' });
  await wait(300);
  assert.deepEqual([...new Set(desk.sets.map((s) => s.address))].sort(), ['/bus/03/mix/fader', '/ch/01/mix/03/level']);
  // The engineer's next move takes the balance as the musician left it.
  const raw = (n) => desk.get(`/ch/0${n}/mix/03/level`);
  const apart = raw(2) - raw(1);
  await bus.kv.put('audio/desk/ch/2/send/bus/3/level', -7);
  assert.ok(Math.abs(raw(2) - 0.575) < 0.002 && Math.abs(raw(2) - raw(1) - apart) < 0.005, `${raw(1)} and ${raw(2)}`);
  for (const n of [1, 2]) await bus.kv.put(`audio/desk/vca/${n}/strips`, []);

  // On a phone the musician's own level is always there, however many strips there are to scroll through.
  await bus.kv.put(key, { ...layer, strips: Array.from({ length: 8 }, (_, i) => `ch/${i + 1}`) });
  await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 760, deviceScaleFactor: 2, mobile: true });
  await shows(`innerWidth === 390 && document.querySelectorAll('.wm-strip').length === 9`, 'the phone');
  await page.shot('musician-phone');
  assert.ok(await page.eval(`(() => { const b = ${q('.wm-pinned .wm-strip')}.getBoundingClientRect(), s = ${q('.wm-bank')}; return b.right <= 390 && b.bottom <= 760 && s.scrollWidth > s.clientWidth; })()`));
  await bus.kv.put(key, layer);
  await shows(`${strips} === 'ch/2,ch/1,bus/3'`, 'its strips');

  // An edit of another mix leaves the faders alone; one of this mix changes them; and it never becomes the main mix.
  await page.eval(`${q('[data-strip="ch/1"]')}.mark = true`);
  await bus.kv.put('audio/desk/layer/other', { name: 'Singer 1', order: 2, strips: ['ch/9'], to: 'bus/4' });
  await wait(300);
  assert.equal(await page.eval(`${q('[data-strip="ch/1"]')}.mark`), true);
  await bus.kv.put(key, { ...layer, strips: ['ch/7'] });
  await shows(`${strips} === 'ch/7,bus/3'`, 'the new strips');
  for (const to of [{ to: 'main/2' }, {}]) {
    const { to: _, ...rest } = layer;
    await bus.kv.put(key, { ...rest, ...to });
    await shows(`!${q('.wm')} && ${strips} === ''`, `no faders with ${JSON.stringify(to)}`);
    assert.equal(await page.eval(`${visible}.length`), 0, 'and no choice of another');
  }
  await bus.kv.put(key, layer);
  await shows(`${strips} === 'ch/2,ch/1,bus/3'`, 'the mix again');
  await bus.kv.delete(key);
  await shows(`!${q('.wm')} && /sound engineer|zvukára/.test(document.body.textContent)`, 'word that it is gone');
  await page.shot('musician-gone');
  assert.match(await page.eval('location.search'), /layer=%221234e567%22&kiosk=true/);

  // With the extension off there is no button that turns it on.
  await bus.kv.put('config/ext/audio', { enabled: false });
  await shows(`!!${q('.panel-card')}`, 'the card');
  assert.equal(await page.eval(`${visible}.length`), 0);
  assert.deepEqual(page.errors(), []);
});

test('copying a strip’s settings, keeping them as a preset, and taking them back', { timeout: 60_000, skip }, async (t) => {
  const desk = await startDesk('x32');
  for (const [i, name] of ['Lead', 'Choir', 'Piano'].entries()) desk.quiet(`/ch/0${i + 1}/config/name`, name);
  desk.quiet('/ch/01/dyn/on', 1);
  desk.quiet('/ch/01/eq/on', 1);
  const { page, bus, q, shows, click, text } = await open(t, 'x32', desk, pane('p1', 'audio/channel'), { width: 1100, height: 800 });
  const hold = async (selector) => {
    await page.eval(`${q(selector)}.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, isPrimary: true }))`);
    await wait(700);
    await page.eval(`${q(selector)}.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 1, isPrimary: true }))`);
  };
  const said = (pattern) => shows(`${pattern}.test(${q('.wy-foot [role=status]')}.textContent)`, `the word ${pattern}`);
  await shows(`!!${q('[data-section=eq] .wc-switch.on')}`, 'the first strip');
  await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => /^(Copy these|Kopírovať tieto)/.test(b.title)).click()`);
  await shows(`!${q('.wy')}.hidden && ${q('.wc-body')}.hidden && !!${q('[data-part="sends"]')}`, 'the copy view');
  assert.deepEqual(await page.eval(`[...document.querySelectorAll('.wy [data-part].on')].map((e) => e.dataset.part)`), ['filter', 'gate', 'dyn', 'eq'], 'the sound and nothing of the mix');
  assert.equal(await page.eval(`!!${q('.wy [data-pick="ch/1"]')} || !!${q('.wy [data-pick="dca/1"]')}`), false, 'not to itself, nor to what has no such settings');
  assert.equal(await page.eval(`${q('[data-copy]')}.disabled`), true);
  await click('.wy [data-pick="ch/2"]');
  await click('.wy [data-pick="ch/3"]');
  await click('.wy [data-part="gate"]');
  await shows(`/Choir, Piano/.test(${q('[data-copy]')}.textContent)`, 'where to');
  await page.shot('copy');
  desk.sets.length = 0;
  await click('[data-copy]');
  await wait(100);
  assert.deepEqual(desk.sets, [], 'a press is no hold');
  await hold('[data-copy]');
  await said('/Choir, Piano/');
  assert.deepEqual([...new Set(desk.sets.map((s) => s.address))].sort(), ['/ch/02/dyn/on', '/ch/02/eq/on', '/ch/03/dyn/on', '/ch/03/eq/on'], 'what differed, and no gate');
  await page.shot('copy-done');
  await hold('[data-undo]');
  await said('/as before|pôvodný/');
  for (const n of [2, 3]) assert.deepEqual([desk.get(`/ch/0${n}/dyn/on`), desk.get(`/ch/0${n}/eq/on`)], [0, 0]);
  assert.equal(await page.eval(`${q('[data-undo]')}.hidden`), true);

  // Kept as a preset, it can go on any strip later.
  await page.eval(`[...document.querySelectorAll('.wy .sc-btn')].find((b) => /^(Save as|Uložiť ako)/.test(b.textContent.trim())).click()`);
  await shows(`!!${q('.sc-prompt input')}`, 'the question for a name');
  assert.equal(await page.eval(`${q('.sc-prompt input')}.value`), 'Lead');
  await page.eval(`${q('.sc-prompt input')}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  await shows(`${q('.wy select')}.querySelectorAll('optgroup option').length === 1`, 'the preset');
  const [[key, preset]] = [...(await bus.kv.fetchAll('config/audio/presets/*'))];
  assert.deepEqual([preset.name, preset.desk, preset.values['dyn/on'], 'gate/on' in preset.values, Object.keys(preset.values).some((leaf) => /^(send|input|source|insert)/.test(leaf))], ['Lead', 'x32', true, false, false]);
  await bus.kv.put(key, { ...preset, desk: 'wing', values: { ...preset.values, 'eq/2/gain': 99 } });
  await page.eval(`(() => { const s = ${q('.wy select')}; s.value = ${JSON.stringify(key.split('/').at(-1))}; s.dispatchEvent(new Event('change')); })()`);
  await shows(`/WING/.test(${q('.wy-body > .sc-hint')}.textContent) && !!${q('.wy [data-pick="ch/1"]')}`, 'that it is from another make, and every strip to choose');
  await hold('[data-copy]');
  await said('/2 (Gain|Zisk)/');
  assert.equal(desk.get('/ch/02/dyn/on'), 1);
  await page.shot('preset');
  await bus.kv.delete(key);
  await shows(`${q('.wy select')}.value === '' && !${q('.wy optgroup')}`, 'the preset gone');
  await page.eval(`[...document.querySelectorAll('.wy .sc-btn')].find((b) => /^(Done|Hotovo)/.test(b.textContent.trim())).click()`);
  await shows(`${q('.wy')}.hidden && !${q('.wc-body')}.hidden`, 'the settings again');
  assert.deepEqual(page.errors(), []);
});

test('SQ: no names, meters or processing, so none are shown', { timeout: 60_000, skip }, async (t) => {
  const desk = await startSq({});
  const { page, bus, q, shows, text, menu } = await open(t, 'sq', desk, both, { width: 1300, height: 800 });
  await shows(`document.querySelectorAll('.wm-bank .wm-strip').length === 16 && ${q('.wm-bank [data-strip="ch/1"] .wg-db')}.textContent === '0.0'`, 'the first bank');
  assert.equal(await text('.wm-bank [data-strip="ch/1"] b'), 'CH 1');
  assert.equal(await page.eval(`getComputedStyle(${q('.wm-bank [data-strip="ch/1"] .wg-solo')}).visibility`), 'hidden');
  await shows(`document.querySelectorAll('.wc-sec').length === 1 && !!${q('[data-section=sends] [data-route="send/grp/12"]')}`, 'the sends alone');
  await page.shot('sq-desktop');
  await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => /^(Copy these|Kopírovať tieto)/.test(b.title)).click()`);
  await shows(`[...document.querySelectorAll('.wy [data-part]')].map((e) => e.dataset.part).join() === 'sends,level' && /Choose what|čo kopírovať/.test(${q('[data-copy]')}.textContent)`, 'what an SQ has to copy');
  await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => /^(Copy these|Kopírovať tieto)/.test(b.title)).click()`);
  await page.eval(`${q('[data-route="send/bus/5"] .wg-mute')}.click()`);
  await until(() => desk.get('60 48') === 1, { what: 'the assignment' });
  await menu('/^(Scenes|Scény)/', '/number|čísla/');
  await shows(`!!${q('.sc-prompt input')}`, 'the question for a number');
  await page.eval(`(() => { const i = ${q('.sc-prompt input')}; i.value = '12'; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
  await until(() => desk.scenes.at(-1) === 12, { what: 'the scene' });

  // Another desk takes its place: its strips, not the old ones.
  const other = await startDesk('xair');
  t.after(() => other.stop());
  await bus.kv.put('channel/audio/desk', { type: 'xair', address: other.address }, { merge: true });
  await shows(`[...document.querySelectorAll('.pane-toolbar .tb-btn .tb-label')].some((e) => e.textContent === 'FXS') && document.querySelectorAll('.wc-sec').length > 6`, 'the other desk');
  assert.equal((await bus.kv.fetchAll('audio/desk/ch/17/*')).size, 0);
  await wait(300);
  await page.shot('xair-desktop');
  assert.deepEqual(page.errors(), []);
});
