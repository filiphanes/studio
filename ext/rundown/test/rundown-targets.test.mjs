/**
 * What a cue is for, in the browser: a cue item with a target (a desk's strip, a mute group, a cue list, a layer, an
 * output) shows it in the Inspector and names it in the list; a desk cue starts with none chosen, marked, and the
 * engine refuses to fire it. A command whose argument may be null has fields, not a text field with "[object Object]".
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/rundown/test/rundown-targets.test.mjs     (SHOTS=<dir> for screenshots)
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { startDesk } from '../../audio/test/fake-osc.mjs';
import { startStation } from '../../../test/helpers/station.mjs';
import { readRundown, split } from '../store.js';

const cue = (id, title, ...actions) => ({ id, title, actions: actions.map(([key, value, op = 'set']) => ({ op, key, value })) });

test('rundown cues: the target of a cue is chosen in the Inspector and named in the list', { timeout: 110_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined }, async (t) => {
  const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel }], activePanel: `${id}t` });
  const desk = await startDesk('x32');
  t.after(() => desk.stop());
  for (const [i, name] of ['Kick', 'Vocal'].entries()) desk.quiet(`/ch/0${i + 1}/config/name`, name);
  desk.quiet('/-show/showfile/scene/003/hasdata', 1);
  desk.quiet('/-show/showfile/scene/003/name', 'Worship');
  const { page, bus } = await startStation(t, {
    prefix: 'studio-targets-',
    layout: 'targets',
    width: 1400,
    height: 800,
    ready: (b) => until(async () => (await b.kv.fetch('audio/foh/status').catch(() => null))?.state === 'online', { timeout: 30_000, what: 'the desk' }),
    seed: {
      'layout/targets': { id: 'targets', name: 'Targets', order: 9, tree: { type: 'split', id: 's', direction: 'horizontal', ratio: 0.55, a: pane('a', 'rundown/rundown'), b: pane('b', 'shell/inspector') } },
      ...Object.fromEntries(['audio', 'dmx', 'playout'].map((id) => [`config/ext/${id}`, { enabled: true }])),
      'channel/audio/foh': { name: 'FOH', order: 0, type: 'x32', address: desk.address },
      'channel/audio/stream': { name: 'Stream', order: 1, type: 'playout', address: 'program' },
      'channel/media/program': { name: 'Main screen', order: 1 },
      'channel/playout/program': { name: 'Program', order: 1 },
      'dmx/cuelist/2': { name: 'Worship', cues: [] },
      ...Object.fromEntries(split({
        id: 'show',
        name: 'Show',
        items: [
          cue('fader', 'Fader', ['audio/foh/{strip}/fader', null]),
          cue('mute', '', ['audio/foh/ch/1/mute', true]),
          cue('group', 'Group', ['audio/foh/mgrp/{group}/mute', true]),
          cue('light', 'Light', ['dmx/cuelist/1/current', 3]),
          cue('layer', 'Layer', ['playout/program/layer/10/on', true]),
          cue('output', 'Output', ['playout/program/output/{output}/on', true]),
          cue('go', 'Go', ['dmx/@command/go', { cuelist: 1 }, 'get']),
          cue('stop', '', ['ograf/@command/stopAll', null, 'get']),
          { ...cue('volume', '', ['media/program/volume', 0.5]), plannedTime: '09:55' },
          cue('own', '', ['probe/own/key', 1]),
          cue('scene', '', ['audio/@command/sceneRecall', { channel: 'stream' }, 'get']),
        ],
      })),
      'rundown/active': 'show',
    },
  });
  await page.send('Emulation.setFocusEmulationEnabled', { enabled: true }); // fields act on focus and blur
  await until(() => page.eval(`document.querySelectorAll('.rd-rows .rd-cue').length === 11`), { what: 'the cues' });

  const rowText = (i) => page.eval(`document.querySelectorAll('.rd-rows .rd-cue')[${i}].querySelector('.rd-main').textContent`);
  const rowSays = (i, text) => until(async () => (await rowText(i)).includes(text), { what: `"${text}" in row ${i}` }).catch(async (e) => assert.fail(`${e.message}: ${await rowText(i)}`));
  const action = async (i) => (await readRundown(bus.kv, 'show')).items[i].actions[0];
  const open = async (i) => {
    const id = (await readRundown(bus.kv, 'show')).items[i].actions[0].key;
    await page.eval(`document.querySelectorAll('.rd-rows .rd-cue')[${i}].querySelector('.rd-main').click()`);
    await until(() => page.eval(`document.querySelector('.rd-action-b')?.dataset.address === ${JSON.stringify(id)}`), { what: `cue ${i} in the Inspector` });
  };
  const labels = () => page.eval(`[...document.querySelectorAll('.rd-action-b .sc-field-label b')].map((b) => b.textContent.trim())`);
  /** The labels that carry the ⚠. */
  const marked = () => page.eval(`[...document.querySelectorAll('.rd-action-b .sc-field-label b')].filter((b) => getComputedStyle(b, '::before').content.includes('⚠')).map((b) => b.textContent.trim())`);
  /** An expression: the control of the field with a label. */
  const field = (label) => `[...document.querySelectorAll('.rd-action-b .sc-field')].find((f) => f.querySelector('.sc-field-label b')?.textContent.trim() === ${JSON.stringify(label)}).querySelector('input, select')`;
  const menu = `[...document.querySelectorAll('.picker.ac .picker-item')].map((e) => e.textContent.trim())`;
  const type = (label, text) => page.eval(`(() => { const i = ${field(label)}; i.focus(); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);

  await t.test('the list says what each cue does and where', async () => {
    await rowSays(0, '→ FOH · ?');
    await rowSays(1, 'Desk mute→ FOH · Kick'); // the name, then where, on one line
    await rowSays(2, '→ FOH · ?');
    await rowSays(3, '→ Cuelist 1');
    await rowSays(4, '→ Program · Layer 10');
    await rowSays(5, '→ Program · ?');
    await rowSays(7, 'Stop all OGraf sources');
    await rowSays(8, 'Media: Volume → Main screen = 0.5');
    await rowSays(9, 'probe/own/key = 1'); // declared by nobody: its address is all there is
    assert.doesNotMatch(await page.eval(`document.querySelector('.rd-rows').textContent`), /audio\/|playout\/|dmx\/|ograf\/|media\/|\{/, 'no raw addresses');
    assert.equal(await page.eval(`document.querySelectorAll('.rd-rows .rd-cue')[3].querySelector('.rd-main').textContent`), 'Light→ Cuelist 1', 'a titled cue: its title and where, nothing twice');
    assert.match(await page.eval(`document.querySelectorAll('.rd-rows .rd-cue')[3].title`), /Lighting cue: 3 → Cuelist 1/, 'what it does is in the tooltip');
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('.rd-rows .rd-cue')[0].querySelectorAll('.rd-n, .rd-ico')].map((e) => e.className)`), ['rd-n', 'rd-ico'], 'the number, then the icon');
    const row = (i, what) => page.eval(`document.querySelectorAll('.rd-rows .rd-cue')[${i}]${what}`);
    assert.match(await row(7, '.title'), /ograf\/@command\/stopAll/, 'the address is in the tooltip');
    assert.equal(await row(8, `.querySelector('.rd-plan').textContent`), '9h55m', 'the planned time, like a duration');
    await page.shot('20-targets-list');
  });

  await t.test('an unchosen strip is marked, refused by the engine, and picked by its name', async () => {
    await open(0);
    assert.equal(await page.eval(`document.querySelector('.rd-action-b').classList.contains('incomplete')`), true);
    assert.deepEqual(await labels(), ['Desk', 'Strip', 'Fader', 'Goes back']);
    assert.match(await page.eval(`document.querySelector('.rd-action-b').textContent`), /—/, 'no level is shown as none, not as 0 dB');
    assert.doesNotMatch(await page.eval(`document.querySelector('.rd-action-b').textContent`), /Invalid/);
    assert.deepEqual(await marked(), ['Strip', 'Fader']);
    await page.shot('21-unchosen');
    // Fired without a strip, the engine says so and the desk gets nothing.
    const errors = [];
    const stop = bus.subscribe('event/rundown/error', (data) => errors.push(data));
    await wait(200);
    const sent = desk.sets.length;
    await bus.kv.put('rundown/cue', 'fader');
    await until(() => errors.length > 0, { what: 'the refusal' });
    assert.match(JSON.stringify(errors), /nothing chosen for \{strip\}/);
    assert.equal(desk.sets.length, sent, 'no fader moved');
    stop?.();

    await type('Strip', 'voc');
    await until(async () => (await page.eval(menu)).length === 1, { what: 'one strip found' });
    assert.match((await page.eval(menu))[0], /Vocal/);
    await page.shot('22-strip-search');
    await page.key('ArrowDown');
    await page.key('Enter');
    await until(async () => (await action(0)).key === 'audio/foh/ch/2/fader', { what: 'the chosen strip in the cue' });
    await rowSays(0, '→ FOH · Vocal');
    await until(async () => (await page.eval(`${field('Strip')}.value`)) === 'Vocal · ch/2', { what: 'the strip shown by its name' });
    await wait(500); // the desk's own form for this fader
    await page.shot('23-chosen');
    assert.equal(await page.eval(`document.querySelectorAll('.picker.ac').length`), 0, 'the list stays closed after a pick');
    assert.deepEqual(await marked(), ['Fader'], 'still no level');
  });

  await t.test('a strip can be typed; anything else is dropped', async () => {
    await open(1);
    for (const [text, key] of [['bus/3', 'audio/foh/bus/3/mute'], ['nonsense', 'audio/foh/bus/3/mute']]) {
      await type('Strip', text);
      await page.eval(`${field('Strip')}.blur()`);
      await wait(600); // longer than the debounced cue write
      assert.equal((await action(1)).key, key, text);
    }
    assert.equal((await action(1)).value, true, 'the value stays');
  });

  await t.test('the same strip of another desk', async () => {
    await open(1);
    const choose = (id) => page.eval(`(() => { const s = ${field('Desk')}; s.value = '${id}'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    assert.deepEqual(await page.eval(`[...${field('Desk')}.options].map((o) => o.text)`), ['FOH', 'Stream']);
    await choose('stream');
    await until(async () => (await action(1)).key === 'audio/stream/bus/3/mute', { what: 'the other desk in the cue' });
    await rowSays(1, '→ Stream · bus/3');
    await choose('foh');
    await until(async () => (await action(1)).key === 'audio/foh/bus/3/mute', { what: 'the first again' });
  });

  await t.test('a scene: those of the desk the cue names', async () => {
    await rowSays(10, 'Desk scene→ Stream');
    await open(10);
    await type('Scene', 'wor');
    await until(async () => /No match/i.test((await page.eval(menu)).join()), { what: 'the answer that Playout has none' });
    await type('Scene', '');
    await page.eval(`${field('Scene')}.blur()`);
    await type('Desk', 'foh');
    await page.eval(`${field('Desk')}.blur()`);
    await until(async () => (await action(10)).value.channel === 'foh', { what: 'the desk in the cue' });
    await type('Scene', '');
    await until(async () => (await page.eval(menu)).join() === 'Worship', { what: 'the scenes of the desk' });
    await page.shot('24-scene-of-a-desk');
    await page.key('ArrowDown');
    await page.key('Enter');
    await rowSays(10, 'Desk scene: Worship→ FOH');
  });

  await t.test('a cue list, a layer', async () => {
    await open(3);
    await type('Cuelist', 'wor');
    await until(async () => (await page.eval(menu)).some((x) => x.includes('Worship')), { what: 'the cue list by name' });
    await page.key('ArrowDown');
    await page.key('Enter');
    await until(async () => (await action(3)).key === 'dmx/cuelist/2/current', { what: 'the other cue list' });
    await rowSays(3, '→ Worship');
    await open(4);
    assert.deepEqual((await labels()).slice(0, 2), ['Channel', 'Layer']);
    await type('Layer', '20');
    await page.eval(`${field('Layer')}.blur()`);
    await until(async () => (await action(4)).key === 'playout/program/layer/20/on', { what: 'the other layer' });
    await rowSays(4, 'Layer 20');
    await page.shot('24-layer');
  });

  await t.test('a command whose argument may be null has its fields', async () => {
    for (const [i, label] of [[6, 'Cuelist'], [7, 'Renderer']]) {
      await open(i);
      await until(async () => (await labels()).includes(label), { what: `the ${label} field` });
      assert.equal(await page.eval(`[...document.querySelectorAll('.rd-cue-form input')].some((x) => x.value.includes('[object'))`), false);
      await page.shot(`25-command-${label.toLowerCase()}`);
    }
  });

  await t.test('the Address list: names once, each with its address; the planned time is typed like a duration', async () => {
    await open(9);
    await type('Address', '');
    await until(async () => (await page.eval(menu)).length > 40, { what: 'the whole list' });
    const items = await page.eval(`[...document.querySelectorAll('.picker.ac .picker-item')].map((e) => ({ name: e.querySelector('.ac-main').textContent, address: e.querySelector('.ac-hint')?.textContent ?? '', title: e.title }))`);
    assert.deepEqual(items.filter((it) => !(it.address || it.name).includes('/') || it.title !== (it.address || it.name)), [], 'every row shows its address');
    // A state and a command may share one (Blackout): their icons and addresses tell them apart.
    const names = items.map((it) => `${it.name}${it.address.includes('/@command/') ? ' (command)' : ''}`);
    assert.deepEqual(names.filter((name, i) => names.indexOf(name) !== i), [], 'no two rows have one name');
    assert.ok(items.some((it) => it.address === 'media/program/volume'), 'a parameter of a channel');
    await page.shot('26-address-list');
    await type('Address', 'stopall');
    await until(async () => (await page.eval(menu))[0]?.includes('ograf/@command/stopAll'), { what: 'an address found by its text' });
    await page.key('Escape');

    await open(8);
    assert.match(await page.eval(`document.querySelector('.rd-action-b .sc-field-label').title`), /media\/program\/volume$/, 'the address on the label');
    const time = `document.querySelector('.rd-cue-form input[id$="plannedTime"]')`;
    assert.equal(await page.eval(`${time}.value`), '9h55m');
    await page.eval(`(() => { const i = ${time}; i.value = '18:30'; i.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    assert.equal(await page.eval(`${time}.value`), '18h30m');
    await until(async () => (await readRundown(bus.kv, 'show')).items[8].plannedTime === '18:30', { what: 'the stored time' });
    await until(() => page.eval(`document.querySelectorAll('.rd-rows .rd-cue')[8].querySelector('.rd-plan').textContent === '18h30m'`), { what: 'the row' });
    await page.shot('27-planned');
  });

  await t.test('the arrows select like a click and fire nothing; Space is GO, and a space in a text field', async () => {
    const state = () => page.eval(`(() => { const rows = [...document.querySelectorAll('.rd-rows .rd-cue')]; return { focus: rows.indexOf(document.activeElement), selected: rows.flatMap((r, i) => (r.classList.contains('sel') ? [i] : [])), title: document.querySelector('.rd-cue-form input[id$="-title"]')?.value }; })()`);
    const at = (i, title) => until(async () => JSON.stringify(await state()) === JSON.stringify({ focus: i, selected: [i], title }), { what: `cue ${i} focused, selected and in the Inspector` }).catch(async (e) => assert.fail(`${e.message}: ${JSON.stringify(await state())}`));
    const fired = async () => (await bus.kv.fetch('rundown/live'))?.cue; // the playhead
    const before = await fired();
    await page.eval(`(() => { const r = document.querySelectorAll('.rd-rows .rd-cue')[2]; r.focus(); r.click(); })()`);
    await at(2, 'Group');
    await page.key('ArrowDown');
    await at(3, 'Light');
    await page.key('ArrowDown');
    await at(4, 'Layer');
    await page.key('ArrowUp');
    await at(3, 'Light');
    await page.eval(`document.querySelectorAll('.rd-rows .rd-cue')[0].focus()`);
    await page.key('ArrowUp'); // nothing above the first
    assert.equal((await state()).focus, 0);
    assert.equal(await fired(), before, 'nothing was fired');

    await page.eval(`document.querySelector('.rd-cue-form input[id$="-title"]').focus()`);
    await page.key(' ');
    await wait(300);
    assert.equal(await fired(), before, 'typing fires nothing');
    await page.eval(`document.querySelectorAll('.rd-rows .rd-cue')[3].focus()`);
    await page.key(' ');
    await until(async () => (await fired()) === 'mute', { what: 'GO: the next cue, not the selected one' });
  });

  assert.deepEqual(page.errors(), []);
});
