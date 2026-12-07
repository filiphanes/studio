// The Playlist graphic in real renderer pages: an M3U file's items advance on their lengths, NEXT/previous are
// server steps, and a renderer page that opens later shows the same item (the step's origin is on the hub clock).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '../../../public/bus-client.js';
import { parseM3u as parsePlaylist, serializeM3u as serializePlaylist } from '../../../public/m3u.js';
import { serializeRundown } from '../../../public/rundown-format.js';
import { itemDurations, positionAt, sequenceOf } from '../../../public/sequence.js';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-hub'));
const CHROME =
  process.env.CHROME_BIN ??
  ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => fs.existsSync(p)) ??
  null;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function until(fn, { timeout = 10_000, interval = 50, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await wait(interval);
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : last != null ? ` (last: ${JSON.stringify(last)})` : ''}`);
}

/** A minimal CDP session: evaluate() and navigate(). */
async function cdp(wsUrl) {
  let seq = 0;
  const pending = new Map();
  const errors = [];
  const ws = new WebSocket(wsUrl);
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      errors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
    }
  };
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error(`CDP connect failed: ${wsUrl}`));
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  await send('Runtime.enable');
  await send('Page.enable');
  return {
    errors,
    navigate: (url) => send('Page.navigate', { url }),
    async eval(expr) {
      const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (res.exceptionDetails) throw new Error(`page threw: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`);
      return res.result.value;
    },
    close: () => ws.close(),
  };
}

const svg = (fill) => `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="160" height="90" fill="${fill}"/></svg>`;

test('playlist M3U: relative paths, lengths and the timeline walk', () => {
  const url = '/files/ograf/media/show/loop.m3u';
  const items = [
    { url: '/files/ograf/media/show/My%20pic.jpg', title: 'Pic', duration: 8 },
    { url: '/files/ograf/media/show/clips/a.mp4', duration: 12.5 },
    { url: '/files/ograf/media/other.png' },
  ];
  const text = serializePlaylist(items, url);
  assert.equal(text, '#EXTM3U\n#EXTINF:8,Pic\nMy pic.jpg\n#EXTINF:12.5,\nclips/a.mp4\n#EXTINF:-1,\n/files/ograf/media/other.png\n');
  assert.deepEqual(parsePlaylist(text, url), [
    { url: '/files/ograf/media/show/My%20pic.jpg', title: 'Pic', duration: 8 },
    { url: '/files/ograf/media/show/clips/a.mp4', title: '', duration: 12.5 },
    { url: '/files/ograf/media/other.png', title: '', duration: null },
  ]);
  const d = [8, 12.5, 5];
  assert.deepEqual(positionAt(d, { index: 0, at: 0 }, 8000), { index: 1, offset: 0, start: 8000, end: 20500, ended: false });
  // 1e6 ms is 39 whole 25.5 s cycles and 5.5 s: the first item, 5.5 s in.
  assert.deepEqual(positionAt(d, { index: 0, at: 0 }, 1_000_000), { index: 0, offset: 5.5, start: 994_500, end: 1_002_500, ended: false }, 'a long loop skips whole cycles');
  assert.deepEqual(positionAt(d, { index: 2, at: 0 }, 60_000, { loop: false }), { index: 2, offset: 5, start: 0, end: null, ended: true });

  // A rundown as a sequence: the cues whose `media` (written by the Rundown) is an image or video, their timing and
  // transitions; a holding cue never ends. Nothing is guessed from the actions: a file name in an action that the
  // Rundown did not mark as the cue's media is not shown.
  const seq = sequenceOf(
    {
      name: 'S',
      loop: true,
      transition: 'dip',
      items: [
        { actions: [{ address: 'media/p/file', value: 'a.jpg' }], media: 'a.jpg', continue: 'end', duration: 3, transition: 'slide', transitionDuration: 400 },
        { actions: [{ address: 'lyrics/song', value: 'x.jpg' }] },
        { actions: [{ address: 'media/p/file', value: 'b.mp4' }], media: 'b.mp4', continue: 'follow', postWait: 2500 },
        { actions: [{ address: 'media/p/file', value: 'c.png' }], media: 'c.png' },
        { actions: [{ address: 'ograf/p/x/data/playlist', value: 's.rundown.json' }], media: 's.rundown.json' },
        { enabled: false, actions: [{ address: 'media/p/file', value: 'd.png' }], media: 'd.png' },
      ],
    },
    '/files/rundown/s.rundown.json',
  );
  assert.deepEqual(
    { loop: seq.loop, transition: seq.transition, items: seq.items.map((i) => [i.url, i.hold, i.follow, i.transition, i.transitionDuration]) },
    { loop: true, transition: 'dip', items: [['/files/rundown/a.jpg', false, null, 'slide', 400], ['/files/rundown/b.mp4', false, 2.5, null, null], ['/files/rundown/c.png', true, null, null, null]] },
  );
  const sd = itemDurations(seq.items);
  assert.deepEqual(sd, [3, 2.5, Infinity]);
  assert.deepEqual(positionAt(sd, { index: 0, at: 0 }, 60_000, { loop: true }), { index: 2, offset: 54.5, start: 5500, end: null, ended: false }, 'held, not wrapped');
});

test('the Playlist graphic: timed, stepped and the same in a window that opens later', { timeout: 90_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-playlist-'));
  await fsp.mkdir(path.join(home, 'files', 'ograf', 'media', 'show'), { recursive: true });
  await fsp.cp(path.join(ROOT, 'files', 'ograf', 'graphics'), path.join(home, 'files', 'ograf', 'graphics'), { recursive: true });
  for (const [name, fill] of [['a', '#d00'], ['b', '#0a0'], ['c', '#00d']]) await fsp.writeFile(path.join(home, 'files', 'ograf', 'media', 'show', `${name}.svg`), svg(fill));
  // 2 s each, written the way the Media panel writes it.
  const listUrl = '/files/ograf/media/show/loop.m3u';
  const items = ['a', 'b', 'c'].map((n) => ({ url: `/files/ograf/media/show/${n}.svg`, title: n.toUpperCase(), duration: 2 }));
  await fsp.writeFile(path.join(home, 'files', 'ograf', 'media', 'show', 'loop.m3u'), serializePlaylist(items, listUrl));
  // A rundown file (cues with their `media`, as the Rundown writes them): a timed cue, then one that holds for the
  // next step, with its own way in; the list loops.
  await fsp.mkdir(path.join(home, 'files', 'rundown'), { recursive: true });
  const rundownUrl = '/files/rundown/slides.rundown.json';
  await fsp.writeFile(
    path.join(home, 'files', 'rundown', 'slides.rundown.json'),
    serializeRundown({
      id: 'slides',
      name: 'Slides',
      loop: true,
      transition: 'cut',
      items: [
        { id: 'c-1', actions: [{ address: 'media/program/file', value: '/files/ograf/media/show/a.svg' }], media: '/files/ograf/media/show/a.svg', continue: 'end', duration: 1.5 },
        { id: 'c-n', actions: [{ address: 'bible/ref', value: 'jn 1' }] }, // nothing a graphic shows: skipped
        { id: 'c-2', actions: [{ address: 'media/program/file', value: '/files/ograf/media/show/b.svg' }], media: '/files/ograf/media/show/b.svg', transition: 'slide', transitionDuration: 1500 },
      ],
    }),
  );
  // A video item (needs ffmpeg to make the clip; that part is skipped without it).
  const clip = path.join(home, 'files', 'ograf', 'media', 'show', 'clip.webm');
  const ffmpeg = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30', '-t', '8', '-c:v', 'libvpx', '-b:v', '300k', '-deadline', 'realtime', clip]);
  const hasClip = ffmpeg.status === 0 && fs.existsSync(clip);
  const vidUrl = '/files/ograf/media/show/vid.m3u';
  if (hasClip) await fsp.writeFile(path.join(home, 'files', 'ograf', 'media', 'show', 'vid.m3u'), serializePlaylist([{ url: '/files/ograf/media/show/clip.webm', title: '', duration: 8 }], vidUrl));

  const PORT = await freePort();
  let log = '';
  const hub = spawn(BIN, [], {
    env: { ...process.env, PORT: String(PORT), ZENOH_PORT: '0', ZENOH_WS_PORT: '0', ZENOH_REST_PORT: '0', ZENOH_SCOUTING: '0', STUDIO_MDNS: '0', STUDIO_ROOT: ROOT, STUDIO_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hub.stdout.on('data', (d) => (log += String(d)));
  hub.stderr.on('data', (d) => (log += String(d)));
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
  const DEBUG_PORT = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--autoplay-policy=no-user-gesture-required', `--user-data-dir=${profile}`, 'about:blank']);
  chrome.stderr.on('data', () => {});
  let bus = null;
  t.after(async () => {
    chrome.kill('SIGKILL');
    bus?.close();
    if (hub.exitCode == null) {
      hub.kill('SIGINT');
      await Promise.race([once(hub, 'exit'), wait(3000)]);
      if (hub.exitCode == null) hub.kill('SIGKILL');
    }
    await wait(200);
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(home, { recursive: true, force: true });
  });
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/info`)).ok, { timeout: 15_000, what: `hub HTTP\n${log}` });
  bus = new BusClient(null, { hub: `http://127.0.0.1:${PORT}` }).connect();
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(async () => (await bus.kv.fetch('ext/ograf').catch(() => null))?.status === 'running', { what: 'ograf backend' });
  assert.match((await fetch(`http://127.0.0.1:${PORT}${listUrl}`)).headers.get('content-type'), /mpegurl/, 'an M3U file is served as a playlist');

  const rendererUrl = `http://127.0.0.1:${PORT}/ext/ograf/renderer.html?renderer=main`;
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page' });
  const pageA = await cdp(target.webSocketDebuggerUrl);
  await pageA.navigate(rendererUrl);
  await until(() => pageA.eval(`document.readyState === 'complete'`), { what: 'renderer A' });

  // What a page shows: the top frame that is not a preload.
  const shown = (page) =>
    page.eval(
      `(() => { const g = document.querySelector('.layer[data-source="pl"] .inner > *'); const f = [...(g?.shadowRoot?.querySelectorAll('.pl-frame:not(.pl-pending)') ?? [])].at(-1); return f?.querySelector('img,video')?.getAttribute('src')?.split('/').pop() ?? null; })()`,
    );
  const state = () => bus.kv.fetch('ograf/main/pl/state').catch(() => null);

  await bus.kv.put('ograf/main/pl/graphic', 'playlist');
  await until(state, { what: 'the playlist source' });
  await bus.kv.put('ograf/main/pl/data/playlist', listUrl);
  await bus.kv.put('ograf/main/pl/data/transition', 'cut');
  await bus.kv.put('ograf/main/pl/playing', true);
  await until(async () => (await shown(pageA)) === 'a.svg', { what: 'the first item' });
  const s0 = await state();
  assert.equal(s0.step, 0);
  assert.ok(Number.isFinite(s0.stepAt) && Math.abs(s0.stepAt - bus.now()) < 5000, 'the step carries its origin on the hub clock');

  // Each item for its length (2 s), then the next.
  await until(async () => (await shown(pageA)) === 'b.svg', { timeout: 4000, what: 'the timed advance to the second item' });

  // NEXT is a server step from where the list has got to; previous (the custom action with v_step) goes back.
  await bus.request('command/ograf/nextStep', { renderer: 'main', key: 'pl' });
  await until(async () => (await shown(pageA)) === 'c.svg', { timeout: 3000, what: 'NEXT to the third item' });
  await until(async () => (await state())?.step === 2, { what: 'the step the graphic reported' });
  await bus.request('ograf/custom', { renderer: 'main', key: 'pl', actionId: 'prev' });
  await until(async () => (await shown(pageA)) === 'b.svg', { timeout: 3000, what: 'previous to the second item' });
  await until(async () => (await state())?.step === 1, { what: 'the step after previous' });
  await bus.request('command/ograf/prevStep', { renderer: 'main', key: 'pl' });
  await until(async () => (await shown(pageA)) === 'a.svg', { timeout: 3000, what: 'the previous-step command' });

  // A second window opened now lands on the same item, and both wrap from the last item to the first.
  const created = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?${encodeURIComponent(rendererUrl)}`, { method: 'PUT' })).json();
  const pageB = await cdp(created.webSocketDebuggerUrl);
  await until(async () => (await shown(pageB)) != null, { what: 'renderer B to show the playlist' });
  const sameItem = async () => {
    const [a, b] = [await shown(pageA), await shown(pageB)];
    return a === b ? a : null;
  };
  assert.ok(await until(sameItem, { timeout: 2000, what: 'both windows on the same item' }));
  await until(async () => (await shown(pageA)) === 'c.svg', { timeout: 6000, what: 'the list to reach its last item' });
  await until(async () => (await shown(pageA)) === 'a.svg', { timeout: 4000, what: 'the loop back to the first item' });
  assert.equal(await until(sameItem, { timeout: 1000, what: 'both windows after the wrap' }), 'a.svg');

  // Stop: the stage leaves, then the frames go.
  await bus.kv.put('ograf/main/pl/playing', false);
  await until(async () => (await pageA.eval(`document.querySelector('.layer[data-source="pl"] .inner > *')?.shadowRoot?.querySelectorAll('.pl-frame').length ?? -1`)) === 0, { timeout: 4000, what: 'the frames to clear after stop' });

  // A video plays straight through on the shared clock: no corrective seeks once it runs (a seek restarts the
  // decoder: a visible stutter), at the point the timeline gives every window.
  if (hasClip) {
    await bus.kv.put('ograf/main/vid/graphic', 'playlist');
    await until(() => bus.kv.fetch('ograf/main/vid/state').catch(() => null), { what: 'the video source' });
    await bus.kv.put('ograf/main/vid/layer', 2);
    await bus.kv.put('ograf/main/vid/data/playlist', vidUrl);
    await bus.kv.put('ograf/main/vid/data/loop', false); // no wrap inside the measured span
    await bus.kv.put('ograf/main/vid/playing', true);
    const video = (page) =>
      page.eval(`(() => {
        const g = document.querySelector('.layer[data-source="vid"] .inner > *');
        const v = g?.shadowRoot?.querySelector('.pl-frame:not(.pl-pending) video');
        if (!v) return null;
        if (!v.__seeks) { v.__seeks = { n: 0 }; v.addEventListener('seeking', () => v.__seeks.n++); }
        return { t: v.currentTime, paused: v.paused, seeks: v.__seeks.n, want: (g.clock() - g.shown.start) / 1000 };
      })()`);
    // Window B is the visible tab (Chrome does not load media in a background tab, which A now is).
    await until(async () => (await video(pageB))?.t > 1, { timeout: 8000, what: 'the video playing' });
    const before = await video(pageB);
    await wait(3000);
    const now = await video(pageB);
    assert.equal(now.paused, false, 'still playing');
    assert.equal(now.seeks - before.seeks, 0, 'no seeks while it runs');
    assert.ok(now.t - before.t > 2.6, `it advanced in real time (${before.t.toFixed(2)} → ${now.t.toFixed(2)} s)`);
    assert.ok(Math.abs(now.t - now.want) < 0.2, `on the shared clock (video ${now.t.toFixed(2)} s, timeline ${now.want.toFixed(2)} s)`);
  } else t.diagnostic('ffmpeg not found: the video part was skipped');

  // A rundown file: its timed cue goes on to the one that holds, with that cue's own transition; NEXT wraps (Loop).
  await bus.kv.put('ograf/main/rd/graphic', 'playlist');
  await until(() => bus.kv.fetch('ograf/main/rd/state').catch(() => null), { what: 'the rundown source' });
  await bus.kv.put('ograf/main/rd/layer', 3);
  await bus.kv.put('ograf/main/rd/data/playlist', rundownUrl);
  await bus.kv.put('ograf/main/rd/playing', true);
  const rdShown = (page) =>
    page.eval(`(() => { const g = document.querySelector('.layer[data-source="rd"] .inner > *'); const f = [...(g?.shadowRoot?.querySelectorAll('.pl-frame:not(.pl-pending)') ?? [])].at(-1); return f ? { src: f.querySelector('img')?.getAttribute('src')?.split('/').pop(), anim: f.getAnimations().map((a) => a.effect.getKeyframes().map((k) => k.transform ?? k.opacity).join('>')).join() } : null; })()`);
  await until(async () => (await rdShown(pageB))?.src === 'a.svg', { what: 'the first cue' });
  await until(async () => (await rdShown(pageB))?.src === 'b.svg', { timeout: 3000, what: 'the timed cue going on at its end' });
  assert.match((await rdShown(pageB)).anim, /translateX\(100%\)>none/, 'the cue comes in with its own transition (slide)');
  await wait(2500);
  assert.equal((await rdShown(pageB))?.src, 'b.svg', 'a cue that waits for GO holds');
  await bus.request('command/ograf/nextStep', { renderer: 'main', key: 'rd' });
  await until(async () => (await rdShown(pageB))?.src === 'a.svg', { timeout: 3000, what: 'NEXT wrapping to the first cue (the rundown loops)' });
  assert.deepEqual([...pageA.errors, ...pageB.errors], [], 'no page errors');
  pageA.close();
  pageB.close();
});
