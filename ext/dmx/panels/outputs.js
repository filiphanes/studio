/**
 * Outputs: where the DMX goes. The interfaces (`dmx/interface/<id>`: one Art-Net or sACN route each) edit in place;
 * an enabled interface carries the red bar while the backend sends. The universes (names, and how many fixtures
 * each holds) are listed under them with their own ＋. A banner says when the output is not running. Built on
 * lib/objects.js.
 */
export const icon = 'upload'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'configure';
import { list } from '../lib/model.js';
import { mountObjects, objectSection } from '../lib/objects.js';

export function mount(el, ctx) {
  mountObjects(el, ctx, ({ t, model }) => ({
    kind: 'interface',
    views: ['table'],
    empty: [t('outputs.empty'), t('outputs.emptyHint')],
    banner: t('common.outputDown'),
    fields: ['name', 'enabled', 'protocol', 'host', 'port', 'universe', 'net', 'subnet', 'artUniverse'],
    rowClass: (r) => (r.enabled && ctx.backend.online ? 'is-live' : ''),
    below: (api) => [
      objectSection(api, {
        kind: 'universe',
        title: t('outputs.universes'),
        watch: ['fixture'],
        rowVersion: (r) => list(model, 'fixture').filter((f) => f.universe === r.id).length,
        columns: () => [{ id: 'count', title: t('fixtures.count'), width: '72px', align: 'right', mono: true, sortable: true, value: (r) => list(model, 'fixture').filter((f) => f.universe === r.id).length }],
      }),
    ],
  }));
}
