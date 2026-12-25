/**
 * Shell host (VanJS): system bar, layout tabs, extension manager, and the
 * wiring between the bus, the panel registry and the layout engine.
 */
import van from 'vanjs-core';
import { bus } from '@studio/bus';
import * as uiKit from '@studio/ui-kit';
import { cx } from '@studio/ui-kit';
import { LayoutEngine, emptyPane, reopen, sameArrangement } from '@studio/layout-engine';
import * as i18n from '@studio/i18n';
import * as commands from '@studio/commands';
import { createExtendContext, describeMissing, extensionsReady, getPanelDef, getPanels, loadPanelModule, loadShellCatalogs, mountWorkspace, undo, undoTitle } from './panel-ctx.js';
import { onEvents } from '@studio/events';
import { idFrom } from '@studio/keyexpr';
import { commandText, extensionInfo, extensionList, extensionTitle, onExtensionsChange } from './extensions.js';
import { createPresence } from './presence.js';
import { announce, toast } from './toast.js';
import { startNotices } from './notices.js';
import { createProblems, problemsButton } from './problems.js';
import { ROLES, onStationRoles, setStationRoles, stationRoles } from './station.js';

const { t, localized, locale } = i18n;
await loadShellCatalogs();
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
const clock = van.state(bus.clock);
const server = van.state(null);
const mode = van.state(store.get('studio.mode', 'tiles') === 'tabs' ? 'tabs' : 'tiles');
const locked = van.state(store.get('studio.locked', '0') === '1');
const presetId = van.state(store.get('studio.preset', 'td-desk'));
const layouts = van.state([]); // sorted layout records
const clientName = van.state(store.get('studio.name', ''));
const presenceList = van.state([]);
const roles = van.state(stationRoles());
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
// the panel page (panel.html). Catalog changes come through onPanelsChange.

/** Open a URL in a Web panel (an existing one, or a new tab in the focused pane). */
const openUrl = (url) => engine.reveal('shell/web', { state: { url } });
const openExtensionManager = () => engine.reveal('shell/extensions');

// ───────────────────────── layouts ─────────────────────────

const engine = new LayoutEngine(document.getElementById('workspace'), {
  getPanelDef,
  getPanels,
  loadPanelModule,
  describeMissing: describeMissing({ openExtensionManager: () => openExtensionManager() }),
  // Panels share the selection of the layout they are mounted in (a layout switch remounts every panel).
  extendContext: createExtendContext({ shell: { openExtensionManager, openUrl, layoutId: () => presetId.val }, layoutScope: () => `layout:${presetId.val ?? ''}` }),
  onChange: saveLayout,
  onClosed: offerReopen,
});

// Layout Lock is per station and stays in localStorage: `layout.<id>` is shared, so locking is never in KV.
function setLocked(value) {
  const v = !!value;
  locked.val = v;
  store.set('studio.locked', v ? '1' : '0');
  document.body.classList.toggle('layout-locked', v);
  engine.setLocked(v);
}
setLocked(locked.val);

let saveTimer = null;
let savePending = null;
const sent = []; // `updated` of the last saves: their echoes are no news
const storedJson = new Map(); // layout id → JSON of the tree last seen in / sent to KV (unchanged trees aren't re-sent)

function saveLayout(tree, opts) {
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
    const updated = Date.now();
    sent.push(updated);
    if (sent.length > 20) sent.shift();
    bus.kv.put(`layout/${id}`, { ...layout, tree, updated }, opts).catch((err) => toast(t('layouts.notSaved', { error: err.message }), 'error'));
  };
  saveTimer = setTimeout(savePending, 250);
}

/**
 * A closed pane or tab is gone for every station: Undo puts it back into the layout it was closed in. That is no edit of its own
 * (`undo: false`): the page's undo then finds the closing taken back already.
 */
function offerReopen(closed) {
  const id = presetId.val;
  const names = (closed.tab ? [closed.tab] : closed.pane.tabs).filter((tab) => tab.panel).map((tab) => getPanelDef(tab.panel)?.title ?? tab.panel);
  toast(t('layouts.paneClosed', { name: names.join(', ') }), 'info', 10_000, {
    action: {
      label: t('common.undo'),
      onClick: () => {
        const layout = layoutMap.get(id);
        if (!layout) return;
        if (locked.val) return toast(t('layouts.lockedHint'), 'info');
        if (id === presetId.val) {
          engine.setTree(reopen(engine.getTree(), closed));
          saveLayout(engine.getTree(), { undo: false });
          return;
        }
        const back = { ...layout, tree: reopen(structuredClone(layout.tree), closed), updated: Date.now() };
        bus.kv.put(`layout/${id}`, back, { undo: false }).catch((err) => toast(t('layouts.notSaved', { error: err.message }), 'error'));
      },
    },
  });
}

