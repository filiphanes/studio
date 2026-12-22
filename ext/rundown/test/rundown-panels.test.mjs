/**
 * Browser-level test of the Rundown panels, driven over CDP with headless Chromium (Brave counts: same
 * engine, same protocol). A real hub in a scratch home serves a seeded layout that mounts both panels;
 * a real bus client asserts what the DOM shows and what the GO button did to KV.
 *
 *   HUB_BIN=dist/studio-agent CHROME_BIN="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
 *     node --test ext/rundown/test/rundown-panels.test.mjs
 *
 * SHOTS=<dir> also saves PNG screenshots of every state the test drives through (plus a best-effort
 * OGraf Inspector shot on the standard /graphics layout — the schema-form extraction's visual parity),
 * for checking with a vision model or by eye.
 */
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
import { readRundown, split } from '../store.js';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));
const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
const CHROME =
  process.env.CHROME_BIN ??
  (fs.existsSync('/Applications/Brave Browser.app/Contents/MacOS/Brave Browser')
    ? '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
    : fs.existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : null);



/** A minimal CDP session over the built-in WebSocket client: evaluate(), navigate(), console errors. */

async function startHub({ seed }, attempt = 0) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-panels-'));
  await writeState(home, seed);
  await fsp.mkdir(path.join(home, 'files', 'ograf'), { recursive: true });
  await fsp.mkdir(path.join(home, 'files', 'lyrics', 'songs', 'test'), { recursive: true });
  await fsp.writeFile(path.join(home, 'files', 'lyrics', 'songs', 'test', 'one.txt'), 'Amazing grace\nhow sweet the sound');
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
    // a free-port probe is a TOCTOU: something else may take the port before the hub binds it — just retry
    if (attempt < 2) return startHub({ seed }, attempt + 1);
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

