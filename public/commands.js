/**
 * Command registry, shared by the shell and every extension frontend.
 * Import-mapped as `@studio/commands` and passed to panels as `ctx.commands`.
 *
 *   Commands   { id, keys:[combo], scope:'global'|'panel' }.
 *              The things a station operator can do: "Hide / show lyrics", "Next verse", "Blackout", "Maximize area".
 *              Extensions declare theirs in their manifests; panel-ctx.js defines them while the backend is online, so
 *              they are listed even when no panel is open; the shell and panels define their own with define(). Titles and descriptions are
 *              locale keys `commands.<id>[.description]` in the extension's catalog, not data in KV.
 *   Handlers   handle(id, fn, { element, extension }) attaches the behaviour (ctx.commands.handle scopes it to
 *              the panel). A backend command's fallback is a request on `<ext>/@command/<id>`, which the
 *              extension backend serves: its reply confirms the command, a failure is toasted. A panel supplies
 *              context (the selected channel/source) with context(fn, { element }), which the fallback receives
 *              as its argument; a panel-scoped key only reaches the handler of its own extension.
 *   Running    run(id) performs a command from anywhere (buttons, the Commands panel, other code). It prefers the
 *              focused or most recently used panel's handler, then the backend fallback.
 *   Shortcuts  keys are bindings of commands. `keys` in the definition are the defaults; user overrides live in KV
 *              `keymap/<command id>` = [combo] (one key per overridden command; [] unbinds it, no key = the defaults),
 *              wired with setOverride()/setPersist(). A key press runs the command:
 *              'global' commands anywhere except while typing, 'panel' commands only when focus is inside the panel
 *              that handles them. When two commands share a combo, the more specific binding wins: the focused
 *              panel's, then the last-used panel's while focus is on shell chrome, then a global fallback.
 *
 *              A panel that uses the arrow keys itself (it turns a view, it nudges a shape) has `data-arrows` on its
 *              .panel-root: there they are not the shortcuts of panel-scoped commands, and a held one repeats.
 *
 *              One press is one run: a held key repeats only while typing. A command with `yields: true` (undo) leaves its key to
 *              a text field that was typed in since it got the focus: there the browser takes back the typing.
 *
 * Combos are lowercase, modifiers first: "h", "shift+arrowright", "ctrl+space", "alt+1". A letter is the one on the key:
 * Ctrl+Z is the key marked Z on a QWERTZ keyboard too. Where the key gives no Latin letter (Alt, Cyrillic), it is its place on
 * a US keyboard, and so is a digit.
 */
const commands = new Map(); // id → { meta, handlers: Set<{ fn, element }> }
let overrides = {};
let persist = null;
const listeners = new Set();
const lastUsed = new WeakMap(); // element → timestamp of last interaction
const contexts = new WeakMap(); // .panel-root → () => arg for the panel's backend commands
// Element-scoped handlers whose element is not a .panel-root (a panel's tally button, shell chrome). A
// pointerdown on a panel marks its root once; only these need their own contains() check.
const customElements = new Map(); // element → number of handlers using it
let lastPanel = null; // the panel element the operator last interacted with
export const state = { capturing: false };

const notify = () => listeners.forEach((fn) => fn());
export const onChange = (fn) => (listeners.add(fn), () => listeners.delete(fn));

/** Declare (or update) a command's metadata. */
export function define(meta) {
  if (!meta?.id) return;
  const a = commands.get(meta.id) ?? { meta: {}, handlers: new Set() };
  a.meta = { scope: 'global', keys: [], ...a.meta, ...meta };
  commands.set(meta.id, a);
  notify();
}

export function undefine(id) {
  const a = commands.get(id);
  if (a && !a.handlers.size) {
    commands.delete(id);
    notify();
  }
}

