/**
 * Library: everything there is to show or to play, in one place. Each library of an extension is a folder at the top
 * (`"contributes": { "shell.library": … }`), and one search goes through all of them.
 *
 *  - A click selects an item, a double-click or Enter uses it (a clip goes on its channel, a song is loaded, a graphic becomes a
 *    source), + adds it to the Rundown and so does a drag. A click opens a folder; the path above the list leads back up.
 *  - The search answers while typing. Enter also asks the libraries on the web (`onEnter` in the contribution), which are no
 *    folder here: what is downloaded from them is a file of another library.
 *  - The open folder and the look (cards or rows) are the layout's; what is typed in the search is not.
 *
 * The panel draws every item and handles every gesture itself. A library (a "source") only says what there is: its module
 * calls `library.provide(source)`, see docs/extensions.md "The Library". Items are drawn once and changed in place, so a new list
 * keeps the focus, an open menu, a picture that is loaded and a sound that plays.
 */
export const icon = 'library'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'browse';
import { contributions, extensionInfo } from '@studio/extensions';
import { ownText } from '@studio/i18n';
import { useStyle } from '../common.js';

const POINT = 'shell.library';
const ORDER = 100;
/** How long (ms) the last view stays while a new one is asked for: longer than a folder takes, too short for a wrong list to mislead. */
const PATIENCE = 300;

/** What an entry is called in its list; a folder goes by its path. */
const idOf = (entry) => entry.id ?? `folder:${entry.folder}`;
const isOff = (err) => err?.code === 'offline' || err?.code === 'timeout';
const parentOf = (path) => path.split('/').slice(0, -1).join('/');

/**
 * The box an arrow key leads to from `from`: the nearest one that lies wholly in that direction, one in the same row or column
 * before any other. `boxes`: DOMRects (or the like); returns an index, -1 when there is none.
 */
export function neighbour(from, boxes, key) {
  const across = key === 'ArrowLeft' || key === 'ArrowRight';
  const [near, far, low, high] = across ? ['left', 'right', 'top', 'bottom'] : ['top', 'bottom', 'left', 'right'];
  const back = key === 'ArrowLeft' || key === 'ArrowUp';
  const middle = (b) => (b[low] + b[high]) / 2;
  let best = -1;
  let least = Infinity;
  boxes.forEach((b, i) => {
    const gap = back ? from[near] - b[far] : b[near] - from[far];
    if (gap < -1) return;
    const off = Math.abs(middle(b) - middle(from));
    const beside = Math.min(b[high], from[high]) - Math.max(b[low], from[low]) > 1;
    const cost = beside ? gap + off / 1e4 : 1e6 + gap + 2 * off;
    if (cost < least) [best, least] = [i, cost];
  });
  return best;
}

/** Puts `els` into `parent` in this order. One that is there already is not moved if it can stay: a player that is moved starts over. */
function place(parent, els) {
  const keep = new Set(els);
  for (const el of [...parent.children]) if (!keep.has(el)) el.remove();
  let next = parent.firstChild;
  for (const el of els) {
    if (el === next) next = next.nextSibling;
    else parent.insertBefore(el, next);
  }
}

