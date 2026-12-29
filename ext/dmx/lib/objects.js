/**
 * The one "show objects" view the DMX object panels are built from (Fixtures, Groups, Presets, Effects, Types,
 * Outputs; the Cues panel uses its table pieces): one kind of record (`dmx/<kind>/<id>`) as tiles or as a table,
 * switched in the header (remembered per panel in `ctx.state.view`).
 *
 *  - Tiles operate: a click runs the panel's action (select, recall, start). States are the kit's live vocabulary
 *    (`.sc-tile` is-sel / is-live / is-next / is-off), a thumbnail sits behind the label where the kind has one, and
 *    press-and-swipe selects a range where the panel enables it.
 *  - The table edits: the shared table of records (@studio/record-table), a column per declared field and per live
 *    parameter declared beside the record, where a reference reads as the name of its record and a picture shows
 *    (`showTable`). A row click selects the object for the Inspector. Row states come from the kit (`.sc-tbl-row`
 *    is-live / is-next / is-warn).
 *  - Both: ＋ in the header, the empty state, the selection highlight, and each item's context menu: the panel's own
 *    items, then edit in the Inspector (selects it), duplicate, delete (a second click confirms).
 *
 *   mountObjects(el, ctx, (api) => ({
 *     kind, views: ['tiles', 'table'] | ['table'], view: default view,
 *     rows() → records (default: every record of the kind),
 *     tile(r) → { label?, sub?, image? (default: the record's), thumb?, state?, title? },  onTile(r, e),  swipe: { base(), select(ids, { add }) },
 *     selected(r), rowClass(r), onRow(r, e), rowVersion(r) (derived columns), menu(r) → items,
 *     fields: [field order], hide: [fields], hidden: [columns off by default], cells: { field: column overrides },
 *     look(r) → { image?, thumb? } (one column for the image or what the record looks like),
 *     columns(api) → extra columns,  actions(r, { duplicate, remove }) → the buttons of a row,
 *     add(anchor, event) | false, addTitle, duplicate(r), remove(r),  header(api) (controls between the spacer and ＋; a function it
 *     returns runs with every render),
 *     readout(rows) → header text, watch: [kinds whose changes re-render], empty: [text, hint], banner: text,
 *     pick(r) (edit in the Inspector; default: select the record)
 *   })) → api { ctx, t, h, show, model, sel, kind, render(), view }   (`configure(api)` returns the spec)
 *
 * A panel of several kinds (Types) returns a list of specs: it shows one at a time, chosen by a toggle in the header
 * (`title`, `hint`: the option's label and tooltip; remembered per panel in `ctx.state.kind`), and ＋ adds that kind.
 * Each kind has its own views; the banner is the first spec's.
 *
 * Nothing here keeps state outside the panel's closure.
 */
import { recordTable } from '@studio/record-table';
import { segmented } from '@studio/schema-form';
import { useShow } from './store.js';
import { list, nextId, recordKey } from './model.js';
import { incrementName } from './patch-math.js';
import { dmxSelection, formSchema, injectStyles, kindTitle, nameOf, newRecord, patchRecord, putRecord, removeRecord, thumbCanvas } from './ui.js';
import { imageWidget, openPictures, picture } from './pictures.js';
import { VIEWS, pickView, refKind, refKinds, swipeIds } from './views.js';

// The pure view math lives in ./views.js (Node-testable); re-exported so consumers keep importing it here.
export { VIEWS, pickView, refKinds, swipeIds };

// ───────────────────────── columns ─────────────────────────

/** The `#` column. */
export const idColumn = (cell) => ({ id: 'id', title: '#', width: '36px', align: 'right', mono: true, sortable: true, hideable: false, value: (r) => r.id, ...(cell ? { cell } : {}) });

/** What a picture's column is: the picture, and its picker under the cell. */
const PICTURE = { width: 'minmax(36px, .2fr)', align: 'center', mono: false, sortable: false };

