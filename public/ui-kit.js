/**
 * Studio UI kit. Import-mapped as `@studio/ui-kit`, so the shell and every panel share one instance.
 *
 * Helpers:   h(tag, props, ...children), rafThrottle(fn), clamp(), fmtNum()
 * Icons:     icon(name) / iconEl(value) — the one monochrome line set for every panel and action
 * Components: Btn(), IconBtn(), Field(), Card(), Grid(), Select()
 * Dialogs:   promptDialog() / confirmDialog() — native <dialog>, non-blocking
 * Popovers:  openMenu() / closeMenu(), placePicker(), pickerDismissed(), autocomplete()
 * Drag&drop: cueDrag() / hasCueDrop() / cueDrop() — offer content (a song, a media file, a graphic)
 *            to the Rundown, which turns the dropped cue-item payload into a cue
 * Channels:  channelPicker(ctx, { ext, value, onChange, … })
 * Elements:  <sc-fader>  smooth broadcast fader (vertical | horizontal)
 *            <sc-meter>  segmented level meter with peak hold
 *            <sc-toggle> tally-style latching or momentary button
 *            <sc-led>    status lamp
 *
 * Components use Shadow DOM and read the shell's CSS custom properties
 * (--accent, --text, --mono …). Those inherit into shadow roots, so remote
 * extensions get the shell theme automatically.
 */
import van from 'vanjs-core';
import { icon, iconEl, ICON_NAMES } from './icons.js';

export { icon, iconEl, ICON_NAMES };
const PROPS = new Set(['value', 'checked', 'disabled', 'hidden', 'selected', 'textContent', 'htmlFor', 'tabIndex', 'type', 'placeholder', 'min', 'max', 'step']);

/** A tiny shared selection store (the one deliberate module-level state a panel page may keep). */
export function createStore(initial = {}, { onSet } = {}) {
  let value = { ...initial };
  const subs = new Set();
  return {
    get: () => ({ ...value }),
    set(patch) {
      Object.assign(value, patch);
      onSet?.(value, patch);
      for (const fn of [...subs]) fn({ ...value });
    },
    on(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
  };
}

/** Add one panel stylesheet to the document, once per id (a remount must not duplicate it). */
export function injectCss(id, css) {
  if (document.getElementById(id)) return;
  const style = document.createElement('style');
  style.id = id;
  style.textContent = css;
  document.head.append(style);
}

/** Hyperscript: h('div', { class:'x', onclick: fn, style:{…}, dataset:{…} }, child, [children]) */
export function h(tag, props, ...children) {
  const el = typeof tag === 'string' ? document.createElement(tag) : tag;
  if (props != null && (typeof props !== 'object' || props instanceof Node || Array.isArray(props))) {
    children.unshift(props);
    props = null;
  }
  let deferredValue;
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k === 'class' || k === 'className') el.className = Array.isArray(v) ? v.filter(Boolean).join(' ') : v;
    else if (k === 'style') {
      if (typeof v === 'string') el.style.cssText = v;
      else for (const [sk, sv] of Object.entries(v)) sk.startsWith('--') ? el.style.setProperty(sk, sv) : (el.style[sk] = sv);
    } else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value' && el.tagName === 'SELECT') deferredValue = v;
    else if (PROPS.has(k) && !el.tagName.includes('-')) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  if (deferredValue !== undefined) el.value = deferredValue;
  return el;
}

export const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));

/** Join truthy class names: cx('a', cond && 'b') → "a b". */
export const cx = (...xs) => xs.filter(Boolean).join(' ');

// ───────────────────────── popover pickers ─────────────────────────

let activePicker = null;
const pickerDismissals = new WeakMap();
const hasFocusgroup = typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype;

/** True while any picker opened with `openMenu` is open (the layout engine uses it to keep Esc local). */
export const pickerMenuOpen = () => !!activePicker;

/** True when a trigger's picker was just closed by the browser (clicking the trigger must not reopen it). */
export function pickerDismissed(anchor, ms = 400) {
  const at = pickerDismissals.get(anchor);
  return at != null && performance.now() - at < ms;
}

/** Remember that the browser dismissed a trigger's picker just now. */
export function markPickerDismissed(anchor) {
  pickerDismissals.set(anchor, performance.now());
}

/**
 * Place a fixed picker under its anchor, flipping above when there is no room below and clamping it
 * inside the viewport. Call after showing it: offsetWidth/offsetHeight must be real.
 */
export function placePicker(anchor, picker, { align = 'start', gap = 4, margin = 8 } = {}) {
  const r = anchor.getBoundingClientRect();
  const w = picker.offsetWidth;
  const h = picker.offsetHeight;
  const left = align === 'end' ? r.right - w : r.left;
  picker.style.left = `${Math.max(margin, Math.min(left, innerWidth - w - margin))}px`;
  picker.style.top = `${r.bottom + gap + h > innerHeight ? Math.max(margin, r.top - gap - h) : r.bottom + gap}px`;
}

/** Close the open menu, if any. */
export function closeMenu() {
  activePicker?.menu.hidePopover();
}

/**
 * Popup menu anchored to its trigger: a native popover="auto" (top layer, light dismiss, Esc),
 * placed in JS (script fallback included), arrow-key navigation via focusgroup (script fallback
 * without it). Keyboard opens focus the first item; closing returns focus to the trigger.
 * items: { label, icon?, title?, active?, disabled?, onClick } | { group } | { row: [{ icon, title, onClick, active?, danger? }] } | '-'.
 */
