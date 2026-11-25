/**
 * Shell host (VanJS): system bar, layout tabs, extension manager, and the
 * wiring between the bus, the panel registry and the layout engine.
 */
import van from 'vanjs-core';
import { bus } from '@studio/bus';
import * as uiKit from '@studio/ui-kit';
import { cx } from '@studio/ui-kit';
import { LayoutEngine, emptyPane } from '@studio/layout-engine';
import * as i18n from '@studio/i18n';
import * as actions from '@studio/actions';
import { createExtendContext, extensionsReady, getPanelDef, getPanels, loadPanelModule, onRegistryChange, registry, registryReady, wireActions } from './panel-ctx.js';
import { onEvents } from '@studio/events';
import { extensionInfo, extensionList, onExtensionsChange } from './extensions.js';
import { createPresence } from './presence.js';
import { announce, toast } from './toast.js';

const { t, localized, locale } = i18n;
await i18n.loadCatalogs('shell', '/', Object.keys(i18n.LANGUAGES));
document.title = t('app.title');

const { div, nav, span, button, a: link } = van.tags;
const store = {
  get: (k, d) => {
    try {
      return localStorage.getItem(k) ?? d;
    } catch {
      return d;
    }
  },
  set: (k, v) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* private mode */
    }
  },
};

// ───────────────────────── reactive state ─────────────────────────

const busStatus = van.state(bus.status);
const latency = van.state(null);
const clock = van.state(bus.clock);
const server = van.state(null);
const mode = van.state(store.get('studio.mode', 'tiles') === 'tabs' ? 'tabs' : 'tiles');
const presetId = van.state(store.get('studio.preset', 'td-desk'));
const layouts = van.state([]); // sorted layout records
const extensions = van.state([]); // sorted extension records
const clientName = van.state(store.get('studio.name', ''));
const presenceList = van.state([]);
let presence = null;

const layoutMap = new Map();
const extMap = new Map();
let booted = false;
let presetMissing = false;

// ───────────────────────── global errors ─────────────────────────

const extFromStack = (s) => /\/ext\/([^/]+)\//.exec(String(s ?? ''))?.[1];
window.addEventListener('error', (e) => {
  const ext = extFromStack(e.filename) ?? extFromStack(e.error?.stack);
  if (ext) toast(t('toast.extError', { ext, msg: e.message }), 'error');
});
window.addEventListener('unhandledrejection', (e) => {
  const ext = extFromStack(e.reason?.stack);
  if (ext) toast(t('toast.extError', { ext, msg: e.reason?.message ?? e.reason }), 'error');
});

// ───────────────────────── panels ─────────────────────────
// The panel catalog, module loading and the panel ctx contract live in panel-ctx.js, shared with
// the panel page (panel.html). Registry changes come through onRegistryChange.

/** Open a URL in a Web panel (an existing one, or a new tab in the focused pane). */
const openUrl = (url) => engine.reveal('shell/web', { state: { url } });
const openExtensionManager = () => engine.reveal('shell/extensions');

// ───────────────────────── layouts ─────────────────────────

const engine = new LayoutEngine(document.getElementById('workspace'), {
  getPanelDef,
  getPanels,
  loadPanelModule,
  extendContext: createExtendContext({ shell: { openExtensionManager, openUrl, get mode() { return mode.val; } } }),
  onChange: saveLayout,
});

let saveTimer = null;
let savePending = null;
const sentJson = [];
const storedJson = new Map(); // layout id → JSON of the tree last seen in / sent to KV (unchanged trees aren't re-sent)

function saveLayout(tree) {
  const id = presetId.val;
  const layout = layoutMap.get(id);
  if (!layout) return;
  layout.tree = tree;
  clearTimeout(saveTimer);
  savePending = () => {
    saveTimer = savePending = null;
    const json = JSON.stringify(tree);
    if (json === storedJson.get(id)) return; // e.g. panels re-setting the same state on mount
    storedJson.set(id, json);
    sentJson.push(json);
    if (sentJson.length > 20) sentJson.shift();
    bus.kv.put(`layout.${id}`, { ...layout, tree, updated: Date.now() }).catch((err) => toast(t('layouts.notSaved', { error: err.message }), 'error'));
  };
  saveTimer = setTimeout(savePending, 250);
}