/**
 * The shared table of records (@studio/record-table) of one kind of show object: `#` first, a reference by the name of its
 * record, a picture as the picture. `keyOf(r)` is the record's KV key (default `dmx/<kind>/<id>`), `cells` overrides parts
 * of a column, `before` and `after` are the panel's own columns; the rest are the table's options.
 * `look(r)` → { image, thumb } is for a kind that looks like something without an image too: one column after `before`
 * shows either, and editing it picks the image, so the `image` field has no column of its own.
 */
export function showTable(ctx, model, { kind, keyOf = (r) => recordKey(kind, r.id), before = [idColumn()], cells = {}, look = null, hide = [], ...options }) {
  const form = () => formSchema(keyOf({ id: 1 }), model);
  const props = form()?.schema.properties ?? {};
  const pictures = Object.entries(props).filter(([, s]) => s['x-ui']?.widget === 'dmxImage');
  const lookColumn = look && {
    id: 'look',
    title: ctx.t('objects.look'),
    width: '48px',
    className: 'dmx-look',
    value: () => '',
    cell: (r) => (({ image, thumb }) => picture(ctx, image) ?? thumbCanvas(thumb, { w: 96, h: 60, cls: '' }) ?? '')(look(r)),
    version: (r) => JSON.stringify([r.image, look(r)]),
    edit: (r) => ({ open: (cell) => openPictures(ctx, cell, { value: r.image ?? '', set: props.image?.['x-ui']?.pictures, onPick: (image) => patchRecord(ctx, keyOf(r), { image }) }) }),
  };
  return recordTable(ctx, {
    keyOf,
    form,
    before: look ? [...before, lookColumn] : before,
    hide: look ? [...hide, 'image'] : hide,
    cells: { ...cells, ...Object.fromEntries(pictures.map(([prop]) => [prop, { ...PICTURE, cell: (r) => ctx.ui.h('span', { class: 'dmx-pic-cell' }, picture(ctx, r[prop])), ...cells[prop] }])) },
    text(s, value) {
      const ref = refKind(s);
      if (!ref || value == null) return undefined;
      const { none } = s['x-ui'];
      return none && !value ? ctx.t(none) : nameOf(model, ref, value);
    },
    edit(e) {
      const ui = e.schema['x-ui'];
      if (ui?.widget === 'dmxImage') return { open: (cell) => openPictures(ctx, cell, { value: e.value ?? '', set: ui.pictures, onPick: e.onCommit }) };
      return { ...e, widgets: { dmxImage: imageWidget(ctx) } };
    },
    ...options,
  });
}

// ───────────────────────── tiles ─────────────────────────

/**
 * A grid of `.sc-tile` buttons, updated in place by id: `set(items)` with items
 * `{ id, label, sub?, image?, thumb?, state?, title?, num? }` (`image`: an image field's value, shown instead of the thumbnail; `current`: the one that is on). `size`: the pixels a thumbnail is painted with. `onClick(item, e)`, `menu(item)` → context menu items,
 * `swipe(ids, { add })` (optional) selects the range a press-and-swipe covers, `cue(item)` (optional) is the cue a tile
 * dragged to the Rundown makes.
 */
