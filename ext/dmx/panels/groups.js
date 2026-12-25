/**
 * Groups: a tile selects what the group does, whole fixtures or parts of them (Shift/Ctrl/⌘ adds it), and so does a row
 * of the table, which also opens the group in the Inspector. The groups that were picked are marked; when fixtures are
 * selected another way, a group that has exactly these. The table edits the groups, with the live group master
 * (`dmx/group/<id>/master`, a fast parameter) as a knob. ＋ makes a group of the selected fixtures, or an empty one to
 * fill in the Inspector; a group's menu stores the selection into it. Built on lib/objects.js.
 */
export const icon = 'layout'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { nextId, recordKey } from '../lib/model.js';
import { mountObjects } from '../lib/objects.js';
import { linesOf } from '../lib/selection.js';
import { kindTitle, putRecord } from '../lib/ui.js';

const adds = (e) => !!(e?.shiftKey || e?.metaKey || e?.ctrlKey);

export function mount(el, ctx) {
  mountObjects(el, ctx, ({ t, model, show, sel }) => {
    const members = (r) => show.groupIds(r.id) ?? [];
    return {
      kind: 'group',
      view: 'tiles',
      empty: [t('groups.empty')],
      addTitle: t('groups.add'),
      selected: (r) => sel.isGroupSelected(r.id),
      tile: (r) => ({ sub: String(members(r).length), title: t('groups.title', { n: members(r).length }) }),
      onTile: (r, e) => sel.selectGroup(r.id, { add: adds(e) }),
      onRow: (r, e) => (adds(e) ? sel.selectGroup(r.id, { add: true }) : sel.pick('group', r.id)),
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
