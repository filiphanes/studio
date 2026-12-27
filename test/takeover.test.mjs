/**
 * Two hubs of one show, and the first one goes (docs/MESH.md "Failure behaviour"): by a power cut, and by being stopped.
 * The second one leads, has the songs, and the open pages go there by themselves.
 *
 * A power cut is every process of the first machine frozen (SIGSTOP): its connections stay open and nothing answers,
 * which is all the others see of it.
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs test/takeover.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '../public/bus-client.js';
import { CHROME, cdp, freePort, startHub, until, wait } from './helpers/browser-harness.mjs';

const skip = !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : process.platform === 'win32' ? 'no SIGSTOP' : undefined;
const SONGS = { 'One.md': '# One\n\n## Verse 1\nfirst song\n', 'Two.md': '# Two\n\n## Verse 1\nsecond song\n' };

/** Hubs `a` (which leads, and has the songs) and `b` of one show, a client of each, and a browser. */
async function show(t, namespace) {
  const seed = { 'config/agent/a': { launch: ['lyrics'] }, 'config/agent/b': { launch: ['lyrics'] } };
  const env = { STUDIO_NAMESPACE: namespace, STUDIO_WATCH_MS: '0' };
  const startA = (more) => startHub({ ...more, seed: more.home ? {} : seed, env: { ...env, STUDIO_NAME: 'a', STUDIO_RANK: '10', ...more.env } });
  const a = await startA({
    setup: async (home) => {
      const dir = path.join(home, 'files', 'lyrics', 'songs');
      await fsp.mkdir(dir, { recursive: true });
      for (const [name, text] of Object.entries(SONGS)) await fsp.writeFile(path.join(dir, name), text);
      const old = new Date(Date.now() - 60_000);
      for (const name of Object.keys(SONGS)) await fsp.utimes(path.join(dir, name), old, old);
    },
  });
  t.after(() => a.stop());
  const endpoint = (await (await fetch(`http://127.0.0.1:${a.port}/api/info`)).json()).zenoh.port;
  const b = await startHub({ seed, env: { ...env, STUDIO_NAME: 'b', STUDIO_RANK: '20', ZENOH_CONNECT: `tcp/127.0.0.1:${endpoint}` } });
  t.after(() => b.stop());
  const busOf = async (hub) => {
    const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
    t.after(() => bus.close());
    await until(() => bus.status === 'online', { what: 'bus', timeout: 30_000 });
    return bus;
  };
  const [busA, busB] = await Promise.all([busOf(a), busOf(b)]);
  await until(async () => (await busB.kv.fetch('ext/lyrics/a').catch(() => null))?.status === 'running', { what: `A leads\n${a.logs()}`, timeout: 30_000 });
  await until(() => /standing by/.test(b.logs()), { what: `B stands by\n${b.logs()}`, timeout: 30_000 });
  await until(() => fs.existsSync(path.join(b.home, 'files', 'lyrics', 'songs', 'Two.md')), { what: `B has the songs\n${b.logs()}`, timeout: 30_000 });

  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-takeover-chrome-'));
  const port = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  t.after(async () => {
    chrome.kill('SIGKILL');
    await wait(200);
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
  });
  const json = (what, method = 'GET') => fetch(`http://127.0.0.1:${port}/json${what}`, { method }).then((r) => r.json());
  await until(() => json(''), { what: 'CDP' });
  const open = async (url) => {
    const page = await cdp((await json('/new?about:blank', 'PUT')).webSocketDebuggerUrl).init();
    t.after(() => page.close());
    await page.navigate(`http://127.0.0.1:${a.port}${url}`);
    return page;
  };
  const at = (page) => page.eval('location.href').catch(() => null);
  return { a, b, busA, busB, startA, open, at };
}

const verse = (bus) => bus.kv.fetch('lyrics/live').then((live) => live?.text ?? null, () => null);
const showing = (page) => page.eval('document.body.innerText.trim()').catch(() => null);