export function openMenu(anchor, items, { fromKeyboard = false } = {}) {
  // Clicking the trigger of an open menu: light dismiss already closed it on pointerdown, so don't reopen.
  if (pickerDismissed(anchor)) return;
  closeMenu();
  const run = (fn) => () => {
    menu.hidePopover();
    fn?.();
  };
  const list = items.length ? items : [{ label: '—', disabled: true }];
  const group = h(
    'div',
    { focusgroup: 'menu nomemory', 'aria-label': anchor.getAttribute('aria-label') || anchor.textContent.trim() },
    list.map((it) =>
      it === '-'
        ? h('hr', { class: 'picker-sep' })
        : it.row
          ? h(
              'div',
              { class: 'picker-row', role: 'group' },
              it.row.map((b) =>
                h('button', { type: 'button', class: cx('picker-act', b.active && 'active', b.danger && 'danger'), title: b.title ?? '', 'aria-label': b.title ?? '', disabled: !!b.disabled, onclick: run(b.onClick) }, iconEl(b.icon, { size: 14 })),
              ),
            )
          : it.group
            ? h('div', { class: 'picker-group', 'aria-hidden': 'true' }, it.group)
            : h(
                'button',
                { type: 'button', class: cx('picker-item', it.active && 'active'), title: it.title ?? '', disabled: !!it.disabled, onclick: run(it.onClick) },
                h('span', { class: 'picker-ico', 'aria-hidden': 'true' }, iconEl(it.icon, { size: 14 })),
                it.label,
              ),
    ),
  );
  const menu = h('div', { class: 'picker', popover: 'auto' }, group);
  const items_ = () => [...group.querySelectorAll('button:not(:disabled)')];
  if (!hasFocusgroup) {
    group.setAttribute('role', 'menu');
    group.querySelectorAll('button:not([role])').forEach((b) => b.setAttribute('role', 'menuitem'));
  }
  group.addEventListener(
    'keydown',
    (e) => {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key) || (hasFocusgroup && !['Home', 'End'].includes(e.key))) return;
      const all = items_();
      const i = all.indexOf(document.activeElement);
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? all.length - 1 : (Math.max(i, 0) + (e.key === 'ArrowUp' ? -1 : 1) + all.length) % all.length;
      e.preventDefault();
      all[next]?.focus({ preventScroll: true });
    },
    true,
  );
  group.addEventListener('pointermove', (e) => {
    const b = e.target.closest('button');
    if (b && !b.disabled && document.activeElement !== b) b.focus({ focusVisible: false, preventScroll: true });
  });
  menu.addEventListener('toggle', (e) => {
    anchor.setAttribute('aria-expanded', String(e.newState === 'open'));
    if (e.newState === 'open') {
      placePicker(anchor, menu);
      if (fromKeyboard) (group.querySelector('.picker-item.active:not(:disabled)') ?? items_()[0])?.focus();
      return;
    }
    if (activePicker?.menu === menu) activePicker = null;
    markPickerDismissed(anchor);
    if (menu.contains(document.activeElement) || document.activeElement === document.body) anchor.focus({ focusVisible: fromKeyboard, preventScroll: true });
    setTimeout(() => menu.remove(), 200); // after the close transition
  });
  anchor.setAttribute('aria-haspopup', 'menu');
  anchor.after(menu); // right after its trigger: no implicit aria-details
  activePicker = { menu };
  menu.showPopover({ source: anchor }); // `source` = implicit anchor for CSS anchor positioning
  return () => menu.hidePopover();
}


/** Run at most once per `ms`; a call during the wait schedules one trailing run. */
export function throttle(fn, ms) {
  let timer = null;
  let again = false;
  return () => {
    if (timer) return void (again = true);
    fn();
    timer = setTimeout(() => {
      timer = null;
      if (again) {
        again = false;
        fn();
      }
    }, ms);
  };
}

/** Run `ms` after the last call. */
export function debounce(fn, ms) {
  let timer = null;
  const d = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
  d.cancel = () => clearTimeout(timer);
  return d;
}

/** Coalesce calls to at most one per animation frame (last args win). */
export function rafThrottle(fn) {
  let queued = false;
  let lastArgs;
  return (...args) => {
    lastArgs = args;
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      fn(...lastArgs);
    });
  };
}

export function fmtNum(v, digits = 2) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return String(v ?? '—');
  return Number.isInteger(v) ? String(v) : v.toFixed(digits);
}

/**
 * holdable(btn): press-and-hold-to-fire for destructive controls (blackout-adjacent buttons, kill, clear).
 * A plain click does nothing; the fill sweeps across the button while held and fires on completion.
 * Works with mouse, touch (long-press) and keyboard (hold Enter/Space). No margins, no dialogs.
 */
export function holdable(btn, { ms = 550, onConfirm } = {}) {
  if (!btn || typeof onConfirm !== 'function') return btn;
  let timer = null;
  let raf = 0;
  const paint = (p) => btn.style.setProperty('--hold', p.toFixed(4));
  const stop = (fire) => {
    if (!timer) return;
    clearTimeout(timer);
    cancelAnimationFrame(raf);
    timer = null;
    if (fire) {
      paint(1);
      onConfirm();
      setTimeout(() => {
        btn.classList.remove('holding');
        paint(0);
      }, 180);
    } else {
      btn.classList.remove('holding');
      paint(0);
    }
  };
  const start = () => {
    if (timer || btn.disabled) return;
    btn.classList.add('holding');
    const t0 = performance.now();
    timer = setTimeout(() => stop(true), ms);
    const tick = () => {
      paint(Math.min(1, (performance.now() - t0) / ms));
      raf = requestAnimationFrame(tick);
    };
    tick();
  };
  btn.addEventListener('pointerdown', (e) => {
    if (e.button === 0) {
      e.preventDefault();
      start();
    }
  });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) btn.addEventListener(ev, () => stop(false));
  btn.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) {
      e.preventDefault();
      start();
    }
  });
  btn.addEventListener('keyup', (e) => (e.key === 'Enter' || e.key === ' ') && stop(false));
  btn.addEventListener('contextmenu', (e) => timer && e.preventDefault()); // long-press on touch
  return btn;
}

// ───────────────────────── shared VanJS components ─────────────────────────
// The DOM vocabulary every panel should use. The same names are CSS classes in styles.css;
// extension code passes only its domain modifier (`og-*`, `rd-*`, …) on top of these.

const { button: vbutton, div: vdiv, span: vspan, select: vselect, option: voption } = van.tags;

/**
 * Flat button. `size` is sm | xs | icon; `variant` is primary | ghost; `active` fills with the
 * accent; `danger` uses the error colour. `icon` accepts a shared icon name or legacy glyph.
 * `hold: true` uses press-and-hold and calls onClick only on completion.
 */
