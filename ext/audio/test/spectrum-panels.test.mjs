/**
 * The spectrum in its panel and behind the equalisers, and tapping a delay, in headless Chromium against desks on loopback.
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/audio/test/spectrum-panels.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { startStation } from '../../../test/helpers/station.mjs';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { startDesk as startOsc } from './fake-osc.mjs';
import { startSq } from './fake-sq.mjs';
import { startDesk as startWing } from './fake-wing.mjs';
import { deskSeed } from './hub.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const pane = (id, ...panels) => ({ type: 'pane', id, tabs: panels.map((panel, i) => ({ id: `${id}t${i}`, panel })), activePanel: `${id}t0` });
const split = (a, b) => ({ type: 'split', id: 's', direction: 'horizontal', ratio: 0.5, a, b });

async function open(t, type, desk, tree, size) {
  t.after(() => desk.stop());
  const station = await startStation(t, {
    prefix: `studio-spectrum-${type}-`,
    layout: 'desk',
    ...size,
    seed: { ...deskSeed({ desk: { type, address: desk.address } }), 'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree } },
    ready: (bus) => until(async () => (await bus.kv.fetch('audio/desk/status').catch(() => null))?.state === 'online', { timeout: 30_000, what: 'the desk' }),
  });
  const { page } = station;
  const q = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
  return {
    ...station,
    q,
    shows: (js, what) => until(() => page.eval(js), { timeout: 10_000, interval: 50, what }),
    click: (selector) => page.eval(`${q(selector)}.click()`),
    choose: (selector, value) => page.eval(`(() => { const s = ${q(selector)}; s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change')); })()`),
    /** How much of a canvas is painted, 0…1, between two parts of its width. */
    painted: (selector, from = 0, to = 1) => `(() => { const c = ${q(selector)}; if (!c?.width) return 0; const x = Math.floor(c.width * ${from}), w = Math.max(1, Math.floor(c.width * ${to - from})); const d = c.getContext('2d').getImageData(x, 0, w, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) n += d[i] > 0; return n / (d.length / 4); })()`,
  };
}
/** Something like a voice: a hump, with one band that rings. */
const voice = (desk, count, ring) => {
  for (let i = 0; i < count; i++) desk.band(i, Math.round(-78 + 34 * Math.exp(-(((i / count - 0.52) / 0.2) ** 2)) + 4 * Math.sin(i * 1.7)));
  desk.band(ring, -12);
};

