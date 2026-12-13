/**
 * Window plan and screen helpers, shared by the Browser windows panel (panels/windows.js) and the
 * backend. Pure: no DOM, no bus, no Node APIs, so both runtimes can import it.
 *
 * Each window is a document `config/browser-windows/<id>`, written by any station (the last write wins), so two
 * operators editing different windows never overwrite each other:
 *
 *   { name, machine, order, url, screen, mode: 'fullscreen' | 'kiosk' | 'window',
 *     browser: 'auto' | 'chrome' | …, auto }
 *
 * `machine` names the agent whose machine shows the window: the extension runs one instance on every agent
 * (manifest "instances": "agent"), and each opens only its own windows. Its plan is those windows in order plus
 * `startDelayMs` from the manifest config:
 * planFromWindows(entries, config.startDelayMs, ctx.instance) → { startDelayMs, items: [{ id, …window }] }.
 *
 * Browser belongs to each window: other window types will not use it. Placement is automatic:
 * CDP for Chromium windows (flags when placement fails or in kiosk mode), the OS for Safari and
 * Firefox. On boot the backend opens every item with `auto` checked.
 *
 * `screen` is a plain copy of a screen record: by default one its machine's instance reported over CDP
 * (`Emulation.getScreenInfos`, in `browser-windows/<machine>/status#screens`), so it is that machine's real
 * display; the panel falls back to a ScreenDetailed record (Window Management API) for the station's own
 * machine when its instance is not running. Coordinates are DIP, relative to the multi-screen origin, and are
 * exactly what the backend passes to Chrome (window bounds or --window-position).
 */

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

export const MODES = ['fullscreen', 'kiosk', 'window'];
export const BROWSERS = ['auto', 'chrome', 'edge', 'chromium', 'brave', 'firefox', 'safari'];

export const DEFAULT_PLAN = {
  startDelayMs: 350,
  items: [],
};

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
    if (!isObj(raw)) continue;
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

export function normalizeItem(raw, index = 0) {
  if (!isObj(raw)) return null;
  const id = str(raw.id, 64).trim();
  if (!id) return null;
  return {
    id,
    name: str(raw.name, 60).trim() || id || `Window ${index + 1}`,
    machine: str(raw.machine, 64).trim(),
    url: str(raw.url, 2000).trim(),
    screen: isObj(raw.screen) ? normalizeScreen(raw.screen, raw.screen.index ?? index) : null,
    mode: MODES.includes(raw.mode) ? raw.mode : 'fullscreen',
    browser: BROWSERS.includes(raw.browser) ? raw.browser : 'auto',
    auto: raw.auto !== false,
  };
}

export function normalizePlan(raw) {
  const p = isObj(raw) ? raw : {};
  const seen = new Set();
  const items = (Array.isArray(p.items) ? p.items.map((item, index) => normalizeItem(item, index)).filter(Boolean) : []).filter((item) =>
    seen.has(item.id) ? false : (seen.add(item.id), true),
  );
  return {
    startDelayMs: Math.min(10_000, Math.max(0, num(p.startDelayMs, DEFAULT_PLAN.startDelayMs))),
    items,
  };
}

/**
 * Window documents ([[id, record]]) → the plan, ordered by `order`, then name. With `machine`, only the windows
 * that name it: what that machine's instance opens.
 */
export function planFromWindows(entries, startDelayMs, machine) {
  const list = (Array.isArray(entries) ? entries : []).filter(([, rec]) => isObj(rec) && (machine == null || rec.machine === machine));
  list.sort(([a, x], [b, y]) => num(x.order, Infinity) - num(y.order, Infinity) || str(x.name || a).localeCompare(str(y.name || b)));
  return normalizePlan({ startDelayMs, items: list.map(([id, rec]) => ({ ...rec, id })) });
}

/** A plan item → its document (the id is the key). */
export function windowRecord(item, order) {
  const { id: _id, ...rec } = normalizeItem(item) ?? {};
  return { ...rec, order: num(order, num(item?.order, 0)) };
}

/** The parts that force a window restart when they change. */
export function itemSignature(item) {
  const b = screenBounds(item?.screen, item?.mode);
  return JSON.stringify([
    item?.url ?? '',
    item?.mode ?? 'fullscreen',
    item?.browser ?? 'auto',
    b.left,
    b.top,
    b.width,
    b.height,
  ]);
}
