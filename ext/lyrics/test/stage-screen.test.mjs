/** The stage screen: the song from the verse on air, the next song once it is loaded, BLANK keeps the words. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '../../../public/bus-client.js';
import { CHROME, cdp, freePort, startHub, until, wait } from '../../../test/helpers/browser-harness.mjs';

test('stage screen', { timeout: 60_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined }, async (t) => {
  const hub = await startHub({
    env: { STUDIO_WATCH_MS: '0' },
    setup: async (home) => {
      const songs = path.join(home, 'files', 'lyrics', 'songs');
      await fsp.mkdir(songs, { recursive: true });
      await fsp.writeFile(path.join(songs, 'One.md'), '# One\n\n## Verse 1\nfirst\n\n## Chorus\nsecond\nline\n\n## Verse 2\nthird\n');
      await fsp.writeFile(path.join(songs, 'Two.txt'), 'other\n\nsong\n');
    },
  });
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-stage-chrome-'));
  const port = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  let page;
  t.after(async () => {
    page?.close();
    bus.close();
    chrome.kill('SIGKILL');
    await wait(200);
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(async () => (await bus.kv.fetch(`ext/lyrics/${bus.server.name}`).catch(() => null))?.status === 'running', { what: 'lyrics' });
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page target' });
  page = await cdp(target.webSocketDebuggerUrl, { width: 1280, height: 720 }).init();
  await page.navigate(`http://127.0.0.1:${hub.port}/n/lyrics/stage-screen.html`);

  // { verses: every verse's text, live: the white one, top: the one at the top edge, hidden: the audience sees none }
  const screen = () =>
    page.eval(`(() => {
      const all = [...document.querySelectorAll('.stg-verse, .stg-end')];
      const top = document.querySelector('.stg-song').getBoundingClientRect().top;
      return {
        verses: all.map((v) => v.textContent),
        live: all.filter((v) => v.classList.contains('live')).map((v) => v.textContent).join(),
        top: all.find((v) => v.getBoundingClientRect().top >= top - 2)?.textContent,
        hidden: !document.querySelector('.stg-hidden').hidden,
        clock: document.querySelector('.stg-clock').textContent,
      };
    })()`);
  const shows = (what, want) =>
    until(async () => Object.entries(want).every(([k, v]) => JSON.stringify(v) === JSON.stringify(cur[k])) || ((cur = await screen()), false), { timeout: 5000, what }).catch(() => assert.deepEqual({ ...cur, clock: undefined }, { ...cur, clock: undefined, ...want }, what));
  let cur = {};

  await bus.kv.put('lyrics/song', 'One.md');
  const verses = await bus.kv.fetch('lyrics/current').then((c) => c.sections.map((s) => s.name + s.text));
  const chorus = verses.findIndex((v) => v.includes('second'));
  assert.ok(chorus > 0, `sections: ${JSON.stringify(verses)}`);
  await shows('a loaded song before its first verse', { verses: [...verses, '□'], live: '', top: verses[0], hidden: false });
  await bus.kv.put('lyrics/index', chorus + 1);
  await shows('the verse on air, white and on top', { live: verses[chorus], top: verses[chorus] });
  await bus.kv.put('lyrics/blank', true);
  await shows('blanked for the audience, still here', { live: verses[chorus], hidden: true });
  await bus.kv.put('lyrics/song', 'Two.txt');
  await shows('the next song before its first verse', { verses: ['other', 'song', '□'], live: '', top: 'other', hidden: false });
  await bus.kv.put('lyrics/index', 1);
  await shows('the next song on air', { verses: ['other', 'song', '□'], live: 'other', top: 'other', hidden: false });
  assert.match((await screen()).clock, /^\d\d:\d\d$/);
  assert.deepEqual(page.errors(), []);
});
