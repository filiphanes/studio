/**
 * The `fit` of the image cues (ograf/graphics/_media.mjs), measured on the pixels headless Chromium draws: a
 * picture smaller or larger than the frame is scaled to it, whole (contain), cropped (cover) or stretched (fill).
 * No hub: a static server gives the page the graphics and the browser modules they import.
 *
 *   node --test ext/ograf/test/ograf-media-fit.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { CHROME, ROOT, cdp, freePort, until, wait } from '../../../test/helpers/browser-harness.mjs';

const FRAME = { width: 800, height: 400 };

/** A red PNG. */
function png(width, height) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2], 8); // 8 bits, RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, Buffer.from([255, 0, 0]))]);
  const pixels = zlib.deflateSync(Buffer.concat(Array(height).fill(row)));
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', head), chunk('IDAT', pixels), chunk('IEND', Buffer.alloc(0))]);
}

async function serve() {
  const importmap = await fsp.readFile(path.join(ROOT, 'public/importmap.json'), 'utf8');
  const page = `<!doctype html><script type="importmap">${importmap}</script><style>html,body{margin:0;height:100%;background:#000}</style>`;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x').pathname;
    const size = /^\/red-(\d+)x(\d+)\.png$/.exec(url);
    try {
      const [type, body] = url === '/'
        ? ['text/html', page]
        : size
          ? ['image/png', png(Number(size[1]), Number(size[2]))]
          : [/\.m?js$/.test(url) ? 'text/javascript' : 'application/octet-stream', await fsp.readFile(path.join(ROOT, url.startsWith('/files/') ? url.slice('/files/'.length) : `public${url}`))];
      res.writeHead(200, { 'content-type': type }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

test('an image cue scales its picture to the frame by its fit', { skip: !CHROME && 'no Chromium found' }, async (t) => {
  const server = await serve();
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-media-fit-'));
  const port = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  let page;
  t.after(async () => {
    page?.close();
    chrome.kill('SIGKILL');
    server.close();
    await wait(200);
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
  });
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page target' });
  page = await cdp(target.webSocketDebuggerUrl, FRAME).init();
  await page.navigate(`http://127.0.0.1:${server.address().port}/`);
  await until(() => page.eval(`location.pathname === '/' && document.readyState === 'complete' && !!document.body`), { what: 'the page' });

  /** The red box on screen, [x, y, width, height]. */
  const drawn = async () => {
    const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
    return page.eval(`(async () => {
      const bitmap = await createImageBitmap(await (await fetch('data:image/png;base64,${data}')).blob());
      const c = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
      c.drawImage(bitmap, 0, 0);
      const { data, width, height } = c.getImageData(0, 0, bitmap.width, bitmap.height);
      let [l, t, r, b] = [width, height, -1, -1];
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (data[(y * width + x) * 4] > 128) [l, t, r, b] = [Math.min(l, x), Math.min(t, y), Math.max(r, x), Math.max(b, y)];
      return [l, t, r - l + 1, b - t + 1];
    })()`);
  };

  const whole = [0, 0, 800, 400];
  for (const module of ['media_url', 'media_image']) {
    await page.eval(`(async () => {
      const { default: Graphic } = await import('/files/ograf/graphics/media/${module}.mjs');
      if (!customElements.get('t-${module.replace('_', '-')}')) customElements.define('t-${module.replace('_', '-')}', Graphic);
      window.graphic?.remove();
      window.graphic = document.createElement('t-${module.replace('_', '-')}');
      document.body.append(window.graphic);
      await window.graphic.load({ renderType: 'realtime', data: { url: '/red-40x40.png' } });
      await window.graphic.playAction({ skipAnimation: true });
    })()`);
    for (const [picture, fit, box] of [
      ['40x40', 'contain', [200, 0, 400, 400]], // smaller than the frame: scaled up, whole
      ['1000x1000', 'contain', [200, 0, 400, 400]], // larger: scaled down, whole
      ['1000x100', 'contain', [0, 160, 800, 80]],
      ['40x40', 'cover', whole],
      ['40x40', 'fill', whole],
      ['40x40', 'contain', [200, 0, 400, 400]], // and back
    ]) {
      await page.eval(`(async () => {
        await window.graphic.updateAction({ data: { url: '/red-${picture}.png', fit: '${fit}' } });
        await window.graphic.querySelector('.ograf-img, img')?.decode();
        await window.graphic.shadowRoot?.querySelector('.ograf-img')?.decode();
      })()`);
      assert.deepEqual(await drawn(), box, `${module}: ${picture} ${fit}`);
    }
  }
  assert.deepEqual(page.errors(), []);
});
