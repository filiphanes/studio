/**
 * Effects: a tile starts or stops the effect (its level `dmx/effect/<id>/level`, a fast parameter, 1 or 0; running
 * effects carry the red bar) and shows its curves; the table edits the effects (their channels in the Inspector) with a
 * live level as a knob. ＋ offers the ready-made effects of lib/effects.js for the selected group or fixtures, all of them
 * when none is selected, and a pixel map of them (lib/pixels.js, edited in the Pixels panel). The header counts the
 * running effects and has the tempo (`dmx/bpm`) of those that follow it: Tap, and the BPM as a knob. Built on lib/objects.js.
 */
export const icon = 'pulse'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { schemaEditor } from '@studio/schema-form';
import { emptyValue } from '@studio/schema-registry';
import { formOf } from '@studio/schemas';
import { EFFECTS, effectOf } from '../lib/effects.js';
import { list, nextId, recordKey } from '../lib/model.js';
import { mountObjects, thumbColumn } from '../lib/objects.js';
import { newMap } from '../lib/pixels.js';
import { linesOf, selectionText } from '../lib/selection.js';
import { tapTempo } from '../lib/tap.js';
import { areasSpec, effectSpec } from '../lib/thumbs.js';
import { formSchema, groupOf, label, pct, putRecord } from '../lib/ui.js';

export function mount(el, ctx) {
  mountObjects(el, ctx, ({ t, model, show, sel }) => {
    const level = (id) => model.live.effectLevel.get(id) ?? 0;
    const setLevel = (id, v) => ctx.kv.write(`dmx/effect/${id}/level`, v, { latest: true });
    const running = (r) => level(r.id) > 0.001;
    const follows = (r) => show.followed(r.id, 'speedHz') !== undefined;
    const curves = (r) => effectSpec(model, r, (row) => show.effectLook(r.id, row)) ?? areasSpec(r.pixels);
    const colors = (r) => (r.pixels ? [r.pixels.red, r.pixels.green, r.pixels.blue].filter(Boolean) : []).map((channelType) => ({ channelType }));
    const names = (r, field, kind) => [...new Set([...r.rows, ...(field === 'channelType' ? colors(r) : [])].map((x) => x[field]))].map((id) => (kind === 'group' ? label(model, kind, id) : (model.rec[kind].get(id)?.name ?? `#${id}`))).join(', ');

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
      const row = emptyValue(formSchema(recordKey('effect', 1), model).schema.properties.rows.items);
      const group = to.group ?? nextId(model, 'group');
      const items = EFFECTS.map((kind) => {
        const effect = effectOf(model, kind, to.ids, { group, row });
        const name = t(`effects.kind.${kind}`);
        const add = () => {
          if (to.group == null) putRecord(ctx, recordKey('group', group), { name: to.name, lines: linesOf(model, to.ids, to.parts) });
          const id = nextId(model, 'effect');
          putRecord(ctx, recordKey('effect', id), { name: `${name} ${id}`, ...effect });
          sel.pick('effect', id);
        };
        return { label: name, title: t(`effects.kind.${kind}.description`), hint: effect ? '' : t(`effects.needs.${['circle', 'sweep', 'rainbow'].includes(kind) ? kind : 'level'}`), disabled: !effect, onClick: add };
      });
      const map = newMap(model, to.group == null ? to.ids.map((fixture) => ({ fixture })) : [{ group: to.group }]);
      const pixels = () => {
        const id = nextId(model, 'effect');
        putRecord(ctx, recordKey('effect', id), { name: `${t('panels.pixels')} ${id}`, ...map });
        sel.pick('effect', id);
      };
      items.push('-', { label: t('panels.pixels'), title: t('panels.pixels.description'), hint: map ? '' : t('effects.needs.rainbow'), disabled: !map, onClick: pixels });
      ctx.ui.openMenu(anchor, [{ group: to.name }, ...items], { fromKeyboard: e?.detail === 0 });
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
      tile: (r) => ({ sub: running(r) ? pct(level(r.id)) : '', thumb: curves(r), state: running(r) ? 'is-live' : '', title: t(running(r) ? 'effects.stop' : 'effects.start') }),
      onTile: (r) => setLevel(r.id, running(r) ? 0 : 1),
      menu: (r) => [running(r) ? { icon: 'stop', label: t('effects.stop'), onClick: () => setLevel(r.id, 0) } : { icon: 'play', label: t('effects.start'), onClick: () => setLevel(r.id, 1) }],
      rowClass: (r) => (running(r) ? 'is-live' : ''),
      watch: ['channel-type', 'group', 'bpm', 'followed'],
      hide: ['rows'],
      hidden: ['image'],
      cells: { speedHz: { width: 'minmax(68px, .25fr)', cell: (r) => (r.tempo || !r.rows.length ? '' : follows(r) ? '⇠' : `${Number(r.speedHz.toFixed(2))} Hz`), version: (r) => `${r.tempo} ${r.rows.length} ${follows(r)}` } },
      rowVersion: (r) => JSON.stringify(curves(r)),
      columns: () => [
        thumbColumn(t('effects.curves'), curves, (r) => JSON.stringify(curves(r))),
        { id: 'group', title: t('kinds.group'), width: 'minmax(56px, .7fr)', value: (r) => names(r, 'group', 'group') },
        { id: 'channels', title: t('schemas.channels'), width: 'minmax(56px, .7fr)', value: (r) => names(r, 'channelType', 'channel-type') },
      ],
    };
  });
}