const flushSave = () => savePending?.();
undo.flush(flushSave);
undo.hold((key) => locked.val && key.startsWith('layout/')); // a locked station changes no layout, also not back
// A panel's channel and other state live in the layout's tab records; flush the debounced save when the page
// goes away (a refresh right after selecting a channel must not lose it).
window.addEventListener('pagehide', flushSave);
window.addEventListener('beforeunload', flushSave);
const layoutName = (l) => localized(l, 'name') ?? l?.id;
const sortLayouts = () => [...layoutMap.values()].sort((a, b) => (a.order ?? 99) - (b.order ?? 99) || a.name.localeCompare(b.name));
// The tab strip re-renders when this changes; echoes of our own saves (new record objects with the
// same ids, names and order) must not rebuild it — focus and in-place renames live in there.
const layoutSig = (list) => list.map((l) => `${l.id}\u0000${layoutName(l)}`).join('\u0001');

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
  engine.setTree(layout.tree);
}

window.addEventListener('popstate', () => {
  const id = layoutFromUrl();
  if (id && id !== presetId.val && layoutMap.has(id)) applyPreset(id, { push: false });
});

/**
 * Duplicate a layout under a name: the tab strip's "+" becomes an input in place (Enter creates,
 * Escape cancels), so no dialog covers the show while it is open.
 */
function saveAs(source = null) {
  if (locked.val) return;
  const addBtn = document.querySelector('.ltab-add');
  if (!addBtn || document.querySelector('.ltab-input')) return;
  const current = source ?? layoutMap.get(presetId.val);
  const input = Object.assign(document.createElement('input'), {
    className: 'sc-input ltab-input',
    value: t('layouts.copyName', { name: current ? layoutName(current) : t('layouts.defaultName') }),
    spellcheck: false,
    'aria-label': t('layouts.name'),
  });
  addBtn.before(input);
  addBtn.hidden = true;
  input.focus();
  input.select();
  let done = false;
  const finish = async (commit) => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    input.remove();
    addBtn.hidden = false;
    if (!commit || !name) return;
    const id = idFrom(name, layoutMap.keys(), { fallback: 'layout' });
    const layout = { id, name, order: 50, tree: source?.tree ? structuredClone(source.tree) : engine.getTree(), updated: Date.now() };
    flushSave();
    try {
      layoutMap.set(id, layout);
      await bus.kv.put(`layout/${id}`, layout);
      applyPreset(id);
    } catch (err) {
      toast(t('layouts.saveFailed', { error: err.message }), 'error');
    }
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      finish(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));
}

function renameLayout(layout, name) {
  if (locked.val || !name || name === layoutName(layout)) return;
  flushSave();
  // A custom name replaces the built-in translations.
  bus.kv.put(`layout/${layout.id}`, { ...layoutMap.get(layout.id), name, i18n: null, updated: Date.now() }).catch((err) => toast(err.message, 'error'));
}

// Deleting a layout removes it for every station: the menu item holds instead of asking, and the toast that
// follows offers Undo (the record is put back as it was).
async function deleteLayout(layout) {
  if (locked.val || layoutMap.size <= 1 || !layoutMap.has(layout.id)) return;
  clearTimeout(saveTimer);
  savePending = null;
  const record = structuredClone(layoutMap.get(layout.id));
  const name = layoutName(record);
  try {
    await bus.kv.delete(`layout/${layout.id}`);
  } catch (err) {
    return toast(err.message, 'error');
  }
  toast(t('layouts.deleted', { name }), 'info', 10_000, {
    action: {
      label: t('common.undo'),
      onClick: async () => {
        const back = { ...record, updated: Date.now() };
        try {
          layoutMap.set(back.id, back); // known before the watch echoes it, so the switch below finds it
          await bus.kv.put(`layout/${back.id}`, back, { undo: false });
          applyPreset(back.id);
        } catch (err) {
          toast(t('layouts.saveFailed', { error: err.message }), 'error');
        }
      },
    },
  });
}

