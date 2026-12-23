import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '../../../public/bus-client.js';
import { BIN, CHROME, ROOT, cdp, freePort, startHub, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { parseJournal } from '../journal.js';

const EXTS = ['bible', 'lyrics', 'recorder', 'rundown'];
const SONG = 'Refrain here\nsecond line\n\nVerse two\nanother line\n';

// Only these backends run.
const seed = Object.fromEntries(fs.readdirSync(path.join(ROOT, 'ext')).filter((id) => !EXTS.includes(id)).map((id) => [`config/ext/${id}`, { enabled: false }]));

async function setup(home) {
  const write = async (rel, body) => {
    const file = path.join(home, 'files', rel);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, typeof body === 'string' ? body : JSON.stringify(body));
  };
  await write('lyrics/songs/Test.txt', SONG);
  await write('bible/tst/index.json', { name: 'Test', books: [{ id: 'Jn', abb: 'Jn', name: 'John', aliases: [] }] });
  await write('bible/tst/Jn.json', { 1: ['In the beginning', 'The same was'] });
}

test('journal hub: what is shown is recorded with nobody pressing record, across a hard stop, until it is switched off', { timeout: 90_000, skip: !fs.existsSync(BIN) && 'dist/studio-agent not built (cargo dist)' }, async (t) => {
  let hub = await startHub({ setup, seed });
  const { home } = hub;
  let bus = null;
  t.after(async () => {
    bus?.close();
    await hub.stop();
    await fsp.rm(home, { recursive: true, force: true });
  });
  const connect = async () => {
    bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
    for (const id of EXTS) await until(async () => (await bus.kv.fetch(`ext/${id}/${bus.server.name}`))?.status === 'running', { timeout: 20_000, what: `${id} running` });
  };
  await connect();
  const dir = path.join(home, 'files', 'recorder', 'journal');
  const entries = async () => (await Promise.all((await fsp.readdir(dir).catch(() => [])).sort().map((f) => fsp.readFile(path.join(dir, f), 'utf8')))).flatMap(parseJournal);
  const recorded = (what, fn) => until(async () => (await entries()).find(fn), { what, interval: 30 });

  // The song with every verse, each verse, the scripture and the blank, each at the moment its owner wrote it.
  await bus.kv.put('lyrics/song', 'Test.txt');
  const song = await recorded('the song', (e) => e.key === 'lyrics/current');
  assert.deepEqual(song.value.sections.map((s) => s.text), ['Refrain here\nsecond line', 'Verse two\nanother line']);
  await bus.kv.put('lyrics/index', 1);
  await bus.request('lyrics/@command/next');
  const verse = await recorded('the second verse', (e) => e.key === 'lyrics/live' && e.value.index === 2);
  assert.equal(verse.value.text, 'Verse two\nanother line');
  assert.ok(Math.abs(verse.time - verse.value.updated) < 50, `${verse.time - verse.value.updated} ms from the take`);
  assert.equal(verse.initial, undefined);
  await bus.kv.put('lyrics/blank', true);
  await recorded('the blank', (e) => e.key === 'lyrics/live' && e.value.blank);
  await bus.kv.put('bible/ref', 'Jn 1,1');
  await recorded('the scripture', (e) => e.key === 'bible/live' && e.value.text === 'In the beginning');

  // The recorder dies with no goodbye: its next run goes on without a repeated or a lost entry.
  const before = await entries();
  const { pid } = await bus.kv.fetch(`ext/recorder/${bus.server.name}`);
  assert.ok(pid > 0);
  process.kill(pid, 'SIGKILL');
  await until(async () => ((s) => s?.status === 'running' && s.pid !== pid)(await bus.kv.fetch(`ext/recorder/${bus.server.name}`)), { timeout: 20_000, what: 'the recorder again' });
  await until(async () => (await bus.kv.fetch('recorder/journalState'))?.count === before.length, { what: 'the journal open again' });
  assert.deepEqual(await entries(), before);
  await bus.kv.put('bible/ref', 'Jn 1,2');
  await recorded('a scripture after the restart', (e) => e.key === 'bible/live' && e.value.text === 'The same was');

  // Off is off, and stays off when the hub starts again.
  await bus.kv.put('recorder/journal', false);
  const atOff = await entries();
  await bus.kv.put('lyrics/index', 1);
  await wait(400);
  assert.deepEqual(await entries(), atOff);
  bus.close();
  await hub.stop({ keep: true });
  hub = await startHub({ home });
  await connect();
  assert.equal((await until(() => bus.kv.fetch('recorder/journalState'), { what: 'the journal state' })).recording, false);
  await bus.kv.put('lyrics/index', 2);
  await wait(400);
  assert.deepEqual(await entries(), atOff);

  // On again: the state it finds is marked, what follows is not.
  await bus.kv.put('recorder/journal', true);
  await recorded('the verse already there', (e) => e.key === 'lyrics/live' && e.initial && e.value.index === 2);

  // A replayed take is not what a person did.
  await bus.request('recorder/@command/start');
  await bus.kv.put('lyrics/index', 1);
  await until(async () => (await bus.request('recorder/@events', {})).events.some((e) => e.key === 'lyrics/index' && !e.initial), { what: 'the take' });
  await bus.request('recorder/@command/stop');
  await bus.kv.put('lyrics/index', 2);
  await bus.request('recorder/@command/play');
  await recorded('the replayed verse', (e) => e.key === 'lyrics/live' && e.playback && e.value.index === 1);
  await until(async () => (await bus.kv.fetch('recorder/state'))?.status === 'idle', { what: 'the end of playback' });

  await t.test('the panel switches it', { skip: !CHROME && 'no Chromium-based browser found (set CHROME_BIN)' }, async (t2) => {
    const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
    const port = await freePort();
    const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
    t2.after(async () => {
      chrome.kill('SIGKILL');
      await wait(200);
      await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
    });
    const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page target' });
    const page = await cdp(target.webSocketDebuggerUrl).init();
    await page.navigate(`http://127.0.0.1:${hub.port}/panel.html?panel=recorder/recorder`);
    const button = `[...document.querySelectorAll('button')].find((b) => ['Journal', 'Denník'].includes(b.textContent.trim()))`; // in the browser's language
    await until(() => page.eval(`/\\.jsonl/.test(${button}?.title) && ${button}.classList.contains('active')`), { what: 'the switch, on' });
    await page.shot('recorder-journal-on');
    await page.eval(`${button}.click()`);
    await until(async () => (await bus.kv.fetch('recorder/journalState'))?.recording === false, { what: 'the journal off' });
    await until(() => page.eval(`/OFF|VYPNUT/.test(${button}.title) && !${button}.classList.contains('active')`), { what: 'the switch, off' });
    await page.shot('recorder-journal-off');
    await page.eval(`${button}.click()`);
    await until(async () => (await bus.kv.fetch('recorder/journalState'))?.recording === true, { what: 'the journal on' });
    assert.deepEqual(page.errors(), []);
    page.close();
  });
});
