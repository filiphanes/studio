/**
 * The pane header under pressure: the transport stays in view (and takes the click) in a pane too narrow for the
 * header, wherever the rest of it is scrolled to; a dropdown used with the pointer does not keep the shortcuts from
 * working. A scratch hub, headless Chromium over CDP. Also: the pages factory layouts show exist.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CHROME, ROOT, cdp, freePort, startHub, until, wait } from './helpers/browser-harness.mjs';

test('factory layouts show pages by their gateway address, and the pages exist', () => {
  const problems = [];
  for (const ext of fs.readdirSync(path.join(ROOT, 'ext'))) {
    const dir = path.join(ROOT, 'ext', ext, 'layouts');
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'), (key, value) => {
        if (key !== 'url' || typeof value !== 'string' || !value.startsWith('/')) return value;
        const [, id, file] = /^\/n\/([^/]+)\/([^?#]+)/.exec(value) ?? [];
        if (!id || !fs.existsSync(path.join(ROOT, 'ext', id, file))) problems.push(`ext/${ext}/layouts/${f}: ${value}`);
        return value;
      });
    }
  }
  assert.deepEqual(problems, []);
});

test('pane header: the transport stays in view, and a used dropdown gives the keys back', { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined }, async (t) => {
  const hub = await startHub({ seed: { 'config/ext/playout': { enabled: true } }, env: { STUDIO_WATCH_MS: '0' } });
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-header-chrome-'));
  const port = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  let page;
  t.after(async () => {
    page?.close();
    chrome.kill('SIGKILL');
    await wait(200);
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
    await hub.stop();
  });
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page target' });
  page = await cdp(target.webSocketDebuggerUrl, { width: 390, height: 700 }).init();
  await page.addInitScript(`localStorage.setItem('studio.lang', 'en')`);
  const open = async (panel, button) => {
    await page.navigate(`http://127.0.0.1:${hub.port}/panel.html?panel=${panel}`);
    await until(() => page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].some((b) => [b.title, b.textContent].some((s) => s.startsWith(${JSON.stringify(button)})))`), { what: `${panel} header` });
    await wait(400);
  };
  /** The buttons a click at their middle does not reach, that leave the header or that its edge fade covers, scrolled to `at` (0..1). */
  const missed = (titles, at) =>
    page.eval(`(async () => {
      const slot = document.querySelector('.pane-toolbar-slot');
      slot.scrollLeft = (slot.scrollWidth - slot.clientWidth) * ${at};
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const box = slot.getBoundingClientRect();
      const css = getComputedStyle(slot);
      const px = (name) => parseFloat(css.getPropertyValue(name)) || 0;
      const fades = [
        slot.classList.contains('more-left') && [box.left + px('--pin-left'), box.left + px('--pin-left') + px('--pin-fade-left')],
        slot.classList.contains('more-right') && [box.right - px('--pin-right') - px('--pin-fade-right'), box.right - px('--pin-right')],
      ].filter(Boolean);
      return ${JSON.stringify(titles)}.filter((title) => {
        const b = [...slot.querySelectorAll('.tb-btn')].find((x) => [x.title, x.textContent].some((s) => s.startsWith(title)));
        const r = b.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (fades.some(([from, to]) => r.left < to - 1 && r.right > from + 1)) return true;
        return r.left < box.left - 1 || r.right > box.right + 1 || !(b.contains(hit) || (b.disabled && hit?.closest('.tb-btn') === b));
      });
    })()`);

  for (const [panel, titles] of [
    ['playout/switcher', ['CUT', 'AUTO']],
    ['bible/operator', ['Previous', 'Next', 'Blank', 'Clear output']],
    ['media/player', ['Play', 'Stop']],
    ['rundown/rundown', ['GO']],
  ]) {
    await open(panel, titles[0]);
    for (const width of [480, 390, 320]) {
      await page.resize(width, 700);
      await wait(200);
      const must = width < 390 && panel === 'bible/operator' ? ['Next', 'Blank'] : titles; // the narrowest keep the step and the panic button
      for (const at of [0, 0.25, 0.5, 0.75, 1]) assert.deepEqual(await missed(must, at), [], `${panel} at ${width}px, scrolled ${at * 100} %`);
    }
    await page.resize(1400, 700);
    await wait(200);
    assert.equal(await page.eval(`document.querySelectorAll('.tb-btn.pinned').length`), 0, `${panel}: nothing is pinned in a header that fits`);
    await page.resize(390, 700);
  }

  // Shortcuts after a dropdown was used with the pointer, without a choice and with one.
  await open('playout/switcher', 'CUT');
  await page.eval(`import('@studio/commands').then((c) => { globalThis.presses = 0; c.define({ id: 'test.key', title: 'Test', keys: ['q'] }); c.handle('test.key', () => { globalThis.presses++; }); })`);
  const q = async () => {
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'q', code: 'KeyQ', windowsVirtualKeyCode: 81 });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'q', code: 'KeyQ', windowsVirtualKeyCode: 81 });
    return page.eval('globalThis.presses');
  };
  const pick = `document.querySelector('.pane-toolbar select[title="Transition style"]')`;
  assert.equal(await q(), 1, 'the key works before');
  await page.eval(`${pick}.focus()`);
  assert.equal(await q(), 1, 'a dropdown reached from the keyboard keeps its keys');
  await page.eval(`(() => { const s = ${pick}; s.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); })()`);
  assert.equal(await q(), 2, 'opened with the pointer and closed again: the keys are the shortcuts’');
  await page.eval(`(() => { const s = ${pick}; s.value = 'dip'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  assert.equal(await page.eval(`document.activeElement === ${pick}`), false, 'a choice made with the pointer gives the focus back');
  assert.equal(await q(), 3, 'the key works after a choice');
  assert.deepEqual(page.errors(), []);
});
