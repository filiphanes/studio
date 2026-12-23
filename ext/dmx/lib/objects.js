/**
 * The one "show objects" view the DMX object panels are built from (Fixtures, Groups, Presets, Effects, Types,
 * Outputs; the Cues panel uses its table pieces): one kind of record (`dmx/<kind>/<id>`) as tiles or as a table,
 * switched in the header (remembered per panel in `ctx.state.view`).
 *
 *  - Tiles operate: a click runs the panel's action (select, recall, start). States are the kit's live vocabulary
 *    (`.sc-tile` is-sel / is-live / is-next / is-off), a thumbnail sits behind the label where the kind has one, and
 *    press-and-swipe selects a range where the panel enables it.
 *  - The table edits: a column per declared field of the record's schema (the manifest), edited in place with a
 *    revision check (`fieldEdit`/`fieldText` in ui.js: references are selects labelled `<id> · <name>`, lists open a
 *    form), plus the panel's read-outs and live faders. A row click selects the object for the Inspector. Row
 *    states come from the kit (`.sc-tbl-row` is-live / is-next / is-warn).
 *  - Both: ＋ in the header, the empty state, the selection highlight, and each item's context menu: the panel's own
 *    items, then edit in the Inspector (selects it), duplicate, delete (hold).
 *
 *   mountObjects(el, ctx, (api) => ({
 *     kind, views: ['tiles', 'table'] | ['table'], view: default view,
 *     rows() → records (default: every record of the kind),
 *     tile(r) → { label?, sub?, image? (default: the record's), thumb?, state?, title? },  onTile(r, e),  swipe: { base(), select(ids) },
 *     selected(r), rowClass(r), onRow(r, e), rowVersion(r) (derived columns), menu(r) → items,
 *     fields: [field order], hide: [fields], hidden: [columns off by default], cells: { field: column overrides },
 *     columns(api) → extra columns,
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
import { createTable } from '@studio/table';
import { segmented } from '@studio/schema-form';
import { deref } from '@studio/schema-registry';
import { useShow } from './store.js';
import { list, nextId, recordKey } from './model.js';
import { incrementName } from './patch-math.js';
import { dmxSelection, fieldEdit, fieldText, formSchema, injectStyles, kindTitle, label, newRecord, putRecord, thumbCanvas } from './ui.js';
import { picture } from './pictures.js';
import { VIEWS, columnShape, orderFields, pickView, refKinds, swipeIds, withUnit } from './views.js';

// The pure view math lives in ./views.js (Node-testable); re-exported so consumers keep importing it here.
export { VIEWS, columnShape, orderFields, pickView, refKinds, swipeIds, withUnit };

// ───────────────────────── columns ─────────────────────────

/** The `#` column. */
export const idColumn = (cell) => ({ id: 'id', title: '#', width: '36px', align: 'right', mono: true, sortable: true, hideable: false, value: (r) => r.id, ...(cell ? { cell } : {}) });

/**
 * One column per declared field of a record (its schema from the manifest), each editable in place. `keyOf(r)` is
 * the record's KV key (default `dmx/<kind>/<id>`); `cells` overrides parts of a field's column.
 */
export function schemaColumns(ctx, model, { kind, keyOf = (r) => recordKey(kind, r.id), sample, fields = [], hide = [], cells = {} }) {
  const t = ctx.t;
  const f = formSchema(sample ?? keyOf({ id: 1 }), model);
  const props = f?.schema?.properties ?? {};
  return orderFields(props, fields)
    .filter((p) => !hide.includes(p))
    .map((prop) => {
      const raw = props[prop];
      const s = deref(raw, f.root);
      const ref = s['x-ui']?.ref;
      return {
        id: prop,
        title: s.titleKey ? t(s.titleKey) : prop,
        ...columnShape(prop, s),
        value: (r) => (s.type === 'array' ? (r[prop]?.length ?? 0) : ref ? label(model, ref, r[prop]) : r[prop]),
        cell: s['x-ui']?.widget === 'dmxImage' ? (r) => ctx.ui.h('span', { class: 'dmx-pic-cell' }, picture(ctx, r[prop])) : (r) => withUnit(fieldText(t, model, raw, f.root, r[prop]), s['x-ui']?.unit),
        edit: (r) => fieldEdit(ctx, model, keyOf(r), r, prop),
        ...cells[prop],
      };
    });
}

/** A thumbnail column (`spec(r)` → a lib/thumbs.js spec, or null). */
export const thumbColumn = (title, spec, version = (r) => JSON.stringify(r.values ?? [])) => ({
  id: 'thumb',
  title,
  width: 'minmax(44px, .2fr)',
  value: () => '',
  cell: (r) => thumbCanvas(spec(r), { w: 48, h: 18, cls: 'dmx-thumb-cell' }) ?? '',
  version,
});

/**
 * A live fader per row (a group master, an effect's size, a cuelist's level): built once per row, so a re-render
 * never drops a drag; `sync()` feeds the live values in. `get(id)` and `set(id, v)` work in 0..1; `readout: false`
 * hides the fader's own percentage (a value with another unit shows it in its own column).
 */
