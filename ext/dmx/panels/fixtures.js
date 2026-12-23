/**
 * Fixtures: the rig. Tiles select (click; Shift/Ctrl/⌘ adds; press and swipe selects a range), the table is the
 * patch: name, fixture type, universe and address edit in place, with the footprint, the end address and overlaps
 * (amber bar). ＋ adds a fixture of the last used type at the next free address; a fixture's menu duplicates it to
 * the next free address. Built on lib/objects.js.
 */
export const icon = 'tiles'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { get, list, nextId, recordKey } from '../lib/model.js';
import { mountObjects } from '../lib/objects.js';
import { duplicateFixture, footprintOf, nextFreeAddress, overlaps } from '../lib/patch-math.js';
import { typeImage } from '../lib/thumbs.js';
import { putRecord } from '../lib/ui.js';

export function mount(el, ctx) {
  mountObjects(el, ctx, ({ t, h, model, sel }) => {
    const types = () => model.rec['fixture-type'];
    const all = () => list(model, 'fixture');
    const overlapOf = (r) => overlaps(all(), types(), r);
    const choose = (r, e) => (e?.shiftKey || e?.metaKey || e?.ctrlKey ? sel.toggleFixture(r.id, { add: true }) : sel.selectFixtures([r.id]));
    return {
      kind: 'fixture',
      view: 'tiles',
      empty: [t('fixtures.empty'), t('fixtures.emptyHint')],
      addTitle: t('fixtures.add'),
      selected: (r) => sel.fixtures().includes(r.id),
      pick: (r) => sel.selectFixtures([r.id]),
      tile: (r) => ({
        sub: `${r.universe}.${r.address}`,
        image: typeImage(model, r.fixtureType),
        title: t('fixtures.title', { name: r.name ?? r.id, universe: r.universe, address: r.address }),
      }),
      onTile: choose,
      swipe: { base: () => sel.fixtures(), select: (ids) => sel.selectFixtures(ids) },
      fields: ['name', 'fixtureType', 'universe', 'address'],
      hidden: ['position', 'rotation'], // the Stage places the fixtures
      rowClass: (r) => (overlapOf(r).length ? 'is-warn' : ''),
      rowVersion: (r) => `${footprintOf(types().get(r.fixtureType))}|${overlapOf(r).join(',')}`,
      onRow: (r, e) => {
        choose(r, e);
        ctx.state.set({ lastType: r.fixtureType });
      },
      watch: ['fixture-type', 'channel-type'], // a tile's picture comes from its channel types
      columns: () => [
        { id: 'footprint', title: t('fixtures.footprint'), width: 'minmax(40px, .25fr)', align: 'right', mono: true, sortable: true, value: (r) => footprintOf(types().get(r.fixtureType)) },
        { id: 'end', title: t('fixtures.end'), width: 'minmax(40px, .25fr)', align: 'right', mono: true, sortable: true, value: (r) => r.address + Math.max(1, footprintOf(types().get(r.fixtureType))) - 1 },
        {
          id: 'overlap',
          title: t('fixtures.overlap'),
          width: 'minmax(44px, .6fr)',
          value: (r) => overlapOf(r).join(' '),
          cell: (r) => {
            const o = overlapOf(r);
            return o.length ? h('span', { class: 'dmx-warn', title: t('fixtures.overlapTitle', { ids: o.join(', ') }) }, `⚠ ${o.join(', ')}`) : '';
          },
        },
      ],
      // A fixture of the last used type, at the next free address from the selected fixture's universe on.
      add: () => {
        const last = ctx.state.get().lastType;
        const ft = types().has(last) ? last : list(model, 'fixture-type')[0]?.id;
        if (ft == null) return ctx.toast(t('fixtures.needType'), 'warn');
        const fp = footprintOf(types().get(ft)) || 1;
        const start = get(model, 'fixture', sel.fixtures()[0])?.universe ?? 1;
        const id = nextId(model, 'fixture');
        for (let u = start; u < start + 64; u++) {
          const address = nextFreeAddress(all(), types(), u, fp);
          if (!address) continue;
          putRecord(ctx, recordKey('fixture', id), { name: `${types().get(ft)?.name ?? t('kinds.fixture')} ${id}`, fixtureType: ft, universe: u, address });
          return sel.selectFixtures([id], { fresh: true });
        }
        ctx.toast(t('fixtures.full', { universe: start }), 'warn');
      },
      duplicate: (r) => {
        const dup = duplicateFixture(all(), types(), r);
        if (!dup) return ctx.toast(t('fixtures.full', { universe: r.universe }), 'warn');
        putRecord(ctx, recordKey('fixture', dup.id), dup.record);
        sel.selectFixtures([dup.id], { fresh: true });
      },
    };
  });
}
