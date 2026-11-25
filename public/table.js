/**
 * One data table for every panel: sortable columns, a column show/hide menu (top-right corner),
 * optional inline-editable cells, click-to-expand multiline cells and inline action buttons.
 *
 *   import { createTable } from '@studio/table';
 *   const table = createTable({
 *     columns: [
 *       { id: 'name', title: 'Name', width: '1fr', value: (r) => r.name, sortable: true, cell: (r) => r.name },
 *       { id: 'data', title: 'Data', width: '1fr', multiline: true,
 *         expand: (r) => JSON.stringify(r.value, null, 2),
 *         edit: (r) => ({ value: JSON.stringify(r.value), onCommit: (v) => save(r, v) }) },
 *     ],
 *     rows, rowKey: (r) => r.id, rowVersion: (r) => r.revision,
 *     actions: { width: '54px', cell: (r) => [{ icon: 'trash', title: 'Delete', danger: true, onClick: () => del(r) }] },
 *     group: (r) => r.group, // optional section headings
 *   });
 *   host.append(table.el);
 *   table.setRows(rows);          // keyed diff: unchanged cells keep their DOM (focus, selection)
 *   table.addRows(rows, { at: 'start' }); // live logs; `limit` trims the oldest
 *   table.expandAll(); table.collapseAll();
 *
 * Columns: { id, title, width = '1fr', align, mono, multiline, sortable, hideable = true,
 *            value(row), sortValue(row), cell(row), cellTitle(row), className(row)|string,
 *            version(row), expand(row) → string|Node|null, expandable(row)? (cheap check),
 *            edit(row) → { value, onCommit, placeholder } | null }
 * Rows are only re-rendered when `rowVersion(row)` (or a column's own `version(row)`) changes, so a
 * high-rate panel can keep a row's buttons and inputs alive while one cell updates.
 */
import { t } from './i18n.js';
import { Btn, cx, h, iconEl, inlineEdit } from './ui-kit.js';

export const VERSION = '1.0.0';

const IGNORE_CLICK = 'button, a, input, select, textarea, label, [contenteditable="true"]';

const compareValues = (a, b) => {
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' || typeof b === 'boolean') return Number(a) - Number(b);
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
};

const detailNode = (content) => (content instanceof Node ? content : h('pre', { class: 'mono' }, String(content ?? '')));

