/**
 * Recursive layout engine: one JSON tree, two presentation modes.
 *
 *   split: { type:'split', id, direction:'horizontal'|'vertical', ratio, a, b }
 *   pane:  { type:'pane',  id, tabs:[{ id, panel, state? }], activePanel:<tab id> }
 *
 * A tab's `panel` is an extension panel id (`<ext>/<panel>`); `null` is an empty pane, rendered as the
 * panel picker. There is no built-in panel.
 *
 * 'tiles' mode: compact header with a panel-type dropdown, plugin toolbar slot,
 *   split / maximize / close. Stacked tabs can be cycled.
 * 'tabs' mode: a tab strip per pane. A tab's context menu (right-click or the menu key) holds the pane
 *   actions and the panel list; tabs drag between panes or onto a pane edge to dock into a new split.
 *   Closing a pane's last tab removes the pane.
 *
 * The DOM is persistent and reconciled in place: one element per split/pane node, keyed by node id.
 * A render touches only what changed — changing a panel in one pane rebuilds that pane's chrome and
 * swaps its host, and no other panel is rebuilt, moved or re-connected (no iframe reloads, no resize
 * churn, no focus loss). Hosts live in their pane's body and move only on structural edits, with
 * `moveBefore` where the engine has it; panels behind an inactive tab stay in the DOM (hidden, never
 * destroyed), so reactive bindings (VanJS) inside panels keep working — and they are suspended while
 * hidden (no bus or KV delivery to a panel nobody can see, replayed when its tab is shown again).
 * Maximize (solo) is CSS on the tree as it stands, never a re-parent. Every mount runs inside an error
 * boundary.
 */
import van from 'vanjs-core';
import { t } from '@studio/i18n';
import { closeMenu, confirmable, contextMenu, cx, iconEl, keepMenu, openMenu, pickerMenuOpen, wheelAcross } from '@studio/ui-kit';
import { markUsed } from '@studio/commands';
import { same } from '@studio/util';
import * as commands from '@studio/commands';

const { div, button, select, option, span, pre, details, summary, input } = van.tags;
const uid = (prefix) => `${prefix}${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 7)}`;
const clampRatio = (r) => (Number.isFinite(r) ? Math.min(0.95, Math.max(0.05, r)) : 0.5);
/** Below this width styles.css stacks side-by-side splits as scrollable full-height sections; their splitters do not resize. */
const stackQuery = window.matchMedia('(max-width: 720px)');

/**
 * An empty pane: one tab with no panel, which the engine renders as the panel picker.
 */
/** Roles the picker names on a panel (`export const role` in a panel module; titles `role.<id>`). */
const ROLES = new Set(['operate', 'browse', 'sequence', 'monitor', 'inspect', 'configure', 'system']);

export function emptyPane(panel = null) {
  const tab = { id: uid('t'), panel };
  return { type: 'pane', id: uid('p'), tabs: [tab], activePanel: tab.id };
}

/** Validate/repair a tree. */
function normalizeTree(node, seen = new Set()) {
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
    .filter((t) => t && (t.panel == null || typeof t.panel === 'string'))
    .map((t) => ({ ...t, panel: t.panel || null, id: fresh(t.id, 't') }));
  if (!tabs.length) tabs = [{ id: fresh(null, 't'), panel: null }];
  const active = tabs.find((t) => t.id === node.activePanel) ?? tabs[0];
  return { type: 'pane', id: fresh(node.id, 'p'), tabs, activePanel: active.id };
}

/**
 * Put a closed pane or tab back into `tree`, which may have changed since: beside the neighbour it had while that is
 * still there, else at the edge of the layout. `closed` is what closePane/closeTab handed to `onClosed`.
 */
export function reopen(tree, closed) {
  const nodes = [];
  const walk = (n, parent) => (nodes.push([n, parent]), n.type === 'split' && (walk(n.a, n), walk(n.b, n)));
  walk(tree, null);
  if (closed.tab) {
    const pane = nodes.find(([n]) => n.type === 'pane' && n.id === closed.pane.id)?.[0];
    if (pane) {
      pane.tabs.splice(Math.min(closed.index, pane.tabs.length), 0, closed.tab);
      pane.activePanel = closed.tab.id;
      return tree;
    }
  }
  if (tree.type === 'pane' && tree.tabs.every((t) => !t.panel)) return closed.pane; // it was the only one
  const { split = { id: uid('s'), direction: 'horizontal', ratio: 0.5 }, first = false } = closed;
  const [beside, parent] = nodes.find(([n]) => n.id === closed.beside) ?? nodes[0];
  const next = { type: 'split', ...split, a: first ? closed.pane : beside, b: first ? beside : closed.pane };
  if (!parent) return next;
  parent[parent.a === beside ? 'a' : 'b'] = next;
  return tree;
}

