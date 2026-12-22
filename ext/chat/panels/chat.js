/**
 * Chat panel: the shared operator chat.
 *
 * The panel is a window on the backend's chat/message/<id> records. Sending and clearing are the backend
 * commands chat.send and chat.clear, so the read-only history has one owner; this panel never writes it.
 * Above the composer: who the next message is for (everyone, or a role somebody online has) and the one-tap messages.
 */
import { CSS } from '../style.js';
import { followRoles } from '@studio/presence';
import { ROLES } from '@studio/station';
import { MAX_TEXT, MESSAGE_PREFIX, PRESETS, byTime, messageOf, normalizeText } from '../common.js';

export const icon = 'chat'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';

export function mount(el, ctx) {
  ctx.ui.injectCss('chat-panel', CSS);
  const { h, iconEl } = ctx.ui;
  const t = ctx.t;

  const messages = new Map(); // key → message
  const rows = new Map(); // message id → { el, author, time, text, seen }
  let online = ctx.backend.online;
  let stick = true;
  let renderQueued = false;
  let sending = false;
  let clearing = false;
  let disposed = false;
  let to = ''; // the role the next message is for; '' is everyone
  let crew = new Map(); // role → names of the others online who have it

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
  const audience = h('div', { class: 'chat-to', role: 'group', 'aria-label': t('chat.to') });
  const presetBtns = PRESETS.map(({ id, level }) =>
    h('button', { type: 'button', class: `sc-btn chat-preset ${level}`, 'data-preset': id, onclick: () => post(t(`preset.${id}`), level) }, t(`preset.${id}`)),
  );
  const presets = h('div', { class: 'chat-presets', role: 'group', 'aria-label': t('chat.presets') }, presetBtns);
  el.append(
    h(
      'div',
      { class: 'chat sc-view' },
      ctx.ui.Banner({ level: 'warn', hidden: true }, t('chat.offline')),
      h('div', { class: 'chat-main' }, log, jump),
      audience,
      presets,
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
      const seen = h('div', { class: 'chat-seen' });
      const rowEl = h('article', { class: 'chat-msg' }, h('header', { class: 'chat-meta' }, author, time), text, seen);
      row = { el: rowEl, author, time, text, seen };
      rows.set(message.id, row);
    }
    const date = dateOf(message.time);
    row.author.textContent = `${message.author || t('chat.unknown')}${message.to ? ` → ${t(`role.${message.to}`)}` : ''}`;
    row.el.dataset.level = message.level ?? '';
    row.time.textContent = timeText(message.time);
    row.time.dateTime = date ? date.toISOString() : '';
    row.time.title = date ? fullFmt.format(date) : '';
    row.text.textContent = message.text;
    const own = !!message.station && message.station === ctx.station.id;
    row.el.classList.toggle('is-own', own);
    // Only the sender needs to know who has seen it.
    const names = own ? Object.values(message.seen ?? {}).map((name) => name || t('chat.unknown')) : [];
    row.seen.hidden = !names.length;
    row.seen.textContent = names.length ? t('chat.seenBy', { names: names.join(', ') }) : '';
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

  /** Everyone, then the roles somebody has. The chosen one stays when its last operator leaves, marked as gone. */
  function renderAudience() {
    const chip = (role, label, title, gone = false) =>
      h('button', { type: 'button', class: `sc-btn sc-btn-sm${role === to ? ' is-active' : ''}${gone ? ' gone' : ''}`, 'aria-pressed': String(role === to), 'data-role': role, title, onclick: () => ((to = role), renderAudience()) }, label);
    const offered = ROLES.filter((role) => crew.has(role) || role === to);
    audience.hidden = !offered.length;
    audience.replaceChildren(
      chip('', t('chat.everyone'), t('chat.everyone')),
      ...offered.map((role) => {
        const names = (crew.get(role) ?? []).map((name) => name || t('chat.unknown')).join(', ');
        return chip(role, t(`role.${role}`), names || t('chat.nobody'), !names);
      }),
    );
  }

  function updateSend() {
    for (const b of presetBtns) b.disabled = !online || sending;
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
    if (!text || !(await post(text))) return;
    input.value = '';
    autoGrow();
    updateSend();
  }

  /** Sends to the chosen audience; false when it was not sent. */
  async function post(text, level) {
    if (sending || !online) return false;
    sending = true;
    updateSend();
    try {
      await ctx.commands.request('chat.send', { text, author: ctx.station.name, station: ctx.station.id, ...(to && { to }), ...(level && { level }) });
      if (to && !crew.has(to)) ctx.toast(t('chat.nobodyYet', { role: t(`role.${to}`) }), 'warn');
      stick = true;
      schedule();
      return true;
    } catch (err) {
      ctx.toast(t('chat.sendFailed', { error: err.message }), 'error');
      return false;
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
  ctx.addDisposer(
    followRoles(ctx.bus, (roles) => {
      crew = roles;
      renderAudience();
    }),
  );
  ctx.kv.watch(`${MESSAGE_PREFIX}*`, (key, value, meta) => {
    if (value === undefined) messages.delete(key);
    else {
      const message = messageOf(value, key);
      if (message) {
        messages.set(key, message);
        if (!meta?.initial && !message.seen) announcement.textContent = `${message.author || t('chat.unknown')}: ${message.text}`;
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
