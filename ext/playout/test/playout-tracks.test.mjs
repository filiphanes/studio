/**
 * Recording by track with the real engine and a device made of tones: the files, a restart, and the Tracks panel.
 *   make -C ext/gst/engine && HUB_BIN=dist/studio-agent node test/run.mjs ext/playout/test/playout-tracks.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { startStation } from '../../../test/helpers/station.mjs';
import { BIN, CHROME, ROOT, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { crashableHub } from '../../../test/helpers/crash-hub.mjs';

const goos = { win32: 'windows' }[process.platform] ?? process.platform;
const ENGINE = path.join(ROOT, 'ext/gst/bin', `${goos}-${{ x64: 'amd64' }[process.arch] ?? process.arch}`, 'gst-host');
const skip = !fs.existsSync(BIN) ? `${BIN} not found; run cargo dist` : !fs.existsSync(ENGINE) ? 'gst engine binary not found; run make -C ext/gst/engine' : undefined;
const WAIT = { timeout: 30_000, interval: 50 };

/** A device of as many channels as `sounds`, each its own test signal, in the place of a sound card in the engine's list. */
const device = (sounds, name = 'WING', id = 'fake') => ({
  id,
  name,
  class: 'Audio/Source',
  element: `${sounds.map((sound) => `audiotestsrc is-live=true samplesperbuffer=480 ${sound} ! audio/x-raw,rate=48000,channels=1 ! queue ! i.`).join(' ')} interleave name=i`,
  caps: [`audio/x-raw, rate=(int)48000, channels=(int)${sounds.length}`],
});
const SOUNDS = ['wave=ticks volume=0.7', 'freq=220 volume=0.05', 'wave=silence', 'wave=pink-noise volume=0.4', 'wave=ticks tick-interval=350000000 volume=0.3', 'freq=90 volume=1'];
const SEED = { 'config/ext/playout': { enabled: true }, 'config/ext/gst': { enabled: true }, 'config/playout/recording': { node: 'main', device: 'fake', name: 'WING', format: 'flac24' } };

const reader = (bus, log = () => '') => {
  const get = (key) => bus.kv.fetch(key).catch(() => undefined);
  const state = (test, what) => until(async () => {
    const now = await get('playout/recording/state');
    return now && test(now) && now;
  }, { ...WAIT, what }).catch(async (err) => assert.fail(`${err.message}: ${JSON.stringify(await get('playout/recording/state'))}\n${log()}`));
  return { get, state, run: (id) => bus.request(`playout/@command/${id}`, null, { timeout: 20_000 }) };
};
/** The engine lists what the machine has; the test's device takes that place once the engine has said its own. */
async function plug(bus, ...devices) {
  await until(async () => Array.isArray(await bus.kv.fetch('gst/main/devices').catch(() => null)), { ...WAIT, what: 'the engine’s devices' });
  await bus.kv.store('gst/main/devices', devices);
}
const seconds = (file) => Number(/Duration: \d+:(\d+):(\d+\.\d+)/.exec(execFileSync('gst-discoverer-1.0', [file], { encoding: 'utf8' }))?.slice(1).reduce((m, s) => Number(m) * 60 + Number(s)));

