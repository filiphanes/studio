/**
 * The `dmxEffect` form widget: the channels an effect moves (its rows), one form for all of them. The toggle above it
 * chooses what the form edits: every channel at once, or one of them with what is its own (its channel type and phase).
 * A field in which the chosen channels differ shows their range or ≠; setting it makes them equal. Its headings are the steps
 * that every effect goes through: place, time, curve, colors, mix. What a channel shows of the colors is its own; for all of them
 * that is a switch, with which each shows the part that its type makes. Add offers the channel types that the fixtures of the group
 * (or of the areas) have and the effect does not move yet; beside channels that show the color list it shows its own part of it.
 *
 * The picture is the engine's: one cycle of each channel's curve, and a dot for every fixture where it is in it now. Behind
 * channels that show the color list are its colors, from the one at the curve's lowest to the one at its highest.
 *
 * `links` (object.js followLinks) gives the fields that may follow another value their ⇠ menu: for all channels, or for one.
 *
 *   const { widget, dispose } = effectWidget(ctx, show, id, links)
 */
import { linkActionButton, recordForm, segmented, several } from '@studio/schema-form';
import { partOf, takesColor } from '../lib/effects.js';
import { FOLLOWED } from '../lib/follow.js';
import { channelsOf } from '../lib/model.js';
import { areasOf, fixturesOf } from '../lib/pixels.js';
import { colorsSpec, effectSpec, paint } from '../lib/thumbs.js';

const CSS = `
.dmx-fx { display:flex; flex-direction:column; gap:1px; }
.dmx-fx > canvas { display:block; width:100%; height:64px; background:var(--bg-deep); }
.dmx-fx > .sf-seg { flex-wrap:wrap; }
`;
const ALL = 'all';