/** The arrangement alone: areas, sizes and which panels they hold, without how each is looked at (its state, the active tab). */
const arrangement = (node) =>
  node?.type === 'split'
    ? { ...node, a: arrangement(node.a), b: arrangement(node.b) }
    : node && { ...node, activePanel: null, tabs: node.tabs?.map(({ state, ...tab }) => tab) };

/** Whether two trees are the same arrangement. A tree is also saved when a tab is switched or a panel shows another channel. */
export const sameArrangement = (a, b) => same(arrangement(a), arrangement(b));

/**
 * The tree `to` for an undo of `to` → `from`, while the layout is `now`: a panel or an area that was looked at differently since
 * the edit (another channel, another tab) stays that way.
 */
export function arrangeBack(to, now, from) {
  const index = (tree) => {
    const tabs = new Map();
    const panes = new Map();
    const walk = (n) => {
      if (n?.type === 'split') return void (walk(n.a), walk(n.b));
      if (n) panes.set(n.id, n);
      for (const tab of n?.tabs ?? []) tabs.set(tab.id, tab);
    };
    walk(tree);
    return { tabs, panes };
  };
  const [is, was] = [index(now), index(from)];
  const back = (n) => {
    if (n?.type === 'split') return { ...n, a: back(n.a), b: back(n.b) };
    if (!n) return n;
    const tabs = (n.tabs ?? []).map((tab) => {
      const [i, w] = [is.tabs.get(tab.id), was.tabs.get(tab.id)];
      return i && i.panel === tab.panel && !(w?.panel === i.panel && same(w.state, i.state)) ? { ...tab, state: i.state } : tab;
    });
    const active = is.panes.get(n.id)?.activePanel;
    const looked = active !== was.panes.get(n.id)?.activePanel && tabs.some((tab) => tab.id === active);
    return { ...n, tabs, activePanel: looked ? active : n.activePanel };
  };
  return back(to);
}

export class LayoutEngine {
  /**
   * @param {HTMLElement} root
   * @param {{ getPanelDef(id), getPanels(), loadPanelModule(def, {force}), extendContext?(ctx, def), onChange?(tree),
   *   onClosed?({ pane, tab?, … }) }} opts  onClosed: a pane or tab with a panel was closed here; reopen() puts it back
   */
  // Header fitting: when a pane header's items overflow, icon buttons drop their text label (tooltip keeps it).
  #fitPending = new Set();
  #splitterDrag = null; // { nodeId, ratio, end } while a splitter is dragged
  #fitObserver = new ResizeObserver((entries) => entries.forEach((e) => this.#fitSoon(e.target)));
  #fitSoon(slot) {
    if (!this.#fitPending.size)
      requestAnimationFrame(() => {
        for (const s of this.#fitPending) {
          if (!s.isConnected) continue;
          s.classList.remove('compact');
          this.#unpin(s);
          if (s.scrollWidth > s.clientWidth + 1) s.classList.add('compact');
          if (s.scrollWidth > s.clientWidth + 1) this.#pin(s);
          this.#edges(s);
        }
        this.#fitPending.clear();
      });
    this.#fitPending.add(slot);
  }

