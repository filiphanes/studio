/**
 * Toasts and screen-reader announcements, shared by the shell and the panel page.
 * Errors stay until dismissed; other toasts auto-dismiss, paused while hovered or focused.
 */
import van from 'vanjs-core';
import { t } from '@studio/i18n';
import { iconEl } from '@studio/ui-kit';

const { div, span, button } = van.tags;

// Notifications region: one popover="manual" container in the top layer (above menus), named for screen readers.
const toastBox = div({ class: 'toasts', popover: 'manual', role: 'region', 'aria-label': () => t('toast.region') });
const liveRegion = div({ class: 'visually-hidden', 'aria-live': 'polite' }); // fallback for ariaNotify()
document.body.append(toastBox, liveRegion);

export function announce(text) {
  if (typeof document.ariaNotify === 'function') document.ariaNotify(text);
  else {
    liveRegion.textContent = '';
    requestAnimationFrame(() => (liveRegion.textContent = text));
  }
}

/**
 * toast(message, kind, ms, { action, closable }) → close(). `message` is text, or an element whose owner announces it.
 * `action` = { label, onClick } adds one button (an Undo) that runs it and closes the toast; `closable: false` leaves
 * out the ✕. `ms` Infinity: it stays, like an error.
 */
export function toast(message, kind = 'info', ms = 4500, { action = null, closable = true } = {}) {
  const close = () => {
    clearTimeout(timer);
    const wasFocused = el.contains(document.activeElement);
    el.classList.add('out');
    setTimeout(() => {
      el.remove();
      if (wasFocused) toastBox.querySelector('.toast-close')?.focus();
      if (!toastBox.childElementCount && toastBox.matches(':popover-open')) toastBox.hidePopover();
    }, 300);
  };
  const el = div(
    { class: `toast ${kind}` },
    span({ class: 'toast-msg' }, message),
    action
      ? button(
          {
            class: 'toast-action',
            type: 'button',
            onclick: () => {
              close();
              action.onClick();
            },
          },
          action.label,
        )
      : null,
    closable ? button({ class: 'toast-close', type: 'button', 'aria-label': t('toast.close'), title: t('toast.close'), onclick: close }, iconEl('close', { size: 11 })) : null,
  );
  let timer = null;
  const arm = () => kind !== 'error' && ms !== Infinity && (timer = setTimeout(close, ms));
  for (const ev of ['pointerenter', 'focusin']) el.addEventListener(ev, () => clearTimeout(timer));
  el.addEventListener('pointerleave', () => !el.contains(document.activeElement) && arm());
  el.addEventListener('focusout', (e) => !el.contains(e.relatedTarget) && arm());
  toastBox.append(el);
  if (!toastBox.matches(':popover-open')) toastBox.showPopover();
  if (typeof message === 'string') announce(message);
  arm();
  return close;
}
