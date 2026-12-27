/**
 * The verse lists of Lyrics and the Bible scroll with the live verse (`followLive`, public/ui-kit.js): a step brings it
 * near the top, a scroll by hand pauses that, and taking a verse goes on.
 *
 *   node test/run.mjs test/follow-live.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '../public/bus-client.js';
import { CHROME, ROOT, cdp, freePort, startHub, until, wait } from './helpers/browser-harness.mjs';

const BIBLE = path.join(ROOT, 'files', 'bible'); // this checkout's translations (not in git), read only

test('the verse lists follow the live verse until the operator scrolls', { timeout: 120_000, skip: !CHROME && 'no Chromium found' }, async (t) => {
  const hub = await startHub({
    prefix: 'studio-follow-',
    async setup(home) {
      const songs = path.join(home, 'files', 'lyrics', 'songs', 'test');
      await fsp.mkdir(songs, { recursive: true });
      await fsp.writeFile(path.join(songs, 'long.txt'), Array.from({ length: 30 }, (_, i) => `Verse ${i + 1}\nsecond line\n`).join('\n'));
      if (fs.existsSync(BIBLE)) await fsp.symlink(BIBLE, path.join(home, 'files', 'bible'), 'junction');
    },
  });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
  const port = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  let page;
  t.after(async () => {
    page?.close();
    chrome.kill('SIGKILL');
    bus.close();
    await wait(200);
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
    await hub.stop();
  });
  for (const id of ['lyrics', 'bible']) await until(async () => (await bus.kv.fetch(`ext/${id}/${bus.server.name}`))?.status === 'running', { timeout: 20_000, what: `${id} running` });
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page target' });
  page = await cdp(target.webSocketDebuggerUrl, { width: 900, height: 420 }).init();

  const scrollTop = () => page.eval(`Math.round(document.querySelector('.sc-scroll').scrollTop)`);
  /** Until the row stands under the list's top with a little of the one before it (or as near as the list's end lets it). */
  const following = (row, what) =>
    until(
      () =>
        page.eval(`(() => {
          const s = document.querySelector('.sc-scroll'), r = document.querySelector('${row}');
          if (!r?.classList.contains('live')) return false;
          const at = r.getBoundingClientRect().top - s.getBoundingClientRect().top;
          const lead = Math.min(s.clientHeight * 0.18, 56);
          return s.scrollHeight > s.clientHeight * 2 && Math.abs(at - lead) < 2;
        })()`),
      { timeout: 5000, what },
    );
  const still = async () => {
    let last = -1;
    return until(async () => {
      const now = await scrollTop();
      const same = now === last;
      last = now;
      return same && { top: now };
    }, { interval: 100, what: 'the list to stand still' });
  };

  /** A turn of the wheel over the list, once a smooth scroll in progress has ended. */
  const wheel = async (deltaY) => {
    await still();
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 300, y: 250 });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 300, y: 250, deltaX: 0, deltaY });
  };

  /** What both lists do, with `take(n)` from elsewhere and `row(n)` in this panel. */
  async function check(name, take, row) {
    await take(8);
    await following(row(8), `${name}: verse 8`);
    await take(15);
    await following(row(15), `${name}: verse 15`);

    await wheel(-5000); // to the top, by hand
    await until(async () => (await scrollTop()) === 0, { what: `${name}: the scroll by hand` });
    await still();
    await take(16);
    await until(() => page.eval(`document.querySelector('${row(16)}').classList.contains('live')`), { what: `${name}: verse 16 live` });
    await wait(500);
    assert.equal(await scrollTop(), 0, `${name}: the list stays where the operator reads`);

    await page.eval(`document.querySelector('${row(12)}').click()`);
    await following(row(12), `${name}: the clicked verse`);

    await take(1);
    await until(async () => (await scrollTop()) < 60, { what: `${name}: verse 1` });
    await wheel(-5000);
    await until(async () => (await scrollTop()) === 0, { what: `${name}: the very top` });
    await still();
    await wheel(-300); // nothing left to scroll: not a pause
    await wait(200);
    await take(9);
    await following(row(9), `${name}: verse 9 after a wheel at the end of the list`);
  }

  await bus.kv.put('lyrics/song', 'test/long.txt');
  await until(async () => (await bus.kv.fetch('lyrics/current'))?.sections?.length === 30, { what: 'the song' });
  await page.navigate(`http://127.0.0.1:${hub.port}/panel.html?panel=lyrics/operator`);
  await until(() => page.eval(`document.querySelectorAll('.lyr-v .txt').length === 30`), { what: 'the lyrics panel' });
  await check('lyrics', (n) => bus.kv.put('lyrics/index', n), (n) => `.lyr-v[data-index="${n}"]`);

  if (!fs.existsSync(BIBLE)) return console.log('(skipped the Bible: no translations in files/bible)');
  await bus.kv.put('bible/translation', 'kjv');
  await bus.kv.put('bible/ref', 'Jn 3,2');
  await page.navigate(`http://127.0.0.1:${hub.port}/panel.html?panel=bible/operator`);
  const verse = (n) => `.scr-v[data-n="${n}"]`;
  await until(() => page.eval(`document.querySelector('${verse(2)}')?.classList.contains('live')`), { timeout: 20_000, what: 'the Bible panel' });
  await check('bible', (n) => bus.kv.put('bible/ref', `Jn 3,${n}`), verse);

  // NEXT over the chapter's end: the next chapter from its top.
  await bus.kv.put('bible/ref', 'Jn 3,36');
  await until(() => page.eval(`document.querySelector('${verse(36)}').classList.contains('live')`), { what: 'the last verse' });
  await still();
  await bus.request('bible/@command/next');
  await until(() => page.eval(`document.querySelector('.scr-h').textContent === 'John 4,1' && document.querySelector('${verse(1)}')?.classList.contains('live')`), { what: 'John 4' });
  assert.equal((await still()).top, 0);

  // A typed reference is shown in the middle and stays there while another verse is on air.
  await page.eval(`(() => { const q = document.querySelector('.scr-q'); q.value = 'Jn 4,30'; q.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await until(() => page.eval(`document.querySelector('${verse(30)}').classList.contains('sel')`), { what: 'the typed verse' });
  const looked = (await still()).top;
  assert.ok(looked > 200, `scrolled to verse 30 (${looked})`);
  await bus.request('bible/@command/next');
  await until(() => page.eval(`document.querySelector('${verse(2)}').classList.contains('live')`), { what: 'verse 2 live' });
  await wait(500);
  assert.equal(await scrollTop(), looked);
  await page.eval(`document.querySelector('.scr-q').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  await following(verse(30), 'bible: the typed verse taken');
  assert.deepEqual(page.errors(), []);
});