export function mount(el, ctx) {
  const { h, Banner, Btn, Empty, cx, iconEl } = ctx.ui;
  const t = ctx.t;
  useStyle(ctx);

  // ── where the panel is ──
  const saved = ctx.state.get();
  let at = { source: saved.source ?? null, path: saved.path ?? '' };
  let rows = saved.rows === true;
  let query = '';
  const asked = new Map(); // web source key → the search it was asked for
  let disposed = false;

  const sources = new Map(); // `<extension>/<id>` → { key, rev, title, icon, order, onEnter, api, error, dispose }
  const inOrder = () => [...sources.values()].sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
  /** The library that is open; the top level stands in for one that is not here (its extension is off). */
  const open = () => sources.get(at.source) ?? null;
  const root = { key: '', title: t('panels.library'), api: { list: () => inOrder().filter((s) => !s.onEnter).map((s) => ({ id: s.key, folder: '', source: s.key, title: s.title, icon: s.icon })) } };

  /** The groups in view: the open folder, or with a search one for each library, the open one first. */
  const wanted = () => {
    if (!query) return [open() ?? root];
    const all = inOrder();
    return [...all.filter((s) => s.key === at.source), ...all.filter((s) => s.key !== at.source)];
  };

  let tools = []; // the header's buttons of the open library
  const crumbs = h('nav', { class: 'lib-crumbs', 'aria-label': t('library.path'), hidden: true });
  const list = h('div', { class: 'lib-list', role: 'grid', 'aria-label': t('panels.library'), tabindex: '-1' });
  const nothing = h('div', { hidden: true });
  const scroll = h('div', { class: 'sc-scroll' }, nothing, list);
  const view = h('div', { class: 'sc-view lib-panel' }, crumbs, scroll);
  el.append(view);

  // ── asking the libraries ──
  const groups = new Map(); // source key → { source, el, items, run, answer, view }: what is drawn of it
  let viewNo = 0; // counts the views: another folder, another search
  let patient = false; // the last view may still stand there: the answers for this one have a moment to come
  let patience = 0;
  let naming = null; // the item whose name is typed: nothing is drawn meanwhile, that would take the field away
  let stale = false; // what came meanwhile is asked for when it is done

  /** Whether what a group has is for the view that is open now. */
  const ready = (g) => g?.view === viewNo;
  function answered(g, answer) {
    g.answer = answer;
    g.view = viewNo;
    draw();
  }
  async function ask(g, get) {
    const run = ++g.run;
    let answer;
    try {
      const res = await get();
      answer = Array.isArray(res) ? { entries: res } : { entries: [], ...res };
    } catch (error) {
      answer = { entries: [], error };
    }
    if (run !== g.run || disposed) return;
    if (naming) stale = true;
    else answered(g, answer);
  }

  /** Ask one library for what is in view of it. */
  function load(source) {
    const g = groups.get(source.key) ?? newGroup(source);
    g.source = source;
    if (source.error) return void ask(g, () => Promise.reject(source.error));
    if (!source.api) return; // it is asked once it is here
    if (!query) return void ask(g, () => source.api.list(at.path));
    if (source.onEnter) {
      const wasAsked = asked.get(source.key) === query;
      if (wasAsked && ready(g) && !g.answer.error && !g.answer.offer) return; // once for each search
      g.run++; // what it was asked before is over
      answered(g, { entries: [], ...(wasAsked ? { busy: true } : { offer: source.api.offer(query) }) });
      if (!wasAsked) return;
    }
    ask(g, () => source.api.search(query));
  }

  /** Another view: what is drawn stays until the first answer to it, though not for long. */
  function loadView() {
    viewNo++;
    patient = true;
    clearTimeout(patience);
    patience = setTimeout(() => {
      patient = false;
      draw();
    }, PATIENCE);
    loadAll();
  }
  const loadAll = () => wanted().forEach(load);

  // ── the libraries: a module of each extension that has one ──
  function syncSources() {
    const found = new Map(contributions(POINT).map((e) => [`${e.extension}/${e.id}`, e]));
    let changed = false;
    for (const [key, source] of sources) {
      const e = found.get(key);
      if (e && source.rev === (extensionInfo(e.extension)?.rev ?? 0)) continue;
      source.dispose();
      sources.delete(key);
      groups.delete(key);
      changed = true;
    }
    for (const [key, e] of found) {
      const title = ownText(`contributes.${POINT}.${e.id}`, e.extension) ?? e.id;
      const known = sources.get(key);
      if (known) {
        changed ||= known.title !== title;
        known.title = title;
        continue;
      }
      changed = true;
      const source = { key, rev: extensionInfo(e.extension)?.rev ?? 0, title, icon: e.icon, order: Number.isFinite(e.order) ? e.order : ORDER, onEnter: e.onEnter === true, api: null, error: null };
      sources.set(key, source);
      const inView = () => !disposed && sources.get(key) === source && wanted().includes(source);
      const handle = ctx.mountView(h('div'), e, {
        /** What the library has: see docs/extensions.md "The Library". */
        provide(api) {
          source.api = api;
          if (source === open()) drawTools();
          if (inView()) load(source);
        },
        /** Its content is another: it is asked again. */
        changed: () => inView() && source.api && load(source),
        /** The entries of its last answer look different: they are drawn as they are now; with ids, only those items. */
        redraw: (ids) => inView() && requestRedraw(key, normalizeIds(ids)),
      });
      source.dispose = handle.dispose;
      handle.ready.catch((err) => {
        source.error = err;
        if (inView()) load(source);
      });
    }
    if (!changed) return;
    drawTools();
    loadView();
  }

  // ── going places ──
  let focusOn = null; // what gets the focus in the next view: an id, else its first item
  let scrollTo = null; // and where it is scrolled to
  const places = new Map(); // where each folder was scrolled to
  const placeOf = () => `${at.source ?? ''}:${at.path}`;

  function go(source, path = '', { focus = '' } = {}) {
    if (!query) places.set(placeOf(), scroll.scrollTop);
    at = { source: source || null, path };
    ctx.state.set(at);
    focusOn = focus;
    scrollTo = places.get(placeOf()) ?? 0;
    clearSearch();
    drawTools();
    loadView();
  }
  function up() {
    if (query || !open()) return;
    if (at.path) return go(at.source, parentOf(at.path), { focus: `folder:${at.path}` });
    go(null, '', { focus: at.source });
  }

  function drawPath() {
    const source = open();
    for (const tool of tools) tool.setDisabled(!!query && !tool.always); // they are for the open folder, a search goes past it
    crumbs.hidden = !source || !!query;
    if (crumbs.hidden) return;
    const parts = at.path ? at.path.split('/') : [];
    const steps = [[source.title, ''], ...parts.map((name, i) => [name, parts.slice(0, i + 1).join('/')])];
    const button = (content, props) => h('li', {}, h('button', { type: 'button', class: 'lib-crumb', ...props }, content));
    crumbs.replaceChildren(
      h(
        'ol',
        {},
        button(iconEl('library', { size: 13 }), { title: t('panels.library'), 'aria-label': t('panels.library'), onclick: () => go(null, '', { focus: source.key }) }),
        steps.map(([name, path], i) => button(name, i === steps.length - 1 ? { 'aria-current': 'location', onclick: () => refresh() } : { onclick: () => go(source.key, path) })),
      ),
    );
  }

  // ── drawing ──
  const byEl = new WeakMap(); // an item's element → the item

  function newGroup(source) {
    const g = { source, run: 0, answer: null, view: 0, items: new Map(), count: 0 };
    g.title = h('div', { class: 'lib-title', hidden: true });
    g.said = h('div', { hidden: true }); // what the library says besides its items
    g.folders = h('div', { class: 'lib-folders', role: 'presentation' });
    g.files = h('div', { class: 'lib-items', role: 'presentation' });
    g.el = h('section', { class: 'lib-group', role: 'rowgroup', 'data-source': source.key, hidden: true }, g.title, g.said, g.folders, g.files);
    groups.set(source.key, g);
    return g;
  }

  /** Draws what the libraries answered. Several changes in a row are one drawing. */
  let drawing = 0;
  const draw = () => (drawing ||= setTimeout(drawNow, 0));
  function drawNow() {
    drawing = 0;
    if (disposed) return;
    if (naming) return void (stale = true);
    clearTimeout(redrawing);
    redrawing = 0;
    pendingRedraw.clear();
    const want = wanted();
    const own = ownOf(want);
    if (patient && !own.some(ready)) return;
    const anchor = focusAnchor();
    for (const source of want) {
      const g = groups.get(source.key);
      if (!g || (patient && !ready(g))) continue; // it keeps what it had, until its own answer
      if (!ready(g)) g.answer = null;
      drawGroup(g);
    }
    for (const [key, g] of groups) if (!want.includes(g.source)) groups.delete(key);
    place(list, want.map((s) => groups.get(s.key)?.el).filter((x) => x && !x.hidden));
    drawEmpty(want);
    viewBtn.el.hidden = !query && open()?.api?.view === 'rows';

    const items = all();
    if (!stop?.el.isConnected && items[0]) rove(items[0]);
    if (!own.every(ready)) return;
    if (scrollTo !== null) scroll.scrollTop = scrollTo;
    scrollTo = null;
    // The focus: where the operator went, or what now stands where the item that had it was.
    const lost = !document.activeElement || document.activeElement === document.body;
    if (focusOn !== null && (lost || view.contains(document.activeElement))) {
      const aimed = items.find((x) => idOf(x.entry) === focusOn);
      (aimed ?? items[0])?.el.focus({ preventScroll: !aimed });
    } else restoreFocus(anchor, items, lost);
    focusOn = null;
  }

  /** Every item in view, in order. */
  const all = () => [...list.querySelectorAll('.lib-item')].map((e) => byEl.get(e)).filter(Boolean);
  /** The groups in view that are not searches on the web. */
  const ownOf = (want) => want.filter((s) => !s.onEnter).map((s) => groups.get(s.key));
  /** The entries of a group's answer, asking a function answer for them now. */
  function entriesOf(g) {
    const entries = g.answer?.entries;
    return (typeof entries === 'function' ? entries() : entries) ?? [];
  }
  /** Redraws the "nothing here" note from the counts of the groups in view. */
  function drawEmpty(want = wanted()) {
    let count = 0;
    for (const s of want) {
      const g = groups.get(s.key);
      if (g && ready(g)) count += g.count;
    }
    drawNothing(ownOf(want), count);
  }
  /** What has the focus in the list, so that a redraw can put it back on the same item. */
  function focusAnchor() {
    const had = document.activeElement?.closest?.('.lib-item');
    return { had, index: had ? all().findIndex((x) => x.el === had) : -1 };
  }
  function restoreFocus(anchor, items, lost = !document.activeElement || document.activeElement === document.body) {
    if (anchor.had && lost) (items[Math.min(anchor.index, items.length - 1)]?.el ?? list).focus({ preventScroll: true });
  }

  // ── redrawing a library's own group, or just the items that changed ──
  let redrawing = 0;
  let pendingRedraw = new Map(); // source key → null (the whole group) or Set of item ids
  const normalizeIds = (ids) => (ids == null ? null : typeof ids === 'string' ? [ids] : typeof ids[Symbol.iterator] === 'function' ? [...ids] : []);
  function requestRedraw(key, ids) {
    if (disposed) return;
    if (pendingRedraw.get(key) === null) return; // the whole group is already due
    if (ids === null) pendingRedraw.set(key, null);
    else {
      let set = pendingRedraw.get(key);
      if (!set) pendingRedraw.set(key, (set = new Set()));
      for (const id of ids) set.add(id);
    }
    redrawing ||= setTimeout(redrawNow, 0);
  }
  function redrawNow() {
    redrawing = 0;
    if (disposed) return void pendingRedraw.clear();
    const work = pendingRedraw;
    pendingRedraw = new Map();
    if (naming) return void (stale = true);
    for (const [key, ids] of work) {
      const g = groups.get(key);
      if (!g || !ready(g) || !g.answer) continue;
      if (ids === null) redrawGroup(g);
      else redrawItems(g, ids);
    }
  }
  /** Draws one library's last answer again, keeping its elements and leaving the other libraries alone. */
  function redrawGroup(g) {
    const anchor = focusAnchor();
    drawGroup(g);
    drawEmpty();
    const items = all();
    if (!stop?.el.isConnected && items[0]) rove(items[0]);
    restoreFocus(anchor, items);
  }
  /** Draws only the named items of a group; if one was added or went, draws the whole group. */
  function redrawItems(g, ids) {
    if (!ids.size) return;
    const entries = entriesOf(g);
    const wantedEntries = new Map();
    for (const entry of entries) {
      const id = idOf(entry);
      if (ids.has(id)) wantedEntries.set(id, entry);
    }
    let membership = false;
    for (const id of ids) {
      const entry = wantedEntries.get(id);
      const item = g.items.get(id);
      if (entry && item) show(item, entry);
      else if (entry || item) {
        membership = true;
        break;
      }
    }
    if (membership) redrawGroup(g);
  }

  /** Returns how many items the group has. */
  function drawGroup(g) {
    const answer = g.answer ?? {};
    const entries = entriesOf(g);
    const cards = !rows && g.source.api?.view !== 'rows';
    g.el.classList.toggle('cards', cards);
    const heading = answer.title ?? g.source.title;
    g.title.hidden = !query;
    if (g.title.textContent !== heading) g.title.replaceChildren(g.source.icon ? iconEl(g.source.icon, { size: 12 }) : '', h('span', {}, heading));
    g.el.setAttribute('aria-label', heading);

    const says = [];
    if (answer.error && (g.source.onEnter || !isOff(answer.error))) {
      const text = isOff(answer.error) ? t('common.backendDown') : answer.error.message;
      says.push(['error', text, Banner({ level: 'err' }, h('span', {}, text), Btn({ label: t('library.retry'), size: 'sm', onClick: () => load(g.source) }))]);
    } else if (answer.busy) says.push(['busy', '', Empty(t('library.searching'))]);
    else if (answer.offer) says.push(['offer', answer.offer, Btn({ class: 'lib-offer', icon: g.source.icon, label: answer.offer, onClick: () => askSource(g.source) })]);
    else if (answer.note) says.push(['note', answer.note, Empty(answer.note)]);
    const said = JSON.stringify(says.map(([kind, text]) => [kind, text]));
    if (g.saying !== said) {
      g.saying = said;
      g.said.replaceChildren(...says.map(([, , node]) => node));
    }
    g.said.hidden = !says.length;

    const items = new Map();
    for (const entry of entries) {
      const item = g.items.get(idOf(entry)) ?? newItem(g, entry);
      items.set(idOf(entry), item);
      show(item, entry);
    }
    g.items = items;
    const [folders, files] = [[], []];
    for (const item of items.values()) (item.entry.folder === undefined ? files : folders).push(item.el);
    place(g.folders, folders);
    place(g.files, files);
    // An empty library is no line in the results; one that says something is.
    g.el.hidden = !!query && !entries.length && !says.length;
    g.count = entries.length;
    return entries.length;
  }

  /** What stands there when nothing else does. `own`: the groups in view that are no search on the web. */
  function drawNothing(own, count) {
    const answers = own.map((g) => g?.answer);
    const off = !!own.length && answers.every((a) => isOff(a?.error));
    nothing.hidden = count > 0 || (!off && answers.some((a) => a?.error || a?.note));
    if (nothing.hidden) return void nothing.replaceChildren();
    if (off) return void nothing.replaceChildren(Empty(t('common.backendDown')));
    if (!own.every(ready)) return void nothing.replaceChildren(Empty('…'));
    if (query) return void nothing.replaceChildren(Empty(t('library.noMatches')));
    const [g] = own;
    nothing.replaceChildren(
      Empty(g.source.api.empty ?? t('library.empty')),
      h(
        'div',
        { class: 'sc-row-acts' },
        toolsOf(open())
          .filter((tool) => tool.make)
          .map((tool) => Btn({ icon: tool.icon, label: tool.label, onClick: (e) => tool.run(e.currentTarget) })),
      ),
    );
  }

  // ── one item ──
  function newItem(g, entry) {
    const item = { entry, group: g, was: {}, buttons: new Map() };
    item.thumb = h('div', { class: 'lib-thumb', hidden: true });
    item.name = h('span', { class: 'lib-name' });
    item.badge = h('span', { class: 'lib-badge', hidden: true });
    item.sub = h('div', { class: 'lib-sub', hidden: true });
    item.snip = h('div', { class: 'lib-snip', hidden: true });
    item.fault = h('div', { class: 'lib-fault', hidden: true });
    item.acts = h('div', { class: 'lib-acts', role: 'gridcell' });
    item.bar = h('div', { class: 'lib-bar', hidden: true });
    item.under = h('div', { class: 'lib-under', role: 'gridcell', hidden: true });
    item.body = h('div', { class: 'lib-body' }, h('div', { class: 'lib-text', role: 'gridcell' }, h('div', { class: 'lib-head' }, item.name, item.badge), item.sub, item.snip, item.fault), item.acts);
    item.el = h('div', { class: 'lib-item', role: 'row', tabindex: '-1', 'data-id': idOf(entry) }, item.thumb, item.body, item.under, item.bar);
    byEl.set(item.el, item);
    ctx.ui.contextMenu(item.el, () => menuOf(item));
    return item;
  }

  /** Shows an entry in its element: only what is another than before is touched. */
  function show(item, entry) {
    const { was } = item;
    item.entry = entry;
    const on = (what, value, fn) => {
      if (was[what] === value) return;
      was[what] = value;
      fn(value);
    };
    const text = (node) => (value) => {
      node.textContent = value;
      node.hidden = !value;
    };
    on('look', cx('lib-item', entry.folder !== undefined && 'is-folder', entry.mark === 'live' && 'is-live', entry.mark === 'loaded' && 'is-loaded', item === selected && 'is-sel'), (v) => (item.el.className = v));
    on('selected', String(item === selected), (v) => item.el.setAttribute('aria-selected', v));
    on('current', entry.mark === 'live' ? 'true' : null, (v) => (v ? item.el.setAttribute('aria-current', v) : item.el.removeAttribute('aria-current')));
    on('thumb', entry.thumb ? `*${entry.thumbKey ?? ''}` : (entry.icon ?? (entry.folder === undefined ? '' : 'folder')), (v) => {
      item.thumb.classList.toggle('is-icon', !entry.thumb);
      item.thumb.replaceChildren(...(entry.thumb ? [entry.thumb()] : v ? [iconEl(v, { size: entry.folder === undefined ? 18 : 13 })] : []));
      item.thumb.hidden = !v;
    });
    on('title', entry.title, (v) => (item.name.textContent = v));
    on('badge', JSON.stringify(entry.badge ?? null), () => {
      const { icon: sign, text: words, title } = entry.badge ?? {};
      item.badge.replaceChildren(...[sign && iconEl(sign, { size: 11 }), words].filter(Boolean));
      item.badge.title = title ?? '';
      item.badge.hidden = !entry.badge;
    });
    on('sub', entry.sub ?? '', text(item.sub));
    on('snip', entry.snippet ?? '', text(item.snip));
    on('fault', entry.fault ?? '', text(item.fault));
    on('tip', [entry.tip ?? entry.title, entry.use && !entry.use.disabled && t('library.useTip', { what: entry.use.label })].filter(Boolean).join('\n'), (v) => (item.el.title = v));
    on('drag', !!entry.cue, (v) => (item.el.draggable = v));
    on('bar', entry.progress ?? null, (v) => {
      item.bar.hidden = v == null;
      item.bar.style.width = `${v ?? 0}%`;
    });
    showButtons(item);
    // What the library puts under the item (a player) is its own element: it stays as long as it is the same one.
    if (item.below !== (entry.below ?? null)) {
      item.below = entry.below ?? null;
      item.under.replaceChildren(...(item.below ? [item.below] : []));
      item.under.hidden = !item.below;
    }
  }

  /** The buttons of an item: the library's own, then +. They are changed in place: one that is pressed twice is the same one. */
  function showButtons(item) {
    const { entry, buttons, was } = item;
    const wants = [...(entry.actions ?? []), ...(entry.cue ? [{ id: '+', icon: 'plus', title: t('common.addToRundown'), run: () => addToRundown(item) }] : [])];
    const ids = wants.map((a) => a.id).join();
    if (was.buttons !== ids) {
      was.buttons = ids;
      buttons.clear();
      for (const a of wants) {
        const button = { action: a, look: '' };
        button.el = h('button', { type: 'button', class: 'sc-btn sc-btn-sm lib-act', 'data-act': a.id, tabindex: item.el.tabIndex });
        const press = () => run(item.group, button.action.run, button.el);
        a.confirm ? ctx.ui.confirmable(button.el, { onConfirm: press }) : button.el.addEventListener('click', press);
        buttons.set(a.id, button);
      }
      item.acts.replaceChildren(...[...buttons.values()].map((b) => b.el));
      item.acts.hidden = !buttons.size;
    }
    for (const a of wants) {
      const button = buttons.get(a.id);
      button.action = a;
      const look = JSON.stringify([a.icon, a.sign, a.label, a.title, a.active, a.disabled, a.progress, a.menu]);
      if (button.look === look) continue;
      button.look = look;
      const b = button.el;
      b.classList.toggle('is-active', !!a.active);
      b.classList.toggle('is-icon', !a.label);
      b.disabled = !!a.disabled;
      b.title = a.title ?? a.label ?? '';
      b.setAttribute('aria-label', b.title);
      if (a.menu) b.setAttribute('aria-haspopup', 'menu');
      else b.removeAttribute('aria-haspopup');
      if (a.active === undefined) b.removeAttribute('aria-pressed');
      else b.setAttribute('aria-pressed', String(!!a.active));
      b.replaceChildren(
        ...[a.icon && h('span', { class: 'sc-btn-ico' }, iconEl(a.icon, { size: 11 })), a.sign && h('span', { class: 'lib-act-sign' }, iconEl(a.sign, { size: 9 })), a.label && h('span', { class: 'sc-btn-label' }, a.label), a.progress != null && h('span', { class: 'lib-act-bar', style: `width:${a.progress}%` })].filter(Boolean),
      );
    }
  }

  // ── what an item does ──
  const failed = (g, err) => ctx.toast(t('library.failed', { library: g.source.title, error: err.message }), 'error');
  /** Runs what a library offers; what it refuses is said once, here. */
  async function run(g, fn, ...args) {
    try {
      return await fn?.(...args);
    } catch (err) {
      failed(g, err);
      return undefined;
    }
  }

  let selected = null;
  const tellSoon = ctx.ui.debounce((item) => item === selected && item.entry.select?.(), 200);
  /** `soon`: an arrow key is on its way through the list, so what follows the selection waits until it stops. */
  function select(item, { soon = false } = {}) {
    const before = selected;
    selected = item;
    if (before && before !== item) show(before, before.entry);
    show(item, item.entry);
    rove(item);
    if (soon) tellSoon(item);
    else item.entry.select?.();
  }
  /** One stop for the Tab key: an item, and from it its buttons. The arrow keys go on from there. */
  let stop = null;
  function rove(item) {
    if (stop === item) return;
    for (const [x, index] of [[stop, -1], [item, 0]]) {
      if (!x) continue;
      x.el.tabIndex = index;
      for (const b of x.buttons.values()) b.el.tabIndex = index;
    }
    stop = item;
  }
  function use(item) {
    const { folder, source, use: what } = item.entry;
    if (folder !== undefined) return go(source ?? item.group.source.key, folder);
    if (what && !what.disabled) run(item.group, what.run);
  }
  async function addToRundown(item) {
    const cue = item.entry.cue?.();
    if (!cue) return;
    const res = await ctx.ui.addCue(cue);
    if (res) ctx.toast(t('common.addedToRundown', { title: cue.title ?? item.entry.title, rundown: res.rundown ?? '' }), 'info');
    else if (!ctx.ui.canAddCue()) ctx.toast(t('common.noRundown'), 'warn');
  }

  function menuOf(item) {
    if (item === naming) return [];
    const { entry, group: g } = item;
    const does = (fn) => () => run(g, fn, item.el);
    const parts = [
      [
        entry.folder === undefined && entry.use && { icon: entry.use.icon, label: entry.use.label, disabled: entry.use.disabled, onClick: () => use(item) },
        entry.cue && { icon: 'plus', label: t('common.addToRundown'), onClick: () => addToRundown(item) },
      ],
      (entry.menu?.() ?? []).map((m) => (m.run ? { ...m, onClick: does(m.run) } : m)),
      [
        entry.rename && { icon: 'edit', label: t('library.rename'), onClick: () => rename(g.source.key, idOf(entry)) },
        entry.remove && { icon: 'trash', label: entry.remove.label, confirm: true, onClick: does(entry.remove.run) },
      ],
    ];
    const items = parts.flatMap((part) => ['-', ...part.filter(Boolean)]);
    return items.filter((x, i) => x !== '-' || (i > 0 && items[i - 1] !== '-' && i < items.length - 1 && items.slice(0, i).some((y) => y !== '-')));
  }

  /** Rename in the item itself, as it is in the list now: the list may be another one than when the menu was opened. */
  function rename(key, id) {
    const item = groups.get(key)?.items.get(id);
    const what = item?.entry.rename;
    if (!what || naming) return;
    naming = item;
    const title = item.entry.title;
    let saving = null;
    ctx.ui.inlineEdit(item.name, {
      value: what.value ?? title,
      label: what.label ?? t('library.rename'),
      onCommit: (name) => {
        item.name.textContent = item.was.title = name; // until the list has it
        saving = (async () => {
          try {
            const now = await what.save(name);
            if (typeof now === 'string' && now !== id && byEl.get(document.activeElement) === item) focusOn = now;
          } catch (err) {
            failed(item.group, err);
            if (item.entry.title === title) item.name.textContent = item.was.title = title;
          }
          load(item.group.source);
        })();
      },
      onEnd: (byKey) => {
        naming = null;
        if (byKey) item.el.focus();
        if (stale && !saving) loadAll();
        stale = false;
      },
    });
    item.name.querySelector('input').select();
  }

  // ── gestures ──
  const itemOf = (e) => byEl.get(e.target.closest?.('.lib-item'));
  const onControl = (e) => !!e.target.closest('button, a, input, audio, video, iframe');
  // The second press of a double-click counts only on what the first one was on: that may have opened a folder, and then
  // another item, or the path that came up, stands under the pointer.
  let pressed = null;
  for (const type of ['mousedown', 'click', 'dblclick']) {
    const onto = (e) => {
      const it = e.target.closest?.('.lib-item, button') ?? null;
      if (type === 'mousedown' && e.detail < 2) pressed = it;
      if (e.detail < 2 || it === pressed) return;
      e.preventDefault();
      e.stopPropagation();
    };
    view.addEventListener(type, onto, true);
  }
  list.addEventListener('mousedown', (e) => naming && itemOf(e) === naming && !e.target.closest('input') && e.preventDefault()); // beside the field, in its item: it stays open
  list.addEventListener('click', (e) => {
    const item = itemOf(e);
    if (!item || item === naming || onControl(e)) return;
    if (item.entry.folder !== undefined) return e.detail < 2 && use(item);
    select(item);
  });
  list.addEventListener('dblclick', (e) => {
    const item = itemOf(e);
    if (item && item !== naming && item.entry.folder === undefined && !onControl(e)) use(item);
  });
  list.addEventListener('focusin', (e) => itemOf(e) && rove(itemOf(e)));
  list.addEventListener('keydown', (e) => {
    const item = byEl.get(e.target); // the item itself: a button in it has its own keys
    if (!item || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (e.key === 'Enter') e.repeat || use(item);
    else if (e.key === 'F2') rename(item.group.source.key, idOf(item.entry));
    else if (e.key === 'Backspace') up();
    else {
      const items = all();
      const boxes = () => items.map((x) => (x === item ? { left: NaN, right: NaN, top: NaN, bottom: NaN } : x.el.getBoundingClientRect()));
      const to = e.key === 'Home' ? items[0] : e.key === 'End' ? items.at(-1) : e.key.startsWith('Arrow') ? items[neighbour(item.el.getBoundingClientRect(), boxes(), e.key)] : null;
      if (!to) return; // nothing there: the list scrolls as it does by itself
      to.el.focus({ preventScroll: true });
      to.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      if (to.entry.folder === undefined) select(to, { soon: true });
    }
    e.preventDefault();
  });
  list.addEventListener('dragstart', (e) => {
    const item = itemOf(e);
    if (!item) return;
    const cue = item === naming ? null : item.entry.cue?.(); // while a name is typed, a drag selects its text
    if (!cue) return e.preventDefault();
    ctx.ui.cueDrag(e, cue);
    item.entry.drag?.(e.dataTransfer);
  });
  // An item that takes others (a playlist) is a target for what is dragged from here.
  const target = (e) => (ctx.ui.hasCueDrop(e) && itemOf(e)?.entry.drop ? itemOf(e) : null);
  let over = null;
  const setOver = (item) => {
    if (over === item) return;
    over?.el.classList.remove('is-over');
    over = item;
    over?.el.classList.add('is-over');
  };
  list.addEventListener('dragover', (e) => {
    setOver(target(e));
    if (!over) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
  });
  list.addEventListener('dragleave', (e) => list.contains(e.relatedTarget) || setOver(null));
  list.addEventListener('drop', (e) => {
    const item = target(e);
    setOver(null);
    if (!item) return;
    e.preventDefault();
    e.stopPropagation();
    run(item.group, item.entry.drop, ctx.ui.cueDrop(e));
  });

  // ── files from the computer: dropped on the panel, or picked ──
  const canUpload = () => (query ? null : (open()?.api?.upload ?? null));
  const upload = (files) => {
    const g = groups.get(at.source);
    if (files.length && canUpload() && g) run(g, canUpload().run, files, at.path);
  };
  const hasFiles = (e) => !!e.dataTransfer?.types?.includes('Files') && !!canUpload();
  const setDropping = (on) => {
    view.classList.toggle('is-dropping', on);
    if (on) view.dataset.hint = canUpload().hint ?? canUpload().label;
  };
  view.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    setDropping(true);
  });
  view.addEventListener('dragleave', (e) => view.contains(e.relatedTarget) || setDropping(false));
  view.addEventListener('drop', (e) => {
    setDropping(false);
    if (!hasFiles(e)) return;
    e.preventDefault();
    upload([...e.dataTransfer.files]);
  });
  function pickFiles() {
    const { accept } = canUpload();
    const picker = Object.assign(document.createElement('input'), { type: 'file', multiple: true, ...(accept ? { accept } : {}) });
    picker.onchange = () => upload([...picker.files]);
    picker.click();
  }

  // ── header: search, look, then what the open library can do ──
  let sought = ''; // the search that is in view
  const seek = () => {
    searchSoon.cancel();
    sought = query;
    loadView();
  };
  const searchSoon = ctx.ui.debounce(() => seek(), 140);
  const search = ctx.header.addInput({
    type: 'search',
    placeholder: t('library.search'),
    title: t('library.search'),
    onInput: (text) => {
      const before = query;
      query = text.trim();
      if (query === before) return;
      asked.clear();
      drawPath();
      scrollTo = query ? 0 : (places.get(placeOf()) ?? 0);
      if (!before) places.set(placeOf(), scroll.scrollTop);
      query ? searchSoon() : seek();
    },
    onSubmit: () => askWeb(),
  });
  search.el.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' || !all().length) return;
    e.preventDefault();
    const [first] = all();
    first.el.focus();
    if (first.entry.folder === undefined) select(first, { soon: true });
  });
  function clearSearch() {
    query = sought = '';
    asked.clear();
    search.el.value = '';
    searchSoon.cancel();
  }
  /** One web library's button: ask it alone, once for each search. */
  function askSource(source) {
    if (!query || !source || asked.get(source.key) === query) return;
    asked.set(source.key, query);
    if (sought !== query) return seek();
    load(source);
  }
  /** Enter: the libraries on the web are asked too, once for each search. */
  function askWeb() {
    if (!query) return;
    const pending = wanted().filter((source) => source.onEnter && asked.get(source.key) !== query);
    if (!pending.length) return;
    for (const source of pending) asked.set(source.key, query);
    if (sought !== query) return seek();
    for (const source of pending) load(source);
  }

  const viewBtn = ctx.header.addToggle({
    icon: rows ? 'list' : 'grid',
    title: t(rows ? 'library.cards' : 'library.rows'),
    value: rows,
    onChange: (v) => {
      rows = v;
      ctx.state.set({ rows });
      viewBtn.setIcon(rows ? 'list' : 'grid');
      viewBtn.setTitle(t(rows ? 'library.cards' : 'library.rows'));
      draw();
    },
  });

  function toolsOf(source) {
    const api = source?.api;
    if (!api) return [];
    return [
      ...(api.tools ?? []).map((tool) => ({ ...tool, run: (anchor) => run(groups.get(source.key) ?? { source }, tool.run, anchor, at.path) })),
      ...(api.upload ? [{ icon: 'upload', label: api.upload.label, make: true, run: pickFiles }] : []),
      { icon: 'refresh', label: t('library.refresh'), always: true, run: refresh },
    ];
  }
  function drawTools() {
    for (const tool of tools) tool.remove();
    tools = toolsOf(open()).map(({ icon: sign, label, always, run: press }) => Object.assign(ctx.header.addButton({ icon: sign, title: label, onClick: (_e, btn) => press(btn.el) }), { always }));
    drawPath();
  }
  /** Look again: a library that keeps what it read is told to forget it first. */
  async function refresh() {
    const source = open();
    if (source?.api?.refresh) await run(groups.get(source.key) ?? { source }, source.api.refresh, at.path);
    loadAll();
  }

  ctx.commands.define({ id: 'shell.searchLibrary', scope: 'panel', keys: ['/'] });
  ctx.commands.handle('shell.searchLibrary', () => {
    search.focus();
    search.el.select();
  });

  // ── start ──
  ctx.onExtensionsChange((_id, change) => (change.manifest || change.state || change.catalogs) && syncSources());
  ctx.bus.on('status', (s) => s === 'online' && loadAll());
  syncSources();
  if (!sources.size) loadView();
  return () => {
    disposed = true;
    clearTimeout(patience);
    clearTimeout(drawing);
    clearTimeout(redrawing);
    pendingRedraw.clear();
    searchSoon.cancel();
    tellSoon.cancel();
    for (const source of sources.values()) source.dispose();
  };
}
