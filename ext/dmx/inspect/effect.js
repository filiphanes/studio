/**
 * The `dmxEffect` form widget: the channels an effect moves (its rows), one form for all of them. The toggle above it
 * chooses what the form edits: every channel at once, or one of them with what is its own (its channel type and phase).
 * A field in which the chosen channels differ is marked ≠; setting it makes them equal. Add offers the channel types that
 * the fixtures of the group have and the effect does not move yet.
 *
 * The picture is the engine's: one cycle of each channel's curve, and a dot for every fixture where it is in it now.
 *
 *   const { widget, dispose } = effectWidget(ctx, show, id)
 */
import { recordForm, segmented } from '@studio/schema-form';
import { channelsOf } from '../lib/model.js';
import { effectSpec, paint } from '../lib/thumbs.js';

const CSS = `
.dmx-fx { display:flex; flex-direction:column; gap:1px; }
.dmx-fx > canvas { display:block; width:100%; height:64px; background:var(--bg-deep); }
.dmx-fx > .sf-seg { flex-wrap:wrap; }
.dmx-fx-ne { align-self:center; width:20px; text-align:center; color:var(--warn); font:600 12px var(--mono); }
`;
const ALL = 'all';
/** What only one channel has: hidden while the form edits several. */
const OWN = new Set(['channelType', 'phase']);

export function effectWidget(ctx, show, effectId) {
  const { h, Btn, IconBtn, injectCss, openMenu } = ctx.ui;
  const t = ctx.t;
  const model = show.model;
  injectCss('dmx-effect', CSS);
  let off = null;

  const widget = ({ id, schema, value, emit, readOnly, t: ft }) => {
    const item = schema.items;
    let rows = [];
    let chosen = ALL; // ALL or the number of a row
    let form = null;
    let built = '';
    const canvas = h('canvas', { role: 'img', 'aria-label': t('effects.preview'), title: t('effects.preview') });
    const body = h('div', { class: 'dmx-fx', role: 'group', 'aria-label': t('schemas.channels') });
    const add = Btn({ icon: 'plus', label: t('schema.add'), size: 'xs', class: 'sf-add', title: t('effects.addChannel'), onClick: (e) => addMenu(e) });
    add.hidden = readOnly;

    const edited = () => (chosen === ALL ? rows.map((_, i) => i) : [chosen]);
    const name = (ct) => model.rec['channel-type'].get(ct)?.name ?? `#${ct}`;
    const change = (next) => {
      emit(next);
      set(next);
    };
    /** The rows' names, with the group where two of them share the channel type. */
    const options = () => {
      const twice = (r) => rows.some((x) => x !== r && x.channelType === r.channelType);
      return [{ value: ALL, label: t('effects.allChannels') }, ...rows.map((r, i) => ({ value: i, label: twice(r) ? `${name(r.channelType)} ${r.group}` : name(r.channelType) }))];
    };

    function build() {
      const several = chosen === ALL && rows.length > 1;
      const first = rows[edited()[0]];
      form = first
        ? recordForm(item, first, {
            root: item,
            t: ft,
            idPrefix: `${id}-${chosen}`,
            hide: (key, path) => several && path.length === 1 && OWN.has(key),
            fieldActions: (key) => {
              if (key === 'channelType' && !readOnly) return IconBtn({ icon: 'close', title: t('effects.removeChannel'), class: 'sf-mini sf-del', onClick: () => change(rows.filter((_, i) => i !== edited()[0])) });
              return edited().some((i) => rows[i][key] !== first[key]) ? h('span', { class: 'dmx-fx-ne', title: t('effects.mixed') }, '≠') : null;
            },
            onChange: ([key], v) => {
              const at = new Set(edited());
              change(rows.map((r, i) => (at.has(i) ? { ...r, [key]: v } : r)));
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

    function set(next) {
      rows = Array.isArray(next) ? next : [];
      if (rows.length === 1) chosen = 0;
      else if (chosen !== ALL && chosen >= rows.length) chosen = ALL;
      // The form stays while the operator drags a bar: it is built again when the channels, the choice or a ≠ changes.
      const at = edited();
      const differs = at.length > 1 ? Object.keys(rows[0]).filter((k) => at.some((i) => rows[i][k] !== rows[0][k])) : [];
      const key = JSON.stringify([rows.map((r) => [r.group, r.channelType]), chosen, differs]);
      if (key !== built) {
        built = key;
        build();
      } else form?.set(rows[at[0]]);
      draw();
    }

    function addMenu(e) {
      const last = rows[edited().at(-1)] ?? null;
      const group = last?.group ?? show.model.rec.group.keys().next().value;
      if (group == null) return ctx.toast(t('inspect.needRecord', { kind: t('kinds.group') }), 'warn');
      const there = new Set((show.groupIds(group) ?? []).flatMap((f) => channelsOf(model, f).map((c) => c.channelType)));
      const free = [...there].filter((ct) => !rows.some((r) => r.group === group && r.channelType === ct)).sort((a, b) => a - b);
      const items = free.map((ct) => ({
        label: name(ct),
        onClick: () => {
          const base = last ?? Object.fromEntries(Object.entries(item.properties).map(([k, p]) => [k, p.default]));
          change([...rows, { ...base, group, channelType: ct }]);
        },
      }));
      openMenu(add, items.length ? items : [{ label: t('values.allChannels'), disabled: true }], { fromKeyboard: e.detail === 0, search: free.length > 12 });
    }

    function draw() {
      if (!canvas.isConnected) return;
      const dpr = devicePixelRatio || 1;
      const [w, hh] = [Math.round(canvas.clientWidth * dpr), Math.round(canvas.clientHeight * dpr)];
      if (canvas.width !== w || canvas.height !== hh) Object.assign(canvas, { width: w, height: hh });
      paint(canvas, effectSpec(model, { rows }, (row) => show.effectLook(effectId, row), { only: edited(), dots: true }));
    }
    off?.();
    off = show.onFrame(draw);
    set(value);
    return { el: body, set, addButton: add };
  };
  return { widget, dispose: () => off?.() };
}
