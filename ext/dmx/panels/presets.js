/**
 * Presets: a tile recalls the preset into the programmer for the selected fixtures (or as recorded with none
 * selected); the table edits the presets. ＋ stores the programmer as a new preset, a preset's menu stores the
 * programmer into it. Built on lib/objects.js.
 */
export const icon = 'star'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { recallPreset } from '../lib/command.js';
import { nextId, programmerValues, recordKey } from '../lib/model.js';
import { mountObjects, thumbColumn } from '../lib/objects.js';
import { presetThumb } from '../lib/thumbs.js';
import { commandApi, kindTitle, putRecord } from '../lib/ui.js';

export function mount(el, ctx) {
  mountObjects(el, ctx, ({ t, model, show, sel }) => {
    const api = commandApi(ctx, show, sel);
    const recall = (r) => {
      if (!recallPreset(api, r.id)) ctx.toast(t('presets.noValues'), 'warn');
    };
    const store = (r) => {
      const values = programmerValues(model);
      if (!values.length) return ctx.toast(t('cmd.emptyProgrammer'), 'warn');
      putRecord(ctx, recordKey('preset', r.id), { ...model.rec.preset.get(r.id), values });
    };
    return {
      kind: 'preset',
      view: 'tiles',
      empty: [t('presets.empty'), t('presets.emptyHint')],
      addTitle: t('presets.add'),
      tile: (r) => ({ thumb: presetThumb(model, r), title: t('presets.title', { n: (r.values ?? []).length }) }),
      onTile: recall,
      menu: (r) => [
        { icon: 'play', label: t('presets.recall'), onClick: () => recall(r) },
        { icon: 'record', label: t('presets.store'), disabled: !model.live.programmer.size, onClick: () => store(r) },
      ],
      watch: ['channel-type', 'fixture'],
      columns: () => [thumbColumn(t('objects.look'), (r) => presetThumb(model, r))],
      add: () => {
        const values = programmerValues(model);
        if (!values.length) return ctx.toast(t('cmd.emptyProgrammer'), 'warn');
        const id = nextId(model, 'preset');
        putRecord(ctx, recordKey('preset', id), { name: `${kindTitle(t, 'preset')} ${id}`, scope: 'subfixture', values });
      },
    };
  });
}
