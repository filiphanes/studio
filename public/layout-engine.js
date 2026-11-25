/**
 * Recursive layout engine: one JSON tree, two presentation modes.
 *
 *   split: { type:'split', id, direction:'horizontal'|'vertical', ratio, a, b }
 *   pane:  { type:'pane',  id, tabs:[{ id, panel, state? }], activePanel:<tab id> }
 *
 * 'tiles' mode: compact header with a panel-type dropdown, plugin toolbar slot,
 *   split / maximize / close. Stacked tabs can be cycled.
 * 'tabs' mode: a tab strip per pane. Tabs drag between panes or onto a pane
 *   edge to dock into a new split.
 *
 * The DOM is persistent and reconciled in place: one element per split/pane node, keyed by node id.
 * A render touches only what changed — changing a panel in one pane rebuilds that pane's chrome and
 * swaps its host, and no other panel is rebuilt, moved or re-connected (no iframe reloads, no resize
 * churn, no focus loss). Hosts live in their pane's body and move only on structural edits, with
 * `moveBefore` where the engine has it; panels behind an inactive tab stay in the DOM (hidden, never
 * destroyed), so reactive bindings (VanJS) inside panels keep working. Maximize (solo) is CSS on the
 * tree as it stands, never a re-parent. Every mount runs inside an error boundary.
 */
import van from 'vanjs-core';
import { t } from '@studio/i18n';
import { cx, holdable, iconEl } from '@studio/ui-kit';
import { markUsed } from '@studio/commands';
import * as commands from '@studio/commands';

const { div, button, select, option, span, pre, details, summary, input } = van.tags;
const uid = (prefix) => `${prefix}${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 7)}`;
const clampRatio = (r) => (Number.isFinite(r) ? Math.min(0.95, Math.max(0.05, r)) : 0.5);

let activeMenu = null;
let lastDismiss = { anchor: null, at: 0 };
const hasFocusgroup = typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype;

export function closeMenu() {
  activeMenu?.menu.hidePopover();
}

/**
 * Popup menu anchored to its trigger: a native popover="auto" (top layer, light dismiss, Esc),
 * placed with CSS anchor positioning (script fallback without it), arrow-key navigation via
 * focusgroup (script fallback without it). Keyboard opens focus the first item; closing returns
 * focus to the trigger.
 * items: { label, icon?, title?, active?, disabled?, onClick } | { group } | { row: [{ icon, title, onClick, active?, danger? }] } | '-'.
 */
export function openMenu(anchor, items, { fromKeyboard = false } = {}) {
  // Clicking the trigger of an open menu: light dismiss already closed it on pointerdown, so don't reopen.
  if (lastDismiss.anchor === anchor && performance.now() - lastDismiss.at < 400) return;
  closeMenu();
  const run = (fn) => () => {
    menu.hidePopover();
    fn?.();
  };
  const list = items.length ? items : [{ label: '—', disabled: true }];
  const group = div(
    { focusgroup: 'menu nomemory', 'aria-label': anchor.getAttribute('aria-label') || anchor.textContent.trim() },
    list.map((it) =>
      it === '-'
        ? van.tags.hr({ class: 'picker-sep' })
        : it.row
          ? div(
              { class: 'picker-row', role: 'group' },
              it.row.map((b) =>
                button({ type: 'button', class: cx('picker-act', b.active && 'active', b.danger && 'danger'), title: b.title ?? '', 'aria-label': b.title ?? '', onclick: run(b.onClick) }, iconEl(b.icon, { size: 14 })),
              ),
            )
          : it.group
            ? div({ class: 'picker-group', 'aria-hidden': 'true' }, it.group)
            : button(
                { type: 'button', class: cx('picker-item', it.active && 'active'), title: it.title ?? '', disabled: !!it.disabled, onclick: run(it.onClick) },
                span({ class: 'picker-ico', 'aria-hidden': 'true' }, iconEl(it.icon, { size: 14 })),
                it.label,
              ),
    ),
  );
  const menu = div({ class: 'picker', popover: 'auto' }, group);
  const items_ = () => [...group.querySelectorAll('button:not(:disabled)')];
  if (!hasFocusgroup) {
    group.setAttribute('role', 'menu');
    group.querySelectorAll('button:not([role])').forEach((b) => b.setAttribute('role', 'menuitem'));
  }
  group.addEventListener(
    'keydown',
    (e) => {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key) || (hasFocusgroup && !['Home', 'End'].includes(e.key))) return;
      const all = items_();
      const i = all.indexOf(document.activeElement);
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? all.length - 1 : (Math.max(i, 0) + (e.key === 'ArrowUp' ? -1 : 1) + all.length) % all.length;
      e.preventDefault();
      all[next]?.focus({ preventScroll: true });
    },
    true,
  );
  group.addEventListener('pointermove', (e) => {
    const b = e.target.closest('button');
    if (b && !b.disabled && document.activeElement !== b) b.focus({ focusVisible: false, preventScroll: true });
  });
  menu.addEventListener('toggle', (e) => {
    anchor.setAttribute('aria-expanded', String(e.newState === 'open'));
    if (e.newState === 'open') {
      // Positioned in JS rather than with CSS anchor positioning (`position-area`): that stretches a
      // shrink-to-fit menu across its area in current engines, so a trigger near the right edge gets a
      // menu squeezed into the few pixels left, and one on the left gets a menu spanning the screen.
      const r = anchor.getBoundingClientRect();
      menu.style.left = `${Math.max(8, Math.min(r.left, innerWidth - menu.offsetWidth - 8))}px`;
      menu.style.top = `${r.bottom + 4 + menu.offsetHeight > innerHeight ? Math.max(8, r.top - 4 - menu.offsetHeight) : r.bottom + 4}px`;
      if (fromKeyboard) (group.querySelector('.picker-item.active:not(:disabled)') ?? items_()[0])?.focus();
      return;
    }
    if (activeMenu?.menu === menu) activeMenu = null;
    lastDismiss = { anchor, at: performance.now() };
    if (menu.contains(document.activeElement) || document.activeElement === document.body) anchor.focus({ focusVisible: fromKeyboard, preventScroll: true });
    setTimeout(() => menu.remove(), 200); // after the close transition
  });
  anchor.setAttribute('aria-haspopup', 'menu');
  anchor.after(menu); // right after its trigger: no implicit aria-details
  activeMenu = { menu };
  menu.showPopover({ source: anchor }); // `source` = implicit anchor for CSS anchor positioning
  return () => menu.hidePopover();
}

