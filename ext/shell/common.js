/**
 * Helpers shared by the shell panels, and their stylesheet (injected once per page).
 */
import { t, localized } from '@studio/i18n';
import { CSS } from './style.js';

/** Inject the panels' stylesheet (once per page). */
export const useStyle = (ctx) => ctx.presenter.injectCss('shell-panels', CSS);

/** Titles are locale keys `panel.<ext>.<id>` / `output.<ext>.<id>` in the extension catalog. */
export const catalogText = (key, ns) => {
  if (!ns) return null;
  const v = t(key, null, ns);
  return v === key ? null : v;
};
export const outputTitle = (o) => {
  const id = String(o.id ?? '').split('/')[1] ?? '';
  return catalogText(`output.${o.extension}.${id}`, o.extension) ?? localized(o, 'title') ?? o.id ?? '';
};

export const pad = (n, w = 2) => String(n).padStart(w, '0');
export const fmtDuration = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
};

export const STATUS_CLASS = { running: 'ok', starting: 'info', restarting: 'warn', crashed: 'err', stopped: '', disabled: '', 'ui-only': 'info', remote: 'info', unreachable: 'err' };
export const statusInfo = (s) => [STATUS_CLASS[s] ?? '', s in STATUS_CLASS ? t(`status.${s}`) : String(s ?? '?').toUpperCase()];
export const STATUS_RANK = { running: 0, starting: 1, restarting: 2, crashed: 3, stopped: 4, disabled: 5, 'ui-only': 6, remote: 7, unreachable: 8 };

/** Column choices survive panel remounts and are private to each layout tab (ctx.state). */
export const storedColumns = (ctx, key, fallback = []) => {
  const v = ctx.state.get()[key];
  return Array.isArray(v) ? v : fallback;
};
export const storeColumns = (ctx, key) => (hidden) => ctx.state.set({ [key]: hidden });

export const copyText = async (text) => {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    /* plain-HTTP LAN or denied permission: fall back to a selection copy */
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.cssText = 'position:fixed;inset:0;opacity:0;pointer-events:none';
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
};