test('X32: the panel, and the spectrum behind the channel’s equaliser', { timeout: 60_000, skip }, async (t) => {
  const desk = await startOsc('x32');
  desk.quiet('/ch/01/config/name', 'Pastor');
  desk.quiet('/ch/02/config/name', 'Choir');
  desk.quiet('/-prefs/rta/source', 2);
  desk.quiet('/-stat/rtasource', 0);
  voice(desk, 100, 60);
  const { page, bus, q, shows, click, choose, painted } = await open(t, 'x32', desk, split(pane('p1', 'audio/spectrum', 'audio/mutes'), pane('p2', 'audio/channel', 'audio/mutes')), { width: 1400, height: 760 });
  await shows(`/^1\\.28 kHz +-12\\.0 dB$/.test(${q('.ws-bar output')}.textContent)`, 'the ringing band by name');
  assert.ok((await page.eval(painted('.ws-plot canvas'))) > 0.2);
  await shows(`${q('.ws-bar select')}.value === 'ch/1' && ${q('.ws-bar select')}.selectedOptions[0].text === 'CH 1 · Pastor'`, 'the source by its name');
  assert.deepEqual(desk.sets, [], 'looking changes nothing');

  // Peaks stay when the sound goes; the range moves the picture.
  await click('.ws-bar [title^="Keeps the highest"]');
  desk.band(60, -128);
  await shows(`!/1\\.28 kHz/.test(${q('.ws-bar output')}.textContent)`, 'the band is quiet');
  const at = Math.log(1280 / 20) / Math.log(1000);
  await wait(300);
  const line = await page.eval(painted('.ws-plot canvas', at - 0.004, at + 0.004));
  assert.ok(line > 0.002 && line < 0.06, `only its peak is left: ${line}`);
  await page.shot('spectrum-peaks');

  // Behind the curve: a press asks the desk for this strip, and so does the next strip opened.
  await shows(`${q('[data-section=eq] [data-spectrum]')}?.textContent === 'Spectrum'`, 'the button');
  assert.equal(await page.eval(painted('.wc-eq canvas')), 0);
  await choose('.ws-bar select', 'bus/1');
  await until(() => desk.get('/-prefs/rta/source') === 50, { what: 'another source' });
  await shows(`import('/bus-client.js').then(({ bus }) => ['source', 'now'].every((leaf) => bus.kv.get('audio/desk/rta/1/' + leaf) === 'bus/1'))`, 'the page knows it'); // else a press has nothing to ask for
  await click('[data-section=eq] [data-spectrum]');
  await until(() => desk.get('/-prefs/rta/source') === 2, { what: 'the channel as the source' });
  await shows(`${painted('.wc-eq canvas')} > 0.2 && ${q('[data-section=eq] [data-spectrum]')}.classList.contains('on')`, 'the spectrum behind the curve');
  await page.eval(`${q('[data-section=eq]')}.scrollIntoView()`);
  await page.shot('spectrum-channel');
  await click('[title="Next channel"], [title="Next strip"], [title^="Next"]');
  await until(() => desk.get('/-prefs/rta/source') === 3, { what: 'the next channel as the source' });

  // The desk's own screen takes the analyser elsewhere: both say so, and the curve has no other strip's spectrum.
  desk.change('/-stat/rtasource', 48);
  await shows(`/BUS 1/.test(${q('[data-section=eq] [data-spectrum]')}.textContent) && /BUS 1/.test(${q('.ws-bar .sc-hint')}.textContent)`, 'what the desk listens to');
  await shows(`${painted('.wc-eq canvas')} === 0`, 'no spectrum of something else');
  await page.shot('spectrum-elsewhere');

  // A hidden panel asks for nothing.
  let frames = 0;
  bus.subscribe('audio/desk/@rta', () => frames++);
  const sends = async () => {
    frames = 0;
    for (let i = 0; i < 8; i++) desk.band(5, -40 - i), await wait(60);
    return frames;
  };
  desk.change('/-stat/rtasource', 1); // the strip behind the curve
  assert.ok((await sends()) > 0);
  await page.eval(`studio.engine.activateTab('p1', 'p1t1')`);
  await wait(400);
  assert.ok((await sends()) > 0, 'the curve still shows it');
  await page.eval(`studio.engine.activateTab('p2', 'p2t1')`);
  await wait(400);
  assert.equal(await sends(), 0, 'nobody looks: the hub sends nothing');
  await page.eval(`studio.engine.activateTab('p1', 'p1t0')`);
  await until(async () => (await sends()) > 0, { what: 'frames when the panel is shown again' });
  page.send('Page.close').catch(() => {});
  await until(async () => (await sends()) === 0, { what: 'nothing for a page that is gone' });
});

