/**
 * X-Touch bindings panel: one table of the records `xtouch/bind/<id>` (what each fader, dial and button is bound to),
 * with the controller's connection state above it. The table is the shared record table (@studio/record-table), so
 * every field is edited in place; Control is chosen from the real controls of the X-Touch instead of typed.
 */
export const icon = 'faders'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'configure';

import { recordTable } from '@studio/record-table';
import { Banner } from '@studio/ui-kit';
import { idFrom } from '@studio/keyexpr';
import { CONTROL_IDS } from '../controls.js';

const CONTROL_SCHEMA = { type: 'string', enum: CONTROL_IDS };
const ORDER = new Map(CONTROL_IDS.map((id, i) => [id, i]));

export function mount(container, ctx) {
  const { h } = ctx.ui;
  const t = ctx.t;
  let status; // xtouch/status

  const notice = h('div');
  const bindings = ctx.kv.map('xtouch/bind/*', () => schedule());

  const writeError = (err) => t('xtouch.saveFailed', { err: err.message });
  const save = (id, fields) => ctx.kv.write(`xtouch/bind/${id}`, fields, { merge: true, message: writeError });

  function remove(id) {
    ctx.kv.write(`xtouch/bind/${id}`, undefined, { message: writeError });
  }

  function add() {
    const used = new Set([...bindings.values()].map((record) => record?.control));
    const control = CONTROL_IDS.find((id) => !used.has(id));
    if (!control) return;
    const id = idFrom(control, [...bindings.keys()], { fallback: 'bind' });
    ctx.kv.write(`xtouch/bind/${id}`, { control }, { create: true, message: writeError });
  }

  const table = recordTable(ctx, {
    keyOf: (r) => `xtouch/bind/${r.id}`,
    fields: ['control', 'key', 'command', 'min', 'max', 'show', 'label', 'color'],
    hidden: ['arg', 'value', 'digits', 'step', 'ring', 'write', 'unit', 'inverted'],
    cells: {
      control: {
        cell: (r) => r.control ?? '',
        edit: (r) => ({
          schema: CONTROL_SCHEMA,
          root: CONTROL_SCHEMA,
          value: r.control,
          t,
          onCommit: (value) => save(r.id, { control: value }),
        }),
      },
    },
    label: t('panels.bindings'),
    empty: `${t('xtouch.empty')} — ${t('xtouch.emptyHint')}`,
    actions: {
      width: '32px',
      title: '',
      version: (r) => r.id,
      cell: (r) => [{ icon: 'trash', title: t('xtouch.remove'), danger: true, confirm: true, onClick: () => remove(r.id) }],
    },
    store: 'bindingsCols',
  });

  function render() {
    const rows = [...bindings]
      .filter(([, record]) => record && typeof record === 'object')
      .map(([id, record]) => ({ ...record, id }))
      .sort((a, b) => (ORDER.get(a.control) ?? 1e9) - (ORDER.get(b.control) ?? 1e9) || a.id.localeCompare(b.id));
    table.setRows(rows);
  }
  const schedule = ctx.ui.rafThrottle(render);

  function renderNotice() {
    if (!ctx.backend.online) {
      notice.replaceChildren(
        Banner({}, t('xtouch.offline'), ' ', h('button', { class: 'sc-btn sc-btn-xs', type: 'button', onclick: () => ctx.shell?.openExtensionManager?.() }, t('xtouch.openExtensions'))),
      );
      return;
    }
    if (!status) {
      notice.replaceChildren();
      return;
    }
    if (status.state === 'connected') {
      notice.replaceChildren(Banner({ level: 'info', icon: 'info' }, t('xtouch.connected', { address: status.address ?? '', port: status.port })));
    } else if (status.state === 'error') {
      const key = `xtouch.error.${status.error}`;
      const error = t(key);
      notice.replaceChildren(Banner({}, t('xtouch.error', { port: status.port, error: error === key ? (status.error ?? '') : error })));
    } else {
      notice.replaceChildren(Banner({ level: 'info', icon: 'info' }, t('xtouch.listening', { port: status.port })));
    }
  }

  ctx.kv.watch('xtouch/status', (_key, value) => {
    status = value;
    renderNotice();
  });

  container.append(h('div', { class: 'sc-view' }, notice, table.el));

  ctx.header.addSpacer();
  ctx.header.addButton({
    icon: 'refresh',
    title: t('commands.refresh.description'),
    onClick: () => {
      if (!ctx.commands.run('xtouch.refresh')) ctx.toast?.(t('xtouch.offline'), 'warn');
    },
  });
  ctx.header.addButton({ icon: 'plus', label: t('xtouch.add'), title: t('xtouch.addTitle'), onClick: () => add() });

  ctx.backend.onChange(renderNotice);
  renderNotice();
  render();
}
