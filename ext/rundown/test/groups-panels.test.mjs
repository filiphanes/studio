/**
 * Groups in the browser: pictures from the computer become a slideshow, folded away or reordered by a drag, driven from
 * the group's own row while GO goes on; and the Inspector shows a group's settings.
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/rundown/test/groups-panels.test.mjs     (SHOTS=<dir> for screenshots)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { startStation } from '../../../test/helpers/station.mjs';
import { readRundown, split } from '../store.js';

test('rundown groups: files dropped, folded, dragged, played and edited', { timeout: 100_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined }, async (t) => {
  const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel }], activePanel: `${id}t` });
  const note = (id, title, more = {}) => ({ id, title, actions: [], ...more });
  const { hub, page, bus } = await startStation(t, {
    prefix: 'studio-groups-',
    layout: 'groups',
    width: 1100,
    height: 640,
    ready: async (b) => {
      for (const ext of ['rundown', 'media']) await until(async () => (await b.kv.fetch(`ext/${ext}/${b.server.name}`).catch(() => null))?.status === 'running', { timeout: 30_000, what: ext });
    },
    seed: {
      'layout/groups': { id: 'groups', name: 'Groups', order: 9, tree: { type: 'split', id: 's', direction: 'horizontal', ratio: 0.55, a: pane('a', 'rundown/rundown'), b: pane('b', 'shell/inspector') } },
      'channel/media/program': { name: 'Main screen', order: 1 },
      ...Object.fromEntries(split({ id: 'show', name: 'Show', items: [note('open', 'Doors open'), note('slides', 'Announcements', { group: 'playlist', loop: true, hold: 1.5 }), note('talk', 'Welcome'), note('songs', 'Songs', { group: 'step' }), note('song1', 'First song', { parent: 'songs' }), note('end', 'End')] })),
      'rundown/active': 'show',
    },
  });
  await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  /** The rows on screen: "number name", with * on air, > next. */
  const rows = () =>
    page.eval(`[...document.querySelectorAll('.rd-rows .rd-cue')].filter((r) => r.offsetHeight).map((r) => (r.classList.contains('onair') ? '*' : '') + (r.classList.contains('up') ? '>' : '') + r.querySelector('.rd-n').textContent + ' ' + r.querySelector('.rd-t').textContent)`);
  const shows = (want, what = want.join(', ')) => until(async () => JSON.stringify(await rows()) === JSON.stringify(want), { timeout: 6000, what }).catch(async (err) => assert.deepEqual(await rows(), want, err.message));
  const row = (name) => `[...document.querySelectorAll('.rd-rows .rd-cue')].find((r) => r.querySelector('.rd-t').textContent === ${JSON.stringify(name)})`;
  const button = (name, title) => page.eval(`[...${row(name)}.querySelectorAll('button')].find((b) => !b.hidden && b.title.startsWith(${JSON.stringify(title)})).click()`);
  const key = (name, k, alt = false) => page.eval(`(() => { const r = ${row(name)}; r.focus(); r.dispatchEvent(new KeyboardEvent('keydown', { key: '${k}', altKey: ${alt}, bubbles: true, cancelable: true })); })()`);
  /** Drag a row (or, for null, files made in the page) onto a point of another: 0 its top, 1 its bottom. */
  const drag = (from, to, y, files = []) =>
    page.eval(`(async () => {
      const data = new DataTransfer();
      for (const [name, color] of ${JSON.stringify(files)}) {
        const c = Object.assign(document.createElement('canvas'), { width: 640, height: 360 });
        const g = c.getContext('2d');
        g.fillStyle = color; g.fillRect(0, 0, 640, 360);
        data.items.add(new File([await new Promise((r) => c.toBlob(r))], name, { type: 'image/png' }));
      }
      const source = ${from ? row(from) : 'null'}, target = ${row(to)};
      const box = target.getBoundingClientRect();
      const at = (type) => new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data, clientX: box.left + 90, clientY: box.top + box.height * ${y} });
      source?.dispatchEvent(at('dragstart'));
      target.dispatchEvent(at('dragover'));
      const mark = [...target.classList].find((c) => c.startsWith('drop-'));
      target.dispatchEvent(at('drop'));
      source?.dispatchEvent(at('dragend'));
      return mark;
    })()`);
  const inKv = async () => (await readRundown(bus.kv, 'show')).items.map((c) => (c.parent ? `${c.parent}/` : '') + (c.title ?? decodeURIComponent(c.actions[0]?.value.split('/').pop() ?? ''))).join(' ');

  await shows(['1 Doors open', '2 Announcements', '3 Welcome', '4 Songs', '4.1 First song', '5 End'].map((x) => (x.startsWith('1 ') ? `>${x}` : x)));
  await page.shot('groups-0-plain');

  await t.test('pictures dropped on a group are uploaded and become its cues, in name order', async () => {
    assert.equal(await drag(null, 'Announcements', 0.5, [['10 thanks.png', '#a33'], ['2 cafe.png', '#3a3'], ['1 hello.png', '#33a'], ['photo.heic', '#000']]), 'drop-into');
    await shows(['>1 Doors open', '2 Announcements', '2.1 1 hello.png', '2.2 2 cafe.png', '2.3 10 thanks.png', '3 Welcome', '4 Songs', '4.1 First song', '5 End']);
    assert.ok(fs.existsSync(path.join(hub.home, 'files/ograf/media/2 cafe.png')));
    await until(() => page.eval(`[...document.querySelectorAll('.rd-ico img')].filter((i) => i.naturalWidth === 640).length === 3`), { what: 'the thumbnails' });
    await until(() => page.eval(`[...document.querySelectorAll('.toast')].some((x) => x.textContent.includes('photo.heic'))`), { what: 'the odd one named' });
    // Another picture under a name that is taken does not replace it; the same one is not stored twice.
    const before = fs.readFileSync(path.join(hub.home, 'files/ograf/media/2 cafe.png'));
    await page.eval(`(() => { const o = HTMLCanvasElement.prototype.toBlob; HTMLCanvasElement.prototype.toBlob = function (f) { this.getContext('2d').fillText('other', 20, 20); o.call(this, f); }; window.plain = o; })()`);
    await drag(null, 'Welcome', 0.9, [['2 cafe.png', '#3a3']]);
    await shows(['>1 Doors open', '2 Announcements', '2.1 1 hello.png', '2.2 2 cafe.png', '2.3 10 thanks.png', '3 Welcome', '4 2 cafe 2.png', '5 Songs', '5.1 First song', '6 End']);
    assert.deepEqual(fs.readFileSync(path.join(hub.home, 'files/ograf/media/2 cafe.png')), before);
    await page.eval(`void (HTMLCanvasElement.prototype.toBlob = window.plain)`);
    // A picture outside the group has its thumbnail too, and the cues beside it keep its width.
    await until(() => page.eval(`${row('2 cafe 2.png')}.querySelector('.rd-ico img')?.naturalWidth === 640`), { what: 'the thumbnail in the list' });
    const left = await page.eval(`['Doors open', '2 cafe 2.png', 'Welcome'].map((name) => [...document.querySelectorAll('.rd-rows .rd-cue')].find((r) => r.querySelector('.rd-t').textContent === name).querySelector('.rd-t').getBoundingClientRect().left)`);
    assert.equal(new Set(left).size, 1, left.join(', '));
    await page.shot('groups-1-added');
  });

  await t.test('drag within, into and out of a group; Alt+arrows; a group moves with its cues', async () => {
    assert.equal(await drag('10 thanks.png', '1 hello.png', 0.1), 'drop-before');
    await drag('2 cafe 2.png', 'Announcements', 0.5);
    await shows(['>1 Doors open', '2 Announcements', '2.1 10 thanks.png', '2.2 1 hello.png', '2.3 2 cafe.png', '2.4 2 cafe 2.png', '3 Welcome', '4 Songs', '4.1 First song', '5 End']);
    await key('2 cafe 2.png', 'ArrowDown', true); // past the end: out of the group
    await shows(['>1 Doors open', '2 Announcements', '2.1 10 thanks.png', '2.2 1 hello.png', '2.3 2 cafe.png', '3 2 cafe 2.png', '4 Welcome', '5 Songs', '5.1 First song', '6 End']);
    assert.equal(await drag('Announcements', 'First song', 0.2), 'drop-after');
    await shows(['>1 Doors open', '2 2 cafe 2.png', '3 Welcome', '4 Songs', '4.1 First song', '5 Announcements', '5.1 10 thanks.png', '5.2 1 hello.png', '5.3 2 cafe.png', '6 End']);
    await key('Announcements', 'ArrowUp', true);
    await key('Announcements', 'ArrowUp', true);
    await until(async () => (await inKv()) === 'Doors open 2 cafe 2.png Announcements slides/10 thanks.png slides/1 hello.png slides/2 cafe.png Welcome Songs songs/First song End', { what: 'the order in KV' }).catch(async () => assert.equal(await inKv(), ''));
  });

  await t.test('folded away; the next cue inside it shows on the group', async () => {
    await key('Songs', 'ArrowLeft');
    await button('Announcements', 'Fold');
    await shows(['>1 Doors open', '2 2 cafe 2.png', '3 Announcements', '4 Welcome', '5 Songs', '6 End']);
    await key('Songs', 'ArrowRight');
    await key('Announcements', 'ArrowRight');
  });

  await t.test('it plays by itself beside the show, and is driven from its row', async () => {
    /** The buttons a group's row shows, a dimmed one in brackets. */
    const shown = (name) => page.eval(`[...${row(name)}.querySelectorAll('.rd-acts button')].filter((b) => b.offsetWidth).map((b) => (b.disabled ? '(' + b.title.split(/[ :]/)[0] + ')' : b.title.split(/[ :]/)[0])).join(' ')`);
    const idle = await shown('Announcements');
    assert.match(idle, /^Add \(Previous\) \(Next\) \(Stop\) Go$/);
    assert.match(await shown('Songs'), /^Add \(Stop\) Go$/);
    // Its icon says how it runs; beside its name only how long it takes, not how many cues it has.
    const icon = (name) => page.eval(`${row(name)}.querySelector('.rd-lead .rd-ico').title`);
    assert.deepEqual([await icon('Announcements'), await icon('Songs')], ['Plays by itself', 'Step with GO']);
    const length = (name) => page.eval(`${row(name)}.querySelector('.rd-dur').textContent`);
    assert.doesNotMatch(await length('Announcements'), /cue/);
    assert.equal(await length('Songs'), '');
    await button('Announcements', 'Go');
    await shows(['1 Doors open', '2 2 cafe 2.png', '*3 Announcements', '*3.1 10 thanks.png', '3.2 1 hello.png', '3.3 2 cafe.png', '>4 Welcome', '5 Songs', '5.1 First song', '6 End']);
    await shows(['1 Doors open', '2 2 cafe 2.png', '*3 Announcements', '3.1 10 thanks.png', '*3.2 1 hello.png', '3.3 2 cafe.png', '>4 Welcome', '5 Songs', '5.1 First song', '6 End']);
    await button('Announcements', 'Pause');
    await until(async () => (await bus.kv.fetch('rundown/groups'))?.[0]?.paused, { what: 'the pause' });
    await bus.request('rundown/@command/go');
    await page.shot('groups-2-playing');
    await wait(1700);
    await shows(['1 Doors open', '2 2 cafe 2.png', '*3 Announcements', '3.1 10 thanks.png', '*3.2 1 hello.png', '3.3 2 cafe.png', '4 Welcome', '5 Songs', '>5.1 First song', '6 End']);
    assert.match(await page.eval(`${row('Announcements')}.querySelector('.rd-time').textContent`), /^2\/3 · [12]$/);
    assert.match(await shown('Announcements'), /^Add Previous Next Stop Let$/);
    // It fills over all three pictures: held at the second one, it is in its middle third.
    const filled = await page.eval(`(() => { const r = ${row('Announcements')}; return r.querySelector('.rd-fill').getBoundingClientRect().width / r.getBoundingClientRect().width; })()`);
    assert.ok(filled > 0.33 && filled < 0.67, `filled ${filled}`);
    await button('Announcements', 'Next');
    await shows(['1 Doors open', '2 2 cafe 2.png', '*3 Announcements', '3.1 10 thanks.png', '3.2 1 hello.png', '*3.3 2 cafe.png', '4 Welcome', '5 Songs', '>5.1 First song', '6 End']);
    await button('Announcements', 'Stop');
    await shows(['1 Doors open', '2 2 cafe 2.png', '3 Announcements', '3.1 10 thanks.png', '3.2 1 hello.png', '3.3 2 cafe.png', '4 Welcome', '5 Songs', '>5.1 First song', '6 End']);
    assert.equal(await shown('Announcements'), idle);
    assert.equal(await page.eval(`${row('Announcements')}.querySelector('.rd-fill').hidden`), true);
  });

  await t.test('the Inspector: a group has its mode, loop and hold; its picture says the length it takes', async () => {
    const labels = () => page.eval(`[...document.querySelectorAll('.rd-cue-form .sc-field-label')].filter((x) => x.offsetHeight).map((x) => x.textContent.trim())`);
    await page.eval(`${row('Announcements')}.click()`);
    await until(async () => (await labels()).some((x) => x.startsWith('Hold')), { what: 'the group form' });
    const group = await labels();
    assert.ok(group.includes('Loop') && group.includes('Group') && group.includes('Transition in') && !group.some((x) => /^Duration/.test(x)), group.join(', '));
    await page.shot('groups-3-inspector');
    await page.eval(`${row('1 hello.png')}.click()`);
    await until(async () => (await labels()).some((x) => x.startsWith('Duration')), { what: 'the picture form' });
    const pic = await labels();
    assert.ok(!pic.some((x) => /^(Group|Loop|Hold|After this cue)/.test(x)), pic.join(', '));
    assert.match(await page.eval(`document.querySelector('.rd-dur-in').placeholder`), /from the group/);
  });

  await t.test('the View menu hides the numbers and the icons, and sets the height of the rows', async () => {
    const pick = async (label) => {
      await page.eval(`document.querySelector('.tb-btn[title="View"]').click()`);
      const item = `[...document.querySelectorAll('.picker-item')].find((x) => x.offsetHeight && x.textContent.trim() === ${JSON.stringify(label)})`;
      await until(() => page.eval(`!!${item}`), { what: label });
      await page.shot(`groups-view-menu-${label}`);
      await page.eval(`${item}.click()`);
      await until(() => page.eval(`!document.querySelector('.picker')`), { what: 'the menu to close' });
      await wait(400); // right after a menu closed, a press on its button is the one that closed it (ui-kit pickerDismissed)
    };
    const height = (name) => page.eval(`${row(name)}.getBoundingClientRect().height`);
    const seen = (name, part) => page.eval(`!!${row(name)}.querySelector('${part}')?.offsetWidth`);
    const width = (name) => page.eval(`${row(name)}.querySelector('.rd-main').offsetWidth`);
    const normal = await height('1 hello.png');
    const heights = {};
    for (const size of ['Compact', 'Large', 'Normal']) {
      await pick(size);
      heights[size] = [await height('Welcome'), await height('1 hello.png'), await height('Announcements')];
      assert.equal(new Set(heights[size]).size, 1, `${size}: ${heights[size]}`);
      await page.shot(`groups-view-${size}`);
    }
    assert.equal(heights.Normal[0], normal);
    assert.ok(heights.Compact[0] < normal && normal < heights.Large[0], JSON.stringify(heights));
    const before = await width('Welcome');
    await pick('Cue numbers');
    assert.equal(await seen('Welcome', '.rd-n'), false);
    const wider = await width('Welcome');
    assert.ok(wider > before, 'the name takes the room');
    await pick('Icons and thumbnails');
    assert.deepEqual([await seen('Welcome', '.rd-ico'), await seen('1 hello.png', '.rd-ico'), await seen('Announcements', '.rd-fold')], [false, false, true], 'a group can still be folded');
    assert.ok((await width('Welcome')) > wider);
    await page.shot('groups-view-hidden');
    await pick('Large');
    // It is part of the layout: there after a reload.
    const stored = async () => (await bus.kv.fetch('layout/groups')).tree.a.tabs[0].state;
    await until(async () => (await stored())?.size === 'large', { what: 'the view in the layout' });
    const { numbers, icons } = await stored();
    assert.deepEqual({ numbers, icons }, { numbers: false, icons: false });
    await page.eval(`void (window.beforeReload = true)`);
    await page.send('Page.reload');
    await until(() => page.eval(`!window.beforeReload && !!document.querySelector('.rd-panel.large.no-numbers.no-icons .rd-cue') && !!document.querySelector('.tb-btn[title="View"]')`), { what: 'the view after a reload' });
    for (const label of ['Cue numbers', 'Icons and thumbnails', 'Normal']) await pick(label);
    assert.deepEqual([await seen('Welcome', '.rd-n'), await seen('Welcome', '.rd-ico'), await height('Welcome')], [true, true, normal]);
  });

  await t.test('made from a cue, taken apart, removed with its cues', async () => {
    const menu = async (name, item) => {
      await page.eval(`${row(name)}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }))`);
      await until(() => page.eval(`[...document.querySelectorAll('.picker-item')].some((x) => x.offsetHeight && x.textContent.trim() === ${JSON.stringify(item)})`), { what: item });
      if (name === 'Welcome') await page.shot('groups-4-menu');
      await page.eval(`[...document.querySelectorAll('.picker-item')].find((x) => x.offsetHeight && x.textContent.trim() === ${JSON.stringify(item)}).click()`);
    };
    await menu('Welcome', 'Step with GO');
    await shows(['1 Doors open', '2 2 cafe 2.png', '3 Announcements', '3.1 10 thanks.png', '3.2 1 hello.png', '3.3 2 cafe.png', '4 Group', '4.1 Welcome', '5 Songs', '>5.1 First song', '6 End']);
    await menu('Announcements', 'Ungroup');
    await shows(['1 Doors open', '2 2 cafe 2.png', '3 10 thanks.png', '4 1 hello.png', '5 2 cafe.png', '6 Group', '6.1 Welcome', '7 Songs', '>7.1 First song', '8 End']);
    await bus.kv.delete('rundown/list/show/cues/songs');
    await until(async () => (await bus.kv.fetch('rundown/list/show/cues/song1')) == null, { what: 'its cue to go' });
  });
  assert.deepEqual(page.errors(), []);
});
