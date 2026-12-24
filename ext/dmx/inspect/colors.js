/**
 * The `dmxColors` form widget: the color list of an effect, as the form that its schema makes: the colors typed here, or the
 * picture they come from and the areas that its fixtures show, as a table that begins with a row for all of them. Only what
 * the schema cannot say is here:
 *
 *  - the pictures to choose from, which the extension that has them names. An effect of a group shows the whole of the first one;
 *  - the first cell of an area: the fixture or the group that it is of, with a menu of those that can take its place. ＋ is
 *    the menu of the Pixels panel;
 *  - the rows picked: the areas that are picked in the Pixels panel, and the other way round;
 *  - what is left out: the place in a picture where there is none, and areas while no channel shows them;
 *  - the most pixels of a map.
 *
 *   const { widget, update, dispose } = colorsWidget(ctx, show, id, edit)      update(): the selection has changed
 *                                                edit({ rows, colors }): an edit of more than the list itself
 */
import { contributions } from '@studio/extensions';
import { recordForm, schemaEditor } from '@studio/schema-form';
import { applyAtPath } from '@studio/schema-registry';
import { RAINBOW, takesColor } from '../lib/effects.js';
import { list } from '../lib/model.js';
import { PIXELS_MAX, areasOf, countOf, freeFor, onAreas, withTarget, withTargets } from '../lib/pixels.js';
import { dmxSelection, pickAreas, pixelItems, targetLabel } from '../lib/ui.js';

const CSS = `
.dmx-target { display:flex; align-items:center; gap:3px; padding:0 4px; text-align:left; cursor:pointer; }
.dmx-target:disabled { cursor:default; }
.dmx-target > span { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.dmx-target > .sc-ico { flex:none; color:var(--text-faint); }
`;
/** The fields of an area that say where in the picture it is and how it is cut. */
const IN_PICTURE = ['x', 'y', 'width', 'height', 'columns', 'rows'];

/** What there is to show, by the extension that has the picture: fn([{ value, label }]) now and when it changes. Returns stop(). */
function pictureSources(ctx, fn) {
  const entry = contributions('dmx.picture').find((e) => typeof e.module === 'string');
  if (!entry) return () => {};
  // The view of the Pixels panel, never told to show anything.
  const view = ctx.mountView(document.createElement('div'), entry, { follow() {}, onSources: fn, onAspect() {} });
  view.ready.catch((err) => ctx.reportError(err));
  return view.dispose;
}

export function colorsWidget(ctx, show, effectId, edit) {
  const { h, iconEl, injectCss, openMenu } = ctx.ui;
  const t = ctx.t;
  const { model } = show;
  const sel = dmxSelection(ctx, show);
  injectCss('dmx-colors', CSS);
  let update = () => {};
  let stop = () => {};

  const widget = ({ id, schema, value, record, emit, t: ft }) => {
    let effect = { ...record, colors: value };
    let form = null;
    let pictured = null; // whether the form was made for a picture
    const el = h('div', {});
    const areas = () => areasOf(effect);
    const pick = (numbers) => pickAreas(ctx, show, effectId, areas(), numbers);

    /** The effect with other colors, and maybe other rows. */
    function change(next) {
      const cells = countOf(areasOf(next), next.colors.tones);
      if (cells > PIXELS_MAX && cells > countOf(areas(), effect.colors?.tones)) {
        ctx.toast(t('pixels.tooMany', { n: PIXELS_MAX }), 'warn');
        return form.set(effect.colors);
      }
      const { rows } = effect;
      effect = next;
      if (next.rows === rows) emit(next.colors);
      else edit({ rows: next.rows, colors: next.colors });
      sync();
    }
    /** A new map, with its areas `at` picked. */
    const take = ({ map: next, at }) => {
      change(next);
      form.set(effect.colors);
      pick(at);
    };
    /** Another source: a picture needs areas, and a list to begin with something in it. */
    function from(next) {
      if (next.colors.source) return areasOf(next).length ? next : { ...next, ...onAreas(next) };
      return next.colors.list?.length ? next : { ...next, colors: { ...next.colors, list: RAINBOW.list } };
    }

    /** The source: a select, with the pictures once their names are here; a name that is not among them keeps its place. */
    function dmxPicture({ id, schema: p, value, emit, readOnly }) {
      const el = h('div', { style: 'display:grid; min-width:0' });
      const typed = { value: '', label: t('schemas.colors.source.typed') };
      let now = value ?? '';
      let sources = [typed];
      let editor = null;
      const build = () => {
        const options = sources.some((s) => s.value === now) ? sources : [...sources, { value: now, label: `${now} ?` }];
        editor = schemaEditor('source', { ...p, enum: options.map((o) => o.value), gddOptions: { labels: Object.fromEntries(options.map((o) => [o.value, o.label])) } }, now, {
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
        sources = [typed, ...next];
        build();
      });
      return {
        el,
        id: editor.id,
        set(v = '') {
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
        const free = freeFor(model, effect, list(model, kind).map(({ id }) => ({ [kind]: id })));
        return free.length ? [{ group: `${t('values.change')} · ${title}` }, ...free.map((target) => ({ label: targetLabel(model, target), onClick: () => take(withTarget(model, effect, i, target)) }))] : [];
      };
      const items = [...to('group', t('panels.groups')), ...to('fixture', t('panels.fixtures'))];
      return items.length ? items : [{ label: t('schema.allHere'), disabled: true }];
    }

    function addArea(anchor, event) {
      openMenu(anchor, pixelItems(ctx, show, sel, effect, (targets) => take(withTargets(model, effect, targets))), { fromKeyboard: event.detail === 0, search: true });
      return true;
    }

    function build() {
      form = recordForm(schema, effect.colors, {
        root: schema,
        t: ft,
        idPrefix: id,
        widgets: { dmxPicture, dmxTarget },
        // The group of an area is in the cell of its fixture.
        hide: (key, path) => path.length > 1 && (key === 'group' || (!pictured && IN_PICTURE.includes(key))),
        shows: (key) => key !== 'areas' || pictured || areas().length > 0 || (effect.rows ?? []).some((r) => !r.group && takesColor(r)),
        addItem: ([key], { anchor, event }) => key === 'areas' && addArea(anchor, event),
        picked: () => ctx.selection.get('dmx').areas ?? [],
        onPick: (_path, i) => pick([i]),
        onChange: (path, v) => {
          const next = { ...effect, colors: applyAtPath(effect.colors ?? {}, path, v) };
          change(path[0] === 'source' ? from(next) : next);
        },
      });
      update = form.refresh;
      el.replaceChildren(form.el);
    }
    /** The table of the areas has other columns for a picture: then the form is made again, with the focus where it was. */
    function sync() {
      if (pictured === (pictured = !!effect.colors?.source)) return;
      const at = el.contains(document.activeElement) ? document.activeElement.id : '';
      build();
      if (at) document.getElementById(at)?.focus();
    }
    sync();
    return {
      el,
      set(next, of) {
        effect = { ...of, colors: next };
        sync();
        form.set(next);
      },
    };
  };
  return { widget, update: () => update(), dispose: () => stop() };
}
