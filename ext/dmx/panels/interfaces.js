/**
 * Interfaces: where the DMX goes. Each one (`dmx/interface/<id>`) sends a universe as Art-Net or sACN and edits in
 * place; an enabled one carries the red bar while the backend sends. A universe is its number: the table counts the
 * fixtures patched there. A banner says when the output is not running. Built on lib/objects.js.
 */
export const icon = 'upload'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'configure';
import { list } from '../lib/model.js';
import { mountObjects } from '../lib/objects.js';

export function mount(el, ctx) {
  mountObjects(el, ctx, ({ t, model }) => {
    const fixturesIn = (r) => list(model, 'fixture').filter((f) => f.universe === r.universe).length;
    return {
      kind: 'interface',
      views: ['table'],
      empty: [t('interfaces.empty'), t('interfaces.emptyHint')],
      banner: t('common.outputDown'),
      fields: ['name', 'enabled', 'protocol', 'host', 'port', 'universe', 'net', 'subnet', 'artUniverse'],
      rowClass: (r) => (r.enabled && ctx.backend.online ? 'is-live' : ''),
      watch: ['fixture'],
      rowVersion: fixturesIn,
      columns: () => [{ id: 'count', title: t('fixtures.count'), width: 'minmax(40px, .25fr)', align: 'right', mono: true, sortable: true, value: fixturesIn }],
    };
  });
}
