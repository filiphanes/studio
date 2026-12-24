/**
 * Tree: all the state of the show as one outline: domains, the chunks of their keys, and the fields inside each value. A
 * domain is read when it is first unfolded (all of them while a filter is typed), and what is unfolded follows the show.
 *
 * A value picked here is the layout's selection (`shell.value`: its key, and the path of a field inside it), so the
 * Inspector edits it: as a form, or as raw JSON or bytes. What is unfolded belongs to this station, not to the layout.
 */
export const icon = 'kv'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'system';
import { CORE_DOMAINS } from '@studio/keyexpr';
import { formatLink, parseLink } from '@studio/link';
import { useStyle } from '../common.js';
import { bytesText } from '../lib/bytes.js';
import { idsAbove, KeyTree, previewOf, rowId, treeRows } from '../lib/tree.js';

const KIND = 'shell.value';

export function mount(el, ctx) {
  useStyle(ctx);
  const { h, iconEl, contextMenu, copyText, throttle } = ctx.ui;
  const t = ctx.t;
  const tree = new KeyTree();
  const read = new Set(); // domains whose keys are here
  const followed = new Set();
  const open = new Set(); // ids of the unfolded rows
  const shown = new Map(); // id → { el, row, parts }
  const entries = new WeakMap(); // a row's element → the same entry
  let rows = [];
  let filter = ctx.state.get().filter ?? '';
  let active = null; // the id of the row that Tab reaches and the arrows move from
  let reveal = null; // the id of a row to bring into view once it is there

  const body = h('div', { class: 'sc-scroll shell-tree', role: 'tree', 'aria-label': t('panels.tree') });
  el.append(h('div', { class: 'sc-view' }, body));

  // ── what there is ──
  const follow = (domain) => {
    if (followed.has(domain)) return;
    followed.add(domain);
    const off = ctx.kv.watch(`${domain}/**`, (key, value) => {
      if (value === undefined) tree.remove(key);
      else tree.add(key);
      render();
    });
    off.ready.then(() => {
      read.add(domain);
      render();
    });
  };
  const followAll = () => [...tree.root.children.keys()].forEach(follow);
  const addDomain = (domain) => {
    tree.addDomain(domain);
    if (filter || open.has(domain)) follow(domain);
  };

  // ── rows ──
  const isSelected = (row, item) => row.held && item.address === row.key && rowId(row.key, item.path ?? []) === row.id;

  function rowEl(id) {
    const fold = h('span', { class: 'tree-fold', 'aria-hidden': 'true' }, iconEl('chevronRight', { size: 10 }));
    const label = h('span', { class: 'tree-name' });
    const value = h('span', { class: 'tree-value' });
    const node = h('div', { class: 'tree-row mono', role: 'treeitem' }, fold, label, value);
    const entry = { el: node, row: null, parts: { fold, label, value } };
    node.addEventListener('click', (e) => {
      setActive(id);
      if (fold.contains(e.target)) toggle(entry.row);
      else act(entry.row);
    });
    node.addEventListener('dblclick', (e) => entry.row.held && !fold.contains(e.target) && toggle(entry.row));
    contextMenu(node, () => menuOf(entry.row));
    shown.set(id, entry);
    entries.set(node, entry);
    return entry;
  }

  function paint({ el: node, parts }, row, item) {
    node.style.setProperty('--depth', row.depth);
    node.title = formatLink(row.key, row.path.join('.'));
    node.classList.toggle('is-field', row.path.length > 0);
    node.classList.toggle('is-sel', isSelected(row, item));
    node.setAttribute('aria-selected', String(isSelected(row, item)));
    node.setAttribute('aria-level', row.depth + 1);
    node.setAttribute('aria-posinset', row.pos);
    node.setAttribute('aria-setsize', row.size);
    paintFold(node, row);
    node.tabIndex = row.id === active ? 0 : -1;
    if (parts.label.textContent !== row.label) parts.label.textContent = row.label;
    const text = row.held && !row.open ? previewOf(row.value) : ''; // unfolded, its fields say it
    if (parts.value.textContent !== text) parts.value.textContent = text;
  }

  function paintFold(node, row) {
    const now = row.foldable ? String(row.open) : null;
    if (node.getAttribute('aria-expanded') === now) return;
    if (now) node.setAttribute('aria-expanded', now);
    else node.removeAttribute('aria-expanded');
  }
  // On a row `aria-expanded` is its fold; openMenu writes it for the row's menu.
  const folds = new MutationObserver((changes) => {
    for (const { target } of changes) {
      const row = entries.get(target)?.row;
      if (row) paintFold(target, row);
    }
  });

  function paintRows() {
    rows = treeRows(tree, { valueOf: (key) => ctx.kv.get(key), isOpen: (id) => open.has(id), isRead: (domain) => read.has(domain), filter });
    const ids = new Set(rows.map((r) => r.id));
    if (!ids.has(active)) active = rows[0]?.id ?? null;
    for (const [id, entry] of shown) {
      if (ids.has(id)) continue;
      entry.el.remove();
      shown.delete(id);
    }
    const item = ctx.selection.get();
    let at = body.firstChild;
    for (const row of rows) {
      const entry = shown.get(row.id) ?? rowEl(row.id);
      entry.row = row;
      paint(entry, row, item);
      if (entry.el === at) at = at.nextSibling;
      else body.insertBefore(entry.el, at);
    }
    if (reveal && ids.has(reveal)) {
      shown.get(reveal).el.scrollIntoView({ block: 'nearest' });
      reveal = null;
    }
  }
  const render = throttle(paintRows, 100);
  folds.observe(body, { subtree: true, attributeFilter: ['aria-expanded'] });
  ctx.addDisposer(() => folds.disconnect());

  // ── what the operator does ──
  function setActive(id, focus = false) {
    const before = shown.get(active);
    if (before) before.el.tabIndex = -1;
    active = id;
    const now = shown.get(id);
    if (!now) return;
    now.el.tabIndex = 0;
    if (focus) now.el.focus();
  }

  function toggle(row) {
    if (!row.foldable) return;
    if (open.has(row.id)) open.delete(row.id);
    else {
      open.add(row.id);
      if (!row.path.length && !row.key.includes('/')) follow(row.key);
    }
    paintRows();
  }

  /** A value is picked; what only leads to values unfolds. */
  function act(row) {
    if (!row.held) return toggle(row);
    ctx.selection.set({ kind: KIND, id: row.id, address: row.key, path: row.path });
  }

  const copy = async (text) => {
    const ok = await copyText(text);
    ctx.toast?.(t(ok ? 'table.copied' : 'table.copyFailed'), ok ? 'ok' : 'error', 1500);
  };
  const remove = async (key) => {
    try {
      await ctx.kv.delete(key);
      if (ctx.selection.get().kind === KIND && ctx.selection.get().address === key) ctx.selection.clear(KIND);
    } catch (err) {
      ctx.toast?.(err.message, 'error');
    }
  };
  function menuOf(row) {
    const link = formatLink(row.key, row.path.join('.'));
    return [
      { icon: 'copy', label: t('tree.copyKey'), title: row.key, onClick: () => copy(row.key) },
      ...(row.path.length && parseLink(link) ? [{ icon: 'link', label: t('tree.copyLink'), title: link, onClick: () => copy(link) }] : []),
      ...(row.held ? [{ icon: 'copy', label: t('tree.copyValue'), onClick: () => copy(row.value instanceof Uint8Array ? bytesText(row.value) : JSON.stringify(row.value, null, 2)) }] : []),
      ...(row.held && !row.path.length ? ['-', { icon: 'trash', label: t('tree.delete'), title: row.key, danger: true, hold: true, onClick: () => remove(row.key) }] : []),
    ];
  }

  body.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.altKey || e.metaKey || !e.target.classList.contains('tree-row')) return;
    const i = rows.findIndex((r) => r.id === active);
    const row = rows[i];
    if (!row) return;
    const go = (j) => rows[j] && setActive(rows[j].id, true);
    if (e.key === 'ArrowDown') go(i + 1);
    else if (e.key === 'ArrowUp') go(i - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(rows.length - 1);
    else if (e.key === 'ArrowRight') {
      if (row.foldable && !row.open) toggle(row);
      else if (row.open) go(i + 1);
    } else if (e.key === 'ArrowLeft') {
      if (row.open && open.has(row.id)) toggle(row);
      else go(rows.findLastIndex((r, j) => j < i && r.depth < row.depth));
    } else if (e.key === 'Enter' || e.key === ' ') act(row);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });

  ctx.header.addInput({
    value: filter,
    placeholder: t('tree.filter'),
    title: t('tree.filter'),
    mono: true,
    onInput: (v) => {
      filter = v.trim();
      ctx.state.set({ filter });
      if (filter) followAll();
      render();
    },
  });
  ctx.header.addButton({
    icon: 'collapse',
    title: t('tree.foldAll'),
    onClick: () => {
      open.clear();
      paintRows();
    },
  });

  // A reload of the page finds the picked value again.
  const picked = ctx.selection.get();
  if (picked.kind === KIND) {
    for (const id of idsAbove(picked.address, picked.path)) open.add(id);
    active = reveal = rowId(picked.address, picked.path);
  }
  for (const domain of CORE_DOMAINS) addDomain(domain);
  ctx.kv.watch('ext/*/*', (key, value) => {
    if (value === undefined) return;
    addDomain(key.split('/')[1]);
    render();
  });
  ctx.selection.on(() => render());
  paintRows();
}
