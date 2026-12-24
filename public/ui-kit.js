/**
 * Studio UI kit. Import-mapped as `@studio/ui-kit`, so the shell and every panel share one instance.
 *
 * Helpers:   h(tag, props, ...children), rafThrottle(fn), clamp(), fmtNum()
 * Icons:     icon(name) / iconEl(value) — the one monochrome line set for every panel and action
 * Components: Btn(), IconBtn(), Field(), Card(), Grid(), Select()
 * Prompts:   promptPopover(anchor) — one field in a popover, never a modal
 * Popovers:  openMenu() / closeMenu() / keepMenu(), contextMenu(), endPressOnContextMenu(), placePicker(), pickerDismissed(), autocomplete()
 * Drag&drop: cueDrag() / hasCueDrop() / cueDrop() — offer content (a song, a media file, a graphic)
 *            to the Rundown, which turns the dropped cue-item payload into a cue; addCue() / onCueAdd()
 *            do the same with a click (a "+" on the item)
 * Lists:     followLive(scroller, liveRow) — a list that scrolls with its live row until the operator scrolls it;
 *            wheelAcross(row) — a row the mouse wheel scrolls sideways
 * Viewers:   holdToken(ctx, key), viewId(ctx) — what a visible panel looks at, for its backend
 * Channels:  channelPicker(ctx, { ext, value, onChange, … })
 * Elements:  <sc-fader>  smooth broadcast fader, vertical or orientation="horizontal" (a T-bar)
 *            <sc-knob>   the same as a rotary knob, for a level inside a row: drag up or right
 *            <sc-meter>  level meter
 *            <sc-toggle> tally-style latching or momentary button
 *            <sc-led>    status lamp
 *
 * Components use Shadow DOM and read the shell's CSS custom properties
 * (--accent, --text, --mono …). Those inherit into shadow roots, so remote
 * extensions get the shell theme automatically.
 */
import van from 'vanjs-core';
import { icon, iconEl } from './icons.js';
import { t } from './i18n.js';
import { byOrderThenName, clamp, fold } from './util.js';

