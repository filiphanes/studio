/**
 * Effects: a tile starts or stops the effect (its level `dmx/effect/<id>/level`, a fast parameter, 1 or 0; running
 * effects carry the red bar) and shows its curves; the table edits the effects (their channels in the Inspector) with a
 * live level as a knob. ＋ offers the ready-made effects of lib/effects.js for the selected group or fixtures, all of them
 * when none is selected, and those that show a picture, as pixels or as its palette (lib/pixels.js, edited in the Pixels panel). The
 * header counts the running effects and has the tempo (`dmx/bpm`) of those that follow it: Tap, and the BPM as a knob. Built on
 * lib/objects.js.
 */
export const icon = 'pulse'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { schemaEditor } from '@studio/schema-form';
import { emptyValue } from '@studio/schema-registry';
import { formOf } from '@studio/schemas';
import { EFFECTS, effectOf, moves, needsOf } from '../lib/effects.js';
import { list, nextId, recordKey } from '../lib/model.js';
import { mountObjects } from '../lib/objects.js';
import { areasOf, newMap } from '../lib/pixels.js';
import { linesOf, selectionText } from '../lib/selection.js';
import { tapTempo } from '../lib/tap.js';
import { effectThumb } from '../lib/thumbs.js';
import { formSchema, groupOf, label, nameOf, pct, putRecord } from '../lib/ui.js';

/** A new palette: as many colors as are easy to tell apart, and a fade that takes the restlessness of a picture out of the lights. */
const PALETTE = { tones: 5, fade: 1 };