export function Btn({ label, icon, title, size = '', variant = '', active = false, danger = false, hold = false, onClick, class: cls = '', disabled = false, type = 'button', ...rest } = {}, ...children) {
  const el = vbutton(
    {
      type,
      class: cx('sc-btn', size && `sc-btn-${size}`, variant && `sc-btn-${variant}`, active && 'is-active', danger && 'is-danger', cls),
      title: title ?? (typeof label === 'string' ? label : ''),
      'aria-label': title ?? (typeof label === 'string' ? label : ''),
      disabled,
      ...(hold ? {} : { onclick: onClick }),
      ...rest,
    },
    icon ? vspan({ class: 'sc-btn-ico' }, iconEl(icon, { size: size === 'sm' ? 11 : size === 'xs' ? 10 : 13 })) : null,
    label != null ? vspan({ class: 'sc-btn-label' }, label) : null,
    ...children,
  );
  if (hold) holdable(el, { onConfirm: onClick });
  return el;
}

/** Button with no label; size defaults to `icon` (24×24). */
export const IconBtn = ({ size = 'icon', ...opts } = {}) => Btn({ ...opts, size });

/** One right-aligned label/value row. `control` is a node (input, select, custom control). */
export function Field({ label, control, hint, class: cls = '', ...rest } = {}) {
  return vdiv(
    { class: cx('sc-field', cls), ...rest },
    vspan({ class: 'sc-field-label' }, label),
    vdiv({ class: 'sc-field-control' }, ...(Array.isArray(control) ? control : [control]), hint ? vdiv({ class: 'sc-hint' }, hint) : null),
  );
}

/** Card frame for the shared grids; media is the thumbnail node, actions the footer controls. */
export function Card({ media, title, sub, actions, tip, class: cls = '', ...rest } = {}, ...children) {
  return vdiv(
    { class: cx('sc-card', cls), ...(tip ? { title: tip } : {}), ...rest },
    media != null ? vdiv({ class: 'sc-card-media' }, media) : null,
    vdiv(
      { class: 'sc-card-body' },
      vdiv({ class: 'sc-card-text' }, title != null ? vdiv({ class: 'sc-card-title' }, title) : null, sub != null ? vdiv({ class: 'sc-card-sub' }, sub) : null, ...children),
      actions != null ? vdiv({ class: 'sc-card-actions' }, actions) : null,
    ),
  );
}

/** Auto-fill card grid; `min` sets the column minimum (`--sc-min`). */
export function Grid({ min = '132px', class: cls = '', ...rest } = {}, ...children) {
  return vdiv({ class: cx('sc-grid', cls), style: `--sc-min:${min}`, ...rest }, ...children);
}

/** Native select with the shared field styling. */
export function Select({ options = [], value, class: cls = '', ...rest } = {}) {
  return vselect(
    { class: cx('sc-select', cls), ...rest },
    ...options.map((o) => voption({ value: String(o.value), selected: String(o.value) === String(value) }, o.label ?? o.value)),
  );
}

/**
 * inlineEdit(host): rename in place, no dialog. Replaces `host`'s children with an input;
 * Enter or blur commits (onCommit only when the value actually changed), Escape cancels.
 * Keys stay inside the input (stopPropagation) so row and panel handlers don't react mid-edit.
 */export function inlineEdit(host, { value = '', onCommit, select = true, placeholder = null, allowEmpty = false } = {}) {
  if (!host || host.querySelector('input')) return;
  const prev = [...host.childNodes];
  const input = document.createElement('input');
  input.className = 'inline-edit';
  input.value = value ?? '';
  if (placeholder != null) input.placeholder = placeholder;
  input.spellcheck = false;
  host.replaceChildren(input);
  input.focus();
  if (select) input.select();
  let done = false;
  const finish = (commit) => {
    if (done) return;
    done = true;
    host.replaceChildren(...prev);
    const v = input.value.trim();
    if (commit && (v || allowEmpty) && v !== value) onCommit?.(v);
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      finish(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));
}

// ───────────────────────── modal dialogs ─────────────────────────
// Native <dialog> in the shared square graphite theme (styles.css `.sc-dialog`). `showModal()` keeps the
// page live — clock, meters, media playhead and the bus keep running — unlike window.prompt/confirm,
// which block the tab's main thread and can drop fullscreen focus. Escape and a backdrop click cancel,
// Enter submits the form, and the element is removed after it closes; the browser restores focus.

let dialogSeq = 0;

/** Build and show one modal; resolves 'ok' when the form is submitted, null on any kind of cancel. */
function openDialog({ title, body, okLabel = 'OK', cancelLabel = 'Cancel', danger = false, onOpen = null }) {
  return new Promise((resolve) => {
    const titleId = `sc-dialog-title-${++dialogSeq}`;
    const ok = h('button', { type: 'submit', class: cx('sc-btn', danger ? 'is-danger' : 'sc-btn-primary'), value: 'ok' }, okLabel);
    const cancel = h('button', { type: 'button', class: 'sc-btn', onclick: () => dlg.close('cancel') }, cancelLabel);
    const dlg = h(
      'dialog',
      { class: 'sc-dialog', 'aria-labelledby': titleId },
      h(
        'form',
        { method: 'dialog', class: 'sc-dialog-form' },
        h('div', { class: 'sc-dialog-head' }, h('h2', { id: titleId }, title)),
        h('div', { class: 'sc-dialog-body' }, body),
        h('div', { class: 'sc-dialog-actions' }, cancel, ok),
      ),
    );
    // A backdrop click light-dismisses like Escape; a click inside the form never reaches the dialog.
    dlg.addEventListener('click', (e) => e.target === dlg && dlg.close('cancel'));
    // Explicit (the platform already does this): make the cancel path close with a known returnValue.
    dlg.addEventListener('cancel', () => dlg.close('cancel'));
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    dlg.addEventListener('close', () => {
      finish(dlg.returnValue === 'ok' ? 'ok' : null);
      dlg.remove();
    });
    document.body.append(dlg);
    try {
      dlg.showModal();
    } catch {
      dlg.remove();
      return finish(null);
    }
    if (onOpen) onOpen();
    else (danger ? cancel : ok).focus();
  });
}

/**
 * promptDialog: one labelled text input in a modal. Resolves the raw string on OK (callers trim and
 * validate) or null when cancelled. The input is focused with its text selected, Enter submits.
 */
