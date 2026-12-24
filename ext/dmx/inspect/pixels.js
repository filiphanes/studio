/**
 * The `dmxPixels` form widget: the pixel map of an effect, as the form that its schema makes: the settings, and the areas as
 * a table that begins with a row for all of them. Only what the schema cannot say is here:
 *
 *  - the pictures to choose from, which the extension that has them names;
 *  - the first cell of an area: the fixture or the group that it is of, with a menu of those that can take its place. ＋ is
 *    the menu of the Pixels panel;
 *  - the rows picked: the areas that are picked in the Pixels panel, and the other way round;
 *  - the most pixels of a map.
 *
 *   const { widget, update, dispose } = pixelsWidget(ctx, show, id)      update(): the selection has changed
 */
import { contributions } from '@studio/extensions';
import { recordForm, schemaEditor } from '@studio/schema-form';
import { applyAtPath } from '@studio/schema-registry';
import { list } from '../lib/model.js';
import { PIXELS_MAX, countOf, freeFor, withTarget, withTargets } from '../lib/pixels.js';
import { dmxSelection, pickAreas, pixelItems, targetLabel } from '../lib/ui.js';

const CSS = `
.dmx-target { display:flex; align-items:center; gap:3px; padding:0 4px; text-align:left; cursor:pointer; }
.dmx-target:disabled { cursor:default; }
.dmx-target > span { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.dmx-target > .sc-ico { flex:none; color:var(--text-faint); }
`;

/** What there is to show, by the extension that has the picture: fn([{ value, label }]) now and when it changes. Returns stop(). */
function pictureSources(ctx, fn) {
  const entry = contributions('dmx.picture').find((e) => typeof e.module === 'string');
  if (!entry) return () => {};
  // The view of the Pixels panel, never told to show anything.
  const view = ctx.mountView(document.createElement('div'), entry, { follow() {}, onSources: fn, onAspect() {} });
  view.ready.catch((err) => ctx.reportError(err));
  return view.dispose;
}

export function pixelsWidget(ctx, show, effectId) {
  const { h, iconEl, injectCss, openMenu } = ctx.ui;
  const t = ctx.t;
  const { model } = show;
  const sel = dmxSelection(ctx, show);
  injectCss('dmx-pixels', CSS);
  let update = () => {};
  let stop = () => {};

  const widget = ({ id, schema, value, emit, t: ft }) => {
    let map = value;
    const areas = () => map?.areas ?? [];
    const pick = (numbers) => pickAreas(ctx, show, effectId, areas(), numbers);

    function change(next) {
      const cells = countOf(next.areas);
      if (cells > PIXELS_MAX && cells > countOf(areas())) {
        ctx.toast(t('pixels.tooMany', { n: PIXELS_MAX }), 'warn');
        return form.set(map);
      }
      map = next;
      emit(next);
    }
    /** A new map, with its areas `at` picked. */
    const take = ({ map: next, at }) => {
      change(next);
      form.set(map);
      pick(at);
    };

    /** The picture: a select once the names are here; a name that is not among them keeps its place. */
    function dmxPicture({ id, schema: p, value, emit, readOnly }) {
      const el = h('div', { style: 'display:grid; min-width:0' });
      let now = value;
      let sources = [];
      let editor = null;
      const build = () => {
        const options = sources.length && !sources.some((s) => s.value === now) ? [{ value: now, label: `${now} ?` }, ...sources] : sources;
        editor = schemaEditor('source', options.length ? { ...p, enum: options.map((o) => o.value), gddOptions: { labels: Object.fromEntries(options.map((o) => [o.value, o.label])) } } : p, now, {
          idPrefix: id,
          t: ft,
          disabled: readOnly,
          segmentedEnums: false,
          onChange: (_k, v) => emit((now = v)),
        });
        el.replaceChildren(editor.el);
      };
      build();
      stop();
      stop = pictureSources(ctx, (next) => {
        sources = next;
        build();
      });
      return {
        el,
        id: editor.id,
        set(v) {
          const known = v === now || sources.some((s) => s.value === v);
          now = v;
          if (known) editor.set(v);
          else build();
        },
      };
    }

    /** What an area is of: one cell for its fixture and its group. */
    function dmxTarget({ id, path, record, readOnly }) {
      const text = h('span', {});
      const el = h('button', { id, type: 'button', class: 'sc-input dmx-target', 'aria-haspopup': 'menu', disabled: readOnly, onclick: (e) => openMenu(el, targetMenu(path.at(-2)), { fromKeyboard: e.detail === 0, search: true }) }, text, readOnly ? null : iconEl('chevronDown', { size: 9 }));
      const set = (_fixture, area) => {
        text.textContent = targetLabel(model, area ?? {});
        el.title = text.textContent;
      };
      set(null, record);
      return { el, id, set };
    }
    dmxTarget.column = 'minmax(84px, 3fr)';

    function targetMenu(i) {
      const to = (kind, title) => {
        const free = freeFor(model, map, list(model, kind).map(({ id }) => ({ [kind]: id })));
        return free.length ? [{ group: `${t('values.change')} · ${title}` }, ...free.map((target) => ({ label: targetLabel(model, target), onClick: () => take(withTarget(model, map, i, target)) }))] : [];
      };
      const items = [...to('group', t('panels.groups')), ...to('fixture', t('panels.fixtures'))];
      return items.length ? items : [{ label: t('schema.allHere'), disabled: true }];
    }

    const form = recordForm(schema, value, {
      root: schema,
      t: ft,
      idPrefix: id,
      widgets: { dmxPicture, dmxTarget },
      hide: (key, path) => path[0] === 'areas' && key === 'group', // in the cell of the fixture
      addItem: (_path, { anchor, event }) => {
        openMenu(anchor, pixelItems(ctx, show, sel, map, (targets) => take(withTargets(model, map, targets))), { fromKeyboard: event.detail === 0, search: true });
        return true;
      },
      picked: () => ctx.selection.get('dmx').areas ?? [],
      onPick: (_path, i) => pick([i]),
      onChange: (path, v) => change(applyAtPath(map, path, v)),
    });
    update = form.refresh;
    return {
      el: form.el,
      set(next) {
        map = next;
        form.set(next);
      },
    };
  };
  return { widget, update: () => update(), dispose: () => stop() };
}
