/**
 * Speed masters: one tempo for the effects that follow it (`master` of an effect), a cycle per beat. A click on a tile
 * taps the tempo (`dmx/speed-master/<id>/bpm`); the red bar marks those that a running effect follows. The table has
 * the BPM, a tempo fader and the effects that follow. Built on lib/objects.js.
 */
export const icon = 'clock'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { list } from '../lib/model.js';
import { faderColumn, mountObjects } from '../lib/objects.js';
import { tapTempo } from '../lib/tap.js';
import { valueEdit } from '../lib/ui.js';

/** The tempo fader's travel: 0..BPM_MAX (the parameter allows up to 1000; typed values go there). */
const BPM_MAX = 300;

export function mount(el, ctx) {
  mountObjects(el, ctx, ({ t, model }) => {
    const bpm = (id) => model.live.bpm.get(id) ?? 120;
    const write = (id, v) => ctx.kv.write(`dmx/speed-master/${id}/bpm`, v, { latest: true });
    const followers = (r) => list(model, 'effect').filter((e) => e.master === r.id);
    const names = (r) => followers(r).map((e) => e.name || `#${e.id}`).join(', ');
    const taps = new Map(); // speed master → its tapTempo()
    const tap = (id) => {
      if (!taps.has(id)) taps.set(id, tapTempo());
      const v = taps.get(id)();
      if (v) write(id, v);
    };
    return {
      kind: 'speed-master',
      view: 'tiles',
      empty: [t('speed.empty'), t('speed.emptyHint')],
      watch: ['effect'],
      tile: (r) => ({ sub: `${bpm(r.id)} BPM`, state: followers(r).some((e) => model.live.effectLevel.get(e.id) > 0) ? 'is-live' : '', title: t('speed.tap') }),
      onTile: (r) => tap(r.id),
      columns: () => [
        { id: 'bpm', title: t('schemas.bpm'), width: 'minmax(44px, .25fr)', align: 'right', mono: true, sortable: true, value: (r) => bpm(r.id), version: (r) => bpm(r.id), edit: (r) => valueEdit(ctx, `dmx/speed-master/${r.id}/bpm`, bpm(r.id)) },
        faderColumn(ctx, {
          id: 'tempo',
          title: t('speed.tempo'),
          get: (id) => Math.min(1, bpm(id) / BPM_MAX),
          set: (id, v) => write(id, Math.round(v * BPM_MAX)),
          readout: false,
          cellTitle: (r) => `${bpm(r.id)} BPM`,
        }),
        { id: 'effects', title: t('schemas.effects'), width: 'minmax(56px, .7fr)', value: names, version: names },
      ],
    };
  });
}
