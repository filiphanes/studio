/**
 * panel.html — one panel as a page. The URL names the panel and carries its state:
 *
 *   /panel.html?panel=lyrics/operator
 *   /panel.html?panel=shell/web&url=/n/lyrics/output.html&aspect=true
 *
 * Every query parameter besides `panel` becomes panel state (parsed as JSON when it parses, else a
 * string), and the URL follows the panel shown — switching panels in the pane's menu rewrites it — so
 * the address is shareable and reloadable: kiosk screens, spare monitors, phone controllers. The panel runs with the same ctx as in the shell (bus, kv, header,
 * commands, files …).
 *
 * `kiosk=true` is for a device in the hands of somebody who should have this one panel: no pane header, so no way to another
 * panel, no command keys, and no buttons that repair the show when the panel's extension is off. It keeps honest people where
 * they belong. It is no access control: the hub has none, and who edits the address has everything.
 */
import van from 'vanjs-core';
import { bus } from '@studio/bus';
import * as i18n from '@studio/i18n';
import { LayoutEngine } from '@studio/layout-engine';
import { panelQuery, readPanelQuery } from './panel-url.js';
import { createExtendContext, describeMissing, getPanelDef, getPanels, loadPanelModule, loadShellCatalogs, mountWorkspace } from './panel-ctx.js';

const { t } = i18n;
await loadShellCatalogs();

const PANE = 'p';
const TAB = 't';
const workspace = document.getElementById('workspace');

// ───────────────────────── the URL is the state ─────────────────────────

const start = readPanelQuery(location.search);
const { kiosk } = start; // for as long as the page is open: nothing on it leaves this panel

const writeUrl = ({ panel, state }) => {
  const q = panelQuery({ panel, state, kiosk });
  history.replaceState(null, '', q ? `${location.pathname}?${q}` : location.pathname);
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
  document.title = `${getPanelDef(tab.panel)?.title ?? (tab.panel ?? t('engine.emptyTab'))} · STUDIO`;
};

// ───────────────────────── engine ─────────────────────────

const show = (where) => {
  if (kiosk) return;
  writeUrl(where);
  engine.setTree(treeFor(where));
};

const engine = new LayoutEngine(workspace, {
  getPanelDef,
  getPanels,
  loadPanelModule,
  describeMissing: (id) => {
    const why = describeMissing({ openExtensionManager: () => show({ panel: 'shell/extensions' }) })(id);
    return kiosk && why ? { ...why, actions: [] } : why;
  },
  extendContext: createExtendContext({
    shell: {
      openExtensionManager: () => show({ panel: 'shell/extensions' }),
      openUrl: (url) => show({ panel: 'shell/web', state: { url } }),
      mode: 'tiles',
    },
    // A panel page is its own layout: its panels share one selection.
    layoutScope: () => 'panel-page',
  }),
  onChange: (tree) => reflect(tree),
});

// ───────────────────────── boot ─────────────────────────

document.body.classList.toggle('kiosk', kiosk);
engine.setLocked(kiosk);
await mountWorkspace({ engine, workspace, keys: !kiosk });

engine.setTree(treeFor(start));
reflect(engine.getTree());

// Exposed for DevTools.
Object.assign(globalThis, { studio: { bus, engine, van, i18n } });