test('WING: tapping a delay, by touch and by key, and the equaliser of an inserted effect', { timeout: 60_000, skip }, async (t) => {
  const desk = await startWing();
  desk.change('/fx/1/mdl', 'ST-DL');
  desk.change('/fx/3/mdl', 'TAPE-DL');
  desk.change('/ch/2/preins/ins', 'FX2');
  voice(desk, 120, 72);
  const { page, q, shows, click, painted } = await open(t, 'wing', desk, pane('p1', 'audio/effects'), { width: 1100, height: 700 });
  await shows(`${q('[data-tap="par/time"]')}?.textContent === 'Tap'`, 'the button beside the time');
  const [x, y] = await page.eval(`(() => { const r = ${q('[data-tap]')}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  desk.sets.length = 0;
  // The tempo is that of the times the presses had in the browser, whatever the test machine made of them.
  await page.eval(`window.taps = []; for (const type of ['pointerdown', 'keydown']) addEventListener(type, (e) => taps.push(e.timeStamp), true)`);
  const beat = async (count) => {
    await until(() => page.eval(`taps.length === ${count}`), { what: `${count} taps` });
    return page.eval(`(taps.at(-1) - taps[0]) / (taps.length - 1)`);
  };
  const steadily = async (count, ms, press) => {
    const sent = [];
    for (let i = 0; i < count; i++) sent.push(...press()), await wait(ms); // not waited for: an answer takes its time
    await Promise.all(sent);
  };
  await steadily(5, 460, () => [page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x, y }] }), page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })]);
  const first = await beat(5);
  assert.ok(first > 420 && first < 600, `${first}`);
  await until(() => Math.abs(desk.get('/fx/1/time') - first) <= 2, { what: `${first} ms` });
  assert.ok(desk.sets.length >= 1 && desk.sets.every(({ path }) => path === '/fx/1/time'), 'nothing but the time');
  await shows(`${q('[data-tap]')}.textContent === '${Math.round(60_000 / first)} BPM'`, 'the tempo');
  await page.shot('tap-tempo');
  desk.change('/fx/1/time', 900);
  await shows(`${q('[data-tap]')}.textContent === 'Tap'`, 'a time set elsewhere has no tempo here');

  // A tape delay is short: a slow beat goes in as eighths.
  await click('[data-slot="3"]');
  await shows(`${q('.we-slot.on b')}.textContent === '3' && ${q('[data-tap]')}?.checkVisibility()`, 'the tape delay');
  await page.eval(`${q('[data-tap]')}.focus(); taps.length = 0`);
  await steadily(3, 900, () => ['keyDown', 'keyUp'].map((type) => page.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13 })));
  const slow = await beat(3);
  assert.ok(slow > 850 && slow < 1100, `${slow}`);
  await until(() => Math.abs(desk.get('/fx/3/time') - slow / 2) <= 2, { what: `half of ${slow} ms` });
  await shows(`/BPM · 1\\/2$/.test(${q('[data-tap]')}.textContent)`, 'that it is half a beat');

  // The graphic equaliser inserted in a channel has that channel's spectrum, band under band.
  await click('[data-slot="2"]');
  await shows(`${q('.wz-foot [data-spectrum]')}?.checkVisibility()`, 'the spectrum’s button');
  await click('.wz-foot [data-spectrum]');
  await until(() => desk.get('/cfg/rta/rtasrc') === 2, { what: 'the channel as the source' });
  await shows(`${painted('.wz-bands canvas')} > 0.2`, 'the spectrum behind the bands');
  const place = await page.eval(`(() => { const c = ${q('.wz-bands canvas')}, b = ${q('[data-hz="1250"]')}.getBoundingClientRect(), r = c.getBoundingClientRect(); return [(b.left - r.left) / r.width, (b.right - r.left) / r.width]; })()`);
  desk.band(72, -2); // 1280 Hz
  await shows(`${painted('.wz-bands canvas', ...place)} > ${painted('.wz-bands canvas', place[0] + 0.1, place[1] + 0.1)} + 0.1`, 'the ringing band behind its fader');
  await page.shot('spectrum-geq');
  // A strip nobody inserted it in: nothing to listen to.
  await click('[data-slot="1"]');
  await shows(`!document.querySelector('.wz')`, 'an effect without bands');
});

test('SQ: no analyser, so none is shown', { timeout: 60_000, skip }, async (t) => {
  const desk = await startSq();
  const { shows, q } = await open(t, 'sq', desk, pane('p1', 'audio/spectrum'), { width: 800, height: 500 });
  await shows(`/does not give access/.test(document.body.textContent) && !${q('.ws')}.checkVisibility()`, 'that there is none');
});

test('the last half minute below the spectrum: a ring stays to be found, another source begins at a line', { timeout: 60_000, skip }, async (t) => {
  const desk = await startOsc('x32');
  desk.quiet('/-prefs/rta/source', 2);
  desk.quiet('/-stat/rtasource', 0);
  voice(desk, 100, 60);
  const { page, q, shows, click, choose } = await open(t, 'x32', desk, pane('p1', 'audio/spectrum'), { width: 1000, height: 760 });
  await shows(`/1\\.28 kHz/.test(${q('.ws-bar output')}.textContent)`, 'the band that rings');
  assert.equal(await page.eval(`${q('.ws-past')}.checkVisibility()`), false);
  await click('[data-past]');
  /** The lightness of a band's rows, the newest first. */
  const rows = (band) => page.eval(`(() => { const c = ${q('.ws-history')}; const d = c.getContext('2d').getImageData(${band}, 0, 1, c.height).data; return Array.from({ length: c.height }, (_, i) => d[i * 4 + 3] && Math.round((d[i * 4] + d[i * 4 + 1] + d[i * 4 + 2]) / 3)); })()`);
  await until(async () => (await rows(60)).filter(Boolean).length >= 8, { what: 'eight rows' });
  desk.band(60, -128);
  for (let i = 0; i < 20; i++) voice(desk, 60, 20 + (i % 5) * 6), await wait(80); // it rings elsewhere now
  const ring = await rows(60);
  assert.ok(ring[0] < 30 && Math.max(...ring) > 120, `dark now and light then: ${ring[0]}, ${Math.max(...ring)}`);
  assert.equal(ring.at(-1), 0, 'nothing before it was asked for');
  // As long as it was heard for, by the clock, and each band under its bar.
  const now = (await rows(5)).filter(Boolean).length;
  await wait(1000);
  const later = (await rows(5)).filter(Boolean).length;
  assert.ok(later - now >= 8 && later - now <= 14, `${later - now} rows in a second`);
  assert.ok(await page.eval(`(() => { const [a, b] = [...document.querySelectorAll('.ws-plot')].map((e) => e.getBoundingClientRect()); return Math.abs(a.left - b.left) < 1 && Math.abs(a.width - b.width) < 1 && b.top > a.bottom; })()`));

  // The finger reads the frequency and how long ago.
  const lit = (await rows(60)).findIndex((v) => v > 120);
  const [x, y] = await page.eval(`(() => { const r = ${q('.ws-history')}.getBoundingClientRect(); return [r.x + r.width * 0.605, r.y + r.height * ${(lit + 3) / 300}]; })()`);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await shows(`/^−\\d\\.\\d s +1\\.28 kHz +-12\\.0 dB$/.test(${q('.ws-bar output')}.textContent)`, 'the ring, some seconds ago');
  assert.equal(await page.eval(`[...document.querySelectorAll('.ws-plot > i.at')].every((e) => !e.hidden)`), true, 'the line in both');
  await page.shot('spectrogram');
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 });

  // Another source: a light line, across every band.
  await choose('.ws-bar select', 'ch/2');
  await until(async () => (await rows(2)).some((v) => v > 230), { what: 'the line' });
  // It is there again after a reload, empty; put away, it costs nothing and is gone.
  await page.reload();
  await shows(`${q('.ws-past')}?.checkVisibility() && ${q('.ws-history')}.width === 100`, 'the choice kept');
  await click('[data-past]');
  await shows(`!${q('.ws-history')} && !${q('.ws-past')}.checkVisibility()`, 'it is put away');
  assert.deepEqual(desk.sets.map((s) => s.address), ['/-prefs/rta/source', '/-stat/rtasource']);
  assert.deepEqual(page.errors(), []);
});
