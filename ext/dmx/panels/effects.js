/**
 * Effects: a tile starts or stops the effect (its level `dmx/effect/<id>/level`, a fast parameter, 1 or 0; running
 * effects carry the red bar) and shows its curves; the table edits the effects (their channels in the Inspector) with a
 * live level fader. ＋ offers the ready-made effects of lib/effects.js for the selected group or fixtures, all of them
 * when none is selected. The header counts the running effects. Built on lib/objects.js.
 */
export const icon = 'pulse'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { emptyValue } from '@studio/schema-registry';
import { groupLines, idRuns } from '../lib/command.js';
import { EFFECTS, effectOf } from '../lib/effects.js';
import { list, nextId, recordKey } from '../lib/model.js';
import { faderColumn, mountObjects, thumbColumn } from '../lib/objects.js';
import { effectSpec } from '../lib/thumbs.js';
import { formSchema, label, pct, putRecord } from '../lib/ui.js';

export function mount(el, ctx) {
  mountObjects(el, ctx, ({ t, model, show, sel }) => {
    const level = (id) => model.live.effectLevel.get(id) ?? 0;
    const setLevel = (id, v) => ctx.kv.write(`dmx/effect/${id}/level`, v, { latest: true });
    const running = (r) => level(r.id) > 0.001;
    const bpm = (id) => model.live.bpm.get(id) ?? 120;
    const curves = (r) => effectSpec(model, r, (row) => show.effectLook(r.id, row));
    const names = (r, field, kind) => [...new Set(r.rows.map((x) => x[field]))].map((id) => (kind === 'group' ? label(model, kind, id) : (model.rec[kind].get(id)?.name ?? `#${id}`))).join(', ');

    /** What ＋ makes an effect for: the selected group, the selected fixtures, else every fixture. */
    function target() {
      const cur = sel.current();
      if (cur.kind === 'dmx.group' && model.rec.group.has(cur.id)) return { group: cur.id, ids: show.groupIds(cur.id), name: label(model, 'group', cur.id) };
      const picked = sel.fixtures();
      const ids = (picked.length ? picked : list(model, 'fixture').map((f) => f.id)).sort((a, b) => a - b);
      const same = list(model, 'group').find((g) => String([...show.groupIds(g.id)].sort((a, b) => a - b)) === String(ids));
      const runs = idRuns(ids).map((r) => (r.from === r.to ? r.from : `${r.from}–${r.to}`));
      return same ? { group: same.id, ids, name: label(model, 'group', same.id) } : { group: null, ids, name: t('effects.fixtures', { ids: runs.join(', ') }) };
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
          if (to.group == null) putRecord(ctx, recordKey('group', group), { name: to.name, lines: groupLines(to.ids) });
          const id = nextId(model, 'effect');
          putRecord(ctx, recordKey('effect', id), { name: `${name} ${id}`, ...effect });
          sel.pick('effect', id);
        };
        return { label: name, title: t(`effects.kind.${kind}.description`), hint: effect ? '' : t(`effects.needs.${['circle', 'sweep', 'rainbow'].includes(kind) ? kind : 'level'}`), disabled: !effect, onClick: add };
      });
      ctx.ui.openMenu(anchor, [{ group: to.name }, ...items], { fromKeyboard: e?.detail === 0 });
    }

    return {
      kind: 'effect',
      view: 'tiles',
      empty: [t('effects.empty'), t('effects.emptyHint')],
      add: addMenu,
      readout: (rows) => (rows.length ? `${rows.filter(running).length}/${rows.length}` : ''),
      readoutTitle: t('effects.running'),
      tile: (r) => ({ sub: running(r) ? pct(level(r.id)) : '', thumb: curves(r), state: running(r) ? 'is-live' : '', title: t(running(r) ? 'effects.stop' : 'effects.start') }),
      onTile: (r) => setLevel(r.id, running(r) ? 0 : 1),
      menu: (r) => [running(r) ? { icon: 'stop', label: t('effects.stop'), onClick: () => setLevel(r.id, 0) } : { icon: 'play', label: t('effects.start'), onClick: () => setLevel(r.id, 1) }],
      rowClass: (r) => (running(r) ? 'is-live' : ''),
      watch: ['channel-type', 'group'],
      hide: ['rows'],
      hidden: ['image'],
      cells: { speedHz: { width: 'minmax(68px, .25fr)', cell: (r) => (model.rec['speed-master'].has(r.master) ? `${bpm(r.master)} BPM` : `${Number(r.speedHz.toFixed(2))} Hz`), version: (r) => bpm(r.master) } },
      rowVersion: (r) => JSON.stringify(curves(r)),
      columns: () => [
        thumbColumn(t('effects.curves'), curves, (r) => JSON.stringify(curves(r))),
        { id: 'group', title: t('kinds.group'), width: 'minmax(56px, .7fr)', value: (r) => names(r, 'group', 'group') },
        { id: 'channels', title: t('schemas.channels'), width: 'minmax(56px, .7fr)', value: (r) => names(r, 'channelType', 'channel-type') },
        faderColumn(ctx, { id: 'level', title: t('schemas.effectLevel'), get: level, set: setLevel }),
      ],
    };
  });
}
