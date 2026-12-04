/**
 * Extensions panel: every extension's state and control (reload, restart, kill, enable), and — the Services
 * view toggle in the header — every NATS service endpoint in the studio with its request/error stats
 * ($SRV.STATS: the hub, extension backends, pages that serve something). One place for system health.
 */
import van from 'vanjs-core';
import { cx, fmtNum, holdable, iconEl } from '@studio/ui-kit';
import { createTable } from '@studio/table';
import { t, localized, ownText } from '@studio/i18n';
import { extensionList, extensionOutputs, onExtensionsChange } from '@studio/extensions';
import { STATUS_RANK, statusInfo, useStyle } from '../common.js';

export const icon = 'extensions'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)
export const role = 'system';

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
  let outputs = [];
  // Extension control is a NATS service of the hub (hub.ext.*), so any NATS client can do the same.
  const act = (msg, op, data) =>
    ctx.bus.request(`hub.ext.${op}`, data ?? null, { timeout: 10_000 }).then(
      () => ctx.toast?.(msg, 'ok', 2500),
      (err) => ctx.toast?.(err.message, 'error'),
    );

  const actBtn = (label, title, onClick, { danger = false, disabled = false, hold = false } = {}) => {
    const btn = button({ type: 'button', class: cx('sc-btn sc-btn-xs', danger && 'is-danger'), title, 'aria-label': title, disabled }, label);
    if (hold) holdable(btn, { onConfirm: onClick });
    else btn.addEventListener('click', onClick);
    return btn;
  };

  // An extension's panels are in its resolved manifest (panels/<id>.js files or manifest entries); titles are
  // `panels.<id>` in its catalog.
  const panelsOf = (x) => x.panels.map((p) => p?.id).filter(Boolean);
  const panelNames = (x) => panelsOf(x).map((id) => ownText(`panels.${id}`, x.id) ?? id).join(', ');

  const table = createTable({
    className: 'bi-ext-table',
    label: ctx.t('panels.extensions'),
    rowKey: (x) => x.id,
    // Stable per extension revision: the columns with their own version still refresh on status/pid changes.
    rowVersion: (x) => `${x.id}|${x.version}`,
    rowClass: (x) => `st-${x.status}`,
    empty: t('ext.none'),
    state: ctx.state,
    store: 'extCols',
    // The row's context menu (right-click, a long press, the menu key): the same actions as its buttons.
    rowMenu: (x) => {
      const name = localized(x, 'name');
      const running = x.hasBackend && x.enabled;
      return [
        { icon: 'refresh', label: t('ext.reload'), title: t('ext.reloadTitle'), onClick: () => act(t('toast.reloaded', { name }), 'reload', x.id) },
        ...(running ? [{ icon: 'reset', label: t('ext.restart'), onClick: () => act(t('toast.restarted', { name }), 'restart', x.id) }] : []),
        ...(x.id === 'shell'
          ? []
          : [{ icon: 'dot', label: t(x.enabled ? 'ext.disable' : 'ext.enable'), onClick: () => act(t(x.enabled ? 'toast.disabled' : 'toast.enabled', { name }), 'toggle', { id: x.id, enabled: !x.enabled }) }]),
        ...(running ? ['-', { icon: 'stop', label: t('ext.kill'), title: t('ext.killTitle'), disabled: !x.pid, hold: true, onClick: () => act(t('toast.killed', { name }), 'kill', x.id) }] : []),
      ];
    },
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
        width: 'minmax(110px, 1fr)',
        sortable: true,
        value: (x) => localized(x, 'name'),
        cell: (x) => div({ class: 'ext-name' }, localized(x, 'name')),
        version: (x) => localized(x, 'name'),
      },
      {
        id: 'description',
        title: t('ext.descriptionCol'),
        width: 'minmax(160px, 1.5fr)',
        multiline: true,
        sortable: true,
        value: (x) => localized(x, 'description'),
        cell: (x) => div({ class: 'ext-desc' }, localized(x, 'description')),
        version: (x) => localized(x, 'description'),
      },
      {
        id: 'id',
        title: t('ext.idCol'),
        width: 'minmax(72px, 0.6fr)',
        mono: true,
        sortable: true,
        value: (x) => x.id,
        cell: (x) => x.id,
      },
      {
        id: 'version',
        title: t('ext.versionCol'),
        width: '84px',
        mono: true,
        sortable: true,
        value: (x) => x.version,
        cell: (x) => x.version,
      },
      {
        id: 'pid',
        title: t('ext.pidCol'),
        width: '62px',
        align: 'right',
        mono: true,
        sortable: true,
        sortValue: (x) => x.pid ?? Infinity,
        cell: (x) => (x.pid ? String(x.pid) : '—'),
        cellTitle: (x) => (x.hasBackend ? '' : t('ext.uiOnly')),
        version: (x) => `${x.pid}|${x.hasBackend}`,
      },
      {
        id: 'uptime',
        title: t('ext.uptimeCol'),
        width: '104px',
        align: 'right',
        mono: true,
        sortable: true,
        sortValue: (x) => (x.hasBackend && x.status === 'running' ? Date.now() - x.startedAt : Infinity),
        cell: (x) => (x.hasBackend && x.status === 'running' ? fmtAgo(x.startedAt) : '—'),
        version: (x) => `${x.startedAt}|${x.status}|${x.status === 'running' ? Math.floor(Date.now() / 1000) : 0}`,
      },
      {
        id: 'restarts',
        title: t('ext.restartsCol'),
        width: '96px',
        align: 'right',
        mono: true,
        sortable: true,
        sortValue: (x) => (x.hasBackend ? (x.restarts ?? 0) : Infinity),
        cell: (x) => (x.hasBackend ? String(x.restarts ?? 0) : '—'),
        version: (x) => `${x.restarts}|${x.hasBackend}`,
      },
      {
        id: 'panels',
        title: t('ext.panelsCol'),
        width: 'minmax(110px, 1fr)',
        multiline: true,
        sortable: true,
        value: panelNames,
        cell: (x) => div({ class: 'ext-panels' }, panelNames(x)),
        cellTitle: (x) => (panelsOf(x).length ? t('ext.panels', { list: panelNames(x) }) : ''),
        version: panelNames,
      },
      {
        id: 'outputs',
        title: t('ext.outputsCol'),
        width: 'minmax(100px, 0.8fr)',
        cell: (x) => {
          const outs = outputs.filter((o) => o.extension === x.id);
          return outs.length
            ? div({ class: 'ext-outs' }, outs.map((o) => button({ class: 'chip', title: o.url, onclick: () => ctx.shell?.openUrl(o.url) }, iconEl('external', { size: 11 }), o.title)))
            : '';
        },
        version: (x) => outputs.filter((o) => o.extension === x.id).map((o) => `${o.url}|${o.title}`).join(','),
      },
      {
        id: 'actions',
        title: t('ext.actions'),
        width: '280px',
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

  const svcTable = createTable({
    label: t('ext.services'),
    rowKey: (e) => `${e.service}|${e.subject}`,
    rowVersion: (e) => `${e.service}|${e.subject}|${e.num_requests ?? 0}|${e.num_errors ?? 0}|${e.average_processing_time ?? 0}|${e.last_error ?? ''}`,
    empty: t('ext.svcNone'),
    sort: { column: 'service', dir: 1 },
    state: ctx.state,
    store: 'svcCols',
    columns: [
      {
        id: 'status',
        title: t('ext.status'),
        width: '72px',
        cell: (e) => div({ class: 'hx-status' }, scLed({ state: e.num_errors ? 'warn' : 'ok' })),
      },
      { id: 'service', title: t('ext.service'), width: 'minmax(90px, 0.8fr)', mono: true, sortable: true, value: (e) => e.service, cell: (e) => e.service },
      {
        id: 'endpoint',
        title: t('ext.endpoint'),
        width: 'minmax(140px, 1.4fr)',
        mono: true,
        sortable: true,
        value: (e) => e.subject,
        cell: (e) => e.subject,
        expandable: (e) => !!e.last_error,
        expand: (e) => e.last_error || null,
      },
      { id: 'requests', title: t('ext.requests'), width: '62px', align: 'right', mono: true, sortable: true, value: (e) => e.num_requests ?? 0, cell: (e) => String(e.num_requests ?? 0) },
      {
        id: 'errors',
        title: t('ext.errors'),
        width: '60px',
        align: 'right',
        mono: true,
        sortable: true,
        value: (e) => e.num_errors ?? 0,
        cell: (e) => span({ class: e.num_errors ? 'hx-err' : '' }, String(e.num_errors ?? 0)),
      },
      {
        id: 'avg',
        title: t('ext.avg'),
        width: '110px',
        align: 'right',
        mono: true,
        sortable: true,
        value: (e) => e.average_processing_time ?? 0,
        cell: (e) => fmtNum((e.average_processing_time ?? 0) / 1e6, 1),
      },
    ],
  });

  const extView = div({ class: 'bi-ext' }, table.el);
  const svcView = div({ class: 'bi-ext' }, svcTable.el);
  van.add(el, extView, svcView);

  const summaryText = ctx.header.addText('');
  // Services: the endpoint stats instead of the extension table (polled only while shown).
  let svcTimer = 0;
  let svcJson = '';
  const pollServices = async () => {
    try {
      const all = await ctx.bus.services();
      const next = all
        .flatMap((s) => (s.endpoints ?? []).map((e) => ({ ...e, service: s.name })))
        .sort((a, b) => a.service.localeCompare(b.service) || a.name.localeCompare(b.name));
      const json = JSON.stringify(next);
      if (json !== svcJson) {
        svcJson = json;
        svcTable.setRows(next); // redraw only when the stats actually changed
      }
    } catch {
      /* offline: keep the last list */
    }
  };
  const showServices = (on) => {
    extView.hidden = on;
    svcView.hidden = !on;
    clearInterval(svcTimer);
    svcTimer = 0;
    if (on) {
      pollServices();
      svcTimer = setInterval(pollServices, 3000);
    }
  };
  ctx.header.addToggle({ icon: 'pulse', label: t('ext.servicesShort'), title: t('ext.servicesTitle'), value: !!ctx.state.get().services,
    onChange: (on) => {
      ctx.state.set({ services: on });
      showServices(on);
    },
  });
  ctx.header.addSpacer();
  ctx.header.addButton({ icon: 'refresh', label: t('ext.rescanShort'), title: t('ext.rescanTitle'), onClick: () => act(t('toast.rescanned'), 'reload', null) });
  const updateSummary = () => {
    const list = extensionList();
    const crashed = list.filter((x) => x.status === 'crashed').length;
    summaryText.set(t('ext.summary', { n: list.length }) + (crashed ? ` · ${t('ext.crashedCount', { n: crashed })}` : ''));
  };

  const refresh = () => {
    outputs = extensionOutputs();
    table.setRows(extensionList());
  };

  updateSummary();
  refresh();
  const offExts = onExtensionsChange(() => {
    refresh();
    updateSummary();
  });
  ctx.addDisposer(offExts);
  const timer = setInterval(refresh, 1000);
  showServices(!!ctx.state.get().services);
  return () => {
    clearInterval(timer);
    clearInterval(svcTimer);
  };
}
