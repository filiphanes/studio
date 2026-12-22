/**
 * What is wrong with the show right now, for the system bar's counter: the hub that does not answer, extension
 * backends that are down (from their status records: gone once they run again), and the warnings and errors reported
 * since this page opened (events; a toast is gone in seconds). A repeated event is one problem with a count. It keeps
 * them until the operator clears them.
 *
 *   const problems = createProblems(bus)
 *   problems.list      van state: [{ key, level: 'warn'|'error', who, text, time?, times?, extension? }], errors first
 *   problems.report(event, { origin, name })     an event (public/events.js)
 *   problems.clear()                             forget the reported ones; what is still down stays
 *   problemsButton(problems, { openExtensions }) the counter and its list: on hover, a press or the keyboard
 */
import van from 'vanjs-core';
import { locale, localized, t } from '@studio/i18n';
import { cx, h, iconEl, pickerMenuOpen, placePicker } from '@studio/ui-kit';
import { extensionList, extensionTitle, onExtensionsChange } from './extensions.js';

const MAX_REPORTED = 50;
/** Backend states that are a problem, and how bad. `starting` is not: every backend starts. */
const DOWN = { crashed: 'error', restarting: 'warn', stopped: 'warn', offline: 'warn' };
const OPEN_AFTER = 120; // ms over the counter: a pointer on its way to somewhere else opens nothing
const CLOSE_AFTER = 300; // ms outside: time to get from the counter to the list

export function createProblems(bus) {
  const reported = van.state([]);
  const extensions = van.state(0); // a revision: the records live in extensions.js
  const status = van.state(bus.status);
  let wasOnline = bus.status === 'online';
  bus.on('status', (s) => {
    wasOnline ||= s === 'online';
    status.val = s;
  });
  onExtensionsChange(() => extensions.val++);

  const down = () => {
    const out = [];
    for (const ext of extensionList()) {
      if (ext.enabled === false || !ext.hasBackend) continue;
      const agents = Object.entries(ext.agents ?? { '': ext });
      for (const [machine, rec] of agents) {
        const level = rec.enabled === false ? null : DOWN[rec.status];
        if (!level) continue;
        const text = [t(`problems.${rec.status}`), agents.length > 1 ? machine : '', rec.lastError ? String(rec.lastError).trim().split('\n').at(-1) : ''].filter(Boolean).join(' · ');
        out.push({ key: `ext/${ext.id}/${machine}`, level, who: localized(ext, 'name') ?? ext.id, text, extension: ext.id });
      }
    }
    return out;
  };
  const list = van.derive(() => {
    extensions.val;
    locale.val;
    // A page that is still connecting for the first time has no problem yet; the boot says so if it stays like that.
    const hub = status.val !== 'online' && (wasOnline || status.val === 'idle') ? [{ key: 'hub', level: 'error', who: t('problems.hub'), text: t(`bus.${status.val}`) }] : [];
    const events = reported.val.map((r) => ({ ...r, who: extensionTitle(r.origin) }));
    const rank = (p) => (p.level === 'error' ? 0 : 1);
    return [...hub, ...down(), ...events].sort((a, b) => rank(a) - rank(b));
  });

  return {
    list,
    report(event, { origin, name }) {
      // A crash is in the status record for as long as it lasts.
      if (event.level === 'info' || name === 'crashed' || name === 'recovered') return;
      const text = String(event.message ?? event.code ?? name);
      const key = [origin, name, event.code, event.address, text].join('\n');
      const before = reported.val.find((r) => r.key === key);
      const entry = { key, level: event.level, origin, text, time: event.time, times: (before?.times ?? 0) + 1 };
      reported.val = [entry, ...reported.val.filter((r) => r !== before)].slice(0, MAX_REPORTED); // the newest first
    },
    clear: () => (reported.val = []),
    clearable: () => reported.val.length > 0,
  };
}

export function problemsButton(problems, { openExtensions }) {
  const { button, span } = van.tags;
  const list = h('div', { class: 'picker problems', popover: 'manual', role: 'dialog', tabindex: -1 });
  let timer = null;
  let held = false; // opened with a press or the keyboard: it stays until closed; on hover it goes with the pointer
  const isOpen = () => list.matches(':popover-open');

  const worst = () => problems.list.val[0]?.level;
  const label = () => {
    const n = problems.list.val.length;
    return n ? t('problems.count', { n }) : t('problems.none');
  };
  const counter = button(
    {
      type: 'button',
      class: () => cx('sb-btn problems-btn', worst()),
      'aria-label': label,
      'aria-haspopup': 'dialog',
      'aria-expanded': 'false',
      onclick: (e) => {
        clearTimeout(timer);
        if (held && isOpen()) return close();
        open(true);
        if (e.detail === 0) (list.querySelector('button') ?? list).focus();
      },
    },
    iconEl('warning', { size: 15 }),
    span({ class: 'problems-n' }, () => problems.list.val.length || ''),
  );

  const render = () => {
    const time = new Intl.DateTimeFormat(locale.val, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
    const rows = problems.list.val.map((p) => {
      const parts = [
        h('span', { class: 'problem-ico' }, iconEl('warning', { size: 13 })),
        h('span', { class: 'problem-text' }, h('b', null, p.who), ' ', p.text),
        p.times > 1 ? h('span', { class: 'problem-times' }, `${p.times}×`) : null,
        p.time ? h('time', null, time.format(p.time)) : null,
      ];
      if (!p.extension) return h('div', { class: `problem ${p.level}` }, ...parts);
      return h('button', { type: 'button', class: `problem ${p.level}`, title: t('engine.openExtensions'), onclick: () => (close(), openExtensions()) }, ...parts);
    });
    const clear = problems.clearable() ? h('button', { type: 'button', class: 'sc-btn problems-clear', onclick: () => (problems.clear(), list.focus()) }, t('problems.clear')) : null;
    list.setAttribute('aria-label', label());
    list.replaceChildren(...(rows.length ? rows : [h('div', { class: 'picker-empty' }, t('problems.none'))]), ...(clear ? [clear] : []));
  };
  van.derive(() => {
    problems.list.val;
    if (!isOpen()) return;
    render();
    placePicker(counter, list, { align: 'end' });
  });

  const outside = (e) => !list.contains(e.target) && !counter.contains(e.target) && close();
  const escape = (e) => {
    if (e.key !== 'Escape' || !held) return; // on hover the keys belong to the panel (public/commands.js)
    e.preventDefault();
    e.stopPropagation();
    close();
  };
  function open(hold) {
    held = hold;
    list.classList.toggle('on-hover', !hold);
    if (isOpen()) return;
    document.body.append(list); // in the page only while it is open, like every menu
    render();
    list.showPopover();
    placePicker(counter, list, { align: 'end' });
    counter.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape, true);
  }
  function close() {
    clearTimeout(timer);
    if (!isOpen()) return;
    const focused = list.contains(document.activeElement);
    list.remove();
    held = false;
    counter.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', escape, true);
    if (focused) counter.focus({ focusVisible: false, preventScroll: true });
  }
  for (const el of [counter, list]) {
    el.addEventListener('pointerenter', (e) => {
      if (e.pointerType !== 'mouse') return;
      clearTimeout(timer);
      if (!isOpen()) timer = setTimeout(() => !pickerMenuOpen() && open(false), OPEN_AFTER);
    });
    el.addEventListener('pointerleave', (e) => {
      if (e.pointerType !== 'mouse') return;
      clearTimeout(timer);
      if (!held) timer = setTimeout(close, CLOSE_AFTER);
    });
  }
  return counter;
}