export async function promptDialog({ title, label = '', value = '', placeholder = '', okLabel = 'OK', cancelLabel = 'Cancel' } = {}) {
  const input = h('input', { class: 'sc-input', type: 'text', value, placeholder, autocomplete: 'off', spellcheck: false });
  const body = label ? h('div', { class: 'sc-field' }, h('span', { class: 'sc-field-label' }, label), h('div', { class: 'sc-field-control' }, input)) : input;
  const result = await openDialog({
    title,
    body,
    okLabel,
    cancelLabel,
    onOpen: () => {
      input.focus();
      input.select();
    },
  });
  return result === 'ok' ? input.value : null;
}

/**
 * confirmDialog: a question with Cancel / OK. Resolves true only on OK. `danger` marks the action
 * destructive (red label) and focuses Cancel, so a stray Enter does not fire it.
 */
export async function confirmDialog({ title, message = '', okLabel = 'Confirm', cancelLabel = 'Cancel', danger = false } = {}) {
  const result = await openDialog({ title, body: h('p', { class: 'sc-dialog-message' }, message), okLabel, cancelLabel, danger });
  return result === 'ok';
}

// ───────────────────────── cue drag & drop ─────────────────────────

/**
 * One drag payload for "this content is a cue item": a panel that offers content for the Rundown (the
 * song library, the media library, the OGraf Browser) drags the contributed cue item it fills
 * (`"<ext>.<id>"` of a manifest `"contributes": { "rundown.cue": … }` entry) plus its values:
 *   { item, channel?, value?, title?, actions? }
 * `value` fills the item's first action; `actions` replaces them verbatim (`{channel}` filled with
 * `channel`, else the contributor's first channel). The Rundown builds the cue (`cueFromDrop`).
 */
export const CUE_DROP = 'application/x-studio-cue';

/** Start a cue drag. Also drags plain text (the title or value) for targets outside the hub. */
export function cueDrag(e, payload) {
  e.dataTransfer.setData(CUE_DROP, JSON.stringify(payload));
  e.dataTransfer.setData('text/plain', String(payload?.title ?? payload?.value ?? ''));
  e.dataTransfer.effectAllowed = 'copy';
}

/** Is this drag a cue drop? Data is unreadable during dragover, so only the type is checked. */
export const hasCueDrop = (e) => !!e.dataTransfer?.types?.includes(CUE_DROP);

/** The dropped cue payload ({ item, … }), or null. */
export function cueDrop(e) {
  try {
    const raw = e.dataTransfer?.getData(CUE_DROP);
    const p = raw ? JSON.parse(raw) : null;
    return p && typeof p === 'object' && typeof p.item === 'string' && p.item ? p : null;
  } catch {
    return null;
  }
}

/**
 * autocomplete(input, options, { onPick, max = 12 }): a prefix-search dropdown under a text input.
 * options(query) → items (array) or a Promise of items (an async source arrives pre-filtered):
 *   { value, label?, hint?, icon?, disabled? } — value goes into the input; label/hint/icon are display.
 * Sync lists are ranked here: every word of the query must match, startsWith beats substring,
 * case-insensitive. Arrow keys move the highlight, Enter picks it, Esc closes; the input keeps
 * focus and typing throughout. `onPick(it)` receives the item (value already in the input).
 * Returns { close() }.
 */
export function autocomplete(input, options, { onPick, max = 12 } = {}) {
  const list = h('div', { class: 'picker ac', popover: 'auto' });
  let items = [];
  let active = -1;
  let token = 0;
  const nativeOpen = () => {
    try {
      return list.matches(':popover-open');
    } catch {
      return false; // an engine without the selector (no Popover API): use the plain-open fallback
    }
  };
  const isOpen = () => !list.hidden && (nativeOpen() || list.classList.contains('open'));
  const close = () => {
    list.classList.remove('open');
    if (nativeOpen()) {
      try {
        list.hidePopover();
      } catch {
        /* never opened */
      }
    } else {
      list.hidden = true;
      list.remove();
    }
  };
  const pick = (it) => {
    close();
    if (it?.disabled) return;
    if (it?.value != null) input.value = it.value;
    onPick?.(it);
  };
  const setActive = (i) => {
    active = items.length ? (i + items.length) % items.length : -1;
    [...list.children].forEach((c, j) => c.classList.toggle('active', j === active));
    list.children[active]?.scrollIntoView({ block: 'nearest' });
  };
  const rank = (arr, q) => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return arr;
    const score = (it) => {
      const v = String(it.value ?? '').toLowerCase();
      const l = String(it.label ?? '').toLowerCase();
      let worst = 0;
      for (const w of words) worst = Math.max(worst, v.startsWith(w) ? 0 : l.startsWith(w) ? 1 : v.includes(w) ? 2 : l.includes(w) ? 3 : 99);
      return worst;
    };
    const kept = arr
      .map((it) => [it, it.disabled ? 0 : score(it)]) // disabled hint rows pass through unfiltered
      .filter(([it, s]) => it.disabled || s < 99);
    return kept
      .sort((a, b) => (a[0].disabled ? 1 : 0) - (b[0].disabled ? 1 : 0) || a[1] - b[1]) // stable: equal scores keep the source's order
      .map(([it]) => it);
  };
  const render = (its) => {
    items = its;
    active = items.length ? Math.max(0, Math.min(active, items.length - 1)) : -1;
    list.replaceChildren(
      ...items.map((it, i) =>
        h(
          'button',
          {
            type: 'button',
            class: `picker-item${i === active ? ' active' : ''}`,
            title: it.title ?? (it.label && it.value !== it.label ? it.value : ''),
            disabled: !!it.disabled,
            onpointerdown: (e) => e.preventDefault(), // the input keeps focus while clicking an item
            onclick: () => pick(it),
          },
          h('span', { class: 'picker-ico', 'aria-hidden': 'true' }, it.icon ?? ''),
          h('span', { class: 'ac-main' }, it.label ?? it.value ?? ''),
          it.hint ? h('span', { class: 'ac-hint' }, it.hint) : null,
        ),
      ),
    );
  };
  const refresh = async () => {
    const me = ++token;
    let src;
    let prefiltered = false;
    try {
      src = options(input.value);
      prefiltered = typeof src?.then === 'function'; // an async source filters server-side
    } catch {
      src = [];
    }
    try {
      src = await src;
    } catch {
      src = [];
    }
    if (me !== token) return; // a newer keystroke won
    const arr = prefiltered ? (src ?? []) : Array.isArray(src) ? rank(src, input.value) : (src ?? []);
    render(arr.slice(0, max));
    if (!items.length) return close();
    if (!isOpen()) {
      input.after(list);
      list.hidden = false;
      try {
        if (typeof list.showPopover !== 'function') throw new Error('popover unsupported');
        list.showPopover({ source: input });
      } catch {
        // No Popover API: a plain fixed div on the body (styles.css `.picker.open`), outside any panel's
        // paint containment so it cannot be clipped.
        document.body.append(list);
        list.classList.add('open');
      }
      // Placed in JS (placePicker), not with CSS anchor positioning: `position-area` stretches a
      // shrink-to-fit list across its area (an input near the right edge gets a list squeezed into
      // the few pixels left). Measured after showing, so offsetWidth/Height are real.
      placePicker(input, list);
      // Some engines move focus into a freshly shown top-layer popover; the operator must keep typing.
      if (document.activeElement !== input) input.focus({ preventScroll: true });
    }
  };
  input.addEventListener('input', refresh);
  // Focus shows the catalog, including suggestions for the value already in a filled field (and reopens the
  // list if a panel re-render had to replace the input while the operator was typing).
  input.addEventListener('focus', () => refresh());
  input.addEventListener('blur', () => {
    // Native popovers light-dismiss on their own; the fallback also closes when focus leaves the field.
    setTimeout(() => {
      if (document.activeElement !== input && !list.contains(document.activeElement)) close();
    }, 0);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!isOpen()) {
        refresh().then(() => setActive(e.key === 'ArrowDown' ? 0 : items.length - 1));
      } else setActive(active + (e.key === 'ArrowDown' ? 1 : -1));
      e.preventDefault();
      e.stopPropagation();
    } else if (e.key === 'Enter' && isOpen() && active >= 0) {
      e.preventDefault();
      e.stopPropagation();
      pick(items[active]);
    } else if (e.key === 'Escape' && isOpen()) {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  });
  list.addEventListener('toggle', (e) => {
    if (e.newState === 'closed') setTimeout(() => !nativeOpen() && !list.classList.contains('open') && list.remove(), 200); // after the close transition
  });
  return { close };
}