export { icon, iconEl, clamp };
const PROPS = new Set(['value', 'checked', 'disabled', 'hidden', 'selected', 'textContent', 'htmlFor', 'tabIndex', 'type', 'placeholder', 'min', 'max', 'step']);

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
 * Call before changing the page under an open menu, and the function it returns after: the menu stays, unless the
 * item it belongs to was on screen and went with the change. (Another station's edit must not close a menu in use.)
 */
export function keepMenu() {
  const open = activePicker;
  const shown = () => open.anchor.isConnected && open.anchor.getClientRects().length > 0;
  const was = open && shown();
  return () => {
    if (!open || activePicker !== open) return;
    if (!open.menu.matches(':popover-open')) open.closed(); // taken out of the page with its anchor: no `toggle` comes
    else if (was && !shown()) open.menu.hidePopover();
  };
}

/**
 * A menu opened during a press ends that press: the browser's own menu keeps the release (macOS), so a drag would
 * go on with no button held. Whatever was pressed gets the `pointercancel` every drag here already ends on. Mouse
 * only: a finger resting on a fader makes a `contextmenu` too, and still holds it. Once per page.
 */
export function endPressOnContextMenu() {
  let press = null; // { target, pointerId, captor }
  const released = () => (press = null);
  window.addEventListener('pointerdown', (e) => e.isTrusted && (press = e.pointerType === 'mouse' ? { target: e.target, pointerId: e.pointerId, captor: null } : null), true);
  window.addEventListener('gotpointercapture', (e) => press?.pointerId === e.pointerId && (press.captor = e.target), true);
  window.addEventListener('pointerup', released, true);
  window.addEventListener('pointercancel', released, true);
  window.addEventListener(
    'contextmenu',
    () => {
      if (!press) return;
      const { target, pointerId, captor } = press;
      press = null;
      target.dispatchEvent(new PointerEvent('pointercancel', { pointerId, pointerType: 'mouse', isPrimary: true, bubbles: true, composed: true }));
      if (captor?.hasPointerCapture(pointerId)) captor.releasePointerCapture(pointerId);
    },
    true,
  );
}

/**
 * Popup menu anchored to its trigger: a native popover="auto" (top layer, light dismiss, Esc),
 * placed in JS (script fallback included), arrow-key navigation via focusgroup (script fallback
 * without it). Keyboard opens focus the first item; closing returns focus to the trigger.
 * items: { label, icon?, title?, active?, disabled?, hold?, onClick } | { group } | { row: [{ icon, title, onClick, active?, danger? }] } | '-'.
 * `at: { x, y }` opens it at a point (a right-click) instead of under the anchor; `detached` puts it in the body
 * rather than after the anchor (an anchor inside a list, whose children and keys must not see the menu).
 * `manual` drops the browser's light dismiss for a press outside, Esc or the window losing focus of its own: a menu
 * opened mid-press (a right-click opens on the press, a long press before the lift) would otherwise close on release.
 * `search` adds a filter field at the top, focused as the menu opens: typing narrows the items by label, hint, title
 * and group, ↑/↓ step into the matches and Enter runs the first one. `{ placeholder, label, empty }` overrides its
 * strings; the action row stays visible (search narrows the list, never the menu's own controls).
 */
export function openMenu(anchor, items, { fromKeyboard = false, at = null, detached = false, manual = false, search = false } = {}) {
  // Clicking the trigger of an open menu: light dismiss already closed it on pointerdown, so don't reopen.
  // A manual menu has no toggling trigger: a second right-click on the same item opens it again.
  if (!manual && pickerDismissed(anchor)) return;
  closeMenu();
  const run = (fn) => () => {
    menu.hidePopover();
    fn?.();
  };
  const list = items.length ? items : [{ label: '—', disabled: true }];
  const searchOpts = search ? (typeof search === 'object' ? search : {}) : null;
  const searchField = searchOpts
    ? h('input', {
        class: 'picker-search',
        type: 'search',
        placeholder: searchOpts.placeholder ?? t('menu.search'),
        'aria-label': searchOpts.label ?? searchOpts.placeholder ?? t('menu.search'),
        autocomplete: 'off',
        spellcheck: 'false',
      })
    : null;
  let heading = ''; // the group an item sits under, so typing an extension's name finds its panels
  const entries = list.map((it) => {
    if (it === '-') return h('hr', { class: 'picker-sep' });
    if (it.row)
      return h(
        'div',
        { class: 'picker-row', role: 'group' },
        it.row.map((b) =>
          h('button', { type: 'button', class: cx('picker-act', b.active && 'active', b.danger && 'danger'), title: b.title ?? '', 'aria-label': b.title ?? '', disabled: !!b.disabled, onclick: run(b.onClick) }, iconEl(b.icon, { size: 14 })),
        ),
      );
    if (it.group) {
      heading = it.group;
      return h('div', { class: 'picker-group', 'aria-hidden': 'true' }, it.group);
    }
    // `hold` marks a destructive item: press and hold (or hold Enter/Space), never a dialog.
    const btn = h(
      'button',
      { type: 'button', class: cx('picker-item', it.active && 'active'), title: it.title ?? '', disabled: !!it.disabled, ...(it.hold ? {} : { onclick: run(it.onClick) }) },
      h('span', { class: 'picker-ico', 'aria-hidden': 'true' }, iconEl(it.icon, { size: 14 })),
      it.label,
      it.hint ? h('span', { class: 'ac-hint' }, it.hint) : null,
    );
    if (it.hold) holdable(btn, { onConfirm: run(it.onClick) });
    if (searchField) btn.dataset.search = [heading, it.label, it.hint, it.title].filter(Boolean).join(' ').toLowerCase();
    return btn;
  });
  const group = h('div', { focusgroup: 'menu nomemory', 'aria-label': anchor.getAttribute('aria-label') || anchor.textContent.trim() }, entries);
  const empty = searchField ? h('div', { class: 'picker-empty', hidden: true }, searchOpts.empty ?? t('menu.noMatch')) : null;
  const menu = h('div', { class: 'picker', popover: manual ? 'manual' : 'auto' }, searchField, group, empty);
  const hide = () => menu.hidePopover();
  menu.addEventListener('contextmenu', (e) => e.preventDefault()); // a right-click on the menu is not the page's
  const onOutside = (e) => {
    if (!menu.contains(e.target)) hide();
  };
  // Keys the menu takes go no further (the item's own keys, an arrow that would move the selection).
  const onKey = (e) => {
    if (e.key === 'Escape') hide();
    // Opened by the pointer, the focus is still on the item: the arrows step into the menu.
    else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !menu.contains(document.activeElement)) items_().at(e.key === 'ArrowDown' ? 0 : -1)?.focus();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  const items_ = () => [...group.querySelectorAll('button:not(:disabled)')];
  // Searchable menu: the field takes focus as the menu opens and narrows the items as the operator types;
  // Enter runs the first visible one. A heading without a match disappears; the action row always stays.
  if (searchField) {
    const matches = () => [...group.querySelectorAll('.picker-item:not(:disabled)')].filter((b) => !b.classList.contains('is-filtered'));
    const filter = () => {
      const q = searchField.value.trim().toLowerCase();
      let any = false;
      for (const b of group.querySelectorAll('.picker-item')) {
        const hit = !q || (b.dataset.search ?? '').includes(q);
        b.classList.toggle('is-filtered', !hit);
        if (hit) any = true;
      }
      for (const g of group.querySelectorAll('.picker-group')) {
        let el = g.nextElementSibling;
        let hit = false;
        while (el && !el.classList.contains('picker-group')) {
          if (el.classList.contains('picker-item') && !el.classList.contains('is-filtered')) {
            hit = true;
            break;
          }
          el = el.nextElementSibling;
        }
        g.classList.toggle('is-filtered', !hit);
      }
      for (const sep of group.querySelectorAll('.picker-sep')) sep.classList.toggle('is-filtered', !!q);
      empty.hidden = any;
    };
    searchField.addEventListener('input', filter);
    searchField.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        matches()[0]?.click();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const all = matches();
        (e.key === 'ArrowDown' ? all[0] : all.at(-1))?.focus({ preventScroll: true });
      } else if (e.key === 'Escape') {
        e.preventDefault(); // a type=search field would clear itself instead of closing the menu
        hide();
      }
    });
    filter();
  }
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
  // `toggle` fires a task later: the closing work waits for it, the opening work runs right after showPopover.
  let done = false;
  const closed = () => {
    if (done) return;
    done = true;
    anchor.setAttribute('aria-expanded', 'false');
    if (activePicker?.menu === menu) activePicker = null;
    document.removeEventListener('pointerdown', onOutside, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('blur', hide);
    markPickerDismissed(anchor);
    if (menu.contains(document.activeElement) || document.activeElement === document.body) anchor.focus({ focusVisible: fromKeyboard, preventScroll: true });
    setTimeout(() => menu.remove(), 200); // after the close transition
  };
  menu.addEventListener('toggle', (e) => (e.newState === 'open' ? anchor.setAttribute('aria-expanded', 'true') : closed()));
  anchor.setAttribute('aria-haspopup', 'menu');
  if (detached) document.body.append(menu);
  else anchor.after(menu); // right after its trigger: no implicit aria-details
  activePicker = { menu, anchor, closed };
  menu.showPopover({ source: anchor }); // `source` = implicit anchor for CSS anchor positioning
  if (at) placePicker({ getBoundingClientRect: () => ({ left: at.x, right: at.x, top: at.y, bottom: at.y }) }, menu, { gap: 2 });
  else placePicker(anchor, menu);
  if (manual) {
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', hide);
  }
  if (searchField) searchField.focus({ preventScroll: true });
  else if (fromKeyboard) (group.querySelector('.picker-item.active:not(:disabled)') ?? items_()[0])?.focus();
  return hide;
}

/**
 * The context menu of an item (a cue, a song, a file): right-click opens it at the pointer, a long press opens it
 * on touch and pen (where the browser fires no `contextmenu` of its own), and the keyboard's menu key or
 * Shift+F10 opens it under the focused item. `items(e)` builds the entries when it opens (the same entries as
 * openMenu); an empty list leaves the browser's own menu. `search` as for openMenu. Returns a disposer.
 */
