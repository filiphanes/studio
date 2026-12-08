/** Finding the installed browsers, their command lines, and seeding fresh profiles (Brave, Firefox). */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { screenBounds } from '../plan.js';
import { exists } from './util.js';
import { isObj } from '../../../public/util.js';

const isBrave = (browser) =>
  !!browser && (browser.id === 'brave' || /brave/i.test(browser.name ?? '') || /brave/i.test(browser.path ?? ''));

/**
 * Brave shows its P3A ("completely private product analytics") infobar on every fresh profile, and
 * has no command-line switch for it. The displays runner deliberately uses a disposable profile per
 * window, so the bar would cover the output on every start. Acknowledge the notice in the profile's
 * `Local State` before the browser reads it — the same state as pressing OK once.
 */
export async function seedBraveProfile(profile, browser) {
  if (!isBrave(browser)) return false;
  const file = path.join(profile, 'Local State');
  try {
    await fsp.mkdir(profile, { recursive: true });
    let state = {};
    try {
      const parsed = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (isObj(parsed)) state = parsed;
    } catch {
      /* a new profile has no Local State yet */
    }
    const brave = isObj(state.brave) ? state.brave : (state.brave = {});
    const p3a = isObj(brave.p3a) ? brave.p3a : (brave.p3a = {});
    p3a.notice_acknowledged = true;
    await fsp.writeFile(file, JSON.stringify(state));
    return true;
  } catch {
    // A cosmetic infobar must never keep a show window from opening.
    return false;
  }
}

// ───────────────────────── browser discovery ─────────────────────────

const APP_PATHS = {
  darwin: {
    chrome: [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      `${os.homedir()}/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`,
    ],
    edge: [
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      `${os.homedir()}/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge`,
    ],
    chromium: [
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      `${os.homedir()}/Applications/Chromium.app/Contents/MacOS/Chromium`,
    ],
    brave: [
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      `${os.homedir()}/Applications/Brave Browser.app/Contents/MacOS/Brave Browser`,
    ],
    firefox: [
      '/Applications/Firefox.app/Contents/MacOS/firefox',
      `${os.homedir()}/Applications/Firefox.app/Contents/MacOS/firefox`,
    ],
    safari: ['/Applications/Safari.app/Contents/MacOS/Safari'],
  },
  win32: {
    chrome: [
      `${process.env['ProgramFiles'] ?? 'C:\\Program Files'}\\Google\\Chrome\\Application\\chrome.exe`,
      `${process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'}\\Google\\Chrome\\Application\\chrome.exe`,
      `${process.env['LOCALAPPDATA'] ?? ''}\\Google\\Chrome\\Application\\chrome.exe`,
    ],
    edge: [
      `${process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'}\\Microsoft\\Edge\\Application\\msedge.exe`,
      `${process.env['ProgramFiles'] ?? 'C:\\Program Files'}\\Microsoft\\Edge\\Application\\msedge.exe`,
      `${process.env['LOCALAPPDATA'] ?? ''}\\Microsoft\\Edge\\Application\\msedge.exe`,
    ],
    chromium: [
      `${process.env['LOCALAPPDATA'] ?? ''}\\Chromium\\Application\\chrome.exe`,
      `${process.env['ProgramFiles'] ?? 'C:\\Program Files'}\\Chromium\\Application\\chrome.exe`,
    ],
    brave: [
      `${process.env['ProgramFiles'] ?? 'C:\\Program Files'}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`,
      `${process.env['LOCALAPPDATA'] ?? ''}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`,
    ],
    firefox: [
      `${process.env['ProgramFiles'] ?? 'C:\\Program Files'}\\Mozilla Firefox\\firefox.exe`,
      `${process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'}\\Mozilla Firefox\\firefox.exe`,
      `${process.env['LOCALAPPDATA'] ?? ''}\\Mozilla Firefox\\firefox.exe`,
    ],
  },
  linux: {
    chrome: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome'],
    edge: ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable', '/opt/microsoft/msedge/msedge'],
    chromium: ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium', '/usr/lib/chromium/chromium'],
    brave: ['/usr/bin/brave-browser', '/usr/bin/brave', '/snap/bin/brave', '/opt/brave.com/brave/brave'],
    firefox: ['/usr/bin/firefox', '/usr/bin/firefox-esr', '/snap/bin/firefox', '/usr/lib/firefox/firefox'],
  },
};

const LINUX_NAMES = {
  chrome: ['google-chrome', 'google-chrome-stable'],
  edge: ['microsoft-edge', 'microsoft-edge-stable'],
  chromium: ['chromium', 'chromium-browser'],
  brave: ['brave-browser', 'brave'],
  firefox: ['firefox', 'firefox-esr'],
};