export function emptyPane(panel = 'shell/empty') {
  const tab = { id: uid('t'), panel };
  return { type: 'pane', id: uid('p'), tabs: [tab], activePanel: tab.id };
}

/** Validate/repair a tree. Accepts `{ type:'pane', activePanel:'<panel id>', tabs:[] }` and string tabs. */
export function normalizeTree(node, seen = new Set()) {
  const fresh = (id, prefix) => {
    const v = typeof id === 'string' && id && !seen.has(id) ? id : uid(prefix);
    seen.add(v);
    return v;
  };
  if (!node || typeof node !== 'object') return emptyPane();
  if (node.type === 'split') {
    return {
      type: 'split',
      id: fresh(node.id, 's'),
      direction: node.direction === 'vertical' ? 'vertical' : 'horizontal',
      ratio: clampRatio(node.ratio),
      a: normalizeTree(node.a, seen),
      b: normalizeTree(node.b, seen),
    };
  }
  let tabs = (Array.isArray(node.tabs) ? node.tabs : [])
    .map((t) => (typeof t === 'string' ? { panel: t } : t))
    .filter((t) => t && typeof t.panel === 'string')
    .map((t) => ({ ...t, id: fresh(t.id, 't') }));
  if (!tabs.length && typeof node.activePanel === 'string' && node.activePanel.includes('/')) {
    tabs = [{ id: fresh(null, 't'), panel: node.activePanel }];
  }
  if (!tabs.length) tabs = [{ id: fresh(null, 't'), panel: 'shell/empty' }];
  const active = tabs.find((t) => t.id === node.activePanel) ?? tabs.find((t) => t.panel === node.activePanel) ?? tabs[0];
  return { type: 'pane', id: fresh(node.id, 'p'), tabs, activePanel: active.id };
}

export class LayoutEngine {
  /**
   * @param {HTMLElement} root
   * @param {{ getPanelDef(id), getPanels(), loadPanelModule(def, {force}), extendContext?(ctx, def), onChange?(tree) }} opts
   */
  // Header fitting: when a pane header's items overflow, icon buttons drop their text label (tooltip keeps it).
  #fitPending = new Set();
  #fitObserver = new ResizeObserver((entries) => entries.forEach((e) => this.#fitSoon(e.target)));
  #fitSoon(slot) {
    if (!this.#fitPending.size)
      requestAnimationFrame(() => {
        for (const s of this.#fitPending) {
          if (!s.isConnected) continue;
          s.classList.remove('compact');
          if (s.scrollWidth > s.clientWidth + 1) s.classList.add('compact');
        }
        this.#fitPending.clear();
      });
    this.#fitPending.add(slot);
  }

