/**
 * Operator notices: messages people send to people (Chat), shown over whatever panel is open, like an error, until
 * the operator says they have seen them.
 *
 * An extension offers its messages with `"contributes": { "shell.notice": { "<id>": { key, seen } } }`:
 *   key    a key expression of its records { text, author?, station, time, to?, level?, seen?: { <station id>: name } }
 *          `to` is a role (public/station.js): only the stations that have it show the message; without it, all do.
 *          `level` ok | warn | error marks the line.
 *   seen   the request that marks them: { keys, station, name }
 *
 * What pops up follows from the records, not from an event, so a reload or a lost connection misses nothing: every
 * record another station wrote in the last MAX_AGE that this station has not seen. All of them share one popup, so a
 * busy chat never covers the screen. It takes no focus: a key pressed as it appears still goes to the panel.
 * Only the shell shows them. A panel page (panel.html) may be on a kiosk or a projector.
 */
import { t } from '@studio/i18n';
import { cx, h } from '@studio/ui-kit';
import { contributions, onExtensionsChange } from './extensions.js';
import { onStationRoles, stationId, stationName, stationRoles } from './station.js';
import { announce, toast } from './toast.js';

const MAX_AGE = 10 * 60_000; // older ones are history, not news for a station that has just opened
const UNREAD_MS = 400; // a message that came just before the press has not been read

export function startNotices(bus) {
  const watches = new Map(); // key expression → { off, seen }
  const shown = new Map(); // record key → { el, seen, at, time }
  const done = new Set(); // pressed here; the record says so a moment later
  let list = null; // the open popup's lines
  let close = null;

  const timeFmt = () => new Intl.DateTimeFormat(document.documentElement.lang || undefined, { hour: '2-digit', minute: '2-digit' });

  const hide = (key) => {
    shown.get(key)?.el.remove();
    shown.delete(key);
    if (shown.size || !close) return;
    close();
    close = null;
  };

  const confirm = () => {
    close = null; // the button closed the popup
    const read = new Map(); // request → keys
    for (const [key, { seen, at }] of [...shown]) {
      if (performance.now() - at < UNREAD_MS) continue;
      read.set(seen, [...(read.get(seen) ?? []), key]);
      done.add(key);
      shown.delete(key); // its line fades out with the popup
    }
    for (const [request, keys] of read) {
      bus.request(request, { keys, station: stationId(), name: stationName() }, { timeout: 4000 }).catch((err) => toast(t('notice.seenFailed', { error: err.message }), 'warn'));
    }
    if (shown.size) open();
  };

  const open = () => {
    if (!close) list = h('div', { class: 'notice-list' });
    // By the time they were written: a storage's replay has no order.
    list.append(...[...shown.values()].sort((a, b) => a.time - b.time).map((s) => s.el));
    close ??= toast(list, 'notice', Infinity, { action: { label: t('notice.seen'), onClick: confirm }, closable: false });
    list.scrollTop = list.scrollHeight;
  };

  const show = (key, record, seen) => {
    const author = record.author || t('who.unnamed');
    const level = ['ok', 'warn', 'error'].includes(record.level) ? record.level : '';
    const el = h('div', { class: cx('notice', level) }, h('div', { class: 'notice-meta' }, h('b', null, author), record.to ? h('span', null, `→ ${t(`role.${record.to}`)}`) : null, h('time', null, timeFmt().format(record.time))), h('div', { class: 'notice-text' }, record.text));
    shown.set(key, { el, seen, at: performance.now(), time: record.time });
    open();
    announce(`${author}: ${record.text}`);
  };

  const onRecord = (seen) => (key, record) => {
    const me = stationId();
    const mine = !record?.to || stationRoles().includes(record.to);
    const news = mine && typeof record?.text === 'string' && record.text && record.station !== me && record.seen?.[me] === undefined && bus.now() - record.time < MAX_AGE;
    if (shown.has(key)) {
      if (!record || record.seen?.[me] !== undefined) hide(key); // deleted, or seen in another tab
    } else if (news && !done.has(key)) show(key, record, seen);
  };

  const sync = () => {
    const wanted = new Map(contributions('shell.notice').filter((e) => typeof e.key === 'string' && typeof e.seen === 'string').map((e) => [e.key, e.seen]));
    for (const [key, w] of watches) {
      if (wanted.get(key) === w.seen) continue;
      w.off();
      watches.delete(key);
    }
    for (const [key, seen] of wanted) if (!watches.has(key)) watches.set(key, { seen, off: bus.kv.watch(key, onRecord(seen)) });
  };
  // A new role brings what was said to it.
  onStationRoles(() => {
    for (const [pattern, { seen }] of watches) for (const { key, value } of bus.kv.entries(pattern)) onRecord(seen)(key, value);
  });
  onExtensionsChange(sync);
  sync();
}