export function effectWidget(ctx, show, effectId, links) {
  const { h, Btn, IconBtn, injectCss, openMenu } = ctx.ui;
  const t = ctx.t;
  const model = show.model;
  injectCss('dmx-effect', CSS);
  let off = null;

  const widget = ({ id, schema, value, record, emit, readOnly, t: ft }) => {
    const item = schema.items;
    let effect = record;
    let rows = [];
    let chosen = ALL; // ALL or the number of a row
    let form = null;
    let built = '';
    const canvas = h('canvas', { role: 'img', 'aria-label': t('effects.preview'), title: t('effects.preview') });
    const body = h('div', { class: 'dmx-fx', role: 'group', 'aria-label': t('schemas.channels') });
    const add = Btn({ icon: 'plus', label: t('schema.add'), size: 'xs', class: 'sf-add', title: t('effects.addChannel'), onClick: (e) => addMenu(e) });
    add.hidden = readOnly;

    const all = () => chosen === ALL && rows.length > 1;
    const forAll = { ...item, properties: { ...item.properties, color: { type: 'boolean', titleKey: 'effects.colored', descriptionKey: 'effects.colored.description', 'x-ui': { section: item.properties.color['x-ui'].section } } } };
    const edited = () => (chosen === ALL ? rows.map((_, i) => i) : [chosen]);
    /** A row as the engine runs it: with the values that its fields follow. */
    const running = (r) => ({ ...r, ...Object.fromEntries(FOLLOWED.row.map((field) => [field, show.followed(effectId, field, r) ?? r[field]])) });
    const shown = () => several(edited().map((i) => ({ ...running(rows[i]), ...(all() ? { color: takesColor(rows[i]) } : {}) })));
    /** The link of a field for what the form edits: a lone channel is all of them. */
    const linkOf = (field) => (readOnly || !FOLLOWED.row.includes(field) ? null : links.of(field, chosen === ALL || rows.length === 1 ? null : rows[chosen]));
    const name = (ct) => model.rec['channel-type'].get(ct)?.name ?? `#${ct}`;
    /** What setting a field of the form changes in a row. */
    const patch = (r, key, v) => {
      if (key === 'color' && all()) return { color: v ? partOf(name(r.channelType)) : 'none' };
      // Another channel type shows its own part of the color, if the last one did.
      const own = key === 'channelType' && takesColor(r) && r.color === partOf(name(r.channelType));
      return { [key]: v, ...(own ? { color: partOf(name(v)) } : {}) };
    };
    const change = (next) => {
      links.moved(rows, next);
      emit(next);
      set(next);
    };
    /** The rows' names, with the group where two of them share the channel type. */
    const options = () => {
      const twice = (r) => r.group && rows.some((x) => x !== r && x.channelType === r.channelType);
      return [{ value: ALL, label: t('effects.allChannels') }, ...rows.map((r, i) => ({ value: i, label: twice(r) ? `${name(r.channelType)} ${r.group}` : name(r.channelType) }))];
    };

    function build() {
      form = rows.length
        ? recordForm(all() ? forAll : item, shown(), {
            several: all(),
            root: all() ? forAll : item,
            t: ft,
            idPrefix: `${id}-${chosen}`,
            link: ([key]) => linkOf(key),
            fieldActions: (key) => {
              const link = linkOf(key);
              if (link) return linkActionButton(link, { copy: links.copy, t: ft });
              return key === 'channelType' && !readOnly ? IconBtn({ icon: 'close', title: t('effects.removeChannel'), class: 'sf-mini sf-del', onClick: () => change(rows.filter((_, i) => i !== edited()[0])) }) : null;
            },
            onChange: ([key], v) => {
              const at = new Set(edited());
              change(rows.map((r, i) => (at.has(i) ? { ...r, ...patch(r, key, v) } : r)));
            },
          })
        : null;
      body.replaceChildren(
        ...[
          rows.length ? canvas : null,
          rows.length > 1
            ? segmented({
                options: options(),
                value: chosen,
                label: t('schemas.channels'),
                onChange: (v) => {
                  chosen = v;
                  set(rows);
                },
              }).el
            : null,
          form?.el ?? h('div', { class: 'sc-hint' }, t('effects.noChannels')),
        ].filter(Boolean),
      );
    }

    function set(next, of = effect) {
      effect = of;
      rows = Array.isArray(next) ? next : [];
      if (rows.length === 1) chosen = 0;
      else if (chosen !== ALL && chosen >= rows.length) chosen = ALL;
      // The form stays while the operator drags a bar: it is built again when the channels or the choice changes.
      const key = JSON.stringify([rows.map((r) => [r.group, r.channelType]), chosen]);
      if (key !== built) {
        built = key;
        build();
      } else form?.set(shown());
      draw();
    }

    function addMenu(e) {
      const last = rows[edited().at(-1)] ?? null;
      const areas = areasOf(effect);
      const group = last?.group ?? (areas.length ? 0 : model.rec.group.keys().next().value);
      if (group == null) return ctx.toast(t('inspect.needRecord', { kind: t('kinds.group') }), 'warn');
      const fixtures = group ? (show.groupIds(group) ?? []) : areas.flatMap((a) => fixturesOf(model, a));
      const there = new Set(fixtures.flatMap((f) => channelsOf(model, f).map((c) => c.channelType)));
      const free = [...there].filter((ct) => !rows.some((r) => (r.group ?? 0) === group && r.channelType === ct)).sort((a, b) => a - b);
      const items = free.map((ct) => ({
        label: name(ct),
        onClick: () => {
          const base = last ?? Object.fromEntries(Object.entries(item.properties).map(([k, p]) => [k, p.default]));
          change([...rows, { ...base, group, channelType: ct, color: (last ? takesColor(last) : effect?.colors) ? partOf(name(ct)) : 'none' }]);
        },
      }));
      openMenu(add, items.length ? items : [{ label: t('values.allChannels'), disabled: true }], { fromKeyboard: e.detail === 0, search: free.length > 12 });
    }

    function draw() {
      if (!canvas.isConnected) return;
      const dpr = devicePixelRatio || 1;
      const [w, hh] = [Math.round(canvas.clientWidth * dpr), Math.round(canvas.clientHeight * dpr)];
      if (canvas.width !== w || canvas.height !== hh) Object.assign(canvas, { width: w, height: hh });
      paint(canvas, effectSpec(model, { rows }, (row) => show.effectLook(effectId, row), { only: edited(), dots: true, ground: colorsSpec(effect?.colors, show.colors(effectId)) }));
    }
    off?.();
    off = show.onFrame(draw);
    set(value);
    return { el: body, set, addButton: add };
  };
  return { widget, dispose: () => off?.() };
}
