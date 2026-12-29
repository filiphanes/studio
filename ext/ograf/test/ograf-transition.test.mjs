/**
 * The media graphics go from one file to the next by `fileTransition` (ograf/graphics/_media.mjs, _transition.mjs),
 * measured on the pixels headless Chromium draws: both pictures add up to a steady one, the new one is loaded before the old
 * one leaves, a take in the middle starts from what is there, and without a transition it is a cut.
 * No hub: a static server gives the page the graphics and the browser modules they import.
 *
 *   node test/run.mjs ext/ograf/test/ograf-transition.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CHROME, ROOT, cdp, freePort, until, wait } from '../../../test/helpers/browser-harness.mjs';

/** `/<color>-<w>x<h>[-<ms>].svg`: a picture of one color, sent after `ms`. */
const PICTURE = /^\/([a-f0-9]{6})-(\d+)x(\d+)(?:-(\d+))?\.svg$/;

async function serve(clip) {
  const importmap = await fsp.readFile(path.join(ROOT, 'public/importmap.json'), 'utf8');
  const page = `<!doctype html><script type="importmap">${importmap}</script><style>html,body{margin:0;height:100%;background:#000}</style>`;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x').pathname;
    const [, color, w, h, ms] = PICTURE.exec(url) ?? [];
    try {
      if (ms) await wait(Number(ms));
      const [type, body] = url === '/'
        ? ['text/html', page]
        : color
          ? ['image/svg+xml', `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="#${color}"/></svg>`]
          : url === '/clip.webm'
            ? ['video/webm', await fsp.readFile(clip)]
            : [/\.m?js$/.test(url) ? 'text/javascript' : 'application/octet-stream', await fsp.readFile(path.join(ROOT, url.startsWith('/files/') ? url.slice('/files/'.length) : `public${url}`))];
      res.writeHead(200, { 'content-type': type }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

test('a media graphic crossfades from one file to the next', { skip: !CHROME && 'no Chromium found', timeout: 60_000 }, async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ograf-transition-'));
  const clip = path.join(dir, 'clip.webm');
  const hasClip = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=0x00ff00:size=320x160:rate=25', '-t', '4', '-c:v', 'libvpx', clip]).status === 0;
  const server = await serve(clip);
  const port = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}/profile`, '--no-first-run', '--autoplay-policy=no-user-gesture-required', '--disable-gpu', 'about:blank'], { stdio: 'ignore' });
  let page = null;
  t.after(async () => {
    page?.close();
    chrome.kill('SIGKILL');
    server.close();
    await wait(300);
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page target' });
  page = await cdp(target.webSocketDebuggerUrl, { width: 800, height: 400 }).init();
  await page.navigate(`http://127.0.0.1:${server.address().port}/`);
  await until(() => page.eval(`location.pathname === '/' && document.readyState === 'complete' && !!document.body`), { what: 'the page' });

  /** The color in the middle and near the left edge, with every transition held at `at` (0…1) of its way. */
  const colors = async (at = null) => {
    if (at != null) await page.eval(`for (const a of graphic.shadowRoot.getAnimations()) { a.pause(); a.currentTime = ${at} * a.effect.getComputedTiming().endTime; }`);
    const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
    return page.eval(`(async () => {
      const bitmap = await createImageBitmap(await (await fetch('data:image/png;base64,${data}')).blob());
      const c = new OffscreenCanvas(800, 400).getContext('2d');
      c.drawImage(bitmap, 0, 0);
      return [[400, 200], [20, 200]].map(([x, y]) => [...c.getImageData(x, y, 1, 1).data].slice(0, 3));
    })()`);
  };
  const near = (got, want, what) => assert.ok(got.every((v, i) => Math.abs(v - want[i]) <= 12), `${what}: ${got} is not ${want}`);
  const take = (file, transition = null) => page.eval(`graphic.updateAction({ data: { file: ${JSON.stringify(file)}, fileTransition: ${JSON.stringify(transition)} }, skipAnimation: true }).then(() => {})`);
  const elements = () => page.eval(`graphic.shadowRoot.querySelectorAll('img, video').length`);
  const moving = () => until(() => page.eval(`graphic.shadowRoot.getAnimations().length > 0`), { interval: 10, what: 'the transition' });
  const settled = () => until(async () => (await elements()) === 1, { what: 'one element' });
  const long = { style: 'fade', duration: 5000 };

  await page.eval(`(async () => {
    const { default: Graphic } = await import('/files/ograf/graphics/media/media_url.mjs');
    customElements.define('t-media', Graphic);
    window.graphic = document.createElement('t-media');
    document.body.append(graphic);
    await graphic.load({ renderType: 'realtime', data: { file: '/ff0000-800x400.svg', fileTransition: ${JSON.stringify(long)} } });
    await graphic.playAction({ skipAnimation: true });
  })()`);
  await until(async () => (await colors())[0][0] > 200, { what: 'the first picture' });
  assert.equal(await page.eval(`graphic.shadowRoot.getAnimations().length`), 0, 'a page that opens shows what is on air');

  await t.test('halfway there is half of each, and what a smaller picture leaves free fades out', async () => {
    await take('/0000ff-400x400.svg', long);
    await moving();
    near((await colors(0.5))[0], [128, 0, 128], 'the middle');
    near((await colors(0.5))[1], [128, 0, 0], 'the edge');
    await page.eval(`for (const a of graphic.shadowRoot.getAnimations()) a.play()`);
    // The same color on both sides stays what it is.
    await take('/ffffff-800x400.svg');
    await take('/ffffff-800x401.svg', long);
    await moving();
    near((await colors(0.5))[0], [255, 255, 255], 'white to white');
  });

  await t.test('without a transition it is a cut, also in the middle of one', async () => {
    await take('/00ff00-800x400.svg');
    assert.equal(await elements(), 1);
    await until(async () => (await colors())[0][1] > 200, { what: 'green' });
    near((await colors())[0], [0, 255, 0], 'the cut');
  });

  await t.test('the old picture stays until the new one is there; a take meanwhile replaces the one that is late', async () => {
    await take('/0000ff-800x400-900.svg', { style: 'fade', duration: 200 });
    await wait(300);
    near((await colors())[0], [0, 255, 0], 'still the old one');
    assert.equal(await elements(), 2);
    await take('/ff0000-800x401.svg', { style: 'dip', duration: 300 });
    await settled();
    near((await colors())[0], [255, 0, 0], 'the last one taken');
    await wait(900);
    near((await colors())[0], [255, 0, 0], 'the late one does not come back');
  });

  await t.test('each style ends with the new picture alone', async () => {
    for (const [i, style] of ['fade', 'dip', 'slide', 'zoom'].entries()) {
      await take(`/${i % 2 ? 'ff0000' : '0000ff'}-800x40${i}.svg`, { style, duration: 250 });
      await moving();
      await settled();
      near((await colors())[0], i % 2 ? [255, 0, 0] : [0, 0, 255], style);
    }
  });

  await t.test('off air: the next one comes in over nothing', async () => {
    await page.eval(`graphic.stopAction({ skipAnimation: true }).then(() => {})`);
    await take('/ffffff-800x400.svg', long);
    await page.eval(`graphic.playAction({ skipAnimation: true }).then(() => {})`);
    await moving();
    assert.equal(await elements(), 1);
    await until(async () => (await page.eval(`getComputedStyle(graphic.stage).opacity`)) === '1', { what: 'the stage' });
    near((await colors(0.5))[0], [128, 128, 128], 'half of white');
  });

  await t.test('a picture to a clip and back: the clip plays, its sound goes with it', { skip: !hasClip && 'no ffmpeg' }, async () => {
    await take('/ff0000-800x400.svg');
    await take('/clip.webm', long);
    await moving();
    near((await colors(0.5))[0], [128, 128, 0], 'halfway');
    assert.ok(await page.eval(`graphic.mediaEl().volume < 1 && !graphic.mediaEl().paused`));
    await page.eval(`graphic.updateAction({ data: { volume: 40 } }).then(() => {})`);
    assert.ok(await page.eval(`graphic.mediaEl().volume < 0.3`), 'a volume set meanwhile does not jump');
    await take('/ff0000-800x402.svg', { style: 'fade', duration: 300 });
    assert.equal(await page.eval(`graphic.mediaEl()`), null, 'the clip that leaves is nobody\'s to steer');
    await settled();
    near((await colors())[0], [255, 0, 0], 'the picture');
    await take('/clip.webm', { style: 'fade', duration: 200 });
    await settled();
    await until(() => page.eval(`Math.abs(graphic.mediaEl().volume - 0.4) < 0.01`), { what: 'the volume that was set' });
    // Only one of its tracks, while it plays on.
    const stream = (value) => page.eval(`window.clip = graphic.mediaEl(); graphic.updateAction({ data: { fileStream: ${JSON.stringify(value)} } }).then(() => {})`);
    const now = () => page.eval(`({ same: clip === graphic.mediaEl() && !clip.paused, volume: clip.volume, seen: getComputedStyle(clip).visibility === 'visible' })`);
    await stream('audio');
    assert.deepEqual(await now(), { same: true, volume: 0.4, seen: false }, 'the sound alone');
    await stream('video');
    assert.deepEqual(await now(), { same: true, volume: 0, seen: true }, 'the picture alone');
    await take('/ff0000-800x400.svg');
    await stream('audio');
    await until(async () => (await colors())[0][0] > 200, { what: 'an image, which has no sound to play alone' });
    await stream(null);
  });
  assert.deepEqual(page.errors(), []);
});