/**
 * One channel picker for an extension's channel records (`channel.<ext>.<id>`): the header select,
 * the optional add/rename/remove menu, and the order-then-name sort. The panel owns its watch and
 * its `ctx.state`; it calls `setChannels()` with every channel list it receives and `setValue()` when
 * another panel changes the selection. The channel stays per panel, as AGENTS.md requires.
 *
 *   const picker = ctx.ui.channelPicker(ctx, {
 *     ext: 'media', value: channelId, onChange: applyChannel,
 *     title: t('channel.title'), menu: true,
 *     addItems: (p) => MEDIA_CHANNEL_KINDS.map((kind) => ({ icon: 'plus', label: kindLabel(kind), onClick: () => addChannel(kind) })),
 *     menuAfter: (p) => [{ group: t('channel.kind') }, ...],
 *     rename: renameChannel, remove: removeChannel,
 *   });
 *   picker.setChannels(list);
 */
export function channelPicker(
  ctx,
  {
    ext,
    value = null,
    onChange,
    title = '',
    menu = false,
    hideWhenSingle = false,
    labels = {},
    addItems = null,
    menuBefore = null,
    menuAfter = null,
    rename = null,
    remove = null,
    save = null,
    removeChannel = null,
    normalize = null,
  } = {},
) {
  const records = new Map(); // id → channel record
  let list = [];
  let current = value ?? null;

  const nameOf = (c) => String(c?.name ?? c?.id ?? '');
  const orderOf = (c) => (Number.isFinite(c?.order) ? c.order : 1e9);
  const sort = () => [...records.values()].sort((a, b) => orderOf(a) - orderOf(b) || nameOf(a).localeCompare(nameOf(b)));
  const keyOf = (id) => `channel.${ext}.${id}`;
  const write = (id, patch) => {
    if (patch === null) {
      if (removeChannel) return removeChannel(id);
      return ctx.kv.write(keyOf(id), undefined, { message: labels.error });
    }
    const next = { ...(records.get(id) ?? {}), ...patch };
    if (save) return save(id, next);
    return ctx.kv.write(keyOf(id), next, { message: labels.error });
  };

  const select = ctx.header.addSelect({ title, onChange: (id) => pick(id) });
  select.el.hidden = hideWhenSingle;

  function render() {
    list = sort();
    select.setOptions(list.map((c) => ({ value: c.id, label: nameOf(c) })));
    select.value = current ?? '';
    select.el.hidden = !!hideWhenSingle && list.length < 2;
    select.el.disabled = list.length === 0;
  }

  function pick(id, { notify = true } = {}) {
    if (!id || id === current) return;
    current = id;
    select.value = id;
    if (notify) onChange?.(id);
  }

  const channelApi = {
    /** The header select's element (an inline rename swaps it for an input). */
    get el() {
      return select.el;
    },
    get channels() {
      return list;
    },
    get value() {
      return current;
    },
    get channel() {
      return records.get(current) ?? null;
    },
    get: (id) => records.get(id) ?? null,
    select: (id) => pick(id),
    save: write,
    setChannels(next, { prefer = null, notify = true } = {}) {
      const previous = current;
      records.clear();
      for (const raw of Array.isArray(next) ? next : []) {
        if (!raw || typeof raw.id !== 'string' || !raw.id) continue;
        records.set(raw.id, normalize ? normalize({ ...raw }, raw.id) : { ...raw });
      }
      if (!records.has(current)) current = (prefer && records.has(prefer) ? prefer : listEmpty()) ?? null;
      render();
      if (notify && current !== previous) {
        select.value = current ?? '';
        if (current) onChange?.(current);
      }
      return current;
    },
    setValue(id, { notify = false } = {}) {
      if (id === current) return;
      current = id;
      select.value = id ?? '';
      if (notify && id) onChange?.(id);
    },
  };

  function listEmpty() {
    // `list` is stale here; sort the fresh map.
    return sort()[0]?.id ?? null;
  }

  const menuItems = () => {
    if (!menu) return [];
    const api = channelApi;
    const rec = records.get(current) ?? null;
    const items = [];
    if (menuBefore) items.push(...(menuBefore(api) ?? []));
    if (addItems) {
      if (labels.add) items.push({ group: labels.add });
      items.push(...(addItems(api) ?? []));
    }
    if (rec) {
      if (items.length) items.push('-');
      items.push({ icon: 'edit', label: labels.rename ?? 'Rename', onClick: () => (rename ? rename(rec) : defaultRename(rec)) });
      if (menuAfter) items.push(...(menuAfter(api) ?? []));
      items.push('-', { icon: 'trash', label: labels.remove ?? 'Remove', onClick: () => (remove ? remove(rec) : defaultRemove(rec)) });
    } else if (menuAfter) {
      items.push(...(menuAfter(api) ?? []));
    }
    return items;
  };

  async function defaultRename(rec) {
    const next = await promptDialog({
      title: labels.rename ?? 'Rename',
      label: labels.renamePrompt ?? 'Name',
      value: nameOf(rec),
      okLabel: labels.ok ?? 'OK',
      cancelLabel: labels.cancel ?? 'Cancel',
    });
    if (next == null) return;
    const name = next.trim();
    if (name && name !== rec.name) write(rec.id, { name });
  }

  async function defaultRemove(rec) {
    const message = typeof labels.removeConfirm === 'function' ? labels.removeConfirm(nameOf(rec)) : labels.removeConfirm;
    if (message) {
      const ok = await confirmDialog({
        title: labels.remove ?? 'Remove',
        message,
        okLabel: labels.remove ?? 'Remove',
        cancelLabel: labels.cancel ?? 'Cancel',
        danger: true,
      });
      if (!ok) return;
    }
    write(rec.id, null);
  }

  if (menu) {
    ctx.header.addMenu({ icon: 'more', title: labels.menu ?? title, items: menuItems });
  }
  render();
  return channelApi;
}

