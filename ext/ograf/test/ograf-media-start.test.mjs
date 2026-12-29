/**
 * A clip on a media channel starts in step with the show clock on a real renderer page: a take waits on its first frame until
 * `startedAt`, what was on screen stays until the new clip runs, and a clip that plays is never sped up, slowed down or sought.
 *
 *   node test/run.mjs ext/ograf/test/ograf-media-start.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '@studio/bus';
import { mediaElapsed } from '@studio/media-channel';
import { CHROME, ROOT, cdp, freePort, killBrowser, startHub, until, wait } from '../../../test/helpers/browser-harness.mjs';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
/** How far from the clock a start may be on a busy machine (ms); on a quiet one it is a few. */
const NEAR = 80;

test('clips start in step with the clock and are then left alone', { skip: (!CHROME && 'no Chromium found') || (!hasFfmpeg && 'no ffmpeg'), timeout: 90_000 }, async (t) => {
  const hub = await startHub({
    setup: async (home) => {
      const media = path.join(home, 'files', 'ograf', 'media');
      await fsp.cp(path.join(ROOT, 'ograf', 'graphics'), path.join(home, 'files', 'ograf', 'graphics'), { recursive: true });
      await fsp.mkdir(media, { recursive: true });
      const made = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=300', '-t', '30', '-c:v', 'libvpx', '-g', '50', '-c:a', 'libopus', path.join(media, 'a.webm')]);
      assert.equal(made.status, 0, String(made.stderr));
      await fsp.copyFile(path.join(media, 'a.webm'), path.join(media, 'b.webm'));
    },
  });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}`, name: 'media-start-test' }).connect();
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'ograf-media-start-'));
  const port = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', '--mute-audio', '--autoplay-policy=no-user-gesture-required', `--remote-debugging-port=${port}`, '--no-first-run', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  let page = null;
  t.after(async () => {
    page?.close();
    bus.close();
    await killBrowser(chrome);
    await hub.stop();
    await fsp.rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(async () => (await bus.request('ograf/@graphics', null, { timeout: 500 })).length > 0, { what: 'the graphics' });
  await until(() => bus.kv.put('media/program/volume', 100).then(() => true, () => false), { what: 'the media channel' });
  for (const [key, value] of Object.entries({ graphic: 'media-url', 'data/volume': 0, 'link/url': 'media/program/live#file', playing: true })) await bus.kv.put(`ograf/main/clip/${key}`, value);
  await bus.kv.put('ograf/main/clip/link/volume', 'media/program/live#volume');

  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page target' });
  page = await cdp(target.webSocketDebuggerUrl, { width: 640, height: 360 }).init();
  // Every video of the page, wherever its graphic keeps it, and what is done to it once it plays.
  await page.addInitScript(`(() => {
    const done = (window.done = []);
    const make = document.createElement;
    window.videos = [];
    document.createElement = function (tag, ...more) {
      const el = make.call(this, tag, ...more);
      if (String(tag).toLowerCase() === 'video') {
        videos.push(el);
        for (const type of ['ratechange', 'seeking', 'playing', 'pause']) el.addEventListener(type, () => done.push(type));
      }
      return el;
    };
  })()`);
  await page.navigate(`http://127.0.0.1:${hub.port}/n/ograf/renderer.html?renderer=main`);

  const clips = () => page.eval(`videos.filter((v) => v.isConnected && v.getAttribute('src')).map((v) => ({ file: v.getAttribute('src'), at: v.currentTime, now: performance.timeOrigin + performance.now(), paused: v.paused, hidden: v.style.visibility === 'hidden' }))`);
  const file = (name) => `/files/ograf/media/${name}.webm`;
  const live = () => bus.kv.fetch('media/program/live');
  /** How far the one clip on the page is behind the clock (ms). */
  const late = async () => {
    const rec = await live();
    const skew = bus.now() - (performance.timeOrigin + performance.now());
    const [clip, ...others] = await clips();
    assert.equal(others.length, 0, 'one clip');
    assert.equal(clip.file, rec.file);
    assert.equal(clip.paused, false);
    return (mediaElapsed(rec, clip.now + skew, 30) - clip.at) * 1000;
  };
  const inStep = async (what) => {
    const ms = await late();
    assert.ok(Math.abs(ms) < NEAR, `${what}: ${ms.toFixed(0)} ms behind the clock`);
  };
  const played = () => until(async () => (await clips()).length === 1 && !(await clips())[0].paused && (await clips())[0].at > 0.3, { what: 'the clip plays' });

  // The first two show the page how long this browser takes.
  for (const name of ['a', 'b', 'a']) {
    const before = bus.now();
    await bus.kv.put('media/program/file', file(name));
    const { startedAt, position } = await live();
    assert.equal(position, 0);
    assert.ok(startedAt - before >= 100, 'it starts a moment from now');
    await wait(300);
    await until(async () => (await clips()).some((c) => c.file === file(name) && c.at > 0.3), { what: `clip ${name}` });
    await wait(1700);
  }
  await inStep('a take');

  await t.test('what is on screen stays until the new clip runs', async () => {
    await page.eval(`(() => {
      window.gap = 0;
      window.watch = setInterval(() => { if (!videos.some((v) => v.isConnected && v.currentTime > 0 && v.style.visibility !== 'hidden')) gap++; }, 5);
    })()`);
    await bus.kv.put('media/program/file', file('b'));
    await until(async () => (await clips()).length === 1 && (await clips())[0].file === file('b'), { what: 'the cut' });
    await wait(300);
    assert.ok((await page.eval(`clearInterval(watch), gap`)) <= 12, 'no more than the moment of the cut');
    await inStep('the cut');
  });

  await t.test('a clip that plays is left alone, whatever else is set', async () => {
    await page.eval(`void (done.length = 0)`);
    await bus.kv.put('media/program/volume', 40);
    await bus.kv.put('media/program/loop', true);
    await bus.kv.put('media/program/duration', 30);
    await wait(2500);
    assert.deepEqual(await page.eval(`done`), []);
  });

  await t.test('only the sound or only the picture of the clip, while it plays on', async () => {
    const shown = () => page.eval(`(() => { const v = videos.find((x) => x.isConnected && x.getAttribute('src')); return { seen: getComputedStyle(v).visibility === 'visible', volume: v.volume }; })()`);
    for (const [stream, want] of Object.entries({ audio: { seen: false, volume: 0.4 }, video: { seen: true, volume: 0 }, audio_video: { seen: true, volume: 0.4 } })) {
      await bus.kv.put('media/program/stream', stream);
      await until(async () => JSON.stringify(await shown()) === JSON.stringify(want), { what: stream }).catch(async (err) => assert.fail(`${err.message}: ${JSON.stringify(await shown())}`));
    }
    assert.deepEqual(await page.eval(`done`), []);
  });

  await t.test('a seek, and pause and play, start in step too', async () => {
    await bus.kv.put('media/program/position', 12.3);
    await wait(1200);
    await inStep('the seek');
    await bus.kv.put('media/program/paused', true);
    await wait(400);
    const [held] = await clips();
    assert.equal(held.paused, true);
    assert.ok(Math.abs(held.at - (await live()).position) < 0.03, 'held on its frame');
    await bus.kv.put('media/program/paused', false);
    await wait(1200);
    await inStep('play');
  });

  await t.test('a page that opens late joins in step', async () => {
    await page.reload();
    await played();
    await wait(1200);
    await inStep('the page');
  });
  assert.deepEqual(page.errors(), []);
});
