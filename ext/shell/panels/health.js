/** health panel of the shell extension (moved from the shell's built-in panels). */
import van from 'vanjs-core';
import { fmtNum } from '@studio/ui-kit';
import { createTable } from '@studio/table';
import { t, localized } from '@studio/i18n';
import { extensionList, onExtensionsChange } from '@studio/extensions';
import { STATUS_RANK, statusInfo, storeColumns, storedColumns, useStyle } from '../common.js';

export const icon = 'health'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)

const { div, span, button, label } = van.tags;
const { 'sc-led': scLed } = van.tags;

export function mount(el, ctx) {
  useStyle(ctx);
  const extTable = createTable({
    label: t('health.extensions'),
    fill: false,
    rowKey: (x) => x.id,
    // The fields these three columns render (cheaper than serializing the whole record every tick).
    rowVersion: (x) => `${x.status}|${x.pid ?? ''}|${x.restarts ?? 0}|${localized(x, 'name')}`,
    empty: t('ext.none'),
    sort: { column: 'name', dir: 1 },
    hidden: storedColumns(ctx, 'healthExtCols'),
    onColumnsChange: storeColumns(ctx, 'healthExtCols'),
    columns: [
      {
        id: 'status',
        title: t('health.status'),
        width: '96px',
        sortable: true,
        sortValue: (x) => STATUS_RANK[x.status] ?? 99,
        value: (x) => x.status,
        cell: (x) => {
          const [cls, lbl] = statusInfo(x.status);
          const pulse = x.status === 'restarting' || x.status === 'starting';
          return div({ class: 'hx-status' }, scLed({ state: cls || 'off', ...(pulse ? { pulse: '' } : {}) }), span({ class: `badge ${cls}` }, lbl));
        },
      },
      { id: 'name', title: t('health.name'), width: 'minmax(120px, 1fr)', sortable: true, value: (x) => localized(x, 'name'), cell: (x) => span({ class: 'hx-name' }, localized(x, 'name')) },
      {
        id: 'meta',
        title: t('health.meta'),
        width: '150px',
        mono: true,
        cell: (x) => span({ class: 'hx-meta' }, `${x.pid ? `pid ${x.pid}` : '—'}${x.restarts ? ` · ↻${x.restarts}` : ''}`),
      },
    ],
  });

  const svcTable = createTable({
    label: t('health.services'),
    fill: false,
    rowKey: (e) => `${e.service}|${e.subject}`,
    rowVersion: (e) => `${e.service}|${e.subject}|${e.num_requests ?? 0}|${e.num_errors ?? 0}|${e.average_processing_time ?? 0}|${e.last_error ?? ''}`,
    empty: t('health.svcNone'),
    sort: { column: 'service', dir: 1 },
    hidden: storedColumns(ctx, 'healthSvcCols'),
    onColumnsChange: storeColumns(ctx, 'healthSvcCols'),
    columns: [
      {
        id: 'status',
        title: t('health.status'),
        width: '72px',
        cell: (e) => div({ class: 'hx-status' }, scLed({ state: e.num_errors ? 'warn' : 'ok' })),
      },
      { id: 'service', title: t('health.service'), width: 'minmax(90px, 0.8fr)', mono: true, sortable: true, value: (e) => e.service, cell: (e) => e.service },
      {
        id: 'endpoint',
        title: t('health.endpoint'),
        width: 'minmax(140px, 1.4fr)',
        mono: true,
        sortable: true,
        value: (e) => e.subject,
        cell: (e) => e.subject,
        expandable: (e) => !!e.last_error,
        expand: (e) => e.last_error || null,
      },
      { id: 'requests', title: t('health.requests'), width: '62px', align: 'right', mono: true, sortable: true, value: (e) => e.num_requests ?? 0, cell: (e) => String(e.num_requests ?? 0) },
      {
        id: 'errors',
        title: t('health.errors'),
        width: '60px',
        align: 'right',
        mono: true,
        sortable: true,
        value: (e) => e.num_errors ?? 0,
        cell: (e) => span({ class: e.num_errors ? 'hx-err' : '' }, String(e.num_errors ?? 0)),
      },
      {
        id: 'avg',
        title: t('health.avg'),
        width: '110px',
        align: 'right',
        mono: true,
        sortable: true,
        value: (e) => e.average_processing_time ?? 0,
        cell: (e) => fmtNum((e.average_processing_time ?? 0) / 1e6, 1),
      },
    ],
  });

  van.add(
    el,
    div(
      { class: 'bi-health' },
      div({ class: 'bi-section' }, t('health.extensions')),
      extTable.el,
      button({ class: 'sc-btn sc-btn-sm bi-health-manage', onclick: () => ctx.shell?.openExtensionManager() }, t('health.manage')),
      div({ class: 'bi-section' }, t('health.services')),
      svcTable.el,
    ),
  );

  // Every NATS service in the studio answers $SRV.STATS (the hub, extensions, pages that serve something).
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
  pollServices();
  const svcTimer = setInterval(pollServices, 3000);
  ctx.addDisposer(() => clearInterval(svcTimer));

  extTable.setRows(extensionList());
  const offExts = onExtensionsChange(() => extTable.setRows(extensionList()));
  ctx.addDisposer(offExts);
}