export function createTiles(ctx, { onClick, menu = null, swipe = null, cue = null, className = '', size = {} } = {}) {
  const { h } = ctx.ui;
  const el = h('div', { class: `sc-tiles${swipe ? ' swipe' : ''}${className ? ` ${className}` : ''}`, role: 'group' });
  const tiles = new Map(); // id → { el, key }
  let items = new Map(); // id → item
  let order = [];

  const build = (it) => {
    const b = h('button', { type: 'button', class: 'sc-tile', 'data-id': String(it.id) });
    if (menu) ctx.ui.contextMenu(b, () => (items.has(it.id) ? menu(items.get(it.id)) : []));
    if (cue) {
      b.draggable = true;
      b.addEventListener('dragstart', (e) => ctx.ui.cueDrag(e, cue(items.get(it.id))));
    }
    return b;
  };
  const fill = (b, it) => {
    const media = picture(ctx, it.image, 'sc-tile-thumb') ?? thumbCanvas(it.thumb, { ...size, cls: 'sc-tile-thumb' });
    b.className = `sc-tile${it.state ? ` ${it.state}` : ''}`;
    b.title = it.title ?? '';
    if (it.state?.includes('is-sel')) b.setAttribute('aria-pressed', 'true');
    else b.removeAttribute('aria-pressed');
    if (it.current) b.setAttribute('aria-current', 'true');
    else b.removeAttribute('aria-current');
    b.replaceChildren(...[media, h('span', { class: 'sc-tile-num' }, String(it.num ?? it.id)), h('span', { class: 'sc-tile-label' }, it.label ?? ''), it.sub ? h('span', { class: 'sc-tile-sub' }, it.sub) : null].filter(Boolean));
  };

  // ── press and swipe ──
  let drag = null;
  let swallow = false;
  const indexOf = (node) => {
    const b = node?.closest?.('.sc-tile[data-id]');
    return b && el.contains(b) ? order.indexOf(Number(b.dataset.id)) : -1;
  };
  if (swipe) {
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const i = indexOf(e.target);
      if (i >= 0) drag = { anchor: i, last: i, moved: false, add: e.shiftKey || e.metaKey || e.ctrlKey };
    });
    el.addEventListener('pointermove', (e) => {
      if (!drag || !(e.buttons & 1)) return;
      const i = indexOf(document.elementFromPoint(e.clientX, e.clientY));
      if (i < 0 || i === drag.last) return;
      drag.moved = true;
      drag.last = i;
      swipe(swipeIds(order, drag.anchor, i), { add: drag.add });
    });
    const end = () => {
      if (drag?.moved) {
        swallow = true;
        setTimeout(() => (swallow = false), 0);
      }
      drag = null;
    };
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
    ctx.addDisposer(() => {
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
    });
  }
  el.addEventListener('click', (e) => {
    const b = e.target.closest?.('.sc-tile[data-id]');
    if (!b || swallow) return;
    const it = items.get(Number(b.dataset.id));
    if (it) onClick?.(it, e);
  });

  return {
    el,
    set(list) {
      items = new Map(list.map((it) => [it.id, it]));
      order = list.map((it) => it.id);
      const els = list.map((it) => {
        let tile = tiles.get(it.id);
        if (!tile) tiles.set(it.id, (tile = { el: build(it), key: null }));
        const key = JSON.stringify([it.label, it.sub, it.state, it.title, it.image, it.thumb, it.num, it.current]);
        if (tile.key !== key) {
          tile.key = key;
          fill(tile.el, it);
        }
        return tile.el;
      });
      for (const id of tiles.keys()) if (!items.has(id)) tiles.delete(id);
      if (els.length !== el.children.length || els.some((x, i) => el.children[i] !== x)) el.replaceChildren(...els);
    },
  };
}

// ───────────────────────── the view ─────────────────────────

/** The default menu of a show object: edit in the Inspector (select it), duplicate, delete (a second click confirms). */
function baseMenu(api, r, { pick, duplicate, remove }) {
  const t = api.t;
  return [
    { icon: 'edit', label: t('objects.edit'), onClick: () => pick(r) },
    { icon: 'copy', label: t('objects.duplicate'), onClick: () => duplicate(r) },
    '-',
    { icon: 'trash', label: t('objects.delete'), confirm: true, onClick: () => remove(r) },
  ];
}

/** The defaults of a kind's actions (add a record, duplicate, delete, select for the Inspector). */
function actions(api, spec) {
  const { ctx, t, model, sel } = api;
  const kind = spec.kind;
  const pick = spec.pick ?? ((r) => sel.pick(kind, r.id));
  return {
    pick,
    add:
      spec.add ??
      (() => {
        const id = nextId(model, kind);
        putRecord(ctx, recordKey(kind, id), newRecord(model, kind, id, t));
        sel.pick(kind, id);
      }),
    duplicate:
      spec.duplicate ??
      ((r) => {
        const { id: _id, ...rec } = r;
        putRecord(ctx, recordKey(kind, nextId(model, kind)), { ...rec, name: incrementName(rec.name) });
      }),
    remove: spec.remove ?? ((r) => removeRecord(ctx, recordKey(kind, r.id))),
  };
}

