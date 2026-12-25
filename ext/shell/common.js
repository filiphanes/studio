/**
 * Helpers shared by the shell panels, and their stylesheet (injected once per page).
 */
import { t } from '@studio/i18n';
import { CSS } from './style.js';

/** Inject the panels' stylesheet (once per page). */
export const useStyle = (ctx) => ctx.ui.injectCss('shell-panels', CSS);

export const pad = (n, w = 2) => String(n).padStart(w, '0');
export const fmtDuration = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
};

export const STATUS_CLASS = { running: 'ok', starting: 'info', restarting: 'warn', crashed: 'err', stopped: '', disabled: '', incompatible: 'warn', 'ui-only': 'info', remote: 'ok', elsewhere: '', offline: 'warn', pending: 'warn' };
export const statusInfo = (s) => [STATUS_CLASS[s] ?? '', s in STATUS_CLASS ? t(`status.${s}`) : String(s ?? '?').toUpperCase()];
export const STATUS_RANK = { pending: -1, running: 0, remote: 0, starting: 1, restarting: 2, crashed: 3, offline: 3, stopped: 4, disabled: 5, incompatible: 3, 'ui-only': 6, elsewhere: 6 };