  constructor(root, opts) {
    this.root = root;
    this.opts = opts;
    this.tree = emptyPane();
    this.mode = 'tiles';
    this.solo = null;
    this.hosts = new Map();
    this.dom = new Map(); // tree node id → persistent DOM meta { kind, el, … }
    this.hoverPane = null;
    this.focusPane = null;
    this.dragTab = null;
    window.addEventListener('keydown', this.#onKey);
    // Commands on the pane under the pointer (or the last clicked one). Keys are assigned in the Commands panel.
    const target = () => {
      const id = this.hoverPane ?? this.focusPane;
      return id && this.#find(id)?.node.type === 'pane' ? id : null;
    };
    const command = (id, titleKey, title, fn, keys = []) => {
      commands.define({ id: `shell.${id}`, title, titleKey, group: 'Shell', keys, scope: 'global' });
      commands.handle(`shell.${id}`, () => {
        const pane = target();
        if (pane) fn(pane);
      });
    };
    command('maximize', 'sc.maximize', 'Maximize / restore area', (id) => this.toggleSolo(id), ['ctrl+space']);
    command('splitH', 'sc.splitH', 'Split area side by side', (id) => this.splitPane(id, 'horizontal'));
    command('splitV', 'sc.splitV', 'Split area top and bottom', (id) => this.splitPane(id, 'vertical'));
    command('closePane', 'sc.closePane', 'Close area', (id) => this.closePane(id));
    command('nextTab', 'sc.nextTab', 'Next tab in area', (id) => this.cycleTab(id, 1));
    command('prevTab', 'sc.prevTab', 'Previous tab in area', (id) => this.cycleTab(id, -1));
  }

  // ───────────────────────── public API ─────────────────────────

  setTree(tree) {
    this.tree = normalizeTree(structuredClone(tree));
    if (this.solo && !this.#find(this.solo)) this.solo = null;
    this.render();
  }

  getTree() {
    return structuredClone(this.tree);
  }

  setMode(mode) {
    this.mode = mode === 'tabs' ? 'tabs' : 'tiles';
    this.render();
  }

  /** Registry changed: mount newly available panels, show "missing" cards, hot-reload bumped revisions. */
  refreshRegistry() {
    for (const host of this.hosts.values()) {
      const def = this.opts.getPanelDef(host.panelId);
      const stale = def && (def.rev ?? null) !== host.rev;
      if ((!def && host.status !== 'missing') || (def && host.status === 'missing') || stale) {
        this.#unmount(host);
        this.#mount(host);
      }
    }
    this.render();
  }

  /** Remount every panel (used after a language switch). Panel state lives in the tree/KV, so nothing is lost. */
  remountAll() {
    for (const meta of this.dom.values()) meta.sig = null; // the pane chrome carries translated strings
    for (const host of this.hosts.values()) {
      this.#unmount(host);
      this.#mount(host);
    }
    this.render();
  }

  reloadHost(tabId, { force = true } = {}) {
    const host = this.hosts.get(tabId);
    if (!host) return;
    this.#unmount(host);
    this.#mount(host, { force });
  }

  splitPane(paneId, direction) {
    const f = this.#find(paneId);
    if (!f || f.node.type !== 'pane') return;
    const active = f.node.tabs.find((t) => t.id === f.node.activePanel);
    this.solo = null;
    this.#replace(paneId, { type: 'split', id: uid('s'), direction, ratio: 0.5, a: f.node, b: emptyPane(active?.panel) });
    this.#commit();
  }

  closePane(paneId) {
    this.#removePane(paneId);
    if (this.solo === paneId) this.solo = null;
    this.#commit();
  }

  setPanel(paneId, tabId, panelId) {
    const tab = this.#find(paneId)?.node?.tabs?.find((t) => t.id === tabId);
    if (!tab || tab.panel === panelId) return;
    tab.panel = panelId;
    tab.state = {};
    this.#commit();
  }

  addTab(paneId, panelId, state) {
    const pane = this.#find(paneId)?.node;
    if (!pane) return;
    const tab = { id: uid('t'), panel: panelId, ...(state ? { state } : {}) };
    pane.tabs.push(tab);
    pane.activePanel = tab.id;
    this.#commit();
  }

  closeTab(paneId, tabId) {
    const pane = this.#find(paneId)?.node;
    const i = pane?.tabs.findIndex((t) => t.id === tabId) ?? -1;
    if (i < 0) return;
    pane.tabs.splice(i, 1);
    if (!pane.tabs.length) pane.tabs.push({ id: uid('t'), panel: 'shell/empty' });
    if (pane.activePanel === tabId) pane.activePanel = pane.tabs[Math.min(i, pane.tabs.length - 1)].id;
    this.#commit();
  }

  /** Activate the next (delta 1) or previous (-1) tab of a pane, wrapping around. */
  cycleTab(paneId, delta = 1) {
    const pane = this.#find(paneId)?.node;
    if (pane?.type !== 'pane' || pane.tabs.length < 2) return;
    const i = pane.tabs.findIndex((t) => t.id === pane.activePanel);
    this.activateTab(paneId, pane.tabs[(i + delta + pane.tabs.length) % pane.tabs.length].id);
  }

  activateTab(paneId, tabId) {
    const pane = this.#find(paneId)?.node;
    if (!pane || pane.activePanel === tabId) return;
    pane.activePanel = tabId;
    this.#commit();
  }

  /**
   * Bring a panel to the front: activate its tab if it is in the layout, else add it to the
   * focused pane. `state` is merged into the tab's state (the panel is remounted to pick it up).
   */
  reveal(panelId, { state } = {}) {
    let found = null;
    this.#walk(this.tree, (n) => {
      const tab = !found && n.type === 'pane' && n.tabs.find((t) => t.panel === panelId);
      if (tab) found = { pane: n, tab };
    });
    if (found) {
      if (this.solo && this.solo !== found.pane.id) this.solo = null;
      found.pane.activePanel = found.tab.id;
      if (state) found.tab.state = { ...(found.tab.state ?? {}), ...state };
      this.#commit();
      if (state) this.reloadHost(found.tab.id, { force: false });
      const el = this.root.querySelector(`.pane[data-pane="${CSS.escape(found.pane.id)}"]`);
      el?.classList.add('flash');
      setTimeout(() => el?.classList.remove('flash'), 700);
      return;
    }
    let target = this.focusPane && this.#find(this.focusPane)?.node;
    if (!target || target.type !== 'pane') this.#walk(this.tree, (n) => !target && n.type === 'pane' && (target = n));
    this.addTab(target.id, panelId, state);
  }

  toggleSolo(paneId) {
    this.solo = this.solo === paneId ? null : paneId;
    this.render();
  }

  /** zone: 'strip' | 'center' | 'left' | 'right' | 'top' | 'bottom' */
  moveTab(tabId, targetPaneId, zone = 'center', index = null) {
    const src = this.#findTab(tabId);
    const target = this.#find(targetPaneId)?.node;
    if (!src || !target || target.type !== 'pane') return;
    const { pane: srcPane, tab } = src;
    if (zone === 'strip' || zone === 'center') {
      const from = srcPane.tabs.indexOf(tab);
      srcPane.tabs.splice(from, 1);
      let at = index ?? target.tabs.length;
      if (srcPane === target && from < at) at--;
      target.tabs.splice(Math.max(0, Math.min(at, target.tabs.length)), 0, tab);
      target.activePanel = tab.id;
      if (srcPane !== target) this.#afterTabRemoved(srcPane, tabId);
    } else {
      if (srcPane === target && target.tabs.length === 1) return;
      srcPane.tabs.splice(srcPane.tabs.indexOf(tab), 1);
      if (srcPane !== target) this.#afterTabRemoved(srcPane, tabId);
      else if (target.activePanel === tabId) target.activePanel = target.tabs[0].id;
      const np = { type: 'pane', id: uid('p'), tabs: [tab], activePanel: tab.id };
      const first = zone === 'left' || zone === 'top';
      const direction = zone === 'left' || zone === 'right' ? 'horizontal' : 'vertical';
      this.#replace(target.id, { type: 'split', id: uid('s'), direction, ratio: 0.5, a: first ? np : target, b: first ? target : np });
    }
    this.#commit();
  }

  // ───────────────────────── tree helpers ─────────────────────────