export function createTable(options = {}) {
  const {
    columns: columnDefs = [],
    rows: initialRows = [],
    rowKey = (row, i) => String(row?.id ?? row?.key ?? i),
    rowVersion,
    rowClass,
    rowTitle,
    group,
    actions = null,
    empty = '',
    fill = true,
    label = '',
    hidden = [],
    onColumnsChange,
    sort = null,
    onSort,
    labels = {},
    className = '',
    limit = Infinity,
  } = options;

  const L = {
    columns: t('table.columns'),
    actions: t('table.actions'),
    empty: t('table.empty'),
    sort: t('table.sort'),
    expand: t('table.expand'),
    collapse: t('table.collapse'),
    edit: t('table.editHint'),
    ...labels,
  };

  const columns = columnDefs.map((col, i) => ({
    id: col.id ?? `col${i}`,
    title: col.title ?? '',
    width: col.width ?? '1fr',
    align: col.align ?? 'left',
    mono: !!col.mono,
    multiline: !!col.multiline,
    sortable: !!col.sortable,
    hideable: col.hideable !== false,
    ...col,
  }));
  const colById = new Map(columns.map((c) => [c.id, c]));

  const actionsDef = typeof actions === 'function' ? { cell: actions } : actions;
  if (actionsDef) {
    columns.push({
      id: actionsDef.id ?? '$actions',
      title: actionsDef.title ?? L.actions,
      width: actionsDef.width ?? '7em',
      sortable: false,
      hideable: actionsDef.hideable === true,
      cell: (row) => actionsCell(row, actionsDef.cell),
      version: actionsDef.version,
      className: 'sc-actions',
    });
    colById.set(columns.at(-1).id, columns.at(-1));
  }

  const hiddenSet = new Set((Array.isArray(hidden) ? hidden : [...hidden]).filter((id) => colById.get(id)?.hideable !== false));
  let visible = columns.filter((col) => !hiddenSet.has(col.id));
  const visibleColumns = () => visible;
  let sortState = sort && colById.get(sort.column)?.sortable ? { column: sort.column, dir: sort.dir === -1 ? -1 : 1 } : null;
  if (sortState && hiddenSet.has(sortState.column)) sortState = null;

  const data = new Map(); // row key → row
  let order = []; // insertion order of keys (before sorting/grouping)
  const rowEls = new Map(); // key → { el, cells, versions }
  const groupEls = new Map(); // group label → element
  const groupRank = new Map();
  const expanded = new Map(); // key → { colId, el, cell }
  let editing = null; // { key, colId } while an inline editor is open

  const root = h('div', { class: cx('sc-tbl', fill ? 'fill' : 'auto', className) });
  const scroll = h('div', {
    class: 'sc-tbl-scroll',
    role: 'table',
    ...(label ? { 'aria-label': label } : {}),
  });
  const head = h('div', { class: 'sc-tbl-head', role: 'rowgroup' });
  const headRow = h('div', { class: 'sc-tbl-row', role: 'row' });
  const body = h('div', { class: 'sc-tbl-body', role: 'rowgroup' });
  head.append(headRow);
  scroll.append(head, body);
  root.append(scroll);

  // ───────────────────────── columns ─────────────────────────

  function applyColumns() {
    visible = columns.filter((col) => !hiddenSet.has(col.id));
    root.style.setProperty('--sc-cols', visible.map((col) => col.width).join(' ') || '1fr');
    editing = null;
    buildHead();
    closeAllDetails();
    rowEls.clear();
    body.replaceChildren();
    groupEls.clear();
    renderRows();
  }

  function buildHead() {
    headRow.replaceChildren(
      ...visibleColumns().map((col) => {
        const th = h('div', { class: cx('sc-tbl-th', col.align === 'right' && 'right', col.headerClass), role: 'columnheader' });
        if (col.sortable) {
          const active = sortState?.column === col.id;
          th.setAttribute('aria-sort', active ? (sortState.dir > 0 ? 'ascending' : 'descending') : 'none');
          th.append(
            h(
              'button',
              { type: 'button', class: 'sc-tbl-sort', title: L.sort, onclick: () => cycleSort(col) },
              h('span', { class: 'sc-tbl-label' }, col.title || col.id),
              h('span', { class: 'sc-caret', 'aria-hidden': 'true' }, iconEl(active ? (sortState.dir > 0 ? 'arrowUp' : 'arrowDown') : 'arrowUpDown', { size: 10 })),
            ),
          );
        } else {
          th.append(h('span', { class: 'sc-tbl-label' }, col.title || ''));
        }
        return th;
      }),
    );
  }

  function cycleSort(col) {
    if (!col.sortable) return;
    if (sortState?.column === col.id) {
      if (sortState.dir > 0) sortState = { column: col.id, dir: -1 };
      else sortState = null;
    } else {
      sortState = { column: col.id, dir: 1 };
    }
    onSort?.(sortState);
    buildHead();
    renderRows();
  }

  // ───────────────────────── column menu ─────────────────────────

  const colsBtn = h('button', {
    type: 'button',
    class: 'sc-tbl-cols',
    title: L.columns,
    'aria-label': L.columns,
    'aria-haspopup': 'true',
    onclick: () => toggleColumnMenu(),
  }, iconEl('grid', { size: 11 }));
  const menu = h('div', { class: 'picker sc-cols-menu', popover: 'auto' });
  let suppressColumnOpen = false;
  let columnDismissedAt = -Infinity;
  colsBtn.addEventListener('pointerdown', () => {
    if (!menu.matches(':popover-open')) return;
    suppressColumnOpen = true; // this press is closing the menu, not reopening it
    setTimeout(() => (suppressColumnOpen = false), 500);
  });
  root.prepend(menu);
  root.prepend(colsBtn); // before the table in DOM so the corner control comes first in tab order

  function toggleColumnMenu() {
    if (suppressColumnOpen) {
      suppressColumnOpen = false;
      return;
    }
    if (performance.now() - columnDismissedAt < 300) return; // the same press light-dismissed the menu
    if (menu.matches(':popover-open')) return menu.hidePopover();
    menu.replaceChildren(
      h('div', { class: 'sc-cols-title' }, L.columns),
      ...columns
        .filter((col) => col.hideable)
        .map((col) => {
          const box = h('input', {
            type: 'checkbox',
            checked: !hiddenSet.has(col.id),
            onchange: (e) => {
              const shown = columns.filter((c) => c.hideable && !hiddenSet.has(c.id)).length;
              if (!e.target.checked && shown <= 1) {
                e.target.checked = true; // never leave the table without a column
                return;
              }
              if (e.target.checked) hiddenSet.delete(col.id);
              else hiddenSet.add(col.id);
              if (!e.target.checked && sortState?.column === col.id) {
                sortState = null;
                onSort?.(null);
              }
              onColumnsChange?.([...hiddenSet]);
              applyColumns();
            },
          });
          return h('label', { class: 'sc-cols-item' }, box, h('span', {}, col.title || col.id));
        }),
    );
    try {
      menu.showPopover({ source: colsBtn });
    } catch {
      /* popover unsupported: the menu stays a plain fixed box */
    }
    const r = colsBtn.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(r.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${r.bottom + 4 + menu.offsetHeight > innerHeight ? Math.max(8, r.top - 4 - menu.offsetHeight) : r.bottom + 4}px`;
    menu.querySelector('input')?.focus({ preventScroll: true });
  }

  menu.addEventListener('toggle', (e) => {
    if (e.newState === 'closed') columnDismissedAt = performance.now();
    colsBtn.setAttribute('aria-expanded', String(e.newState === 'open'));
    if (e.newState === 'closed' && menu.contains(document.activeElement)) colsBtn.focus({ preventScroll: true });
  });

  // ───────────────────────── rows ─────────────────────────

  function versionOf(col, row) {
    if (col.version) return col.version(row);
    if (rowVersion) return rowVersion(row);
    return row; // no version: the row object itself (a new object means new content)
  }

  /** Cheap: `expandable(row)` when provided, otherwise probe the (possibly expensive) content. */
  function hasExpand(col, row) {
    if (!col.expand) return false;
    if (col.expandable) return !!col.expandable(row);
    const content = col.expand(row);
    return content != null && content !== '';
  }

  function actionsCell(row, cell) {
    return h('div', { class: 'sc-row-actions' }, ...(cell?.(row) ?? []).map((a) => {
      if (!a) return null;
      if (a === '-') return h('span', { class: 'sc-act-sep', 'aria-hidden': 'true' });
      return Btn({
        class: cx('sc-act', a.danger && 'danger', a.active && 'active'),
        label: a.label,
        icon: a.label == null ? a.icon : null,
        title: a.title,
        size: 'xs',
        disabled: a.disabled,
        hold: a.hold,
        onClick: (e) => {
          e?.stopPropagation();
          a.onClick?.(e);
        },
      });
    }));
  }

  function buildRow(key) {
    const el = h('div', { class: 'sc-tbl-row', role: 'row' });
    const view = { key, el, cells: new Map(), versions: new Map() };
    for (const col of visibleColumns()) {
      const cell = h('div', { class: 'sc-cell', role: 'cell' });
      attachCell(cell, key, col);
      el.append(cell);
      view.cells.set(col.id, cell);
    }
    return view;
  }

  function cellClass(col, row, canExpand, canEdit) {
    return cx(
      'sc-cell',
      col.align === 'right' && 'right',
      col.mono && 'mono',
      col.multiline && 'multiline',
      col.cellClass ? col.cellClass(row) : typeof col.className === 'function' ? col.className(row) : col.className,
      canExpand && 'sc-expandable',
      canEdit && 'sc-edit',
    );
  }

  function renderCell(cell, col, row, key) {
    const canExpand = hasExpand(col, row);
    const edit = col.edit?.(row) || null;
    const open = expanded.get(key);
    const isOpen = !!open && open.colId === col.id;

    const cls = cellClass(col, row, canExpand, !!edit);
    if (cell.className !== cls) cell.className = cls;
    const tabIndex = canExpand || edit ? 0 : -1;
    if (cell.tabIndex !== tabIndex) cell.tabIndex = tabIndex;
    const hint = [canExpand && (isOpen ? L.collapse : L.expand), edit && L.edit].filter(Boolean).join(' · ');
    const title = [col.cellTitle?.(row), hint].filter(Boolean).join('\n');
    if (cell.title !== title) cell.title = title;
    if (canExpand) {
      const value = String(isOpen);
      if (cell.getAttribute('aria-expanded') !== value) cell.setAttribute('aria-expanded', value);
    } else if (cell.hasAttribute('aria-expanded')) {
      cell.removeAttribute('aria-expanded');
    }

    cell.replaceChildren();
    if (canExpand) cell.append(h('span', { class: 'sc-caret', 'aria-hidden': 'true' }, iconEl(isOpen ? 'chevronDown' : 'chevronRight', { size: 10 })));

    const main = h('div', { class: 'sc-cell-main' });
    const content = col.cell ? col.cell(row) : col.value ? col.value(row) : '';
    if (content instanceof Node) main.append(content);
    else main.textContent = content == null ? '' : String(content);
    cell.append(main);
  }

  function attachCell(cell, key, col) {
    const row = () => data.get(key);

    cell.addEventListener('click', (e) => {
      if (e.detail > 1 || e.target.closest(IGNORE_CLICK)) return; // a double-click (edit) must not toggle twice
      if (hasExpand(col, row())) toggleDetail(key, col.id);
    });
    cell.addEventListener('dblclick', (e) => {
      if (e.target.closest(IGNORE_CLICK)) return;
      if (col.edit?.(row())) {
        e.preventDefault();
        beginEdit(key, col.id);
      }
    });
    cell.addEventListener('keydown', (e) => {
      if (e.target !== cell) return;
      if (e.key === 'F2' && col.edit?.(row())) {
        e.preventDefault();
        beginEdit(key, col.id);
      } else if (e.key === 'Enter' || e.key === ' ') {
        const canExpand = hasExpand(col, row());
        const edit = col.edit?.(row());
        if (!canExpand && !edit) return;
        e.preventDefault();
        if (canExpand) toggleDetail(key, col.id);
        else beginEdit(key, col.id);
      }
    });
  }

  function updateRowView(view, row, key) {
    const cls = cx('sc-tbl-row', rowClass?.(row));
    if (view.el.className !== cls) view.el.className = cls;
    if (rowTitle) {
      const title = rowTitle(row) ?? '';
      if (view.el.title !== title) view.el.title = title;
    }
    let refreshDetail = false;
    const open = expanded.get(key);
    if (open) {
      const col = colById.get(open.colId);
      const version = col ? versionOf(col, row) : row;
      refreshDetail = view.versions.get(open.colId) !== version;
    }
    for (const col of visibleColumns()) {
      const cell = view.cells.get(col.id);
      if (!cell) continue;
      const version = versionOf(col, row);
      if (view.versions.get(col.id) === version) continue;
      if (editing?.key === key && editing.colId === col.id) continue; // never pull the input out from under the user
      view.versions.set(col.id, version);
      renderCell(cell, col, row, key);
    }
    if (refreshDetail) updateDetail(row, key);
  }

  function displayKeys() {
    const keys = order.slice();
    const sorted = (list) => {
      if (!sortState) return list;
      const col = colById.get(sortState.column);
      if (!col) return list;
      const value = (row) => (col.sortValue ?? col.value)?.(row);
      const cache = new Map();
      const val = (key) => {
        if (!cache.has(key)) cache.set(key, value(data.get(key)));
        return cache.get(key);
      };
      const dir = sortState.dir;
      return list.sort((a, b) => compareValues(val(a), val(b)) * dir);
    };
    if (!group) return sorted(keys).map((key) => ({ type: 'row', key }));

    const buckets = new Map();
    for (const key of keys) {
      const label = group(data.get(key)) ?? '';
      if (!buckets.has(label)) buckets.set(label, []);
      buckets.get(label).push(key);
    }
    const items = [];
    for (const [label, list] of [...buckets].sort(([a], [b]) => (groupRank.get(a) ?? 0) - (groupRank.get(b) ?? 0))) {
      if (label) items.push({ type: 'group', label });
      for (const key of sorted(list)) items.push({ type: 'row', key });
    }
    return items;
  }

  function renderRows() {
    const items = displayKeys();
    const seenRows = new Set();
    const seenGroups = new Set();
    const desired = [];

    for (const item of items) {
      if (item.type === 'group') {
        let el = groupEls.get(item.label);
        if (!el) {
          el = h('div', { class: 'sc-tbl-group', role: 'row' }, h('div', { class: 'sc-tbl-group-cell', role: 'cell' }, item.label));
          groupEls.set(item.label, el);
        }
        seenGroups.add(item.label);
        desired.push(el);
        continue;
      }
      seenRows.add(item.key);
      let view = rowEls.get(item.key);
      if (!view) {
        view = buildRow(item.key);
        rowEls.set(item.key, view);
      }
      updateRowView(view, data.get(item.key), item.key);
      desired.push(view.el);
      const open = expanded.get(item.key);
      if (open) desired.push(open.el);
    }

    if (!items.length) {
      desired.push(h('div', { class: 'sc-tbl-empty', role: 'row' }, h('div', { class: 'sc-tbl-empty-cell', role: 'cell' }, empty || L.empty)));
    }

    let i = 0;
    while (i < desired.length) {
      if (body.children[i] === desired[i]) {
        i++;
        continue;
      }
      // New rows/groups are detached: insert a whole run in one DOM operation instead of one
      // insertBefore per row. Moving existing rows still goes one by one (focus is preserved).
      if (!desired[i].isConnected) {
        let j = i + 1;
        while (j < desired.length && !desired[j].isConnected) j++;
        if (j - i > 1) {
          const frag = document.createDocumentFragment();
          for (let k = i; k < j; k++) frag.append(desired[k]);
          body.insertBefore(frag, body.children[i] ?? null);
          i = j;
          continue;
        }
      }
      body.insertBefore(desired[i], body.children[i] ?? null);
      i++;
    }
    while (body.children.length > desired.length) body.lastElementChild.remove();

    for (const key of rowEls.keys()) {
      if (seenRows.has(key)) continue;
      rowEls.delete(key);
      closeDetail(key);
      if (editing?.key === key) editing = null;
    }
    for (const label of groupEls.keys()) {
      if (seenGroups.has(label)) continue;
      groupEls.delete(label);
    }
  }

  // ───────────────────────── expand ─────────────────────────

  function updateDetail(row, key) {
    const open = expanded.get(key);
    if (!open) return;
    const col = colById.get(open.colId);
    const content = !hiddenSet.has(open.colId) ? col?.expand?.(row) : null;
    if (content == null || content === '') return closeDetail(key);
    // A live form keeps its own node and updates in place; replacing it would drop focus on every echo.
    if (content === open.content) return;
    open.content = content;
    open.cell.replaceChildren(detailNode(content));
  }

  function toggleDetail(key, colId) {
    const row = data.get(key);
    if (!row) return;
    const open = expanded.get(key);
    if (open) {
      closeDetail(key);
      if (open.colId === colId) return;
    }
    const col = colById.get(colId);
    const content = col?.expand?.(row);
    if (content == null || content === '') return;
    const cell = h('div', { class: 'sc-tbl-detail-cell', role: 'cell' }, detailNode(content));
    const el = h('div', { class: 'sc-tbl-detail', role: 'row' }, cell);
    expanded.set(key, { colId, el, cell, content });
    const view = rowEls.get(key);
    if (view) {
      view.el.after(el);
      const td = view.cells.get(colId);
      if (td) {
        td.setAttribute('aria-expanded', 'true');
        const caret = td.querySelector('.sc-caret');
        if (caret) caret.replaceChildren(iconEl('chevronDown', { size: 10 }));
      }
    }
  }

  function closeDetail(key) {
    const open = expanded.get(key);
    if (!open) return;
    expanded.delete(key);
    open.el.remove();
    const td = rowEls.get(key)?.cells.get(open.colId);
    if (td) {
      td.setAttribute('aria-expanded', 'false');
      const caret = td.querySelector('.sc-caret');
      if (caret) caret.replaceChildren(iconEl('chevronRight', { size: 10 }));
    }
  }

  function closeAllDetails() {
    for (const key of [...expanded.keys()]) closeDetail(key);
  }

  function expandAll() {
    for (const [key, row] of data) {
      if (expanded.has(key)) continue;
      const col = visibleColumns().find((c) => hasExpand(c, row));
      if (col) toggleDetail(key, col.id);
    }
  }

  function collapseAll() {
    closeAllDetails();
  }

  // ───────────────────────── inline edit ─────────────────────────

  function beginEdit(key, colId) {
    if (editing) return;
    const row = data.get(key);
    const col = colById.get(colId);
    const ed = col?.edit?.(row);
    const host = rowEls.get(key)?.cells.get(colId)?.querySelector('.sc-cell-main');
    if (!ed || !host) return;
    editing = { key, colId };
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      if (editing?.key === key && editing.colId === colId) editing = null;
      refreshCell(key, colId);
    };
    inlineEdit(host, {
      value: ed.value ?? '',
      placeholder: ed.placeholder ?? null,
      onCommit: (value) => {
        try {
          Promise.resolve(ed.onCommit?.(value)).finally(settle);
        } catch {
          settle();
        }
      },
    });
    host.querySelector('input')?.addEventListener('blur', () => setTimeout(settle, 0), { once: true });
  }

  function refreshCell(key, colId) {
    const view = rowEls.get(key);
    const row = data.get(key);
    if (!view || !row) return;
    view.versions.delete(colId);
    updateRowView(view, row, key);
  }

  // ───────────────────────── public API ─────────────────────────

  function setRows(nextRows) {
    const list = Array.isArray(nextRows) ? nextRows : [];
    data.clear();
    order = [];
    groupRank.clear();
    const seen = new Set();
    const source = limit === Infinity ? list : list.slice(0, limit);
    for (const row of source) {
      const key = String(rowKey(row, order.length));
      data.set(key, row);
      if (!seen.has(key)) {
        seen.add(key);
        order.push(key);
      }
      if (group) {
        const label = group(row) ?? '';
        if (!groupRank.has(label)) groupRank.set(label, groupRank.size);
      }
    }
    renderRows();
  }

  function addRows(nextRows, { at = 'end' } = {}) {
    const list = Array.isArray(nextRows) ? nextRows : [nextRows];
    for (const row of list) {
      const key = String(rowKey(row, order.length));
      if (!data.has(key)) {
        if (at === 'start') order.unshift(key);
        else order.push(key);
      }
      data.set(key, row);
      if (group) {
        const label = group(row) ?? '';
        if (!groupRank.has(label)) groupRank.set(label, groupRank.size);
      }
    }
    while (order.length > limit) {
      const key = at === 'start' ? order.pop() : order.shift();
      data.delete(key);
    }
    renderRows();
  }

  function removeRow(key) {
    data.delete(key);
    order = order.filter((k) => k !== key);
    closeDetail(String(key));
    renderRows();
  }

  function clear() {
    data.clear();
    order = [];
    groupRank.clear();
    closeAllDetails();
    renderRows();
  }

  function refresh() {
    for (const view of rowEls.values()) view.versions.clear();
    renderRows();
  }

  applyColumns();
  setRows(initialRows);

  return {
    el: root,
    setRows,
    addRows,
    removeRow,
    clear,
    refresh,
    expandAll,
    collapseAll,
    get count() {
      return data.size;
    },
    get sort() {
      return sortState ? { ...sortState } : null;
    },
    get hidden() {
      return [...hiddenSet];
    },
  };
}