const BROWSER_NAMES = { chrome: 'Chrome', edge: 'Edge', chromium: 'Chromium', brave: 'Brave', firefox: 'Firefox', safari: 'Safari' };
const BROWSER_KINDS = { chrome: 'chromium', edge: 'chromium', chromium: 'chromium', brave: 'chromium', firefox: 'firefox', safari: 'safari' };

const kindOfBrowser = (id, path = '') => {
  if (BROWSER_KINDS[id]) return BROWSER_KINDS[id];
  if (/firefox/i.test(path)) return 'firefox';
  if (/safari/i.test(path)) return 'safari';
  return 'chromium';
};

function pathBins(names) {
  const dirs = String(process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  return names.flatMap((name) => dirs.map((dir) => path.join(dir, name)));
}

/** Ordered candidates for this OS: [{ id, name, kind, path }]. */
export function browserCandidates(platform = process.platform) {
  if (platform === 'linux') {
    return Object.entries(LINUX_NAMES).flatMap(([id, names]) =>
      [...pathBins(names), ...(APP_PATHS.linux[id] ?? [])].map((file) => ({
        id,
        name: BROWSER_NAMES[id],
        kind: kindOfBrowser(id, file),
        path: file,
      })),
    );
  }
  const paths = APP_PATHS[platform] ?? {};
  return Object.entries(paths).flatMap(([id, files]) =>
    files.map((file) => ({ id, name: BROWSER_NAMES[id], kind: kindOfBrowser(id, file), path: file })),
  );
}

/** Resolve one window's browser choice against what is installed (with a safe fallback). */
export function findBrowser(planBrowser = 'auto', env = process.env, platform = process.platform) {
  const custom = env.STUDIO_BROWSER;
  if (custom) {
    const file = custom.trim();
    if (!file || !exists(file)) return { error: 'browser-missing', custom: true, path: file };
    return {
      browser: { id: 'custom', name: path.basename(file), kind: kindOfBrowser('', file), path: file },
      custom: true,
      available: [],
    };
  }
  const all = browserCandidates(platform);
  const available = all.filter((b) => exists(b.path));
  // Deduplicate by id, keeping the first installed path.
  const seen = new Set();
  const browsers = available.filter((b) => (seen.has(b.id) ? false : (seen.add(b.id), true)));
  if (!browsers.length) return { error: 'browser-missing', available: [] };
  const wanted = planBrowser && planBrowser !== 'auto' ? browsers.find((b) => b.id === planBrowser) : null;
  return {
    browser: wanted ?? browsers[0],
    fallback: !!planBrowser && planBrowser !== 'auto' && !wanted,
    available: browsers,
  };
}

// ───────────────────────── browser arguments ─────────────────────────

const APP_FLAGS = [
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-infobars',
  '--disable-search-engine-choice-screen',
  '--hide-crash-restore-bubble',
  '--autoplay-policy=no-user-gesture-required',
  '--disable-features=Translate',
];

/** Flags for one window in the flags runner. Exported for tests. */
export function flagsArgs({ url, screen, mode, profile, id = 'window', platform = process.platform }) {
  const b = screenBounds(screen, mode);
  const args = [`--user-data-dir=${profile}`, ...APP_FLAGS];
  if (platform === 'darwin') args.push('--use-mock-keychain');
  if (platform === 'linux') {
    args.push('--password-store=basic');
    args.push(`--class=studio-display-${String(id).replace(/[^a-z0-9_-]/gi, '-')}`);
  }
  args.push(`--window-position=${Math.round(b.left)},${Math.round(b.top)}`);
  args.push(`--window-size=${Math.round(b.width)},${Math.round(b.height)}`);
  if (mode === 'kiosk') args.push('--kiosk', url);
  else {
    args.push(`--app=${url}`);
    if (mode === 'fullscreen') args.push('--start-fullscreen');
  }
  return args;
}

/** Flags for the CDP-controlled browser (one instance, windows created by CDP). Exported for tests. */
export function cdpArgs({ profile, platform = process.platform }) {
  const args = [
    '--remote-debugging-pipe',
    '--no-startup-window',
    `--user-data-dir=${profile}`,
    ...APP_FLAGS,
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
  ];
  if (platform === 'darwin') args.push('--use-mock-keychain');
  if (platform === 'linux') args.push('--password-store=basic');
  return args;
}

/** A fresh Firefox profile otherwise shows its welcome/import wizard over the output. */
export async function seedFirefoxProfile(profile) {
  try {
    await fsp.mkdir(profile, { recursive: true });
    const prefs = [
      'user_pref("browser.aboutwelcome.enabled", false);',
      'user_pref("browser.shell.checkDefaultBrowser", false);',
      'user_pref("browser.startup.homepage_override.mstone", "ignore");',
      'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
      'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
    ].join('\n');
    await fsp.writeFile(path.join(profile, 'user.js'), `${prefs}\n`);
    return true;
  } catch {
    return false;
  }
}