/** Attach a handler; fn(event, combo, arg). `event`/`combo` are null when the command is run() directly. Returns an unregister function. */
export function handle(id, fn, { element = null, extension = null } = {}) {
  if (!commands.has(id)) define({ id, title: id });
  const h = { fn, element, extension };
  commands.get(id).handlers.add(h);
  const custom = element && !element.classList?.contains('panel-root');
  if (custom) customElements.set(element, (customElements.get(element) ?? 0) + 1);
  return () => {
    if (!commands.get(id)?.handlers.delete(h)) return;
    if (!custom) return;
    const n = (customElements.get(element) ?? 1) - 1;
    if (n > 0) customElements.set(element, n);
    else customElements.delete(element);
  };
}

/** Where a panel's backend command gets its argument (its selected channel/source). */
export function context(fn, { element = null } = {}) {
  if (!element) return () => {};
  contexts.set(element, fn);
  return () => contexts.delete(element);
}

export const has = (id) => commands.has(id);
export const get = (id) => commands.get(id)?.meta ?? null;

export const keysFor = (id) => overrides[id] ?? commands.get(id)?.meta.keys ?? [];
export const isOverridden = (id) => Object.hasOwn(overrides, id);

/** Override one command's keys (null: back to its defaults; []: deliberately unbound). */
export function setKeys(id, keys) {
  setOverride(id, keys === null ? undefined : [...new Set(keys)]);
  persist?.(id, keys === null ? null : overrides[id]);
}

export const resetAll = () => {
  for (const id of Object.keys(overrides)) setKeys(id, null);
};

/** The shell feeds one stored override in (undefined: none) and provides persist(id, keys | null). */
export function setOverride(id, keys) {
  const next = { ...overrides };
  if (Array.isArray(keys)) next[id] = keys.map((k) => String(k).toLowerCase());
  else delete next[id];
  overrides = next;
  notify();
}
export const setPersist = (fn) => (persist = fn);

/** All commands: { ...meta, keys (effective), defaultKeys, active (something can run it right now) }. */
export const list = () => [...commands.values()].map((a) => ({ ...a.meta, keys: keysFor(a.meta.id), defaultKeys: a.meta.keys ?? [], active: a.handlers.size > 0 }));

/** Other commands sharing a combo whose scopes can collide. */
export function conflicts(id, combo) {
  const me = commands.get(id)?.meta;
  return list().filter((c) => c.id !== id && c.keys.includes(combo) && (c.scope === 'global' || me?.scope === 'global' || c.group === me?.group));
}

const MOD_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock']);
const KEY_NAMES = { ' ': 'space', Spacebar: 'space', Esc: 'escape' };

/** "ctrl+shift+k" from a KeyboardEvent, or null for a lone modifier. */
export function comboFromEvent(e) {
  if (MOD_KEYS.has(e.key)) return null;
  let key = KEY_NAMES[e.key] ?? e.key.toLowerCase();
  if (/^Key[A-Z]$/.test(e.code)) key = /^[a-z]$/.test(key) ? key : e.code.slice(3).toLowerCase();
  else if (/^Digit\d$/.test(e.code)) key = e.code.slice(5);
  const mods = [e.ctrlKey && 'ctrl', e.metaKey && 'meta', e.altKey && 'alt', e.shiftKey && 'shift'].filter(Boolean);
  return [...mods, key].join('+');
}

export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const PRETTY = { arrowup: '↑', arrowdown: '↓', arrowleft: '←', arrowright: '→', space: 'Space', escape: 'Esc', enter: 'Enter', pageup: 'PgUp', pagedown: 'PgDn', backspace: '⌫', delete: 'Del', tab: 'Tab' };
const MODS = isMac ? { ctrl: '⌃', meta: '⌘', alt: '⌥', shift: '⇧' } : { ctrl: 'Ctrl+', meta: 'Win+', alt: 'Alt+', shift: 'Shift+' };

export function format(combo) {
  const parts = combo.split('+');
  const key = parts.pop();
  return parts.map((m) => MODS[m] ?? `${m}+`).join('') + (PRETTY[key] ?? (key.length === 1 ? key.toUpperCase() : key));
}

