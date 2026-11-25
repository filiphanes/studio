/**
 * panel.html — one panel as a page. The URL names the panel and carries its state:
 *
 *   /panel.html?panel=lyrics/operator
 *   /panel.html?panel=shell/web&url=/ext/lyrics/output.html&aspect=true
 *
 * Every query parameter besides `panel` becomes panel state (parsed as JSON when it parses, else a
 * string), and the URL follows the panel shown — switching panels in the pane's menu or with
 * ctx.replaceWith() rewrites it — so the address is shareable and reloadable: kiosk screens, spare
 * monitors, phone controllers. The panel runs with the same ctx as in the shell (bus, kv, header,
 * commands, files …).
 */
import van from 'vanjs-core';
import { bus } from '@studio/bus';
import * as i18n from '@studio/i18n';
import { LayoutEngine } from '@studio/layout-engine';
import { createExtendContext, getPanelDef, getPanels, loadPanelModule, onRegistryChange, wireCommands } from './panel-ctx.js';
import { toast } from './toast.js';

const { t } = i18n;
await i18n.loadCatalogs('shell', '/', Object.keys(i18n.LANGUAGES));

const PANE = 'p';
const TAB = 't';
const workspace = document.getElementById('workspace');

// ───────────────────────── the URL is the state ─────────────────────────

const readUrl = () => {
  const q = new URLSearchParams(location.search);
  const panel = q.get('panel') || 'shell/empty';
  const state = {};
  for (const [k, v] of q) {
    if (k === 'panel') continue;
    try {
      state[k] = JSON.parse(v);
    } catch {
      state[k] = v;
    }
  }
  return { panel, state: Object.keys(state).length ? state : undefined };
};

const writeUrl = ({ panel, state }) => {
  const q = new URLSearchParams();
  q.set('panel', panel);
  for (const [k, v] of Object.entries(state ?? {})) q.set(k, typeof v === 'string' ? v : JSON.stringify(v));
  history.replaceState(null, '', `${location.pathname}?${q}`);
};

const treeFor = ({ panel, state }) => ({ type: 'pane', id: PANE, tabs: [{ id: TAB, panel, ...(state ? { state } : {}) }], activePanel: TAB });

/** The tab shown: the first pane's active one (the page keeps one pane; the URL names that panel). */
const shownTab = (tree) => {
  let found = null;
  const walk = (n) => {
    if (found) return;
    if (n.type === 'split') return void (walk(n.a), walk(n.b));
    found = n.tabs.find((tb) => tb.id === n.activePanel) ?? n.tabs[0] ?? null;
  };
  walk(tree);
  return found;
};

const reflect = (tree) => {
  const tab = shownTab(tree);
  if (!tab) return;
  writeUrl({ panel: tab.panel, state: tab.state });
  document.title = `${getPanelDef(tab.panel)?.title ?? tab.panel} · STUDIO`;
};

// ───────────────────────── engine ─────────────────────────

const show = (where) => {
  writeUrl(where);
  engine.setTree(treeFor(where));
};

const engine = new LayoutEngine(workspace, {
  getPanelDef,
  getPanels,
  loadPanelModule,
  extendContext: createExtendContext({
    shell: {
      openExtensionManager: () => show({ panel: 'shell/extensions' }),
      openUrl: (url) => show({ panel: 'shell/web', state: { url } }),
      mode: 'tiles',
    },
  }),
  onChange: (tree) => reflect(tree),
});

// ───────────────────────── boot ─────────────────────────

van.derive(() => (workspace.dataset.offlineText = t('bus.offlineBanner')));
bus.on('status', (s) => document.body.classList.toggle('bus-offline', s !== 'online'));
wireCommands();
bus.connect();
// Extension panels mount when their registry record arrives (the engine shows "unavailable" until then).
let registryTimer = null;
onRegistryChange(() => {
  clearTimeout(registryTimer);
  registryTimer = setTimeout(() => engine.refreshRegistry(), 60);
});
i18n.onLocaleChange(() => engine.remountAll());

const start = readUrl();
engine.setTree(treeFor(start));
reflect(engine.getTree());
if (bus.status !== 'online') toast(t('bus.notReachable'), 'warn');

// Exposed for DevTools.
Object.assign(globalThis, { studio: { bus, engine, van, i18n } });
