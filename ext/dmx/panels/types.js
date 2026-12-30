/**
 * Types: what the rig is made of, one table at a time, chosen in the header: fixture types (image, gobos, channels),
 * channel types or families; ＋ adds one of the kind shown. Every declared field edits in place; a type's channel list
 * opens as a form from its cell or in the Inspector. The header adds the standard types the show lacks
 * (lib/library.js) and imports a GDTF file as a fixture type (the backend parses it and extracts its artwork into
 * files/dmx/media/). Built on lib/objects.js.
 */
export const icon = 'database'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'configure';
import { contributions, extensionOnline } from '@studio/extensions';
import { mergeLibrary } from '../lib/library.js';
import { mountObjects } from '../lib/objects.js';
import { picture } from '../lib/pictures.js';
import { typeImage } from '../lib/thumbs.js';
import { importGdtf } from '../lib/ui.js';

export function mount(el, ctx) {
  mountObjects(el, ctx, (api) => {
    const { t, h, model, sel } = api;

    /** Add the standard families, channel types and fixture types the show lacks, kind by kind so each reference
     *  exists before the records that name it. */
    async function addStandard() {
      const writes = mergeLibrary(model);
      if (!writes.length) return void ctx.toast(t('types.libraryNone'), 'info');
      for (const kind of ['family', 'channel-type', 'fixture-type']) {
        await Promise.all(writes.filter((w) => w.key.startsWith(`dmx/${kind}/`)).map((w) => ctx.kv.write(w.key, w.value)));
      }
      ctx.toast(t('types.libraryAdded', { n: writes.length }), 'info');
    }
    async function importFile() {
      try {
        const reply = await importGdtf(ctx);
        if (!reply) return;
        const ids = reply.fixtureTypes ?? [];
        ctx.toast(t('types.imported', { n: ids.length }), 'info');
        if (ids.length) sel.pick('fixture-type', ids[0]);
      } catch (err) {
        ctx.toast(t('types.importFailed', { error: err.message }), 'error');
      }
    }

    const empty = [t('types.empty'), t('types.emptyHint')];
    const fixtureTypes = {
      kind: 'fixture-type',
      title: t('types.fixtures'),
      hint: t('types.fixtureTypes'),
      views: ['table'],
      empty,
      header: () => {
        ctx.header.addButton({ icon: 'library', label: t('types.library'), title: t('types.libraryTitle'), onClick: addStandard });
        const importBtn = ctx.header.addButton({ icon: 'upload', label: t('types.import'), title: t('types.importTitle'), onClick: importFile });
        const importer = () => contributions('dmx.showFiles').find((e) => typeof e.import === 'string' && e.import && extensionOnline(e.extension));
        const sync = () => {
          const up = !!ctx.backend.online;
          const there = !!importer();
          importBtn.el.hidden = api.kind !== 'fixture-type';
          importBtn.setDisabled(!up || !there);
          importBtn.setTitle(!up ? t('types.importDown') : there ? t('types.importTitle') : t('types.importUnavailable'));
        };
        ctx.onExtensionsChange((_id, change) => {
          if (change.manifest || change.state || change.status) sync();
        });
        return sync;
      },
      fields: ['name', 'image', 'channels', 'gobos'],
      hidden: ['panRange', 'tiltRange'],
      cells: { image: { cell: (r) => h('span', { class: 'dmx-pic-cell' }, picture(ctx, typeImage(model, r.id))) } },
    };
    return [
      fixtureTypes,
      { kind: 'channel-type', title: t('types.channels'), hint: t('types.channelTypes'), views: ['table'], empty, fields: ['name', 'family'] },
      { kind: 'family', title: t('types.families'), hint: t('types.familiesHint'), views: ['table'], empty },
    ];
  });
}
