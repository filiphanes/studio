/**
 * Undo and redo on a station in headless Chromium against a real hub, the Rundown, Media and the lighting engine: cues, a group
 * with its subcues, a whole list, a channel with its parameters, a cuelist with its cues, the layout and the keys. What is on air
 * and what another station edits meanwhile stays as it is.
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs test/undo-station.test.mjs     (SHOTS=<dir> for screenshots)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { CHROME, until as untilIn, wait } from './helpers/browser-harness.mjs';
import { startStation } from './helpers/station.mjs';
import { split } from '../ext/rundown/store.js';

const demo = Object.entries(JSON.parse(fs.readFileSync(new URL('../ext/dmx/demo.show.json', import.meta.url), 'utf8')).records).filter(([k]) => /^(family|channel-type|fixture-type|fixture)\/\d+$/.test(k));
const fixtureKey = `dmx/${demo.find(([k]) => k.startsWith('fixture/'))[0]}`;
const until = (fn, opts) => untilIn(fn, { timeout: 5000, ...opts });
const pane = (id, ...panels) => ({ type: 'pane', id, tabs: panels.map((panel, i) => ({ id: `${id}${i}`, panel })), activePanel: `${id}0` });
const tree = {
  type: 'split', id: 's', direction: 'horizontal', ratio: 0.4,
  a: pane('a', 'rundown/rundown'),
  b: { type: 'split', id: 's2', direction: 'vertical', ratio: 0.5, a: pane('b', 'shell/inspector', 'shell/clock'), b: pane('c', 'media/player') },
};
const note = (id, title, more = {}) => ({ id, title, actions: [], ...more });

test('undo and redo on a station', { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-undo-',
    layout: 'desk',
    width: 1500,
    height: 800,
    seed: {
      'config/ext/dmx': { enabled: true },
      'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree },
      'channel/media/program': { name: 'Main screen', order: 1 },
      'channel/media/foyer': { name: 'Foyer', order: 2 },
      'media/foyer/volume': 0.4,
      'media/foyer/loop': true,
      ...Object.fromEntries(demo.map(([k, x]) => [`dmx/${k}`, x])),
      'dmx/cuelist/3': { name: 'Worship' },
      'dmx/cue/3/1': { name: 'Warm', values: [] },
      'dmx/cue/3/2': { name: 'Cold', values: [] },
      ...Object.fromEntries(split({ id: 'show', name: 'Show', items: [note('open', 'Doors open'), note('songs', 'Songs', { group: 'step' }), note('song1', 'First song', { parent: 'songs' }), note('song2', 'Second song', { parent: 'songs' }), note('end', 'End')] })),
      ...Object.fromEntries(split({ id: 'other', name: 'Other', items: [note('x', 'X')] })),
      'rundown/active': 'show',
    },
    ready: async (b) => {
      for (const ext of ['rundown', 'media']) await until(async () => (await b.kv.fetch(`ext/${ext}/${b.server.name}`).catch(() => null))?.status === 'running', { timeout: 30_000, what: ext });
      await until(async () => (await b.kv.fetch('dmx/status').catch(() => null))?.compiled, { timeout: 30_000, what: 'the lighting engine' });
    },
  });
  await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  const read = (key) => bus.kv.fetch(key);
  const holds = async (key, want, what = key) => {
    const text = JSON.stringify(want);
    await until(async () => JSON.stringify(await read(key)) === text, { what }).catch(() => {});
    assert.deepEqual(await read(key), want, what);
  };
  const keysOf = async (pattern) => (await bus.kv.keys(pattern)).sort();
  /** A real key press: `mod` 2 is Ctrl, 10 Ctrl+Shift. */
  const press = async (key, code, mod = 2) => {
    const event = { key, code, modifiers: mod, windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0) };
    await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...event });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  };
  const undo = () => press('z', 'KeyZ');
  const redo = () => press('Z', 'KeyZ', 10);
  const toastText = () => page.eval(`[...document.querySelectorAll('.toast:not(.out) .toast-msg')].at(-1)?.textContent ?? null`);
  /** The message that a step was overtaken, and what it names. */
  const tells = async (name) => {
    const text = new RegExp(`${name} was changed or used since`);
    await until(async () => text.test(await toastText()), { what: name }).catch(() => {});
    assert.match(String(await toastText()), text);
  };
  const says = (text) => until(async () => (await toastText()) === text, { what: text }).catch(async () => assert.equal(await toastText(), text));
  const rows = () => page.eval(`[...document.querySelectorAll('.rd-rows .rd-cue')].map((r) => r.querySelector('.rd-n').textContent + ' ' + r.querySelector('.rd-t').textContent)`);
  const shows = (want) => until(async () => JSON.stringify(await rows()) === JSON.stringify(want), { what: want.join() }).catch(async () => assert.deepEqual(await rows(), want));
  const row = (name) => `[...document.querySelectorAll('.rd-rows .rd-cue')].find((r) => r.querySelector('.rd-t').textContent === ${JSON.stringify(name)})`;
  const centre = (js) => page.eval(`(() => { const e = ${js}; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  const item = (label) => `[...document.querySelectorAll('.picker:popover-open .picker-item')].find((b) => b.textContent.includes(${JSON.stringify(label)}))`;
  const button = (id) => page.eval(`(() => { const b = document.querySelector('.undo-btn[data-command="${id}"]'); return [b.disabled, b.title]; })()`);
  /** What an edit in a panel does: a write through the page's bus, after a gesture of its own. */
  const edit = (js) => page.eval(`(async () => { window.dispatchEvent(new PointerEvent('pointerdown')); window.dispatchEvent(new PointerEvent('pointerup')); const { bus } = await import('/bus-client.js'); await ${js}; })()`);
  const all = ['1 Doors open', '2 Songs', '2.1 First song', '2.2 Second song', '3 End'];
  await shows(all);
  await until(() => page.eval(`import('./schemas.js').then((m) => ['dmx/cuelist/3', 'channel/media/foyer', 'rundown/list/show'].every((k) => m.schemaFor(k)?.schema.undo === true))`), { what: 'the manifests' });
  await wait(500); // the layout saves what the panels add to it

  await t.test('nothing to undo: the buttons are off and the key says nothing', async () => {
    assert.equal((await button('shell.undo'))[0], true);
    await undo();
    await wait(200);
    assert.equal(await toastText(), null);
  });

  await t.test('a cue deleted with the keyboard comes back in its place, and goes again', async () => {
    const before = await read('rundown/list/show/cues/end');
    await page.eval(`${row('End')}.focus()`);
    await page.key('Delete');
    await shows(all.slice(0, 4));
    await until(async () => (await button('shell.undo'))[1].startsWith('Undo: Cue End ('), { what: 'the button names it' });
    await undo();
    await shows(all);
    await says('Undone: Cue End');
    assert.deepEqual(await read('rundown/list/show/cues/end'), before);
    await page.shot('undo-1-cue');
    await redo();
    await shows(all.slice(0, 4));
    await says('Redone: Cue End');
    await page.click(...(await centre(`document.querySelector('.undo-btn[data-command="shell.undo"]')`)));
    await shows(all);
  });

  await t.test('a group comes back with the subcues its owner deleted', async () => {
    const before = await bus.kv.fetchAll('rundown/list/show/cues/*');
    await page.click(...(await centre(`${row('Songs')}.querySelector('.rd-t')`)), 'right');
    await until(() => page.eval(`!!${item('Remove with its cues')}`), { what: 'the menu' });
    await page.confirm(item('Remove with its cues'));
    await shows(['1 Doors open', '2 End']);
    await until(async () => (await keysOf('rundown/list/show/cues/*')).length === 2, { what: 'the subcues gone' });
    await undo();
    await shows(all);
    assert.deepEqual(await bus.kv.fetchAll('rundown/list/show/cues/*').then((m) => Object.fromEntries([...m].sort())), Object.fromEntries([...before].sort()));
    assert.equal(await page.eval(`document.querySelectorAll('.toast.error').length`), 0);
  });

  await t.test('a list, a channel and a cuelist come back with all that was theirs', async () => {
    const parts = { 'rundown/list/other': 'rundown/list/other/**', 'channel/media/foyer': 'media/foyer/**' };
    for (const [key, pattern] of Object.entries(parts)) {
      const before = await bus.kv.fetchAll(pattern);
      const record = await read(key);
      await edit(`bus.kv.delete('${key}')`);
      await until(async () => (await read(key)) === undefined && (await keysOf(pattern)).length === 0, { what: `${pattern} gone` });
      await undo();
      await holds(key, record);
      for (const [k, v] of before) if (!k.endsWith('/live')) await holds(k, v);
    }
    // By the panels' own way: the lighting panels name the cues that go along.
    const cues = await bus.kv.fetchAll('dmx/cue/3/*');
    assert.equal(cues.size, 2);
    await edit(`bus.kv.delete('dmx/cuelist/3', { along: ['dmx/cue/3/*'] })`);
    await until(async () => (await keysOf('dmx/cue/3/*')).length === 0, { what: 'the cues gone' });
    await undo();
    await says('Undone: Cuelist 3 Worship');
    await until(async () => (await keysOf('dmx/cue/3/*')).length === 2, { what: 'the cues back' });
    for (const [k, v] of cues) await holds(k, v);
  });

  await t.test('what another station changed in the same record stays; what it changed in the same field is told', async () => {
    const key = 'rundown/list/show/cues/open';
    await edit(`bus.kv.put('${key}', { title: 'Doors' }, { merge: true })`);
    await bus.kv.put(key, { color: 'red' }, { merge: true });
    await undo();
    await until(async () => (await read(key)).title === 'Doors open', { what: 'the title back' });
    assert.equal((await read(key)).color, 'red');
    await edit(`bus.kv.put('${key}', { title: 'Mine' }, { merge: true })`);
    await bus.kv.put(key, { title: 'Theirs' }, { merge: true });
    await undo();
    await tells('Cue Mine');
    assert.equal((await read(key)).title, 'Theirs');
    await bus.kv.put(key, { title: 'Doors open' }, { merge: true });
  });

  await t.test('what was made here and is in use since is not deleted: a channel that plays, a list and a group with a cue of another station', async () => {
    const used = {
      'channel/media/stage': [{ name: 'Stage' }, 'media/stage/volume', 0.3, 'Media channel Stage'],
      'rundown/list/fresh': [{ name: 'Fresh' }, 'rundown/list/fresh/cues/a', { title: 'Theirs', actions: [], order: 1 }, 'Rundown Fresh'],
    };
    for (const [key, [record, below, value, name]] of Object.entries(used)) {
      await edit(`bus.kv.put('${key}', ${JSON.stringify(record)}, { create: true })`);
      await bus.kv.put(below, value);
      await undo();
      await tells(name);
      assert.deepEqual([(await read(key))?.name, await read(below)], [record.name, value]);
      await bus.kv.delete(key);
    }
    // By the panel's own way: its ＋ Group, then a cue put into it elsewhere.
    const before = await keysOf('rundown/list/show/cues/*');
    await page.click(...(await centre(`[...document.querySelectorAll('.rd-adds button')].at(-1)`)));
    await until(() => page.eval(`!!${item('Step with GO')}`), { what: 'the kinds of groups' });
    await page.click(...(await centre(item('Step with GO'))));
    const group = await until(async () => (await keysOf('rundown/list/show/cues/*')).find((k) => !before.includes(k)), { what: 'the new group' });
    await page.key('Escape');
    await bus.kv.put('rundown/list/show/cues/guest', { title: 'Guest', actions: [], order: 99, parent: group.split('/').pop() });
    await undo();
    await tells('Cue'); // it has no title yet
    assert.equal((await read('rundown/list/show/cues/guest'))?.title, 'Guest');
    await bus.kv.delete(group);
    await until(async () => (await keysOf('rundown/list/show/cues/*')).join() === before.join(), { what: 'the cues as before' });
  });

  await t.test('a fixture that another station uses since is not deleted: in a group, in a cue', async () => {
    const fixture = { name: 'New', fixtureType: (await read(fixtureKey)).fixtureType, universe: 9, address: 1 };
    const [first] = await keysOf('dmx/family/*');
    assert.ok(first);
    // A group that names the number already, as a range does, is no use of the new one.
    await bus.kv.put('dmx/group/71', { name: 'All', lines: [{ plus: true, target: 'fixture', from: 1, thru: true, to: 999 }] });
    await edit(`bus.kv.put('dmx/fixture/801', ${JSON.stringify(fixture)}, { create: true })`);
    await undo();
    await says('Undone: Fixture 801 New');
    await holds('dmx/fixture/801', undefined);
    await redo();
    await says('Redone: Fixture 801 New');
    await bus.kv.put('dmx/group/72', { name: 'Theirs', lines: [{ plus: true, target: 'fixture', from: 801, thru: false, to: 801 }] });
    await undo();
    await tells('Fixture 801 New');
    assert.equal((await read('dmx/fixture/801')).name, 'New');

    await edit(`bus.kv.put('dmx/cuelist/81', { name: 'Mine' }, { create: true })`);
    await bus.kv.put('rundown/list/show/cues/end', { actions: [{ op: 'get', key: 'dmx/@command/go', value: { cuelist: 81 } }] }, { merge: true });
    await undo();
    await tells('Cuelist 81 Mine');
    assert.equal((await read('dmx/cuelist/81')).name, 'Mine');
    await bus.kv.put('rundown/list/show/cues/end', { actions: [] }, { merge: true });
  });

  await t.test('a media file deleted or renamed in the panel', async () => {
    const files = `${await page.eval('location.origin')}/files/ograf/media`;
    const got = async (name) => (await fetch(`${files}/${name}`)).status;
    const go = (js) => page.eval(`(async () => { const { createFiles } = await import('/files.js'); const { undo } = await import('/panel-ctx.js'); await createFiles('ograf', { onEdit: undo.did }).${js}; })()`);
    await fetch(`${files}/one.txt`, { method: 'PUT', body: 'one' });
    await go(`rename('media/one.txt', 'two.txt')`);
    await go(`remove('media/two.txt')`);
    assert.deepEqual([await got('one.txt'), await got('two.txt')], [404, 404]);
    await undo();
    await says('Undone: two.txt');
    assert.equal(await got('two.txt'), 200);
    await undo();
    await says('Undone: two.txt');
    await until(async () => (await got('one.txt')) === 200, { what: 'the old name' });
    await redo();
    await redo();
    await until(async () => (await got('one.txt')) === 404 && (await got('two.txt')) === 404, { what: 'deleted again' });
    await undo();
    await until(async () => (await got('two.txt')) === 200, { what: 'back again' });
    // Another file of that name by now stays.
    await fetch(`${files}/two.txt`, { method: 'PUT', body: 'theirs' });
    await redo();
    await tells('two.txt');
    assert.equal(await (await fetch(`${files}/two.txt`)).text(), 'theirs');
  });

  await t.test('operating the show is no edit', async () => {
    const before = await button('shell.undo');
    await edit(`bus.kv.put('dmx/gm', 0.5)`);
    await edit(`bus.kv.put('rundown/hold', true)`);
    assert.deepEqual(await button('shell.undo'), before);
    await undo();
    await wait(200);
    assert.equal(await read('dmx/gm'), 0.5);
    assert.equal(await read('rundown/hold'), true);
    await redo();
    await wait(200);
  });

  await t.test('a text field that was typed in takes back its own text', async () => {
    const key = 'rundown/list/show/cues/end';
    await edit(`bus.kv.put('${key}', { title: 'The end' }, { merge: true })`);
    await shows([...all.slice(0, 4), '3 The end']);
    await page.eval(`document.body.append(Object.assign(document.createElement('input'), { id: 'probe', value: 'x' })); document.getElementById('probe').focus()`);
    await page.send('Input.insertText', { text: 'typed' });
    await undo();
    await wait(300);
    assert.equal((await read(key)).title, 'The end', 'the edit stays while there is typing to take back');
    // Focused again and not typed in: the key is the page's.
    await page.eval(`document.getElementById('probe').blur(); document.getElementById('probe').focus()`);
    await undo();
    await until(async () => (await read(key)).title === 'End', { what: 'the edit undone' });
    await page.eval(`document.getElementById('probe').remove()`);
  });

  await t.test('the layout: an area closed, not the tab that was looked at; a locked one stays', async () => {
    const panes = () => page.eval(`[...document.querySelectorAll('.pane')].map((p) => p.dataset.pane).sort().join('')`);
    const stored = async () => (await read('layout/desk')).tree;
    const paneOf = (id) => page.eval(`document.querySelector('.pane[data-pane="${id}"]').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })), document.querySelector('.pane[data-pane="${id}"]').dispatchEvent(new PointerEvent('pointerenter'))`);
    const run = (id) => page.eval(`import('@studio/commands').then((m) => m.run('${id}'))`);
    await paneOf('c');
    await run('shell.closePane');
    await until(async () => (await panes()) === 'ab', { what: 'the area gone' });
    await undo(); // before the layout was even saved
    await until(async () => (await panes()) === 'abc', { what: 'the area back' });
    await says('Undone: Layout Desk');

    await paneOf('c');
    await run('shell.closePane');
    await until(async () => !JSON.stringify(await stored()).includes('media/player'), { what: 'saved' });
    const [, title] = await button('shell.undo');
    await paneOf('b');
    await run('shell.nextTab'); // how the layout is looked at
    await until(async () => JSON.stringify(await stored()).includes('"activePanel":"b1"'), { what: 'the tab saved' });
    assert.equal((await button('shell.undo'))[1], title);
    await run('shell.lockLayout');
    assert.notEqual((await button('shell.undo'))[1], title, 'locked: the step before the layout’s');
    await run('shell.lockLayout');
    await undo();
    await until(async () => (await panes()) === 'abc', { what: 'the area back' });
    const back = await stored();
    assert.deepEqual([back.b.a.activePanel, back.b.b.tabs[0].panel, back.b.ratio], ['b1', 'media/player', 0.5]);
    await redo();
    await until(async () => (await panes()) === 'ab', { what: 'the area gone again' });

    // A panel that comes back saves its channel a moment later: when the area is closed again before that, it stays closed.
    await undo();
    await until(async () => (await panes()) === 'abc', { what: 'the area back' });
    const { tree: whole, ...desk } = await read('layout/desk');
    await wait(400);
    await page.eval(`(() => { const { engine } = studio; const tree = engine.getTree(); tree.b.b.tabs[0].state = { channel: 'foyer' }; engine.setTree(tree); engine.opts.onChange(tree); })()`);
    await bus.kv.put('layout/desk', { ...desk, tree: { ...whole, b: whole.b.a }, updated: 1 });
    await until(async () => (await panes()) === 'ab', { what: 'the area closed' });
    await wait(400);
    assert.deepEqual([await panes(), JSON.stringify(await stored()).includes('media/player')], ['ab', false], 'the late save does not bring it back');
    await bus.kv.put('layout/desk', { ...desk, tree: whole, updated: 2 });
    await until(async () => (await panes()) === 'abc', { what: 'the area back' });
    await wait(400);
    await redo();
    await until(async () => (await panes()) === 'ab', { what: 'the area closed' });

    // The toast's own Undo is the same step: the key then goes on with the one before.
    await undo();
    await until(async () => (await panes()) === 'abc', { what: 'the area back' });
    await edit(`bus.kv.put('rundown/list/show/cues/end', { title: 'Finale' }, { merge: true })`);
    await paneOf('c');
    await run('shell.closePane');
    await until(() => page.eval(`!!document.querySelector('.toast:not(.out) .toast-action')`), { what: 'the toast' });
    await page.eval(`[...document.querySelectorAll('.toast:not(.out) .toast-action')].at(-1).click()`);
    await until(async () => (await panes()) === 'abc' && JSON.stringify(await stored()).includes('media/player'), { what: 'the area back' });
    await wait(400);
    await undo();
    await until(async () => (await read('rundown/list/show/cues/end')).title === 'End', { what: 'the edit before it' });
    assert.equal(await panes(), 'abc');
  });

  await t.test('a cue added from another panel, and the key marked Z on a QWERTZ keyboard', async () => {
    const before = await keysOf('rundown/list/show/cues/*');
    await edit(`import('/panel-ctx.js').then(async ({ undo }) => { const r = await bus.request('rundown/@add', { item: 'media.media', value: '/files/media/a.mp4' }); await undo.created(r.key); })`);
    assert.equal((await keysOf('rundown/list/show/cues/*')).length, before.length + 1);
    await press('z', 'KeyY');
    await until(async () => (await keysOf('rundown/list/show/cues/*')).join() === before.join(), { what: 'the cue gone' });
  });

  await page.shot('undo-2-end');
  assert.deepEqual(page.errors(), []);
});