test(
  'rundown panels: mount, select in the list → edit in the Inspector, GO drives the engine',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    // The layout mounts both panels; the rundown itself is seeded through persistence like a real show.
    const tree = (a, b) => ({
      type: 'split',
      id: 's1',
      direction: 'horizontal',
      ratio: 0.55,
      a: { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: a }], activePanel: 't1' },
      b: { type: 'pane', id: 'p2', tabs: [{ id: 't2', panel: b }], activePanel: 't2' },
    });
    const hub = await startHub({
      seed: {
        'layout/rundown-test': { id: 'rundown-test', name: 'Rundown test', order: 9, tree: tree('rundown/rundown', 'shell/inspector') },
        ...Object.fromEntries(split({
          id: 'show',
          name: 'Show',
          items: [
            { id: 'cue-a', title: 'Opening graphic', actions: [{ address: '$bus.probe/browser', value: 'a' }] },
            {
              id: 'cue-b',
              title: 'First song',
              actions: [
                { address: 'lyrics/song', value: 'songs/test/one.txt' },
                { address: 'lyrics/index', value: 0 },
              ],
              continue: 'manual',
            },
            {
              id: 'cue-g',
              title: 'Breaking news',
              actions: [
                { address: 'ograf/main/breaking-news/graphic', value: 'breaking-news' },
                { address: 'ograf/main/breaking-news/data/label', value: 'ALERT' },
                { address: 'ograf/main/breaking-news/data/headline', value: 'Studio Hub takeover' },
                { address: 'ograf/main/breaking-news/data/loop', value: false },
                { address: 'ograf/main/breaking-news/data/accent', value: '#d0021b' },
                { address: 'ograf/main/breaking-news/data/placement', value: 'bottom' },
                { address: 'ograf/main/breaking-news/playing', value: true },
              ],
            },
            { id: 'cue-l', title: 'Walk-in loop', actions: [{ address: 'media/program/file', value: '/files/ograf/media/walk-in.mp4' }] },
            { id: 'cue-n', title: 'Sound check', actions: [] },
            {
              id: 'cue-d',
              title: 'Spare verse',
              enabled: false,
              actions: [
                { address: 'lyrics/song', value: 'songs/test/two.txt' },
                { address: 'lyrics/index', value: 0 },
              ],
            },
          ],
        })),
        'rundown/active': 'show',
      },
    });
    const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
    const request = (key, data, opts) => bus.request(key, data, opts);
    const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
    const DEBUG_PORT = await freePort();
    const chrome = spawn(CHROME, [
      '--headless=new',
      '--remote-debugging-port=' + DEBUG_PORT,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--user-data-dir=' + profile,
      'about:blank',
    ]);
    chrome.stderr.on('data', () => {});
    t.after(async () => {
      chrome.kill('SIGKILL');
      bus.close();
      await wait(200);
      await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
      await hub.stop();
    });

    await until(() => bus.status === 'online', { what: 'bus' });
    await until(async () => (await bus.kv.fetch(`ext/rundown/${bus.server.name}`).catch(() => null))?.status === 'running', { what: 'rundown engine' });
    await until(async () => (await bus.kv.fetch(`ext/lyrics/${bus.server.name}`).catch(() => null))?.status === 'running', { what: 'lyrics backend' });
    const lyricsErrors = [];
    bus.subscribe('event/lyrics/error', (e) => lyricsErrors.push(e));

    // Attach CDP to the browser's page target.
    const page = await until(
      async () => {
        const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
        return targets.find((x) => x.type === 'page');
      },
      { what: 'CDP page target' },
    );
    const page1 = await cdp(page.webSocketDebuggerUrl).init();
    // Pin English (the shell otherwise follows the browser locale — this machine is Slovak).
    await page1.navigate(`http://127.0.0.1:${hub.port}/`);
    await until(() => page1.eval(`document.readyState === 'complete'`), { what: 'the first page load' });
    await page1.eval(`localStorage.setItem('studio.lang', 'en')`);
    await page1.navigate(`http://127.0.0.1:${hub.port}/rundown-test`);

    // Both panels mount: the list shows the seeded cues, the Inspector waits for a selection.
    await until(() => page1.eval(`document.querySelectorAll('.rd-rows > .rd-cue').length === 6`), { what: 'the cue rows to render' });
    assert.deepEqual(
      await page1.eval(`[...document.querySelectorAll('.rd-rows .rd-cue .rd-t')].map((e) => e.textContent)`),
      ['Opening graphic', 'First song', 'Breaking news', 'Walk-in loop', 'Sound check', 'Spare verse'],
    );
    assert.equal(await page1.eval(`document.querySelector('.rd-go-hdr').title`), 'Next: Opening graphic (Space)');
    assert.equal(await page1.eval(`document.querySelectorAll('.rd-rows .rd-cue.off').length`), 1, 'the disabled cue is dimmed');
    // The row buttons are always visible (a touch station cannot hover), and the header carries no cue count.
    assert.equal(
      await page1.eval(`(() => { const a = document.querySelector('.rd-rows .rd-cue .rd-acts'); const s = getComputedStyle(a); return s.opacity === '1' && s.pointerEvents !== 'none' && a.querySelectorAll('.rd-act').length === 1; })()`),
      true,
      'the play button is visible without hover; the rest is the row context menu',
    );
    assert.equal(await page1.eval(`/\\d+ cues?/.test(document.querySelector('.pane-toolbar')?.textContent ?? '')`), false, 'no cue count in the header');
    // Adding a cue is a list action: the button is the last row, not a header control.
    assert.equal(await page1.eval(`document.querySelector('.rd-add')?.previousElementSibling?.className`), 'rd-rows');
    assert.equal(await page1.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].some((b) => b.title.includes('Add an empty cue'))`), false);
    // The Inspector's "select a cue" hint — with diagnostics on failure: the flake this catches
    // (seen twice under full-suite load) must name what the page actually showed.
    try {
      await until(
        () => page1.eval(`[...document.querySelectorAll('.sc-empty')].some((e) => e.textContent.includes('Nothing selected'))`),
        { timeout: 30_000, what: 'the Inspector hint' },
      );
    } catch (err) {
      const diag = await page1
        .eval(
          `JSON.stringify({
            hints: [...document.querySelectorAll('.sc-empty')].map((e) => e.textContent.trim().slice(0, 80)),
            rtErrors: [...document.querySelectorAll('.panel-rt-error .rt-msg')].map((e) => e.textContent.trim()),
            rows: document.querySelectorAll('.rd-rows > .rd-cue').length,
          })`,
        )
        .catch((e) => `eval failed: ${e.message}`);
      throw new Error(`${err.message}\npage: ${diag}\nconsole errors: ${JSON.stringify(page1.errors()).slice(0, 2000)}\nwarnings: ${JSON.stringify(page1.warnings().slice(0, 20))}`);
    }
    // The Add cue row appends at the end and selects the new cue for the Inspector. A new cue has no title;
    // the list derives its name from the content (an empty cue is "Cue").
    await page1.eval(`document.querySelector('.rd-add').click()`);
    await until(async () => (await readRundown(bus.kv, 'show'))?.items?.length === 7, { what: 'the Add cue row to append a cue' });
    await until(() => page1.eval(`document.querySelectorAll('.rd-rows .rd-cue').length === 7`), { what: 'the new cue row' });
    assert.equal((await readRundown(bus.kv, 'show')).items[6].title, undefined, 'a new cue has no title');
    // The new cue is a note until it gets actions, and its name opens for typing; Escape keeps the derived name.
    assert.equal(await page1.eval(`document.querySelectorAll('.rd-rows .rd-cue')[6]?.classList.contains('note')`), true, 'an empty cue is a note');
    await until(() => page1.eval(`document.activeElement?.matches('.rd-rows .rd-cue:nth-child(7) .rd-t input')`), { what: 'the new cue name open for typing' });
    await page1.eval(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    assert.equal(await page1.eval(`document.querySelectorAll('.rd-rows .rd-cue')[6]?.querySelector('.rd-t')?.textContent`), 'Cue', 'the empty cue shows its derived name');
    // Rows drag to reorder.
    assert.equal(await page1.eval(`document.querySelectorAll('.rd-rows .rd-cue')[6]?.draggable`), true, 'rows are draggable');
    // "Continue automatically" is a checked item in the row's ⋯ menu (the Inspector keeps only the wait).
    assert.equal(await page1.eval(`document.querySelectorAll('.rd-rows .rd-cue .rd-act.follow').length`), 0, 'no follow button in the row');
    const followItem = () =>
      `[...document.querySelectorAll('.picker:popover-open .picker-item')].find((b) => b.textContent.includes('Continue automatically'))`;
    const toggleFollow = async (on) => {
      // A re-render of the list (the KV echo of the cue added above) takes an open menu with its row: retry.
      await until(
        async () => {
          if (await page1.eval(`!!${followItem()}`)) return true;
          // The row's menu is its context menu (a real right-click here; a long press on touch): it stays open
          // after the button comes up.
          const at = await page1.eval(`document.querySelectorAll('.picker:popover-open').length ? null : (() => { const r = document.querySelectorAll('.rd-rows .rd-cue')[1].getBoundingClientRect(); return { x: r.left + 40, y: r.top + 8 }; })()`);
          if (at) await page1.click(at.x, at.y, 'right');
          return false;
        },
        { interval: 250, what: 'the follow item in the cue menu' },
      );
      assert.equal(await page1.eval(`${followItem()}.classList.contains('active')`), !on, 'the item shows the current state');
      await page1.eval(`${followItem()}.click()`);
    };
    await toggleFollow(true);
    // The context menu closes on Esc and on a press outside; a second right-click on the same row opens it again.
    {
      const open = () => page1.eval(`document.querySelectorAll('.picker:popover-open').length`);
      await until(async () => !(await open()), { what: 'the menu to close after its item ran' });
      const at = await page1.eval(`(() => { const r = document.querySelectorAll('.rd-rows .rd-cue')[2].getBoundingClientRect(); return { x: r.left + 40, y: r.top + 8 }; })()`);
      await page1.click(at.x, at.y, 'right');
      await until(async () => (await open()) === 1, { what: 'the context menu to stay open after the release' });
      await page1.eval(`document.querySelector('.picker:popover-open').dataset.first = '1'`);
      await new Promise((r) => setTimeout(r, 200)); // the menu slides in over the pointer's corner for 0.15s
      await page1.click(at.x, at.y, 'right');
      await until(() => page1.eval(`document.querySelectorAll('.picker:popover-open:not([data-first])').length === 1 && !document.querySelector('.picker[data-first]:popover-open')`), {
        what: 'a second right-click to reopen the menu',
      });
      // The focus stays on the row (no shortcut runs while the menu is open); the arrows step into the menu.
      await page1.key('ArrowDown');
      assert.equal(await page1.eval(`!!document.activeElement?.closest('.picker:popover-open')`), true, 'ArrowDown moves into the menu');
      await page1.key('Escape');
      await until(async () => !(await open()), { what: 'Esc to close the context menu' });
      await page1.click(at.x, at.y, 'right');
      await until(async () => (await open()) === 1, { what: 'the context menu again' });
      await page1.click(5, 5);
      await until(async () => !(await open()), { what: 'a press outside to close the context menu' });
    }
    await until(async () => (await readRundown(bus.kv, 'show'))?.items?.[1]?.continue === 'follow', { what: 'the follow toggle to write' });
    assert.equal(await page1.eval(`document.querySelectorAll('.rd-rows .rd-cue')[1].querySelector('.rd-follow')?.textContent`), '⟶', 'the row shows the auto-continue marker');
    // The Inspector shows "After this cue" as a segmented toggle, and the wait below it for a following cue.
    await page1.eval(`document.querySelectorAll('.rd-rows .rd-cue')[1].click()`);
    await until(() => page1.eval(`(() => { const i = document.querySelector('.sc-sec .sc-field input[type=number]'); return !!i && getComputedStyle(i.closest('.sc-field')).display !== 'none'; })()`), {
      what: 'the wait row of a following cue',
    });
    // The cue's own fields are its declared schema's form (only the id stays out), labels from the derived catalog keys.
    assert.deepEqual(
      await page1.eval(`[...document.querySelectorAll('.rd-cue-form .sf-fields > .sc-field:not([hidden]) > .sc-field-label b')].map((b) => b.textContent)`),
      ['Title', 'Enabled', 'Planned time', 'Duration', 'After this cue', 'Wait', 'Transition in'], // its length shows only for a transition that has one
      'the generated cue fields',
    );
    assert.deepEqual(
      await page1.eval(`[...document.querySelectorAll('.rd-cue-form .sf-fields > .sc-field .sf-seg-btn')].map((b) => b.textContent.trim())`),
      ['Wait for GO', 'Continue', 'At end'],
      'continue is a segmented toggle with its enum labels',
    );
    assert.equal(await page1.eval(`document.querySelector('.rd-cue-form .sf-fields > .sc-field input[type=checkbox]')?.checked`), true, 'a cue without "enabled" shows its default');
    await page1.shot('01a-follow-on');
    await toggleFollow(false);
    await until(async () => (await readRundown(bus.kv, 'show'))?.items?.[1]?.continue === 'manual', { what: 'the follow toggle off' });
    assert.equal(await page1.eval(`document.querySelectorAll('.rd-rows .rd-cue')[1].querySelector('.rd-follow')?.hidden`), true, 'the marker is hidden again');
    await page1.shot('01-rundown-mounted');

    // Cue items are contributions in the extensions' manifests ("contributes": { "rundown/cue": … }); the editors
    // below depend on them (a contributed parameter shows just its form), so wait until the page has them.
    const cueItems = `(async () => (await import('@studio/extensions')).contributions('rundown.cue').map((e) => e.extension + '.' + e.id))()`;
    await until(async () => {
      const ids = await page1.eval(cueItems);
      return ['lyrics.song', 'bible.verse', 'ograf.graphic', 'media.media'].every((id) => ids?.includes(id));
    }, { what: 'contributed cue items' });

    // Clicking a row selects it: the Inspector renders the structured editor for its flat actions.
    await page1.eval(`document.querySelector('.rd-rows .rd-cue').click()`);
    await until(() => page1.eval(`document.querySelectorAll('.rd-action-b').length`), { what: 'the action block to render' });
    assert.equal(await page1.eval(`document.querySelector('.rd-action-b').dataset.address`), 'probe/browser');
    assert.equal(await page1.eval(`[...document.querySelectorAll('.rd-action-b input')].every((i) => i.type === 'text')`), true, 'an address action edits its address and value as text');
    assert.equal(await page1.eval(`document.querySelector('.rd-action-b input.sc-input')?.value`), 'probe/browser', 'the raw editor has one Address field');
    assert.equal(await page1.eval(`document.querySelectorAll('.rd-action-b [type=radio]').length`), 0, 'no Bus/KV mode radios: the address decides what the action does');
    await page1.shot('01b-address-cue');

    // The second cue is a song: two parameter writes, each edited with the form the lyrics manifest declares.
    await page1.eval(`document.querySelectorAll('.rd-rows .rd-cue')[1].click()`);
    await until(() => page1.eval(`document.querySelector('.rd-action-b')?.dataset.address === 'lyrics/song'`), { what: 'the song cue editor' });
    assert.deepEqual(await page1.eval(`[...document.querySelectorAll('.rd-action-b')].map((e) => e.dataset.address)`), ['lyrics/song', 'lyrics/index']);
    assert.equal(await page1.eval(`document.querySelector('.rd-action-b input.sc-input')?.value`), 'songs/test/one.txt', 'the schema form renders the song path');
    assert.equal(await page1.eval(`document.querySelectorAll('.rd-action-b')[1].querySelector('input[type=number]')?.value`), '0', 'the verse is a number field');
    assert.deepEqual(
      await page1.eval(`[...document.querySelectorAll('.rd-action-b .sc-field-label b')].map((e) => e.textContent.trim())`),
      ['Song', 'Verse'],
    );
    // A lyric-line search must survive the shared autocomplete: async sources are already filtered by
    // the backend, so it must not re-rank them by title/path (the query is in the lyric snippet).
    await until(async () => {
      try {
        const r = await request('lyrics/@search', { q: 'grace' }, { timeout: 500 });
        return r?.results?.some((x) => x.path === 'test/one.txt');
      } catch {
        return false;
      }
    }, { what: 'the lyrics search index' });
    // Clearing the song makes the action incomplete; the echoed write must patch the warning in place instead
    // of rebuilding the card (which would take focus and the dropdown away from the input being typed in).
    await page1.eval(`(() => { const i = document.querySelector('.rd-action-b input.sc-input'); window.__songInput = i; i.focus(); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await wait(400);
    const focus = await page1.eval(`({ same: document.querySelector('.rd-action-b input.sc-input') === window.__songInput, active: document.activeElement?.outerHTML?.slice(0, 140) })`);
    assert.equal(focus.same && (await page1.eval(`document.activeElement === document.querySelector('.rd-action-b input.sc-input')`)), true, `the song input survives the incomplete cue echo: ${JSON.stringify(focus)}`);
    await page1.eval(`(() => { const i = document.querySelector('.rd-action-b input.sc-input'); i.focus(); i.value = 'grace'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(() => page1.eval(`[...document.querySelectorAll('.picker.ac .picker-item')].some((e) => e.textContent.includes('one'))`), { what: 'the lyric-line search result' });
    assert.equal(await page1.eval(`document.activeElement === document.querySelector('.rd-action-b input.sc-input')`), true, 'the song input keeps focus while its dropdown is open');
    assert.equal(await page1.eval(`document.querySelector('.picker.ac')?.matches(':popover-open') === true`), true, 'the song dropdown is open');
    await until(
      () => page1.eval(`(() => { const p = document.querySelector('.picker.ac'); const r = p.getBoundingClientRect(); return r.width > 0 && r.height > 0 && Number(getComputedStyle(p).opacity) > 0.9; })()`),
      { what: 'the visible song dropdown' },
    );
    await wait(500); // the debounced cue write and its KV echo must not take focus or close the dropdown
    assert.equal(await page1.eval(`document.activeElement === document.querySelector('.rd-action-b input.sc-input')`), true, 'the song input survives the cue echo');
    assert.equal(await page1.eval(`document.querySelector('.picker.ac')?.matches(':popover-open') === true`), true, 'the song dropdown survives the cue echo');
    // An edit is debounced and merged into the cue record by the shared form.
    await page1.eval(`(() => { const i = document.querySelector('.rd-action-b input.sc-input'); i.focus(); i.value = 'songs/test/two.txt'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await readRundown(bus.kv, 'show'))?.items?.[1]?.actions?.[0]?.value === 'songs/test/two.txt', { what: 'the cue value write' });
    await page1.eval(`document.activeElement?.blur()`);
    await page1.shot('02-song-cue');

    // Loading a song writes the read-only lyrics.current as the owner (through params), not as a client
    // write that the SDK would reject and put back.
    await bus.kv.put('lyrics/song', 'test/one.txt');
    await until(async () => (await bus.kv.fetch('lyrics/current'))?.path === 'test/one.txt', { what: 'the owner-written lyrics.current' });
    assert.deepEqual(lyricsErrors, [], 'loading a song reports no read-only rejection');

    // The third cue is a graphic: the graphic action, then one action per data field, each edited with the
    // graphic manifest's field schema (selects, colors, checkboxes).
    await page1.eval(`document.querySelectorAll('.rd-rows .rd-cue')[2].click()`);
    await until(() => page1.eval(`document.querySelector('.rd-action-b')?.dataset.address === 'ograf/main/breaking-news/graphic'`), { what: 'the graphic cue editor' });
    await until(() => page1.eval(`document.querySelectorAll('.rd-action-b .sc-input').length >= 4 && document.querySelectorAll('.rd-action-b .sf-color').length >= 1`), {
      timeout: 20_000,
      what: 'the schema form fields for the graphic',
    });
    assert.equal(await page1.eval(`[...document.querySelectorAll('.rd-action-b select')].length >= 1`), true, 'dropdowns render as selects');
    const formValues = await page1.eval(`[...document.querySelectorAll('.rd-action-b .sc-input')].map((i) => ({ tag: i.tagName, value: i.value, id: i.id }))`);
    assert.equal(
      formValues.some((i) => i.value === 'Studio Hub takeover'),
      true,
      `the seeded data reached the fields: ${JSON.stringify(formValues)}`,
    );
    // Layout invariant, checked numerically (a vision review twice read the tiny boolean checkbox as
    // "centered"): every control cell in the form starts at the same left indent, and a checkbox sits at the start
    // of its cell (the cell, like a text field's, carries its own small inset).
    const align = await page1.eval(
      `(() => {
        const scope = document.querySelector('.rd-cue-form .sf-rep');
        const box = scope?.querySelector('input[type=checkbox]');
        const text = [...(scope?.querySelectorAll('input') ?? [])].find((i) => i.value === 'ALERT');
        const left = (n) => (n ? Math.round(n.getBoundingClientRect().left) : null);
        return { box: left(box), boxCell: left(box?.closest('.sf-control')), textCell: left(text?.closest('.sf-control')),
                 inputs: scope ? [...scope.querySelectorAll('input')].map((i) => i.type) : [] };
      })()`,
    );
    assert.ok(align?.box != null && align?.boxCell != null && align?.textCell != null, `the boolean checkbox and the Label field both render in control cells (inputs: ${JSON.stringify(align?.inputs)})`);
    assert.ok(Math.abs(align.boxCell - align.textCell) <= 1, `form control cells share the left indent (checkbox cell=${align.boxCell}px, text cell=${align.textCell}px)`);
    assert.ok(align.box - align.boxCell >= 0 && align.box - align.boxCell <= 8, `the checkbox starts its cell (checkbox=${align.box}px, cell=${align.boxCell}px)`);
    await page1.shot('03-graphic-cue');

    // A graphic data field goes through the same debounced merge: edit the label and let the queue write
    // it into that field's action.
    await page1.eval(`(() => { const i = [...document.querySelectorAll('.rd-action-b input')].find((x) => x.value === 'ALERT'); i.focus(); i.value = 'BREAKING'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await readRundown(bus.kv, 'show'))?.items?.[2]?.actions?.find((action) => action.key === 'ograf/main/breaking-news/data/label')?.value === 'BREAKING', {
      what: 'the graphic data write',
    });
    await page1.eval(`document.activeElement?.blur()`);

    // Picking another graphic replaces the data fields with that graphic's schema defaults.
    await page1.eval(`(() => { const s = document.querySelector('.rd-action-b select'); s.value = 'title-card'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await until(async () => {
      const actions = (await readRundown(bus.kv, 'show'))?.items?.[2]?.actions ?? [];
      return actions.some((a) => a.key === 'ograf/main/breaking-news/graphic' && a.value === 'title-card') && actions.some((a) => a.key === 'ograf/main/breaking-news/data/title');
    }, { what: 'the new graphic data actions' });

    // The fourth cue takes a media file: the channel is in the address, the field is the Media schema's file.
    await page1.eval(`document.querySelectorAll('.rd-rows .rd-cue')[3].click()`);
    await until(() => page1.eval(`document.querySelector('.rd-action-b')?.dataset.address === 'media/program/file'`), { what: 'the media cue editor' });
    assert.equal(await page1.eval(`document.querySelector('.rd-action-b .sc-field-label b')?.textContent`), 'File');

    // The actions are the form's generic list: its own Add opens the registered cue items in menu order, with the
    // generic Address item last (no Add button in the header).
    await page1.eval(`document.querySelectorAll('.rd-rows .rd-cue')[4].click()`);
    await until(() => page1.eval(`!!document.querySelector('.rd-cue-form .sf-add') && !document.querySelector('.rd-cue-form .sf-rep-row')`), { what: 'the empty cue editor' });
    assert.equal(await page1.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].some((b) => /add/i.test(b.title))`), false, 'no Add in the header');
    const menuOpen = `document.querySelector('.picker:not(.ac)')?.matches(':popover-open') === true`;
    const addMenuLabels = async ({ timeout } = {}) => {
      await page1.eval(`document.querySelector('.rd-cue-form .sf-add').click()`);
      await until(() => page1.eval(menuOpen), { what: 'the Add menu', ...(timeout ? { timeout } : {}) });
      const labels = await page1.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].map((e) => e.textContent.trim())`);
      await page1.key('Escape');
      await until(async () => !(await page1.eval(menuOpen)), { what: 'the closed Add menu' });
      await new Promise((r) => setTimeout(r, 450)); // a just-dismissed trigger ignores clicks for 400 ms (ui-kit pickerDismissed)
      return labels;
    };
    // An empty title is allowed: the list derives the name from the cue's content.
    await page1.eval(`(() => { const i = document.querySelector('.rd-cue-form > .sf-form > .sf-fields > .sc-field input'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await readRundown(bus.kv, 'show'))?.items?.[4]?.title === '', { what: 'the emptied cue title' });
    assert.equal(await page1.eval(`document.querySelectorAll('.rd-rows .rd-cue')[4].querySelector('.rd-t').textContent`), 'Cue', 'an emptied title falls back to the derived name');
    // Other extensions may register more items; these keep their relative order and Address stays last.
    const addOpts = await addMenuLabels();
    const known = ['Song', 'Verse', 'Graphic'];
    assert.deepEqual(addOpts.filter((x) => known.includes(x)), known, `cue items in menu order (got ${JSON.stringify(addOpts)})`);
    assert.ok(addOpts.includes('Media'), 'the Media item is offered');
    assert.equal(addOpts.at(-1), 'Address');
    await page1.shot('03b-empty-cue');

    // Contributions follow the extension: disabling it takes its item out of the Add menu, enabling brings it back.
    // The form re-renders while the extension comes and goes: a click that lands mid-render is retried.
    const menuHas = async (title) => (await addMenuLabels({ timeout: 2000 }).catch(() => [])).includes(title);
    await bus.kv.put('config/ext/media', { enabled: false });
    await until(async () => !(await menuHas('Media')), { what: 'the Media item gone with its extension' });
    await bus.kv.put('config/ext/media', { enabled: true });
    await until(async () => await menuHas('Media'), { timeout: 15_000, what: 'the Media item back' });

    // The cue menu is the shared ui-kit picker: keyboard open focuses its first item, Esc closes it and
    // returns focus to the trigger, and the whole menu stays inside the viewport.
    await page1.eval(`(() => { const b = document.querySelector('.rd-cue-form .sf-add'); b.focus(); b.click(); })()`);
    await until(() => page1.eval(`document.querySelector('.picker:not(.ac)')?.matches(':popover-open') === true`), { what: 'the Add menu' });
    assert.equal(await page1.eval(`document.activeElement?.classList.contains('picker-item') === true`), true, 'the first item takes focus');
    assert.equal(
      await page1.eval(`(() => { const r = document.querySelector('.picker:not(.ac)').getBoundingClientRect(); return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; })()`),
      true,
      'the menu is placed inside the viewport',
    );
    assert.equal(await page1.eval(`document.activeElement?.classList.contains('picker-item') === true`), true, 'arrow keys move through the menu');
    await page1.key('Escape');
    await until(() => page1.eval(`document.querySelector('.picker:not(.ac)')?.matches(':popover-open') !== true`), { what: 'the closed Add menu' });
    assert.equal(await page1.eval(`document.activeElement?.classList.contains('sf-add') === true`), true, 'focus returns to the trigger');
    // Picking an item adds its actions to the cue (written, not just drawn); the row's remove takes it out again.
    await new Promise((r) => setTimeout(r, 450)); // a just-dismissed trigger ignores clicks for 400 ms
    await page1.eval(`document.querySelector('.rd-cue-form .sf-add').click()`);
    await until(() => page1.eval(menuOpen), { what: 'the Add menu' });
    await page1.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].find((e) => e.textContent.trim() === 'Address').click()`);
    await until(async () => (await readRundown(bus.kv, 'show'))?.items?.[4]?.actions?.length === 1, { what: 'the added action written' });
    await until(() => page1.eval(`document.querySelectorAll('.rd-cue-form .sf-rep-row').length === 1`), { what: 'the added action row after the echo' });
    await page1.eval(`document.querySelector('.rd-cue-form .sf-rep-row .sf-del').click()`);
    await until(async () => (await readRundown(bus.kv, 'show'))?.items?.[4]?.actions?.length === 0, { what: 'the removed action written' });

    // GO through the UI drives the engine: the playhead lands on the first cue, and the row shows on air.
    await page1.eval(`document.querySelector('.rd-go-hdr').click()`);
    await until(async () => (await bus.kv.fetch('rundown/live'))?.cue === 'cue-a', { what: 'GO to fire the first cue' });
    await until(() => page1.eval(`document.querySelector('.rd-rows .rd-cue.onair') != null`), { what: 'the on-air bar on the fired row' });
    assert.equal(await page1.eval(`document.querySelector('.rd-go-hdr').title`), 'Next: First song (Space)');
    assert.equal(await page1.eval(`document.querySelectorAll('.rd-rows .rd-cue.up').length`), 1, 'the next cue is marked up');
    await page1.shot('04-go-onair');

    // A row's ▶ fires that cue now: the panel writes the parameter rundown.cue and the engine takes it.
    await page1.eval(`document.querySelectorAll('.rd-rows .rd-cue')[3].querySelector('.rd-act.fire').click()`);
    await until(async () => (await bus.kv.fetch('rundown/live'))?.cue === 'cue-l', { what: 'the row fire to take the cue' });
    assert.equal(await bus.kv.fetch('rundown/cue'), 'cue-l');

    // A follow cue publishes its schedule on the hub clock: the on-air row carries the countdown sweep, offset
    // for a station that joins mid-wait (negative delay). Back cancels it everywhere; a tap on Reset does
    // nothing while a held press resets the playhead.
    await bus.kv.put('rundown/list/show/cues/cue-n', { continue: 'follow', postWait: 10000 }, { merge: true });
    await bus.kv.put('rundown/cue', 'cue-n');
    await until(
      async () => {
        const rec = await bus.kv.fetch('rundown/live');
        return rec?.cue === 'cue-n' && rec.followAt > 0 ? rec : null;
      },
      { what: 'the follow schedule to publish' },
    );
    const sweep = await until(
      () =>
        page1.eval(`(() => {
          const bar = document.querySelector('.rd-rows .rd-cue.onair .rd-progress:not([hidden])');
          if (!bar) return null;
          const timing = bar.getAnimations()[0]?.effect?.getTiming();
          return { duration: timing?.duration ?? 0, delay: timing?.delay ?? 0, aria: bar.getAttribute('aria-hidden'), text: bar.textContent };
        })()`),
      { what: 'the countdown sweep on the on-air row' },
    );
    assert.ok(sweep.duration > 0, `the sweep has a positive animation duration (${JSON.stringify(sweep)})`);
    assert.ok(sweep.delay < 0, `a station joining mid-wait offsets the sweep (${sweep.delay} ms)`);
    assert.equal(sweep.aria, 'true', 'the sweep is decorative for assistive tech');
    assert.equal(sweep.text, '', 'the sweep carries no text');
    await page1.shot('04b-follow-sweep');

    // The rundown's own settings (manage menu → Rundown settings…) open in the Inspector: Loop and the transition.
    await page1.eval(`document.querySelector('[title="Manage rundowns"]').click()`);
    await until(() => page1.eval(`(() => { const b = [...document.querySelectorAll('.picker:popover-open .picker-item')].find((x) => x.textContent.trim() === 'Rundown settings…'); return b ? (b.click(), true) : false; })()`), { what: 'the settings item' });
    await until(() => page1.eval(`!!document.querySelector('.rd-list-form input[type=checkbox]')`), { what: 'the list settings in the Inspector' });
    assert.deepEqual(
      await page1.eval(`[...document.querySelectorAll('.rd-list-form .sf-fields > .sc-field:not([hidden]) > .sc-field-label b')].map((b) => b.textContent)`),
      ['Name', 'Loop', 'Date', 'Transition', 'Transition length'],
      'name, loop and the default transition; the cues stay in the Rundown',
    );
    await page1.eval(`(() => { const c = document.querySelector('.rd-list-form input[type=checkbox]'); c.click(); })()`);
    await until(async () => (await readRundown(bus.kv, 'show'))?.loop === true, { what: 'Loop written' });
    assert.equal((await readRundown(bus.kv, 'show')).items.length, 7, 'the settings form leaves the cues alone');

    // A station that joins mid-wait mounts the same countdown already part-way through (negative delay).
    await wait(1200);
    await page1.navigate(`http://127.0.0.1:${hub.port}/panel.html?panel=rundown/rundown`);
    await until(() => page1.eval(`document.querySelectorAll('.rd-rows .rd-cue').length === 7`), { what: 'the remounted cue rows' });
    const midSweep = await until(
      () =>
        page1.eval(`(() => {
          const bar = document.querySelector('.rd-cue.onair .rd-progress:not([hidden])');
          const timing = bar?.getAnimations()[0]?.effect?.getTiming();
          return timing && timing.delay < -800 ? { duration: timing.duration, delay: timing.delay } : null;
        })()`),
      { what: 'the sweep offset on a station that joined mid-wait' },
    );
    assert.ok(midSweep.duration > 0, `the mid-wait sweep keeps its duration (${JSON.stringify(midSweep)})`);
    assert.ok(midSweep.delay >= -midSweep.duration, `the mid-wait sweep keeps its remaining time (${midSweep.delay} ms)`);

    // Back cancels the shared schedule: every station's sweep stops with it.
    await bus.request('rundown/@command/back');
    await until(
      async () => {
        const rec = await bus.kv.fetch('rundown/live');
        return rec?.cue === 'cue-l' && rec.followAt === 0 && rec.followDuration === 0;
      },
      { what: 'the cancelled follow schedule' },
    );
    await until(() => page1.eval(`document.querySelector('.rd-rows .rd-progress:not([hidden])') == null`), { what: 'the sweep to clear' });

    const resetBtn = `[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title.startsWith('Playhead to the top'))`;
    await until(() => page1.eval(`(() => { const b = ${resetBtn}; return !!b && !b.disabled; })()`), { what: 'the enabled Reset button' });
    const tap = await page1.eval(`(() => {
      const b = ${resetBtn};
      if (!b) return null;
      b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
      b.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }));
      return b.title;
    })()`);
    assert.ok(tap, 'the Reset header button exists');
    await wait(800);
    assert.equal((await bus.kv.fetch('rundown/live')).cue, 'cue-l', 'a tap on Reset does not reset the show');
    await page1.eval(`(() => { const b = ${resetBtn}; window.__resetBtn = b; b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 })); })()`);
    await wait(250);
    assert.equal((await bus.kv.fetch('rundown/live')).cue, 'cue-l', 'Reset fires only when the hold completes');
    await until(async () => (await bus.kv.fetch('rundown/live'))?.cue == null, { what: 'the held Reset to fire' });
    await page1.eval(`window.__resetBtn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }))`);
    const afterReset = await bus.kv.fetch('rundown/live');
    assert.equal(afterReset.cue, null);
    assert.equal(afterReset.index, -1);
    assert.equal(afterReset.followAt, 0);
    assert.equal(afterReset.followDuration, 0);

    // Drag & drop: a cue-item payload from another panel (the song library, the media library, the
    // OGraf Browser) is inserted where it lands; one dropped on the Add row appends.
    await page1.eval(`(() => {
      const drop = (target, payload) => {
        const dt = new DataTransfer();
        dt.setData('application/x-studio-cue', JSON.stringify(payload));
        const r = target.getBoundingClientRect();
        target.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true, clientY: r.top + 1 }));
      };
      drop(document.querySelector('.rd-rows .rd-cue'), { item: 'lyrics.song', value: 'songs/test/three.txt', title: 'Third song' });
      drop(document.querySelector('.rd-add'), { item: 'media.media', channel: 'aux', value: '/files/ograf/media/Intro.mp4' });
      drop(document.querySelector('.rd-add'), { item: 'ograf.graphic', channel: 'main', title: 'Lower third', actions: [
        { address: 'ograf/{channel}/cue/graphic', value: 'lower-third' },
        { address: 'ograf/{channel}/cue/playing', value: true },
        { address: 'ograf/{channel}/cue/data/name', value: 'Ada' },
      ] });
    })()`);
    await until(async () => (await readRundown(bus.kv, 'show'))?.items?.length === 10, { what: 'the dropped cues' });
    const dropped = (await readRundown(bus.kv, 'show')).items;
    assert.equal(dropped[0].title, 'Third song', 'a cue dropped on a row lands there');
    assert.deepEqual(dropped[0].actions, [{ op: 'set', key: 'lyrics/song', value: 'songs/test/three.txt' }, { op: 'set', key: 'lyrics/index', value: 0 }]);
    const mediaCue = dropped.find((x) => x.actions?.[0]?.key === 'media/aux/file');
    assert.deepEqual(mediaCue?.actions, [{ op: 'set', key: 'media/aux/file', value: '/files/ograf/media/Intro.mp4' }]);
    const lower = dropped.find((x) => x.title === 'Lower third');
    assert.deepEqual(lower?.actions, [
      { op: 'set', key: 'ograf/main/cue/graphic', value: 'lower-third' },
      { op: 'set', key: 'ograf/main/cue/playing', value: true },
      { op: 'set', key: 'ograf/main/cue/data/name', value: 'Ada' },
    ]);
    const rowNames = await page1.eval(`[...document.querySelectorAll('.rd-rows .rd-cue .rd-t')].map((e) => e.textContent)`);
    assert.deepEqual([rowNames[0], ...rowNames.slice(-2)], ['Third song', 'Intro.mp4', 'Lower third'], 'dropped cues are named by their content');

    // A move writes the moved cue's `order` alone (one key per cue): Alt+↓ on the first row puts it second, and
    // its neighbours' keys stay as they were. Delete removes the cue's key.
    const keyOf = (id) => `rundown/list/show/cues/${id}`;
    const [first, second] = dropped;
    const secondBefore = await bus.kv.fetchEntry(keyOf(second.id));
    await page1.eval(`(() => { const row = document.querySelector('.rd-rows .rd-cue'); row.focus(); row.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true })); })()`);
    await until(async () => (await readRundown(bus.kv, 'show'))?.items?.[1]?.id === first.id, { what: 'the moved cue in its new place' });
    const moved = (await readRundown(bus.kv, 'show')).items;
    assert.equal(moved[0].id, second.id);
    assert.ok(moved[1].order > moved[0].order && moved[1].order < moved[2].order, 'its order lies between its new neighbours');
    assert.deepEqual({ ...moved[1], order: undefined }, { ...first, order: undefined }, 'only its order changed');
    assert.equal((await bus.kv.fetchEntry(keyOf(second.id))).revision, secondBefore.revision, 'its neighbour was not written');
    // The row follows a frame after the stored order: Delete goes to the moved cue's row, not to the one it passes.
    await until(() => page1.eval(`document.querySelectorAll('.rd-rows .rd-cue .rd-t')[1]?.textContent === ${JSON.stringify(rowNames[0])}`), { what: 'the moved row in its new place' });
    await page1.eval(`(() => { const row = document.querySelectorAll('.rd-rows .rd-cue')[1]; row.focus(); row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch(keyOf(first.id))) === undefined, { what: 'the removed cue key' });
    assert.equal((await readRundown(bus.kv, 'show')).items.length, 9);

    // Two moves in one task: the second replaces the first one's animation before it is ready. That is no page
    // error (checked below), and the rows end in the stored order.
    const before = (await readRundown(bus.kv, 'show')).items.map((c) => c.id);
    const titles = `[...document.querySelectorAll('.rd-rows .rd-cue .rd-t')].map((e) => e.textContent)`;
    await until(async () => (await page1.eval(titles)).length === before.length, { what: 'the removed cue\'s row gone' });
    const titlesBefore = await page1.eval(titles);
    await page1.eval(`(() => { const row = document.querySelector('.rd-rows .rd-cue'); row.focus(); for (let i = 0; i < 2; i++) row.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true })); })()`);
    const twice = ([a, b, c, ...rest]) => [b, c, a, ...rest];
    await until(async () => JSON.stringify((await readRundown(bus.kv, 'show')).items.map((c) => c.id)) === JSON.stringify(twice(before)), { what: 'the cue moved twice' });
    await wait(500); // the animation ends
    assert.deepEqual(await page1.eval(titles), twice(titlesBefore), 'the rows follow the stored order');

    // A move and a Delete in one task: the cue that moved is the one removed, not the neighbour it passed.
    await page1.eval(`(() => { const row = document.querySelector('.rd-rows .rd-cue'); row.focus(); for (const init of [{ key: 'ArrowDown', altKey: true }, { key: 'Delete' }]) row.dispatchEvent(new KeyboardEvent('keydown', { ...init, bubbles: true })); })()`);
    const left = twice(before).slice(1);
    await until(async () => (await readRundown(bus.kv, 'show')).items.length === left.length, { what: 'the moved cue removed' });
    await wait(500);
    assert.deepEqual((await readRundown(bus.kv, 'show')).items.map((c) => c.id), left, 'only the moved cue is gone');
    assert.deepEqual(await page1.eval(titles), twice(titlesBefore).slice(1), 'and its row');

    // Zero console errors: hot panels must not throw.
    assert.deepEqual(page1.errors(), []);

    // The Lyrics panel's transport: PREV and NEXT share one chevron family (NEXT keeps its promoted label).
    await page1.navigate(`http://127.0.0.1:${hub.port}/panel.html?panel=lyrics/operator`);
    await until(() => page1.eval(`!!document.querySelector('.lyr-panel')`), { what: 'the Lyrics panel' });
    const arrows = await page1.eval(`(async () => {
      const { icon } = await import('/icons.js');
      const btns = [...document.querySelectorAll('.pane-toolbar .tb-btn')];
      const prev = btns.find((b) => /^Previous/.test(b.title));
      const next = btns.find((b) => b.querySelector('.tb-label')?.textContent === 'NEXT');
      return {
        prev: prev?.querySelector('svg')?.innerHTML ?? '',
        next: next?.querySelector('svg')?.innerHTML ?? '',
        left: icon('chevronLeft').innerHTML,
        right: icon('chevronRight').innerHTML,
      };
    })()`);
    assert.equal(arrows.prev, arrows.left, 'PREV uses the shared chevron-left icon');
    assert.equal(arrows.next, arrows.right, 'NEXT uses the shared chevron-right icon');
    assert.deepEqual(page1.errors(), []);

    // OGraf panels mount against the shared selection/renderer watch without a missing identifier.
    await page1.navigate(`http://127.0.0.1:${hub.port}/panel.html?panel=ograf/sources`);
    await until(() => page1.eval(`!!document.querySelector('.og-panel')`), { what: 'the OGraf Sources panel' });
    assert.deepEqual(page1.errors(), []);

    // Without the Popover API the autocomplete must still be a visible fixed list and keep input focus.
    assert.deepEqual(
      await page1.eval(`(async () => {
        const { autocomplete } = await import('/ui-kit.js');
        const input = document.createElement('input');
        document.body.append(input);
        const show = HTMLElement.prototype.showPopover;
        HTMLElement.prototype.showPopover = undefined;
        try {
          autocomplete(input, () => [{ value: 'one', label: 'One' }]);
          input.focus();
          input.value = 'o';
          input.dispatchEvent(new Event('input', { bubbles: true }));
          await new Promise((r) => setTimeout(r, 50));
          const list = document.querySelector('.picker.ac');
          const r = list.getBoundingClientRect();
          return { open: list.classList.contains('open'), visible: r.width > 0 && r.height > 0 && getComputedStyle(list).opacity !== '0', focus: document.activeElement === input };
        } finally {
          HTMLElement.prototype.showPopover = show;
          input.remove();
          document.querySelector('.picker.ac')?.remove();
        }
      })()`),
      { open: true, visible: true, focus: true },
    );

    // The show check: the cue in trouble is marked and named in the menu, choosing it selects the cue, and a cue
    // whose actions changed is no longer marked.
    await bus.kv.put('rundown/list/check', { name: 'Check' });
    await bus.kv.put('rundown/list/check/cues/empty', { order: 1, title: 'Empty', actions: [{ op: 'set', key: 'media/program/file', value: '' }] });
    await bus.kv.put('rundown/list/check/cues/bad', { order: 2, title: 'Loop', actions: [{ op: 'set', key: 'nobody/level', value: 1 }] });
    await bus.kv.put('rundown/active', 'check');
    await page1.navigate(`http://127.0.0.1:${hub.port}/rundown-test`);
    await until(() => page1.eval(`document.querySelectorAll('.rd-rows > .rd-cue').length === 2`), { what: 'the rows of the other rundown' });
    await page1.eval(`[...document.querySelectorAll('.tb-btn')].find((b) => b.title.startsWith('Check the show')).click()`);
    await until(() => page1.eval(`!!document.querySelector('.picker:popover-open')`), { what: 'the menu of problems' });
    const marks = `[...document.querySelectorAll('.rd-cue')].map((r) => r.querySelector('.rd-warn')?.title ?? '')`;
    assert.deepEqual(await page1.eval(marks), ['an action is not filled in', 'nobody is not running']);
    await page1.eval(`[...document.querySelectorAll('.picker:popover-open .picker-item')].find((e) => e.textContent === '2. Loop: nobody is not running').click()`);
    await until(() => page1.eval(`document.querySelector('.rd-cue.sel .rd-t')?.textContent === 'Loop'`), { what: 'the cue selected from the menu' });
    await bus.kv.put('rundown/list/check/cues/bad', { actions: [] }, { merge: true });
    await until(async () => (await page1.eval(marks))[1] === '', { what: 'the edited cue without its mark' });

    // Best-effort, screenshots only: the OGraf Inspector on the standard /graphics layout — the
    // schema-form extraction must look exactly as it did when the editors lived in the inspector.
    if (SHOTS) {
      try {
        await page1.navigate(`http://127.0.0.1:${hub.port}/graphics`);
        await until(() => page1.eval(`document.querySelectorAll('.og-card').length >= 1`), { timeout: 20_000, what: 'the graphics browser cards' });
        await page1.eval(`document.querySelector('.og-card').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
        await until(() => page1.eval(`document.querySelectorAll('.og-row').length >= 1`), { timeout: 20_000, what: 'the loaded layer row' });
        await page1.eval(`document.querySelector('.og-row').click()`);
        await until(() => page1.eval(`document.querySelectorAll('.og-sec .sc-input').length >= 4`), { timeout: 20_000, what: 'the inspector form' });
        await page1.shot('05-ograf-inspector');
      } catch (err) {
        console.log(`(skipped the OGraf inspector shot: ${err.message})`);
      }
    }
    page1.close();
  },
);