const sheet = (css) => {
  const s = new CSSStyleSheet();
  s.replaceSync(css);
  return s;
};

// ───────────────────────── <sc-fader> ─────────────────────────

const FADER_CSS = sheet(`
:host { --c: var(--fader-color, var(--accent, #3b82f6)); display:inline-flex; flex-direction:column; align-items:center; gap:4px;
  width:44px; height:100%; min-height:120px; user-select:none; -webkit-user-select:none; touch-action:none; outline:none; box-sizing:border-box; }
:host([orientation=horizontal]) { flex-direction:row; width:100%; height:22px; min-height:0; min-width:100px; gap:7px; }
:host([disabled]) { opacity:.45; pointer-events:none; }
.tw { position:relative; flex:1; min-height:0; width:100%; display:flex; justify-content:center; padding:8px 0; box-sizing:border-box; cursor:ns-resize; }
:host([orientation=horizontal]) .tw { padding:0 8px; height:100%; align-items:center; cursor:ew-resize; min-width:0; }
.track { position:relative; width:4px; height:100%; border-radius:0; background:var(--bg-deep,#0d0d0d); border:1px solid var(--border-strong,#4a4a4a); }
:host([orientation=horizontal]) .track { width:100%; height:4px; }
.fill { position:absolute; left:0; right:0; bottom:0; height:calc(var(--p,0) * 100%); border-radius:0; background:var(--c); }
:host([orientation=horizontal]) .fill { top:0; right:auto; height:auto; width:calc(var(--p,0) * 100%); }
.thumb { position:absolute; left:50%; bottom:calc(var(--p,0) * 100%); width:32px; height:16px; transform:translate(-50%, 50%);
  border:1px solid var(--border-strong,#4a4a4a); border-radius:0; background:var(--header-2,#303030); cursor:grab; }
.thumb::after { content:''; position:absolute; left:4px; right:4px; top:50%; height:2px; margin-top:-1px; border-radius:0; background:var(--c); }
:host([orientation=horizontal]) .thumb { left:calc(var(--p,0) * 100%); top:50%; bottom:auto; width:12px; height:16px; transform:translate(-50%,-50%); }
:host([orientation=horizontal]) .thumb::after { left:50%; right:auto; top:4px; bottom:4px; height:auto; width:2px; margin:0 0 0 -1px; }
.dragging .thumb { cursor:grabbing; background:var(--header,#272727); }
:host(:focus-visible) .thumb { outline:2px solid var(--c); outline-offset:1px; }
.readout { font:600 11px/1 var(--mono, ui-monospace, monospace); color:var(--text, #f2f2f2); font-variant-numeric:tabular-nums; min-width:4ch; text-align:center; white-space:nowrap; }
:host([orientation=horizontal]) .readout { min-width:6ch; text-align:right; }
.label { font:600 10px/1.1 var(--sans, system-ui); letter-spacing:.06em; text-transform:uppercase; color:var(--text-dim, #a0a0a0); max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.label:empty { display:none; }
:host([orientation=horizontal]) .label { order:-1; min-width:0; }
`);

class ScFader extends HTMLElement {
  static observedAttributes = ['value', 'min', 'max', 'step', 'label', 'orientation', 'format', 'unit', 'decimals'];
  #value = 0;
  #min = 0;
  #max = 1;
  #step = 0;
  #dragging = false;
  #holdUntil = 0;
  #pending;
  #els;

