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
  const pick = (channel) => page.eval(`(() => { const s = document.querySelector('.pane[data-pane="b"] .tb-select, .tb-select'); s.value = '${channel}'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sees(`!!${item('picture.svg')} && !!${item('sound.wav')} && document.querySelector('.tb-select')?.value === 'foyer'`, 'both panels');
  await sees(`${item('sound.wav')}.title.includes('Play on Foyer')`, 'the channel in the tooltip');

  await use('sound.wav');
  await until(async () => (await live('foyer'))?.file === '/files/ograf/media/sound.wav', { what: 'the sound on the channel that is shown' });
  assert.ok(!(await live('program'))?.file, 'and on no other');
  await sees(`${item('sound.wav')}.classList.contains('is-live')`, 'on air in the library');
  await sees(`document.querySelector('.md-title')?.textContent === 'sound.wav' && document.querySelector('.md-dur').textContent === '20s'`, 'the title and the length');
  await page.shot('player');

  // Used again it goes on, it does not start over.
  const { startedAt } = await live('foyer');
  await use('sound.wav');
  await wait(400);
  assert.equal((await live('foyer')).startedAt, startedAt);

  // Off air it is still on its channel, and Play has it back.
  await page.eval(`document.querySelector('.tb-btn[title^="Stop"]').click()`);
  await sees(`${item('sound.wav')}.classList.contains('is-loaded') && !${item('sound.wav')}.classList.contains('is-live')`, 'taken off');
  await page.eval(`document.querySelector('.md-play').click()`);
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

  // The Player with nothing on its channel says nothing.
  await pick('program');
  await sees(`document.querySelector('.md-transport').offsetHeight === 0 && document.querySelector('.md-play').disabled`, 'an empty Player');
  assert.deepEqual(page.errors(), []);
});
