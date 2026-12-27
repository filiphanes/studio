/**
 * The browser source: a web page as a live picture with alpha and sound, in a process of its own.
 *
 *   node test/run.mjs ext/gst/test/gst-page.test.mjs
 *
 * - **the program** (gst-page, ext/gst/engine/page) is driven over its pipes as the engine drives it, without
 *   GStreamer or a hub, so this part runs on every system that has the program;
 * - **the engine**: a `pagesrc` in a Channel over a color. Its alpha, its sound, and what is on air when the browser
 *   is killed.
 *
 * Skipped when the program is not installed (`make -C ext/gst/engine/page`); the engine's part also when the
 * hub (`cargo dist`) or the engine (`make -C ext/gst/engine`) is missing. STUDIO_GST_PAGE names another program,
 * HUB_BIN another hub.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BIN, ROOT, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { crashableHub } from '../../../test/helpers/crash-hub.mjs';

const PLATFORM = `${{ win32: 'windows' }[process.platform] ?? process.platform}-${{ x64: 'amd64' }[process.arch] ?? process.arch}`;
const EXE = process.platform === 'win32' ? '.exe' : '';
const BINS = path.join(process.env.STUDIO_EXT_DIR ?? path.join(ROOT, 'ext'), 'gst', 'bin');
const PROGRAM = process.env.STUDIO_GST_PAGE ?? path.join(BINS, 'page', PLATFORM, `gst-page${EXE}`);
const ENGINE = path.join(BINS, PLATFORM, `gst-host${EXE}`);

const NO_PROGRAM = fs.existsSync(PROGRAM) ? undefined : 'gst-page not found; run make -C ext/gst/engine/page';
const NO_ENGINE = NO_PROGRAM ?? (!fs.existsSync(BIN) ? `${BIN} not found; run cargo dist` : !fs.existsSync(ENGINE) ? 'gst-host not found; run make -C ext/gst/engine' : undefined);

/** Red at half opacity on the left, nothing on the right. `#move` animates it, `#tone` plays a tone, `#late` draws it after
 * the page has loaded, `#empty` never. */
const PAGE = `<!doctype html><title>test</title><body style="margin:0;overflow:hidden">
<div id="box" style="position:absolute;width:50vw;height:100vh;background:rgba(255,0,0,.5)"></div>
<script>
  if (location.hash.includes('move')) {
    let n = 0;
    const step = () => { box.style.height = 100 - (++n % 20) + 'vh'; requestAnimationFrame(step); };
    step();
  }
  if (location.hash.includes('tone')) {
    const audio = new AudioContext(), tone = audio.createOscillator();
    tone.connect(audio.destination);
    tone.start();
  }
  if (/late|empty/.test(location.hash)) box.hidden = true;
  if (location.hash.includes('late')) addEventListener('load', () => setTimeout(() => (box.hidden = false), 400));
  if (location.hash.includes('rude')) { alert('hello'); window.open('about:blank'); }
</script>`;