export function contextMenu(el, items, { delay = 500, search = false } = {}) {
  let timer = null;
  let start = null;
  let pressedAt = -Infinity; // a long press and the browser's own contextmenu for it must open one menu
  let swallowClick = false;
  let selected = ''; // the text selected before the press
  const open = (e, { at = null, fromKeyboard = false } = {}) => {
    const list = items(e) ?? [];
    if (!list.length) return false;
    openMenu(el, list, { at, fromKeyboard, detached: true, manual: true, search });
    return true;
  };
  const cancel = () => {
    clearTimeout(timer);
    timer = null;
  };
  const onContext = (e) => {
    if (performance.now() - pressedAt < 800) return e.preventDefault(); // the long press already opened it
    // A keyboard-made contextmenu has no pointer position worth using: anchor it to the item instead.
    const keyboard = e.button !== 2 && !e.clientX && !e.clientY;
    if (!open(e, keyboard ? { fromKeyboard: true } : { at: { x: e.clientX, y: e.clientY } })) return;
    e.preventDefault();
    // Safari selects the word under a right-click before it asks for the menu. What the operator selected stays.
    const selection = getSelection();
    if (!keyboard && !selection.isCollapsed && String(selection) !== selected) selection.removeAllRanges();
  };
  const onDown = (e) => {
    swallowClick = false; // a long press whose finger slid off made no click: this press is a new one
    selected = String(getSelection());
    if (e.pointerType === 'mouse' || !e.isPrimary) return;
    start = { x: e.clientX, y: e.clientY };
    cancel();
    timer = setTimeout(() => {
      timer = null;
      if (!open(e, { at: start })) return;
      pressedAt = performance.now();
      swallowClick = true; // the release must not also click the item
    }, delay);
  };
  const onMove = (e) => {
    if (timer && start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 8) cancel(); // a scroll or a drag
  };
  const onClick = (e) => {
    if (!swallowClick) return;
    swallowClick = false;
    e.preventDefault();
    e.stopPropagation();
  };
  el.addEventListener('contextmenu', onContext);
  el.addEventListener('pointerdown', onDown);
  el.addEventListener('pointermove', onMove);
  el.addEventListener('pointerup', cancel);
  el.addEventListener('pointercancel', cancel);
  el.addEventListener('dragstart', cancel);
  el.addEventListener('click', onClick, true);
  return () => {
    cancel();
    el.removeEventListener('contextmenu', onContext);
    el.removeEventListener('pointerdown', onDown);
    el.removeEventListener('pointermove', onMove);
    el.removeEventListener('pointerup', cancel);
    el.removeEventListener('pointercancel', cancel);
    el.removeEventListener('dragstart', cancel);
    el.removeEventListener('click', onClick, true);
  };
}


/**
 * One-field prompt in a popover anchored to `anchor` (never a modal, never a backdrop): Enter submits,
 * Escape or a light dismiss cancels. Resolves the raw string or null, so a single value (a link key, a
 * name) never needs a modal over the show.
 */
export function promptPopover(anchor, { label = '', value = '', okLabel = 'OK', cancelLabel = 'Cancel' } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const input = h('input', { class: 'sc-input', type: 'text', value, autocomplete: 'off', spellcheck: false, 'aria-label': label });
    const ok = h('button', { type: 'button', class: 'sc-btn sc-btn-primary sc-btn-sm' }, okLabel);
    const cancel = h('button', { type: 'button', class: 'sc-btn sc-btn-sm' }, cancelLabel);
    const pop = h(
      'div',
      { class: 'picker sc-prompt', popover: 'auto' },
      label ? h('div', { class: 'sc-prompt-label' }, label) : null,
      input,
      h('div', { class: 'sc-prompt-actions' }, cancel, ok),
    );
    const finish = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
      pop.hidePopover();
    };
    ok.onclick = () => finish(input.value);
    cancel.onclick = () => finish(null);
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        finish(input.value);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        finish(null);
      }
    });
    pop.addEventListener('toggle', (e) => {
      if (e.newState === 'closed') {
        finish(null);
        setTimeout(() => pop.remove(), 200);
      }
    });
    anchor.after(pop);
    pop.showPopover({ source: anchor });
    placePicker(anchor, pop);
    input.focus();
    input.select();
  });
}

/**
 * Copy text to the clipboard → whether it worked. A refused clipboard API (a plain-HTTP LAN page, a denied
 * permission) falls back to copying a selected, invisible textarea.
 */
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    /* fall back to a selection copy */
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.cssText = 'position:fixed;inset:0;opacity:0;pointer-events:none';
  document.body.append(area);
  area.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
  }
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

