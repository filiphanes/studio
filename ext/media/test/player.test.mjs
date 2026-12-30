/**
 * The Player beside the Library: a file goes on the channel the Player shows, what is on air is marked, and the Player has its
 * transport.
 *
 *   node test/run.mjs ext/media/test/player.test.mjs     (SHOTS=<dir> for screenshots)
 */
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { startStation } from '../../../test/helpers/station.mjs';

const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="160" height="90" fill="#c33"/></svg>';
/** A silent second as WAV: a file with a length that every browser plays. */
function wav(seconds = 20, rate = 8000) {
  const data = Buffer.alloc(44 + seconds * rate, 128);
  data.write('RIFF', 0);
  data.writeUInt32LE(36 + seconds * rate, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24);
  data.writeUInt32LE(rate, 28);
  data.writeUInt16LE(1, 32);
  data.writeUInt16LE(8, 34);
  data.write('data', 36);
  data.writeUInt32LE(seconds * rate, 40);
  return data;
}

test('player: the library plays on the channel it shows', { timeout: 60_000, skip: !CHROME && 'no Chromium-based browser found (set CHROME_BIN)' }, async (t) => {
  const pane = (id, panel, state = {}) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel, state }], activePanel: `${id}t` });
  const { page, bus } = await startStation(t, {
    prefix: 'studio-player-',
    layout: 'desk',
    width: 1200,
    height: 500,
    setup: async (home) => {
      const media = path.join(home, 'files', 'ograf', 'media');
      await fsp.mkdir(media, { recursive: true });
      await fsp.writeFile(path.join(media, 'picture.svg'), svg);
      await fsp.writeFile(path.join(media, 'sound.wav'), wav());
    },
    seed: {
      'config/ext/ograf': { enabled: true },
      'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree: { type: 'split', id: 's', direction: 'horizontal', ratio: 0.5, a: pane('a', 'shell/library', { source: 'media/media', path: '' }), b: pane('b', 'media/player', { channel: 'foyer' }) } },
      'channel/media/program': { name: 'Program', kind: 'any', order: 0 },
      'channel/media/foyer': { name: 'Foyer', kind: 'any', order: 1 },
      'channel/media/slides': { name: 'Slides', kind: 'image', order: 2 },
    },
    ready: (b) => Promise.all(['media', 'ograf'].map((ext) => until(async () => (await b.kv.fetch(`ext/${ext}/${b.server.name}`).catch(() => null))?.status === 'running', { timeout: 20_000, what: ext }))),
  });
  const sees = (js, what) => until(() => page.eval(js), { timeout: 8000, interval: 30, what });
  const item = (name) => `document.querySelector('.lib-item[data-id="media/${name}"]')`;
  const live = (channel) => bus.kv.fetch(`media/${channel}/live`).catch(() => null);
  const use = async (name) => {
    const [x, y] = await page.eval(`(() => { const r = ${item(name)}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + 20]; })()`);
    for (const clickCount of [1, 2]) for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount });
  };
  const row = (channel) => `document.querySelector('.md-ch[data-channel="${channel}"]')`;
  const centre = (js, at = 0.5) => page.eval(`(() => { const r = ${js}.getBoundingClientRect(); return [r.x + r.width * ${at}, r.y + r.height / 2]; })()`);
  const press = async (channel, part, at) => page.click(...(await centre(`${row(channel)}.querySelector('${part}')`, at)));
  const pick = (channel) => press(channel, '.md-name');
  const selected = () => page.eval(`[...document.querySelectorAll('.md-ch.sel')].map((r) => r.dataset.channel).join()`);
  await sees(`!!${item('picture.svg')} && !!${item('sound.wav')} && ${row('foyer')}?.classList.contains('sel')`, 'both panels');
  await sees(`${item('sound.wav')}.title.includes('Play on Foyer')`, 'the channel in the tooltip');

  await use('sound.wav');
  await until(async () => (await live('foyer'))?.file === '/files/ograf/media/sound.wav', { what: 'the sound on the channel that is shown' });
  assert.ok(!(await live('program'))?.file, 'and on no other');
  await sees(`${item('sound.wav')}.classList.contains('is-live')`, 'on air in the library');
  await sees(`${row('foyer')}.querySelector('.md-title').textContent === 'sound.wav' && ${row('foyer')}.querySelector('.md-dur').textContent === '20'`, 'the title and the length');
  await page.shot('player');

  // Used again it goes on, it does not start over.
  const { startedAt } = await live('foyer');
  await use('sound.wav');
  await wait(400);
  assert.equal((await live('foyer')).startedAt, startedAt);

  // Off air it is still on its channel, and Play has it back.
  await press('foyer', '.md-stop');
  await sees(`${item('sound.wav')}.classList.contains('is-loaded') && !${item('sound.wav')}.classList.contains('is-live')`, 'taken off');
  await press('foyer', '.md-play');
  await sees(`${item('sound.wav')}.classList.contains('is-live')`, 'on air again');

  // Another channel in the Player: files go there. One that plays pictures only leaves the sounds to the first that can.
  await pick('slides');
  await sees(`${item('picture.svg')}.title.includes('Play on Slides') && ${item('sound.wav')}.title.includes('Play on Program')`, 'where they go now');
  await use('picture.svg');
  await until(async () => (await live('slides'))?.file === '/files/ograf/media/picture.svg', { what: 'the picture on Slides' });
  await page.eval(`${item('sound.wav')}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 100, clientY: 100 }))`);
  await sees(`!!document.querySelector('.picker:popover-open')`, 'the menu');
  assert.deepEqual(await page.eval(`[...document.querySelectorAll('.picker:popover-open .picker-item')].map((b) => b.textContent.trim())`), ['Play on Program', 'Add to the Rundown', 'Play on Foyer', 'Rename', 'Delete']);
  await page.key('Escape');

  // A cue is for the channel the Library would play it on.
  const cue = await page.eval(`(() => { const data = new DataTransfer(); ${item('picture.svg')}.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: data })); return data.getData('application/x-studio-cue'); })()`);
  assert.deepEqual(JSON.parse(cue), { item: 'media.media', channel: 'slides', value: '/files/ograf/media/picture.svg', title: 'picture.svg' });

  // Every channel is there with its own transport, and there is no selector: running one does not select it.
  assert.equal(await page.eval(`[...document.querySelectorAll('.md-ch')].map((r) => r.dataset.channel).join()`), 'program,foyer,slides', 'in the order of the channels');
  assert.equal(await page.eval(`document.querySelectorAll('.pane-toolbar .tb-select').length`), 0);
  await pick('program');
  await sees(`${row('program')}.classList.contains('sel') && ${row('program')}.querySelector('.md-play').disabled && ${row('program')}.offsetHeight === ${row('foyer')}.offsetHeight`, 'a channel with nothing on it');
  assert.equal(await page.eval(`${row('slides')}.querySelector('.md-tl').offsetHeight + ${row('slides')}.querySelector('.md-tools').offsetHeight`), 0, 'a picture has no time and no sound');
  await page.shot('player-all');
  const says = (fn, what) => until(async () => fn(await live('foyer')), { what });
  await press('foyer', '.md-play');
  await says((l) => l.paused, 'Foyer paused');
  await sees(`${row('foyer')}.querySelector('.md-play').title === 'Resume'`, 'and it says so');
  await press('foyer', '.md-tl-seek', 0.25);
  await says((l) => Math.abs(l.position - 5) < 0.3, 'the seek');
  await press('foyer', '.md-play');
  await says((l) => !l.paused, 'Foyer goes on');
  const shownTime = () => page.eval(`${row('foyer')}.querySelector('.md-now').textContent`);
  const before = await shownTime();
  await until(async () => (await shownTime()) !== before, { what: 'its clock runs' });
  await press('foyer', '.md-loop');
  await says((l) => l.loop, 'the loop');
  await press('foyer', '.md-mute');
  await says((l) => l.volume === 0, 'silent');
  await press('foyer', '.md-vol', 0.5);
  await says((l) => l.volume > 30 && l.volume < 70, 'the volume');
  await press('foyer', '.md-speed');
  await page.eval(`[...document.querySelectorAll('.picker:popover-open .picker-item')].find((b) => b.textContent.trim() === '1.5×').click()`);
  await says((l) => l.speed === 1.5, 'the speed');
  await sees(`${row('foyer')}.querySelector('.md-speed').textContent === '1.5×'`, 'on its button');

  // The name, the title and the time have a line of their own: the title has all the room the other two leave.
  const [head, bar] = await page.eval(`['.md-head', '.md-bar'].map((q) => ${row('foyer')}.querySelector(q).getBoundingClientRect().y)`);
  assert.ok(bar > head, 'the buttons are below');

  // Nothing moves as a clip stops, starts or gives way to a video, in a wide row and in one that wraps.
  const places = () => page.eval(`JSON.stringify([...document.querySelectorAll('.md-list :is(.md-ch, .sc-btn, .md-name, .md-vol, .md-time, .md-tl)')].filter((e) => e.offsetHeight).map((e) => { const r = e.getBoundingClientRect(); return [e.className.replace(/ .*/, ''), r.x, r.y, r.width, r.height]; }))`);
  for (const width of [1200, 960, 800]) {
    await page.resize(width, 500);
    await bus.kv.put('media/foyer/file', '/files/ograf/media/sound.wav');
    await sees(`${row('foyer')}.querySelector('.md-dur').textContent === '20'`, 'the sound'); // the Player told the channel its length
    await bus.kv.put('media/foyer/duration', 725);
    await bus.kv.put('media/foyer/position', 700);
    await sees(`${row('foyer')}.querySelector('.md-now').textContent.startsWith('11m')`, 'far into a long clip');
    const still = await places();
    await press('foyer', '.md-stop');
    await sees(`!${row('foyer')}.classList.contains('on-air')`, 'stopped');
    assert.equal(await places(), still, `stopped, ${width} px`);
    await bus.kv.put('media/foyer/file', '/files/ograf/media/other.webm');
    await sees(`!${row('foyer')}.querySelector('.md-picture').disabled`, 'a video');
    assert.equal(await places(), still, `a video, ${width} px`);
  }
  await page.shot('player-wrapped');
  await page.resize(1200, 500);

  // Its picture and its sound: one of them is always on.
  await press('foyer', '.md-sound');
  await says((l) => l.stream === 'video', 'no sound');
  await sees(`${row('foyer')}.querySelector('.md-sound').getAttribute('aria-pressed') === 'false'`, 'shown');
  await press('foyer', '.md-picture');
  await says((l) => l.stream === 'audio', 'the sound instead');
  await sees(`${row('foyer')}.querySelector('.md-picture').getAttribute('aria-pressed') === 'false'`, 'shown');
  await press('foyer', '.md-picture');
  await says((l) => l.stream === 'audio_video', 'both');
  await page.shot('player-video');
  await bus.kv.put('media/foyer/file', '/files/ograf/media/sound.wav');
  await sees(`${row('foyer')}.querySelector('.md-dur').textContent === '20'`, 'the sound again');
  const [x, y] = await centre(`${row('foyer')}.querySelector('.md-tl-out')`);
  const [to] = await centre(`${row('foyer')}.querySelector('.md-tl-seek')`, 0.75);
  await page.mouse('mousePressed', x, y);
  await page.mouse('mouseMoved', to, y);
  await page.mouse('mouseReleased', to, y, { buttons: 0 });
  await says((l) => Math.abs(l.end - 15) < 0.3, 'the trim');
  assert.equal(await selected(), 'program', 'files still go to the selected channel');
  await press('slides', '.md-stop');
  await until(async () => (await live('slides')).blank, { what: 'Slides stopped' });

  // The key is for the channel that has the focus, else for the selected one.
  await page.eval(`${row('foyer')}.querySelector('.md-play').focus()`);
  for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75 });
  await says((l) => l.paused, 'the key');

  // A channel's own menu.
  await press('slides', '.md-more');
  await sees(`!!document.querySelector('.picker:popover-open')`, 'the menu of Slides');
  await page.eval(`[...document.querySelectorAll('.picker:popover-open .picker-item')].find((b) => b.textContent.includes('Rename')).click()`);
  await page.send('Input.insertText', { text: 'Pictures' });
  await page.key('Enter');
  await until(async () => JSON.stringify(await bus.kv.fetch('channel/media/slides')) === JSON.stringify({ name: 'Pictures', kind: 'image', order: 2 }), { what: 'the new name' });
  await sees(`${row('slides')}.querySelector('.md-name').textContent === 'Pictures'`, 'on its row');
  await wait(450); // a click right after its menu closed does not open it again (ui-kit pickerDismissed)
  await press('slides', '.md-more');
  const remove = `[...document.querySelectorAll('.picker:popover-open .picker-item')].find((b) => b.textContent.includes('Delete channel') || b.textContent.includes('Remove channel'))`;
  await sees(`!!${remove}`, 'the menu again');
  await page.confirm(remove);
  await sees(`!${row('slides')}`, 'the channel gone');
  assert.deepEqual(page.errors(), []);
});