const flushSave = () => savePending?.();
// Built-in layouts that were never renamed (no `i18n` field at all) also get a name from the shell catalog.
const layoutName = (l) => {
  if (l?.builtIn && l.i18n === undefined) {
    const key = `layout.${l.id}`;
    const v = t(key);
    if (v !== key) return v;
  }
  return localized(l, 'name') ?? l?.id;
};
const sortLayouts = () => [...layoutMap.values()].sort((a, b) => (a.order ?? 99) - (b.order ?? 99) || a.name.localeCompare(b.name));
// The tab strip re-renders when this changes; echoes of our own saves (new record objects with the
// same ids, names and order) must not rebuild it — focus and in-place renames live in there.
const layoutSig = (list) => list.map((l) => `${l.id}\u0000${layoutName(l)}`).join('\u0001');

// Panels removed or renamed in newer versions → their replacement (saved layouts keep working).
const OUTPUT_PANELS = {
  'lyrics/output': '/ext/lyrics/output.html',
  'scripture/output': '/ext/bible/output.html',
  'bible/output': '/ext/bible/output.html',
};
const RENAMED_PANELS = {
  'shell/shortcuts': 'shell/actions',
  'dmx-lighting/faders': 'dmx/faders',
  'scripture/operator': 'bible/operator',
};
function migrate(tree) {
  const walk = (n) => {
    if (n?.type === 'split') return { ...n, a: walk(n.a), b: walk(n.b) };
    if (n?.type !== 'pane') return n;
    const fix = (tab) => {
      const output = OUTPUT_PANELS[tab.panel];
      if (output) return { ...tab, panel: 'shell/web', state: { ...(tab.state ?? {}), url: output, aspect: true } };
      if (RENAMED_PANELS[tab.panel]) return { ...tab, panel: RENAMED_PANELS[tab.panel] };
      // Panel state that named an old extension: a Web panel URL, or a saved filter.
      if (!tab.state) return tab;
      const state = { ...tab.state };
      let changed = false;
      if (state.filter === 'dmx-lighting') {
        state.filter = 'dmx';
        changed = true;
      }
      if (state.filter === 'scripture') {
        state.filter = 'bible';
        changed = true;
      }
      if (typeof state.url === 'string' && state.url.includes('/extensions/')) {
        state.url = state.url.replaceAll('/extensions/', '/ext/');
        changed = true;
      }
      if (typeof state.url === 'string' && state.url.includes('/ext/scripture/')) {
        state.url = state.url.replaceAll('/ext/scripture/', '/ext/bible/');
        changed = true;
      }
      return changed ? { ...tab, state } : tab;
    };
    return { ...n, tabs: (n.tabs ?? []).map(fix) };
  };
  return walk(tree);
}

// Every layout has its own URL: /<layout id>. Bare / opens the last used layout.
const layoutFromUrl = () => decodeURIComponent(location.pathname.replace(/^\/+|\/+$/g, ''));
const layoutUrl = (id) => `/${encodeURIComponent(id)}`;

function applyPreset(id, { push = true } = {}) {
  flushSave();
  const layout = layoutMap.get(id) ?? sortLayouts()[0];
  presetMissing = !layout;
  if (!layout) return engine.setTree(emptyPane());
  presetId.val = layout.id;
  presence?.setLayout(layout.id);
  store.set('studio.preset', layout.id);
  if (location.pathname !== layoutUrl(layout.id)) history[push ? 'pushState' : 'replaceState']({ layout: layout.id }, '', layoutUrl(layout.id) + location.search + location.hash);
  const tree = migrate(layout.tree);
  engine.setTree(tree);
  // Persist a migrated layout once, so the next station does not have to translate the old ids again.
  if (JSON.stringify(tree) !== JSON.stringify(layout.tree)) saveLayout(tree);
}

window.addEventListener('popstate', () => {
  const id = layoutFromUrl();
  if (id && id !== presetId.val && layoutMap.has(id)) applyPreset(id, { push: false });
});

const slugify = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'layout';

async function saveAs() {
  const current = layoutMap.get(presetId.val);
  const name = prompt(t('layouts.promptSaveAs'), t('layouts.copyName', { name: current ? layoutName(current) : t('layouts.defaultName') }))?.trim();
  if (!name) return;
  let id = slugify(name);
  for (let i = 2; layoutMap.has(id); i++) id = `${slugify(name)}-${i}`;
  const layout = { id, name, order: 50, tree: engine.getTree(), updated: Date.now() };
  flushSave();
  try {
    layoutMap.set(id, layout);
    await bus.kv.put(`layout.${id}`, layout);
    applyPreset(id);
  } catch (err) {
    toast(t('layouts.saveFailed', { error: err.message }), 'error');
  }
}

