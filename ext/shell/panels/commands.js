/** Commands panel: everything an operator can run, its keyboard shortcuts, and a button to run it. */
import van from 'vanjs-core';
import { cx, iconEl } from '@studio/ui-kit';
import { createTable } from '@studio/table';
import { t, catalogVersion, localized } from '@studio/i18n';
import * as commands from '@studio/commands';
import { storeColumns, storedColumns, useStyle } from '../common.js';

export const icon = 'actions'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)

const { div, span, button, label, kbd } = van.tags;

export function mount(el, ctx) {
  useStyle(ctx);
  let filter = '';
  let capture = null; // command id whose shortcut is being recorded
  const panelTitle = (id) => ctx.listPanels?.().find((p) => p.id === id)?.title ?? id;
  // Command strings are locale keys `command.<ext>.<id>[.description]` in the extension catalog.
  const catalog = (key, ns) => {
    if (!ns) return null;
    const v = t(key, null, ns);
    return v === key ? null : v;
  };
  const titleOf = (a) =>
    catalog(`command.${a.id}`, a.extension) ??
    (a.titleKey ? t(a.titleKey, { ...a.titleParams, ...(a.openPanel ? { panel: panelTitle(a.openPanel) } : {}) }) : localized(a, 'title') ?? a.id);
  const descOf = (a) => catalog(`command.${a.id}.description`, a.extension) ?? localized(a, 'description') ?? '';
  const groupOf = (a) => (a.group === 'Shell' ? t('group.shell') : a.group === 'Panels' ? t('group.panels') : (localized(a, 'extensionName') ?? a.group ?? '—'));
  const groupRank = (g) => {
    const first = [t('group.shell'), t('group.panels')];
    return first.includes(g) ? first.indexOf(g) : first.length;
  };

  const startCapture = (id) => {
    capture = id;
    commands.state.capturing = true;
    refreshTable();
  };
  const stopCapture = () => {
    capture = null;
    commands.state.capturing = false;
    refreshTable();
  };
  const onCaptureKey = (e) => {
    if (!capture) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') return stopCapture();
    const combo = commands.comboFromEvent(e);
    if (!combo) return; // a lone modifier: keep waiting
    commands.setKeys(capture, [...commands.keysFor(capture), combo]);
    stopCapture();
  };
  window.addEventListener('keydown', onCaptureKey, true);

  const keyChips = (a) =>
    div(
      { class: 'sc-keys' },
      a.keys.map((k) => {
        const clash = commands.conflicts(a.id, k);
        return span(
          { class: cx('sc-key', clash.length && 'clash'), title: clash.length ? t('sc.conflict', { list: clash.map(titleOf).join(', ') }) : '' },
          kbd(commands.format(k)),
          button({ class: 'sc-x', 'aria-label': t('sc.removeKey', { key: commands.format(k) }), onclick: () => commands.setKeys(a.id, a.keys.filter((x) => x !== k)) }, iconEl('close', { size: 11 })),
        );
      }),
      a.capturing ? span({ class: 'sc-key recording' }, t('sc.press')) : button({ class: 'sc-add', title: t('sc.addKey'), 'aria-label': t('sc.addKey'), onclick: () => startCapture(a.id) }, '+'),
      a.overridden ? button({ class: 'sc-reset', title: t('sc.resetTitle'), onclick: () => commands.setKeys(a.id, null) }, iconEl('reset', { size: 12 })) : null,
    );

  const table = createTable({
    className: 'bi-sc-table',
    label: ctx.t('panel.shell.commands'),
    rowKey: (a) => a.id,
    group: (a) => a.group,
    rowClass: (a) => (a.active ? '' : 'tr-inactive'),
    empty: t('sc.none'),
    sort: { column: 'title', dir: 1 },
    hidden: storedColumns(ctx, 'commandCols', ['id']),
    onColumnsChange: storeColumns(ctx, 'commandCols'),
    columns: [
      {
        id: 'run',
        title: '',
        width: '44px',
        hideable: false,
        cell: (a) =>
          button(
            { class: 'sc-run', title: a.active ? t('sc.runTitle') : t('sc.notRunnable'), 'aria-label': `${t('sc.run')}: ${a.title}`, disabled: !a.active, onclick: () => commands.run(a.id) },
            iconEl('play', { size: 11 }),
          ),
      },
      {
        id: 'title',
        title: t('sc.command'),
        width: 'minmax(160px, 1.4fr)',
        sortable: true,
        value: (a) => a.title,
        cell: (a) =>
          div(
            {},
            div({ class: 'sc-title' }, a.title),
            a.description ? div({ class: 'sc-desc' }, a.description) : null,
            a.active ? null : div({ class: 'sc-idle' }, t('sc.inactive')),
          ),
        expandable: (a) => !!a.description,
        expand: (a) => (a.description ? div({ class: 'sc-command-detail' }, a.description) : null),
        version: (a) => `${a.title}|${a.description}|${a.active}`,
      },
      {
        id: 'scope',
        title: t('sc.scope'),
        width: '72px',
        sortable: true,
        value: (a) => a.scope,
        cell: (a) => span({ class: `badge ${a.scope === 'global' ? 'info' : ''} sc-scope`, title: t(`sc.scope.${a.scope}Title`) }, t(`sc.scope.${a.scope}`)),
      },
      {
        id: 'keys',
        title: t('sc.keys'),
        width: 'minmax(140px, 1.3fr)',
        cell: keyChips,
        version: (a) => `${a.keys.join('|')}|${a.capturing}|${a.overridden}`,
      },
      {
        id: 'id',
        title: t('sc.id'),
        width: 'minmax(120px, 0.8fr)',
        mono: true,
        sortable: true,
        value: (a) => a.id,
        cell: (a) => a.id,
        className: 'sc-id',
      },
    ],
  });

  const currentRows = () => {
    const q = filter.toLowerCase();
    const rows = [];
    for (const a of commands.list()) {
      const title = titleOf(a);
      const description = descOf(a);
      if (q && !`${title} ${a.id} ${a.keys.join(' ')}`.toLowerCase().includes(q)) continue;
      rows.push({ ...a, title, description, group: groupOf(a), overridden: commands.isOverridden(a.id), capturing: capture === a.id });
    }
    return rows.sort((a, b) => groupRank(a.group) - groupRank(b.group) || a.group.localeCompare(b.group) || a.title.localeCompare(b.title, undefined, { numeric: true }));
  };
  const refreshTable = () => table.setRows(currentRows());

  van.add(el, div({ class: 'bi-sc' }, table.el));

  ctx.header.addInput({ placeholder: t('sc.search'), type: 'search', title: t('sc.search'), onInput: (v) => ((filter = v), refreshTable()) });
  ctx.header.addSpacer();
  ctx.header.addButton({ icon: 'reset', label: t('sc.resetAll'), title: t('sc.resetAllTitle'), onClick: () => confirm(t('sc.resetAllConfirm')) && commands.resetAll() });
  const off = commands.onChange(() => refreshTable());
  refreshTable();
  let catalogRev = catalogVersion.val;
  const catalogTimer = setInterval(() => {
    const rev = catalogVersion.val;
    if (rev === catalogRev) return;
    catalogRev = rev;
    refreshTable(); // command titles/descriptions come from lazily loaded extension catalogs
  }, 500);
  return () => {
    clearInterval(catalogTimer);
    off();
    stopCapture();
    window.removeEventListener('keydown', onCaptureKey, true);
  };
}

// Titles and descriptions come from the shell catalog: `${titleKey}` and `${titleKey}.desc`.