export function faderColumn(ctx, { id, title, width = 'minmax(80px, .8fr)', get, set, format = 'pct', readout = true, cellTitle }) {
  const { h } = ctx.ui;
  const faders = new Map(); // row id → its fader
  return {
    column: {
      id,
      title,
      width,
      value: (r) => get(r.id),
      version: () => 0,
      ...(cellTitle ? { cellTitle } : {}),
      cell: (r) => {
        const fd = h('sc-fader', { orientation: 'horizontal', format, default: '1' });
        faders.set(r.id, fd);
        fd.value = get(r.id);
        fd.addEventListener('input', (e) => set(r.id, e.detail.value));
        return h('span', { class: readout ? 'dmx-fader-cell' : 'dmx-fader-cell bare' }, fd);
      },
    },
    /** Feed the live values in; `ids` (the rows shown) prunes faders of rows that went away. */
    sync(ids = null) {
      const keep = ids && new Set(ids);
      for (const [rid, fd] of faders) {
        if (keep && !keep.has(rid)) faders.delete(rid);
        else fd.value = get(rid);
      }
    },
  };
}

// ───────────────────────── tiles ─────────────────────────

/**
 * A grid of `.sc-tile` buttons, updated in place by id: `set(items)` with items
 * `{ id, label, sub?, image?, thumb?, state?, title?, num? }` (`image`: an image field's value, shown instead of the thumbnail). `onClick(item, e)`, `menu(item)` → context menu items,
 * `swipe(ids, { add })` (optional) selects the range a press-and-swipe covers.
 */
export function createTiles(ctx, { onClick, menu = null, swipe = null, className = '' } = {}) {
  const { h } = ctx.ui;
  const el = h('div', { class: `sc-tiles${swipe ? ' swipe' : ''}${className ? ` ${className}` : ''}`, role: 'group' });
  const tiles = new Map(); // id → { el, key }
  let items = new Map(); // id → item
  let order = [];

  const build = (it) => {
    const b = h('button', { type: 'button', class: 'sc-tile', 'data-id': String(it.id) });
    if (menu) ctx.ui.contextMenu(b, () => (items.has(it.id) ? menu(items.get(it.id)) : []));
    return b;
  };
  const fill = (b, it) => {
    const media = picture(ctx, it.image, 'sc-tile-thumb') ?? thumbCanvas(it.thumb, { cls: 'sc-tile-thumb' });
    b.className = `sc-tile${it.state ? ` ${it.state}` : ''}`;
    b.title = it.title ?? '';
    if (it.state?.includes('is-sel')) b.setAttribute('aria-pressed', 'true');
    else b.removeAttribute('aria-pressed');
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
        const key = JSON.stringify([it.label, it.sub, it.state, it.title, it.image, it.thumb, it.num]);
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

/** The default menu of a show object: edit in the Inspector (select it), duplicate, delete (hold). */
function baseMenu(api, r, { pick, duplicate, remove }) {
  const t = api.t;
  return [
    { icon: 'edit', label: t('objects.edit'), onClick: () => pick(r) },
    { icon: 'copy', label: t('objects.duplicate'), onClick: () => duplicate(r) },
    '-',
    { icon: 'trash', label: t('objects.delete'), hold: true, onClick: () => remove(r) },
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
    remove: spec.remove ?? ((r) => ctx.kv.write(recordKey(kind, r.id), undefined)),
  };
}

/**
 * The table of one kind: schema columns + the spec's extras, selection, row states and menus. Returns
 * { el, render(), table, kinds } (`kinds`: what its cells show, for the panel's change filter).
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
  const extra = spec.columns?.(api) ?? [];
  const faders = extra.filter((c) => c?.column);
  const table = createTable({
    fill: true,
    label: spec.label ?? kindTitle(t, kind),
    empty: spec.emptyText ?? t('objects.none'),
    rowKey: (r) => String(r.id),
    rowVersion: (r) => `${JSON.stringify(r)}|${epoch}|${spec.rowVersion?.(r) ?? ''}`,
    rowSelected: spec.selected ?? ((r) => sel.isPicked(kind, r.id)),
    rowClass: spec.rowClass,
    onRowClick: spec.onRow ?? ((r) => acts.pick(r)),
    rowMenu: (r) => {
      const own = spec.menu?.(r) ?? [];
      return [...own, ...(own.length ? ['-'] : []), ...baseMenu(api, r, acts)];
    },
    state: ctx.state,
    store: spec.store ?? `cols.${kind}`,
    hidden: spec.hidden ?? [],
    columns: [idColumn(), ...schemaColumns(ctx, model, { kind, fields: spec.fields, hide: spec.hide, cells: spec.cells }), ...extra.map((c) => c?.column ?? c).filter(Boolean)],
  });
  return {
    el: table.el,
    table,
    kinds,
    acts,
    rows,
    render() {
      epoch = refNames();
      const rs = rows();
      table.setRows(rs);
      for (const fd of faders) fd.sync(rs.map((r) => r.id));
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
      swipe: spec.swipe ? (ids, { add }) => spec.swipe.select(add ? [...new Set([...spec.swipe.base(), ...ids])] : ids) : null,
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