// ───────────────────────── factory layouts ─────────────────────────
// Each extension ships its own factory layouts as ext/<id>/layouts/<layout id>.json: the catalog lists the ids
// (`manifest.layouts`) and the files load through the gateway. The shell puts each one into `layout/<id>` once per
// show; `config/shell/layouts` ({ seeded: [ids] }) remembers which, so a layout an operator deleted stays deleted
// (Restore brings it back) while an extension installed later adds its own.
const SEEDED_KEY = 'config/shell/layouts';

/** The factory layouts of the installed extensions, enabled or not ([{ id, ext, url }]); of two with one id, the
 * first extension's (by id). A layout of a disabled extension shows its panels as missing until it is enabled. */
function builtIns() {
  const out = new Map();
  for (const ext of extensionList().sort((a, b) => a.id.localeCompare(b.id))) {
    for (const id of ext.layouts) {
      if (typeof id !== 'string' || out.has(id)) continue;
      out.set(id, { id, ext: ext.id, url: `${ext.baseUrl}layouts/${encodeURIComponent(id)}.json${ext.rev ? `?v=${encodeURIComponent(ext.rev)}` : ''}` });
    }
  }
  return [...out.values()];
}

/** One factory layout record, read from its extension's file. */
async function factoryLayout({ id, ext, url }) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${ext}/layouts/${id}.json: HTTP ${res.status}`);
  const rec = await res.json();
  if (!rec || typeof rec !== 'object' || !rec.tree) throw new Error(t('layouts.resetNoReply'));
  return { ...rec, id, builtIn: true };
}

/** Put factory layouts into KV for every station; how many were put. `opts` are kv.put's: a seeded one is nobody's edit. */
async function putFactoryLayouts(list, opts) {
  let n = 0;
  for (const b of list) {
    const rec = await factoryLayout(b);
    layoutMap.set(b.id, rec); // known before the watch echoes it
    storedJson.set(b.id, JSON.stringify(rec.tree));
    await bus.kv.put(`layout/${b.id}`, rec, opts);
    n++;
  }
  if (n) layouts.val = sortLayouts();
  return n;
}

let seeding = null;
let seedAgain = false;
/** Seed the factory layouts this show has never had (a layout already in KV is kept as it is). */
function seedLayouts() {
  if (seeding) return ((seedAgain = true), seeding);
  seeding = (async () => {
    do {
      seedAgain = false;
      try {
        const seeded = new Set((await bus.kv.fetch(SEEDED_KEY).catch(() => null))?.seeded ?? []);
        const fresh = [];
        for (const b of builtIns()) {
          if (seeded.has(b.id)) continue;
          try {
            if (!layoutMap.has(b.id)) await putFactoryLayouts([b], { undo: false });
            fresh.push(b.id);
          } catch (err) {
            console.warn(`[shell] factory layout ${b.ext}/${b.id}:`, err); // tried again at the next change
          }
        }
        if (fresh.length) await bus.kv.put(SEEDED_KEY, { seeded: [...seeded, ...fresh].sort() });
      } catch (err) {
        console.warn('[shell] factory layouts:', err);
      }
    } while (seedAgain);
    seeding = null;
  })();
  return seeding;
}

/** Put back every factory layout that was deleted (the ones still there keep their arrangement). */
async function restoreBuiltInLayouts() {
  if (locked.val) return toast(t('layouts.lockedHint'), 'info');
  try {
    const gone = builtIns().filter((b) => !layoutMap.has(b.id));
    if (!gone.length) return toast(t('layouts.noneDeleted'), 'info');
    toast(t('layouts.restored', { n: await putFactoryLayouts(gone) }), 'ok');
  } catch (err) {
    toast(t('layouts.resetFailed', { error: err.message }), 'error');
  }
}

/** The factory layout a layout record came from, while its extension is installed. */
const factoryOf = (layout) => (layout?.builtIn ? builtIns().find((b) => b.id === layout.id) : undefined);

/** Restore one layout to its extension's factory file, for every station. */
async function resetBuiltInLayout(layout) {
  const factory = factoryOf(layout);
  if (locked.val || !factory) return;
  flushSave();
  clearTimeout(saveTimer);
  savePending = null;
  try {
    await putFactoryLayouts([factory]);
    if (presetId.val === layout.id) applyPreset(layout.id, { push: false });
    toast(t('layouts.resetDone', { name: layoutName(layoutMap.get(layout.id)) }), 'ok');
  } catch (err) {
    toast(t('layouts.resetFailed', { error: err.message }), 'error');
  }
}

function setMode(m) {
  mode.val = m;
  store.set('studio.mode', m);
  document.body.dataset.mode = m;
  engine.setMode(m);
}

// ───────────────────────── commands ─────────────────────────
// The registry of what an operator can do (public/commands.js). Extensions declare theirs in their manifests
// (listed while the backend is online), the layout engine defines the pane ones, and the shell defines the rest below. Keys
// are bindings of commands, stored as overrides in KV keymap.<command id> (shared by all stations).

// ───────────────────────── events ─────────────────────────
// One shape for everything that happens (public/events.js): a warn/error event from any backend, or from the hub
// (a crashed driver), is toasted on every station; so is the hub's `recovered` once a crashed backend runs again. The
// system bar counts them with what is down (public/problems.js).
const problems = createProblems(bus);
onEvents(bus, 'event/**', (event, { origin, name }) => {
  problems.report(event, { origin, name });
  const who = localized(extensionInfo(origin), 'name') ?? origin;
  if (name === 'recovered' && event.code === 'recovered') return toast(t('toast.recovered', { name: who }), 'ok', 2500);
  if (event.level === 'info') return;
  toast(`${who}: ${event.message ?? event.code ?? name}`, event.level);
});

startNotices(bus); // what operators write to each other (public/notices.js)

function shellCommand(id, titleKey, title, fn, { keys = [], titleParams, group = 'Shell' } = {}) {
  commands.define({ id, title, titleKey, titleParams, group, keys, scope: 'global' });
  return commands.handle(id, fn);
}
for (let n = 1; n <= 9; n++) shellCommand(`shell.layout${n}`, 'sc.layout', `Layout ${n}`, () => layouts.val[n - 1] && applyPreset(layouts.val[n - 1].id), { keys: [`alt+${n}`], titleParams: { n } });
const stepLayout = (delta) => {
  const all = layouts.val;
  if (all.length) applyPreset(all[(all.findIndex((l) => l.id === presetId.val) + delta + all.length) % all.length].id);
};
shellCommand('shell.layoutNext', 'sc.layoutNext', 'Next layout', () => stepLayout(1));
shellCommand('shell.layoutPrev', 'sc.layoutPrev', 'Previous layout', () => stepLayout(-1));
shellCommand('shell.mode', 'sc.mode', 'Toggle tiling / docking', () => setMode(mode.val === 'tabs' ? 'tiles' : 'tabs'));
shellCommand('shell.restoreLayouts', 'sc.restoreLayouts', 'Restore deleted built-in layouts', () => restoreBuiltInLayouts());
shellCommand('shell.lockLayout', 'sc.lockLayout', 'Lock / unlock layout', () => setLocked(!locked.val));
shellCommand('shell.language', 'sc.language', 'Switch language', () => i18n.setLocale(langs[(langs.indexOf(locale.val) + 1) % langs.length]));
shellCommand('shell.fullscreen', 'sc.fullscreen', 'Toggle full screen', () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.()));

// ───────────────────────── command palette ─────────────────────────

// Ctrl/Cmd+K: every active command, ranked like an autocomplete (all lowercased words present; a title
// start beats a title hit, which beats an id/group hit) with its group and live shortcut chip. It is a
// view over commands.list(), not a second registry.
const palettePanelTitle = (id) => getPanels().find((p) => p.id === id)?.title ?? id;
const paletteTitle = (c) =>
  (c.extension ? commandText(c.id) : null) ??
  (c.titleKey ? t(c.titleKey, { ...c.titleParams, ...(c.openPanel ? { panel: palettePanelTitle(c.openPanel) } : {}) }) : (localized(c, 'title') ?? c.title ?? c.id));
const paletteGroup = (c) => (c.extension ? extensionTitle(c.extension) : c.group === 'Shell' ? t('group.shell') : c.group === 'Panels' ? t('group.panels') : (c.group ?? '—'));

function paletteMatches(query) {
  const text = query.trim().toLowerCase();
  const words = text ? text.split(/\s+/) : [];
  const rows = [];
  for (const c of commands.list()) {
    if (!c.active || c.id === 'shell.palette') continue;
    const title = paletteTitle(c);
    const group = paletteGroup(c);
    const lowTitle = title.toLowerCase();
    if (!words.every((w) => `${lowTitle} ${c.id.toLowerCase()} ${group.toLowerCase()}`.includes(w))) continue;
    rows.push({
      id: c.id,
      title,
      group,
      key: c.keys[0] ? commands.format(c.keys[0]) : '',
      rank: !text ? 0 : lowTitle.startsWith(text) ? 0 : lowTitle.includes(text) ? 1 : 2,
    });
  }
  return rows.sort((a, b) => a.rank - b.rank || a.group.localeCompare(b.group) || a.title.localeCompare(b.title, undefined, { numeric: true }));
}

let paletteDialog = null;

function openPalette() {
  if (paletteDialog?.open) {
    paletteDialog.querySelector('.sc-palette-search')?.focus();
    return;
  }
  const h = uiKit.h;
  const input = h('input', {
    class: 'sc-input sc-palette-search',
    type: 'search',
    placeholder: t('sc.palettePlaceholder'),
    'aria-label': t('sc.palette'),
    role: 'combobox',
    'aria-autocomplete': 'list',
    'aria-expanded': 'true',
    'aria-controls': 'sc-palette-list',
    autocomplete: 'off',
    spellcheck: false,
  });
  const list = h('div', { class: 'sc-palette-list', role: 'listbox', id: 'sc-palette-list', 'aria-label': t('sc.palette') });
  const empty = h('div', { class: 'sc-palette-empty', hidden: true });
  const shortcut = commands.keysFor('shell.palette')[0];
  const dlg = h(
    'dialog',
    { class: 'sc-dialog sc-palette', 'aria-labelledby': 'sc-palette-title' },
    h('div', { class: 'sc-palette-head' }, h('h2', { id: 'sc-palette-title' }, t('sc.palette')), shortcut ? h('span', { class: 'sc-palette-hint' }, commands.format(shortcut)) : null),
    h('div', { class: 'sc-palette-body' }, input, list, empty),
  );
  let rows = [];
  let selected = -1;
  const setActive = (i) => {
    selected = rows.length ? (i + rows.length) % rows.length : -1;
    rows.forEach((row, j) => {
      row.el.classList.toggle('active', j === selected);
      row.el.setAttribute('aria-selected', String(j === selected));
    });
    if (selected < 0) return input.removeAttribute('aria-activedescendant');
    input.setAttribute('aria-activedescendant', rows[selected].el.id);
    rows[selected].el.scrollIntoView({ block: 'nearest' });
  };
  const runRow = (i) => {
    const row = rows[i];
    if (!row) return;
    dlg.close(); // close first: a command that opens a panel or dialog must not be hidden behind the palette
    commands.run(row.id);
  };
  const render = () => {
    const matched = paletteMatches(input.value);
    const els = matched.map((row, i) =>
      h(
        'div',
        { class: 'sc-palette-row', role: 'option', id: `sc-palette-opt-${i}`, 'data-command': row.id, 'aria-selected': 'false', onclick: () => runRow(i) },
        h('span', { class: 'sc-palette-group' }, row.group),
        h('span', { class: 'sc-palette-title' }, row.title),
        row.key ? h('kbd', { class: 'sc-palette-key' }, row.key) : null,
      ),
    );
    rows = matched.map((row, i) => ({ ...row, el: els[i] }));
    list.replaceChildren(...els);
    list.hidden = !rows.length;
    empty.hidden = rows.length > 0;
    empty.textContent = input.value.trim() ? t('sc.paletteNoResults') : t('sc.paletteEmpty');
    setActive(0);
  };
  input.addEventListener('input', render);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (rows.length) setActive(selected + (e.key === 'ArrowDown' ? 1 : -1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      runRow(selected);
    } else if (e.key === 'Escape') {
      // A type=search field would use the first Escape to clear itself; close right away instead.
      e.preventDefault();
      dlg.close();
    }
  });
  dlg.addEventListener('close', () => {
    dlg.remove(); // focus goes back to the page by the dialog's own close steps
    if (paletteDialog === dlg) paletteDialog = null;
  });
  paletteDialog = dlg;
  document.body.append(dlg);
  dlg.showModal();
  render();
  input.focus();
}
shellCommand('shell.palette', 'sc.palette', 'Command palette', () => openPalette(), { keys: ['ctrl+k', 'meta+k'] });

// One "Open panel" command per panel (built-in and from extensions), so any panel is reachable by keyboard.
const openCommands = new Map(); // command id → handler release
function syncOpenCommands() {
  const defs = getPanels();
  const wanted = new Set(defs.map((d) => `open.${d.id}`));
  for (const [id, off] of openCommands) {
    if (wanted.has(id)) continue;
    off();
    commands.undefine(id);
    openCommands.delete(id);
  }
  for (const d of defs) {
    const id = `open.${d.id}`;
    if (openCommands.has(id)) continue;
    commands.define({ id, title: `Open panel: ${d.id}`, titleKey: 'sc.openPanel', openPanel: d.id, group: 'Panels', keys: [], scope: 'global' });
    openCommands.set(id, commands.handle(id, () => engine.reveal(d.id)));
  }
}
syncOpenCommands();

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

onStationRoles(() => (roles.val = stationRoles()));
const roleNames = (list) => list.map((role) => t(`role.${role}`)).join(', ');

/** What you do here: messages can be sent to a role (public/notices.js). Several can be on. */
const openRoleMenu = (e) =>
  uiKit.openMenu(
    e.currentTarget,
    [
      { group: t('who.roles') },
      ...ROLES.map((role) => {
        const on = roles.val.includes(role);
        return { icon: on ? 'check' : 'empty', label: t(`role.${role}`), active: on, onClick: () => setStationRoles(on ? roles.val.filter((r) => r !== role) : [...roles.val, role]) };
      }),
    ],
    { fromKeyboard: e.detail === 0 },
  );

/** Your editable name and your roles, then everyone else connected to the same layout. */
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
  const does = button(
    { type: 'button', class: () => cx('who-chip', 'me', 'who-roles', !roles.val.length && 'empty'), title: () => t('who.rolesHint'), onclick: openRoleMenu },
    () => (roles.val.length ? roleNames(roles.val) : t('who.setRole')),
  );
  return div({ class: 'who-strip', role: 'group', 'aria-label': () => t('who.region') }, own, does, () =>
    div(
      { class: 'who-items' },
      presenceList.val
        .filter((entry) => !entry.mine)
        .map((entry) => span({ class: 'who-chip', title: [entry.name || t('who.unnamed'), roleNames(entry.roles)].filter(Boolean).join(' · ') }, entry.name || t('who.unnamed'))),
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
  if (locked.val || !dragId || !targetId || dragId === targetId) return false;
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
    bus.kv.put(`layout/${record.id}`, { ...record, updated: Date.now() }).catch((err) => toast(t('layouts.notSaved', { error: err.message }), 'error'));
  }
  announce(t('layouts.moved', { name: layoutName(moved), n: list.findIndex((l) => l.id === dragId) + 1 }));
  return true;
}

/** Context menu on a layout tab: rename this tab, duplicate it, or delete it (off while locked / last one). */
const layoutMenu = (anchor, layout) => [
  {
    icon: 'edit',
    label: t('layouts.rename'),
    disabled: locked.val,
    onClick: () => {
      const nameEl = anchor.querySelector('.ltab-name');
      if (nameEl) uiKit.inlineEdit(nameEl, { value: layoutName(layout), onCommit: (name) => renameLayout(layout, name) });
    },
  },
  { icon: 'copy', label: t('layouts.duplicate'), disabled: locked.val, onClick: () => saveAs(layout) },
  ...(factoryOf(layout) ? [{ icon: 'reset', label: t('layouts.resetBuiltIn'), confirm: true, disabled: locked.val, onClick: () => resetBuiltInLayout(layout) }] : []),
  '-',
  { icon: 'trash', label: t('layouts.delete'), confirm: true, disabled: locked.val || layouts.val.length <= 1, onClick: () => deleteLayout(layout) },
];

const LayoutTabs = () =>
  nav(
    { class: 'ltabs', 'aria-label': () => t('layouts.aria') },
    () =>
      div(
        { class: 'ltabs-list', role: 'tablist' },
        layouts.val.map((l, i) => {
          const active = l.id === presetId.val;
          const tab = link(
            {
              class: cx('ltab', active && 'active'),
              role: 'tab',
              href: layoutUrl(l.id), // real links: middle-click opens the layout in a new browser tab
              'aria-selected': String(active),
              draggable: () => !locked.val,
              'data-layout': l.id,
              title: () => {
                const hint = active ? t('layouts.renameHint') : t('layouts.switchTo', { name: layoutName(l), n: i + 1 });
                return `${hint}\n${locked.val ? t('layouts.lockedHint') : `${t('layouts.dragHint')}\n${t('layouts.menuHint')}`}`;
              },
              onclick: (e) => {
                if (performance.now() - lastDragEnd < 250) return;
                if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
                e.preventDefault();
                if (!active) applyPreset(l.id);
              },
              ondblclick: (e) => {
                if (locked.val) return;
                // Rename in place: the tab name becomes an input; Enter or blur commits, Escape cancels.
                uiKit.inlineEdit(e.currentTarget.querySelector('.ltab-name'), { value: layoutName(l), onCommit: (name) => renameLayout(l, name) });
              },
              onkeydown: (e) => {
                if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
                  e.preventDefault();
                  e.stopPropagation();
                  uiKit.openMenu(tab, layoutMenu(tab, l), { fromKeyboard: true, detached: true, manual: true });
                  return;
                }
                if (locked.val || !e.altKey || !e.shiftKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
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
                if (locked.val) {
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
                if (locked.val || !draggingLayout || draggingLayout === l.id) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                const r = e.currentTarget.getBoundingClientRect();
                const after = e.clientX > r.left + r.width / 2;
                e.currentTarget.classList.toggle('drop-after', after);
                e.currentTarget.classList.toggle('drop-before', !after);
              },
              ondragleave: (e) => e.currentTarget.classList.remove('drop-before', 'drop-after'),
              ondrop: (e) => {
                if (locked.val || !draggingLayout) return;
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
          );
          uiKit.contextMenu(tab, () => layoutMenu(tab, l));
          return tab;
        }),
      ),
    button({ class: 'ltab-add', title: () => t('layouts.add'), onclick: () => saveAs() }, uiKit.iconEl('plus', { size: 13 })),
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

/** Undo and redo of what was edited on this page. The tooltip names what the button acts on. */
const undoSteps = van.state(0);
undo.onChange(() => undoSteps.val++);
commands.onChange(() => undoSteps.val++); // the tooltip has the key
const UndoButton = (back) => {
  const id = back ? 'shell.undo' : 'shell.redo';
  const what = van.derive(() => (undoSteps.val, locked.val, locale.val, undoTitle(back)));
  const title = () => {
    const label = t(back ? 'common.undo' : 'common.redo');
    return commands.titleFor(what.val ? `${label}: ${what.val}` : label, id);
  };
  return button({ class: 'sb-btn undo-btn', disabled: () => !what.val, title, 'aria-label': title, 'data-command': id, onclick: () => commands.run(id) }, uiKit.icon(back ? 'undo' : 'redo', { size: 15 }));
};

const LockToggle = () =>
  button(
    {
      class: 'sb-btn lock-btn',
      'aria-pressed': () => String(locked.val),
      title: () => t(locked.val ? 'lock.unlockTitle' : 'lock.lockTitle'),
      'aria-label': () => t(locked.val ? 'lock.unlock' : 'lock.lock'),
      onclick: () => setLocked(!locked.val),
    },
    () => uiKit.icon(locked.val ? 'lock' : 'unlock', { size: 15 }),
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
          `${busText(busStatus.val)}${clock.val?.rtt != null && busStatus.val === 'online' ? ` · ${t('bus.rtt', { ms: clock.val.rtt.toFixed(1) })}` : ''}`,
          s ? `${s.host}:${s.port} (${t(s.mdns ? 'bus.mdnsOn' : 'bus.mdnsOff')})` : '',
          s?.addresses?.length ? t('bus.lan', { list: s.addresses.map((a) => `${a}:${s.port}`).join(', ') }) : '',
          s ? t('bus.runtime', { runtime: s.runtime, zenoh: s.zenoh?.version ?? '?' }) : '',
          s?.zenoh ? t('bus.zenoh', { url: bus.url ?? '', zid: s.zenoh.zid ?? '' }) : '',
          s?.zenoh?.namespace ? t('bus.zenohNamespace', { namespace: s.zenoh.namespace }) : '',
          // The shared clock: how far this machine's clock is from the hub's, and how precisely that is known.
          clock.val.source === 'zenoh' && clock.val.rtt != null ? t('bus.clock', { offset: (bus.serverOffset >= 0 ? '+' : '') + bus.serverOffset.toFixed(1), err: (clock.val.rtt / 2).toFixed(1) }) : '',
        ]
          .filter(Boolean)
          .join('\n');
      },
    },
    uiKit.icon('bus', { size: 15 }),
  );

const problemsBtn = problemsButton(problems, { openExtensions: openExtensionManager });
shellCommand('shell.problems', 'sc.problems', 'Show the problems', () => problemsBtn.click());

van.add(
  document.getElementById('sysbar'),
  div({ class: 'brand', title: () => t('brand.title') }, span({ class: 'brand-dot' }), 'STUDIO'),
  LayoutTabs(),
  div({ class: 'sb-right' }, WhoStrip(), UndoButton(true), UndoButton(false), ModeToggle(), LockToggle(), LangToggle(), problemsBtn, BusIcon()),
);
{
  // A mouse wheel has no sideways axis: it scrolls the bar across on a phone, and the layout tabs on a wide screen.
  const sysbar = document.getElementById('sysbar');
  uiKit.wheelAcross(sysbar);
  uiKit.wheelAcross(sysbar.querySelector('.ltabs-list'));
}
const workspaceEl = document.getElementById('workspace');
van.derive(() => (workspaceEl.dataset.offlineText = t('bus.offlineBanner')));

// ───────────────────────── bus & KV wiring ─────────────────────────

bus.on('status', (s) => {
  busStatus.val = s;
  document.body.classList.toggle('bus-offline', s !== 'online');
});
bus.on('clock', (c) => (clock.val = c));
bus.on('hello', (s) => (server.val = s));

// Extensions: the catalog (catalog/<id>) carries their manifests, ext/<id> their live status.
// Crashes and recoveries are events (toasted above), not status diffs.
const refreshExtensions = () => {
  extMap.clear();
  for (const info of extensionList()) extMap.set(info.id, info);
};
onExtensionsChange(refreshExtensions);
refreshExtensions();

let presetRetry = null;
const layoutWatch = bus.kv.watch('layout/*', (key, value) => {
  const id = key.slice('layout/'.length);
  const before = storedJson.get(id);
  if (value === undefined) {
    layoutMap.delete(id);
    storedJson.delete(id);
  } else {
    layoutMap.set(id, { ...value }); // the shell changes its records ahead of their echo, the cache keeps what is stored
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
  if (sent.includes(value.updated)) return; // our own echo
  if (savePending) {
    // Local edits win. How a panel is looked at (it saves its channel when it mounts) is none, and gives way to an area that was
    // closed or opened meanwhile, by another station or by undo.
    const was = before && JSON.parse(before);
    if (!was || sameArrangement(was, value.tree) || !sameArrangement(was, engine.getTree())) return;
    clearTimeout(saveTimer);
    saveTimer = savePending = null;
  }
  engine.setTree(value.tree);
});

// ───────────────────────── boot ─────────────────────────

setMode(mode.val);
await mountWorkspace({
  engine,
  workspace: workspaceEl,
  // A new show has no layout until the factory ones are in: seed them before the first one is shown.
  waitFor: [Promise.all([extensionsReady, layoutWatch.ready]).then(seedLayouts)],
  registryEnabled: () => booted,
  onCatalogChange: syncOpenCommands,
  onLocaleChange: () => (document.title = t('app.title')),
});
booted = true;
// An extension installed later brings its factory layouts.
onExtensionsChange((_id, change) => change.manifest && seedLayouts());
{
  const fromUrl = layoutFromUrl();
  if (fromUrl && !layoutMap.has(fromUrl)) toast(t('layouts.unknown', { id: fromUrl }), 'warn');
  applyPreset(layoutMap.has(fromUrl) ? fromUrl : presetId.val, { push: false });
}

// Exposed for DevTools.
Object.assign(globalThis, { studio: { bus, engine, van, uiKit, i18n, layouts: layoutMap, extensions: extMap } });
