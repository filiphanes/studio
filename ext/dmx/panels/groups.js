/**
 * Groups: a tile selects what the group does, whole fixtures or parts of them (Shift/Ctrl/⌘ adds it); the table edits
 * the groups, with the live group master (`dmx/group/<id>/master`, a fast parameter) as a knob. ＋ makes a group of the selected
 * fixtures, or an empty one to fill in the Inspector; a group's menu stores the selection into it. Built on lib/objects.js.
 */
export const icon = 'layout'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { nextId, recordKey } from '../lib/model.js';
import { mountObjects } from '../lib/objects.js';
import { linesOf } from '../lib/selection.js';
import { kindTitle, putRecord } from '../lib/ui.js';

export function mount(el, ctx) {
  mountObjects(el, ctx, ({ t, model, show, sel }) => {
    const members = (r) => show.groupIds(r.id) ?? [];
    /** Everything the group selects is selected. */
    const allSelected = (r) => {
      const { ids, parts } = show.groupSelection(r.id);
      const cur = new Set(sel.fixtures());
      const some = sel.parts();
      return ids.length > 0 && ids.every((id) => cur.has(id) && (!some[id] || (parts[id]?.every((part) => some[id].includes(part)) ?? false)));
    };
    return {
      kind: 'group',
      view: 'tiles',
      empty: [t('groups.empty')],
      addTitle: t('groups.add'),
      selected: (r) => sel.isPicked('group', r.id) || allSelected(r),
      tile: (r) => ({ sub: String(members(r).length), title: t('groups.title', { n: members(r).length }) }),
      onTile: (r, e) => sel.selectGroup(r.id, { add: e?.shiftKey || e?.metaKey || e?.ctrlKey }),
      menu: (r) => [{ icon: 'record', label: t('groups.storeSelection'), disabled: !sel.fixtures().length, onClick: () => putRecord(ctx, recordKey('group', r.id), { ...model.rec.group.get(r.id), lines: linesOf(model, sel.fixtures(), sel.parts()) }) }],
      hidden: ['image'],
      watch: ['fixture'],
      rowVersion: (r) => members(r).join(','),
      add: () => {
        const ids = sel.fixtures();
        const id = nextId(model, 'group');
        putRecord(ctx, recordKey('group', id), { name: `${kindTitle(t, 'group')} ${id}`, lines: linesOf(model, ids, sel.parts()) });
        if (!ids.length) sel.pick('group', id);
      },
    };
  });
}