function renameLayout(layout, name) {
  if (!name || name === layoutName(layout)) return;
  flushSave();
  // A custom name replaces the built-in translations.
  bus.kv.put(`layout.${layout.id}`, { ...layoutMap.get(layout.id), name, i18n: null, updated: Date.now() }).catch((err) => toast(err.message, 'error'));
}

async function deleteLayout(layout) {
  if (layoutMap.size <= 1 || !confirm(t('layouts.confirmDelete', { name: layoutName(layout) }))) return;
  clearTimeout(saveTimer);
  savePending = null;
  await bus.kv.delete(`layout.${layout.id}`).catch((err) => toast(err.message, 'error'));
}

function setMode(m) {
  mode.val = m;
  store.set('studio.mode', m);
  document.body.dataset.mode = m;
  engine.setMode(m);
}

// ───────────────────────── actions ─────────────────────────
// The registry of what an operator can do (public/actions.js). Extension backends register theirs at runtime
// (KV action.<ext>.<id>), the layout engine defines the pane ones, and the shell defines the rest below. Keys
// are bindings of actions, stored as overrides in KV keymap (shared by all stations).
wireActions();

// ───────────────────────── events ─────────────────────────
// One shape for everything that happens (public/events.js): a warn/error event from any backend, or from the hub
// (a crashed driver), is toasted on every station.
onEvents(bus, 'event.>', (event, { origin, name }) => {
  if (event.level === 'info') return;
  const who = localized(extensionInfo(origin), 'name') ?? origin;
  toast(`${who}: ${event.message ?? event.code ?? name}`, event.level);
});

function shellAction(id, titleKey, title, fn, { keys = [], titleParams, group = 'Shell' } = {}) {
  actions.define({ id, title, titleKey, titleParams, group, keys, scope: 'global' });
  return actions.handle(id, fn);
}
for (let n = 1; n <= 9; n++) shellAction(`shell.layout${n}`, 'sc.layout', `Layout ${n}`, () => layouts.val[n - 1] && applyPreset(layouts.val[n - 1].id), { keys: [`alt+${n}`], titleParams: { n } });
const stepLayout = (delta) => {
  const all = layouts.val;
  if (all.length) applyPreset(all[(all.findIndex((l) => l.id === presetId.val) + delta + all.length) % all.length].id);
};
shellAction('shell.layoutNext', 'sc.layoutNext', 'Next layout', () => stepLayout(1));
shellAction('shell.layoutPrev', 'sc.layoutPrev', 'Previous layout', () => stepLayout(-1));
shellAction('shell.mode', 'sc.mode', 'Toggle tiling / docking', () => setMode(mode.val === 'tabs' ? 'tiles' : 'tabs'));
shellAction('shell.language', 'sc.language', 'Switch language', () => i18n.setLocale(langs[(langs.indexOf(locale.val) + 1) % langs.length]));
shellAction('shell.fullscreen', 'sc.fullscreen', 'Toggle full screen', () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.()));

// One "Open panel" action per panel (built-in and from extensions), so any panel is reachable by keyboard.
const openActions = new Map(); // action id → handler release
function syncOpenActions() {
  const defs = getPanels().filter((d) => d.id && d.id !== 'shell/empty');
  const wanted = new Set(defs.map((d) => `open.${d.id}`));
  for (const [id, off] of openActions) {
    if (wanted.has(id)) continue;
    off();
    actions.undefine(id);
    openActions.delete(id);
  }
  for (const d of defs) {
    const id = `open.${d.id}`;
    if (openActions.has(id)) continue;
    actions.define({ id, title: `Open panel: ${d.id}`, titleKey: 'sc.openPanel', openPanel: d.id, group: 'Panels', keys: [], scope: 'global' });
    openActions.set(id, actions.handle(id, () => engine.reveal(d.id)));
  }
}
syncOpenActions();

// ───────────────────────── who is here ─────────────────────────

const onPresence = () => {
  presenceList.val = presence?.list() ?? [];
  if (presence && clientName.val !== presence.name) clientName.val = presence.name;
};
presence = createPresence({ bus, layout: presetId.val, name: clientName.val, onChange: onPresence });
clientName.val = presence.name;
presence.start();

const setClientName = (value) => {
  presence.setName(value);
  clientName.val = presence.name;
};