  #walk(node, fn, parent = null) {
    fn(node, parent);
    if (node.type === 'split') {
      this.#walk(node.a, fn, node);
      this.#walk(node.b, fn, node);
    }
  }

  #find(id) {
    let found = null;
    this.#walk(this.tree, (node, parent) => node.id === id && (found = { node, parent }));
    return found;
  }

  #findTab(tabId) {
    let found = null;
    this.#walk(this.tree, (n) => {
      const tab = n.type === 'pane' && n.tabs.find((t) => t.id === tabId);
      if (tab) found = { pane: n, tab };
    });
    return found;
  }

  #replace(id, next) {
    const f = this.#find(id);
    if (!f) return;
    if (!f.parent) this.tree = next;
    else if (f.parent.a.id === id) f.parent.a = next;
    else f.parent.b = next;
  }

  #removePane(paneId) {
    const f = this.#find(paneId);
    if (!f) return;
    if (!f.parent) this.tree = emptyPane();
    else this.#replace(f.parent.id, f.parent.a.id === paneId ? f.parent.b : f.parent.a);
  }

  #afterTabRemoved(pane, tabId) {
    if (!pane.tabs.length) this.#removePane(pane.id);
    else if (pane.activePanel === tabId) pane.activePanel = pane.tabs[0].id;
  }

  #commit() {
    this.render();
    this.opts.onChange?.(this.getTree());
  }

  #saveSoon() {
    this.opts.onChange?.(this.getTree());
  }

  // ───────────────────────── rendering ─────────────────────────
  // Reconciliation, not rebuilding: `#syncNode` walks the tree against the persistent DOM (this.dom)
  // and only creates, moves or updates elements whose node changed. An unchanged pane costs a few
  // comparisons and zero DOM writes.

  render() {
    this.#closePicker();
    const focused = document.activeElement;
    const keepFocus = focused && focused !== document.body && this.root.contains(focused) ? focused : null;
    const alive = new Set();
    this.#walk(this.tree, (n) => n.type === 'pane' && n.tabs.forEach((t) => alive.add(t.id)));
    this.#syncNode(this.root, this.tree, 0);
    this.#trim(this.root, 1);
    for (const [id, host] of this.hosts) {
      if (alive.has(id)) continue;
      this.#unmount(host);
      host.el.remove();
      this.hosts.delete(id);
    }
    this.#pruneDom();
    this.root.className = cx('workspace', this.mode === 'tabs' ? 'mode-tabs' : 'mode-tiles', this.solo && 'has-solo');
    this.#markFocusedUsed();
    if (keepFocus?.isConnected) keepFocus.focus({ preventScroll: true }); // moving nodes drops focus
  }

  /** Drop the DOM nodes of tree nodes that left the layout (their elements were trimmed away). */
  #pruneDom() {
    const ids = new Set();
    this.#walk(this.tree, (n) => ids.add(n.id));
    for (const [id, meta] of this.dom) {
      if (ids.has(id)) continue;
      if (meta.slot) this.#fitObserver.unobserve(meta.slot);
      this.dom.delete(id);
    }
  }

  /** Place `el` as child `at` of `container`, doing nothing when it is already there. */
  #place(container, el, at) {
    const ref = container.children[at] ?? null;
    if (ref === el) return;
    // Moving a connected element preserves its state (iframes, focus, media); a plain re-insert
    // disconnects and re-connects it, which restarts it. Use the platform's move when available.
    if (el.isConnected && typeof container.moveBefore === 'function') {
      try {
        return container.moveBefore(el, ref);
      } catch {
        /* fall through to a plain insert */
      }
    }
    container.insertBefore(el, ref);
  }

  /** Children beyond `n` are stale: a sync places the wanted ones at 0…n-1 before trimming. */
  #trim(container, n) {
    while (container.children.length > n) container.lastElementChild.remove();
  }

  #syncNode(container, node, at) {
    let meta = this.dom.get(node.id);
    if (meta && meta.kind !== node.type) {
      meta.el.remove();
      this.dom.delete(node.id);
      meta = null;
    }
    if (!meta) {
      meta = node.type === 'split' ? this.#buildSplit(node) : this.#buildPane(node);
      this.dom.set(node.id, meta);
    }
    // Place before syncing children: a child moving in from elsewhere can then use `moveBefore`
    // (both ends connected), which keeps its iframes and focus alive across structural edits.
    this.#place(container, meta.el, at);
    if (node.type === 'split') this.#syncSplit(meta, node);
    else this.#syncPane(meta, node);
  }

  #buildSplit(node) {
    const a = div({ class: 'split-child' });
    const b = div({ class: 'split-child' });
    const el = div({ class: 'split', 'data-id': node.id }, a);
    const bar = div({ class: 'splitter', role: 'separator' });
    el.append(bar, b);
    bar.addEventListener('pointerdown', (e) => this.#dragSplitter(e, node.id, el, a, b, bar));
    bar.addEventListener('dblclick', () => {
      const n = this.#find(node.id)?.node;
      if (!n) return;
      n.ratio = 0.5;
      this.#commit();
    });
    return { kind: 'split', el, a, b, bar };
  }

  #syncSplit(meta, node) {
    const { el, a, b, bar } = meta;
    el.className = `split split-${node.direction}`;
    a.style.flex = `${node.ratio} 1 0px`;
    b.style.flex = `${1 - node.ratio} 1 0px`;
    bar.setAttribute('aria-orientation', node.direction === 'horizontal' ? 'vertical' : 'horizontal');
    bar.title = t('engine.resize');
    this.#syncNode(a, node.a, 0);
    this.#syncNode(b, node.b, 0);
    this.#trim(a, 1);
    this.#trim(b, 1);
  }

  #buildPane(node) {
    const el = div({
      class: 'pane',
      'data-pane': node.id,
      onpointerenter: () => (this.hoverPane = node.id),
      onpointerleave: () => this.hoverPane === node.id && (this.hoverPane = null),
      onpointerdown: () => (this.focusPane = node.id),
    });
    const hosts = div({ class: 'pane-hosts' });
    const body = div({ class: 'pane-body' }, hosts);
    this.#bindDropZones(body, node.id);
    el.append(body);
    return { kind: 'pane', el, body, hosts, sig: null, slot: null };
  }

  /** The body (panel hosts) is synced on every render — zero DOM writes when nothing changed. The
   *  pane's chrome (tab row, header with the panel's toolbar slot) is rebuilt only when its
   *  signature changes, so switching tabs or panels never touches the other panes. */
  #syncPane(meta, node) {
    const active = node.tabs.find((t) => t.id === node.activePanel) ?? node.tabs[0];
    for (let i = 0; i < node.tabs.length; i++) {
      const tab = node.tabs[i];
      const host = this.#host(tab);
      host.el.hidden = tab.id !== active.id;
      this.#place(meta.hosts, host.el, i);
    }
    this.#trim(meta.hosts, node.tabs.length);

    const sig = [
      this.mode,
      this.solo === node.id,
      node.activePanel,
      ...node.tabs.map((t) => {
        const def = this.opts.getPanelDef(t.panel);
        return `${t.id}:${t.panel}:${def?.title ?? ''}:${def?.icon ?? ''}`;
      }),
    ].join('\u0001');
    if (meta.sig !== sig) {
      meta.sig = sig;
      // Tiling: [panel selector][panel's own items]. Docking: a tab row (tabs · + · ⋯ pane menu) above
      // a header holding only the panel's own items, since the tab already names the panel.
      // That header collapses when the panel adds nothing to it.
      const header = this.#paneHeader(node, active);
      const tabRow = this.mode === 'tabs' ? this.#tabRow(node, active) : null;
      meta.el.prepend(header);
      if (tabRow) meta.el.prepend(tabRow);
      const slot = header.querySelector('.pane-toolbar-slot');
      this.#place(slot, this.hosts.get(active.id).toolbar, 0); // the old slot is still connected
      this.#trim(slot, 1);
      for (const child of [...meta.el.children]) {
        if (child !== meta.body && child !== header && child !== tabRow) child.remove();
      }
      if (meta.slot) this.#fitObserver.unobserve(meta.slot);
      this.#fitObserver.observe(slot);
      meta.slot = slot;
    }
    meta.el.classList.toggle('solo', this.solo === node.id);
  }

  #dragSplitter(e, nodeId, el, a, b, bar) {
    const node = this.#find(nodeId)?.node;
    if (!node || e.button !== 0) return;
    e.preventDefault();
    const horizontal = node.direction === 'horizontal';
    const rect = el.getBoundingClientRect();
    const total = (horizontal ? rect.width : rect.height) || 1;
    const min = Math.min(0.45, 60 / total);
    bar.setPointerCapture(e.pointerId);
    bar.classList.add('dragging');
    document.body.classList.add('resizing', horizontal ? 'resizing-h' : 'resizing-v');
    let frame = 0;
    const move = (ev) => {
      const pos = horizontal ? ev.clientX - rect.left : ev.clientY - rect.top;
      node.ratio = Math.min(1 - min, Math.max(min, pos / total));
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        a.style.flex = `${node.ratio} 1 0px`;
        b.style.flex = `${1 - node.ratio} 1 0px`;
      });
    };
    const up = () => {
      bar.removeEventListener('pointermove', move);
      bar.removeEventListener('pointerup', up);
      bar.removeEventListener('pointercancel', up);
      bar.classList.remove('dragging');
      document.body.classList.remove('resizing', 'resizing-h', 'resizing-v');
      this.#saveSoon();
    };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', up);
    bar.addEventListener('pointercancel', up);
  }

  #groups(skipEmpty = false) {
    const groups = new Map();
    for (const def of this.opts.getPanels()) {
      if (skipEmpty && def.id === 'shell/empty') continue;
      const g = def.group ?? t('group.panels');
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(def);
    }
    return groups;
  }

  /**
   * Pane menu = [split ◫ ⊟ · maximize · close] then the panel list.
   * Tiling: a button showing the panel icon + title. Docking (compact): a ⋯ button at the end of the tab row.
   */
  #panelMenu(node, active, { compact = false } = {}) {
    const def = this.opts.getPanelDef(active.panel);
    const solo = this.solo === node.id;
    const items = () => [
      {
        row: [
          { icon: 'splitH', title: t('engine.splitH'), onClick: () => this.splitPane(node.id, 'horizontal') },
          { icon: 'splitV', title: t('engine.splitV'), onClick: () => this.splitPane(node.id, 'vertical') },
          { icon: solo ? 'restore' : 'maximize', title: t(solo ? 'engine.restore' : 'engine.maximize'), active: solo, onClick: () => this.toggleSolo(node.id) },
          { icon: 'close', title: t('engine.close'), danger: true, onClick: () => this.closePane(node.id) },
        ],
      },
      ...[...this.#groups()].flatMap(([g, defs]) => [
        { group: g },
        ...defs.map((d) => ({ icon: d.icon ?? 'panel', label: d.title, title: d.description ?? '', active: d.id === active.panel, onClick: () => this.setPanel(node.id, active.id, d.id) })),
      ]),
    ];
    const open = (e) => openMenu(e.currentTarget, items(), { fromKeyboard: e.detail === 0 });
    if (compact)
      return button({ class: cx('hdr-btn', 'pane-menu-btn', solo && 'active'), title: t('engine.paneMenu'), 'aria-label': t('engine.paneMenu'), 'aria-haspopup': 'menu', onclick: open }, iconEl('more', { size: 14 }));
    return button(
      {
        class: cx('panel-menu', !def && 'missing', solo && 'solo'),
        title: `${t('engine.panelType')} · ${t('engine.paneMenu')}`,
        'aria-haspopup': 'menu',
        onclick: open,
      },
      span({ class: 'pm-ico' }, iconEl(def?.icon ?? 'panel', { size: 13 })),
      span({ class: 'pm-title' }, def?.title ?? t('engine.unavailable', { id: active.panel })),
    );
  }

  #paneHeader(node, active) {
    const idx = node.tabs.indexOf(active);
    if (this.mode === 'tabs') return div({ class: 'pane-header' }, div({ class: 'pane-toolbar-slot' }));
    return div(
      { class: 'pane-header' },
      div(
        { class: 'pane-lead' },
        this.#panelMenu(node, active),
        this.mode !== 'tabs' && node.tabs.length > 1
          ? button(
              { class: 'hdr-btn tab-cycle', title: t('engine.cycle'), onclick: () => this.activateTab(node.id, node.tabs[(idx + 1) % node.tabs.length].id) },
              `${idx + 1}/${node.tabs.length}`,
            )
          : null,
      ),
      div({ class: 'pane-toolbar-slot' }),
    );
  }

  #tabRow(node, active) {
    const clearDrop = () => this.root.querySelectorAll('.drop-overlay.show, .tab.drop-before').forEach((x) => x.classList.remove('show', 'drop-before'));
    const tabs = node.tabs.map((tab, i) => {
      const def = this.opts.getPanelDef(tab.panel);
      const tabEl = div(
        {
          class: cx('tab', tab === active && 'active', !def && 'missing'),
          role: 'tab',
          draggable: 'true',
          title: tab.panel,
          'data-tab': tab.id,
          'aria-selected': String(tab === active),
          onclick: () => this.activateTab(node.id, tab.id),
          onauxclick: (e) => e.button === 1 && this.closeTab(node.id, tab.id),
          ondragstart: (e) => {
            this.dragTab = tab.id;
            e.dataTransfer.setData('application/x-studio-tab', tab.id);
            e.dataTransfer.effectAllowed = 'move';
            document.body.classList.add('dragging-tab');
          },
          ondragend: () => {
            this.dragTab = null;
            document.body.classList.remove('dragging-tab');
            clearDrop();
          },
          ondragover: (e) => {
            if (!this.dragTab) return;
            e.preventDefault();
            e.stopPropagation();
            tabEl.classList.add('drop-before');
          },
          ondragleave: () => tabEl.classList.remove('drop-before'),
          ondrop: (e) => {
            if (!this.dragTab) return;
            e.preventDefault();
            e.stopPropagation();
            this.moveTab(this.dragTab, node.id, 'strip', i);
          },
        },
        span({ class: 'tab-ico' }, iconEl(def?.icon ?? 'panel', { size: 12 })),
        span({ class: 'tab-title' }, this.hosts.get(tab.id)?.title ?? def?.title ?? tab.panel),
        button(
          {
            class: 'tab-close',
            title: t('engine.closeTab'),
            onclick: (e) => {
              e.stopPropagation();
              this.closeTab(node.id, tab.id);
            },
          },
          iconEl('close', { size: 11 }),
        ),
      );
      return tabEl;
    });
    return div(
      { class: 'pane-tabs' },
      div(
        {
          class: 'tab-strip',
          role: 'tablist',
          ondragover: (e) => this.dragTab && e.preventDefault(),
          ondrop: (e) => {
            if (!this.dragTab) return;
            e.preventDefault();
            this.moveTab(this.dragTab, node.id, 'strip', node.tabs.length);
          },
        },
        tabs,
      ),
      button({ class: 'hdr-btn tab-add', title: t('engine.addTab'), 'aria-label': t('engine.addTab'), onclick: (e) => this.#openPicker(e.currentTarget, (id) => this.addTab(node.id, id), e.detail === 0) }, iconEl('plus', { size: 13 })),
      this.#panelMenu(node, active, { compact: true }),
    );
  }

  #bindDropZones(body, paneId) {
    const overlay = div({ class: 'drop-overlay' });
    body.append(overlay);
    let zone = 'center';
    const calc = (e) => {
      const r = body.getBoundingClientRect();
      const x = (e.clientX - r.left) / r.width;
      const y = (e.clientY - r.top) / r.height;
      return x < 0.25 ? 'left' : x > 0.75 ? 'right' : y < 0.25 ? 'top' : y > 0.75 ? 'bottom' : 'center';
    };
    body.addEventListener('dragover', (e) => {
      if (!this.dragTab) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      zone = calc(e);
      overlay.dataset.zone = zone;
      overlay.classList.add('show');
    });
    body.addEventListener('dragleave', (e) => !body.contains(e.relatedTarget) && overlay.classList.remove('show'));
    body.addEventListener('drop', (e) => {
      if (!this.dragTab) return;
      e.preventDefault();
      overlay.classList.remove('show');
      this.moveTab(this.dragTab, paneId, zone);
    });
  }

  #openPicker(anchor, onPick, fromKeyboard = false) {
    openMenu(
      anchor,
      [...this.#groups(true)].flatMap(([g, defs]) => [{ group: g }, ...defs.map((d) => ({ icon: d.icon ?? 'panel', label: d.title, title: d.description ?? '', onClick: () => onPick(d.id) }))]),
      { fromKeyboard },
    );
  }

  #closePicker() {
    closeMenu();
  }

  #onKey = (e) => {
    const a = document.activeElement;
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(a?.tagName ?? '') || a?.isContentEditable;
    if (e.key === 'Escape' && this.solo && !typing && !activeMenu && !e.defaultPrevented) {
      this.solo = null;
      this.render();
    }
  };

  // ───────────────────────── panel hosts & error boundary ─────────────────────────

  #host(tab) {
    let host = this.hosts.get(tab.id);
    if (!host) {
      host = {
        tabId: tab.id,
        panelId: tab.panel,
        tab,
        el: div({ class: 'panel-host' }),
        toolbar: div({ class: 'pane-toolbar' }),
        instance: null,
        status: 'idle',
        rev: null,
        title: null,
        token: null,
        errors: 0,
      };
      new MutationObserver(() => host.toolbar.parentElement && this.#fitSoon(host.toolbar.parentElement)).observe(host.toolbar, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
      this.hosts.set(tab.id, host);
      this.#mount(host);
    } else {
      host.tab = tab;
      if (host.panelId !== tab.panel) {
        this.#unmount(host);
        host.panelId = tab.panel;
        host.title = null;
        this.#mount(host);
      }
    }
    return host;
  }

  #card(kind, title, message, ...actions) {
    return div({ class: `panel-card ${kind}` }, div({ class: 'pc-title' }, title), message ? div({ class: 'pc-msg' }, message) : null, div({ class: 'pc-actions' }, actions));
  }

  /** The focused pane's panel is the "most recently used" one for panel-scoped keyboard shortcuts: keys work
   *  right after loading a station (focus is still on the body) and keep working after chrome clicks. */
  #markFocusedUsed() {
    let f = this.focusPane && this.#find(this.focusPane)?.node;
    if (f?.type !== 'pane') {
      f = null;
      this.#walk(this.tree, (n) => {
        if (!f && n.type === 'pane') f = n;
      });
    }
    const active = f?.tabs?.find((tb) => tb.id === f.activePanel);
    const inst = active && this.hosts.get(active.id)?.instance;
    if (inst?.container) markUsed(inst.container);
  }

  async #mount(host, { force = false } = {}) {
    const token = Symbol('mount');
    host.token = token;
    host.errors = 0;
    host.toolbar.replaceChildren();
    const def = this.opts.getPanelDef(host.panelId);
    if (!def) {
      host.status = 'missing';
      host.rev = null;
      host.el.replaceChildren(
        this.#card(
          'missing',
          t('engine.missingTitle'),
          t('engine.missingMsg', { id: host.panelId }),
          button({ class: 'btn sm', onclick: () => this.#replaceWithEmpty(host) }, t('engine.choose')),
        ),
      );
      return;
    }
    host.status = 'loading';
    host.rev = def.rev ?? null;
    host.el.replaceChildren(div({ class: 'panel-loading' }, span({ class: 'spinner' }), t('engine.loading', { title: def.title })));

    let mod;
    try {
      mod = await this.opts.loadPanelModule(def, { force });
    } catch (err) {
      if (host.token === token) this.#showError(host, err, 'load');
      return;
    }
    if (host.token !== token || !this.hosts.has(host.tabId)) return;

    const container = div({ class: 'panel-root', 'data-panel': def.id });
    host.el.replaceChildren(container);
    const ctx = this.#createContext(host, def, container);
    try {
      const mount = mod.mount ?? mod.default?.mount;
      if (typeof mount !== 'function') throw new TypeError(`module for "${def.id}" does not export mount(container, ctx)`);
      const ret = await mount(container, ctx);
      if (host.token !== token) return this.#teardown({ mod, ctx, ret, container });
      host.instance = { mod, ctx, ret, container };
      host.status = 'mounted';
      this.#markFocusedUsed(); // async mounts finish after render(); the focused pane's panel may just have appeared
    } catch (err) {
      this.#teardown({ mod, ctx, ret: null, container });
      if (host.token === token) this.#showError(host, err, 'mount');
    }
  }

  #replaceWithEmpty(host) {
    const f = this.#findTab(host.tabId);
    if (f) this.setPanel(f.pane.id, host.tabId, 'shell/empty');
  }

  #createContext(host, def, container) {
    const disposers = new Set();
    const resizeListeners = new Set();
    const ro = new ResizeObserver((entries) => {
      for (const fn of resizeListeners) {
        try {
          fn(entries[0]?.contentRect);
        } catch (err) {
          this.#runtimeError(host, err);
        }
      }
    });
    ro.observe(container);
    disposers.add(() => ro.disconnect());

    // Header API: items go into this panel's slot in the pane header (see README "Header API").
    const H = host.toolbar;
    const safe = (fn) => (...args) => {
      try {
        return fn?.(...args);
      } catch (err) {
        this.#runtimeError(host, err);
      }
    };
    const add = (el) => (H.append(el), el);
    const header = {
      element: H,
      addButton: ({ icon, label, title, onClick, variant, active = false, disabled = false, hold = false } = {}) => {
        const ico = span({ class: 'tb-ico' }, icon ? iconEl(icon, { size: 12 }) : '');
        const lbl = span({ class: 'tb-label' }, label ?? '');
        const handle = {};
        const b = add(
          button(
            { class: cx('tb-btn', variant && `tb-${variant}`, active && 'active'), title: title ?? label ?? '', disabled, ...(hold ? {} : { onclick: (e) => safe(onClick)(e, handle) }) },
            ico,
            lbl,
          ),
        );
        if (hold) holdable(b, { onConfirm: () => safe(onClick)({ preventDefault() {} }, handle) });
        return Object.assign(handle, {
          el: b,
          setActive: (v) => b.classList.toggle('active', !!v),
          setLabel: (v) => (lbl.textContent = v ?? ''),
          setIcon: (v) => (v ? ico.replaceChildren(iconEl(v, { size: 12 })) : ico.replaceChildren()),
          setTitle: (v) => (b.title = v ?? ''),
          setDisabled: (v) => (b.disabled = !!v),
          remove: () => b.remove(),
        });
      },
      addToggle: ({ value = false, onChange, ...o } = {}) => {
        let v = !!value;
        const h = header.addButton({ ...o, active: v, onClick: () => ((v = !v), h.setActive(v), safe(onChange)(v)) });
        return Object.defineProperty(h, 'value', { get: () => v, set: (x) => ((v = !!x), h.setActive(v)) });
      },
      addInput: ({ value = '', placeholder = '', title = '', type = 'text', onSubmit, onInput, grow = true, mono = false } = {}) => {
        const el = add(
          input({
            class: cx('tb-input', grow && 'grow', mono && 'mono'),
            type,
            value,
            placeholder,
            title,
            spellcheck: false,
            onkeydown: (e) => {
              if (e.key === 'Enter') safe(onSubmit)(el.value, e);
              else if (e.key === 'Escape') {
                // The first Escape clears (so the ✕ has a keyboard equivalent), the second blurs.
                if (el.value) {
                  el.value = '';
                  safe(onInput)(el.value);
                } else el.blur();
              }
            },
            oninput: () => safe(onInput)(el.value),
          }),
        );
        return {
          el,
          get value() {
            return el.value;
          },
          set value(v) {
            if (document.activeElement !== el) el.value = v ?? '';
          },
          focus: () => el.focus(),
          remove: () => el.remove(),
        };
      },
      addSelect: ({ options = [], value, title = '', onChange } = {}) => {
        const el = add(select({ class: 'tb-select', title, onchange: () => safe(onChange)(el.value) }));
        const setOptions = (opts) => el.replaceChildren(...opts.map((o) => option({ value: o.value }, o.label ?? o.value)));
        setOptions(options);
        if (value != null) el.value = value;
        return {
          el,
          setOptions,
          get value() {
            return el.value;
          },
          set value(v) {
            el.value = v;
          },
          remove: () => el.remove(),
        };
      },
      addMenu: ({ items, ...o } = {}) => header.addButton({ ...o, onClick: (e, h) => openMenu(h.el, (typeof items === 'function' ? items() : items) ?? [], { fromKeyboard: e.detail === 0 }) }),
      addText: (text = '', { mono = false, title = '' } = {}) => {
        const el = add(span({ class: cx('tb-text', mono && 'mono'), title }, text));
        return { el, set: (v) => (el.textContent = v ?? ''), remove: () => el.remove() };
      },
      addSeparator: () => add(span({ class: 'tb-sep' })),
      addSpacer: () => add(span({ class: 'tb-spacer' })),
      add,
      clear: () => H.replaceChildren(),
    };

    const ctx = {
      panelId: def.id,
      instanceId: host.tabId,
      def,
      container,
      header,
      state: {
        get: () => structuredClone(host.tab.state ?? {}),
        set: (patch) => {
          host.tab.state = { ...(host.tab.state ?? {}), ...patch };
          this.#saveSoon();
        },
      },
      setTitle: (title) => {
        host.title = title;
        const el = this.root.querySelector(`.tab[data-tab="${CSS.escape(host.tabId)}"] .tab-title`);
        if (el) el.textContent = title;
      },
      onResize: (fn) => {
        resizeListeners.add(fn);
        return () => resizeListeners.delete(fn);
      },
      reportError: (err) => this.#runtimeError(host, err),
      reload: () => this.reloadHost(host.tabId),
      replaceWith: (panelId) => {
        const f = this.#findTab(host.tabId);
        if (f) this.setPanel(f.pane.id, host.tabId, panelId);
      },
      listPanels: () => this.opts.getPanels(),
      addDisposer: (fn) => disposers.add(fn),
      dispose: () => {
        for (const d of [...disposers]) {
          try {
            d();
          } catch (err) {
            console.error(err);
          }
        }
        disposers.clear();
        resizeListeners.clear();
      },
    };
    this.opts.extendContext?.(ctx, def);
    return ctx;
  }

  #teardown(inst) {
    const safely = (fn, what) => {
      try {
        fn();
      } catch (err) {
        console.error(`[panel] ${what} threw`, err);
      }
    };
    const r = inst.ret;
    safely(() => (typeof r === 'function' ? r() : typeof r?.destroy === 'function' ? r.destroy() : r?.unmount?.()), 'cleanup');
    safely(() => (inst.mod?.unmount ?? inst.mod?.default?.unmount)?.(inst.container, inst.ctx), 'unmount');
    safely(() => inst.ctx?.dispose(), 'dispose');
  }

  #unmount(host) {
    host.token = null;
    const inst = host.instance;
    host.instance = null;
    if (inst) this.#teardown(inst);
    host.el.replaceChildren();
    host.toolbar.replaceChildren();
    host.status = 'idle';
  }

  #showError(host, err, phase) {
    host.status = 'error';
    console.error(`[panel ${host.panelId}] ${phase} failed:`, err);
    host.toolbar.replaceChildren();
    host.el.replaceChildren(
      div(
        { class: 'panel-card error' },
        div({ class: 'pc-title' }, t('engine.crashed')),
        div({ class: 'pc-meta' }, `${host.panelId} · ${t(phase === 'load' ? 'engine.loadFailed' : 'engine.mountThrew')}`),
        pre({ class: 'pc-msg mono' }, String(err?.message ?? err)),
        err?.stack ? details({ class: 'pc-stack' }, summary(t('engine.stack')), pre({ class: 'mono' }, err.stack)) : null,
        div(
          { class: 'pc-actions' },
          button({ class: 'btn primary sm', onclick: () => this.reloadHost(host.tabId) }, t('engine.reloadPanel')),
          button({ class: 'btn sm', onclick: () => this.#replaceWithEmpty(host) }, t('engine.choose')),
        ),
      ),
    );
  }

  #runtimeError(host, err) {
    host.errors++;
    console.error(`[panel ${host.panelId}] runtime error:`, err);
    let strip = host.el.querySelector(':scope > .panel-rt-error');
    if (!strip) {
      strip = div(
        { class: 'panel-rt-error' },
        span({ class: 'rt-ico', 'aria-hidden': 'true' }, iconEl('warning', { size: 12 })),
        span({ class: 'rt-msg' }),
        button({ class: 'btn xs', onclick: () => this.reloadHost(host.tabId) }, t('engine.reload')),
        button({ class: 'btn xs ghost', title: t('engine.dismiss'), onclick: () => strip.remove() }, iconEl('close', { size: 12 })),
      );
      host.el.prepend(strip);
    }
    strip.querySelector('.rt-msg').textContent = `${err?.message ?? err}${host.errors > 1 ? `  (×${host.errors})` : ''}`;
  }
}