export function mount(el, ctx) {
  mountObjects(el, ctx, ({ t, model, show, sel }) => {
    const level = (id) => model.live.effectLevel.get(id) ?? 0;
    const setLevel = (id, v) => ctx.kv.write(`dmx/effect/${id}/level`, v, { latest: true });
    const running = (r) => level(r.id) > 0.001;
    const follows = (r) => show.followed(r.id, 'speedHz') !== undefined;
    const look = (r) => effectThumb(model, r, (row) => show.effectLook(r.id, row));
    const names = (kind, ids) => [...new Set(ids.filter(Boolean))].map((id) => nameOf(model, kind, id)).join(', ');

    /** What ＋ makes an effect for: the selected group, the selected fixtures, else every fixture. */
    function target() {
      const cur = sel.current();
      if (cur.kind === 'dmx.group' && model.rec.group.has(cur.id)) return { group: cur.id, ids: show.groupIds(cur.id), name: label(model, 'group', cur.id) };
      const picked = sel.fixtures();
      const ids = picked.length ? picked : list(model, 'fixture').map((f) => f.id);
      const parts = picked.length ? sel.parts() : {};
      const same = groupOf(show, ids, parts);
      return same != null ? { group: same, ids, name: label(model, 'group', same) } : { group: null, ids, parts, name: t('effects.fixtures', { ids: selectionText(ids, parts) }) };
    }
    function addMenu(anchor, e) {
      const to = target();
      if (!to.ids.length) return ctx.toast(t('effects.noFixtures'), 'warn');
      const { rows, colors } = formSchema(recordKey('effect', 1), model).schema.properties;
      const [row, empty] = [emptyValue(rows.items), emptyValue(colors)];
      const group = to.group ?? nextId(model, 'group');
      const create = (name, effect) => {
        const id = nextId(model, 'effect');
        putRecord(ctx, recordKey('effect', id), { name: `${name} ${id}`, ...effect });
        sel.pick('effect', id);
      };
      /** Fixtures that no group has in this order become one. */
      const grouped = () => to.group == null && putRecord(ctx, recordKey('group', group), { name: to.name, lines: linesOf(model, to.ids, to.parts) });
      /** What the menu shows of a ready-made effect; `effect` null: the fixtures lack its channels. */
      const item = (kind, effect, add) => ({ label: t(`effects.kind.${kind}`), title: t(`effects.kind.${kind}.description`), hint: effect ? '' : t(`effects.needs.${needsOf(kind)}`), disabled: !effect, onClick: () => add(t(`effects.kind.${kind}`), effect) });
      const own = (name, effect) => {
        grouped();
        create(name, effect);
      };
      const targets = (group) => (group == null ? to.ids.map((fixture) => ({ fixture })) : [{ group }]);
      const pixels = newMap(model, targets(to.group));
      /** A palette goes over all of them as one row of lights, so it takes a group. */
      const palette = () => {
        const { colors, ...effect } = newMap(model, targets(null), PALETTE);
        const { fixture: _, ...picture } = colors.areas[0];
        return { ...effect, colors: { ...colors, areas: [{ group, ...picture }] } };
      };
      const items = [...EFFECTS.map((kinds) => kinds.map((kind) => item(kind, effectOf(model, kind, to.ids, { group, row, colors: empty }), own))), [item('pixels', pixels, create), item('palette', pixels && palette(), own)]];
      ctx.ui.openMenu(anchor, [{ group: to.name }, ...items.flatMap((of, i) => (i ? ['-', ...of] : of))], { fromKeyboard: e?.detail === 0 });
    }

    /** The tempo in the header: tapped, turned or typed. */
    function header() {
      const write = (v) => ctx.kv.write('dmx/bpm', v, { latest: true });
      const tapped = tapTempo();
      ctx.header.addButton({ label: t('effects.tap'), title: t('effects.tapTitle'), onClick: () => ((v) => v && write(v))(tapped()) });
      const box = ctx.ui.h('span', {});
      ctx.header.add(box);
      let knob = null;
      return () => {
        const form = knob ? null : formOf('dmx/bpm'); // null until the manifest that declares it is here
        if (form) box.append((knob = schemaEditor('bpm', form.schema, model.live.bpm, { knob: true, t: form.t, idPrefix: `${ctx.instanceId}-tempo`, onChange: (_name, v) => write(v) })).el);
        knob?.set(model.live.bpm);
      };
    }

    return {
      kind: 'effect',
      view: 'tiles',
      header,
      empty: [t('effects.empty')],
      add: addMenu,
      readout: (rows) => (rows.length ? `${rows.filter(running).length}/${rows.length}` : ''),
      readoutTitle: t('effects.running'),
      tile: (r) => ({ sub: running(r) ? pct(level(r.id)) : '', thumb: look(r), state: running(r) ? 'is-live' : '', title: t(running(r) ? 'effects.stop' : 'effects.start') }),
      onTile: (r) => setLevel(r.id, running(r) ? 0 : 1),
      menu: (r) => [running(r) ? { icon: 'stop', label: t('effects.stop'), onClick: () => setLevel(r.id, 0) } : { icon: 'play', label: t('effects.start'), onClick: () => setLevel(r.id, 1) }],
      rowClass: (r) => (running(r) ? 'is-live' : ''),
      watch: ['channel-type', 'group', 'bpm', 'followed'],
      hide: ['rows', 'colors'],
      look: (r) => ({ image: r.image, thumb: look(r) }),
      cells: { speedHz: { width: 'minmax(68px, .25fr)', cell: (r) => (r.tempo || !moves(r) ? '' : follows(r) ? '⇠' : `${Number(r.speedHz.toFixed(2))} Hz`), version: (r) => `${r.tempo} ${moves(r)} ${follows(r)}` } },
      columns: () => [
        { id: 'group', title: t('kinds.group'), width: 'minmax(56px, .7fr)', value: (r) => names('group', [...r.rows, ...areasOf(r)].map((x) => x.group)) },
        { id: 'channels', title: t('schemas.channels'), width: 'minmax(56px, .7fr)', value: (r) => names('channel-type', r.rows.map((x) => x.channelType)) },
      ],
      actions: (r, { duplicate, remove }) => [
        running(r) ? { icon: 'stop', title: t('effects.stop'), onClick: () => setLevel(r.id, 0) } : { icon: 'play', title: t('effects.start'), onClick: () => setLevel(r.id, 1) },
        { icon: 'copy', title: t('objects.duplicate'), onClick: () => duplicate(r) },
        { icon: 'trash', title: t('objects.delete'), danger: true, confirm: true, onClick: () => remove(r) },
      ],
    };
  });
}