/**
 * The table of one kind with the panel's selection, row states and menus. Returns
 * { el, render(), kinds } (`kinds`: what its cells show, for the panel's change filter).
 */
function objectTable(api, spec) {
  const { ctx, t, model, sel } = api;
  const kind = spec.kind;
  const acts = actions(api, spec);
  const f = formSchema(recordKey(kind, 1), model);
  const kinds = new Set([kind, ...(f ? refKinds(f.schema) : []), ...(spec.watch ?? [])]);
  const refNames = () => JSON.stringify([...kinds].filter((k) => k !== kind && model.rec[k]).map((k) => [...model.rec[k]].map(([id, r]) => [id, r.name])));
  let epoch = '';
  const rows = () => spec.rows?.() ?? list(model, kind);
  const table = showTable(ctx, model, {
    kind,
    fields: spec.fields,
    hide: spec.hide,
    cells: spec.cells,
    look: spec.look,
    after: spec.columns?.(api) ?? [],
    ...(spec.actions && { actions: { cell: (r) => spec.actions(r, acts), version: (r) => JSON.stringify([r, spec.actions(r, acts)]) } }),
    label: spec.label ?? kindTitle(t, kind),
    empty: spec.emptyText ?? t('objects.none'),
    rowVersion: (r) => `${JSON.stringify(r)}|${epoch}|${spec.rowVersion?.(r) ?? ''}`,
    rowSelected: spec.selected ?? ((r) => sel.isPicked(kind, r.id)),
    rowClass: spec.rowClass,
    onRowClick: spec.onRow ?? ((r) => acts.pick(r)),
    rowMenu: (r) => {
      const own = spec.menu?.(r) ?? [];
      return [...own, ...(own.length ? ['-'] : []), ...baseMenu(api, r, acts)];
    },
    store: spec.store ?? `cols.${kind}`,
    hidden: spec.hidden ?? [],
  });
  return {
    el: table.el,
    kinds,
    acts,
    rows,
    render() {
      epoch = refNames();
      const rs = rows();
      table.setRows(rs);
      return rs;
    },
  };
}