test('a power cut: the other hub leads, plays the next song and has the pages; the first one comes back to the show as it is', { timeout: 120_000, skip }, async (t) => {
  const { a, b, busA, busB, startA, open, at } = await show(t, 'takeover-power');
  await busA.kv.put('lyrics/song', 'One.md');
  await busA.kv.put('lyrics/index', 1);
  const output = await open('/n/lyrics/output.html?mode=lower');
  await until(async () => (await showing(output)) === 'first song', { what: 'the first song on the output' });
  await until(async () => (await verse(busB)) === 'first song', { what: "the first song in B's replica" });
  await wait(1000); // the page has asked for the show's other hubs

  // Every process of A: the hub, and its backends, which outlive it.
  const pids = [a.pid];
  const off = busA.alive('run/a/*/*', (key) => pids.push(Number(key.split('/').pop())));
  await off.ready;
  off();
  assert.ok(pids.length > 1, 'A runs a backend');
  const each = (signal) => pids.forEach((pid) => {
    try {
      process.kill(pid, signal);
    } catch {
      /* gone */
    }
  });
  t.after(() => each('SIGKILL'));
  const t0 = Date.now();
  const since = () => `${((Date.now() - t0) / 1000).toFixed(1)} s`;
  each('SIGSTOP');

  const led = until(async () => (await busB.kv.put('lyrics/song', 'Two.md').then(() => true, () => false)), { what: `B takes a request\n${b.logs()}`, timeout: 40_000, interval: 100 }).then(() => t.diagnostic(`control is back after ${since()}`));
  const moved = until(async () => (await at(output))?.endsWith(`:${b.port}/n/lyrics/output.html?mode=lower`), { what: 'the output page is on B', timeout: 40_000, interval: 100 }).then(() => t.diagnostic(`the output page is on the other hub after ${since()}`));
  await Promise.all([led, moved]);
  await busB.kv.put('lyrics/index', 1);
  await until(async () => (await showing(output)) === 'second song', { what: `the next song on the output: ${await showing(output)}`, timeout: 10_000 });

  // A's power is back: it starts with the state it had, takes part in the show as that is now, and leads again.
  each('SIGKILL');
  await wait(300);
  const seen = new Set();
  const offLive = busB.kv.watch('lyrics/live', (_key, live) => live && seen.add(live.text));
  const again = await startA({ home: a.home, env: { ZENOH_CONNECT: `tcp/127.0.0.1:${busB.server.zenoh.port}` } });
  t.after(() => again.stop());
  await until(() => /stepping down/.test(b.logs()), { what: `B steps down\n${b.logs()}\n--- A ---\n${again.logs()}`, timeout: 40_000 });
  await until(async () => (await busB.kv.put('lyrics/index', 1).then(() => true, () => false)), { what: 'A takes requests', timeout: 20_000, interval: 100 });
  await wait(1000);
  offLive();
  assert.deepEqual([...seen], ['second song'], 'the song on air never went back');
  assert.equal(await showing(output), 'second song');
});

test('a stopped hub: a page goes to the other one with what the browser keeps; a restart keeps its pages', { timeout: 120_000, skip }, async (t) => {
  const { a, b, busB, startA, open, at } = await show(t, 'takeover-stop');
  const page = await open('/panel.html?panel=lyrics/operator');
  await until(() => page.eval(`!!document.querySelector('.panel-page main')?.children.length`), { what: 'the panel' });
  await page.eval(`localStorage.setItem('studio.name', 'Ann Ščúr'); localStorage.setItem('studio.lang', 'sk'); localStorage.setItem('other.app', 'x'); sessionStorage.setItem('studio.lyrics.draft:One.md', '{"text":"un & saved"}')`);
  await wait(1000);

  // A restart: the page stays, and is connected again.
  await a.stop({ keep: true });
  const again = await startA({ home: a.home, port: a.port, env: { ZENOH_CONNECT: `tcp/127.0.0.1:${busB.server.zenoh.port}` } });
  t.after(() => again.stop());
  await until(() => page.eval(`!document.body.classList.contains('bus-offline')`), { what: 'online again', timeout: 20_000 });
  assert.equal(await at(page), `http://127.0.0.1:${a.port}/panel.html?panel=lyrics%2Foperator`);
  await until(async () => (await busB.requestAll('hub/agent/*')).size === 2, { what: 'the hubs are linked again', timeout: 20_000 });
  await wait(1000);

  await again.stop();
  const t0 = Date.now();
  const href = await until(async () => ((await at(page)) ?? '').includes(`:${b.port}/`) && at(page), { what: 'the page is on B', timeout: 30_000, interval: 100 });
  t.diagnostic(`the page is on the other hub after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  await until(() => page.eval(`document.documentElement.lang === 'sk' && !document.body.classList.contains('bus-offline')`), { what: 'the page, online', timeout: 15_000 });
  assert.ok((await at(page)).endsWith('/panel.html?panel=lyrics%2Foperator'), `the address is clean: ${href}`);
  assert.deepEqual(await page.eval(`[localStorage.getItem('studio.name'), localStorage.getItem('other.app'), sessionStorage.getItem('studio.lyrics.draft:One.md')]`), ['Ann Ščúr', null, '{"text":"un & saved"}']);
});
