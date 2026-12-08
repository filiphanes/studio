/**
 * Effects: a tile starts or stops the effect (its size `dmx/effect/<id>/size`, a fast parameter, 1 or 0; running
 * effects carry the red bar); the table edits the effects (an effect's rows open as a form from their cell, or in
 * the Inspector) with a live size fader, and lists the speed masters under it: name, BPM and a tempo fader
 * (`dmx/speed-master/<id>/bpm`). The header counts the running effects. Built on lib/objects.js.
 */
export const icon = 'pulse'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { faderColumn, mountObjects, objectSection } from '../lib/objects.js';
import { pct, valueEdit } from '../lib/ui.js';

/** The tempo fader's travel: 0..BPM_MAX (the parameter allows up to 1000; typed values go there). */
const BPM_MAX = 300;

export function mount(el, ctx) {
  mountObjects(el, ctx, ({ t, model }) => {
    const size = (id) => model.live.effectSize.get(id) ?? 0;
    const setSize = (id, v) => ctx.kv.write(`dmx/effect/${id}/size`, v, { latest: true });
    const running = (r) => size(r.id) > 0.001;
    const bpm = (id) => model.live.bpm.get(id) ?? 120;
    return {
      kind: 'effect',
      view: 'tiles',
      empty: [t('effects.empty'), t('effects.emptyHint')],
      readout: (rows) => (rows.length ? `${rows.filter(running).length}/${rows.length}` : ''),
      readoutTitle: t('effects.running'),
      tile: (r) => ({ sub: running(r) ? pct(size(r.id)) : '', state: running(r) ? 'is-live' : '', title: t(running(r) ? 'effects.stop' : 'effects.start') }),
      onTile: (r) => setSize(r.id, running(r) ? 0 : 1),
      menu: (r) => [running(r) ? { icon: 'stop', label: t('effects.stop'), onClick: () => setSize(r.id, 0) } : { icon: 'play', label: t('effects.start'), onClick: () => setSize(r.id, 1) }],
      rowClass: (r) => (running(r) ? 'is-live' : ''),
      watch: ['channel-type'],
      columns: () => [faderColumn(ctx, { id: 'size', title: t('schemas.effectSize'), get: size, set: setSize })],
      below: (api) => [
        objectSection(api, {
          kind: 'speed-master',
          title: t('effects.speedMasters'),
          columns: () => [
            {
              id: 'bpm',
              title: t('schemas.bpm'),
              width: '64px',
              align: 'right',
              mono: true,
              sortable: true,
              value: (r) => bpm(r.id),
              version: (r) => bpm(r.id),
              edit: (r) => valueEdit(ctx, `dmx/speed-master/${r.id}/bpm`, bpm(r.id)),
            },
            faderColumn(ctx, {
              id: 'tempo',
              title: t('effects.tempo'),
              get: (id) => Math.min(1, bpm(id) / BPM_MAX),
              set: (id, v) => ctx.kv.write(`dmx/speed-master/${id}/bpm`, Math.round(v * BPM_MAX), { latest: true }),
              readout: false,
              cellTitle: (r) => `${bpm(r.id)} BPM`,
            }),
          ],
        }),
      ],
    };
  });
}
