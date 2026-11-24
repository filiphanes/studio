/**
 * Display plan and screen helpers, shared by the built-in Displays panel and the
 * `ext/displays` backend. Pure: no DOM, no bus, no Node APIs, so both runtimes can import it.
 *
 * A plan lives in KV `config.displays.plan`:
 *
 *   { startDelayMs, items: [{ id, name, url, screen, mode: 'fullscreen' | 'kiosk' | 'window',
 *                             browser: 'auto' | 'chrome' | …, runner: 'auto' | 'cdp' | 'flags', auto }] }
 *
 * Browser belongs to each window: other window types will not use it. `runner` is an advanced
 * override; 'auto' uses CDP for Chromium windows and falls back to flags when placement fails. On
 * boot the backend opens every item with `auto` checked. Older plans with plan-wide `browser`/`runner`
 * are migrated to their items.
 *
 * `screen` is a plain copy of a screen record: by default one reported by the displays backend over
 * CDP (`Emulation.getScreenInfos`), so it is always the hub machine's real display; the panel falls
 * back to a ScreenDetailed record (Window Management API) when the backend is unavailable.
 * Coordinates are DIP, relative to the multi-screen origin, and are exactly what the backend passes
 * to Chrome (window bounds or --window-position).
 */

export const VERSION = '1.0.0';

export const MODES = ['fullscreen', 'kiosk', 'window'];
export const BROWSERS = ['auto', 'chrome', 'edge', 'chromium', 'brave', 'firefox', 'safari'];
export const RUNNERS = ['auto', 'cdp', 'flags'];

export const DEFAULT_PLAN = {
  startDelayMs: 350,
  items: [],
};

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const num = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const str = (v, max = 200) => String(v ?? '').slice(0, max);

/** localhost / 127.0.0.1 / [::1] — where the Window Management API is available without HTTPS. */
export const isLocalHost = (host = globalThis.location?.hostname ?? '') => {
  const h = String(host).toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
};

export const supportsScreens = () =>
  typeof globalThis.window !== 'undefined' && 'getScreenDetails' in globalThis.window && globalThis.isSecureContext !== false;

/** One screen record (ScreenDetailed or CDP ScreenInfo) → a plain, serializable record. */
export function normalizeScreen(screen, index = 0) {
  const s = screen ?? {};
  const left = num(s.left, 0);
  const top = num(s.top, 0);
  const width = Math.max(1, num(s.width, 1920));
  const height = Math.max(1, num(s.height, 1080));
  return {
    label: str(s.label, 80),
    index: num(s.index, index),
    left,
    top,
    width,
    height,
    availLeft: num(s.availLeft, left),
    availTop: num(s.availTop, top),
    availWidth: Math.max(1, num(s.availWidth, width)),
    availHeight: Math.max(1, num(s.availHeight, height)),
    isPrimary: !!s.isPrimary,
    isInternal: !!s.isInternal,
    devicePixelRatio: num(s.devicePixelRatio, 1),
  };
}

/**
 * A list of screens (Window Management API or CDP `Emulation.getScreenInfos`) → normalized records,
 * left to right. Zero-size placeholder records (some browsers expose one before screen info is
 * ready) are dropped; a display must at least have a measurable area.
 */
export function normalizeScreens(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    if (!isObject(raw)) continue;
    const width = Number(raw.width);
    const height = Number(raw.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) continue;
    out.push(normalizeScreen(raw, out.length));
  }
  out.sort((a, b) => a.left - b.left || a.top - b.top);
  return out.map((screen, index) => ({ ...screen, index }));
}

/** Ask for the screen list; the caller handles permission denial and the permission prompt. */
export async function requestScreens() {
  if (!supportsScreens()) throw new Error('window-management-unavailable');
  const details = await globalThis.window.getScreenDetails();
  return { details, screens: normalizeScreens([...details.screens]) };
}

/** "Stage · 1920×1080"; an empty platform label falls back to the caller's localized name. */
export function screenLabel(screen, fallback = '') {
  const s = screen ?? {};
  const name = s.label || fallback || `Display ${num(s.index, 0) + 1}`;
  return `${name} · ${Math.round(num(s.width, 1920))}×${Math.round(num(s.height, 1080))}`;
}

export function screenKey(screen) {
  const s = screen ?? {};
  return [s.label ?? '', num(s.left, 0), num(s.top, 0), num(s.width, 1920), num(s.height, 1080)].join('|');
}

/**
 * The display a new window should open on: an unused external monitor first (the show output is
 * almost never the laptop's own screen), then any unused display, then the primary, then the first.
 */
export function defaultScreen(screens, items = []) {
  const list = (Array.isArray(screens) ? screens : []).filter(Boolean);
  if (!list.length) return null;
  const used = new Set(
    (Array.isArray(items) ? items : []).filter((item) => item?.screen).map((item) => screenKey(item.screen)),
  );
  const unused = list.filter((screen) => !used.has(screenKey(screen)));
  return (
    unused.find((screen) => screen.isInternal === false) ??
    unused[0] ??
    list.find((screen) => screen.isPrimary) ??
    list[0] ??
    null
  );
}