  /**
   * Still too wide when compact: the slot scrolls, but the transport never leaves it. The buttons marked `pin` keep
   * their place in the order and stick to the edge they would leave by (position: sticky), the rest scrolls under them.
   */
  #pins = new WeakMap(); // slot → its pinned buttons, while its header scrolls
  #pin(slot) {
    const bar = slot.firstElementChild;
    if (!bar) return;
    const widthOf = (el) => el.getBoundingClientRect().width + 1; // with the 1px gap after it
    const sum = (els) => els.reduce((n, el) => n + widthOf(el), 0);
    const items = [...bar.children].filter((el) => el.offsetWidth);
    let pins = items.filter((el) => el.classList.contains('pin'));
    // A very narrow pane keeps the step and the panic button only, so something is left to scroll.
    if (sum(pins) > slot.clientWidth - 64) pins = pins.filter((el) => el.matches('.tb-go, .tb-danger'));
    const width = sum(pins);
    if (!pins.length || width > slot.clientWidth) return;
    // Sticky items stay inside their container: it takes the full width of what it holds.
    bar.style.minWidth = `${slot.scrollWidth}px`;
    let before = 0;
    for (const el of pins) {
      const w = widthOf(el);
      el.classList.add('pinned');
      el.style.left = `${before}px`;
      el.style.right = `${width - before - w}px`;
      before += w;
    }
    // An item reached with Tab scrolls clear of the pinned ones.
    const first = items.indexOf(pins[0]);
    items.forEach((el, i) => !pins.includes(el) && (el.style.scrollMargin = i < first ? `0 ${width}px 0 0` : `0 0 0 ${width}px`));
    this.#pins.set(slot, pins);
  }

  #unpin(slot) {
    if (!this.#pins.delete(slot)) return;
    const bar = slot.firstElementChild;
    if (!bar) return;
    bar.style.minWidth = '';
    for (const el of bar.children) {
      el.classList.remove('pinned');
      el.style.left = el.style.right = el.style.scrollMargin = '';
    }
  }

  /** A fade on the hidden side says there is more. It never covers a pinned button: it starts beside the ones at the
   *  edge and ends before the next one. */
  #edges(slot) {
    const box = slot.getBoundingClientRect();
    const rects = (this.#pins.get(slot) ?? []).map((el) => el.getBoundingClientRect());
    const side = (name, gaps) => {
      let solid = 0; // from the edge to the end of the pinned buttons standing at it
      let fade = 28;
      for (const [near, far] of gaps) {
        if (near - solid > 2) {
          fade = Math.min(fade, near - solid);
          break;
        }
        solid = far;
      }
      slot.style.setProperty(`--pin-${name}`, `${solid}px`);
      slot.style.setProperty(`--pin-fade-${name}`, `${fade}px`);
    };
    side('left', rects.map((r) => [r.left - box.left, r.right - box.left]));
    side('right', rects.map((r) => [box.right - r.right, box.right - r.left]).reverse());
    const max = slot.scrollWidth - slot.clientWidth;
    slot.classList.toggle('more-left', max > 1 && slot.scrollLeft > 1);
    slot.classList.toggle('more-right', max > 1 && slot.scrollLeft < max - 1);
  }

  #toolbarSlot() {
    const slot = div({ class: 'pane-toolbar-slot', onscroll: () => this.#edges(slot) });
    wheelAcross(slot);
    return slot;
  }

  constructor(root, opts) {
    this.root = root;
    this.opts = opts;
    this.tree = emptyPane();
    this.mode = 'tiles';
    this.solo = null;
    this.locked = false;
    this.hosts = new Map();
    this.dom = new Map(); // tree node id → persistent DOM meta { kind, el, … }
    this.hoverPane = null;
    this.focusPane = null;
    this.dragTab = null;
    window.addEventListener('keydown', this.#onKey);
    stackQuery.addEventListener('change', () => this.render()); // orientation and interactivity follow the viewport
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
    // A splitter in the operator's hand stays there, on top of what the other station changed.
    const drag = this.#splitterDrag;
    const held = drag && this.#find(drag.nodeId)?.node;
    if (held?.type === 'split') held.ratio = drag.ratio;
    else drag?.end();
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

  /**
   * Layout Lock (per station, shell's `shell.lockLayout`): while locked no structural edit reaches the
   * shared `layout.<id>` KV record. View-only operations (switching tabs, cycling, Solo/maximize) stay live.
   */
  setLocked(locked) {
    const v = !!locked;
    if (this.locked === v) return;
    this.locked = v;
    closeMenu(); // its items are those of the other state
    for (const host of this.hosts.values()) {
      if (host.status !== 'missing') continue;
      this.#unmount(host);
      this.#mount(host);
    }
    this.render();
  }

  /** Registry changed: mount newly available panels, show "missing" cards, hot-reload bumped revisions. */
  refreshRegistry() {
    for (const host of this.hosts.values()) {
      const def = this.opts.getPanelDef(host.panelId);
      const stale = def && (def.rev ?? null) !== host.rev;
      // A missing card is rebuilt on every catalog change too: its reason and actions follow the extension's state.
      if (!def || host.status === 'missing' || stale) {
        this.#unmount(host);
        this.#mount(host);
      }
    }
    this.render();
  }

  /** Remount every panel (used after a language switch). Panel state lives in the tree/KV, so nothing is lost. */
  remountAll() {
    closeMenu();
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
    if (this.locked) return;
    const f = this.#find(paneId);
    if (!f || f.node.type !== 'pane') return;
    const active = f.node.tabs.find((t) => t.id === f.node.activePanel);
    this.solo = null;
    this.#replace(paneId, { type: 'split', id: uid('s'), direction, ratio: 0.5, a: f.node, b: emptyPane(active?.panel) });
    this.#commit();
  }

  closePane(paneId) {
    if (this.locked) return;
    const closed = this.#closedPane(paneId);
    this.#removePane(paneId);
    if (this.solo === paneId) this.solo = null;
    this.#commit();
    this.#announceClosed(closed);
  }

  /** What reopen() needs to put a pane back where it stands now. */
  #closedPane(paneId) {
    const f = this.#find(paneId);
    if (!f) return null;
    const { node, parent } = f;
    const pane = structuredClone(node);
    if (!parent) return { pane };
    const first = parent.a.id === paneId;
    return { pane, first, beside: (first ? parent.b : parent.a).id, split: { id: parent.id, direction: parent.direction, ratio: parent.ratio } };
  }

  #announceClosed(closed) {
    if (closed && (closed.tab ? [closed.tab] : closed.pane.tabs).some((t) => t.panel)) this.opts.onClosed?.(closed);
  }

  setPanel(paneId, tabId, panelId) {
    if (this.locked) return;
    const tab = this.#find(paneId)?.node?.tabs?.find((t) => t.id === tabId);
    if (!tab || tab.panel === panelId) return;
    tab.panel = panelId;
    tab.state = {};
    this.#commit();
  }

  addTab(paneId, panelId, state) {
    if (this.locked) return;
    const pane = this.#find(paneId)?.node;
    if (!pane) return;
    const tab = { id: uid('t'), panel: panelId, ...(state ? { state } : {}) };
    pane.tabs.push(tab);
    pane.activePanel = tab.id;
    this.#commit();
  }

  closeTab(paneId, tabId) {
    if (this.locked) return;
    const pane = this.#find(paneId)?.node;
    const i = pane?.tabs.findIndex((t) => t.id === tabId) ?? -1;
    if (i < 0) return;
    const closed = this.#closedPane(paneId);
    if (pane.tabs.length > 1) Object.assign(closed, { tab: structuredClone(pane.tabs[i]), index: i, pane: { ...closed.pane, tabs: [structuredClone(pane.tabs[i])], activePanel: tabId } });
    pane.tabs.splice(i, 1);
    if (pane.activePanel === tabId) pane.activePanel = pane.tabs[Math.min(i, pane.tabs.length - 1)]?.id;
    this.#afterTabRemoved(pane, tabId); // the last tab takes its pane with it
    this.#commit();
    this.#announceClosed(closed);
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
   * focused pane (`first`: the layout's first pane). `state` is merged into the tab's state (the panel is
   * remounted to pick it up). Returns whether the panel is shown (false when locked and not in the layout).
   */
  reveal(panelId, { state, first = false } = {}) {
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
      return true;
    }
    let target = !first && this.focusPane && this.#find(this.focusPane)?.node;
    if (!target || target.type !== 'pane') this.#walk(this.tree, (n) => !target && n.type === 'pane' && (target = n));
    if (!target || this.locked) return false;
    this.addTab(target.id, panelId, state);
    return true;
  }

  toggleSolo(paneId) {
    this.solo = this.solo === paneId ? null : paneId;
    this.render();
  }

  /** zone: 'strip' | 'center' | 'left' | 'right' | 'top' | 'bottom' */
  moveTab(tabId, targetPaneId, zone = 'center', index = null) {
    if (this.locked) return;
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

  /** On a narrow screen (styles.css) a horizontal split, and a vertical split that contains one, stacks its children
   *  as full-height sections, so its splitter has no proportional height to drag. */
  #stackedOnNarrow(node) {
    if (!stackQuery.matches) return false;
    if (node.direction === 'horizontal') return true;
    let hasHorizontal = false;
    this.#walk(node, (n) => n.type === 'split' && n.direction === 'horizontal' && (hasHorizontal = true));
    return hasHorizontal;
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
    const menuKept = keepMenu();
    const focused = document.activeElement;
    const keepFocus = focused && focused !== document.body && this.root.contains(focused) ? focused : null;
    const alive = new Set();
    this.#walk(this.tree, (n) => n.type === 'pane' && n.tabs.forEach((t) => alive.add(t.id)));
    this.#syncNode(this.root, this.tree, 0);
    this.#trim(this.root, 1);
    for (const [id, host] of this.hosts) {
      if (alive.has(id)) continue;
      host.mo?.disconnect();
      host.mo = null;
      this.#unmount(host);
      host.el.remove();
      this.hosts.delete(id);
    }
    this.#pruneDom();
    this.root.className = cx('workspace', this.mode === 'tabs' ? 'mode-tabs' : 'mode-tiles', this.solo && 'has-solo', this.locked && 'locked');
    this.#markFocusedUsed();
    menuKept();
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
      if (this.locked) return;
      const n = this.#find(node.id)?.node;
      if (!n || this.#stackedOnNarrow(n)) return;
      n.ratio = 0.5;
      this.#commit();
    });
    return { kind: 'split', el, a, b, bar };
  }

  #syncSplit(meta, node) {
    const { el, a, b, bar } = meta;
    el.className = `split split-${node.direction}`;
    a.style.setProperty('--split-ratio', node.ratio);
    b.style.setProperty('--split-ratio', 1 - node.ratio);
    const shown = node.direction === 'horizontal' && stackQuery.matches ? 'vertical' : node.direction;
    bar.setAttribute('aria-orientation', shown === 'horizontal' ? 'vertical' : 'horizontal');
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
    // Solo (maximize) hides every other pane with CSS; those panels are not on screen either.
    const paneVisible = !this.solo || this.solo === node.id;
    for (let i = 0; i < node.tabs.length; i++) {
      const tab = node.tabs[i];
      const host = this.#host(tab);
      host.el.hidden = tab.id !== active.id;
      // A tab behind another one stays mounted (its bindings must survive) but is silenced: no bus
      // subscription, KV watch or backend listener of its panel runs while nobody can see it.
      host.suspended = !paneVisible || tab.id !== active.id;
      this.#applySuspension(host);
      this.#place(meta.hosts, host.el, i);
    }
    this.#trim(meta.hosts, node.tabs.length);

    const sig = [
      this.mode,
      this.locked,
      this.solo === node.id,
      node.activePanel,
      ...node.tabs.map((t) => {
        const def = this.opts.getPanelDef(t.panel);
        return `${t.id}:${t.panel}:${def?.title ?? (t.panel != null ? this.#missingLabel(t.panel) : '')}:${def?.icon ?? ''}`;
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
    if (this.locked) return;
    const node = this.#find(nodeId)?.node;
    if (!node || e.button !== 0 || this.#stackedOnNarrow(node)) return;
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
      const ratio = Math.min(1 - min, Math.max(min, pos / total));
      drag.ratio = ratio;
      const now = this.#find(nodeId)?.node; // another station's edit replaces the tree during the drag
      if (now) now.ratio = ratio;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        a.style.setProperty('--split-ratio', ratio);
        b.style.setProperty('--split-ratio', 1 - ratio);
      });
    };
    const end = () => {
      bar.removeEventListener('pointermove', move);
      bar.removeEventListener('pointerup', up);
      bar.removeEventListener('pointercancel', up);
      bar.classList.remove('dragging');
      document.body.classList.remove('resizing', 'resizing-h', 'resizing-v');
      this.#splitterDrag = null;
    };
    const up = () => {
      end();
      this.#saveSoon();
    };
    const drag = (this.#splitterDrag = { nodeId, ratio: node.ratio, end });
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', up);
    bar.addEventListener('pointercancel', up);
  }

  /** The panel's role as its hint in the picker, when it is one the shell names (`role.<id>`). */
  #roleTitle(d) {
    return d.role && ROLES.has(d.role) ? t(`role.${d.role}`) : null;
  }

  /**
   * The panel catalog grouped by extension, so the panels one extension offers sit together under its name
   * (in the catalog's order: by extension, then panel title).
   */
  #groups() {
    const groups = new Map();
    for (const def of this.opts.getPanels()) {
      const g = def.group ?? def.extension ?? t('group.panels');
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(def);
    }
    return groups;
  }

  /**
   * Pane menu = [split ◫ ⊟ · maximize · close] then the panel list. Tiling: a button showing the
   * panel icon + title. Docking: the tab's own context menu (right-click, or the menu key).
   */
  #menuItems(node, tab) {
    const solo = this.solo === node.id;
    const locked = this.locked;
    return [
      {
        row: [
          { icon: 'splitH', title: t('engine.splitH'), disabled: locked, onClick: () => this.splitPane(node.id, 'horizontal') },
          { icon: 'splitV', title: t('engine.splitV'), disabled: locked, onClick: () => this.splitPane(node.id, 'vertical') },
          { icon: solo ? 'restore' : 'maximize', title: t(solo ? 'engine.restore' : 'engine.maximize'), active: solo, onClick: () => this.toggleSolo(node.id) },
          { icon: 'close', title: t('engine.close'), danger: true, disabled: locked, onClick: () => this.closePane(node.id) },
        ],
      },
      ...[...this.#groups()].flatMap(([g, defs]) => [
        { group: g },
        ...defs.map((d) => ({ icon: d.icon ?? 'panel', label: d.title, hint: this.#roleTitle(d), title: d.description ?? '', keywords: d.keywords, active: d.id === tab.panel, disabled: locked, onClick: () => this.setPanel(node.id, tab.id, d.id) })),
      ]),
    ];
  }

  #openStackMenu(e, node) {
    openMenu(
      e.currentTarget,
      node.tabs.map((tab, i) => {
        const def = this.opts.getPanelDef(tab.panel);
        const unknown = !def && tab.panel != null;
        return {
          icon: def?.icon ?? (unknown ? 'panel' : 'empty'),
          label: def?.title ?? (unknown ? t('engine.unavailable', { id: this.#missingLabel(tab.panel) }) : t('engine.emptyTab')),
          hint: `${i + 1}`,
          active: tab.id === node.activePanel,
          onClick: () => this.activateTab(node.id, tab.id),
        };
      }),
      { fromKeyboard: e.detail === 0 },
    );
  }

  #openMenu(e, node, tab) {
    openMenu(e.currentTarget, this.#menuItems(node, tab), { fromKeyboard: e.type === 'keydown', search: { placeholder: t('engine.searchPanels') } });
  }

  /** The header/tab label of a panel the catalog does not offer: its own name when known, else its id. */
  #missingLabel(panelId) {
    return this.opts.describeMissing?.(panelId)?.title ?? panelId;
  }

  #panelMenu(node, active) {
    const def = this.opts.getPanelDef(active.panel);
    const unknown = !def && active.panel != null; // null = the empty pane's picker
    const solo = this.solo === node.id;
    const open = (e) => this.#openMenu(e, node, active);
    return button(
      {
        class: cx('panel-menu', unknown && 'missing', solo && 'solo'),
        title: `${t('engine.panelType')} · ${t('engine.paneMenu')}`,
        'aria-haspopup': 'menu',
        onclick: open,
      },
      span({ class: 'pm-ico' }, iconEl(def?.icon ?? (unknown ? 'panel' : 'empty'), { size: 13 })),
      span({ class: 'pm-title' }, def?.title ?? (unknown ? t('engine.unavailable', { id: this.#missingLabel(active.panel) }) : t('engine.emptyTab'))),
    );
  }

  #paneHeader(node, active) {
    const idx = node.tabs.indexOf(active);
    if (this.mode === 'tabs') return div({ class: 'pane-header' }, this.#toolbarSlot());
    return div(
      { class: 'pane-header' },
      div(
        { class: 'pane-lead' },
        this.#panelMenu(node, active),
        node.tabs.length > 1
          ? button(
              {
                class: 'hdr-btn tab-cycle',
                title: t('engine.stacked', { n: node.tabs.length }),
                'aria-haspopup': 'menu',
                // The panels stacked in this area, by name: tiling shows one at a time, so the list is how the
                // others are found (the cycle commands, nextTab/prevTab, still step through them by key).
                onclick: (e) => this.#openStackMenu(e, node),
              },
              `${idx + 1}/${node.tabs.length}`,
            )
          : null,
      ),
      this.#toolbarSlot(),
    );
  }

  #tabRow(node, active) {
    const clearDrop = () => this.root.querySelectorAll('.drop-overlay.show, .tab.drop-before').forEach((x) => x.classList.remove('show', 'drop-before'));
    const tabs = node.tabs.map((tab, i) => {
      const def = this.opts.getPanelDef(tab.panel);
      const unknown = !def && tab.panel != null; // null = the empty pane's picker
      const label = def?.title ?? (unknown ? t('engine.unavailable', { id: this.#missingLabel(tab.panel) }) : t('engine.emptyTab'));
      const tabEl = div(
        {
          class: cx('tab', tab === active && 'active', unknown && 'missing'),
          role: 'tab',
          draggable: !this.locked,
          title: tab.panel ?? t('engine.emptyTab'),
          'data-tab': tab.id,
          'aria-selected': String(tab === active),
          onclick: (e) => {
            // A click on another tab only switches to it; a left-click on the tab already shown opens its menu.
            if (node.activePanel !== tab.id) return void this.activateTab(node.id, tab.id);
            if (e.button === 0) this.#openMenu(e, node, tab);
          },
          onauxclick: (e) => e.button === 1 && this.closeTab(node.id, tab.id),
          onkeydown: (e) => {
            if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return;
            e.preventDefault();
            this.#openMenu(e, node, tab);
          },
          ondragstart: (e) => {
            if (this.locked) {
              e.preventDefault();
              return;
            }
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
            if (this.locked || !this.dragTab) return;
            e.preventDefault();
            e.stopPropagation();
            tabEl.classList.add('drop-before');
          },
          ondragleave: () => tabEl.classList.remove('drop-before'),
          ondrop: (e) => {
            if (this.locked || !this.dragTab) return;
            e.preventDefault();
            e.stopPropagation();
            this.moveTab(this.dragTab, node.id, 'strip', i);
          },
        },
        span({ class: 'tab-ico' }, iconEl(def?.icon ?? (unknown ? 'panel' : 'empty'), { size: 12 })),
        span({ class: 'tab-title' }, label),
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
      contextMenu(tabEl, () => this.#menuItems(node, tab), { search: { placeholder: t('engine.searchPanels') } });
      return tabEl;
    });
    return div(
      { class: 'pane-tabs' },
      div(
        {
          class: 'tab-strip',
          role: 'tablist',
          ondragover: (e) => !this.locked && this.dragTab && e.preventDefault(),
          ondrop: (e) => {
            if (this.locked || !this.dragTab) return;
            e.preventDefault();
            this.moveTab(this.dragTab, node.id, 'strip', node.tabs.length);
          },
        },
        tabs,
      ),
      button({ class: 'hdr-btn tab-add', title: t('engine.addTab'), 'aria-label': t('engine.addTab'), onclick: (e) => this.#openPicker(e.currentTarget, (id) => this.addTab(node.id, id), e.detail === 0) }, iconEl('plus', { size: 13 })),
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
      if (this.locked || !this.dragTab) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      zone = calc(e);
      overlay.dataset.zone = zone;
      overlay.classList.add('show');
    });
    body.addEventListener('dragleave', (e) => !body.contains(e.relatedTarget) && overlay.classList.remove('show'));
    body.addEventListener('drop', (e) => {
      if (this.locked || !this.dragTab) return;
      e.preventDefault();
      overlay.classList.remove('show');
      this.moveTab(this.dragTab, paneId, zone);
    });
  }

  #openPicker(anchor, onPick, fromKeyboard = false) {
    if (this.locked) return;
    openMenu(
      anchor,
      [...this.#groups()].flatMap(([g, defs]) => [{ group: g }, ...defs.map((d) => ({ icon: d.icon ?? 'panel', label: d.title, hint: this.#roleTitle(d), title: d.description ?? '', keywords: d.keywords, onClick: () => onPick(d.id) }))]),
      { fromKeyboard, search: { placeholder: t('engine.searchPanels') } },
    );
  }

  #onKey = (e) => {
    const a = document.activeElement;
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(a?.tagName ?? '') || a?.isContentEditable;
    if (e.key === 'Escape' && this.solo && !typing && !pickerMenuOpen() && !e.defaultPrevented) {
      this.solo = null;
      this.render();
    }
  };

  // ───────────────────────── panel hosts & error boundary ─────────────────────────

  /**
   * A hidden host's panel delivers nothing: its ctx suspends the panel's bus subscriptions and KV
   * watches and stops calling its backend listeners; resuming replays KV state and the backend record,
   * so the tab is current the moment it is shown. The host is never unmounted for this (hidden panels
   * keep their VanJS bindings and their DOM, see `#syncPane`).
   */
  #applySuspension(host, { force = false } = {}) {
    const on = !!host.suspended;
    if (!force && host.suspendState === on) return;
    host.suspendState = on;
    const ctx = host.instance?.ctx;
    if (!ctx?.setSuspended) return;
    try {
      ctx.setSuspended(on);
    } catch (err) {
      this.#runtimeError(host, err);
    }
  }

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
        mo: null,
        suspended: false,
        suspendState: false,
      };
      host.mo = new MutationObserver(() => host.toolbar.parentElement && this.#fitSoon(host.toolbar.parentElement));
      host.mo.observe(host.toolbar, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
      this.hosts.set(tab.id, host);
      this.#mount(host);
    } else {
      host.tab = tab;
      if (host.panelId !== tab.panel) {
        this.#unmount(host);
        host.panelId = tab.panel;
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
    if (host.panelId == null) {
      host.status = 'empty';
      host.rev = null;
      host.el.replaceChildren(this.#pickerCard(host));
      return;
    }
    const def = this.opts.getPanelDef(host.panelId);
    if (!def) {
      host.status = 'missing';
      host.rev = null;
      // The page says why (a disabled extension, one not installed…) and offers the fix; replacing the panel is
      // the last resort, since it edits the layout every station shares.
      const why = this.opts.describeMissing?.(host.panelId) ?? null;
      const actions = (why?.actions ?? []).map((a) =>
        button({ type: 'button', class: cx('sc-btn sc-btn-sm', a.primary && 'sc-btn-primary'), onclick: a.onClick }, a.label),
      );
      host.el.replaceChildren(
        this.#card(
          'missing',
          t('engine.missingTitle'),
          why?.message ?? t('engine.missingMsg', { id: host.panelId }),
          ...actions,
          button({ type: 'button', class: 'sc-btn sc-btn-sm sc-btn-ghost', disabled: this.locked, title: this.locked ? t('engine.lockedHint') : '', onclick: () => this.#replaceWithEmpty(host) }, t('engine.choose')),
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

    const container = div({ class: 'panel-root', 'data-panel': def.id, 'data-extension': def.extension ?? 'shell' });
    host.el.replaceChildren(container);
    const ctx = this.#createContext(host, def, container);
    try {
      const mount = mod.mount;
      if (typeof mount !== 'function') throw new TypeError(`module for "${def.id}" does not export mount(container, ctx)`);
      const ret = await mount(container, ctx);
      if (host.token !== token) return this.#teardown({ mod, ctx, ret, container });
      host.instance = { mod, ctx, ret, container };
      host.status = 'mounted';
      this.#applySuspension(host, { force: true }); // a hidden tab mounts already suspended
      this.#markFocusedUsed(); // async mounts finish after render(); the focused pane's panel may just have appeared
    } catch (err) {
      this.#teardown({ mod, ctx, ret: null, container });
      if (host.token === token) this.#showError(host, err, 'mount');
    }
  }

  /** The picker an empty pane (a tab with no panel) shows: headline plus one button per panel. */
  #pickerCard(host) {
    const grid = div(
      { class: 'pane-picker-grid' },
      ...[...this.#groups()].flatMap(([group, defs]) =>
        defs.map((d) =>
          button(
            { class: 'pane-picker-item', 'data-panel': d.id, title: d.description ?? '', onclick: () => this.#replaceWith(host.tabId, d.id) },
            span({ class: 'pane-picker-ico' }, iconEl(d.icon ?? 'panel', { size: 18 })),
            span({ class: 'pane-picker-name' }, d.title),
            span({ class: 'pane-picker-group' }, [this.#roleTitle(d), group].filter(Boolean).join(' · ')),
          ),
        ),
      ),
    );
    return div(
      { class: 'pane-picker' },
      div({ class: 'pane-picker-head' }, div({ class: 'pane-picker-title' }, t('empty.title')), div({ class: 'pane-picker-sub' }, t('empty.sub'))),
      grid,
    );
  }

  #replaceWithEmpty(host) {
    this.#replaceWith(host.tabId, null);
  }

  #replaceWith(tabId, panelId) {
    if (this.locked) return;
    const f = this.#findTab(tabId);
    if (f) this.setPanel(f.pane.id, tabId, panelId);
  }

  #createContext(host, def, container) {
    const disposers = new Set();

    // Header API: items go into this panel's slot in the pane header (see docs/extensions.md "Header API").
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
      // `pin`: stays in view when the header is too narrow (the transport); the promoted and panic buttons always do.
      addButton: ({ icon, label, title, onClick, variant, active = false, disabled = false, confirm = false, pin = variant === 'go' || variant === 'danger' } = {}) => {
        const ico = span({ class: 'tb-ico' }, icon ? iconEl(icon, { size: 12 }) : '');
        const lbl = span({ class: 'tb-label' }, label ?? '');
        const handle = {};
        const b = add(
          button(
            { class: cx('tb-btn', variant && `tb-${variant}`, pin && 'pin', active && 'active'), title: title ?? label ?? '', disabled, ...(confirm ? {} : { onclick: (e) => safe(onClick)(e, handle) }) },
            ico,
            lbl,
          ),
        );
        if (confirm) confirmable(b, { onConfirm: () => safe(onClick)({ preventDefault() {} }, handle) });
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
            class: cx('sc-input', grow && 'grow', mono && 'mono'),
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
        // A dropdown used with the pointer (`data-pointer`, public/commands.js) gives the focus back to its panel after
        // a choice: a stray letter must not choose another channel. From the keyboard it keeps it, for the arrows.
        const el = add(
          select({
            class: 'tb-select',
            title,
            onchange: () => {
              if ('pointer' in el.dataset) {
                el.blur();
                markUsed(container);
              }
              safe(onChange)(el.value);
            },
          }),
        );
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
      addSpacer: () => add(span({ class: 'tb-spacer' })),
      add,
    };

    let suspendState = false;
    let suspendGen = 0;
    const suspendHooks = new Set();
    const ctx = {
      instanceId: host.tabId,
      container,
      header,
      // Hidden-for-now (an inactive tab): the panel's own controls still work, but nothing is delivered.
      // Panels may use this (or `onSuspend`) for their own timers; the automatic part lives in the ctx.
      suspended: suspendState,
      onSuspend: (fn) => {
        suspendHooks.add(fn);
        ctx.addDisposer(() => suspendHooks.delete(fn));
        return () => suspendHooks.delete(fn);
      },
      setSuspended: (on) => {
        on = !!on;
        if (suspendState === on) return;
        suspendState = on;
        ctx.suspended = on;
        // Hooks run on a microtask: this is called from render(), and a panel's replay must not
        // re-enter the engine mid-render. Microtasks still run before the frame is painted, so a
        // resumed tab is up to date in the same frame.
        const gen = ++suspendGen;
        queueMicrotask(() => {
          if (gen !== suspendGen) return; // flipped again meanwhile
          for (const fn of [...suspendHooks]) {
            try {
              fn(on);
            } catch (err) {
              this.#runtimeError(host, err);
            }
          }
        });
      },
      state: {
        get: () => structuredClone(host.tab.state ?? {}),
        set: (patch) => {
          host.tab.state = { ...(host.tab.state ?? {}), ...patch };
          this.#saveSoon();
        },
      },
      reportError: (err) => this.#runtimeError(host, err),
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
    safely(() => (typeof r === 'function' ? r() : undefined), 'cleanup');
    safely(() => inst.ctx?.dispose(), 'dispose');
  }

  #unmount(host) {
    host.token = null;
    const inst = host.instance;
    host.instance = null;
    host.suspendState = false; // the next ctx starts unsuspended; #mount reapplies the host's state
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
          button({ class: 'sc-btn sc-btn-primary sc-btn-sm', onclick: () => this.reloadHost(host.tabId) }, t('engine.reloadPanel')),
          button({ class: 'sc-btn sc-btn-sm', onclick: () => this.#replaceWithEmpty(host) }, t('engine.choose')),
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
        button({ class: 'sc-btn sc-btn-xs', onclick: () => this.reloadHost(host.tabId) }, t('engine.reload')),
        button({ class: 'sc-btn sc-btn-xs sc-btn-ghost', title: t('engine.dismiss'), onclick: () => strip.remove() }, iconEl('close', { size: 12 })),
      );
      host.el.prepend(strip);
    }
    strip.querySelector('.rt-msg').textContent = `${err?.message ?? err}${host.errors > 1 ? `  (×${host.errors})` : ''}`;
  }
}
