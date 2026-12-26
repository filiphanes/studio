/**
 * Narrow screens: a side-by-side split stacks top to bottom as full-screen sections the workspace scrolls between,
 * so columns are not squashed. A top-bottom split inside a column keeps its ratio, and a top-bottom split that
 * contains side-by-side columns grows with them. The shared layout keeps its original directions and ratios. One
 * station in headless Chromium.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CHROME, cdp, freePort, startHub, until, wait } from './helpers/browser-harness.mjs';

const pane = (id) => ({ type: 'pane', id, tabs: [{ id: `${id}-t`, panel: null }], activePanel: `${id}-t` });
const tree = () => ({
  type: 'split',
  id: 's1',
  direction: 'horizontal',
  ratio: 0.4,
  a: pane('p1'),
  b: { type: 'split', id: 's2', direction: 'vertical', ratio: 0.5, a: pane('p2'), b: pane('p3') },
});
const mixedTree = () => ({
  type: 'split',
  id: 'm1-v',
  direction: 'vertical',
  ratio: 0.4,
  a: pane('m1'),
  b: { type: 'split', id: 'm2-h', direction: 'horizontal', ratio: 0.5, a: pane('m2'), b: pane('m3') },
});
const singleTree = () => pane('one');

test(
  'narrow screens scroll between stacked columns instead of squashing them',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const hub = await startHub({
      seed: {
        'layout/mobile-splits': { id: 'mobile-splits', name: 'Mobile splits', order: 0, tree: tree() },
        'layout/mobile-mixed': { id: 'mobile-mixed', name: 'Mobile mixed', order: 1, tree: mixedTree() },
        'layout/mobile-single': { id: 'mobile-single', name: 'Mobile single', order: 2, tree: singleTree() },
      },
      env: { STUDIO_WATCH_MS: '0' },
    });
    const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-mobile-chrome-'));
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
    page = await cdp(target.webSocketDebuggerUrl, { width: 1200, height: 800 }).init();
    await page.addInitScript(`localStorage.setItem('studio.lang', 'en')`);

    const open = async (id, panes) => {
      await page.navigate(`http://127.0.0.1:${hub.port}/${id}`);
      await until(() => page.eval(`document.querySelectorAll('.workspace .pane').length === ${panes} && !!globalThis.studio`), { what: `${id} panes and the end of the boot` });
      await wait(300);
    };
    const boxes = (...ids) =>
      page.eval(`(() => {
        const of = (id) => {
          const r = document.querySelector('.pane[data-pane="' + id + '"]').getBoundingClientRect();
          return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom };
        };
        const w = document.getElementById('workspace');
        return {
          panes: Object.fromEntries(${JSON.stringify(ids)}.map((id) => [id, of(id)])),
          scroll: { top: w.scrollTop, height: w.scrollHeight, client: w.clientHeight },
        };
      })()`);
    const splitter = (id) =>
      page.eval(`(() => {
        const bar = document.querySelector('.split[data-id="' + ${JSON.stringify(id)} + '"] > .splitter');
        const r = bar.getBoundingClientRect();
        const css = getComputedStyle(bar);
        return {
          aria: bar.getAttribute('aria-orientation'),
          cursor: css.cursor,
          events: css.pointerEvents,
          w: r.width, h: r.height, x: r.x + r.width / 2, y: r.y + r.height / 2,
        };
      })()`);
    const mouse = (type, x, y, { button = 'none', buttons = 0 } = {}) =>
      page.send('Input.dispatchMouseEvent', { type, x, y, button, buttons, clickCount: button === 'none' ? 0 : 1 });

    await open('mobile-splits', 3);

    // Desktop: s1 is side by side, s2 stacks its two panes.
    const wide = await boxes('p1', 'p2', 'p3');
    assert.ok(wide.panes.p1.right <= wide.panes.p2.x + 1, 'p1 and p2 sit side by side');
    assert.ok(Math.abs(wide.panes.p1.y - wide.panes.p2.y) < 1, 'p1 and p2 share a top edge');
    assert.ok(Math.abs(wide.panes.p2.x - wide.panes.p3.x) < 1 && wide.panes.p2.bottom <= wide.panes.p3.y + 1, 'p2 is above p3');
    assert.ok(Math.abs(wide.panes.p1.w / (wide.panes.p1.w + wide.panes.p2.w) - 0.4) < 0.05, 'p1 keeps its 40% width');
    assert.ok(wide.scroll.height <= wide.scroll.client + 1, 'a wide workspace does not scroll');
    assert.deepEqual([(await splitter('s1')).aria, (await splitter('s1')).cursor], ['vertical', 'col-resize']);
    assert.deepEqual([(await splitter('s2')).aria, (await splitter('s2')).cursor], ['horizontal', 'row-resize']);

    // Phone width: each column is a full-height section; the workspace scrolls between them.
    await page.resize(390, 700);
    await until(() => page.eval(`getComputedStyle(document.querySelector('.split[data-id="s1"]')).flexDirection === 'column'`), { what: 'the stacked split' });
    await wait(200);
    const narrow = await boxes('p1', 'p2', 'p3');
    const n = narrow.panes;
    assert.ok(n.p1.w > 360 && n.p2.w > 360 && n.p3.w > 360, `panes keep the full width: ${JSON.stringify(n)}`);
    assert.ok(Math.abs(n.p1.x - n.p2.x) < 1 && Math.abs(n.p2.x - n.p3.x) < 1, 'all panes share a left edge');
    assert.ok(n.p1.h > 600, `p1 is a full screen tall, not squashed: ${n.p1.h}`);
    assert.ok(n.p1.bottom <= n.p2.y + 1, 'p1 is above the second column');
    assert.ok(n.p2.h > 300 && n.p3.h > 300 && Math.abs(n.p2.h - n.p3.h) < 3, `the inner top-bottom split keeps its ratio: ${n.p2.h}/${n.p3.h}`);
    assert.ok(narrow.scroll.height > narrow.scroll.client + 500, `the workspace scrolls to other columns: ${JSON.stringify(narrow.scroll)}`);
    assert.ok(narrow.scroll.top === 0, 'starts on the first column');

    // Stacked column separators are gutters, not resize handles: the columns keep their full height.
    const hSep = await splitter('s1');
    assert.deepEqual([hSep.events, hSep.cursor], ['none', 'default']);
    assert.equal((await splitter('s2')).events, 'auto', 'a top-bottom splitter inside a column is still draggable');

    // Scroll to the other column and check it is in view.
    const scrolled = await page.eval(`(() => {
      const w = document.getElementById('workspace');
      w.scrollTop = w.scrollHeight;
      const r = document.querySelector('.pane[data-pane="p3"]').getBoundingClientRect();
      const br = w.getBoundingClientRect();
      return { top: w.scrollTop, visible: r.top >= br.top && r.bottom <= br.bottom };
    })()`);
    assert.ok(scrolled.top > 500 && scrolled.visible, `the second column scrolls into view: ${JSON.stringify(scrolled)}`);

    // The inner top-bottom splitter still drags, resizing heights inside the column.
    const s2 = await splitter('s2');
    const before = await boxes('p2', 'p3');
    await mouse('mouseMoved', s2.x, s2.y);
    await mouse('mousePressed', s2.x, s2.y, { button: 'left', buttons: 1 });
    await mouse('mouseMoved', s2.x, s2.y + 60, { button: 'left', buttons: 1 });
    await wait(80);
    await mouse('mouseReleased', s2.x, s2.y + 60, { button: 'left' });
    const resized = await until(async () => {
      const b = await boxes('p2', 'p3');
      return b.panes.p2.h > before.panes.p2.h + 40 ? b : null;
    }, { what: 'the resized inner split' });
    assert.ok(resized.panes.p3.h < before.panes.p3.h - 40, 'p3 gives way to p2');
    assert.equal(await page.eval(`studio.engine.getTree().direction`), 'horizontal', 'the outer layout stays horizontal');

    // Solo on a scrolled mobile layout fills the viewport, not the content top that scrolled away.
    await page.eval(`studio.engine.toggleSolo('p2')`);
    await until(() => page.eval(`!!document.querySelector('.workspace.has-solo .pane.solo')`), { what: 'the solo pane' });
    await wait(100);
    const solo = await page.eval(`(() => {
      const w = document.getElementById('workspace');
      const r = document.querySelector('.pane.solo').getBoundingClientRect();
      const bar = document.getElementById('sysbar').getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, barBottom: bar.bottom, overflowY: getComputedStyle(w).overflowY };
    })()`);
    assert.ok(Math.abs(solo.top - solo.barBottom) < 1 && Math.abs(solo.bottom - 700) < 1, `solo fills below the bar: ${JSON.stringify(solo)}`);
    assert.ok(Math.abs(solo.left) < 1 && Math.abs(solo.right - 390) < 1, `solo fills the width: ${JSON.stringify(solo)}`);
    assert.equal(solo.overflowY, 'hidden', 'the layout underneath does not scroll while solo');
    await page.eval(`studio.engine.toggleSolo('p2')`);
    await until(() => page.eval(`!document.querySelector('.workspace.has-solo')`), { what: 'solo restored' });
    assert.equal(await page.eval(`getComputedStyle(document.getElementById('workspace')).overflowY`), 'auto', 'the workspace scrolls again');

    // Back on a wide screen: the split is side by side, fits without scrolling, and reports the separator.
    await page.resize(1200, 800);
    await until(() => page.eval(`getComputedStyle(document.querySelector('.split[data-id="s1"]')).flexDirection === 'row'`), { what: 'the side-by-side split' });
    await until(async () => (await splitter('s1')).aria === 'vertical', { what: 'the splitter orientation back' });
    await page.eval(`document.getElementById('workspace').scrollTop = 0`);
    await wait(200);
    const again = await boxes('p1', 'p2', 'p3');
    assert.ok(again.panes.p1.right <= again.panes.p2.x + 1 && again.panes.p2.bottom <= again.panes.p3.y + 1, 'side by side and stacked again');
    assert.ok(Math.abs(again.panes.p1.w / (again.panes.p1.w + again.panes.p2.w) - 0.4) < 0.05, 'p1 keeps its 40% desktop width');
    assert.ok(again.scroll.height <= again.scroll.client + 1, 'a wide workspace does not scroll');
    assert.equal((await splitter('s1')).cursor, 'col-resize');

    // A top-bottom root that contains side-by-side columns also scrolls, one full screen per column.
    await open('mobile-mixed', 3);
    await page.resize(390, 700);
    await until(() => page.eval(`getComputedStyle(document.querySelector('.split[data-id="m2-h"]')).flexDirection === 'column'`), { what: 'the mixed layout stacked' });
    await wait(200);
    const mixed = await boxes('m1', 'm2', 'm3');
    const m = mixed.panes;
    assert.ok(m.m1.h > 600 && m.m2.h > 600 && m.m3.h > 600, `each mixed pane is a full screen: ${m.m1.h}/${m.m2.h}/${m.m3.h}`);
    assert.ok(m.m1.bottom <= m.m2.y + 1 && m.m2.bottom <= m.m3.y + 1, 'the mixed layout stacks m1, m2, m3');
    assert.ok(m.m1.w > 360 && m.m2.w > 360 && m.m3.w > 360, 'each keeps full width');
    assert.ok(mixed.scroll.height > mixed.scroll.client + 1200, `the mixed workspace scrolls: ${JSON.stringify(mixed.scroll)}`);
    assert.deepEqual([(await splitter('m1-v')).events, (await splitter('m2-h')).events], ['none', 'none'], 'stacked section separators are not resize handles');

    // A single pane still fills the screen.
    await open('mobile-single', 1);
    await wait(200);
    const single = await boxes('one');
    assert.ok(single.panes.one.h > 600 && single.panes.one.w > 360, `the single pane fills the screen: ${JSON.stringify(single.panes.one)}`);
    assert.ok(single.scroll.height <= single.scroll.client + 1, 'one pane does not scroll');

    assert.deepEqual(page.errors(), []);
  },
);
