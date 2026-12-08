/**
 * Groups: a tile selects the group's fixtures (Shift/Ctrl/⌘ adds them); the table edits the groups, with their
 * fixture count and the live group master (`dmx/group/<id>/master`, a fast parameter). ＋ makes a group of the
 * selected fixtures; a group's menu stores the selection into it. Built on lib/objects.js.
 */
export const icon = 'layout'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { idRuns } from '../lib/command.js';
import { nextId, recordKey } from '../lib/model.js';
import { faderColumn, mountObjects } from '../lib/objects.js';
import { kindTitle, putRecord } from '../lib/ui.js';

/** Group lines that select exactly these fixtures. */
const linesOf = (ids) => idRuns(ids).map((r) => ({ plus: true, target: 'fixture', from: r.from, thru: r.from !== r.to, to: r.to }));

export function mount(el, ctx) {
  mountObjects(el, ctx, ({ t, model, show, sel }) => {
    const members = (r) => show.groupIds(r.id) ?? [];
    const allSelected = (r) => {
      const ids = members(r);
      const cur = new Set(sel.fixtures());
      return ids.length > 0 && ids.every((id) => cur.has(id));
    };
    return {
      kind: 'group',
      view: 'tiles',
      empty: [t('groups.empty'), t('groups.emptyHint')],
      addTitle: t('groups.add'),
      selected: (r) => sel.isPicked('group', r.id) || allSelected(r),
      tile: (r) => ({ sub: String(members(r).length), title: t('groups.title', { n: members(r).length }) }),
      onTile: (r, e) => sel.selectFixtures(e?.shiftKey || e?.metaKey || e?.ctrlKey ? [...sel.fixtures(), ...members(r)] : members(r)),
      menu: (r) => [{ icon: 'record', label: t('groups.storeSelection'), disabled: !sel.fixtures().length, onClick: () => putRecord(ctx, recordKey('group', r.id), { ...model.rec.group.get(r.id), lines: linesOf(sel.fixtures()) }) }],
      watch: ['fixture'],
      rowVersion: (r) => members(r).join(','),
      columns: () => [
        { id: 'count', title: t('fixtures.count'), width: '64px', align: 'right', mono: true, sortable: true, value: (r) => members(r).length },
        faderColumn(ctx, {
          id: 'master',
          title: t('schemas.groupMaster'),
          get: (id) => model.live.groupMaster.get(id) ?? 1,
          set: (id, v) => ctx.kv.write(`dmx/group/${id}/master`, v, { latest: true }),
        }),
      ],
      add: () => {
        const ids = sel.fixtures();
        if (!ids.length) return ctx.toast(t('cmd.nothingSelected'), 'warn');
        const id = nextId(model, 'group');
        putRecord(ctx, recordKey('group', id), { name: `${kindTitle(t, 'group')} ${id}`, lines: linesOf(ids) });
      },
    };
  });
}
