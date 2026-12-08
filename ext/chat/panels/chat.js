/**
 * Chat panel: the shared operator chat.
 *
 * The panel is a window on the backend's chat/message/<id> records. Sending and clearing are the backend
 * commands chat.send and chat.clear, so the read-only history has one owner; this panel never writes it.
 */
import { CSS } from '../style.js';
import { MAX_TEXT, MESSAGE_PREFIX, byTime, messageOf, normalizeText } from '../common.js';

export const icon = 'chat'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';

export function mount(el, ctx) {
  ctx.ui.injectCss('chat-panel', CSS);
  const { h, iconEl } = ctx.ui;
  const t = ctx.t;

  const messages = new Map(); // key → message
  const rows = new Map(); // message id → { el, author, time, text }
  let online = ctx.backend.online;
  let stick = true;
  let renderQueued = false;
  let sending = false;
  let clearing = false;
  let disposed = false;

  const lang = document.documentElement.lang || undefined;
  const timeFmt = new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit' });
  const dateTimeFmt = new Intl.DateTimeFormat(lang, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const fullFmt = new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeStyle: 'medium' });
  const dateOf = (ms) => {
    if (!Number.isFinite(ms) || ms <= 0) return null;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date;
  };
  const timeText = (ms) => {
    const date = dateOf(ms);
    if (!date) return '';
    const now = dateOf(ctx.bus.now());
    return date.toDateString() === now?.toDateString() ? timeFmt.format(date) : dateTimeFmt.format(date);
  };

  // ── DOM ───────────────────────────────────────────────────────────
  const feed = h('div', { class: 'chat-feed' });
  const empty = ctx.ui.Empty(t('chat.empty'), t('chat.emptyHint'));
  const log = h('div', { class: 'chat-scroll sc-scroll', role: 'log', 'aria-live': 'off' }, feed, empty);
  // New messages only: the initial replay and a resume catch-up stay quiet.
  const announcement = h('div', { class: 'visually-hidden', 'aria-live': 'polite' });
  const jump = h(
    'button',
    {
      type: 'button',
      class: 'chat-jump sc-btn sc-btn-sm',
      hidden: true,
      title: t('chat.latest'),
      onclick: () => {
        stick = true;
        log.scrollTop = log.scrollHeight;
        jump.hidden = true;
      },
    },
    iconEl('arrowDown', { size: 12 }),
    h('span', { class: 'chat-jump-label' }, t('chat.latest')),
  );
  const input = h('textarea', {
    class: 'sc-input chat-input',
    rows: '1',
    maxlength: String(MAX_TEXT),
    placeholder: t('chat.placeholder'),
    'aria-label': t('chat.placeholder'),
  });
  const sendBtn = h(
    'button',
    { type: 'button', class: 'sc-btn chat-send', title: t('chat.send'), 'aria-label': t('chat.send'), disabled: true, onclick: () => send() },
    iconEl('send', { size: 14 }),
  );
  el.append(
    h(
      'div',
      { class: 'chat sc-view' },
      ctx.ui.Banner({ level: 'warn', hidden: true }, t('chat.offline')),
      h('div', { class: 'chat-main' }, log, jump),
      h('div', { class: 'chat-compose' }, input, sendBtn),
      announcement,
    ),
  );
  const banner = el.querySelector('.sc-banner');

  // Header: the one destructive control, last. It holds, like every destructive control.
  const clearBtn = ctx.header.addButton({ icon: 'trash', title: t('chat.clear'), hold: true, onClick: () => clear() });

  // ── state and rendering ───────────────────────────────────────────
  const atBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 24;

  function schedule() {
    if (renderQueued || disposed) return;
    renderQueued = true;
    queueMicrotask(() => {
      renderQueued = false;
      if (!disposed) render();
    });
  }

  function rowFor(message) {
    let row = rows.get(message.id);
    if (!row) {
      const author = h('span', { class: 'chat-author' });
      const time = h('time', { class: 'chat-time' });
      const text = h('div', { class: 'chat-text' });
      const rowEl = h('article', { class: 'chat-msg' }, h('header', { class: 'chat-meta' }, author, time), text);
      row = { el: rowEl, author, time, text };
      rows.set(message.id, row);
    }
    const date = dateOf(message.time);
    row.author.textContent = message.author || message.station || t('chat.unknown');
    row.time.textContent = timeText(message.time);
    row.time.dateTime = date ? date.toISOString() : '';
    row.time.title = date ? fullFmt.format(date) : '';
    row.text.textContent = message.text;
    row.el.classList.toggle('is-own', !!message.station && message.station === ctx.station.id);
    return row.el;
  }

  function render() {
    const list = [...messages.values()].sort(byTime);
    empty.hidden = list.length > 0;
    let current = feed.firstElementChild;
    for (const message of list) {
      const row = rowFor(message);
      if (current === row) current = current.nextElementSibling;
      else feed.insertBefore(row, current);
    }
    while (current) {
      const next = current.nextElementSibling;
      current.remove();
      current = next;
    }
    for (const id of rows.keys()) if (!messages.has(id)) rows.delete(id);
    if (stick) log.scrollTop = log.scrollHeight;
    jump.hidden = stick || list.length === 0;
    clearBtn.setDisabled(!online || clearing || list.length === 0);
  }

  function updateSend() {
    sendBtn.disabled = !online || sending || !normalizeText(input.value, MAX_TEXT);
  }

  function autoGrow() {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight || 24, 160)}px`;
  }

  function syncOnline() {
    online = ctx.backend.online;
    banner.hidden = online;
    input.disabled = !online;
    updateSend();
    clearBtn.setDisabled(!online || clearing || messages.size === 0);
  }

  async function send() {
    const text = normalizeText(input.value, MAX_TEXT);
    if (!text || sending || !online) return;
    sending = true;
    updateSend();
    try {
      await ctx.commands.request('chat.send', { text, author: ctx.station.name, station: ctx.station.id });
      input.value = '';
      autoGrow();
      stick = true;
      schedule();
    } catch (err) {
      ctx.toast(t('chat.sendFailed', { error: err.message }), 'error');
    } finally {
      sending = false;
      updateSend();
    }
  }

  async function clear() {
    if (!online || clearing || !messages.size) return;
    clearing = true;
    clearBtn.setDisabled(true);
    try {
      await ctx.commands.request('chat.clear');
      ctx.toast(t('chat.cleared'), 'ok');
    } catch (err) {
      ctx.toast(t('chat.clearFailed', { error: err.message }), 'error');
    } finally {
      clearing = false;
      clearBtn.setDisabled(!online || !messages.size);
    }
  }

  // ── wiring ───────────────────────────────────────────────────────
  ctx.addDisposer(() => {
    disposed = true;
  });
  ctx.addDisposer(ctx.backend.onChange(() => syncOnline()));
  ctx.kv.watch(`${MESSAGE_PREFIX}*`, (key, value, meta) => {
    if (value === undefined) messages.delete(key);
    else {
      const message = messageOf(value, key);
      if (message) {
        messages.set(key, message);
        if (!meta?.initial) announcement.textContent = `${message.author || message.station || t('chat.unknown')}: ${message.text}`;
      } else messages.delete(key);
    }
    schedule();
  });

  log.addEventListener(
    'scroll',
    () => {
      stick = atBottom();
      jump.hidden = stick || messages.size === 0;
    },
    { passive: true },
  );
  input.addEventListener('input', () => {
    autoGrow();
    updateSend();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    send();
  });

  syncOnline();
  autoGrow();
}
