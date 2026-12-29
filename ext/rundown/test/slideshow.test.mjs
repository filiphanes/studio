/**
 * A slideshow all the way to the screen: a group's pictures and a clip go through a media channel to an OGraf source linked to
 * it, whose output page fades from one to the next; and the Rundown and the Media library show the same thumbnails.
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/rundown/test/slideshow.test.mjs     (SHOTS=<dir> for screenshots)
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { CHROME, ROOT, until } from '../../../test/helpers/browser-harness.mjs';
import { startStation } from '../../../test/helpers/station.mjs';
import { split } from '../store.js';

const MEDIA = '/files/ograf/media/';
const svg = (fill) => `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="${fill}"/></svg>`;

test('a slideshow fades on the output page; its pictures and clips have thumbnails', { timeout: 60_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined }, async (t) => {
  const pane = (id, panel, state = {}) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel, state }], activePanel: `${id}t` });
  const file = (id, name, more = {}) => ({ id, actions: [{ op: 'set', key: 'media/program/file', value: `${MEDIA}${name}` }], ...more });
  let hasClip = false;
  const { page, bus } = await startStation(t, {
    prefix: 'studio-slideshow-',
    layout: 'slides',
    width: 1200,
    height: 640,
    ready: async (b, hub) => {
      const files = path.join(hub.home, 'files/ograf');
      await fsp.mkdir(path.join(files, 'media'), { recursive: true });
      await fsp.cp(path.join(ROOT, 'ograf/graphics'), path.join(files, 'graphics'), { recursive: true });
      for (const [name, fill] of [['a', '#c33'], ['b', '#33c']]) await fsp.writeFile(path.join(files, 'media', `${name}.svg`), svg(fill));
      const made = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25', '-t', '3', '-c:v', 'libvpx', '-deadline', 'realtime', path.join(files, 'media/clip.webm')]);
      hasClip = made.status === 0;
      for (const ext of ['rundown', 'media', 'ograf']) await until(async () => (await b.kv.fetch(`ext/${ext}/${b.server.name}`).catch(() => null))?.status === 'running', { timeout: 30_000, what: ext });
    },
    seed: {
      'layout/slides': { id: 'slides', name: 'Slides', order: 9, tree: { type: 'split', id: 's', direction: 'horizontal', ratio: 0.5, a: pane('a', 'rundown/rundown'), b: pane('b', 'shell/library', { source: 'media/media', path: '' }) } },
      'channel/media/program': { name: 'Main screen', order: 1 },
      ...Object.fromEntries(
        split({
          id: 'show',
          name: 'Show',
          items: [
            { id: 'g', title: 'Slides', group: 'playlist', loop: true, hold: 30, transition: 'fade', transitionDuration: 1500, actions: [] },
            file('a', 'a.svg', { parent: 'g' }),
            file('b', 'b.svg', { parent: 'g' }),
            file('clip', 'clip.webm', { parent: 'g', duration: 30 }),
            file('cut', 'a.svg'),
            file('film', 'clip.webm'),
          ],
        }),
      ),
      'rundown/active': 'show',
    },
  });

  // The output page, beside the panels: a source of the graphic that shows pictures and clips, linked to the channel.
  await until(() => bus.kv.put('ograf/main/screen/graphic', 'media-url').then(() => true, () => false), { interval: 200, what: 'the graphic' });
  await bus.kv.put('ograf/main/screen/link/url', 'media/program/live#file');
  await page.eval(`(() => {
    const f = Object.assign(document.createElement('iframe'), { id: 'output', src: '/n/ograf/renderer.html?renderer=main&mute=1' });
    f.style.cssText = 'position:fixed;right:0;bottom:0;width:480px;height:270px;z-index:99;background:#000;border:0';
    document.body.append(f);
  })()`);
  /** What is on the output page: the files on it, the new one last, and whether they are changing places. */
  const output = () =>
    page.eval(`(() => {
      const root = document.querySelector('#output').contentDocument?.querySelector('.layer[data-source="screen"] .inner > *')?.shadowRoot;
      if (!root) return null;
      return { files: [...root.querySelectorAll('img, video')].map((x) => (x.getAttribute('src') ?? '').split('/').pop()), moving: root.getAnimations().length > 0 };
    })()`);
  const shows = (files, moving) => until(async () => JSON.stringify(await output()) === JSON.stringify({ files, moving }), { interval: 15, timeout: 8000, what: `${files} ${moving ? 'changing' : 'still'}` }).catch(async (err) => assert.fail(`${err.message}: ${JSON.stringify(await output())}`));
  const run = (command) => bus.request(`rundown/@command/${command}`);

  await run('go');
  await shows(['a.svg'], false);
  await run('next');
  await shows(['a.svg', 'b.svg'], true);
  await page.shot('slideshow-1-fading');
  await shows(['b.svg'], false);
  if (hasClip) {
    await run('next');
    await shows(['b.svg', 'clip.webm'], true);
    await shows(['clip.webm'], false);
    assert.ok(await page.eval(`(() => { const g = document.querySelector('#output').contentDocument.querySelector('.layer[data-source="screen"] .inner > *'); return !g.mediaEl().paused && g.mediaEl().currentTime > 0; })()`), 'the clip plays');
  }
  // The cue after the group sets nothing: it cuts, and the slideshow is over.
  await run('go');
  await shows(['a.svg'], false);
  assert.equal((await bus.kv.fetch('media/program/live')).transition, null);

  // The same picture of a file in the list, in a group and in the library.
  const thumbs = (rows, name) => page.eval(`[...document.querySelectorAll(${JSON.stringify(rows)})].map((r) => [r.querySelector(${JSON.stringify(name)}).textContent, r.querySelector('.sc-thumb img')?.naturalWidth > 0])`);
  const clips = hasClip ? [['clip.webm', true]] : [];
  const inList = [['Slides', false], ['a.svg', true], ['b.svg', true], ...clips, ['a.svg', true], ...clips];
  if (hasClip) await until(async () => JSON.stringify(await thumbs('.rd-rows .rd-cue', '.rd-t')) === JSON.stringify(inList), { what: 'the thumbnails of the list' }).catch(async () => assert.deepEqual(await thumbs('.rd-rows .rd-cue', '.rd-t'), inList));
  const library = [['a.svg', true], ['b.svg', true], ...clips];
  await until(async () => JSON.stringify(await thumbs('.lib-item:not(.is-folder, [data-id^="playlist:"])', '.lib-name')) === JSON.stringify(library), { what: 'the library' }).catch(async () => assert.deepEqual(await thumbs('.lib-item:not(.is-folder, [data-id^="playlist:"])', '.lib-name'), library));
  if (hasClip) assert.equal(await page.eval(`[...document.querySelectorAll('.md-badge')].find((x) => !x.hidden)?.textContent`), '3s');
  await page.eval(`document.querySelector('#output').remove()`);
  await page.shot('slideshow-2-thumbnails');
  assert.deepEqual(page.errors(), []);
});