/** A mouse wheel has no sideways axis: over a row that overflows, it scrolls the row across. */
export function wheelAcross(row) {
  row.addEventListener(
    'wheel',
    (e) => {
      if (row.scrollWidth <= row.clientWidth + 1 || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      row.scrollLeft += e.deltaY;
    },
    { passive: false },
  );
}

/**
 * A list that follows its live row: each step scrolls the row near the top of `scroller`, so the rows after it are in
 * view. Scrolling by hand (wheel, touch, the scrollbar) pauses that: the operator can read ahead without the list
 * jumping back. It goes on once the live row is in view again, or with resume(). `liveRow()` is the row's element,
 * null when the live one is not in the list.
 *
 *   update()    the live row or the list changed: go to it, unless paused
 *   resume()    follow again from the next update (the operator took a row)
 *   restart()   another list: from its top, following
 *   show(row)   bring another row to the middle (`row()` finds it); follows on only if the live row is in view there
 *
 * update and show act once the change that led to them is rendered (VanJS renders in a timeout), the last one called.
 */
export function followLive(scroller, liveRow) {
  let follow = true;
  let manual = false; // a hand is on the list: what it scrolls pauses, and is decided when it settles
  let timer;
  const rendered = (fn) => {
    clearTimeout(timer);
    timer = setTimeout(() => scroller.isConnected && fn());
  };
  const decide = () => {
    manual = false;
    const row = liveRow();
    if (!row) return void (follow = true);
    const r = row.getBoundingClientRect();
    const s = scroller.getBoundingClientRect();
    follow = r.top >= s.top - 1 && r.bottom <= s.bottom + 1;
  };
  const byHand = () => void (manual = true);
  scroller.addEventListener('wheel', byHand, { passive: true });
  scroller.addEventListener('touchmove', byHand, { passive: true });
  scroller.addEventListener('pointerdown', (e) => e.target === scroller && byHand()); // the scrollbar
  scroller.addEventListener('scroll', () => manual && (follow = false), { passive: true }); // not a wheel at the end of the list
  const settle = () => manual && decide();
  if ('onscrollend' in scroller) scroller.addEventListener('scrollend', settle);
  else scroller.addEventListener('scroll', debounce(settle, 150));
  const resume = () => {
    manual = false;
    follow = true;
  };
  return {
    resume,
    restart() {
      resume();
      scroller.scrollTop = 0;
    },
    update: () =>
      follow &&
      rendered(() => {
        const row = follow && liveRow();
        if (!row) return;
        manual = false;
        // A little of the previous row stays visible above, so the step reads as a step.
        const lead = Math.min(scroller.clientHeight * 0.18, 56);
        const top = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - lead;
        scroller.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
      }),
    show: (row) =>
      rendered(() => {
        row()?.scrollIntoView({ block: 'center' });
        decide();
      }),
  };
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

// One for the page, in the top layer: a panel's header and a scrolled list cut off whatever stands beside their controls.
let holdHint = null;
let holdHintTimer = 0;
function hideHoldHint() {
  clearTimeout(holdHintTimer);
  if (holdHint?.matches(':popover-open')) holdHint.hidePopover();
}
function showHoldHint(btn) {
  hideHoldHint();
  holdHint ??= h('div', { class: 'hold-hint', popover: 'manual', role: 'status' });
  if (!holdHint.isConnected) document.body.append(holdHint);
  holdHint.textContent = t('hold.hint');
  holdHint.showPopover();
  placePicker(btn, holdHint, { align: 'end' });
  holdHintTimer = setTimeout(hideHoldHint, 1600);
}

/**
 * holdable(btn): press-and-hold-to-fire for destructive controls (blackout-adjacent buttons, kill, clear).
 * A plain click does nothing; the fill sweeps across the button while held and fires on completion.
 * Works with mouse, touch (long-press) and keyboard (hold Enter/Space). No margins, no dialogs.
 * The pointer is captured while held, so a hand that drifts off a small control keeps the hold; releasing early
 * or dragging clearly away (more than 24 px) cancels it. `onShort` runs when a press is released before it fired
 * (a plain click), so a control can say that it needs a hold.
 */
export function holdable(btn, { ms = 550, onConfirm, onShort = null } = {}) {
  if (!btn || typeof onConfirm !== 'function') return btn;
  // A plain click does nothing but say so: "Hold to confirm" stands at the control for a moment (and is its tooltip).
  if (!btn.title) btn.title = t('hold.hint');
  onShort ??= () => showHoldHint(btn);
  let timer = null;
  let raf = 0;
  let origin = null;
  const paint = (p) => btn.style.setProperty('--hold', p.toFixed(4));
  const stop = (fire, { short = false } = {}) => {
    if (!timer) return;
    clearTimeout(timer);
    cancelAnimationFrame(raf);
    timer = null;
    origin = null;
    if (!fire && short) onShort?.();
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
    hideHoldHint();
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
      if (!timer) return;
      origin = { x: e.clientX, y: e.clientY };
      try {
        btn.setPointerCapture(e.pointerId);
      } catch {
        /* a synthetic or already-released pointer: the hold still runs, it just is not captured */
      }
    }
  });
  btn.addEventListener('pointermove', (e) => {
    if (origin && Math.hypot(e.clientX - origin.x, e.clientY - origin.y) > 24) stop(false);
  });
  btn.addEventListener('pointerup', () => stop(false, { short: true }));
  btn.addEventListener('pointercancel', () => stop(false));
  btn.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) {
      e.preventDefault();
      start();
    }
  });
  btn.addEventListener('keyup', (e) => (e.key === 'Enter' || e.key === ' ') && stop(false, { short: true }));
  btn.addEventListener('contextmenu', (e) => timer && e.preventDefault()); // long-press on touch
  return btn;
}

/** This view of this station: a panel shown twice, or on two stations, has two. */
export const viewId = (ctx) => `${ctx.instanceId}-${Math.random().toString(36).slice(2, 8)}`.replace(/[^\w-]/g, '-');

/**
 * Holds the liveliness token `key()` names while the panel is visible, so that its backend knows what is looked at; null: none.
 * The function it returns asks `key()` again.
 */
export function holdToken(ctx, key) {
  let held = null; // [key, release]
  const update = () => {
    const want = ctx.suspended ? null : key();
    if ((held?.[0] ?? null) === want) return;
    held?.[1]();
    held = want ? [want, ctx.bus.token(want)] : null;
  };
  ctx.onSuspend(update);
  ctx.addDisposer(() => held?.[1]());
  update();
  return update;
}

// ───────────────────────── shared VanJS components ─────────────────────────
// The DOM vocabulary every panel should use. The same names are CSS classes in styles.css;
// extension code passes only its domain modifier (`og-*`, `rd-*`, …) on top of these.

const { button: vbutton, div: vdiv, span: vspan, select: vselect, option: voption, b: vb } = van.tags;

/**
 * Flat button. `size` is sm | xs | icon; `active` fills with the accent. `icon` accepts a shared icon
 * name or legacy glyph. `hold: true` uses press-and-hold and calls onClick only on completion.
 */
