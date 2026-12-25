/**
 * One data table for every panel: sortable and resizable columns, drag reordering, a column show/hide
 * menu, inline-editable cells, expandable multiline cells and inline action buttons. Rows are keyed and
 * re-rendered only when their version changes, so a live table keeps focus and edits.
 *
 *   createTable({ columns, rows, rowKey, rowVersion, rowSelected?, onRowClick?, rowClass?, rowAttrs?, actions?,
 *                 rowMenu?, group?, hidden?, state?, store?, sort? })
 *     → { el, setRows(rows), addRows(rows, { at }), clear(), refresh(), expandAll(), collapseAll(), count }
 *   column: { id, title, width, minWidth, align, mono, multiline, sortable, hideable, value, sortValue,
 *             cell, cellTitle, className, version, expand, expandable, edit, pinned }
 *   pinned: the column stays last (not reorderable) and sticks to the right edge when the table scrolls sideways
 *   edit(row) → { value, placeholder?, onCommit }                    plain inline text/JSON
 *             | { schema, root?, value, t?, filePicker?, widgets?, onCommit }  schema control
 *             | { open(cell) }                                 the caller's own editor (a picker under the cell)
 *
 * A schema edit is refused when the schema is read-only. Scalar kinds edit inline (text, number, select,
 * checkbox, color); textarea/file/object/array open a popover, with object/array using `recordForm()`.
 *
 * `width` is a grid track ('1fr', '120px', 'minmax(120px, 1fr)', 'auto'). Dragging a header edge fixes
 * that column's pixel width, down to `minWidth` (24px), and lets the flexible tracks reflow; a double-click on it
 * fits the column to its cells. `state` (the panel's ctx.state) and `store` (a key in it) remember column order, widths,
 * hidden columns and sort in the workspace layout.
 *
 * Every row has a context menu (right-click, a long press on touch, the menu key; ui-kit contextMenu): the row's
 * `actions` as menu items, or what `rowMenu(row)` returns (openMenu items; null or [] leaves the browser's menu).
 *
 * Example and column details: docs/extensions.md "Data tables".
 */
import { t } from './i18n.js';
import { fieldKind, recordForm, schemaEditor } from './schema-form.js';
import { applyAtPath, deref, isReadOnly } from './schema-registry.js';
import { Btn, contextMenu, cx, h, iconEl, inlineEdit, markPickerDismissed, pickerDismissed, placePicker } from './ui-kit.js';

const IGNORE_CLICK = 'button, a, input, select, textarea, label, [contenteditable="true"], sc-toggle, sc-fader, sc-knob, sc-meter';

// A reorder that moves most of the rows is cheaper as one replaceChildren than as n pairwise moves.
const BULK_REORDER_MIN = 16;
// `view.rowVer` sentinel: "nothing rendered for this row yet" (a row object can be any value).
const UNSET = Symbol('unset');

// Schema editor ids are per table instance so two tables never share a label target.
let tableSeq = 0;

// One collator for the whole page: `String(a).localeCompare(b, undefined, opts)` re-resolves the
// default locale and re-reads the options on every comparison (~10× slower on 250-row sorts).
// Same options → same ordering as localeCompare with them.
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

const compareValues = (a, b) => {
  if (a == null) return b == null ? 0 : 1; // null and undefined are both "empty" and compare equal
  if (b == null) return -1;
  const ta = typeof a;
  const tb = typeof b;
  // Numbers first: `Infinity - Infinity` is NaN, exactly as before (the sort treats NaN as 0).
  if (ta === 'number' && tb === 'number') return a - b;
  if (a === b) return 0;
  if (ta === 'boolean' || tb === 'boolean') return Number(a) - Number(b);
  if (ta === 'string' && tb === 'string') return collator.compare(a, b);
  return collator.compare(String(a), String(b));
};

/** The smallest px width one column can take (`90` → 90, `minmax(90px, 1fr)` → 90, `1fr` → 0). */
const minTrackPx = (width) => {
  if (typeof width === 'number') return width;
  const px = String(width ?? '').match(/(\d*\.?\d+)\s*px/);
  return px ? Number(px[1]) : 0;
};

const detailNode = (content) => (content instanceof Node ? content : h('pre', { class: 'mono' }, String(content ?? '')));

/** Did a schema edit change the value? Objects are compared by their JSON shape (their values are JSON). */
const sameValue = (a, b) => {
  if (Object.is(a, b)) return true;
  if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
};

