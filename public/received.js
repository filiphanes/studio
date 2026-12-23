/**
 * What an input extension receives, for its panel (OSC, MIDI): every address once with its newest value, the last one
 * on top. An address's key is what a Logic rule reads, so a row copies it.
 *
 *   import { receivedList } from '@studio/received';
 *   van.add(view, Section({ title }, receivedList(ctx, { prefix: 'osc/@in/', lead: '/', hint })));
 *
 * `prefix` is the start of the stream's keys, `lead` what an address is shown with in its place, and `hint` says what to
 * do while there is nothing.
 */
import van from 'vanjs-core';
import { Empty, IconBtn, copyText } from '@studio/ui-kit';

const { div, span } = van.tags;

const ROWS_MAX = 100;
const CSS = String.raw`
.recv {
  cursor: default;
}
.recv > .recv-addr {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.recv > .recv-val {
  max-width: 50%;
  overflow: hidden;
  color: var(--text-dim);
  font-variant-numeric: tabular-nums;
  text-overflow: ellipsis;
  white-space: nowrap;
}
`;

const brief = (value) => (value === null || value === undefined ? '' : value instanceof Uint8Array ? `${value.length} B` : Array.isArray(value) ? value.map(brief).join('  ') : String(value));

export function receivedList(ctx, { prefix, lead = '', hint = '' }) {
  ctx.ui.injectCss('received', CSS);
  const t = ctx.t;
  const rows = new Map(); // key → { row, text }
  const list = div({ class: 'sc-list' });
  const nothing = Empty(t('received.empty'), hint);
  const copy = async (key) => {
    if (await copyText(key)) ctx.toast?.(t('received.copied', { key }), 'info');
  };

  const off = ctx.bus.subscribe(`${prefix}**`, (value, key) => {
    let entry = rows.get(key);
    if (!entry) {
      const text = span({ class: 'recv-val mono' });
      const row = div(
        { class: 'sc-row recv' },
        span({ class: 'recv-addr mono' }, lead + key.slice(prefix.length)),
        text,
        div({ class: 'sc-row-acts' }, IconBtn({ icon: 'copy', title: t('received.copy'), onClick: () => copy(key) })),
      );
      rows.set(key, (entry = { row, text }));
      if (rows.size > ROWS_MAX) {
        const last = list.lastElementChild;
        for (const [k, r] of rows) if (r.row === last) rows.delete(k);
        last.remove();
      }
    }
    entry.text.textContent = entry.text.title = brief(value);
    // A fader that is moved stays where it is while it is on top, so its row does not jump under the pointer.
    if (list.firstElementChild !== entry.row) list.prepend(entry.row);
    nothing.hidden = true;
  });
  ctx.addDisposer(off);
  return div(list, nothing);
}
