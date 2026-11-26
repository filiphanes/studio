/**
 * Pure tests for the display plan/screen helpers and the browser launch arguments.
 * No browser, no hub: the real placement is verified on the show machine.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  BROWSERS,
  defaultScreen,
  exactScreen,
  itemSignature,
  layoutScreens,
  matchScreen,
  normalizePlan,
  normalizeScreen,
  planFromChannels,
  windowRecord,
  normalizeScreens,
  resolveDisplayUrl,
  screenBounds,
  screenKey,
  screenLabel,
} from '../ext/displays/plan.js';
import { browserCandidates, cdpArgs, findBrowser, flagsArgs, seedBraveProfile, seedFirefoxProfile } from '../ext/displays/server/browsers.js';
import { chooseRunner, Manager } from '../ext/displays/server/manager.js';
import { parseScreensJson, parseXrandr } from '../ext/displays/server/screens.js';

const builtIn = normalizeScreen(
  {
    label: 'Built-in',
    left: 0,
    top: 0,
    width: 3024,
    height: 1964,
    availLeft: 0,
    availTop: 25,
    availWidth: 3024,
    availHeight: 1939,
    isPrimary: true,
    isInternal: true,
    devicePixelRatio: 2,
  },
  0,
);
const stage = normalizeScreen(
  {
    label: 'Stage',
    left: 3024,
    top: 0,
    width: 1920,
    height: 1080,
    availLeft: 3024,
    availTop: 0,
    availWidth: 1920,
    availHeight: 1080,
    isInternal: false,
  },
  1,
);

test('normalizePlan accepts a plan and drops malformed items', () => {
  const plan = normalizePlan({
    startDelayMs: 900,
    items: [
      { id: 'stage', name: 'Stage', url: '/ext/ograf/renderer.html?renderer=stage', screen: stage, mode: 'fullscreen', browser: 'edge', auto: true },
      { id: 'stage', name: 'duplicate id is kept; the backend handles keying' },
      { name: 'no id' },
      null,
    ],
  });
  assert.equal(plan.startDelayMs, 900);
  assert.deepEqual(plan.items.map((i) => i.id), ['stage']);
  assert.equal(plan.items[0].screen.label, 'Stage');
  assert.equal(plan.items[0].mode, 'fullscreen');
  assert.equal(plan.items[0].browser, 'edge');
  assert.equal(plan.items[0].runner, undefined, 'a saved per-window runner override is ignored');
  assert.equal(plan.items[0].auto, true);
});

test('normalizePlan falls back to safe defaults', () => {
  const plan = normalizePlan({ browser: 'netscape', mode: 'nope', startDelayMs: -3, items: 'no' });
  assert.equal(plan.startDelayMs, 0);
  assert.deepEqual(plan.items, []);
  const perWindow = normalizePlan({
    items: [
      { id: 'safari', browser: 'safari' },
      { id: 'kiosk', mode: 'kiosk' },
      { id: 'bad', browser: 'netscape', mode: 'nope' },
    ],
  });
  assert.equal(perWindow.items[0].browser, 'safari');
  assert.equal(perWindow.items[1].mode, 'kiosk');
  assert.equal(perWindow.items[2].browser, 'auto');
  assert.equal(perWindow.items[2].mode, 'fullscreen');
});

test('windows are channel records: the plan is them in order, a record never carries its id', () => {
  const plan = planFromChannels(
    [
      ['side', { name: 'Side', order: 2, url: '/b', mode: 'window' }],
      ['stage', { name: 'Stage', order: 1, url: '/a', screen: stage }],
      ['zz', { name: 'Unordered' }],
      ['bad', null],
    ],
    500,
  );
  assert.equal(plan.startDelayMs, 500);
  assert.deepEqual(plan.items.map((i) => i.id), ['stage', 'side', 'zz']);
  assert.equal(plan.items[0].screen.label, 'Stage');
  const rec = windowRecord(plan.items[1], 7);
  assert.equal(rec.id, undefined);
  assert.equal(rec.order, 7);
  assert.equal(rec.mode, 'window');
  assert.equal(planFromChannels([], undefined).startDelayMs, 350);
});

test('placement is CDP for Chromium except kiosk, the OS for other browsers', () => {
  const chromium = { kind: 'chromium' };
  const window = { mode: 'fullscreen' };
  assert.equal(chooseRunner(window, chromium), 'cdp');
  assert.equal(chooseRunner({ ...window, mode: 'window' }, chromium), 'cdp');
  assert.equal(chooseRunner({ ...window, mode: 'kiosk' }, chromium), 'flags', 'kiosk has no CDP path');
  assert.equal(chooseRunner(window, { kind: 'firefox' }), 'direct');
  assert.equal(chooseRunner(window, { kind: 'safari' }), 'direct');
  assert.equal(chooseRunner({ mode: 'kiosk' }, { kind: 'firefox' }), 'direct');
});

test('screenBounds uses the full screen for fullscreen/kiosk and the work area for a window', () => {
  assert.deepEqual(screenBounds(stage, 'fullscreen'), { left: 3024, top: 0, width: 1920, height: 1080, missing: false });
  assert.deepEqual(screenBounds(builtIn, 'window'), { left: 0, top: 25, width: 3024, height: 1939, missing: false });
  assert.deepEqual(screenBounds(null, 'fullscreen'), { left: 0, top: 0, width: 1920, height: 1080, missing: true });
});

test('exactScreen refuses to silently move a missing display, matchScreen falls back to the primary', () => {
  assert.equal(exactScreen({ ...stage, left: 9999 }, [builtIn, stage])?.label, 'Stage');
  assert.equal(exactScreen({ ...stage, label: 'Gone', left: 9999 }, [builtIn, stage]), null);
  assert.equal(matchScreen({ ...stage, label: 'Gone', left: 9999 }, [builtIn, stage])?.label, 'Stage');
  assert.equal(matchScreen({ ...stage, label: 'Gone', left: 9999, index: 99 }, [builtIn, stage])?.label, 'Built-in');
  assert.equal(screenKey(stage), 'Stage|3024|0|1920|1080');
});

test('normalizeScreens drops zero-size placeholders and orders displays left to right', () => {
  const list = normalizeScreens([
    { ...stage, index: 9 },
    { ...builtIn, index: 4 },
    { label: '', left: 0, top: 0, width: 0, height: 0 },
    null,
  ]);
  assert.deepEqual(list.map((s) => s.label), ['Built-in', 'Stage']);
  assert.deepEqual(list.map((s) => s.index), [0, 1]);
});

test('screenLabel uses a localized fallback without adding a second number', () => {
  assert.equal(screenLabel(stage, 'Displej 7'), 'Stage · 1920×1080');
  assert.equal(screenLabel({ ...stage, label: '' }, 'Displej 7'), 'Displej 7 · 1920×1080');
  assert.equal(screenLabel({ ...stage, label: '', index: 2 }), 'Display 3 · 1920×1080');
});

test('a new window prefers an unused external display over the built-in screen', () => {
  assert.equal(defaultScreen([builtIn, stage], [])?.label, 'Stage');
  assert.equal(defaultScreen([builtIn, stage], [{ id: 'one', screen: stage }])?.label, 'Built-in');
  assert.equal(defaultScreen([{ ...builtIn, isInternal: true }, { ...stage, isInternal: false }], [])?.label, 'Stage');
  assert.equal(defaultScreen([], []), null);
});

test('layoutScreens keeps negative and above-primary coordinates in one scaled map', () => {
  const left = normalizeScreen({ label: 'Left', left: -1920, top: 0, width: 1920, height: 1080 }, 0);
  const right = normalizeScreen({ label: 'Right', left: 0, top: 0, width: 1920, height: 1080, isPrimary: true }, 1);
  const layout = layoutScreens([left, right], { width: 600, height: 160, padding: 10 });
  assert.ok(layout.scale > 0 && layout.scale <= 1);
  assert.ok(layout.screens[0].x < layout.screens[1].x);
  assert.ok(layout.screens.every((s) => s.x >= 10 && s.x + s.w <= 590));
});

test('window URLs are same-origin paths or absolute http(s); other schemes are refused', () => {
  assert.equal(resolveDisplayUrl('/ext/lyrics/output.html', 'http://127.0.0.1:8080'), 'http://127.0.0.1:8080/ext/lyrics/output.html');
  assert.equal(resolveDisplayUrl('panel.html?panel=shell/clock', 'http://127.0.0.1:8080/'), 'http://127.0.0.1:8080/panel.html?panel=shell/clock');
  assert.equal(resolveDisplayUrl('https://example.test/x', 'http://127.0.0.1:8080'), 'https://example.test/x');
  assert.equal(resolveDisplayUrl('javascript:alert(1)', 'http://127.0.0.1:8080'), null);
  assert.equal(resolveDisplayUrl('file:///etc/passwd', 'http://127.0.0.1:8080'), null);
  assert.equal(resolveDisplayUrl('', 'http://127.0.0.1:8080'), null);
});

test('itemSignature changes only when the window must be recreated', () => {
  const item = { url: '/x', mode: 'fullscreen', screen: stage };
  assert.equal(itemSignature(item), itemSignature({ ...item, name: 'Renamed' }));
  assert.notEqual(itemSignature(item), itemSignature({ ...item, url: '/y' }));
  assert.notEqual(itemSignature(item), itemSignature({ ...item, mode: 'window' }));
  assert.notEqual(itemSignature(item), itemSignature({ ...item, browser: 'firefox' }));
  assert.notEqual(itemSignature(item), itemSignature({ ...item, screen: builtIn }));
});


test('flags runner builds per-window Chromium arguments', () => {
  const args = flagsArgs({ url: 'http://127.0.0.1:8080/x', screen: stage, mode: 'fullscreen', profile: '/tmp/p', id: 'stage', platform: 'darwin' });
  assert.ok(args.includes('--app=http://127.0.0.1:8080/x'));
  assert.ok(args.includes('--start-fullscreen'));
  assert.ok(args.includes('--window-position=3024,0'));
  assert.ok(args.includes('--window-size=1920,1080'));
  assert.ok(args.includes('--user-data-dir=/tmp/p'));
  assert.ok(args.includes('--use-mock-keychain'));

  const kiosk = flagsArgs({ url: 'http://x/y', screen: stage, mode: 'kiosk', profile: '/tmp/p', id: 'a', platform: 'linux' });
  assert.deepEqual(kiosk.slice(-2), ['--kiosk', 'http://x/y']);
  assert.ok(kiosk.includes('--class=studio-display-a'));
});

test('CDP runner launches one browser with no debugging port', () => {
  const args = cdpArgs({ profile: '/tmp/p', platform: 'darwin' });
  assert.ok(args.includes('--remote-debugging-pipe'));
  assert.ok(args.includes('--no-startup-window'));
  assert.ok(!args.some((a) => a.startsWith('--remote-debugging-port')));
  assert.ok(!args.includes('http://127.0.0.1:8080/x'));
});

test('a window exit reports the runner that owned the window', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-displays-exit-'));
  const manager = new Manager(
    { env: {}, log() {}, params: { set() {} } },
    { runDir: path.join(dir, 'run'), browsers: {} },
  );
  try {
    manager.running.set('safari', { item: {}, runner: 'direct', runtime: {} });
    manager.states.set('safari', { state: 'running', startedAt: Date.now() - 10_000 });
    manager.windowExited('safari', { code: 0 });
    assert.equal(manager.states.get('safari').runner, 'direct');

    manager.running.set('kiosk', { item: {}, runner: 'flags', runtime: {} });
    manager.states.set('kiosk', { state: 'running', startedAt: Date.now() - 10_000 });
    manager.windowExited('kiosk', { code: 0 });
    assert.equal(manager.states.get('kiosk').runner, 'flags');
  } finally {
    manager.stopped = true;
    clearTimeout(manager.statusTimer);
    await new Promise((resolve) => setTimeout(resolve, 20));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('browser detection honours STUDIO_BROWSER and reports an error when it is missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-displays-'));
  const fake = path.join(dir, 'chrome');
  fs.writeFileSync(fake, '#!/bin/sh\n');
  fs.chmodSync(fake, 0o755);
  try {
    const found = findBrowser('auto', { STUDIO_BROWSER: fake }, 'darwin');
    assert.equal(found.browser.id, 'custom');
    assert.equal(found.browser.path, fake);
    assert.equal(found.browser.kind, 'chromium');
    const missing = findBrowser('auto', { STUDIO_BROWSER: path.join(dir, 'nope') }, 'darwin');
    assert.equal(missing.error, 'browser-missing');
    assert.ok(browserCandidates('darwin').some((b) => b.id === 'chrome'));
    assert.ok(browserCandidates('darwin').some((b) => b.id === 'firefox' && b.kind === 'firefox'));
    assert.ok(browserCandidates('darwin').some((b) => b.id === 'safari' && b.kind === 'safari'));
    assert.deepEqual(BROWSERS.slice(-2), ['firefox', 'safari']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('native display probes normalize into the shared screen records', () => {
  const json = parseScreensJson(
    JSON.stringify([
      { label: 'Built-in', left: 0, top: 0, width: 1512, height: 982, availLeft: 0, availTop: 33, availWidth: 1512, availHeight: 949, isPrimary: true, isInternal: true, devicePixelRatio: 2 },
      { label: '', left: -1280, top: 0, width: 1280, height: 720, isPrimary: false, isInternal: false, devicePixelRatio: 1 },
    ]),
  );
  assert.equal(json.length, 2);
  assert.equal(json[1].left, -1280);
  assert.equal(json[1].availWidth, 1280, 'missing work area falls back to the full screen');

  const xrandr = parseXrandr(
    [
      'Screen 0: minimum 320 x 200, current 4480 x 1440, maximum 16384 x 16384',
      'eDP-1 connected primary 1920x1080+0+0 (normal left inverted right x axis y axis) 344mm x 194mm',
      'HDMI-1 connected 2560x1440+1920+0 (normal left inverted right x axis y axis) 597mm x 336mm',
    ].join('\n'),
  );
  assert.deepEqual(
    xrandr.map((s) => [s.label, s.left, s.top, s.width, s.height, s.isPrimary, s.isInternal]),
    [
      ['eDP-1', 0, 0, 1920, 1080, true, true],
      ['HDMI-1', 1920, 0, 2560, 1440, false, false],
    ],
  );
});

test('a Firefox profile skips the welcome/import wizard before the first start', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-firefox-profile-'));
  const profile = path.join(dir, 'profile');
  try {
    assert.equal(await seedFirefoxProfile(profile), true);
    const prefs = fs.readFileSync(path.join(profile, 'user.js'), 'utf8');
    assert.match(prefs, /browser\.aboutwelcome\.enabled", false/);
    assert.match(prefs, /browser\.shell\.checkDefaultBrowser", false/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a Brave profile acknowledges the P3A notice before the first start', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-brave-profile-'));
  const profile = path.join(dir, 'profile');
  const brave = { id: 'brave', name: 'Brave', path: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser' };
  try {
    assert.equal(await seedBraveProfile(profile, { id: 'chrome', name: 'Chrome', path: '/chrome' }), false);
    assert.equal(fs.existsSync(path.join(profile, 'Local State')), false);

    assert.equal(await seedBraveProfile(profile, brave), true);
    const state = JSON.parse(fs.readFileSync(path.join(profile, 'Local State'), 'utf8'));
    assert.equal(state.brave.p3a.notice_acknowledged, true);

    // Existing Local State content is preserved.
    fs.writeFileSync(
      path.join(profile, 'Local State'),
      JSON.stringify({ keep: 1, brave: { other: 2, p3a: { enabled: false } } }),
    );
    await seedBraveProfile(profile, brave);
    const merged = JSON.parse(fs.readFileSync(path.join(profile, 'Local State'), 'utf8'));
    assert.equal(merged.keep, 1);
    assert.equal(merged.brave.other, 2);
    assert.equal(merged.brave.p3a.enabled, false);
    assert.equal(merged.brave.p3a.notice_acknowledged, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