/** Your editable name, then everyone else connected to the same layout. */
const WhoStrip = () => {
  const edit = (e) => {
    e.preventDefault();
    e.stopPropagation();
    uiKit.inlineEdit(e.currentTarget, { value: clientName.val, placeholder: t('who.namePlaceholder'), onCommit: setClientName });
  };
  const own = span(
    {
      class: () => cx('who-chip', 'me', !clientName.val && 'empty'),
      role: 'button',
      tabindex: '0',
      title: () => (clientName.val ? `${clientName.val} · ${t('who.edit')}` : t('who.edit')),
      'aria-label': t('who.edit'),
      onclick: edit,
      onkeydown: (e) => (e.key === 'Enter' || e.key === ' ') && edit(e),
    },
    span({ class: 'who-name' }, () => clientName.val || t('who.setName')),
  );
  return div({ class: 'who-strip', role: 'group', 'aria-label': () => t('who.region') }, own, () =>
    div(
      { class: 'who-items' },
      presenceList.val
        .filter((entry) => !entry.mine)
        .map((entry) => span({ class: 'who-chip', title: entry.name || t('who.unnamed') }, entry.name || t('who.unnamed'))),
    ),
  );
};

// ───────────────────────── system bar ─────────────────────────

const busText = (s) => t(`bus.${s}`);

// Tab order is the `order` field of each layout record. Reordering writes only the records whose order changed.
let draggingLayout = null;
let lastDragEnd = 0;
const clearDropMarks = () => document.querySelectorAll('.ltab.drop-before, .ltab.drop-after').forEach((el) => el.classList.remove('drop-before', 'drop-after'));

function reorderLayouts(dragId, targetId, after) {
  if (!dragId || !targetId || dragId === targetId) return false;
  const list = [...layouts.val];
  const from = list.findIndex((l) => l.id === dragId);
  if (from < 0) return false;
  const [moved] = list.splice(from, 1);
  let to = list.findIndex((l) => l.id === targetId);
  if (to < 0) return false;
  if (after) to++;
  list.splice(to, 0, moved);
  if (list.findIndex((l) => l.id === dragId) === from) return false;

  const changed = [];
  list.forEach((layout, i) => {
    const record = layoutMap.get(layout.id);
    if (!record) return;
    const order = i + 1;
    if (record.order !== order) {
      record.order = order;
      changed.push(record);
    }
  });
  layouts.val = list;
  for (const record of changed) {
    bus.kv.put(`layout.${record.id}`, { ...record, updated: Date.now() }).catch((err) => toast(t('layouts.notSaved', { error: err.message }), 'error'));
  }
  announce(t('layouts.moved', { name: layoutName(moved), n: list.findIndex((l) => l.id === dragId) + 1 }));
  return true;
}