/** A button tooltip with its command's live shortcut: `Next (→)`; the label alone when it has no key.
 *  Panels read it on every commands.onChange so a keymap.<id> override updates the tooltip. */
export function titleFor(label, id) {
  const key = keysFor(id)[0];
  return key ? `${label} (${format(key)})` : label;
}

/** A dropdown opened with the pointer and closed again: it keeps the focus, but the keys are the shortcuts' (BLANK). */
const restingSelect = (el) => {
  if (el.tagName !== 'SELECT' || !el.dataset || !('pointer' in el.dataset)) return false;
  try {
    return !el.matches(':open');
  } catch {
    return false; // a browser without :open: it may be open, so its keys stay its own
  }
};
/** What keeps the focus after the pointer: marked with `data-pointer` until it loses it (install). */
const KEEPS_FOCUS = /^(SELECT|SC-FADER|SC-KNOB)$/;
/** A level reached with the keyboard keeps the keys that move it. One that was dragged with the pointer leaves them to the shortcuts (NEXT). */
const levelKey = (el, key) => /^SC-(FADER|KNOB)$/.test(el?.tagName) && !('pointer' in el.dataset) && /^(Arrow|Page|Home$|End$)/.test(key);
const typingTarget = (el) => el && ((/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !restingSelect(el)) || el.isContentEditable);

/** A field with a caret, where the browser itself can take back what was typed. */
export const isTextField = (el) => !!el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && /^(text|search|url|tel|email|password|number)$/.test(el.type)) || el.isContentEditable === true);
let typedIn = null; // the text field somebody typed in since it got the focus

const panelOf = (el) => el?.closest?.('.panel-root') ?? null;
/** An arrow key in a panel that uses them itself (`data-arrows`), also while the focus is on shell chrome. */
const ownArrow = (e) => /^Arrow/.test(e.key) && !e.ctrlKey && !e.altKey && !e.metaKey && 'arrows' in ((panelOf(e.target) ?? lastPanel)?.dataset ?? {});

/** The backend command's handler, for a key pressed in a panel of that extension: no other panel's key reaches it. */
const backendFallback = (hs, panel, extension) =>
  (extension && panel?.dataset.extension === extension ? hs.find((h) => !h.element && h.extension === extension) : null) ?? null;

/** Which handler should run: the focused panel's, else the most recently used panel's, else an element-less fallback. */
function pickHandler(a, scope) {
  const focused = document.activeElement;
  const hs = [...a.handlers];
  const inFocus = hs.find((h) => h.element?.contains(focused));
  if (inFocus) return inFocus;
  if (scope === 'global') return hs.filter((h) => !h.element || h.element.isConnected).sort((x, y) => (lastUsed.get(y.element) ?? 0) - (lastUsed.get(x.element) ?? 0))[0] ?? null;
  // Panel scope: focus often sits on shell chrome after a mouse click — a pane-header button, the system
  // bar, the page body (a plain div never takes focus). The panel the operator last used keeps its keys (it is the
  // one with the frame), and no other panel gets them. A handler of an element inside a panel needs the focus.
  const focusedPanel = panelOf(focused);
  if (!focusedPanel) {
    const last = lastPanel?.isConnected && hs.find((h) => h.element === lastPanel);
    if (last) return last;
  }
  // No element handler: the panel's own backend command is the fallback (and only its own extension's).
  return backendFallback(hs, focusedPanel ?? lastPanel, a.meta.extension);
}

function invoke(a, h, e, combo, arg) {
  try {
    const out = h.fn(e, combo, arg);
    out?.catch?.((err) => console.error(`[commands] ${a.meta.id} failed`, err));
  } catch (err) {
    console.error(`[commands] ${a.meta.id} failed`, err);
  }
}

/** How specifically a handler belongs to where the operator is: 2 = inside the focused panel, 1 = the
 *  last-used panel while focus is on shell chrome, 0 = a global fallback. A shared combo resolves to the
 *  highest rank, so a focused panel's Space (NEXT) is not stolen by a global one (GO) defined first. */