/** An HTTP server for the page; `up = false` makes it answer 503, as a hub that is starting does. */
async function pageServer(t) {
  const state = { up: true, asked: 0 };
  const server = http.createServer((_req, res) => {
    state.asked++;
    res.writeHead(state.up ? 200 : 503, { 'content-type': 'text/html' });
    res.end(state.up ? PAGE : '<body style="background:#0f0">starting');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return Object.assign(state, { url: `http://127.0.0.1:${server.address().port}/` });
}

/** Runs the program as the engine does: a tick per frame in, messages out. */
function openPage(t, url, { width = 640, height = 360, fps = 50 } = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'gst-page-test-'));
  const child = spawn(PROGRAM, [width, height, fps, profile, url].map(String), { stdio: ['pipe', 'pipe', 'inherit'] });
  const page = { child, first: null, picture: null, pictures: 0, samples: 0, loudest: 0, answers: 0, exited: null };
  const ended = once(child, 'exit').then(([code, signal]) => (page.exited = { code, signal }));
  child.stdin.on('error', () => {});
  let waiting = Buffer.alloc(0);
  child.stdout.on('data', (data) => {
    waiting = Buffer.concat([waiting, data]);
    while (waiting.length >= 5 && waiting.length >= 5 + waiting.readUInt32LE(1)) {
      const kind = String.fromCharCode(waiting[0]);
      const body = waiting.subarray(5, 5 + waiting.readUInt32LE(1));
      waiting = waiting.subarray(5 + body.length);
      if (kind === 'v') {
        assert.equal(body.length, width * height * 4);
        page.pictures++;
        page.picture = Buffer.from(body);
        page.first ??= page.picture;
      } else if (kind === 'a') {
        page.samples += body.length / 8;
        for (let i = 0; i < body.length; i += 4) page.loudest = Math.max(page.loudest, Math.abs(body.readFloatLE(i)));
      } else if (kind === 't') page.answers++;
      else assert.fail(`an unknown message ${kind}`);
    }
  });
  let next = performance.now();
  const timer = setInterval(() => {
    for (; next <= performance.now(); next += 1000 / fps) child.stdin.write('.');
  }, 2);
  page.stop = () => {
    clearInterval(timer);
    child.stdin.end();
    return ended;
  };
  page.pixel = (x, y, picture = page.picture) => [...picture.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)];
  t.after(async () => {
    const late = setTimeout(() => child.kill('SIGKILL'), 5000);
    await page.stop();
    clearTimeout(late);
    await wait(200); // Chromium's other processes let go of the profile
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return page;
}

test('gst-page: a page is a picture with straight alpha, sent when it changes, and ends with its engine', { timeout: 60_000, skip: NO_PROGRAM }, async (t) => {
  const server = await pageServer(t);
  const page = openPage(t, `${server.url}#rude`);
  await until(() => page.picture, { timeout: 30_000, what: 'a picture' });
  await wait(1000);
  assert.deepEqual(page.pixel(100, 100), [0, 0, 255, 128], 'red at half opacity keeps its full color');
  assert.deepEqual(page.pixel(500, 100), [0, 0, 0, 0], 'the rest is clear');
  const { pictures, answers } = page;
  await wait(1000);
  assert.equal(page.pictures, pictures, 'a still page sends nothing');
  assert.ok(page.answers - answers > 40, 'and still answers every frame');
  const start = performance.now();
  assert.deepEqual(await page.stop(), { code: 0, signal: null });
  assert.ok(performance.now() - start < 2000, 'it ends at once');
});

test('gst-page: the first picture is the page, not the empty one before its content', { timeout: 60_000, skip: NO_PROGRAM }, async (t) => {
  const server = await pageServer(t);
  const [atOnce, late, empty] = ['', '#late', '#empty'].map((hash) => openPage(t, server.url + hash));
  await until(() => atOnce.first && late.first && empty.first, { timeout: 30_000, what: 'a picture of each' });
  assert.deepEqual(atOnce.pixel(100, 100, atOnce.first), [0, 0, 255, 128]);
  assert.deepEqual(late.pixel(100, 100, late.first), [0, 0, 255, 128], 'a page that draws after it loaded');
  assert.ok(empty.first.every((byte) => byte === 0), 'a page that stays empty is shown as it is');
});

test('gst-page: an animation moves with the frames it is asked for, and its sound comes along', { timeout: 60_000, skip: NO_PROGRAM }, async (t) => {
  const server = await pageServer(t);
  for (const fps of [50, 30]) {
    const page = openPage(t, `${server.url}#move,tone`, { fps });
    await until(() => page.samples > 0 && page.pictures > fps, { timeout: 30_000, what: 'moving pictures and sound' });
    // Measured again, three times at most: something else on a busy machine can take a moment from one measurement.
    let pictures, samples;
    for (let tries = 0; tries < 3; tries++) {
      const before = { ...page, at: performance.now() };
      await wait(2000);
      const seconds = (performance.now() - before.at) / 1000;
      [pictures, samples] = [(page.pictures - before.pictures) / seconds, (page.samples - before.samples) / seconds];
      t.diagnostic(`${fps} asked: ${pictures.toFixed(1)} pictures and ${samples.toFixed(0)} samples a second`);
      if (Math.abs(pictures - fps) <= fps * 0.1 && Math.abs(samples - 48_000) <= 4_800) break;
    }
    assert.ok(Math.abs(pictures - fps) <= fps * 0.1, `${pictures} pictures a second`);
    assert.ok(Math.abs(samples - 48_000) <= 4_800, `${samples} samples a second`);
    assert.ok(page.loudest > 0.5, 'the tone is heard');
    await page.stop();
  }
});

test('gst-page: a page that does not load is not shown, and is tried until it does', { timeout: 60_000, skip: NO_PROGRAM }, async (t) => {
  const server = await pageServer(t);
  server.up = false;
  const page = openPage(t, server.url);
  await until(() => server.asked >= 2, { timeout: 30_000, what: 'a second try' });
  assert.equal(page.pictures, 0, 'the error page is not a picture');
  server.up = true;
  await until(() => page.pictures > 0, { timeout: 10_000, what: 'the page' });
  assert.deepEqual(page.pixel(100, 100), [0, 0, 255, 128]);
});

/** The program's processes that `engine` started. */
async function programsOf(engine) {
  const ps = spawn('ps', ['-axo', 'pid=,ppid=,command=']);
  let text = '';
  ps.stdout.on('data', (data) => (text += data));
  await once(ps, 'close');
  return text.split('\n').map((line) => line.trim().split(/\s+/)).filter(([, parent, command]) => Number(parent) === engine && command?.includes('gst-page')).map(([pid]) => Number(pid));
}

test('pagesrc: a page is on air with its alpha and sound, and stays on air while its browser is started again', {
  timeout: 120_000,
  skip: NO_ENGINE ?? (process.platform === 'win32' ? 'finds the browser with ps' : undefined),
}, async (t) => {
  const server = await pageServer(t);
  const hub = await crashableHub();
  let bus = null;
  const socket = dgram.createSocket('udp4').bind(0, '127.0.0.1');
  await once(socket, 'listening');
  t.after(async () => {
    socket.close();
    try {
      if (bus?.status === 'online') {
        await bus.kv.put('config/ext/gst', { enabled: false });
        await until(async () => (await bus.kv.fetch(`ext/gst/${bus.server.name}`))?.status === 'disabled', { timeout: 15_000, what: 'ext/gst disabled' }).catch(() => {});
      }
    } finally {
      bus?.close();
      await hub.cleanup();
    }
  });
  await hub.start();
  bus = await hub.connect('gst-page-test');
  await bus.kv.put('config/ext/gst', { enabled: true });
  const engine = await hub.running(bus, 'gst');
  await until(async () => (await bus.kv.fetch('gst/main/status'))?.browser === 'cef', { what: 'the engine names its browser source' });
  const play = async (key, spec) => {
    await bus.kv.put(key, { owner: 'test', ...spec });
    await until(async () => {
      const status = await bus.kv.fetch(`${key}/status`);
      if (status?.state === 'error') throw new Error(`${key}: ${JSON.stringify(status)}`);
      return status?.state === 'playing';
    }, { what: `${key} playing\n${hub.log().slice(-4000)}` });
  };

  const seen = { frames: 0, left: null, right: null, longest: 0, at: 0, broken: 0 };
  const near = (pixel, want) => pixel?.every((value, i) => Math.abs(value - want[i]) <= 4);
  const [LEFT, RIGHT] = [[127, 0, 128], [255, 0, 0]]; // BGR: half red over blue, and blue
  socket.on('message', (frame) => {
    const now = performance.now();
    if (seen.at) seen.longest = Math.max(seen.longest, now - seen.at);
    const [left, right] = [4, 12].map((x) => [...frame.subarray((8 * 16 + x) * 4, (8 * 16 + x) * 4 + 3)]);
    if (seen.settled && !(near(left, LEFT) && near(right, RIGHT))) seen.broken++;
    Object.assign(seen, { frames: seen.frames + 1, at: now, left, right });
  });

  await play('gst/main/producer/page', { id: 'page', has_video: true, has_audio: true, pipeline: `pagesrc url="${server.url}#tone" width=1280 height=720 framerate=50/1` });
  await play('gst/main/channel/page', {
    id: 'page', width: 1280, height: 720, fps: '50/1', sample_rate: 48000, audio_channels: 2, background: '#0000ff', meter: 'playout/page/@meter',
    layers: [{ layer: 1, front: 'a', a: { source: 'prod=page', audio: true } }],
  });
  let level = 0; // of 255, the loudest of the last meter frame
  bus.subscribe('playout/page/@meter', (frame) => (level = Math.max(...new Uint8Array(frame))));
  await play('gst/main/consumer/page', {
    id: 'page', channel: 'page', stream: 'video',
    kind: { type: 'pipeline', pipeline: `videoconvert name=in_v ! videoscale method=nearest-neighbour add-borders=false ! video/x-raw,format=BGRA,width=16,height=16 ! udpsink host=127.0.0.1 port=${socket.address().port} sync=false` },
  });

  await until(() => near(seen.left, LEFT) && near(seen.right, RIGHT), { timeout: 30_000, what: 'the page over the color' }).catch((err) => assert.fail(`${err.message}: ${JSON.stringify(seen)}`));
  await until(() => level > 200, { what: 'the tone on the meter' });

  const [browser, ...others] = await programsOf(engine);
  assert.ok(browser && !others.length, 'one page, one browser');
  const { asked } = server;
  Object.assign(seen, { settled: true, longest: 0 });
  process.kill(browser, 'SIGKILL');
  await until(() => server.asked > asked, { timeout: 15_000, what: 'the page is loaded again' });
  await wait(1000);
  await until(() => level > 200, { what: 'the tone again' });
  assert.equal(seen.broken, 0, 'the last picture stayed');
  assert.ok(seen.longest < 200, `no gap in the programme (${seen.longest.toFixed(0)} ms)`);

  await bus.kv.delete('gst/main/producer/page');
  await until(async () => (await programsOf(engine)).length === 0, { timeout: 10_000, what: 'the browser ends with its source' });
});