  constructor() {
    super();
    const root = this.attachShadow({ mode: 'open' });
    root.adoptedStyleSheets = [FADER_CSS];
    root.innerHTML = `<div class="readout" part="readout"></div><div class="tw" part="track-wrap"><div class="track" part="track"><div class="fill" part="fill"></div><div class="thumb" part="thumb"></div></div></div><div class="label" part="label"></div>`;
    this.#els = {
      tw: root.querySelector('.tw'),
      track: root.querySelector('.track'),
      thumb: root.querySelector('.thumb'),
      readout: root.querySelector('.readout'),
      label: root.querySelector('.label'),
    };
    this.addEventListener('pointerdown', this.#onDown);
    this.addEventListener('keydown', this.#onKey);
    this.addEventListener('wheel', this.#onWheel, { passive: false });
    this.addEventListener('dblclick', () => {
      if (this.hasAttribute('default')) this.#set(Number(this.getAttribute('default')), true, true);
    });
  }

  connectedCallback() {
    if (!this.hasAttribute('tabindex')) this.tabIndex = 0;
    this.setAttribute('role', 'slider');
    this.#renderStatic();
    this.#render();
  }

  attributeChangedCallback(name, _old, v) {
    switch (name) {
      case 'value':
        this.value = v;
        return;
      case 'min':
        this.#min = Number(v ?? 0);
        break;
      case 'max':
        this.#max = Number(v ?? 1);
        break;
      case 'step':
        this.#step = Number(v ?? 0);
        break;
      case 'label':
        this.#els.label.textContent = v ?? '';
        this.setAttribute('aria-label', v ?? '');
        break;
    }
    if (this.isConnected) this.#renderStatic();
    this.#render();
  }

  get value() {
    return this.#value;
  }

  /** External updates are deferred while the user is dragging (and briefly after) to avoid echo jitter. */
  set value(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return;
    if (this.#dragging || performance.now() < this.#holdUntil) {
      this.#pending = n;
      return;
    }
    this.#set(n, false);
  }

  get #range() {
    return this.#max - this.#min || 1;
  }

  get #norm() {
    return clamp((this.#value - this.#min) / this.#range);
  }

  #fromNorm(n) {
    let v = this.#min + clamp(n) * this.#range;
    if (this.#step > 0) v = Math.round(v / this.#step) * this.#step;
    return clamp(v, Math.min(this.#min, this.#max), Math.max(this.#min, this.#max));
  }

  #set(v, emit, change = false) {
    const next = this.#step > 0 ? Math.round(v / this.#step) * this.#step : v;
    const clamped = clamp(next, Math.min(this.#min, this.#max), Math.max(this.#min, this.#max));
    if (clamped === this.#value) return;
    this.#value = clamped;
    this.#render();
    if (emit) this.dispatchEvent(new CustomEvent('input', { detail: { value: clamped }, bubbles: true, composed: true }));
    if (change) this.dispatchEvent(new CustomEvent('change', { detail: { value: clamped }, bubbles: true, composed: true }));
  }

  #format() {
    const v = this.#value;
    const unit = this.getAttribute('unit') ?? '';
    switch (this.getAttribute('format')) {
      case 'dmx':
        return String(Math.round(this.#norm * 255)).padStart(3, '0');
      case 'pct':
        return `${Math.round(this.#norm * 100)}%`;
      case 'db':
        return v <= this.#min ? '-∞' : `${v > 0 ? '+' : ''}${v.toFixed(1)}${unit || 'dB'}`;
      case 'int':
        return `${Math.round(v)}${unit}`;
      default:
        return `${v.toFixed(Number(this.getAttribute('decimals') ?? 2))}${unit}`;
    }
  }

  #render() {
    if (!this.#els) return;
    this.style.setProperty('--p', this.#norm.toFixed(5));
    const text = this.#format();
    if (this.#els.readout.textContent !== text) this.#els.readout.textContent = text;
    this.setAttribute('aria-valuenow', String(this.#value));
  }

  #renderStatic() {
    this.setAttribute('aria-valuemin', String(this.#min));
    this.setAttribute('aria-valuemax', String(this.#max));
    this.setAttribute('aria-orientation', this.#horizontal ? 'horizontal' : 'vertical');
  }

  get #horizontal() {
    return this.getAttribute('orientation') === 'horizontal';
  }

  #onDown = (e) => {
    if (e.button !== 0 || this.hasAttribute('disabled')) return;
    const path = e.composedPath();
    if (!path.includes(this.#els.tw)) return;
    e.preventDefault();
    this.focus({ preventScroll: true });
    const horiz = this.#horizontal;
    const rect = this.#els.track.getBoundingClientRect();
    const len = (horiz ? rect.width : rect.height) || 1;
    const coord = (ev) => (horiz ? ev.clientX : ev.clientY);
    let acc = this.#norm;
    if (!path.includes(this.#els.thumb)) {
      acc = clamp(horiz ? (e.clientX - rect.left) / len : 1 - (e.clientY - rect.top) / len);
      this.#set(this.#fromNorm(acc), true);
    }
    let last = coord(e);
    this.#dragging = true;
    this.#els.tw.classList.add('dragging');
    this.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const cur = coord(ev);
      const delta = ((horiz ? cur - last : last - cur) / len) * (ev.shiftKey ? 0.1 : 1);
      last = cur;
      acc = clamp(acc + delta);
      this.#set(this.#fromNorm(acc), true);
    };
    const up = () => {
      this.removeEventListener('pointermove', move);
      this.removeEventListener('pointerup', up);
      this.removeEventListener('pointercancel', up);
      this.#dragging = false;
      this.#els.tw.classList.remove('dragging');
      this.#holdUntil = performance.now() + 250;
      this.dispatchEvent(new CustomEvent('change', { detail: { value: this.#value }, bubbles: true, composed: true }));
      setTimeout(() => {
        if (this.#pending === undefined || this.#dragging) return;
        const v = this.#pending;
        this.#pending = undefined;
        this.#set(v, false);
      }, 270);
    };
    this.addEventListener('pointermove', move);
    this.addEventListener('pointerup', up);
    this.addEventListener('pointercancel', up);
  };

  #nudge(normDelta) {
    this.#set(this.#fromNorm(this.#norm + normDelta), true, true);
  }

  #onKey = (e) => {
    const fine = e.shiftKey ? 0.1 : 1;
    const step = this.#step > 0 ? this.#step / this.#range : 0.01;
    const map = {
      ArrowUp: step * fine,
      ArrowRight: step * fine,
      ArrowDown: -step * fine,
      ArrowLeft: -step * fine,
      PageUp: 0.1,
      PageDown: -0.1,
      Home: -1,
      End: 1,
    };
    if (!(e.key in map)) return;
    e.preventDefault();
    this.#nudge(map[e.key]);
  };

  #onWheel = (e) => {
    if (!this.hasAttribute('wheel')) return;
    e.preventDefault();
    this.#nudge((e.deltaY < 0 ? 1 : -1) * (e.shiftKey ? 0.002 : 0.02));
  };
}

// ───────────────────────── <sc-meter> ─────────────────────────

const METER_CSS = sheet(`
:host { display:block; position:relative; width:6px; height:100%; min-height:30px; border-radius:0; overflow:hidden;
  background:var(--bg-deep,#0d0d0d); border:1px solid var(--border-strong,#4a4a4a); box-sizing:border-box; }
:host([orientation=horizontal]) { width:100%; height:6px; min-height:0; }
.bar { position:absolute; inset:0; background:var(--ok,#10b981);
  clip-path: inset(calc((1 - var(--v,0)) * 100%) 0 0 0); }
:host([orientation=horizontal]) .bar { clip-path: inset(0 calc((1 - var(--v,0)) * 100%) 0 0); }
:host([variant=accent]) .bar { background:var(--accent,#3b82f6); }
.peak { position:absolute; left:0; right:0; height:1px; bottom:calc(var(--pk,0) * (100% - 1px)); background:var(--text,#f2f2f2); opacity:.9; }
:host([orientation=horizontal]) .peak { top:0; bottom:0; height:auto; width:1px; left:calc(var(--pk,0) * (100% - 1px)); }
:host(:not([peak])) .peak { display:none; }
`);

class ScMeter extends HTMLElement {
  static observedAttributes = ['value', 'min', 'max'];
  #v = 0;
  #pk = 0;
  #pkHold = 0;
  #pkT = 0;
  #ariaT = 0;

  constructor() {
    super();
    const root = this.attachShadow({ mode: 'open' });
    root.adoptedStyleSheets = [METER_CSS];
    root.innerHTML = `<div class="bar" part="bar"></div><div class="peak" part="peak"></div>`;
  }

  connectedCallback() {
    this.setAttribute('role', 'meter');
  }

  attributeChangedCallback(name, _o, v) {
    if (name === 'value') this.value = v;
  }

  get value() {
    return this.#v;
  }

  set value(raw) {
    const min = Number(this.getAttribute('min') ?? 0);
    const max = Number(this.getAttribute('max') ?? 1);
    const n = clamp((Number(raw) - min) / (max - min || 1));
    if (!Number.isFinite(n)) return;
    this.#v = n;
    const now = performance.now();
    if (n >= this.#pk) {
      this.#pk = n;
      this.#pkHold = now + 900;
    } else if (now > this.#pkHold) {
      this.#pk = Math.max(n, this.#pk - ((now - this.#pkT) / 1000) * 0.6);
    }
    this.#pkT = now;
    this.style.setProperty('--v', n.toFixed(4));
    this.style.setProperty('--pk', this.#pk.toFixed(4));
    // Telemetry meters update up to 60×/s; keep the accessible value but refresh it at most twice a second.
    if (now - this.#ariaT > 500) {
      this.#ariaT = now;
      this.setAttribute('aria-valuenow', String(raw));
    }
  }
}

// ───────────────────────── <sc-toggle> ─────────────────────────

const TOGGLE_CSS = sheet(`
:host { --on: var(--accent, #3b82f6); display:inline-flex; }
:host([variant=red]) { --on: var(--tally, #dc2626); }
:host([variant=green]) { --on: var(--ok, #10b981); }
:host([variant=amber]) { --on: var(--warn, #f59e0b); }
button { all:unset; box-sizing:border-box; flex:1; display:inline-flex; align-items:center; justify-content:center; gap:6px;
  min-width:56px; height:var(--h, 24px); padding:0 9px; border-radius:0; cursor:pointer; white-space:nowrap;
  font:700 11px/1 var(--sans, system-ui); letter-spacing:.08em; text-transform:uppercase; color:var(--text-dim, #a0a0a0);
  background: var(--header-2, #303030); transition: background .08s, color .08s; }
button:hover { color:var(--text, #f2f2f2); background: var(--border, #343434); }
button:focus-visible { outline:2px solid var(--on); outline-offset:1px; }
:host([checked]) button { color:#fff; background: var(--on); }
.led { width:5px; height:5px; border-radius:0; background:var(--text-faint, #707070); flex:none; }
:host([checked]) .led { background:#fff; }
:host([momentary]) .led, :host([noled]) .led { display:none; }
:host([disabled]) { opacity:.45; pointer-events:none; }
`);

class ScToggle extends HTMLElement {
  static observedAttributes = ['label'];

  constructor() {
    super();
    const root = this.attachShadow({ mode: 'open' });
    root.adoptedStyleSheets = [TOGGLE_CSS];
    root.innerHTML = `<button part="button"><span class="led"></span><span class="txt"><slot></slot></span></button>`;
    this.btn = root.querySelector('button');
    this.btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.hasAttribute('momentary')) {
        this.dispatchEvent(new CustomEvent('press', { bubbles: true, composed: true }));
        return;
      }
      this.checked = !this.checked;
      this.dispatchEvent(new CustomEvent('change', { detail: { checked: this.checked }, bubbles: true, composed: true }));
    });
  }

  attributeChangedCallback(name, _o, v) {
    if (name === 'label') this.shadowRoot.querySelector('.txt').textContent = v ?? '';
  }

  get checked() {
    return this.hasAttribute('checked');
  }

  set checked(v) {
    this.toggleAttribute('checked', !!v);
    this.btn.setAttribute('aria-pressed', String(!!v));
  }
}

// ───────────────────────── <sc-led> ─────────────────────────

const LED_CSS = sheet(`
:host { display:inline-block; width:6px; height:6px; border-radius:0; background:var(--text-faint,#707070); flex:none; }
:host([state=ok]), :host([on]) { background:var(--ok,#10b981); }
:host([state=warn]) { background:var(--warn,#f59e0b); }
:host([state=err]) { background:var(--err,#ef4444); }
:host([state=info]) { background:var(--accent,#3b82f6); }
:host([pulse]) { animation: p 1s ease-in-out infinite; }
@keyframes p { 50% { opacity:.35; } }
`);

class ScLed extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' }).adoptedStyleSheets = [LED_CSS];
  }
}

for (const [name, cls] of [
  ['sc-fader', ScFader],
  ['sc-meter', ScMeter],
  ['sc-toggle', ScToggle],
  ['sc-led', ScLed],
]) {
  if (!customElements.get(name)) customElements.define(name, cls);
}

export { ScFader, ScMeter, ScToggle, ScLed };
