/**
 * Extensions panel: every extension's state and control (reload, restart, kill, enable), the nodes discovered on
 * the mesh that wait to be admitted (admit, forget; docs/MESH.md "Catalog, cache and admission"), and — the Services
 * view toggle in the header — every service endpoint in the studio by the service that serves it (the
 * liveliness tokens svc/** joined with the router's admin space). One place for system health.
 */
import van from 'vanjs-core';
import { confirmable, cx, iconEl } from '@studio/ui-kit';
import { createTable } from '@studio/table';
import { t, localized, ownText } from '@studio/i18n';
import { admitNode, extensionList, extensionOutputs, forgetNode, onExtensionsChange, pendingNodes, stationAgent } from '@studio/extensions';
import { STATUS_RANK, statusInfo, useStyle } from '../common.js';

export const icon = 'extensions'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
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
  // Extension control is a service of the hub (hub/ext/*), so any Zenoh client can do the same.
  const act = (msg, op, data) =>
    ctx.bus.request(`hub/ext/${op}`, data ?? null, { timeout: 10_000 }).then(
      () => ctx.toast?.(msg, 'ok', 2500),
      (err) => ctx.toast?.(err.message, 'error'),
    );
  // Enabling is a parameter write: the hub follows config/ext/<id> (the other fields of the record are kept).
  const setEnabled = (msg, id, enabled) =>
    ctx.kv
      .fetch(`config/ext/${id}`)
      .catch(() => null)
      .then((cur) => ctx.kv.put(`config/ext/${id}`, { ...(cur && typeof cur === 'object' ? cur : {}), enabled }))
      .then(
        () => ctx.toast?.(msg, 'ok', 2500),
        (err) => ctx.toast?.(err.message, 'error'),
      );

  // This machine's launch list (config/agent/<agent>, a document; the agent follows it): whether the station's
  // agent runs the extension's backend. Off adds it to `skip`, or takes it out of `launch` when the list names
  // what runs; on does the reverse.
  const agent = stationAgent();
  const ownStatus = (x) => x.agents?.[agent]?.status;
  const runsHere = (x) => !['elsewhere', 'remote'].includes(ownStatus(x));
  const setHere = (x, here) => {
    const name = localized(x, 'name');
    const key = `config/agent/${agent}`;
    return ctx.kv
      .fetch(key)
      .catch(() => null)
      .then((cur) => {
        const rec = cur && typeof cur === 'object' && !Array.isArray(cur) ? { ...cur } : {};
        const without = (list) => (Array.isArray(list) ? list.filter((id) => id !== x.id) : list);
        rec.skip = without(rec.skip);
        if (Array.isArray(rec.launch)) rec.launch = here ? [...without(rec.launch), x.id] : without(rec.launch);
        else if (!here) rec.skip = [...(rec.skip ?? []), x.id];
        if (Array.isArray(rec.skip) && !rec.skip.length) delete rec.skip;
        return ctx.kv.put(key, rec);
      })
      .then(
        () => ctx.toast?.(t(here ? 'toast.launchHere' : 'toast.notHere', { name, agent }), 'ok', 2500),
        (err) => ctx.toast?.(err.message, 'error'),
      );
  };

  // From the user's extensions folder, on any machine: updates of the app leave it as it is.
  const isOwn = (x) => Object.values(x.agents ?? {}).some((rec) => rec?.own);

  const actBtn = (label, title, onClick, { danger = false, disabled = false, confirm = false } = {}) => {
    const btn = button({ type: 'button', class: cx('sc-btn sc-btn-xs', danger && 'is-danger'), title, 'aria-label': title, disabled }, label);
    if (confirm) confirmable(btn, { onConfirm: onClick });
    else btn.addEventListener('click', onClick);
    return btn;
  };

  // An extension's panels are in its resolved manifest (panels/<id>.js files or manifest entries); titles are
  // `panels.<id>` in its catalog.
  const panelsOf = (x) => x.panels.map((p) => p?.id).filter(Boolean);
  const panelNames = (x) => panelsOf(x).map((id) => ownText(`panels.${id}`, x.id) ?? id).join(', ');

  const agentLines = (x) =>
    Object.entries(x.agents ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([agent, rec]) => `${agent}: ${statusInfo(rec?.status)[1]}`)
      .join('\n');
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
    hidden: ['description', 'id', 'panels'], // the column menu shows them
    // The row's context menu (right-click, a long press, the menu key): the same actions as its buttons.
    rowMenu: (x) => {
      if (!x.agentRun) return [];
      const name = localized(x, 'name');
      const running = x.hasBackend && x.enabled;
      return [
        { icon: 'refresh', label: t('ext.reload'), title: t('ext.reloadTitle'), onClick: () => act(t('toast.reloaded', { name }), 'reload', x.id) },
        ...(running ? [{ icon: 'reset', label: t('ext.restart'), onClick: () => act(t('toast.restarted', { name }), 'restart', x.id) }] : []),
        ...(x.id === 'shell' || x.status === 'incompatible'
          ? []
          : [{ icon: 'dot', label: t(x.enabled ? 'ext.disable' : 'ext.enable'), onClick: () => setEnabled(t(x.enabled ? 'toast.disabled' : 'toast.enabled', { name }), x.id, !x.enabled) }]),
        ...(running ? ['-', { icon: 'stop', label: t('ext.kill'), title: t('ext.killTitle'), disabled: !x.pid, confirm: true, onClick: () => act(t('toast.killed', { name }), 'kill', x.id) }] : []),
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
        // Every agent's own status, one line each: the cell shows this station's agent (or the most alive one).
        cellTitle: (x) => agentLines(x),
        expandable: (x) => !!x.lastError,
        expand: (x) => x.lastError || null,
        version: (x) => `${x.status}|${x.pid}|${x.lastError ?? ''}|${agentLines(x)}`,
      },
      {
        id: 'name',
        title: t('ext.name'),
        width: 'minmax(110px, 1fr)',
        sortable: true,
        value: (x) => localized(x, 'name'),
        cell: (x) => div({ class: 'ext-name' }, localized(x, 'name'), ' ', isOwn(x) ? span({ class: 'badge info', title: t('ext.ownTitle') }, t('ext.own')) : null),
        version: (x) => `${localized(x, 'name')}|${isOwn(x)}`,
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
            ? div({ class: 'ext-outs' }, outs.map((o) => button({ class: 'chip', title: o.url, onclick: () => ctx.shell?.openUrl(o.url) }, iconEl(o.icon, { size: 11 }), o.title)))
            : '';
        },
        version: (x) => outputs.filter((o) => o.extension === x.id).map((o) => `${o.url}|${o.title}`).join(','),
      },
      {
        id: 'here',
        title: t('ext.hereCol'),
        width: '92px',
        align: 'center',
        sortable: true,
        sortValue: (x) => (x.agentRun && x.hasBackend ? (runsHere(x) ? 0 : 1) : 2),
        cell: (x) =>
          x.agentRun && x.hasBackend && x.id !== 'shell'
            ? label(
                { class: 'switch', title: t('ext.hereTitle', { agent }) },
                input({ type: 'checkbox', checked: runsHere(x), disabled: ownStatus(x) === 'remote', onchange: (e) => setHere(x, e.target.checked) }),
                span({ class: 'switch-track' }),
              )
            : '—',
        version: (x) => `${ownStatus(x)}|${x.agentRun}|${x.hasBackend}`,
      },
      {
        id: 'actions',
        title: t('ext.actions'),
        width: '280px',
        hideable: false,
        // Enable/Disable lives here: pinned, the column stays at the right edge however narrow the pane is.
        pinned: true,
        version: (x) => `${x.status}|${x.enabled}|${x.hasBackend}|${x.pid}|${localized(x, 'name')}`,
        cell: (x) => {
          const name = localized(x, 'name');
          const done = (msg) => [() => ctx.toast?.(msg, 'ok', 2500), (err) => ctx.toast?.(err.message, 'error')];
          if (x.status === 'pending' || !x.agentRun)
            // A node from the mesh: admitted or not, no agent here runs it, so only the catalog entry is ours.
            return div(
              { class: 'sc-row-actions' },
              x.status === 'pending' ? actBtn(t('ext.admit'), t('ext.admitTitle'), () => admitNode(x.id).then(...done(t('toast.admitted', { name })))) : null,
              actBtn(t('ext.forget'), t('ext.forgetTitle'), () => forgetNode(x.id).then(...done(t('toast.forgotten', { name }))), { danger: true, confirm: true }),
            );
          return div(
            { class: 'sc-row-actions' },
            actBtn(t('ext.reload'), t('ext.reloadTitle'), () => act(t('toast.reloaded', { name }), 'reload', x.id)),
            x.hasBackend && x.enabled ? actBtn(t('ext.restart'), t('ext.restart'), () => act(t('toast.restarted', { name }), 'restart', x.id)) : null,
            x.hasBackend && x.enabled
              ? actBtn(t('ext.kill'), t('ext.killTitle'), () => act(t('toast.killed', { name }), 'kill', x.id), { danger: true, disabled: !x.pid, confirm: true })
              : null,
            // This panel lives in the shell extension: it stays enabled (the hub refuses to disable it).
            x.id === 'shell' || x.status === 'incompatible'
              ? null
              : label(
                  { class: 'switch', title: t(x.enabled ? 'ext.disable' : 'ext.enable') },
                  input({ type: 'checkbox', checked: x.enabled, onchange: (e) => setEnabled(t(e.target.checked ? 'toast.enabled' : 'toast.disabled', { name }), x.id, e.target.checked) }),
                  span({ class: 'switch-track' }),
                ),
          );
        },
      },
    ],
  });

  const svcTable = createTable({
    label: t('ext.services'),
    rowKey: (e) => `${e.service}|${e.id}|${e.key}`,
    empty: t('ext.svcNone'),
    sort: { column: 'service', dir: 1 },
    state: ctx.state,
    store: 'svcCols',
    columns: [
      { id: 'service', title: t('ext.service'), width: 'minmax(90px, 0.8fr)', mono: true, sortable: true, value: (e) => e.service, cell: (e) => e.service },
      { id: 'endpoint', title: t('ext.endpoint'), width: 'minmax(140px, 1.6fr)', mono: true, sortable: true, value: (e) => e.key, cell: (e) => e.key },
      { id: 'session', title: t('ext.session'), width: 'minmax(90px, 0.6fr)', mono: true, sortable: true, value: (e) => e.id, cell: (e) => e.id.slice(0, 8) },
    ],
  });

  const extView = div({ class: 'bi-ext' }, table.el);
  const svcView = div({ class: 'bi-ext' }, svcTable.el);
  van.add(el, extView, svcView);

  const summaryText = ctx.header.addText('');
  // Services: every served key by service, instead of the extension table (polled only while shown).
  let svcTimer = 0;
  let svcJson = '';
  const pollServices = async () => {
    try {
      const all = await ctx.bus.services();
      const next = all
        .flatMap((s) => s.endpoints.map((e) => ({ ...e, service: s.name, id: s.id })))
        .sort((a, b) => a.service.localeCompare(b.service) || a.key.localeCompare(b.key));
      const json = JSON.stringify(next);
      if (json !== svcJson) {
        svcJson = json;
        svcTable.setRows(next); // redraw only when the list actually changed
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
  // Dev mode (config/hub/dev): the hub hot-reloads an extension whose files are saved. Off for a show, where a saved
  // file must never restart a backend that is on air.
  const devToggle = ctx.header.addToggle({ icon: 'bolt', label: t('ext.devShort'), title: t('ext.devTitle'), value: false,
    onChange: (on) =>
      ctx.kv.put('config/hub/dev', { enabled: on }).then(
        () => ctx.toast?.(t(on ? 'toast.devOn' : 'toast.devOff'), 'ok', 2500),
        (err) => {
          devToggle.value = !on;
          ctx.toast?.(err.message, 'error');
        },
      ),
  });
  ctx.kv.watch('config/hub/dev', (_k, v) => (devToggle.value = v?.enabled === true));
  ctx.header.addSpacer();
  ctx.header.addButton({ icon: 'refresh', label: t('ext.rescanShort'), title: t('ext.rescanTitle'), onClick: () => act(t('toast.rescanned'), 'reload', null) });
  const updateSummary = () => {
    const list = extensionList();
    const crashed = list.filter((x) => x.status === 'crashed').length;
    summaryText.set(t('ext.summary', { n: list.length }) + (crashed ? ` · ${t('ext.crashedCount', { n: crashed })}` : ''));
  };

  // Installed extensions have an agent's status record; a node from the mesh does not, and a pending one is not
  // in the extension list at all.
  const rows = () => [
    ...extensionList().map((x) => ({ ...x, agentRun: x.agent != null })),
    ...pendingNodes().map((p) => ({ id: p.id, name: p.id, version: p.info.version ?? '', status: 'pending', panels: [], hasBackend: true, enabled: false, agentRun: false })),
  ];
  const refresh = () => {
    outputs = extensionOutputs();
    table.setRows(rows());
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
