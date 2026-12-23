import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '../../../public/bus-client.js';
import { cdp, freePort, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { writeState } from '../../../test/helpers/state.mjs';
import { readRundown, split } from '../../rundown/store.js';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
// This checkout's translations (not in git), read only: the backend never writes them.
const BIBLE = path.join(ROOT, 'files', 'bible');
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));
const CHROME =
  process.env.CHROME_BIN ??
  (fs.existsSync('/Applications/Brave Browser.app/Contents/MacOS/Brave Browser')
    ? '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
    : fs.existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : null);
const SHOTS = null;



async function startHub({ seed } = {}) {
  if (!fs.existsSync(BIN)) throw new Error(`${BIN} not found; run cargo dist`);
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-bible-'));
  if (seed) {
    await writeState(home, seed);
  }
  if (fs.existsSync(BIBLE)) {
    await fsp.mkdir(path.join(home, 'files'), { recursive: true });
    await fsp.symlink(BIBLE, path.join(home, 'files', 'bible'), 'junction');
  }
  const PORT = await freePort();
  let log = '';
  const hub = spawn(BIN, [], {
    env: {
      ...process.env,
      PORT: String(PORT),
      ZENOH_PORT: '0',
      ZENOH_WS_PORT: '0',
      ZENOH_REST_PORT: '0',
      ZENOH_SCOUTING: '0',
      STUDIO_MDNS: '0',
      STUDIO_ROOT: ROOT,
      STUDIO_HOME: home,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hub.stdout.on('data', (d) => (log += String(d)));
  hub.stderr.on('data', (d) => (log += String(d)));
  try {
    await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/info`)).ok, { timeout: 15_000, what: 'hub HTTP' });
  } catch (err) {
    hub.kill('SIGINT'); // its backends would outlive a killed agent
    await Promise.race([once(hub, 'exit'), wait(10_000)]);
    if (hub.exitCode == null) hub.kill('SIGKILL');
    await fsp.rm(home, { recursive: true, force: true });
    throw new Error(`${err.message}\n${log}`);
  }
  return {
    home,
    port: PORT,
    logs: () => log,
    async stop() {
      if (hub.exitCode == null) {
        hub.kill('SIGINT');
        await Promise.race([once(hub, 'exit'), wait(10_000)]);
        if (hub.exitCode == null) hub.kill('SIGKILL');
      }
      await fsp.rm(home, { recursive: true, force: true });
    },
  };
}


/** A minimal CDP session over the built-in WebSocket client: evaluate(), navigate(), console errors. */

const connect = (hub) => new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
const running = (bus, id) => until(async () => (await bus.kv.fetch(`ext/${id}/${bus.server.name}`))?.status === 'running', { timeout: 20_000, what: `${id} running` });

test('bible: the reference and translations are parameters, next/prev/blank/clear are commands', { timeout: 60_000, skip: !fs.existsSync(BIBLE) && 'no translations in files/bible' }, async (t) => {
  const hub = await startHub();
  const bus = connect(hub);
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await running(bus, 'bible');
  const live = () => bus.kv.fetch('bible/live');

  await bus.kv.put('bible/translation', 'kjv');
  await bus.kv.put('bible/ref', 'Jn 3,16-17');
  await until(async () => (await live())?.ref === 'John 3:16-17', { what: 'John 3:16-17 live' });
  assert.equal((await live()).verses.length, 2);

  // NEXT moves the reference (an own write of bible.ref) and keeps the blank state.
  await bus.request('bible/@command/blank', true);
  await until(async () => (await live())?.blank === true, { what: 'blanked' });
  await bus.request('bible/@command/next');
  await until(async () => (await live())?.ref === 'John 3:18-19', { what: 'the next range' });
  assert.equal((await live()).blank, true);
  assert.equal(await bus.kv.fetch('bible/ref'), 'jn 3,18-19');

  // A client write is a take: it unblanks.
  await bus.kv.put('bible/ref', 'jn 1,1');
  await until(async () => (await live())?.ref === 'John 1:1' && (await live()).blank === false, { what: 'John 1:1 unblanked' });

  // A parallel translation re-shows the live passage; an unknown one, or an unknown book, is refused (the reply).
  await bus.kv.put('bible/translation2', 'seb');
  await until(async () => (await live())?.verses2?.length === 1 && (await live()).t2 === 'seb', { what: 'the parallel translation' });
  await assert.rejects(bus.kv.put('bible/translation', 'nope'), (err) => err.code === 'invalid' && /unknown translation/.test(err.message));
  assert.equal(await bus.kv.fetch('bible/translation'), 'kjv', 'nothing was written');
  await assert.rejects(bus.kv.put('bible/ref', 'Nosuchbook 1,1'), (err) => err.code === 'invalid' && /no book matches/.test(err.message));

  // CLEAR writes an empty reference.
  await bus.request('bible/@command/clear');
  await until(async () => (await live())?.ref === '' && (await live()).verses.length === 0, { what: 'output cleared' });
  assert.equal(await bus.kv.fetch('bible/ref'), '');
});

test('panels: the Bible verses write parameters', { timeout: 90_000, skip: (!CHROME && 'no Chrome/Brave') || (!fs.existsSync(BIBLE) && 'no translations in files/bible') }, async (t) => {
  const hub = await startHub();
  const bus = connect(hub);
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
  const DEBUG_PORT = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + DEBUG_PORT, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--user-data-dir=' + profile, 'about:blank']);
  chrome.stderr.on('data', () => {});
  t.after(async () => {
    chrome.kill('SIGKILL');
    bus.close();
    await wait(200);
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
    await hub.stop();
  });
  await running(bus, 'bible');
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page target' });
  const page = await cdp(target.webSocketDebuggerUrl).init();
  const base = `http://127.0.0.1:${hub.port}`;

  // Bible: the panel follows the live passage; clicking a verse takes it (bible.ref).
  await bus.kv.put('bible/translation', 'kjv');
  await bus.kv.put('bible/ref', 'Jn 3,16');
  await until(async () => (await bus.kv.fetch('bible/live'))?.ref === 'John 3:16', { what: 'John 3:16 live' });
  await page.navigate(`${base}/panel.html?panel=bible/operator`);
  await until(() => page.eval(`!!document.querySelector('.scr-v[data-n="16"].live')`), { what: 'the live verse highlighted' });
  await page.eval(`document.querySelector('.scr-v[data-n="17"]').click()`);
  await until(async () => (await bus.kv.fetch('bible/ref')) === 'jn 3,17', { what: 'the clicked verse written to bible.ref' });
  await until(async () => (await bus.kv.fetch('bible/live'))?.ref === 'John 3:17', { what: 'John 3:17 live' });
  // The panel-scoped keys reach the backend commands: → next verse, ← previous verse.
  await page.eval(`document.querySelector('.scr-v[data-n="17"]').focus()`);
  await page.key('ArrowRight', 'ArrowRight', 39);
  await until(async () => (await bus.kv.fetch('bible/live'))?.ref === 'John 3:18', { what: 'ArrowRight to the next verse' });
  await page.key('ArrowLeft', 'ArrowLeft', 37);
  await until(async () => (await bus.kv.fetch('bible/live'))?.ref === 'John 3:17', { what: 'ArrowLeft to the previous verse' });

  // A translation changed elsewhere is visible here too: the panel reads the parameter, not a local copy.
  await bus.kv.put('bible/translation', 'seb');
  const picks = () => page.eval(`[...document.querySelectorAll('.scr-pick')].map((b) => b.textContent.trim())`);
  await until(async () => (await picks())[0] === 'SEB', { what: 'the translation choice from KV' });

  // The heading names the passage: the live verse as the show moves, a selection made for later until it moves again.
  const heading = (text) => until(() => page.eval(`document.querySelector('.scr-h').textContent`).then((x) => x === text), { what: `the heading ${text}` }).catch(async (e) => assert.fail(`${e.message}: ${await page.eval(`document.querySelector('.scr-h').textContent`)}`));
  await heading('Ján 3,17');
  const altClick = (n, shiftKey) => page.eval(`document.querySelector('.scr-v[data-n="${n}"]').dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true, shiftKey: ${shiftKey} }))`);
  await altClick(20, false);
  await altClick(22, true);
  await heading('Ján 3,20-22');
  await bus.request('bible/@command/next');
  await heading('Ján 3,18');
  await bus.request('bible/@command/prev');
  await heading('Ján 3,17');

  // The header's choices show only the short value; their menus have the full names. The verse numbers take two digits.
  assert.deepEqual(await picks(), ['SEB', '—', '∞']);
  const widths = await page.eval(`[...document.querySelectorAll('.scr-pick')].map((b) => b.getBoundingClientRect().width)`);
  assert.ok(widths[0] <= 40 && widths[1] <= 26 && widths[2] <= 26, `the choices are narrow: ${widths}`);
  assert.ok((await page.eval(`document.querySelector('.scr-v .n').getBoundingClientRect().width`)) <= 18, 'the numbers are narrow');
  /** Pick from a choice's menu by the start of an item, or its first item (the page may be in any language). */
  const choose = async (i, text = '') => {
    await page.eval(`document.querySelectorAll('.scr-pick')[${i}].click()`);
    await until(() => page.eval(`!!document.querySelector('.picker:popover-open')`), { what: 'the menu' });
    await page.shot(`bible-menu-${i}`);
    await page.eval(`[...document.querySelectorAll('.picker:popover-open .picker-item')].find((b) => b.textContent.trim().startsWith(${JSON.stringify(text)})).click()`);
  };
  await choose(2, '2');
  await until(async () => (await bus.kv.fetch('bible/per')) === 2, { what: 'two verses at a time' });
  await until(async () => (await picks())[2] === '2', { what: 'the number in the header' });
  await wait(450); // a just-dismissed trigger ignores clicks for 400 ms
  await choose(2); // the whole passage
  await until(async () => (await bus.kv.fetch('bible/per')) === 0, { what: 'the whole passage again' });
  await choose(1, 'KJV');
  await until(async () => (await bus.kv.fetch('bible/translation2')) === 'kjv' && (await picks())[1] === 'KJV', { what: 'the parallel translation' });
  await page.shot('bible-panel');
  // The chapters are a row of finger-sized buttons, the book and chapter the heading under it; a chapter far along is in view.
  const head = await page.eval(`(() => { const r = (q) => document.querySelector(q).getBoundingClientRect(); const c = r('.scr-chaps .scr-chip'); return { w: c.width, h: c.height, chaps: r('.scr-chaps').bottom, heading: r('.scr-h').top }; })()`);
  assert.ok(head.w >= 32 && head.h >= 32 && head.heading >= head.chaps, JSON.stringify(head));
  const lookUp = (text) => page.eval(`(() => { const q = document.querySelector('.scr-q'); q.value = ${JSON.stringify(text)}; q.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await lookUp('Ž 119');
  const chapterInView = `(() => { const box = document.querySelector('.scr-chaps').getBoundingClientRect(); const a = document.querySelector('.scr-chaps .is-active'); const r = a?.getBoundingClientRect(); return a?.textContent === '119' && r.left >= box.left && r.right <= box.right; })()`;
  await until(() => page.eval(chapterInView), { what: 'chapter 119 in view' });
  await until(() => page.eval(`!!document.querySelector('.scr-v[data-n="176"]')`), { what: 'the verses of the psalm' });
  assert.equal(await page.eval(`document.querySelectorAll('.scr-v.up').length`), 0, 'the next verse is marked only in the live chapter');
  await page.shot('bible-psalm');
  // The row has no scrollbar: the wheel moves it across.
  const row = await page.eval(`(() => { const c = document.querySelector('.scr-chaps'); const r = c.getBoundingClientRect(); return { bar: c.offsetHeight - c.clientHeight, style: getComputedStyle(c).scrollbarWidth, left: c.scrollLeft, x: r.left + 200, y: r.top + 10 }; })()`);
  assert.deepEqual([row.bar, row.style], [0, 'none']);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: row.x, y: row.y, deltaX: 0, deltaY: -300 });
  await until(async () => (await page.eval(`document.querySelector('.scr-chaps').scrollLeft`)) < row.left - 100, { what: 'the wheel across the chapters' });
  // Words have a field of their own: it lists the verses found, and the chapter comes back with the reference field.
  const listed = () => page.eval(`({ hits: document.querySelectorAll('.scr-hit').length, verses: document.querySelectorAll('.scr-v').length, chapters: document.querySelector('.scr-chaps')?.checkVisibility() ?? false, ref: document.querySelector('.scr-q').value })`);
  const typeWords = (text) => page.eval(`(() => { const w = document.querySelector('.scr-words'); w.focus(); w.value = ${JSON.stringify(text)}; w.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await typeWords('miloval svet');
  await until(async () => (await listed()).hits > 0, { what: 'the verses with these words' });
  await page.shot('bible-words');
  assert.deepEqual({ ...(await listed()), hits: 0 }, { hits: 0, verses: 0, chapters: false, ref: 'Ž 119' }, 'the reference stays typed');
  await page.eval(`document.querySelector('.scr-q').focus()`);
  await until(async () => (await listed()).verses === 176, { what: 'the chapter with the reference field' });
  await page.eval(`document.querySelector('.scr-words').focus()`);
  await until(async () => (await listed()).hits > 0, { what: 'the found verses with the words field' });
  await typeWords('');
  await until(async () => (await listed()).verses === 176, { what: 'the chapter once the words are emptied' });
  await lookUp('Jn 3');
  await until(() => page.eval(`!!document.querySelector('.scr-v[data-n="17"].live')`), { what: 'the live chapter again' });
  await choose(0, 'SEB'); // the menus of different choices do not wait for each other
  await wait(450);
  await choose(1); // none
  await until(async () => !(await bus.kv.fetch('bible/translation2')) && (await picks())[1] === '—', { what: 'no parallel translation' });

  // Preparing scripture: typed references become verse cues without going live — with no Rundown panel open (the
  // rundown backend adds them) — and so does a selection made with Alt+click next to a Rundown panel; the page
  // size is the bible.per parameter.
  const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `t-${id}`, panel }], activePanel: `t-${id}` });
  await bus.kv.put('layout/prep', { id: 'prep', name: 'Prep', order: 9, tree: pane('p1', 'bible/operator') });
  await bus.kv.put('rundown/list/prep', { name: 'Prep' });
  await bus.kv.put('rundown/active', 'prep');
  await running(bus, 'rundown');
  await page.navigate(`${base}/prep`);
  await until(() => page.eval(`!!document.querySelector('.scr-v[data-n="17"]') && !document.querySelector('.rd-panel')`), { what: 'the Bible panel alone' });
  const liveBefore = await bus.kv.fetch('bible/ref');
  const shiftEnter = `(() => { const i = document.querySelector('.scr-q'); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true })); })()`;
  await page.eval(`(() => { const i = document.querySelector('.scr-q'); i.value = 'Jn 3,16-18; 1 Kor 13; Nosuchbook 1'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await page.eval(shiftEnter);
  const values = async () => ((await readRundown(bus.kv, 'prep'))?.items ?? []).map((c) => c.actions?.[0]?.value);
  await until(async () => (await values()).length === 2, { what: 'two verse cues from the typed references' });
  const [first, second] = await values();
  assert.equal(first, 'jn 3,16-18');
  assert.match(second, /^\S+ 13,1-13$/, 'a chapter alone is the whole chapter');
  assert.equal(await page.eval(`document.querySelector('.scr-q').value`), 'Jn 3,16-18; 1 Kor 13; Nosuchbook 1', 'a reference that was not found stays typed');
  await bus.kv.put('layout/prep', { id: 'prep', name: 'Prep', order: 9, tree: { type: 'split', id: 's1', direction: 'horizontal', ratio: 0.5, a: pane('p1', 'bible/operator'), b: pane('p2', 'rundown/rundown') } });
  await page.navigate(`${base}/prep`);
  await until(() => page.eval(`!!document.querySelector('.scr-v[data-n="20"]') && !!document.querySelector('.rd-panel')`), { what: 'the Bible panel next to the Rundown' });
  await page.eval(`(() => { const v = document.querySelector('.scr-v[data-n="20"]'); v.dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true })); })()`);
  await until(() => page.eval(`document.querySelector('.scr-v[data-n="20"]').classList.contains('sel')`), { what: 'Alt+click selects' });
  await page.eval(`(() => { const i = document.querySelector('.scr-q'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await page.eval(shiftEnter);
  await until(async () => (await values()).at(-1) === 'jn 3,20', { what: 'the selection as a cue' });
  assert.equal(await bus.kv.fetch('bible/ref'), liveBefore, 'nothing went live while preparing');
  await page.eval(`document.querySelectorAll('.scr-pick')[2].click()`);
  await until(() => page.eval(`!!document.querySelector('.picker:popover-open')`), { what: 'the menu of verses at a time' });
  await page.eval(`[...document.querySelectorAll('.picker:popover-open .picker-item')].find((b) => b.textContent.trim() === '2').click()`);
  await until(async () => (await bus.kv.fetch('bible/per')) === 2, { what: 'verses at a time' });

  // Media: a panel-scoped key reaches the backend with the panel's channel as the argument (ctx.commands.context).
  await running(bus, 'media');
  await bus.kv.put('media/program/file', '/files/ograf/media/clip.webm');
  await until(async () => (await bus.kv.fetch('media/program/live'))?.file === '/files/ograf/media/clip.webm', { what: 'the media clip on air' });
  await page.navigate(`${base}/panel.html?panel=media/media`);
  await until(() => page.eval(`!!document.querySelector('.md-play')`), { what: 'the media transport' });
  await page.eval(`document.querySelector('.md-play').focus()`);
  await page.key('k', 'KeyK', 75);
  await until(async () => (await bus.kv.fetch('media/program/live'))?.paused === true, { what: 'the media playPause command' });

  assert.deepEqual(page.errors(), []);
  page.close();
});

test('stages: the live record blanks and shows both outputs', { timeout: 90_000, skip: (!CHROME && 'no Chrome/Brave') || (!fs.existsSync(BIBLE) && 'no translations in files/bible') }, async (t) => {
  const hub = await startHub({
    seed: {
      'lyrics/live': { index: 1, text: 'Amazing grace', name: 'Verse 1', count: 1, blank: false, visible: true },
      'bible/live': {
        t: 'kjv',
        book: 'John',
        chapter: 3,
        verse: 16,
        vcount: 1,
        ref: 'John 3:16',
        verses: [{ n: 16, text: 'For God so loved the world' }],
        text: 'For God so loved the world',
        blank: false,
        visible: true,
      },
    },
  });
  const bus = connect(hub);
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
  const DEBUG_PORT = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + DEBUG_PORT, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--user-data-dir=' + profile, 'about:blank']);
  chrome.stderr.on('data', () => {});
  t.after(async () => {
    chrome.kill('SIGKILL');
    bus.close();
    await wait(200);
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
    await hub.stop();
  });
  await running(bus, 'lyrics');
  await running(bus, 'bible');
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page target' });
  const page = await cdp(target.webSocketDebuggerUrl).init();
  const base = `http://127.0.0.1:${hub.port}`;

  // The stage renders `visible` from the live record: blanking clears it, unblanking brings it back.
  await page.navigate(`${base}/n/lyrics/output.html`);
  await until(() => page.eval(`document.querySelector('.lyr-stage-text')?.textContent === 'Amazing grace'`), { what: 'the lyrics text' });
  await bus.kv.put('lyrics/blank', true);
  await until(() => page.eval(`!document.querySelector('.lyr-stage-text')?.textContent`), { what: 'the blanked lyrics' });
  await bus.kv.put('lyrics/blank', false);
  await until(() => page.eval(`document.querySelector('.lyr-stage-text')?.textContent === 'Amazing grace'`), { what: 'the lyrics back on air' });

  await page.navigate(`${base}/n/bible/output.html`);
  await until(() => page.eval(`document.querySelector('.scr-ref')?.textContent.includes('John 3:16')`), { what: 'the Bible reference' });
  await bus.kv.put('bible/blank', true);
  await until(() => page.eval(`!document.querySelector('.scr-ref')`), { what: 'the blanked Bible output' });
  await bus.kv.put('bible/blank', false);
  await until(() => page.eval(`document.querySelector('.scr-ref')?.textContent.includes('John 3:16')`), { what: 'the Bible back on air' });

  assert.deepEqual(page.errors(), []);
  page.close();
});

test('bible: a passage pages bible.per verses at a time, and NEXT after its last page goes on in the Rundown', { timeout: 60_000, skip: !fs.existsSync(BIBLE) && 'no translations in files/bible' }, async (t) => {
  const hub = await startHub({
    seed: {
      ...Object.fromEntries(split({
        id: 'show',
        name: 'Show',
        items: [
          { id: 'reading', actions: [{ address: 'bible/ref', value: 'jn 3,16-20' }] },
          { id: 'light', actions: [{ op: 'put', key: 'probe/@fire/light', value: 1 }] },
          { id: 'after', actions: [{ address: 'bible/ref', value: 'jn 1,1' }] },
        ],
      })),
      'rundown/active': 'show',
      'bible/translation': 'kjv',
      'bible/per': 2,
    },
  });
  const bus = connect(hub);
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await running(bus, 'bible');
  await running(bus, 'rundown');
  const live = () => bus.kv.fetch('bible/live');
  const at = async (ref, page, pages) => {
    const l = await live();
    return l?.ref === ref && l.page === page && l.pages === pages;
  };

  // The show takes the passage: its first two verses, page 1 of 3.
  await bus.request('rundown/@command/go');
  await until(() => at('John 3:16-17', 1, 3), { what: 'the first page of the reading' });
  await bus.request('bible/@command/next');
  await until(() => at('John 3:18-19', 2, 3), { what: 'the second page' });
  await bus.request('bible/@command/prev');
  await until(() => at('John 3:16-17', 1, 3), { what: 'PREV inside the passage' });
  await bus.request('bible/@command/next');
  await bus.request('bible/@command/next');
  await until(() => at('John 3:20', 3, 3), { what: 'the last page (one verse)' });
  // After the last page NEXT is the Rundown's next cue, also when another cue was fired while the reading runs.
  await bus.kv.put('rundown/cue', 'light');
  assert.equal((await bus.kv.fetch('rundown/live'))?.cue, 'light');
  await bus.request('bible/@command/next');
  await until(async () => (await bus.kv.fetch('rundown/live'))?.cue === 'after', { what: 'the show to go on' });
  await until(async () => (await live())?.ref === 'John 1:1', { what: 'the next cue on screen' });

  // A passage taken by hand (not the cue on air) pages on past its end, as before; the show stays.
  await bus.kv.put('bible/ref', 'jn 5,1-3');
  await until(() => at('John 5:1-2', 1, 2), { what: 'a hand-taken passage' });
  await bus.request('bible/@command/next');
  await until(() => at('John 5:3', 2, 2), { what: 'its last page' });
  await bus.request('bible/@command/next');
  await until(async () => (await live())?.ref === 'John 5:4' && (await live()).page === null, { what: 'NEXT past a hand-taken passage' });
  assert.equal((await bus.kv.fetch('rundown/live'))?.cue, 'after', 'the show did not move');

  // A different page size re-pages the passage on screen from the verse it shows.
  await bus.kv.put('bible/ref', 'jn 5,1-6');
  await until(() => at('John 5:1-2', 1, 3), { what: 'two at a time' });
  await bus.kv.put('bible/per', 3);
  await until(() => at('John 5:1-3', 1, 2), { what: 'three at a time' });
  await bus.kv.put('bible/per', 0);
  await until(() => at('John 5:1-6', 1, 1), { what: 'the whole passage' });
});