const LayoutTabs = () =>
  nav(
    { class: 'ltabs', 'aria-label': () => t('layouts.aria') },
    () =>
      div(
        { class: 'ltabs-list', role: 'tablist' },
        layouts.val.map((l, i) => {
          const active = l.id === presetId.val;
          return link(
            {
              class: cx('ltab', active && 'active'),
              role: 'tab',
              href: layoutUrl(l.id), // real links: middle-click opens the layout in a new browser tab
              'aria-selected': String(active),
              draggable: 'true',
              'data-layout': l.id,
              title: `${active ? t('layouts.renameHint') : t('layouts.switchTo', { name: layoutName(l), n: i + 1 })}\n${t('layouts.dragHint')}`,
              onclick: (e) => {
                if (performance.now() - lastDragEnd < 250) return;
                if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
                e.preventDefault();
                if (!active) applyPreset(l.id);
              },
              ondblclick: (e) => {
                if (e.target.closest('.ltab-x')) return;
                // Rename in place: the tab name becomes an input; Enter or blur commits, Escape cancels.
                uiKit.inlineEdit(e.currentTarget.querySelector('.ltab-name'), { value: layoutName(l), onCommit: (name) => renameLayout(l, name) });
              },
              onkeydown: (e) => {
                if (!e.altKey || !e.shiftKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
                e.preventDefault();
                e.stopPropagation();
                const step = e.key === 'ArrowRight' ? 1 : -1;
                const at = layouts.val.findIndex((x) => x.id === l.id);
                const target = layouts.val[at + step];
                if (target && reorderLayouts(l.id, target.id, step > 0)) {
                  requestAnimationFrame(() => document.querySelector(`.ltab[data-layout="${CSS.escape(l.id)}"]`)?.focus());
                }
              },
              ondragstart: (e) => {
                if (e.target.closest('.ltab-x')) {
                  e.preventDefault();
                  return;
                }
                draggingLayout = l.id;
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', l.id);
                e.currentTarget.classList.add('dragging');
              },
              ondragend: (e) => {
                draggingLayout = null;
                lastDragEnd = performance.now();
                e.currentTarget.classList.remove('dragging');
                clearDropMarks();
              },
              ondragover: (e) => {
                if (!draggingLayout || draggingLayout === l.id) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                const r = e.currentTarget.getBoundingClientRect();
                const after = e.clientX > r.left + r.width / 2;
                e.currentTarget.classList.toggle('drop-after', after);
                e.currentTarget.classList.toggle('drop-before', !after);
              },
              ondragleave: (e) => e.currentTarget.classList.remove('drop-before', 'drop-after'),
              ondrop: (e) => {
                if (!draggingLayout) return;
                e.preventDefault();
                const after = e.currentTarget.classList.contains('drop-after');
                const from = draggingLayout;
                draggingLayout = null;
                lastDragEnd = performance.now();
                clearDropMarks();
                reorderLayouts(from, l.id, after);
              },
            },
            span({ class: 'ltab-name' }, layoutName(l)),
            active && layouts.val.length > 1
              ? span(
                  {
                    class: 'ltab-x',
                    role: 'button',
                    title: t('layouts.delete'),
                    onclick: (e) => {
                      e.stopPropagation();
                      deleteLayout(l);
                    },
                  },
                  uiKit.iconEl('close', { size: 11 }),
                )
              : null,
          );
        }),
      ),
    button({ class: 'ltab-add', title: () => t('layouts.add'), onclick: saveAs }, uiKit.iconEl('plus', { size: 13 })),
  );

const ModeToggle = () =>
  button(
    {
      class: 'sb-btn mode-btn',
      'aria-pressed': () => String(mode.val === 'tabs'),
      title: () => t(mode.val === 'tabs' ? 'mode.dockingTitle' : 'mode.tilingTitle'),
      onclick: () => setMode(mode.val === 'tabs' ? 'tiles' : 'tabs'),
    },
    () =>
      mode.val === 'tabs'
        ? uiKit.icon('tabs', { size: 15 })
        : uiKit.icon('tiles', { size: 15 }),
  );

const langs = Object.keys(i18n.LANGUAGES);
const LangToggle = () =>
  button(
    {
      class: 'sb-btn lang-btn',
      title: () => t('lang.title', { name: i18n.LANGUAGES[locale.val] }),
      'aria-label': () => t('lang.title', { name: i18n.LANGUAGES[locale.val] }),
      onclick: () => i18n.setLocale(langs[(langs.indexOf(locale.val) + 1) % langs.length]),
    },
    () => locale.val.toUpperCase(),
  );

const worstExt = () => {
  const list = extensions.val;
  if (list.some((x) => x.status === 'crashed' || x.status === 'unreachable')) return 'err';
  if (list.some((x) => x.status === 'restarting' || x.status === 'starting')) return 'warn';
  return list.length ? 'ok' : '';
};

const BusIcon = () =>
  div(
    {
      class: 'sb-icon bus-icon',
      role: 'status',
      'data-state': busStatus,
      'aria-label': () => busText(busStatus.val),
      title: () => {
        const s = server.val;
        return [
          `${busText(busStatus.val)}${latency.val != null && busStatus.val === 'online' ? ` · ${t('bus.rtt', { ms: latency.val.toFixed(1) })}` : ''}`,
          s ? `${s.host}:${s.port} (${t(s.mdns ? 'bus.mdnsOn' : 'bus.mdnsOff')})` : '',
          s?.addresses?.length ? t('bus.lan', { list: s.addresses.map((a) => `${a}:${s.port}`).join(', ') }) : '',
          s ? t('bus.runtime', { runtime: s.runtime, nats: s.nats?.server?.version ?? '?' }) : '',
          s?.nats ? t('bus.nats', { url: s.nats.url }) : '',
          s?.nats ? t('bus.natsKv', { bucket: s.nats.bucket }) : '',
          // The shared clock: how far this machine's clock is from the hub's, and how precisely that is known.
          clock.val.source === 'nats' && clock.val.rtt != null ? t('bus.clock', { offset: (bus.serverOffset >= 0 ? '+' : '') + bus.serverOffset.toFixed(1), err: (clock.val.rtt / 2).toFixed(1) }) : '',
        ]
          .filter(Boolean)
          .join('\n');
      },
    },
    uiKit.icon('bus', { size: 15 }),
  );

van.add(
  document.getElementById('sysbar'),
  div({ class: 'brand', title: () => t('brand.title') }, span({ class: 'brand-dot' }), 'STUDIO'),
  LayoutTabs(),
  div({ class: 'sb-right' }, WhoStrip(), ModeToggle(), LangToggle(), BusIcon()),
);
const workspaceEl = document.getElementById('workspace');
van.derive(() => (workspaceEl.dataset.offlineText = t('bus.offlineBanner')));

// ───────────────────────── bus & KV wiring ─────────────────────────

bus.on('status', (s) => {
  busStatus.val = s;
  document.body.classList.toggle('bus-offline', s !== 'online');
});
bus.on('latency', (ms) => (latency.val = ms));
bus.on('clock', (c) => (clock.val = c));
bus.on('hello', (s) => (server.val = s));

let registryTimer = null;
const scheduleRegistryRefresh = () => {
  if (!booted) return;
  clearTimeout(registryTimer);
  registryTimer = setTimeout(() => engine.refreshRegistry(), 60);
};
// The catalog in panel-ctx.js watches panel.> and ext.<id> (the extension record carries the name,
// translations, locales and rev its defs resolve against), and reports every change here.
onRegistryChange(() => {
  syncOpenActions();
  scheduleRegistryRefresh();
});

// Extensions: KV carries only their live status; the static manifest comes from /ext/<id>/manifest.json.
const priorStatus = new Map();
const refreshExtensions = () => {
  const list = extensionList();
  extMap.clear();
  for (const info of list) extMap.set(info.id, info);
  for (const info of list) {
    const prev = priorStatus.get(info.id);
    if (booted && prev && prev !== info.status) {
      const name = localized(info, 'name');
      if (info.status === 'crashed') toast(t('toast.crashed', { name }), 'error');
      else if (info.status === 'running' && (prev === 'restarting' || prev === 'crashed')) toast(t('toast.recovered', { name }), 'ok', 2500);
    }
    priorStatus.set(info.id, info.status);
  }
  for (const id of priorStatus.keys()) if (!extMap.has(id)) priorStatus.delete(id);
  extensions.val = list;
};
onExtensionsChange(refreshExtensions);
refreshExtensions();

let presetRetry = null;
const layoutWatch = bus.kv.watch('layout.>', (key, value) => {
  const id = key.slice('layout.'.length);
  if (value === undefined) {
    layoutMap.delete(id);
    storedJson.delete(id);
  } else {
    layoutMap.set(id, value);
    storedJson.set(id, JSON.stringify(value.tree));
  }
  const next = sortLayouts();
  if (layoutSig(next) !== layoutSig(layouts.val)) layouts.val = next;
  if (!booted) return;
  if (value === undefined) return id === presetId.val && applyPreset(layouts.val[0]?.id);
  if (presetMissing) {
    clearTimeout(presetRetry);
    presetRetry = setTimeout(() => applyPreset(layoutMap.has(layoutFromUrl()) ? layoutFromUrl() : store.get('studio.preset', id), { push: false }), 50);
    return;
  }
  if (id !== presetId.val) return;
  const json = storedJson.get(id);
  if (savePending || sentJson.includes(json)) return; // our own echo, or local edits win
  engine.setTree(migrate(value.tree));
});

// ───────────────────────── boot ─────────────────────────

setMode(mode.val);
bus.connect();
await Promise.race([Promise.all([registryReady, extensionsReady, layoutWatch.ready]), new Promise((r) => setTimeout(r, 3000))]);
booted = true;
{
  const fromUrl = layoutFromUrl();
  if (fromUrl && !layoutMap.has(fromUrl)) toast(t('layouts.unknown', { id: fromUrl }), 'warn');
  applyPreset(layoutMap.has(fromUrl) ? fromUrl : presetId.val, { push: false });
}
if (bus.status !== 'online') toast(t('bus.notReachable'), 'warn');

// Language switch: header bindings re-render by themselves; panels are remounted.
i18n.onLocaleChange(() => {
  document.title = t('app.title');
  engine.remountAll();
});

// Exposed for DevTools.
Object.assign(globalThis, { studio: { bus, engine, van, uiKit, i18n, registry, layouts: layoutMap, extensions: extMap } });
