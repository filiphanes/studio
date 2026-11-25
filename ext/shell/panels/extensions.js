/** extensions panel of the shell extension (moved from the shell's built-in panels). */
import van from 'vanjs-core';
import { cx, holdable } from '@studio/ui-kit';
import { createTable } from '@studio/table';
import { t, localized, ownText } from '@studio/i18n';
import { outputDef } from '@studio/registry';
import { extensionInfo, extensionList, onExtensionsChange } from '@studio/extensions';
import { STATUS_RANK, outputTitle, statusInfo, storeColumns, storedColumns, useStyle } from '../common.js';

export const icon = 'extensions'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)

const { div, span, button, input, label } = van.tags;
const { 'sc-led': scLed } = van.tags;

function fmtAgo(ts) {
  if (!ts) return '—';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m`;
}

export function mount(el, ctx) {
  useStyle(ctx);
  const outMap = new Map();
  let outputs = [];
  // Extension control is a NATS service of the hub (hub.ext.*), so any NATS client can do the same.
  const act = (msg, op, data) =>
    ctx.bus.request(`hub.ext.${op}`, data ?? null, { timeout: 10_000 }).then(
      () => ctx.toast?.(msg, 'ok', 2500),
      (err) => ctx.toast?.(err.message, 'error'),
    );

  const actBtn = (label, title, onClick, { danger = false, disabled = false, hold = false } = {}) => {
    const btn = button({ type: 'button', class: cx('btn xs', danger && 'danger'), title, 'aria-label': title, disabled }, label);
    if (hold) holdable(btn, { onConfirm: onClick });
    else btn.addEventListener('click', onClick);
    return btn;
  };

  // An extension's panels are its panel.<ext>.<id> registry records; titles are `panels.<id>` in its catalog (panels/<id>.js files or manifest entries).
  const panelIds = new Map(); // extension id → Set(panel id)
  const panelsOf = (x) => [...(panelIds.get(x.id) ?? [])];
  const panelNames = (x) => panelsOf(x).map((id) => ownText(`panels.${id}`, x.id) ?? id).join(', ');

  const table = createTable({
    className: 'bi-ext-table',
    label: ctx.t('panels.extensions'),
    rowKey: (x) => x.id,
    rowClass: (x) => `st-${x.status}`,
    empty: t('ext.none'),
    hidden: storedColumns(ctx, 'extCols'),
    onColumnsChange: storeColumns(ctx, 'extCols'),
    columns: [
      {
        id: 'status',
        title: t('ext.status'),
        width: '98px',
        sortable: true,
        sortValue: (x) => STATUS_RANK[x.status] ?? 99,
        value: (x) => x.status,
        cell: (x) => {
          const [cls, lbl] = statusInfo(x.status);
          const pulse = x.status === 'restarting' || x.status === 'starting';
          return div({ class: 'hx-status' }, scLed({ state: cls || 'off', ...(pulse ? { pulse: '' } : {}) }), span({ class: `badge ${cls}` }, lbl));
        },
        expandable: (x) => !!x.lastError,
        expand: (x) => x.lastError || null,
        version: (x) => `${x.status}|${x.pid}|${x.lastError ?? ''}`,
      },
      {
        id: 'name',
        title: t('ext.name'),
        width: 'minmax(170px, 1.3fr)',
        multiline: true,
        sortable: true,
        value: (x) => localized(x, 'name'),
        cell: (x) =>
          div(
            {},
            div({ class: 'ext-title' }, span({}, localized(x, 'name')), span({ class: 'ext-ver mono' }, `v${x.version}`), span({ class: 'ext-id mono' }, x.id)),
            localized(x, 'description') ? div({ class: 'ext-desc' }, localized(x, 'description')) : null,
          ),
        version: (x) => `${localized(x, 'name')}|${localized(x, 'description')}|${x.version}|${x.id}`,
      },
      {
        id: 'meta',
        title: t('ext.meta'),
        width: 'minmax(150px, 1fr)',
        mono: true,
        multiline: true,
        cell: (x) =>
          div(
            { class: 'ext-meta' },
            div(
              {},
              x.hasBackend
                ? t('ext.backendMeta', {
                    pid: x.pid ? `pid ${x.pid}` : '—',
                    uptime: x.status === 'running' ? fmtAgo(x.startedAt) : '—',
                    restarts: x.restarts,
                  })
                : t('ext.uiOnly'),
            ),
            panelsOf(x).length ? div({}, t('ext.panels', { list: panelNames(x) })) : null,
          ),
        version: (x) => `${x.pid}|${x.restarts}|${x.hasBackend}|${panelNames(x)}|${x.status === 'running' ? Math.floor(Date.now() / 1000) : 0}`,
      },
      {
        id: 'outputs',
        title: t('ext.outputsCol'),
        width: 'minmax(100px, 0.8fr)',
        cell: (x) => {
          const outs = outputs.filter((o) => o.extension === x.id);
          return outs.length
            ? div({ class: 'ext-outs' }, outs.map((o) => button({ class: 'chip', title: o.url, onclick: () => ctx.shell?.openUrl(o.url) }, `↗ ${outputTitle(o)}`)))
            : '';
        },
        version: (x) => outputs.filter((o) => o.extension === x.id).map((o) => `${o.url}|${outputTitle(o)}`).join(','),
      },
      {
        id: 'actions',
        title: t('ext.actions'),
        width: '240px',
        hideable: false,
        version: (x) => `${x.status}|${x.enabled}|${x.hasBackend}|${x.pid}|${localized(x, 'name')}`,
        cell: (x) => {
          const name = localized(x, 'name');
          return div(
            { class: 'sc-row-actions' },
            actBtn(t('ext.reload'), t('ext.reloadTitle'), () => act(t('toast.reloaded', { name }), 'reload', x.id)),
            x.hasBackend && x.enabled ? actBtn(t('ext.restart'), t('ext.restart'), () => act(t('toast.restarted', { name }), 'restart', x.id)) : null,
            x.hasBackend && x.enabled
              ? actBtn(t('ext.kill'), t('ext.killTitle'), () => act(t('toast.killed', { name }), 'kill', x.id), { danger: true, disabled: !x.pid, hold: true })
              : null,
            // This panel lives in the shell extension: it stays enabled (the hub refuses to disable it).
            x.id === 'shell'
              ? null
              : label(
                  { class: 'switch', title: t(x.enabled ? 'ext.disable' : 'ext.enable') },
                  input({ type: 'checkbox', checked: x.enabled, onchange: (e) => act(t(e.target.checked ? 'toast.enabled' : 'toast.disabled', { name }), 'toggle', { id: x.id, enabled: e.target.checked }) }),
                  span({ class: 'switch-track' }),
                ),
          );
        },
      },
    ],
  });

  van.add(el, div({ class: 'bi-ext' }, table.el));

  const summaryText = ctx.header.addText('');
  ctx.header.addSpacer();
  ctx.header.addButton({ icon: 'refresh', label: t('ext.rescanShort'), title: t('ext.rescanTitle'), onClick: () => act(t('toast.rescanned'), 'reload', null) });
  const updateSummary = () => {
    const list = extensionList();
    const crashed = list.filter((x) => x.status === 'crashed').length;
    summaryText.set(t('ext.summary', { n: list.length }) + (crashed ? ` · ${t('ext.crashedCount', { n: crashed })}` : ''));
  };

  const refreshOutputs = () => {
    outputs = [...outMap].map(([id, r]) => outputDef(r, id, extensionInfo(id.split('/')[0])));
    refresh();
  };
  const refresh = () => table.setRows(extensionList());

  updateSummary();
  refresh();
  const offExts = onExtensionsChange(() => {
    refresh();
    updateSummary();
  });
  ctx.addDisposer(offExts);
  ctx.kv.watch('output.>', (key, value) => {
    const [extId, outputId] = key.slice('output.'.length).split('.');
    const id = `${extId}/${outputId}`;
    value === undefined ? outMap.delete(id) : outMap.set(id, value);
    refreshOutputs();
  });
  ctx.kv.watch('panel.>', (key, value) => {
    const [extId, panelId] = key.slice('panel.'.length).split('.');
    const set = panelIds.get(extId) ?? new Set();
    value === undefined ? set.delete(panelId) : set.add(panelId);
    panelIds.set(extId, set);
    refresh();
  });
  const timer = setInterval(refresh, 1000);
  return () => clearInterval(timer);
}
