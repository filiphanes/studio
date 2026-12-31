/**
 * The graphic Live video on a real renderer page, with the engine: a channel and inputs of Playout over WHEP. It is connected only
 * while it is on air, a change of source and a lost connection leave no hole in the picture, and a page that closes lets go.
 *
 *   node test/run.mjs ext/ograf/test/ograf-live.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '@studio/bus';
import { BIN, CHROME, ROOT, cdp, freePort, killBrowser, startHub, until, wait } from '../../../test/helpers/browser-harness.mjs';

const ENGINE = (() => {
  const { command } = JSON.parse(fs.readFileSync(path.join(ROOT, 'ext/gst/manifest.json'), 'utf8')).backend;
  const file = command[`${{ win32: 'windows' }[process.platform] ?? process.platform}-${{ x64: 'amd64' }[process.arch] ?? process.arch}`];
  return file && path.join(ROOT, 'ext/gst', file);
})();
const SKIP = (!CHROME && 'no Chromium found') || (!fs.existsSync(BIN) && `${BIN} not found`) || (!(ENGINE && fs.existsSync(ENGINE)) && 'the gst engine is not built');

test('Live video: a channel or an input of the engine on a renderer page', { skip: SKIP, timeout: 180_000 }, async (t) => {
  const hub = await startHub({
    prefix: 'studio-ograf-live-',
    setup: (home) => fsp.cp(path.join(ROOT, 'ograf', 'graphics'), path.join(home, 'files', 'ograf', 'graphics'), { recursive: true }),
  });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}`, name: 'ograf-live-test' }).connect();
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'ograf-live-'));
  const port = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', '--mute-audio', '--autoplay-policy=no-user-gesture-required', `--remote-debugging-port=${port}`, '--no-first-run', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  let page = null;
  t.after(async () => {
    page?.close();
    bus.close();
    await killBrowser(chrome);
    if (process.env.HUB_LOG) await fsp.writeFile(process.env.HUB_LOG, hub.logs());
    await hub.stop();
    await fsp.rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  });

  const runs = (ext, status = 'running') => until(async () => (await bus.kv.fetch(`ext/${ext}/${bus.server.name}`))?.status === status, { timeout: 30_000, what: `ext/${ext} ${status}` });
  await until(() => bus.status === 'online', { what: 'bus' });
  await bus.kv.put('config/ext/gst', { enabled: true });
  await runs('gst');
  await until(async () => (await bus.kv.fetch('gst/main/status'))?.elements, { timeout: 30_000, what: 'gst/main/status' });
  await bus.kv.put('config/ext/playout', { enabled: true });
  await runs('playout');
  await until(async () => (await bus.kv.fetch('gst/main/channel/main/status'))?.state === 'playing', { timeout: 30_000, what: 'the channel' });
  await bus.kv.put('playout/main/layer/1/producer', { type: 'color', color: '#00ff00' });
  const color = (name, order, value) => bus.kv.put(`playout/input/${name.toLowerCase()}`, { name, order, kind: 'color', color: value, audio: { gain: 0, delay: 0 } });
  await color('Red', 0, '#ff0000');
  await color('Blue', 1, '#0000ff');
  await until(async () => (await bus.request('ograf/@graphics', null, { timeout: 500 })).some((g) => g.id === 'media-live'), { what: 'the graphic' });

  await t.test('the picker offers the channels and the inputs', async () => {
    const offered = async (q) => (await bus.request('playout/@sources', { q, limit: 12 })).items.map((it) => `${it.label} ${it.value}`);
    assert.deepEqual(await offered(''), ['Program main', 'Red input/red', 'Blue input/blue']);
    assert.deepEqual(await offered('bl'), ['Blue input/blue']);
  });

  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page target' });
  page = await cdp(target.webSocketDebuggerUrl, { width: 640, height: 360 }).init();
  const address = `http://127.0.0.1:${hub.port}/n/ograf/renderer.html?renderer=main`;
  const set = (key, value) => bus.kv.put(`ograf/main/live/${key}`, value);
  const viewers = async () => (await bus.kv.keys('gst/main/consumer/*')).filter((key) => key.includes('/wr=')).map((key) => key.split('/wr=')[1]).sort();
  /** The color on screen: of the one picture that is seen, else what is there. */
  const seen = () =>
    page.eval(`(() => {
      const root = document.querySelector('[data-source="live"] .inner > *')?.shadowRoot;
      const shown = [...(root?.querySelectorAll('video, canvas') ?? [])].filter((v) => v.style.visibility !== 'hidden');
      if (shown.length !== 1) return shown.length + ' pictures';
      if (shown[0].readyState < 2) return 'no picture';
      const c = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d');
      c.drawImage(shown[0], 0, 0, 1, 1);
      const [r, g, b] = c.getImageData(0, 0, 1, 1).data;
      return r > 150 && g < 90 && b < 90 ? 'red' : g > 150 && r < 90 && b < 90 ? 'green' : b > 150 && r < 90 && g < 90 ? 'blue' : [r, g, b].join();
    })()`);
  const shows = (what, timeout = 20_000) => {
    let last;
    return until(async () => (last = await seen()) === what, { timeout, what }).catch((err) => assert.fail(`${err.message}: ${last}\n${hub.logs().slice(-4000)}`));
  };
  /** Whether the picture was ever missing while `during` ran. */
  const unbroken = async (during) => {
    const missed = [];
    let on = true;
    const watch = (async () => {
      while (on) {
        const now = await seen();
        if (!['red', 'green', 'blue'].includes(now)) missed.push(now);
        await wait(10);
      }
    })();
    await during().finally(() => (on = false));
    await watch;
    assert.deepEqual(missed, []);
  };
  const moves = async (what) => {
    const time = () => page.eval(`document.querySelector('[data-source="live"] .inner > *').shadowRoot.querySelector('video')?.currentTime ?? 0`);
    const from = await time();
    await until(async () => (await time()) > from + 0.3, { what });
  };

  await set('graphic', 'media-live');
  await set('data/source', 'input/red');
  await page.navigate(address);
  await until(() => page.eval(`!!document.querySelector('[data-source="live"] .inner > *')?.shadowRoot`), { what: 'the graphic on the page' });

  await t.test('it connects on air, and not before', async () => {
    await wait(1000);
    assert.deepEqual(await viewers(), []);
    await set('playing', true);
    await shows('red');
    await moves('the picture to run');
    assert.deepEqual(await viewers(), ['input_red']);
  });

  await t.test('another source: what is on screen stays until it has a picture', async () => {
    await unbroken(async () => {
      await set('data/source', 'input/blue');
      await shows('blue');
      await set('data/source', 'main');
      await shows('green');
    });
    await until(async () => (await viewers()).join() === 'main', { timeout: 20_000, what: 'the engine to let go of the inputs' });
  });

  await t.test('a source that is not there yet comes when somebody adds it', async () => {
    await unbroken(async () => {
      await set('data/source', 'input/late');
      await wait(1000);
      await color('Late', 2, '#ff0000');
      await shows('red');
    });
  });

  await t.test('Playout starts again: the last picture stays, and then it runs on', async () => {
    await unbroken(async () => {
      await bus.kv.put('config/ext/playout', { enabled: false });
      await runs('playout', 'disabled');
      await wait(1500);
      await bus.kv.put('config/ext/playout', { enabled: true });
      await runs('playout');
      await until(async () => (await viewers()).length > 0, { timeout: 40_000, what: 'the page to ask again' });
      await shows('red', 30_000);
    });
    await moves('the picture to run on');
  });

  await t.test('off air it lets go, and so does a page that closes', async () => {
    await set('playing', false);
    await until(() => page.eval(`document.querySelector('[data-source="live"] .inner > *').shadowRoot.querySelectorAll('video, canvas').length === 0`), { what: 'no picture' });
    await until(async () => !(await viewers()).length, { timeout: 20_000, what: 'the engine to let go' });
    await set('playing', true);
    await shows('red');
    assert.deepEqual(page.errors().filter((e) => !/WHEP|playout/.test(e)), []);
    await page.navigate('about:blank');
    await until(async () => !(await viewers()).length, { timeout: 20_000, what: 'the engine to let go of a closed page' });
  });
});