function handlerRank(h) {
  const focused = document.activeElement;
  if (h.element?.contains(focused)) return 2;
  const focusedPanel = panelOf(focused);
  if (!h.element && h.extension && (focusedPanel ?? lastPanel)?.dataset.extension === h.extension) return focusedPanel ? 2 : 1;
  if (!focusedPanel && h.element?.isConnected) return 1;
  return 0;
}

/** Perform a command now, whatever its scope. Returns true when something handled it. */
export function run(id, arg) {
  const a = commands.get(id);
  const h = a && pickHandler(a, 'global');
  if (!h) return false;
  invoke(a, h, null, null, arg);
  return true;
}

/** Seed "most recently used" for a panel (the engine marks the focused pane's panel, so panel-scoped keys
 *  work right after loading a station, before the first click). */
export const markUsed = (element) => {
  if (!(element instanceof Element)) return;
  lastUsed.set(element, performance.now());
  const next = panelOf(element);
  // The pane holding that panel is marked .is-current (styles.css frames it), so the operator sees where keys go.
  if (next !== lastPanel) {
    lastPanel?.closest('.pane')?.classList.remove('is-current');
    next?.closest('.pane')?.classList.add('is-current');
  }
  lastPanel = next;
};

let installed = false;
/** Start listening for key presses (the shell calls this once). */
export function install() {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  window.addEventListener(
    'pointerdown',
    (e) => {
      if (KEEPS_FOCUS.test(e.target?.tagName)) e.target.dataset.pointer = '';
      markUsed(panelOf(e.target));
      for (const element of customElements.keys()) if (element.contains(e.target)) lastUsed.set(element, performance.now());
    },
    true,
  );
  window.addEventListener('focusout', (e) => KEEPS_FOCUS.test(e.target?.tagName) && delete e.target.dataset.pointer, true);
  window.addEventListener('focusout', (e) => e.target === typedIn && (typedIn = null), true);
  window.addEventListener('input', (e) => e.isTrusted && isTextField(e.target) && (typedIn = e.target), true);
  // Tabbing into a panel makes it the current one too (keyboard-only operation).
  window.addEventListener('focusin', (e) => markUsed(panelOf(e.target)), true);
  window.addEventListener(
    'keydown',
    (e) => {
      if (state.capturing || e.defaultPrevented || e.isComposing) return;
      const t = e.target;
      // While typing, only chorded shortcuts (Ctrl/Alt/Meta) apply; never while a menu is open (a context menu
      // leaves the focus on its item, and its Esc and arrows are the menu's). One that only follows the pointer
      // (the list of problems) takes no keys.
      if (((typingTarget(t) || levelKey(t, e.key)) && !e.ctrlKey && !e.altKey && !e.metaKey) || t?.closest?.('.picker') || document.querySelector?.('.picker:popover-open:not(.on-hover)')) return;
      // A key held on a button or a row presses it once, not at the keyboard's repeat rate.
      if (e.repeat && e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const combo = comboFromEvent(e);
      if (!combo) return;
      let best = null;
      let bestRank = -1;
      const own = ownArrow(e);
      for (const a of commands.values()) {
        if (!keysFor(a.meta.id).includes(combo) || (own && a.meta.scope === 'panel') || (a.meta.yields && t && t === typedIn)) continue;
        const h = pickHandler(a, a.meta.scope);
        if (!h) continue;
        const rank = handlerRank(h);
        if (rank <= bestRank) continue;
        best = { a, h };
        bestRank = rank;
        if (rank === 2) break; // nothing is more specific than the focused panel
      }
      if (!best) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return; // held: GO, NEXT and BLANK run once per press (the key still does not scroll or click)
      // A backend fallback gets the panel's context (its selected channel/source) as the argument.
      const panel = panelOf(e.target) ?? lastPanel;
      const arg = !best.h.element && panel && best.h.extension === panel.dataset.extension ? contexts.get(panel)?.() : undefined;
      invoke(best.a, best.h, e, combo, arg);
    },
    true,
  );
}