export function Btn({ label, icon, title, size = '', active = false, hold = false, onClick, class: cls = '', disabled = false, type = 'button', ...rest } = {}, ...children) {
  const el = vbutton(
    {
      type,
      class: cx('sc-btn', size && `sc-btn-${size}`, active && 'is-active', cls),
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
export function Field({ label, control, class: cls = '', ...rest } = {}) {
  return vdiv(
    { class: cx('sc-field', cls), ...rest },
    vspan({ class: 'sc-field-label' }, label),
    vdiv({ class: 'sc-field-control' }, ...(Array.isArray(control) ? control : [control])),
  );
}

/** Card frame for the shared grids; media is the thumbnail node. */
export function Card({ media, title, tip, class: cls = '', ...rest } = {}, ...children) {
  return vdiv(
    { class: cx('sc-card', cls), ...(tip ? { title: tip } : {}), ...rest },
    media != null ? vdiv({ class: 'sc-card-media' }, media) : null,
    vdiv(
      { class: 'sc-card-body' },
      vdiv({ class: 'sc-card-text' }, title != null ? vdiv({ class: 'sc-card-title' }, title) : null, ...children),
    ),
  );
}

/**
 * One body section: an uppercase heading with optional trailing controls, then the content.
 * `title` may be a string or nodes; `actions` are nodes placed at the heading's end.
 */
export function Section({ title, actions = null, class: cls = '', ...rest } = {}, ...children) {
  const head = title != null || actions ? vdiv({ class: 'sc-sec-h' }, title ?? '', actions ? vspan({ class: 'sc-grow' }) : null, ...(actions ? [].concat(actions) : [])) : null;
  return vdiv({ class: cx('sc-sec', cls), ...rest }, head, ...children);
}

/** The empty or "pick something" state of a panel body: a bold line and an optional hint. */
export function Empty(text, hint = null, { class: cls = '', ...rest } = {}) {
  return vdiv({ class: cx('sc-empty', cls), ...rest }, ...(hint != null ? [vb(text), vdiv(hint)] : [text]));
}

/** A strip across the top of a panel body (backend offline, engine missing): `level` err | warn | info. */
export function Banner({ level = 'err', icon: ico = 'warning', class: cls = '', ...rest } = {}, ...children) {
  return vdiv({ class: cx('sc-banner', level !== 'err' && level, cls), role: 'status', ...rest }, ico ? iconEl(ico, { size: 12 }) : null, ...children);
}

/**
 * The health level of a status state, one map for every panel's status light (`<sc-led>` / LED classes):
 * '' (idle) | 'ok' | 'warn' | 'err'. Health only: on air is the row's red bar (`.sc-row.is-live`), never the
 * light, so a streaming output and a failed one never look alike.
 */
const HEALTH = {
  live: 'ok',
  running: 'ok',
  ok: 'ok',
  ready: 'ok',
  starting: 'warn',
  connecting: 'warn',
  restarting: 'warn',
  retry: 'warn',
  lost: 'warn',
  unavailable: 'warn',
  error: 'err',
  crashed: 'err',
  failed: 'err',
};
export const healthLevel = (state) => HEALTH[state] ?? '';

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
 * `label` names the input for a screen reader. `onEnd(byKey)` runs once the input is gone, committed or not: a list that
 * must not be drawn again while a name is typed goes on from there; `byKey`: Enter or Escape, not a blur.
 */
export function inlineEdit(host, { value = '', onCommit, onEnd, label = '', placeholder = null, allowEmpty = false } = {}) {
  if (!host || host.querySelector('input')) return;
  const prev = [...host.childNodes];
  const input = document.createElement('input');
  input.className = 'inline-edit';
  input.value = value ?? '';
  if (placeholder != null) input.placeholder = placeholder;
  if (label) input.setAttribute('aria-label', label);
  input.spellcheck = false;
  host.replaceChildren(input);
  input.focus();
  let done = false;
  const finish = (commit, byKey = false) => {
    if (done) return;
    done = true;
    host.replaceChildren(...prev);
    const v = input.value.trim();
    if (commit && (v || allowEmpty) && v !== value) onCommit?.(v);
    onEnd?.(byKey);
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      finish(true, true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finish(false, true);
    }
  });
  input.addEventListener('blur', () => finish(true));
}

// ───────────────────────── cue drag & drop ─────────────────────────

/**
 * One drag payload for "this content is a cue item": a panel that offers content for the Rundown (the
 * song library, the media library, the Graphics panel) drags the contributed cue item it fills
 * (`"<ext>.<id>"` of a manifest `"contributes": { "rundown.cue": … }` entry) plus its values:
 *   { item, channel?, value?, title?, actions? }
 * `value` fills the item's first action; `actions` replaces them verbatim (`{channel}` filled with
 * `channel`, else the contributor's first channel). The Rundown builds the cue (`cueFromDrop`).
 */
const CUE_DROP = 'application/x-studio-cue';

/** Start a cue drag. Also drags plain text (the title or value) for targets outside the hub. */
export function cueDrag(e, payload) {
  e.dataTransfer.setData(CUE_DROP, JSON.stringify(payload));
  e.dataTransfer.setData('text/plain', String(payload?.title ?? payload?.value ?? ''));
  e.dataTransfer.effectAllowed = 'copy';
}

/** Is this drag a cue drop? Data is unreadable during dragover, so only the type is checked. */
export const hasCueDrop = (e) => !!e.dataTransfer?.types?.includes(CUE_DROP);

/**
 * "Add to the rundown" without a drag: a panel that offers content calls addCue(payload) with the same payload
 * it drags; a panel that collects cues (the Rundown) registers with onCueAdd(fn) while it is mounted. Neither
 * names the other. The last registered collector wins; with none mounted in this page, the shell's cue service
 * (setCueService: the backend an extension declares as `shell.cueTarget`) appends the cue, so no Rundown panel
 * has to be open. addCue resolves { title, rundown }, or null when nothing took the payload.
 */
const cueSinks = new Set();
let cueService = null; // { available(), add(payload) }
export function onCueAdd(fn) {
  cueSinks.add(fn);
  return () => cueSinks.delete(fn);
}
export const setCueService = (service) => void (cueService = service);
export const canAddCue = () => cueSinks.size > 0 || !!cueService?.available();
export async function addCue(payload) {
  const sink = [...cueSinks].at(-1);
  if (sink) return (await sink(payload)) || null;
  return cueService?.available() ? (await cueService.add(payload)) || null : null;
}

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

let pickedIn = ''; // the id of the field a result was just picked in, until the operator's next key or press

/**
 * autocomplete(input, options, { onPick, limit, none, openOnFocus, query }): a prefix-search dropdown under a text input.
 * options(query) → items (array) or a Promise of items (an async source arrives pre-filtered):
 *   { value, label?, hint?, icon?, disabled?, current? } — value goes into the input; label/hint/icon are display;
 *   the list opens at the `current` one.
 * Sync lists are ranked here: every word of the query must match, startsWith beats substring,
 * whatever the case and diacritics. Arrow keys move the highlight, Enter picks it, Esc closes; the input keeps
 * focus and typing throughout. `onPick(it)` receives the item (value already in the input).
 * At most `limit` items are shown; `none` is the line shown when nothing matches (else the list closes). With
 * `openOnFocus: false` the list opens on a click, an arrow key or typing, like a dropdown. `query()` is what is
 * searched for (default: the input's text; '' for a field that shows its value until something is typed). With
 * nothing searched for no item is highlighted but the `current` one, so Enter takes only what was chosen.
 * Returns { close() }.
 */
export function autocomplete(input, options, { onPick, limit = 12, none = '', openOnFocus = true, query = () => input.value } = {}) {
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
    pickedIn = input.id;
    for (const type of ['keydown', 'pointerdown']) document.addEventListener(type, () => (pickedIn = ''), { capture: true, once: true });
    if (it?.value != null) input.value = it.value;
    onPick?.(it);
  };
  const setActive = (i) => {
    active = items.length ? (i + items.length) % items.length : -1;
    [...list.children].forEach((c, j) => c.classList.toggle('active', j === active));
    list.children[active]?.scrollIntoView({ block: 'nearest' });
  };
  const rank = (arr, q) => {
    const words = fold(q).split(/\s+/).filter(Boolean);
    if (!words.length) return arr;
    const score = (it) => {
      const v = fold(it.value);
      const l = fold(it.label);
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
    active = Math.max(query().trim() && items.length ? 0 : -1, Math.min(active, items.length - 1));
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
          h('span', { class: 'picker-ico', 'aria-hidden': 'true' }, iconEl(it.icon, { size: 14 })),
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
      src = options(query());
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
    if (!input.isConnected) return close(); // its panel rebuilt the field meanwhile
    const arr = prefiltered ? (src ?? []) : Array.isArray(src) ? rank(src, query()) : (src ?? []);
    render(arr.length || !none ? arr.slice(0, limit) : [{ label: none, disabled: true }]);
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
    const current = items.findIndex((it) => it.current);
    if (current >= 0) setActive(current);
  };
  input.addEventListener('input', () => {
    active = -1; // a new query starts at its best match, not where the arrows left the last list
    refresh();
  });
  // Focus shows the catalog, including suggestions for the value already in a filled field (and reopens the
  // list if a panel re-render had to replace the input while the operator was typing).
  // Not when the pick itself made the panel rebuild the field: the list would cover the next one.
  const enter = () => (input.id && input.id === pickedIn) || refresh();
  if (openOnFocus) input.addEventListener('focus', enter);
  input.addEventListener('click', () => refresh()); // also in a field that already has the focus
  if (openOnFocus && document.activeElement === input) enter(); // focused before this was attached (a new cue's field)
  input.addEventListener('blur', () => {
    // Native popovers light-dismiss on their own; the fallback also closes when focus leaves the field.
    setTimeout(() => {
      if (document.activeElement !== input && !list.contains(document.activeElement)) close();
    }, 0);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!isOpen()) {
        refresh().then(() => items.some((it) => it.current) || setActive(e.key === 'ArrowDown' ? 0 : items.length - 1));
      } else setActive(e.key === 'ArrowDown' ? active + 1 : Math.max(active, 0) - 1);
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
 * A panel with a saved selection passes `{ keep: true }` while its initial KV replay is still arriving:
 * a saved channel that is not in the list yet must not be replaced by the first one (the panel's own
 * settle step picks a fallback once the replay is complete). This is what makes a refresh keep the
 * operator's channel.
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
    labels = {},
    addItems = null,
    menuBefore = null,
    menuAfter = null,
    rename = null,
    remove = null,
    save = null,
    removeChannel = null,
  } = {},
) {
  const records = new Map(); // id → channel record
  let list = [];
  let current = value ?? null;

  const nameOf = (c) => String(c?.name ?? c?.id ?? '');
  const orderOf = (c) => (Number.isFinite(c?.order) ? c.order : 1e9);
  const sort = () => [...records.values()].sort((a, b) => orderOf(a) - orderOf(b) || nameOf(a).localeCompare(nameOf(b)));
  const keyOf = (id) => `channel/${ext}/${id}`;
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

  function render() {
    list = sort();
    select.setOptions(list.map((c) => ({ value: c.id, label: nameOf(c) })));
    select.value = current ?? '';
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
    /**
     * `keep`: leave the current selection alone when it is not in `next` yet (the initial KV replay delivers
     * channels one at a time; a panel must not fall back to the first before its saved channel arrives). The
     * panel's own settle step picks a fallback once the replay is complete.
     */
    setChannels(next, { prefer = null, notify = true, keep = false } = {}) {
      const previous = current;
      records.clear();
      for (const raw of Array.isArray(next) ? next : []) {
        if (!raw || typeof raw.id !== 'string' || !raw.id) continue;
        records.set(raw.id, { ...raw });
      }
      if (!records.has(current)) {
        if (prefer && records.has(prefer)) current = prefer;
        else if (!keep) current = listEmpty() ?? null;
      }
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
      items.push('-', { icon: 'trash', label: labels.remove ?? 'Remove', hold: true, onClick: () => (remove ? remove(rec) : defaultRemove(rec)) });
    } else if (menuAfter) {
      items.push(...(menuAfter(api) ?? []));
    }
    return items;
  };

  /** Rename in place: the header select swaps for an input until Enter/Escape (the form the OGraf panel uses). */
  function defaultRename(rec) {
    const el = select.el;
    const input = Object.assign(document.createElement('input'), { className: 'sc-input grow', value: nameOf(rec), spellcheck: false, 'aria-label': labels.renamePrompt ?? labels.rename ?? 'Name' });
    el.before(input);
    el.hidden = true;
    input.focus();
    input.select();
    let done = false;
    const finish = (commit) => {
      if (done) return;
      done = true;
      const name = input.value.trim();
      input.remove();
      el.hidden = false;
      el.focus();
      if (commit && name && name !== nameOf(rec)) write(rec.id, { name });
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

  function defaultRemove(rec) {
    // The menu item holds before it fires (no dialog); the record can be re-created from the menu.
    write(rec.id, null);
  }

  if (menu) {
    ctx.header.addMenu({ icon: 'more', title: labels.menu ?? title, items: menuItems });
  }
  render();
  return channelApi;
}

/**
 * Follow `channel/<ext>/*` into a picker: one watch for the channel records, kept in order, holding the current
 * selection until the initial replay completes (a saved channel must not be replaced by the first one seen).
 * Then `onSelect(id)` runs when the channel must change (none chosen, or the current one was deleted) and
 * `onSettle()` when it does not (the panel renders with the final records). `onUpdate(id, record)` runs when the
 * current channel's record changes. Returns { get(id), list(), dispose() }.
 */
export function followChannels(ctx, picker, { ext, current, onSelect, onSettle = () => {}, onUpdate = () => {} }) {
  const records = new Map();
  let ready = false;
  const list = () =>
    [...records.values()].sort(byOrderThenName);
  const settle = () => {
    const cur = current();
    const l = list();
    if (!cur && l.length) onSelect(l[0].id);
    else if (cur && !records.has(cur)) onSelect(l[0]?.id ?? null);
    else onSettle();
  };
  const off = ctx.kv.watch(`channel/${ext}/*`, (key, value) => {
    const id = key.slice(`channel/${ext}/`.length);
    if (value === undefined) records.delete(id);
    else records.set(id, { ...value, id });
    // The initial replay has no order; wait for its end before choosing the first channel by order.
    picker.setChannels(list(), { notify: false, keep: !ready });
    if (id === current()) onUpdate(id, records.get(id) ?? null);
    if (ready) settle();
  });
  off.ready.then(() => {
    ready = true;
    settle();
  });
  return { get: (id) => records.get(id) ?? null, list, dispose: () => off() };
}

const sheet = (css) => {
  const s = new CSSStyleSheet();
  s.replaceSync(css);
  return s;
};

// ───────────────────────── <sc-fader>, <sc-knob> ─────────────────────────

const FADER_CSS = sheet(`
:host { --c: var(--fader-color, var(--accent, #3b82f6)); display:inline-flex; flex-direction:column; align-items:center; gap:4px;
  width:44px; height:100%; min-height:120px; user-select:none; -webkit-user-select:none; touch-action:none; outline:none; box-sizing:border-box; }
:host([disabled]) { opacity:.45; pointer-events:none; }
.tw { position:relative; flex:1; min-height:0; width:100%; display:flex; justify-content:center; padding:8px 0; box-sizing:border-box; cursor:ns-resize; }
.track { position:relative; width:4px; height:100%; border-radius:0; background:var(--bg-deep,#0d0d0d); border:1px solid var(--border-strong,#4a4a4a); }
.fill { position:absolute; left:0; right:0; bottom:0; height:calc(var(--p,0) * 100%); border-radius:0; background:var(--c); }
.thumb { position:absolute; left:50%; bottom:calc(var(--p,0) * 100%); width:32px; height:16px; transform:translate(-50%, 50%);
  border:1px solid var(--border-strong,#4a4a4a); border-radius:0; background:var(--header-2,#303030); cursor:grab; }
.thumb::after { content:''; position:absolute; left:4px; right:4px; top:50%; height:2px; margin-top:-1px; border-radius:0; background:var(--c); }
:host([dragging]) .thumb { cursor:grabbing; background:var(--header,#272727); }
:host(:focus-visible) .thumb { outline:2px solid var(--c); outline-offset:1px; }
.readout { font:600 11px/1 var(--mono, ui-monospace, monospace); color:var(--text, #f2f2f2); font-variant-numeric:tabular-nums; min-width:4ch; text-align:center; white-space:nowrap; }
.label { font:600 10px/1.1 var(--sans, system-ui); letter-spacing:.06em; text-transform:uppercase; color:var(--text-dim, #a0a0a0); max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.label:empty { display:none; }
/* horizontal: readout, track, label in a row; 0 at the left */
:host([orientation=horizontal]) { flex-direction:row; width:100%; height:44px; min-height:0; gap:8px; }
:host([orientation=horizontal]) .tw { flex:1; height:100%; width:auto; min-width:0; padding:0 12px; align-items:center; cursor:ew-resize; }
:host([orientation=horizontal]) .track { width:100%; height:4px; }
:host([orientation=horizontal]) .fill { top:0; bottom:0; left:0; right:auto; width:calc(var(--p,0) * 100%); height:auto; }
:host([orientation=horizontal]) .thumb { top:50%; left:calc(var(--p,0) * 100%); bottom:auto; width:16px; height:32px; transform:translate(-50%, -50%); }
:host([orientation=horizontal]) .thumb::after { left:50%; right:auto; top:4px; bottom:4px; width:2px; height:auto; margin:0 0 0 -1px; }
`);

/**
 * What a fader and a knob share: a value of 0…1 (`value`, its text by `format`), dragged (Shift: ten times finer),
 * stepped with the keys and, with `wheel`, the mouse wheel; a double-click sets `default`. `input` comes with every
 * change by hand and `change` at its end, both with `detail.value` (`detail.fine`: with Shift); `step` is the least that a
 * key moves it. An element says how a press takes hold: `grab(e, path)`
 * → { along(e), len, at? }, the pointer's place on a travel of `len` px and the value to jump to, or null beside it.
 */
class ScLevel extends HTMLElement {
  static observedAttributes = ['value', 'label', 'format', 'orientation'];
  #value = 0;
  #dragging = false;
  #holdUntil = 0;
  #pending;
  #readout;
  #label;

  constructor(css, html) {
    super();
    const root = this.attachShadow({ mode: 'open' });
    root.adoptedStyleSheets = [css];
    root.innerHTML = html;
    this.#readout = root.querySelector('.readout');
    this.#label = root.querySelector('.label');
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
      case 'label':
        this.#label.textContent = v ?? '';
        this.setAttribute('aria-label', v ?? '');
        break;
    }
    if (this.isConnected) this.#renderStatic();
    this.#render();
  }

  get value() {
    return this.#value;
  }

  /** External updates are deferred while it is held to avoid echo jitter. */
  set value(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return;
    if (this.held) {
      this.#pending = n;
      return;
    }
    this.#set(n, false);
  }

  /** In the operator's hand, or just let go. */
  get held() {
    return this.#dragging || performance.now() < this.#holdUntil;
  }

  get horizontal() {
    return this.getAttribute('orientation') === 'horizontal';
  }

  #set(v, emit, change = false, fine = false) {
    const clamped = clamp(v);
    if (clamped === this.#value) return;
    this.#value = clamped;
    this.#render();
    if (emit) this.dispatchEvent(new CustomEvent('input', { detail: { value: clamped, fine }, bubbles: true, composed: true }));
    if (change) this.dispatchEvent(new CustomEvent('change', { detail: { value: clamped, fine }, bubbles: true, composed: true }));
  }

  #format() {
    switch (this.getAttribute('format')) {
      case 'pct':
        return `${Math.round(this.#value * 100)}%`;
      default:
        return this.#value.toFixed(2);
    }
  }

  #render() {
    if (!this.#readout) return;
    this.style.setProperty('--p', this.#value.toFixed(5));
    const text = this.#format();
    if (this.#readout.textContent !== text) this.#readout.textContent = text;
    this.setAttribute('aria-valuenow', String(this.#value));
  }

  #renderStatic() {
    this.setAttribute('aria-valuemin', '0');
    this.setAttribute('aria-valuemax', '1');
    this.setAttribute('aria-orientation', this.horizontal ? 'horizontal' : 'vertical');
  }

  /** Let go: what came from outside meanwhile is shown once the echoes of the hand are over. */
  #release() {
    this.#holdUntil = performance.now() + 250;
    setTimeout(() => {
      if (this.#pending === undefined || this.held) return;
      const v = this.#pending;
      this.#pending = undefined;
      this.#set(v, false);
    }, 270);
  }

  #onDown = (e) => {
    if (e.button !== 0 || this.hasAttribute('disabled')) return;
    const hold = this.grab(e, e.composedPath());
    if (!hold) return;
    e.preventDefault();
    this.focus({ preventScroll: true });
    const { along, len } = hold;
    let acc = hold.at ?? this.#value;
    this.#set(acc, true);
    let last = along(e);
    this.#dragging = true;
    this.toggleAttribute('dragging', true);
    this.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const delta = ((along(ev) - last) / len) * (ev.shiftKey ? 0.1 : 1);
      last = along(ev);
      acc = clamp(acc + delta);
      this.#set(acc, true, false, ev.shiftKey);
    };
    const up = () => {
      this.removeEventListener('pointermove', move);
      this.removeEventListener('pointerup', up);
      this.removeEventListener('pointercancel', up);
      this.#dragging = false;
      this.toggleAttribute('dragging', false);
      this.#release();
      this.dispatchEvent(new CustomEvent('change', { detail: { value: this.#value }, bubbles: true, composed: true }));
    };
    this.addEventListener('pointermove', move);
    this.addEventListener('pointerup', up);
    this.addEventListener('pointercancel', up);
  };

  #nudge(delta, fine) {
    if (this.hasAttribute('disabled')) return;
    this.#release();
    this.#set(this.#value + delta, true, true, fine);
  }

  #onKey = (e) => {
    const step = Number(this.getAttribute('step')) || (e.shiftKey ? 0.001 : 0.01);
    const map = {
      ArrowUp: step,
      ArrowRight: step,
      ArrowDown: -step,
      ArrowLeft: -step,
      PageUp: 0.1,
      PageDown: -0.1,
      Home: -1,
      End: 1,
    };
    if (!(e.key in map)) return;
    e.preventDefault();
    this.#nudge(map[e.key], e.shiftKey);
  };

  #onWheel = (e) => {
    if (!this.hasAttribute('wheel')) return;
    e.preventDefault();
    this.#nudge((e.deltaY < 0 ? 1 : -1) * (e.shiftKey ? 0.002 : 0.02), e.shiftKey);
  };
}

class ScFader extends ScLevel {
  constructor() {
    super(FADER_CSS, `<div class="readout" part="readout"></div><div class="tw" part="track-wrap"><div class="track" part="track"><div class="fill" part="fill"></div><div class="thumb" part="thumb"></div></div></div><div class="label" part="label"></div>`);
  }

  /** The thumb is dragged from where it is; a press beside it brings it there. */
  grab(e, path) {
    const [wrap, track, thumb] = ['.tw', '.track', '.thumb'].map((s) => this.shadowRoot.querySelector(s));
    if (!path.includes(wrap)) return null;
    const rect = track.getBoundingClientRect();
    const { horizontal } = this;
    const len = (horizontal ? rect.width : rect.height) || 1;
    return {
      len,
      along: (ev) => (horizontal ? ev.clientX : -ev.clientY), // growing toward 1: up, or right when horizontal
      at: path.includes(thumb) ? null : clamp(horizontal ? (e.clientX - rect.left) / len : 1 - (e.clientY - rect.top) / len),
    };
  }
}

const KNOB_CSS = sheet(`
:host { --c: var(--fader-color, var(--accent, #3b82f6)); --size: max(20px, var(--target, 0px)); display:inline-flex; align-items:center; gap:5px; min-width:0; vertical-align:middle; user-select:none; -webkit-user-select:none; outline:none; }
:host([disabled]) { opacity:.45; pointer-events:none; }
svg { flex:none; width:var(--size); height:var(--size); overflow:visible; fill:none; cursor:ns-resize; touch-action:none; }
.ring, .fill { stroke-width:3; }
.ring { stroke:var(--border-strong,#4a4a4a); }
.fill { stroke:var(--c); stroke-dasharray:var(--p,0) 2; }
.cap { fill:var(--header-2,#303030); }
.mark { stroke:var(--text,#f2f2f2); stroke-width:2; transform-origin:12px 12px; transform:rotate(calc(-135deg + var(--p,0) * 270deg)); }
:host(:hover) .cap, :host([dragging]) .cap { fill:var(--border-strong,#4a4a4a); }
:host(:focus-visible) svg { outline:2px solid var(--c); outline-offset:1px; }
.readout { min-width:4ch; font:600 11px/1 var(--mono, ui-monospace, monospace); color:var(--text, #f2f2f2); font-variant-numeric:tabular-nums; white-space:nowrap; }
.label { font:600 10px/1.1 var(--sans, system-ui); color:var(--text-dim, #a0a0a0); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.label:empty { display:none; }
`);
/** Pixels of a drag over a knob's whole range: more than a row is high, for a fine hand. */
const KNOB_TRAVEL = 160;

class ScKnob extends ScLevel {
  constructor() {
    const arc = 'pathLength="1" d="M5.28 18.72A9.5 9.5 0 1 1 18.72 18.72"';
    super(KNOB_CSS, `<svg viewBox="0 0 24 24" part="knob" aria-hidden="true"><circle cx="12" cy="12" r="12" fill="transparent"/><path class="ring" ${arc}/><path class="fill" ${arc}/><circle class="cap" cx="12" cy="12" r="6.5"/><path class="mark" d="M12 10V4"/></svg><div class="readout" part="readout"></div><div class="label" part="label"></div>`);
  }

  /** Turned by a drag from where it is: a press alone changes nothing. */
  grab(_e, path) {
    return path.includes(this.shadowRoot.querySelector('svg')) ? { len: KNOB_TRAVEL, along: (ev) => ev.clientX - ev.clientY } : null;
  }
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
`);

class ScMeter extends HTMLElement {
  static observedAttributes = ['value', 'min', 'max'];
  #v = 0;
  #ariaT = 0;

  constructor() {
    super();
    const root = this.attachShadow({ mode: 'open' });
    root.adoptedStyleSheets = [METER_CSS];
    root.innerHTML = `<div class="bar" part="bar"></div>`;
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
    this.style.setProperty('--v', n.toFixed(4));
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
button { all:unset; box-sizing:border-box; flex:1; display:inline-flex; align-items:center; justify-content:center; gap:6px;
  min-width:56px; height:var(--h, 24px); min-height:var(--target, 0px); padding:0 9px; border-radius:0; cursor:pointer; white-space:nowrap;
  font:700 11px/1 var(--sans, system-ui); letter-spacing:.08em; text-transform:uppercase; color:var(--text-dim, #a0a0a0);
  background: var(--header-2, #303030); transition: background .08s, color .08s; }
button:hover { color:var(--text, #f2f2f2); background: var(--border, #343434); }
button:focus-visible { outline:2px solid var(--on); outline-offset:1px; }
:host([checked]) button { color:#fff; background: var(--on); }
.led { width:5px; height:5px; border-radius:0; background:var(--text-faint, #707070); flex:none; }
:host([checked]) .led { background:#fff; }
:host([momentary]) .led { display:none; }
:host([disabled]) { opacity:.45; pointer-events:none; }
`);

class ScToggle extends HTMLElement {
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
:host([state=ok]) { background:var(--ok,#10b981); }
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
  ['sc-knob', ScKnob],
  ['sc-meter', ScMeter],
  ['sc-toggle', ScToggle],
  ['sc-led', ScLed],
]) {
  if (!customElements.get(name)) customElements.define(name, cls);
}
