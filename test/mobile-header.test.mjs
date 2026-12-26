/**
 * Narrow screens: the system bar scrolls horizontally as one row (layout tabs and the right-side controls stay
 * reachable), and tab rows never scroll vertically. One station in headless Chromium.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CHROME, cdp, freePort, startHub, until, wait } from './helpers/browser-harness.mjs';

const tab = (id) => ({ id, panel: null });
const tree = () => ({
  type: 'pane',
  id: 'p1',
  tabs: [tab('t1'), tab('t2'), tab('t3')],
  activePanel: 't1',
});

test(
  'narrow screens scroll the system bar horizontally and keep tabs from scrolling vertically',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const seed = {};
    for (let i = 0; i < 10; i++) {
      seed[`layout/mobile-bar-${i}`] = { id: `mobile-bar-${i}`, name: `Mobile layout ${i + 1}`, order: i, tree: tree() };
    }
    const hub = await startHub({ seed, env: { STUDIO_WATCH_MS: '0' } });
    const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-bar-chrome-'));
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
    await page.navigate(`http://127.0.0.1:${hub.port}/mobile-bar-0`);
    await until(() => page.eval(`document.querySelectorAll('.ltab').length >= 10 && !!document.querySelector('.sb-right') && !!globalThis.studio`), { what: 'the system bar, its layout tabs and the end of the boot' });
    await wait(300);

    const bar = await page.eval(`(() => {
      const s = document.getElementById('sysbar');
      const list = document.querySelector('.ltabs-list');
      const styles = (el) => { const c = getComputedStyle(el); return { overflowX: c.overflowX, overflowY: c.overflowY }; };
      return { scrollWidth: s.scrollWidth, clientWidth: s.clientWidth, styles: styles(s), listStyles: styles(list), listScrollWidth: list.scrollWidth, listClientWidth: list.clientWidth };
    })()`);
    assert.ok(bar.scrollWidth > bar.clientWidth + 100, `the system bar overflows on a phone: ${JSON.stringify(bar)}`);
    assert.deepEqual([bar.styles.overflowX, bar.styles.overflowY], ['auto', 'hidden']);
    assert.equal(bar.listStyles.overflowY, 'hidden', 'layout tabs cannot scroll vertically');
    assert.ok(bar.listScrollWidth <= bar.listClientWidth + 1, 'layout tabs overflow into the bar itself, not an inner scroller');

    // A mouse wheel over the bar scrolls it sideways; the layout tabs do not scroll.
    const wheeled = await page.eval(`(() => {
      const s = document.getElementById('sysbar');
      s.scrollLeft = 0;
      s.dispatchEvent(new WheelEvent('wheel', { deltaY: 90, bubbles: true, cancelable: true }));
      return { barLeft: s.scrollLeft, listLeft: document.querySelector('.ltabs-list').scrollLeft };
    })()`);
    assert.ok(wheeled.barLeft > 0, `the wheel scrolls the bar: ${JSON.stringify(wheeled)}`);
    assert.equal(wheeled.listLeft, 0);

    // The right-side controls remain reachable at the end of the bar.
    const reach = await page.eval(`(() => {
      const s = document.getElementById('sysbar');
      s.scrollLeft = s.scrollWidth;
      const barR = s.getBoundingClientRect();
      const busR = document.querySelector('.bus-icon').getBoundingClientRect();
      return { left: s.scrollLeft, busVisible: busR.right <= barR.right + 1 && busR.left >= barR.left - 1 };
    })()`);
    assert.ok(reach.left > 0 && reach.busVisible, `the bus icon scrolls into view: ${JSON.stringify(reach)}`);

    // Docking mode: a pane's tab strip does not scroll vertically either.
    await page.eval(`studio.engine.setMode('tabs')`);
    await until(() => page.eval(`!!document.querySelector('.tab-strip')`), { what: 'the pane tab strip' });
    const tabs = await page.eval(`(() => {
      const s = document.querySelector('.tab-strip');
      s.scrollTop = 60;
      const c = getComputedStyle(s);
      return { overflowX: c.overflowX, overflowY: c.overflowY, scrollTop: s.scrollTop };
    })()`);
    assert.equal(tabs.overflowX, 'auto');
    assert.equal(tabs.overflowY, 'hidden');
    assert.equal(tabs.scrollTop, 0);
    assert.deepEqual(page.errors(), []);
  },
);