/** Mount a show-objects panel (see the header). */
export function mountObjects(el, ctx, configure) {
  const { h, Empty, Banner } = ctx.ui;
  const t = ctx.t;
  injectStyles(ctx);
  const show = useShow(ctx);
  const model = show.model;
  const sel = dmxSelection(ctx, show);
  let view = 'table';
  const api = {
    ctx,
    t,
    h,
    show,
    model,
    sel,
    render: () => render(),
    get view() {
      return view;
    },
  };
  /** One kind of the panel: its spec and what it shows, the body built when it is first shown. */
  const parts = [configure(api)].flat().map((spec) => ({ spec, acts: actions(api, spec), empty: h('div', { hidden: true }, Empty(...(spec.empty ?? [t('objects.none')]))), tiles: null, table: null }));
  let part = parts.find((p) => p.spec.kind === ctx.state.get().kind) ?? parts[0];
  Object.defineProperty(api, 'kind', { get: () => part.spec.kind });
  const first = parts[0].spec;
  const viewsOf = ({ spec }) => spec.views ?? VIEWS;
  let chosen = ctx.state.get().view; // a kind without this view shows its own
  view = pickView(chosen, viewsOf(part), part.spec.view);

  // ── header: kind · readout · view toggle · spacer · the panel's controls · ＋ ──
  if (parts.length > 1) {
    ctx.header.add(
      segmented({
        options: parts.map(({ spec }) => ({ value: spec.kind, label: spec.title ?? kindTitle(t, spec.kind), title: spec.hint })),
        value: part.spec.kind,
        label: t('objects.kind'),
        onChange: (kind) => {
          part = parts.find((p) => p.spec.kind === kind);
          ctx.state.set({ kind });
          layout();
          render();
        },
      }).el,
    );
  }
  const readout = parts.some((p) => p.spec.readout) ? ctx.header.addText('', { mono: true, title: first.readoutTitle ?? '' }) : null;
  const viewToggle = parts.some((p) => viewsOf(p).length > 1)
    ? ctx.header.addToggle({
        icon: 'list',
        title: t('objects.table'),
        value: view === 'table',
        onChange: (on) => {
          chosen = on ? 'table' : 'tiles';
          ctx.state.set({ view: chosen });
          layout();
          render();
        },
      })
    : null;
  ctx.header.addSpacer();
  const headerSyncs = parts.map((p) => p.spec.header?.(api)).filter((f) => typeof f === 'function');
  const addBtn = parts.some((p) => p.spec.add !== false) ? ctx.header.addButton({ icon: 'plus', title: '', onClick: (e, btn) => part.acts.add(btn.el, e) }) : null;

  // ── body ──
  const banner = first.banner ? Banner({ level: 'warn', hidden: true }, first.banner) : null;
  const host = h('div', { class: 'dmx-objs' });
  el.append(h('div', { class: 'sc-view' }, banner, host));

  let watch = null; // the kinds this view shows
  const rowsOf = ({ spec }) => spec.rows?.() ?? list(model, spec.kind);
  const tileItems = ({ spec }, rs) =>
    rs.map((r) => {
      const d = spec.tile?.(r) ?? {};
      const picked = (spec.selected ?? ((x) => sel.isPicked(spec.kind, x.id)))(r);
      const state = [d.state, picked && !d.state?.includes('is-sel') ? 'is-sel' : ''].filter(Boolean).join(' ');
      return { id: r.id, label: r.name || String(r.id), image: r.image, ...d, state };
    });

  /** The tiles of a kind. */
  function buildTiles({ spec, acts }) {
    const record = (it) => (model.rec[spec.kind].has(it.id) ? { ...model.rec[spec.kind].get(it.id), id: it.id } : null);
    const menu = (r) => {
      const own = spec.menu?.(r) ?? [];
      return [...own, ...(own.length ? ['-'] : []), ...baseMenu(api, r, acts)];
    };
    return createTiles(ctx, {
      onClick: (it, e) => spec.onTile?.(record(it) ?? it, e),
      menu: (it) => (record(it) ? menu(record(it)) : []),
      swipe: spec.swipe ? (ids, { add }) => spec.swipe.select(add ? [...new Set([...spec.swipe.base(), ...ids])] : ids, { add }) : null,
    });
  }

  function layout() {
    const { spec, empty } = part;
    watch = null;
    view = pickView(chosen, viewsOf(part), spec.view);
    if (viewToggle) {
      viewToggle.el.hidden = viewsOf(part).length < 2;
      viewToggle.value = view === 'table';
    }
    if (addBtn) {
      addBtn.el.hidden = spec.add === false;
      addBtn.setTitle(spec.addTitle ?? t('objects.add', { kind: kindTitle(t, spec.kind) }));
    }
    if (view === 'tiles') {
      part.tiles ??= buildTiles(part);
      host.replaceChildren(h('div', { class: 'sc-scroll' }, part.tiles.el, empty));
      return;
    }
    part.table ??= objectTable(api, spec);
    host.replaceChildren(part.table.el, empty);
  }

  function render() {
    const { spec, empty, tiles, table } = part;
    const rs = rowsOf(part);
    empty.hidden = rs.length > 0;
    if (view === 'tiles') {
      tiles.el.hidden = !rs.length;
      tiles.set(tileItems(part, rs));
    } else {
      table.el.hidden = !rs.length;
      table.render();
    }
    if (readout) readout.set(spec.readout?.(rs) ?? '');
    if (banner) banner.hidden = ctx.backend.online;
    for (const sync of headerSyncs) sync();
  }

  // Re-render only for changes this view shows (the programmer moves at fader speed), and once the mirror is rebuilt:
  // it resolves the groups.
  const watched = ({ spec }) => {
    const f = formSchema(recordKey(spec.kind, 1), model);
    return new Set([spec.kind, ...(f ? refKinds(f.schema) : []), ...(spec.watch ?? [])]);
  };
  show.on((change) => {
    watch ??= watched(part);
    if (change.all || change.structural || [...change.kinds].some((k) => watch.has(k))) render();
  });
  sel.on(() => render());
  ctx.backend.onChange(() => render());
  layout();
  render();
  return api;
}