test('a recording: a file per track, going on after the hub was gone, and a refusal that says why', { timeout: 120_000, skip }, async (t) => {
  const hub = await crashableHub();
  let bus = null;
  t.after(async () => {
    bus?.close();
    await hub.cleanup();
  });
  await hub.start();
  bus = await hub.connect();
  const log = () => hub.log().split('\n').filter((line) => /playout|gst/.test(line)).slice(-40).join('\n');
  let { get, state, run } = reader(bus, log);
  await bus.kv.store('config/playout/recording', SEED['config/playout/recording']);
  await bus.kv.put('config/ext/playout', { enabled: true });
  await bus.kv.put('config/ext/media', { enabled: true });
  await state((s) => s.state === 'engine', 'no engine yet');
  await assert.rejects(run('record'), (err) => err.code === 'offline');
  await bus.kv.put('config/ext/gst', { enabled: true });
  await state((s) => s.state === 'missing', 'the device is not there');
  await assert.rejects(run('record'), (err) => err.code === 'not-found');
  await plug(bus, device(SOUNDS));
  await state((s) => s.state === 'idle' && s.channels === 6, 'the device, closed while nobody looks');
  assert.deepEqual(await get('playout/recording/devices'), [{ node: 'main', device: 'fake', name: 'WING', channels: 6 }]);

  await bus.kv.put('playout/recording/track/1', { name: 'Kick' }, { merge: true });
  await bus.kv.put('playout/recording/track/3', { on: false }, { merge: true });
  await bus.kv.put('playout/recording/track/5', { name: 'Keys', stereo: true }, { merge: true });
  const told = [];
  bus.subscribe('event/ograf/file', (e) => told.push(e.data));
  await run('record');
  const { recording } = await state((s) => s.recording?.state === 'recording', 'recording');
  assert.deepEqual(recording.tracks, [1, 2, 4, 5]);
  assert.match(recording.folder, /^ograf\/media\/recordings\//);
  assert.equal(told.some((e) => e.path === recording.folder.slice('ograf/'.length)), false, 'no folder-level event is forged; the files themselves are uploaded when closed');
  await run('record'); // a second press is no second recording
  await wait(1500);

  // The agent dies and everything with it comes back: the files so far are whole, and it goes on in the next folder.
  await hub.stop();
  bus.close();
  await hub.start();
  bus = await hub.connect();
  ({ get, state, run } = reader(bus, log));
  const uploaded = [];
  bus.subscribe('event/ograf/file', (e) => uploaded.push(e.data));
  await plug(bus, device(SOUNDS));
  const again = await state((s) => s.recording?.state === 'recording', 'going on');
  assert.equal(again.recording.folder, `${recording.folder} (2)`);
  await wait(1000);
  await run('stopRecording');
  assert.equal(await get('playout/recording/wanted'), undefined);
  await state((s) => s.state === 'idle' && s.recording.state === 'done', 'closed again: nobody looks');
  assert.equal(await get('gst/main/capture/tracks'), undefined);
  // The hub's files API announced every uploaded file: the tracks, then recording.json last.
  const prefix = `${again.recording.folder.slice('ograf/'.length)}/`;
  await until(() => uploaded.some((e) => e.path === `${prefix}recording.json`), { ...WAIT, what: 'the uploaded files announced' });
  const put = uploaded.filter((e) => e.path.startsWith(prefix));
  assert.ok(put.every((e) => e.op === 'put'), JSON.stringify(put));
  assert.equal(put.at(-1).path, `${prefix}recording.json`, 'recording.json is uploaded last');
  assert.deepEqual(put.slice(0, -1).map((e) => e.path.slice(prefix.length)).sort(), ['01 Kick.flac', '02.flac', '04.flac', '05-06 Keys.flac'].sort());

  for (const [folder, least] of [[recording.folder, 1.4], [again.recording.folder, 0.9]]) {
    const at = path.join(hub.home, 'files', folder);
    assert.deepEqual(fs.readdirSync(at).sort(), ['01 Kick.flac', '02.flac', '04.flac', '05-06 Keys.flac', 'recording.json']);
    const about = JSON.parse(fs.readFileSync(path.join(at, 'recording.json')));
    assert.ok(about.frames / about.rate >= least && about.lost === 0, JSON.stringify(about));
    for (const file of ['01 Kick.flac', '05-06 Keys.flac']) assert.ok(Math.abs(seconds(path.join(at, file)) - about.frames / about.rate) < 0.01, `${file} is as long as it says`);
  }

  // Media has them: its library is told of the files, which the engine wrote itself, and a search finds them, but one recording does
  // not fill the list of the newest.
  const suggest = async (q) => (await bus.request('media/@suggest', { q }, { timeout: 10_000 })).items;
  assert.deepEqual((await suggest('kick')).map((x) => [x.label, x.hint]), [recording, again.recording].map(({ folder }) => ['01 Kick.flac', folder.slice('ograf/media/'.length)]).sort((a, b) => a[1].localeCompare(b[1])));
  assert.deepEqual((await suggest('')).filter((x) => x.hint.startsWith('recordings')), []);

  for (const n of [1, 2, 4, 5]) await bus.kv.put(`playout/recording/track/${n}`, { on: false }, { merge: true });
  await assert.rejects(run('record'), (err) => err.code === 'invalid');
});

test('a device that goes away while it is recorded: the files are closed, and it goes on in the next folder', { timeout: 90_000, skip }, async (t) => {
  const hub = await crashableHub();
  let bus = null;
  t.after(async () => {
    bus?.close();
    await hub.cleanup();
  });
  await hub.start();
  bus = await hub.connect();
  const { state, run } = reader(bus, () => hub.log().slice(-4000));
  for (const [key, value] of Object.entries(SEED)) await (key.startsWith('config/ext/') ? bus.kv.put(key, value) : bus.kv.store(key, value));
  const once = device(SOUNDS.slice(0, 2));
  await plug(bus, { ...once, element: `${once.element} ! identity error-after=150` }); // it fails 1.5 s after each time it is opened
  await state((s) => s.state === 'idle', 'the device');
  await run('record');
  const { recording } = await state((s) => s.recording?.state === 'recording', 'recording');
  const cut = await state((s) => s.state === 'failed' && s.recording?.state === 'waiting', 'the device gone, the recording still wanted');
  assert.ok(cut.error.length > 1);
  const next = await state((s) => s.recording?.state === 'recording', 'going on');
  assert.equal(next.recording.folder, `${recording.folder} (2)`);
  await run('stopRecording');
  await state((s) => s.state === 'idle', 'closed');
  for (const folder of [recording.folder, next.recording.folder]) {
    const about = JSON.parse(fs.readFileSync(path.join(hub.home, 'files', folder, 'recording.json')));
    assert.ok(about.frames > 0 && Math.abs(seconds(path.join(hub.home, 'files', folder, '01.flac')) - about.frames / about.rate) < 0.01, JSON.stringify(about));
  }
});

test('the panel: the waveforms before and while recording, and the recordings', { timeout: 120_000, skip: skip ?? (CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)') }, async (t) => {
  const names = ['Kick', 'Snare', 'Hat', 'Overheads', '', 'Bass'];
  const sounds = Array.from({ length: 16 }, (_, i) => SOUNDS[i % SOUNDS.length]);
  const { page, bus, hub } = await startStation(t, {
    prefix: 'studio-tracks-',
    layout: 'desk',
    width: 1100,
    height: 560,
    seed: {
      ...SEED,
      ...Object.fromEntries(names.map((name, i) => [`playout/recording/track/${i + 1}`, { name }])),
      'playout/recording/track/7': { name: 'Keys', stereo: true },
      'playout/recording/track/9': { on: false },
      'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree: { type: 'pane', id: 'p', tabs: [{ id: 't', panel: 'playout/tracks' }, { id: 'u', panel: 'playout/audio' }], activePanel: 't' } },
    },
    ready: (b) => plug(b, device(sounds), device(SOUNDS.slice(0, 2), 'Interface', 'other')),
  });
  const { get, state } = reader(bus);
  const shows = (js, what) => until(() => page.eval(js), { ...WAIT, what });
  const button = (label) => `[...document.querySelectorAll('.tb-btn')].find((b) => b.offsetParent && b.textContent.trim() === '${label}')`;
  /** Whether row `n` has a pixel where `test` of its red, green and blue holds. */
  const has = (n, color) => `(() => { const c = document.querySelector('[data-track="${n}"] canvas'); if (!c) return false; const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; for (let i = 0; i < d.length; i += 4) { const [r, g, b, a] = d.subarray(i, i + 4); if (a > 200 && (${color})) return true; } return false; })()`;
  const [red, grey, yellow] = ['r > 200 && g < 110', 'Math.abs(r - g) < 20 && r > 100', 'r > 200 && g > 130 && b < 60'];

  await state((s) => s.state === 'open', 'open while the panel shows it');
  await shows(`document.querySelectorAll('.wt-row').length === 15`, 'a row for every track, one for a pair');
  await shows(has(1, grey), 'the first waveform');
  await shows(has(6, yellow), 'a channel at full scale');
  assert.equal(await page.eval(has(1, red)), false);

  // The device and the format are each a selector of their own. A format says what an hour of the tracks that are on takes.
  const select = (title) => `document.querySelector('.tb-select[title^="${title}"]')`;
  const pick = (title, value) => page.eval(`(() => { const s = ${select(title)}; s.value = '${value}'; s.dispatchEvent(new Event('change')); })()`);
  const picked = (title) => page.eval(`${select(title)}.selectedOptions[0].textContent`);
  const [DEVICE, FORMAT] = ['The audio device', 'File format'];
  assert.deepEqual(await page.eval(`[...${select(DEVICE)}.options].map((o) => o.textContent)`), ['WING · 16 ch', 'Interface · 2 ch']);
  assert.equal(await picked(FORMAT), 'FLAC 24 bit · ~4.4 GB/h');
  await pick(FORMAT, 'wav24');
  await until(async () => (await get('config/playout/recording')).format === 'wav24', { ...WAIT, what: 'the format chosen' });
  assert.equal(await picked(FORMAT), 'WAV 24 bit · 7.8 GB/h');
  await pick(DEVICE, 'main/other');
  await shows(`document.querySelectorAll('.wt-row').length === 2 && ${select(FORMAT)}.selectedOptions[0].textContent === 'WAV 24 bit · 1 GB/h'`, 'the other device');
  await pick(DEVICE, 'main/fake');
  await shows(`document.querySelectorAll('.wt-row').length === 15`, 'the first one again');
  assert.deepEqual(await get('config/playout/recording'), { node: 'main', device: 'fake', name: 'WING', format: 'wav24' });
  await state((s) => s.state === 'open' && s.channels === 16 && s.rate === 48000, 'open again');
  await wait(1500);
  await page.eval(`${button('Record')}.click()`);
  const { recording } = await state((s) => s.recording?.state === 'recording', 'recording');
  await shows(`${has(1, red)} && ${has(1, grey)}`, 'what is recorded is red, what was before is not');
  assert.equal(await page.eval(has(9, red)), false, 'a channel that is left out');
  assert.deepEqual(await page.eval(`[...document.querySelectorAll('.tb-select')].map((s) => s.disabled)`), [true, true], 'chosen before it begins');
  await shows(`${button('Record')} === undefined && /^[1-9]$/.test(document.querySelector('.wt-time').textContent)`, 'the time');
  await wait(1200);
  await page.shot('tracks-recording');

  // Zoomed out as far as it goes: everything since the beginning, all red. Then in to ten seconds, by a pinch, and back to a minute.
  const time = `document.querySelector('.tb-text').textContent`;
  const press = (title) => page.eval(`document.querySelector('.tb-btn[title^="${title}"]').click()`);
  const width = `document.querySelector('[data-track="1"] canvas').width`;
  assert.equal(await page.eval(time), '1m');
  for (let i = 0; i < 8; i++) await press('Show a longer time');
  assert.equal(await page.eval(time), 'All');
  assert.equal(await page.eval(`document.querySelector('.tb-btn[title^="Show a longer time"]').disabled`), true);
  await shows(`${has(1, red)} && !${has(1, grey)}`, 'only the recording');
  await page.shot('tracks-all');
  const pinch = (deltaY) => page.eval(`document.querySelector('.wt').dispatchEvent(new WheelEvent('wheel', { deltaY: ${deltaY}, ctrlKey: true, bubbles: true, cancelable: true }))`);
  for (let i = 0; i < 40; i++) await pinch(-15);
  assert.equal(await page.eval(time), '10');
  await shows(`${width} === 100 && ${has(1, red)}`, 'ten seconds, a bar for each tenth');
  await page.shot('tracks-10s');
  for (let i = 0; i < 3; i++) await press('Show a longer time');
  await shows(`${time} === '1m' && ${width} === 600 && ${has(1, red)}`, 'a minute again');

  // Another tab and back: the picture goes on without a hole.
  await page.eval(`document.querySelector('.tab[data-tab="u"], .tab:nth-child(2)')?.click()`);
  await wait(1200);
  await page.eval(`document.querySelector('.tab[data-tab="t"], .tab:nth-child(1)')?.click()`);
  await shows(`${has(1, red)} && ${has(1, grey)}`, 'the waveform again');
  const holes = `(() => { const c = document.querySelector('[data-track="2"] canvas'); const d = c.getContext('2d').getImageData(0, c.height / 2, c.width, 1).data; let on = false, n = 0; for (let x = 0; x < c.width; x++) { const a = d[x * 4 + 3] > 0; if (on && !a) n++; on = a; } return n; })()`;
  assert.equal(await page.eval(holes), 0);

  // Renamed on the spot; the switches wait for the end.
  await page.eval(`document.querySelector('[data-track="2"] .wt-name').click()`);
  await page.eval(`(() => { const i = document.querySelector('[data-track="2"] input'); i.value = 'Snare top'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
  await until(async () => (await get('playout/recording/track/2')).name === 'Snare top', WAIT);
  assert.equal(await page.eval(`document.querySelector('[data-track="2"] .wt-num').disabled`), true);

  // The height: the border under a track, also under its waveform, follows the pointer, every track gets it, and a double-click gives the panel back to them.
  const row = (n) => page.eval(`(() => { const { top, height } = document.querySelector('[data-track="${n}"]').getBoundingClientRect(); return { top, height }; })()`);
  const pointer = (type, y, more = {}) => page.send('Input.dispatchMouseEvent', { type, x: 400, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...more });
  const before = await row(3);
  const edge = before.top + before.height - 2;
  await pointer('mousePressed', edge);
  for (const by of [20, 45, 70]) await pointer('mouseMoved', edge + by);
  await pointer('mouseReleased', edge + 70);
  const pulled = Math.round(before.height) + 70; // whole pixels, where the panel's own share is a fraction
  await until(async () => (await row(1)).height === pulled, { ...WAIT, what: 'every track as high as the one that is pulled' });
  const now = await row(3);
  assert.ok(now.height === pulled && Math.abs(now.top - before.top) <= 2, `the track that is pulled stays where it is: ${JSON.stringify({ before, now })}`);
  await shows(`document.querySelector('[data-track="3"] canvas').height === ${pulled}`, 'its picture in as much detail');
  await wait(300);
  await page.shot('tracks-high');
  const low = await row(3);
  for (const clickCount of [1, 2]) for (const type of ['mousePressed', 'mouseReleased']) await pointer(type, low.top + low.height - 2, { clickCount });
  await until(async () => (await row(1)).height === before.height, { ...WAIT, what: 'the panel shared out again' });

  // Stop needs a second click. The first one says so, and nothing cuts that off, though the header has no room for it.
  const { x, y } = await page.eval(`(() => { const { x, y, width, height } = ${button('Stop')}.getBoundingClientRect(); return { x: x + width / 2, y: y + height / 2 }; })()`);
  await page.click(x, y);
  assert.equal(await page.eval(`(() => { const hint = document.querySelector('.confirm-hint:popover-open'); const { x, y, width, height } = hint.getBoundingClientRect(); return y >= 0 && x + width <= innerWidth && height > 10 && hint.textContent; })()`), 'Click again to confirm');
  await page.shot('tracks-confirm');
  await page.click(x, y);
  await wait(300);
  assert.equal((await get('playout/recording/state')).recording.state, 'recording', 'a double-click is no answer');
  await page.click(x, y);
  await shows(`!!${button('Record')} && !document.querySelector('.confirm-hint:popover-open')`, 'ready for the next');
  await page.eval(`document.querySelector('[data-track="1"] .wt-num').click()`);
  await until(async () => (await get('playout/recording/track/1')).on === false, WAIT);
  assert.equal(await page.eval(`${select(DEVICE)}.disabled`), false);

  // Fourteen files, each the plain WAV that every program reads, of the right length.
  const folder = path.join(hub.home, 'files', recording.folder);
  const files = fs.readdirSync(folder).filter((name) => name.endsWith('.wav'));
  const { frames, rate } = JSON.parse(fs.readFileSync(path.join(folder, 'recording.json')));
  assert.equal(files.length, 14);
  for (const name of files) assert.equal(fs.readFileSync(path.join(folder, name)).toString('latin1', 0, 4), 'RIFF', name);
  assert.ok(Math.abs(seconds(path.join(folder, '01 Kick.wav')) - frames / rate) < 0.01);
});