/** The detected screen a saved record refers to, or null (no primary fallback). */
export function exactScreen(saved, screens) {
  if (!saved || !Array.isArray(screens) || !screens.length) return null;
  const same = (a, b) => a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;
  if (saved.label) {
    const labelled = screens.find((s) => s.label === saved.label && same(s, saved));
    if (labelled) return labelled;
    const byLabel = screens.find((s) => s.label === saved.label && s.width === saved.width && s.height === saved.height);
    if (byLabel) return byLabel;
  }
  return screens.find((s) => same(s, saved)) ?? null;
}

/** Exact geometry + label, then label + size, then index + size, then the primary screen. */
export function matchScreen(saved, screens) {
  if (!saved || !Array.isArray(screens) || !screens.length) return null;
  const found = exactScreen(saved, screens);
  if (found) return found;
  const byIndex = screens.find((s) => s.index === saved.index && s.width === saved.width && s.height === saved.height);
  if (byIndex) return byIndex;
  return screens.find((s) => s.isPrimary) ?? screens[0];
}

/** Window/geometry a window uses, in the coordinates Chrome expects. */
export function screenBounds(screen, mode = 'fullscreen') {
  if (!screen) return { left: 0, top: 0, width: 1920, height: 1080, missing: true };
  const windowed = mode === 'window';
  return {
    left: num(windowed ? screen.availLeft : screen.left, 0),
    top: num(windowed ? screen.availTop : screen.top, 0),
    width: num(windowed ? screen.availWidth : screen.width, 1920),
    height: num(windowed ? screen.availHeight : screen.height, 1080),
    missing: false,
  };
}

/** A scaled snapshot of the physical arrangement for the panel's screen map. */
export function layoutScreens(screens, { width = 640, height = 160, padding = 10, maxScale = 1 } = {}) {
  const list = (Array.isArray(screens) ? screens : []).filter(Boolean);
  if (!list.length) return { scale: 1, width: 0, height: 0, screens: [] };
  const minX = Math.min(...list.map((s) => s.left));
  const minY = Math.min(...list.map((s) => s.top));
  const maxX = Math.max(...list.map((s) => s.left + s.width));
  const maxY = Math.max(...list.map((s) => s.top + s.height));
  const boxW = Math.max(1, width - padding * 2);
  const boxH = Math.max(1, height - padding * 2);
  const scale = Math.max(0.02, Math.min(boxW / Math.max(1, maxX - minX), boxH / Math.max(1, maxY - minY), maxScale));
  const offX = padding + (boxW - (maxX - minX) * scale) / 2;
  const offY = padding + (boxH - (maxY - minY) * scale) / 2;
  return {
    scale,
    width: (maxX - minX) * scale,
    height: (maxY - minY) * scale,
    screens: list.map((s) => ({
      screen: s,
      x: offX + (s.left - minX) * scale,
      y: offY + (s.top - minY) * scale,
      w: Math.max(1, s.width * scale),
      h: Math.max(1, s.height * scale),
    })),
  };
}

export function normalizeItem(raw, index = 0, fallback = {}) {
  if (!isObject(raw)) return null;
  const id = str(raw.id, 64).trim();
  if (!id) return null;
  return {
    id,
    name: str(raw.name, 60).trim() || id || `Window ${index + 1}`,
    url: str(raw.url, 2000).trim(),
    screen: isObject(raw.screen) ? normalizeScreen(raw.screen, raw.screen.index ?? index) : null,
    mode: MODES.includes(raw.mode) ? raw.mode : 'fullscreen',
    browser: BROWSERS.includes(raw.browser) ? raw.browser : fallback.browser ?? 'auto',
    runner: RUNNERS.includes(raw.runner) ? raw.runner : fallback.runner ?? 'auto',
    auto: raw.auto !== false,
  };
}

export function normalizePlan(raw) {
  const p = isObject(raw) ? raw : {};
  // Older plans kept these two on the plan; migrate them to windows that have no own choice.
  const fallback = {
    browser: BROWSERS.includes(p.browser) ? p.browser : 'auto',
    // The old default 'cdp' becomes 'auto' (same behavior, plus a flags fallback); keep 'flags'.
    runner: p.runner === 'flags' ? 'flags' : 'auto',
  };
  const seen = new Set();
  const items = (Array.isArray(p.items) ? p.items.map((item, index) => normalizeItem(item, index, fallback)).filter(Boolean) : []).filter((item) =>
    seen.has(item.id) ? false : (seen.add(item.id), true),
  );
  return {
    startDelayMs: Math.min(10_000, Math.max(0, num(p.startDelayMs, DEFAULT_PLAN.startDelayMs))),
    items,
  };
}

/** Only http(s) URLs are window targets; a path is resolved against the hub's own base URL. */
export function resolveDisplayUrl(url, base) {
  const raw = str(url, 2000).trim();
  if (!raw) return null;
  try {
    const b = base || globalThis.location?.origin;
    if (!b) return null;
    const u = new URL(raw, b);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

/** The parts that force a window restart when they change. */
export function itemSignature(item) {
  const b = screenBounds(item?.screen, item?.mode);
  return JSON.stringify([
    item?.url ?? '',
    item?.mode ?? 'fullscreen',
    item?.browser ?? 'auto',
    item?.runner ?? 'cdp',
    b.left,
    b.top,
    b.width,
    b.height,
  ]);
}

export function slug(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

export function nextId(name, items) {
  const base = slug(name) || 'window';
  const taken = new Set((items ?? []).map((i) => i.id));
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const id = `${base}-${n}`;
    if (!taken.has(id)) return id;
  }
}