export function createTable(options = {}) {
  const {
    columns: columnDefs = [],
    rows: initialRows = [],
    rowKey = (row, i) => String(row?.id ?? row?.key ?? i),
    rowVersion,
    rowClass,
    rowAttrs,
    rowSelected,
    onRowClick,
    group,
    actions = null,
    rowMenu = null,
    empty = '',
    fill = true,
    label = '',
    hidden = [],
    sort = null,
    className = '',
    limit = Infinity,
    state: layoutState = null,
    store: layoutKey = null,
  } = options;

  const L = {
    columns: t('table.columns'),
    actions: t('table.actions'),
    empty: t('table.empty'),
    sort: t('table.sort'),
    expand: t('table.expand'),
    collapse: t('table.collapse'),
    edit: t('table.editHint'),
    resize: t('table.resize'),
    resizeColumn: t('table.resizeColumn'),
    save: t('common.save'),
    cancel: t('common.cancel'),
  };
  const instanceId = ++tableSeq;

  let columns = columnDefs.map((col, i) => ({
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

  const actionsDef = actions;
  if (actionsDef) {
    columns.push({
      id: actionsDef.id ?? '$actions',
      title: actionsDef.title ?? L.actions,
      // As wide as the buttons of the row that has the most of them (actionsCell), and no wider.
      width: actionsDef.width ?? 'var(--sc-acts, 0px)',
      sortable: false,
      hideable: actionsDef.hideable === true,
      pinned: true,
      cell: (row) => actionsCell(row, actionsDef.cell),
      version: actionsDef.version,
      className: 'sc-actions',
    });
    colById.set(columns.at(-1).id, columns.at(-1));
  }

  // Setup saved in the workspace layout: one `{ hidden, order, widths, sort }` record under `store` in
  // the panel tab's state. A missing or malformed record simply falls back to the declared defaults.
  const saved = (() => {
    if (!layoutState?.get || !layoutKey) return null;
    try {
      const value = layoutState.get()?.[layoutKey];
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch {
      return null;
    }
  })();

  /** Put saved columns in their remembered order; a column added since then comes after the one it is declared after, pinned columns last. */
  if (Array.isArray(saved?.order)) {
    const rank = new Map();
    for (const id of saved.order) {
      if (colById.has(id) && !colById.get(id).pinned && !rank.has(id)) rank.set(id, rank.size);
    }
    const movable = columns.filter((col) => !col.pinned);
    const pinned = columns.filter((col) => col.pinned);
    const ordered = movable.filter((col) => rank.has(col.id)).sort((a, b) => rank.get(a.id) - rank.get(b.id));
    movable.forEach((col, i) => {
      if (!rank.has(col.id)) ordered.splice(ordered.indexOf(movable[i - 1]) + 1, 0, col);
    });
    columns = [...ordered, ...pinned];
  }

  const hideable = new Set(columns.filter((col) => col.hideable).map((col) => col.id));
  const hiddenSet = new Set((Array.isArray(saved?.hidden) ? saved.hidden : hidden).filter((id) => hideable.has(id)));
  let visible = columns.filter((col) => !hiddenSet.has(col.id));
  const visibleColumns = () => visible;

  const widths = new Map(); // column id → fixed px width after a resize
  if (saved?.widths && typeof saved.widths === 'object' && !Array.isArray(saved.widths)) {
    for (const [id, value] of Object.entries(saved.widths)) {
      const px = Number(value);
      if (colById.has(id) && !colById.get(id).pinned && Number.isFinite(px) && px > 0) widths.set(id, Math.round(px));
    }
  }

  const initialSort = (value) => (value && colById.get(value.column)?.sortable ? { column: value.column, dir: value.dir === -1 ? -1 : 1 } : null);
  let sortState = saved && Object.prototype.hasOwnProperty.call(saved, 'sort') ? initialSort(saved.sort) : initialSort(sort);
  if (sortState && hiddenSet.has(sortState.column)) sortState = null;

  function saveSettings() {
    if (!layoutState?.set || !layoutKey) return;
    layoutState.set({
      [layoutKey]: {
        hidden: [...hiddenSet],
        order: columns.filter((col) => !col.pinned).map((col) => col.id),
        widths: Object.fromEntries(widths),
        sort: sortState ? { column: sortState.column, dir: sortState.dir } : null,
      },
    });
  }

  const data = new Map(); // row key → row
  let order = []; // insertion order of keys (before sorting/grouping)
  const rowEls = new Map(); // key → { el, cells, versions, rowVer }
  const groupEls = new Map(); // group label → element
  const groupRank = new Map();
  const groupOf = new Map(); // key → group label (cached: group() is not called per render)
  // Stable tie-break for equal sort values: the order in which keys entered `order` (a stable sort).
  // Monotonic sequence numbers avoid renumbering the whole list on every prepend.
  const seqOf = new Map(); // key → sequence
  let seqLow = 0; // next sequence below every key
  let seqHigh = 0; // next sequence above every key
  let sortCache = null; // { memo, tokens: Map, keys: [] } for the active sort, kept across renders
  const expanded = new Map(); // key → { colId, el, cell }
  let editing = null; // { key, colId } while an inline editor is open
  let emptyEl = null;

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

  // Big schema values (records, arrays, textareas, files) edit in one popover anchored to the cell.
  const editPop = h('div', { class: 'picker sc-tbl-edit-pop', popover: 'auto' });
  let popoverEdit = null; // { key, colId, draft, initial, onCommit, cancelOnClose, changed() }
  let editorSeq = 0;
  editPop.addEventListener('toggle', (e) => {
    if (e.newState !== 'closed') return;
    const state = popoverEdit;
    if (!state) return;
    popoverEdit = null;
    if (editing === state) editing = null;
    finishPopover(state, !state.cancelOnClose);
  });
  editPop.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && popoverEdit && e.target?.localName !== 'select') popoverEdit.cancelOnClose = true;
  });
  root.append(editPop);

  // ───────────────────────── columns ─────────────────────────

  let dragCol = null; // column id while a header name is being dragged
  let lastDragAt = -Infinity; // a drag's click must not also cycle the sort

  const trackOf = (col) => {
    const px = widths.get(col.id);
    if (px != null) return `${px}px`;
    return typeof col.width === 'number' ? `${col.width}px` : col.width || '1fr';
  };

  function applyTracks() {
    root.style.setProperty('--sc-cols', visible.map(trackOf).join(' ') || '1fr');
    // Rows must be at least as wide as the tracks they lay out: paint containment (content-visibility
    // on rows) clips anything beyond the row's own box, which made scrolled-in columns blank.
    const least = visible.map((col) => (widths.has(col.id) ? `${widths.get(col.id)}px` : /^var\(/.test(col.width) ? col.width : `${minTrackPx(col.width)}px`));
    root.style.setProperty('--sc-min-w', least.length ? `calc(${least.join(' + ')})` : '0px');
  }

  function applyColumns() {
    visible = columns.filter((col) => !hiddenSet.has(col.id));
    applyTracks();
    closeActiveEditor();
    buildHead();
    closeAllDetails();
    rowEls.clear();
    body.replaceChildren();
    groupEls.clear();
    renderRows();
  }

  /** The smallest width a column may be dragged to. Its header does not count: the label crops, its title has it all. */
  const minWidthFor = (col) => Math.max(24, minTrackPx(col.minWidth));

  function setWidth(col, px) {
    widths.set(col.id, Math.max(1, Math.round(px)));
    applyTracks();
  }

  /** As wide as the widest cell of the column, at most the table. `fitting` lays the cells out at the width they need. */
  function fitWidth(col) {
    const cells = [...rowEls.values()].map((view) => view.cells.get(col.id)).filter(Boolean);
    const mainWidths = () => cells.map((cell) => cell.querySelector('.sc-cell-main')?.offsetWidth ?? 0);
    const now = mainWidths();
    const around = cells.map((cell, i) => cell.offsetWidth - now[i]);
    body.classList.add('fitting');
    const needed = mainWidths();
    body.classList.remove('fitting');
    const widest = needed.reduce((px, w, i) => Math.max(px, w + around[i] + 1), 0);
    setWidth(col, Math.max(minWidthFor(col), Math.min(widest, root.clientWidth)));
    saveSettings();
  }

  function startResize(e, th, col, grip) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startWidth = th.getBoundingClientRect().width;
    const min = minWidthFor(col);
    let pending = null;
    let frame = 0;
    const draw = () => {
      frame = 0;
      if (pending == null) return;
      widths.set(col.id, pending);
      applyTracks();
    };
    const move = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      pending = Math.max(Math.round(min), Math.round(startWidth + ev.clientX - startX));
      if (!frame) frame = requestAnimationFrame(draw);
    };
    const up = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      if (frame) cancelAnimationFrame(frame);
      if (pending != null) {
        widths.set(col.id, pending);
        applyTracks();
      }
      grip.classList.remove('active');
      grip.removeAttribute('aria-valuenow');
      document.body.classList.remove('resizing-col');
      try {
        grip.releasePointerCapture(e.pointerId);
      } catch {
        /* synthetic or already released */
      }
      if (pending != null) saveSettings();
      pending = null;
    };
    try {
      grip.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic pointer: pointermove still reaches the window */
    }
    grip.classList.add('active');
    grip.setAttribute('aria-valuenow', String(Math.round(startWidth)));
    document.body.classList.add('resizing-col');
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  function columnResizer(col, th) {
    const grip = h('span', {
      class: 'sc-tbl-resizer',
      role: 'separator',
      'aria-orientation': 'vertical',
      'aria-label': `${L.resizeColumn}: ${col.title || col.id}`,
      title: L.resize,
      tabIndex: 0,
    });
    grip.addEventListener('pointerdown', (e) => startResize(e, th, col, grip));
    grip.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
      fitWidth(col);
    });
    grip.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home') return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Home') {
        fitWidth(col);
        return;
      }
      const current = th.getBoundingClientRect().width;
      const step = e.shiftKey ? 24 : 8;
      setWidth(col, Math.max(minWidthFor(col), Math.round(current + (e.key === 'ArrowRight' ? step : -step))));
      saveSettings();
    });
    return grip;
  }

  function clearDropMarks() {
    for (const el of headRow.querySelectorAll('.sc-tbl-th.drop-before, .sc-tbl-th.drop-after')) {
      el.classList.remove('drop-before', 'drop-after');
    }
  }

  function endDrag() {
    dragCol = null;
    lastDragAt = performance.now();
    document.body.classList.remove('dragging-col');
    for (const el of headRow.querySelectorAll('.sc-tbl-th.dragging')) el.classList.remove('dragging');
    clearDropMarks();
  }

  function attachColumnDrag(label, col) {
    label.addEventListener('dragstart', (e) => {
      dragCol = col.id;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('application/x-studio-column', col.id);
      e.dataTransfer.setData('text/plain', col.title || col.id);
      label.closest('.sc-tbl-th')?.classList.add('dragging');
      document.body.classList.add('dragging-col');
    });
    label.addEventListener('dragend', endDrag);
  }

  function attachColumnDrop(th, col) {
    th.addEventListener('dragover', (e) => {
      if (!dragCol) return;
      if (dragCol === col.id) {
        clearDropMarks();
        return;
      }
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const rect = th.getBoundingClientRect();
      const after = e.clientX > rect.left + rect.width / 2;
      clearDropMarks();
      th.classList.add(after ? 'drop-after' : 'drop-before');
    });
    th.addEventListener('dragleave', (e) => {
      if (!th.contains(e.relatedTarget)) th.classList.remove('drop-before', 'drop-after');
    });
    th.addEventListener('drop', (e) => {
      if (!dragCol || dragCol === col.id) return;
      e.preventDefault();
      const after = th.classList.contains('drop-after');
      const from = dragCol;
      endDrag();
      moveColumn(from, col.id, after);
    });
  }

  function moveColumn(id, targetId, after) {
    const from = columns.findIndex((col) => col.id === id);
    if (from < 0 || colById.get(id)?.pinned) return;
    const [col] = columns.splice(from, 1);
    let at = columns.findIndex((entry) => entry.id === targetId);
    if (at < 0) {
      columns.splice(from, 0, col);
      return;
    }
    if (after) at++;
    columns.splice(at, 0, col);
    saveSettings();
    applyColumns();
  }

  function buildHead() {
    headRow.replaceChildren(
      ...visibleColumns().map((col) => {
        const title = col.title || (col.pinned ? L.actions : '');
        const th = h('div', { class: cx('sc-tbl-th', col.align === 'right' && 'right', col.pinned && 'sc-pinned'), role: 'columnheader', title });
        const label = h(
          'span',
          { class: 'sc-tbl-label', title, draggable: col.pinned ? 'false' : 'true' },
          col.title || (col.pinned ? L.actions : ''),
        );
        if (!col.pinned) attachColumnDrag(label, col);
        if (col.sortable) {
          const active = sortState?.column === col.id;
          th.setAttribute('aria-sort', active ? (sortState.dir > 0 ? 'ascending' : 'descending') : 'none');
          th.append(
            h(
              'button',
              { type: 'button', class: 'sc-tbl-sort', title: col.title ? `${col.title} · ${L.sort}` : L.sort, onclick: () => cycleSort(col) },
              label,
              active ? h('span', { class: 'sc-caret', 'aria-hidden': 'true' }, iconEl(sortState.dir > 0 ? 'arrowUp' : 'arrowDown', { size: 10 })) : null,
            ),
          );
        } else {
          th.append(label);
        }
        if (!col.pinned) {
          attachColumnDrop(th, col);
          th.append(columnResizer(col, th));
        }
        return th;
      }),
    );
  }

  function cycleSort(col) {
    if (!col.sortable || performance.now() - lastDragAt < 250) return;
    if (sortState?.column === col.id) {
      if (sortState.dir > 0) sortState = { column: col.id, dir: -1 };
      else sortState = null;
    } else {
      sortState = { column: col.id, dir: 1 };
    }
    saveSettings();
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
  root.prepend(menu);
  root.prepend(colsBtn); // before the table in DOM so the corner control comes first in tab order

  function toggleColumnMenu() {
    if (pickerDismissed(colsBtn)) return; // the same press light-dismissed the menu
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
              if (!e.target.checked && sortState?.column === col.id) sortState = null;
              saveSettings();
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
    placePicker(colsBtn, menu, { align: 'end' });
    menu.querySelector('input')?.focus({ preventScroll: true });
  }

  menu.addEventListener('toggle', (e) => {
    if (e.newState === 'closed') markPickerDismissed(colsBtn);
    colsBtn.setAttribute('aria-expanded', String(e.newState === 'open'));
    if (e.newState === 'closed' && menu.contains(document.activeElement)) colsBtn.focus({ preventScroll: true });
  });

  // ───────────────────────── rows ─────────────────────────

  /** Cheap: `expandable(row)` when provided, otherwise probe the (possibly expensive) content. */
  function hasExpand(col, row) {
    if (!col.expand) return false;
    if (col.expandable) return !!col.expandable(row);
    const content = col.expand(row);
    return content != null && content !== '';
  }

  let mostActions = -1;
  function actionsCell(row, cell) {
    const list = (cell?.(row) ?? []).filter(Boolean);
    const lines = list.filter((a) => a === '-').length;
    const px = (list.length - lines) * 23 + lines * 2; // which row needs the most; the size on touch is in --sc-act
    if (px > mostActions) {
      mostActions = px;
      root.style.setProperty('--sc-acts', `calc(${list.length - lines} * (var(--sc-act) + 1px) + ${lines * 2}px + 7px)`);
    }
    return h('div', { class: 'sc-row-actions' }, ...list.map((a) => {
      if (a === '-') return h('span', { class: 'sc-act-sep', 'aria-hidden': 'true' });
      const btn = Btn({
        class: cx('sc-act', a.danger && 'danger', a.active && 'active'),
        label: a.label,
        icon: a.label == null ? a.icon : null,
        title: a.title,
        size: 'xs',
        disabled: a.disabled,
        confirm: a.confirm,
        onClick: (e) => {
          e?.stopPropagation();
          a.onClick?.(e);
        },
      });
      if (a.data) Object.assign(btn.dataset, a.data);
      if (a.attrs) for (const [name, value] of Object.entries(a.attrs)) btn.setAttribute(name, value);
      return btn;
    }));
  }

  /** A row's context menu: `rowMenu(row)`, else its action buttons as items (a separator stays a separator). */
  function menuOf(row) {
    if (rowMenu) return rowMenu(row) ?? [];
    if (!actionsDef?.cell) return [];
    return (actionsDef.cell(row) ?? [])
      .filter(Boolean)
      .map((a) => (a === '-' ? '-' : { icon: a.icon, label: a.label ?? a.title ?? '', title: a.title, disabled: a.disabled, confirm: a.confirm, active: a.active, onClick: () => a.onClick?.() }));
  }

  function buildRow(key) {
    const el = h('div', { class: 'sc-tbl-row', role: 'row' });
    const view = { key, el, cells: new Map(), versions: new Map(), rowVer: UNSET, attrs: new Set() };
    // Fields being edited keep the browser's own menu (copy, paste).
    if (rowMenu || actionsDef) contextMenu(el, (e) => (e.target.closest?.('input, textarea, [contenteditable="true"]') ? [] : menuOf(data.get(key))));
    if (onRowClick) {
      el.tabIndex = 0;
      el.addEventListener('click', (e) => {
        if (e.target.closest(IGNORE_CLICK)) return;
        onRowClick(data.get(key), e);
      });
      el.addEventListener('keydown', (e) => {
        if (e.target !== el || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        onRowClick(data.get(key), e);
      });
    }
    for (const col of visibleColumns()) {
      const cell = h('div', { class: 'sc-cell', role: 'cell', 'data-col': col.id });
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
      col.className,
      col.pinned && 'sc-pinned',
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
    const selected = !!rowSelected?.(row);
    const cls = cx('sc-tbl-row', onRowClick && 'selectable', selected && 'sel', rowClass?.(row));
    if (view.el.className !== cls) view.el.className = cls;
    if (rowSelected) {
      if (selected) view.el.setAttribute('aria-current', 'true');
      else view.el.removeAttribute('aria-current');
    }
    if (rowAttrs) {
      const attrs = new Set();
      for (const [name, value] of Object.entries(rowAttrs(row) ?? {})) {
        if (value == null) continue;
        const text = String(value);
        if (view.el.getAttribute(name) !== text) view.el.setAttribute(name, text);
        attrs.add(name);
      }
      for (const name of view.attrs) if (!attrs.has(name)) view.el.removeAttribute(name);
      view.attrs = attrs;
    }
    // The row-level version is checked once; when it did not change, columns without their own
    // `version` cannot have changed either, so the whole per-column walk is skipped.
    const rv = rowVersion ? rowVersion(row) : row; // no version: the row object itself
    const rowUnchanged = view.rowVer === rv;
    if (!rowUnchanged) view.rowVer = rv;
    let refreshDetail = false;
    const open = expanded.get(key);
    if (open) {
      const col = colById.get(open.colId);
      const version = col ? (col.version ? col.version(row) : rv) : row;
      refreshDetail = view.versions.get(open.colId) !== version;
    }
    for (const col of visibleColumns()) {
      if (rowUnchanged && !col.version) continue;
      const cell = view.cells.get(col.id);
      if (!cell) continue;
      const version = col.version ? col.version(row) : rv;
      if (view.versions.get(col.id) === version) continue;
      if (editing?.key === key && editing.colId === col.id) continue; // never pull the input out from under the user
      view.versions.set(col.id, version);
      renderCell(cell, col, row, key);
    }
    if (refreshDetail) updateDetail(row, key);
  }

  // ───────────────────────── sorting ─────────────────────────

  const sortMemo = () => (sortState ? `${sortState.column}|${sortState.dir}` : '');
  const sortCol = () => (sortState ? colById.get(sortState.column) ?? null : null);
  const tokenOf = (col, key) => (col.sortValue ?? col.value)?.(data.get(key));

  /** The keys in display order: a cached sorted list when one is valid, `order` when unsorted. */
  function ensureSorted() {
    if (!sortState) {
      sortCache = null;
      return order;
    }
    const col = sortCol();
    if (!col) return order; // a sortable column without a value function: insertion order
    const memo = sortMemo();
    if (sortCache?.memo === memo) return sortCache.keys;
    const tokens = new Map();
    const keys = order.slice();
    const dir = sortState.dir;
    for (const key of keys) tokens.set(key, tokenOf(col, key));
    keys.sort((a, b) => {
      const c = compareValues(tokens.get(a), tokens.get(b));
      return c ? c * dir : (seqOf.get(a) ?? 0) - (seqOf.get(b) ?? 0);
    });
    sortCache = { memo, tokens, keys };
    return keys;
  }

  /** Merge a batch of new keys into the cached sorted list (the existing list stays sorted). */
  function mergeSorted(col, added) {
    const { tokens, keys } = sortCache;
    const dir = sortState.dir;
    for (const key of added) tokens.set(key, tokenOf(col, key));
    const seq = seqOf;
    const batch = added.slice().sort((a, b) => {
      const c = compareValues(tokens.get(a), tokens.get(b));
      return c ? c * dir : (seq.get(a) ?? 0) - (seq.get(b) ?? 0);
    });
    const merged = new Array(keys.length + batch.length);
    let o = 0;
    let i = 0;
    for (const key of keys) {
      while (i < batch.length) {
        const next = batch[i];
        const c = compareValues(tokens.get(next), tokens.get(key)) * dir;
        if (c < 0 || (c === 0 && (seq.get(next) ?? 0) <= (seq.get(key) ?? 0))) merged[o++] = batch[i++];
        else break;
      }
      merged[o++] = key;
    }
    while (i < batch.length) merged[o++] = batch[i++];
    sortCache.keys = merged;
  }

  function displayKeys() {
    const keys = ensureSorted();
    if (!group) return keys.map((key) => ({ type: 'row', key }));

    // Buckets remember their first appearance in `order` (the stable tie-break for headings with no
    // rank); keys are appended in sorted order, so every bucket is already sorted.
    const buckets = new Map();
    if (keys !== order) {
      for (const key of order) {
        const label = groupOf.get(key) ?? '';
        if (!buckets.has(label)) buckets.set(label, []);
      }
    }
    for (const key of keys) {
      const label = groupOf.get(key) ?? '';
      let list = buckets.get(label);
      if (!list) buckets.set(label, (list = []));
      list.push(key);
    }
    const items = [];
    for (const [label, list] of [...buckets].sort(([a], [b]) => (groupRank.get(a) ?? 0) - (groupRank.get(b) ?? 0))) {
      if (label) items.push({ type: 'group', label });
      for (const key of list) items.push({ type: 'row', key });
    }
    return items;
  }

  function renderRows() {
    const items = displayKeys();
    const seenRows = new Set();
    const seenGroups = new Set();
    const desired = [];
    let created = false;

    for (const item of items) {
      if (item.type === 'group') {
        let el = groupEls.get(item.label);
        if (!el) {
          el = h('div', { class: 'sc-tbl-group', role: 'row' }, h('div', { class: 'sc-tbl-group-cell', role: 'cell' }, item.label));
          groupEls.set(item.label, el);
          created = true;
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
        created = true;
      }
      updateRowView(view, data.get(item.key), item.key);
      desired.push(view.el);
      const open = expanded.get(item.key);
      if (open) desired.push(open.el);
    }

    if (!items.length) {
      emptyEl ??= h('div', { class: 'sc-tbl-empty', role: 'row' }, h('div', { class: 'sc-tbl-empty-cell', role: 'cell' }, empty || L.empty));
      desired.push(emptyEl);
    }

    // A pure reorder that moves most rows is one replaceChildren instead of n pairwise moves — but
    // never while the operator has focus or a selection inside the table (that state must survive).
    const n = desired.length;
    if (!created && n > BULK_REORDER_MIN && body.children.length === n) {
      let mismatch = 0;
      for (let i = 0; i < n; i++) if (body.children[i] !== desired[i]) mismatch++;
      if (mismatch > BULK_REORDER_MIN && mismatch * 4 > n && !editing && !holdsBodyState()) {
        body.replaceChildren(...desired);
        removeStale();
        return;
      }
    }

    // A trimmed oldest row sits in front of the desired list: drop leading strays first, so the
    // rows that stay don't shift (an append with `limit` would otherwise move every row).
    const firstChild = body.firstElementChild;
    if (firstChild && firstChild !== desired[0] && !desired.includes(firstChild)) {
      const desiredSet = new Set(desired);
      for (let first = body.firstElementChild; first && !desiredSet.has(first); first = body.firstElementChild) first.remove();
    }

    let i = 0;
    while (i < desired.length) {
      if (body.children[i] === desired[i]) {
        i++;
        continue;
      }
      // New rows/groups are detached: insert a whole run in one DOM operation instead of one
      // insertBefore per row. Moving existing rows goes one by one (or with moveBefore, which
      // keeps focus); that is what keeps an open editor in place on a reorder.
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
      place(desired[i], body.children[i] ?? null);
      i++;
    }
    while (body.children.length > desired.length) body.lastElementChild.remove();

    removeStale();

    function removeStale() {
      for (const key of rowEls.keys()) {
        if (seenRows.has(key)) continue;
        rowEls.delete(key);
        closeDetail(key);
        if (editing?.key === key) closeActiveEditor();
      }
      for (const label of groupEls.keys()) {
        if (seenGroups.has(label)) continue;
        groupEls.delete(label);
      }
    }
  }

  /** True when focus or a text selection lives inside the rows (a bulk replace would drop it). */
  function holdsBodyState() {
    const active = document.activeElement;
    if (active && body.contains(active)) return true;
    const selection = typeof document.getSelection === 'function' ? document.getSelection() : null;
    return !!selection && !selection.isCollapsed && body.contains(selection.anchorNode);
  }

  /** Move one existing row (or insert a new one); moveBefore keeps focus and selection in the row. */
  function place(node, before) {
    if (node.parentNode === body && typeof body.moveBefore === 'function') body.moveBefore(node, before);
    else body.insertBefore(node, before);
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

  /** Discard any open editor (the rows are being rebuilt or the edited row is gone). */
  function closeActiveEditor() {
    const state = popoverEdit;
    popoverEdit = null;
    editing = null;
    if (state && editPop.matches(':popover-open')) editPop.hidePopover();
  }

  function finishPopover(state, commit) {
    const done = () => refreshCell(state.key, state.colId);
    if (commit && state.changed()) {
      Promise.resolve()
        .then(() => state.onCommit?.(state.draft))
        .catch(() => {}) // the owner toasts its own write failure; the cell must stay usable
        .finally(done);
    } else done();
  }

  /** Close the popover from its own buttons: the toggle handler must not finish it a second time. */
  function finishPopoverNow(commit) {
    const state = popoverEdit;
    if (!state) return;
    popoverEdit = null;
    if (editing === state) editing = null;
    if (editPop.matches(':popover-open')) editPop.hidePopover();
    finishPopover(state, commit);
  }

  function beginPopoverEdit(key, colId, col, ed, schema, cell) {
    const hasProps = !!schema?.properties && Object.keys(schema.properties).length > 0;
    const recordish = schema?.type === 'array' || !!schema?.items || (hasProps && (schema.type === 'object' || !schema.type));
    const state = {
      key,
      colId,
      draft: ed.value,
      initial: ed.value,
      onCommit: ed.onCommit,
      cancelOnClose: false,
      changed: () => !sameValue(state.draft, state.initial),
    };
    let body;
    if (recordish) {
      const form = recordForm(schema, ed.value, {
        root: ed.root ?? schema,
        t: ed.t ?? null,
        widgets: ed.widgets,
        filePicker: ed.filePicker,
        browseTitle: ed.browseTitle,
        idPrefix: `sc-tbl-${instanceId}-${++editorSeq}`,
        onChange: (segments, next) => (state.draft = applyAtPath(state.draft, segments, next)),
      });
      body = form.el;
    } else {
      const control = schemaEditor(colId, schema, ed.value, {
        onChange: (_key, next) => (state.draft = next),
        t: ed.t ?? null,
        filePicker: ed.filePicker,
        browseTitle: ed.browseTitle,
        placeholder: ed.placeholder,
        idPrefix: `sc-tbl-${instanceId}-${++editorSeq}`,
        slider: false, // a cell editor types its value; a drag bar would hide the input it focuses
        segmentedEnums: false,
      });
      body = h('div', { class: 'sc-tbl-edit-field' }, control.el);
    }
    editPop.replaceChildren(
      h('div', { class: 'sc-tbl-edit-head' }, col.title || col.id),
      h('div', { class: 'sc-tbl-edit-body' }, body),
      h(
        'div',
        { class: 'sc-tbl-edit-actions' },
        h('button', { type: 'button', class: 'sc-btn sc-btn-sm', onclick: () => finishPopoverNow(false) }, L.cancel),
        h('button', { type: 'button', class: 'sc-btn sc-btn-primary sc-btn-sm', onclick: () => finishPopoverNow(true) }, L.save),
      ),
    );
    popoverEdit = state;
    editing = state;
    editPop.setAttribute('role', 'dialog');
    editPop.setAttribute('aria-label', col.title || col.id);
    try {
      editPop.showPopover({ source: cell });
    } catch {
      /* no Popover API: the editor is still fixed near the cell */
    }
    placePicker(cell, editPop, { align: 'start' });
    queueMicrotask(() => {
      if (popoverEdit !== state) return;
      const first = body.querySelector('input, select, textarea, button');
      if (!recordish) first?.setAttribute('aria-label', col.title || col.id);
      first?.focus({ preventScroll: true });
    });
  }

  function beginSchemaEdit(key, colId, col, ed, host, schema, cell) {
    const kind = fieldKind(schema);
    const hasProps = !!schema?.properties && Object.keys(schema.properties).length > 0;
    const recordish = schema?.type === 'array' || !!schema?.items || (hasProps && (schema.type === 'object' || !schema.type));
    if (recordish || kind === 'textarea' || kind === 'file' || kind === 'filelist' || kind === 'json') {
      beginPopoverEdit(key, colId, col, ed, schema, cell);
      return;
    }

    const state = {
      key,
      colId,
      draft: ed.value,
      initial: ed.value,
      onCommit: ed.onCommit,
      changed: () => !sameValue(state.draft, state.initial),
    };
    editing = state;
    let settled = false;
    const settle = (commit) => {
      if (settled) return;
      settled = true;
      if (editing === state) editing = null;
      const done = () => refreshCell(key, colId);
      if (commit && state.changed()) {
        Promise.resolve()
          .then(() => state.onCommit?.(state.draft))
          .catch(() => {})
          .finally(done);
      } else done();
    };
    const control = schemaEditor(colId, schema, ed.value, {
      onChange: (_key, next) => {
        state.draft = next;
        if (kind === 'select' || kind === 'checkbox') settle(true);
      },
      t: ed.t ?? null,
      filePicker: ed.filePicker,
      browseTitle: ed.browseTitle,
      placeholder: ed.placeholder,
      idPrefix: `sc-tbl-${instanceId}-${++editorSeq}`,
      slider: false,
      segmentedEnums: false,
    });
    host.replaceChildren(control.el);
    const first = control.el.matches('input, select, textarea, button') ? control.el : control.el.querySelector('input, select, textarea, button');
    first?.setAttribute('aria-label', col.title || col.id);
    first?.focus({ preventScroll: true });
    host.addEventListener(
      'keydown',
      (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          settle(true);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          settle(false);
        }
      },
      { capture: true },
    );
    host.addEventListener('focusout', (e) => {
      if (host.contains(e.relatedTarget)) return;
      queueMicrotask(() => {
        if (!settled && !host.contains(document.activeElement)) settle(true);
      });
    });
  }

  function beginLegacyEdit(key, colId, ed, host) {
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

  function beginEdit(key, colId) {
    if (editing) return;
    const row = data.get(key);
    const col = colById.get(colId);
    const ed = col?.edit?.(row);
    const cell = rowEls.get(key)?.cells.get(colId);
    const host = cell?.querySelector('.sc-cell-main');
    if (!ed || !host || ed.editable === false) return;
    if (ed.open) return ed.open(cell);
    const schema = ed.schema && typeof ed.schema === 'object' ? deref(ed.schema, ed.root ?? ed.schema) : null;
    if (schema ? isReadOnly(schema) : ed.readOnly) return;
    if (expanded.get(key)) closeDetail(key); // a double-click also emits the first click (expand)
    if (schema) beginSchemaEdit(key, colId, col, ed, host, schema, cell);
    else beginLegacyEdit(key, colId, ed, host);
  }

  function refreshCell(key, colId) {
    const view = rowEls.get(key);
    const row = data.get(key);
    if (!view || !row) return;
    view.versions.delete(colId);
    view.rowVer = UNSET; // force the version comparison for this cell even with a stable row version
    updateRowView(view, row, key);
  }

  // ───────────────────────── public API ─────────────────────────

  function setRows(nextRows) {
    const list = Array.isArray(nextRows) ? nextRows : [];
    const prevOrder = order;
    const nextOrder = [];
    data.clear();
    groupRank.clear();
    groupOf.clear();
    const source = limit === Infinity ? list : list.slice(0, limit);
    for (const row of source) {
      const key = String(rowKey(row, data.size));
      const fresh = !data.has(key);
      data.set(key, row);
      if (fresh) nextOrder.push(key);
      if (group) {
        const label = group(row) ?? '';
        groupOf.set(key, label);
        if (!groupRank.has(label)) groupRank.set(label, groupRank.size);
      }
    }
    order = nextOrder;

    // Rebuild the stable tie-break sequence for the new insertion order.
    seqOf.clear();
    for (let i = 0; i < order.length; i++) seqOf.set(order[i], i);
    seqLow = 0;
    seqHigh = order.length;

    // The cached sorted list survives a refresh that kept the key order and the sort values
    // (a live table rewriting the same records every tick should not re-sort them).
    if (!sortState) sortCache = null;
    else if (!sortCache || sortCache.memo !== sortMemo()) sortCache = null;
    else {
      const sameOrder = prevOrder.length === order.length && order.every((key, i) => prevOrder[i] === key);
      const col = sortCol();
      if (!sameOrder || !col) sortCache = null;
      else {
        for (const key of order) {
          if (sortCache.tokens.get(key) !== tokenOf(col, key)) {
            sortCache = null;
            break;
          }
        }
      }
    }
    renderRows();
  }

  function addRows(nextRows, { at = 'end' } = {}) {
    const list = Array.isArray(nextRows) ? nextRows : [nextRows];
    const start = at === 'start';
    const added = [];
    const updated = [];
    let index = order.length; // rowKey's index, as if the keys were already in `order`
    for (const row of list) {
      const key = String(rowKey(row, index));
      if (data.has(key)) updated.push(key);
      else {
        added.push(key);
        index++;
      }
      data.set(key, row);
      if (group) {
        const label = group(row) ?? '';
        groupOf.set(key, label);
        if (!groupRank.has(label)) groupRank.set(label, groupRank.size);
      }
    }
    if (added.length) {
      // One concat/reverse instead of one O(n) unshift per row.
      order = start ? added.slice().reverse().concat(order) : order.concat(added);
      if (start) {
        seqLow -= added.length;
        let seq = seqLow;
        for (let i = added.length - 1; i >= 0; i--) seqOf.set(added[i], seq++);
      } else {
        for (const key of added) seqOf.set(key, seqHigh++);
      }
    }
    let removed = null;
    while (order.length > limit) {
      const key = start ? order.pop() : order.shift();
      data.delete(key);
      seqOf.delete(key);
      groupOf.delete(key);
      (removed ??= []).push(key);
    }

    // Keep the sorted list valid: the existing order only changes if a sort value of an updated
    // row changed; new rows and trimmed ones are merged in / pruned without a full re-sort.
    if (!sortState) sortCache = null;
    else if (sortCache) {
      const col = sortCol();
      if (!col || sortCache.memo !== sortMemo()) sortCache = null;
      else {
        let dirty = false;
        for (const key of updated) {
          if (data.has(key) && sortCache.tokens.get(key) !== tokenOf(col, key)) {
            dirty = true;
            break;
          }
        }
        if (dirty) sortCache = null;
        else {
          if (removed) {
            const keep = (key) => data.has(key);
            sortCache.keys = sortCache.keys.filter(keep);
            for (const key of removed) sortCache.tokens.delete(key);
          }
          const fresh = added.filter((key) => data.has(key));
          if (fresh.length) mergeSorted(col, fresh);
        }
      }
    }
    renderRows();
  }

  function clear() {
    data.clear();
    order = [];
    groupRank.clear();
    groupOf.clear();
    seqOf.clear();
    seqLow = 0;
    seqHigh = 0;
    sortCache = null;
    closeActiveEditor();
    closeAllDetails();
    renderRows();
  }

  function refresh() {
    // Rows may have been mutated in place: drop the sorted list and the cached group labels too.
    sortCache = null;
    for (const view of rowEls.values()) {
      view.versions.clear();
      view.rowVer = UNSET;
    }
    if (group) {
      groupOf.clear();
      for (const [key, row] of data) groupOf.set(key, group(row) ?? '');
    }
    renderRows();
  }

  applyColumns();
  setRows(initialRows);

  return {
    el: root,
    setRows,
    addRows,
    clear,
    refresh,
    expandAll,
    collapseAll,
    get count() {
      return data.size;
    },
  };
}
