/**
 * Types: what the rig is made of, one table at a time, chosen in the header: fixture types (image, gobos, channels,
 * footprint, how many fixtures use each), channel types or families; ＋ adds one of the kind shown. Every declared
 * field edits in place; a type's channel list opens as a form from its cell or in the Inspector. The header adds
 * the standard types the show lacks (lib/library.js) and imports a GDTF file as a fixture type (the backend parses
 * it and extracts its artwork into files/dmx/media/). Built on lib/objects.js.
 */
export const icon = 'database'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'configure';
import { mergeLibrary } from '../lib/library.js';
import { list, recordKey } from '../lib/model.js';
import { mountObjects } from '../lib/objects.js';
import { footprintOf } from '../lib/patch-math.js';
import { glyphThumb } from '../lib/thumbs.js';
import { imageUrl, importGdtf, patchRecord, thumbCanvas, uploadImage } from '../lib/ui.js';

const CSS = `
.dmx-types-img { display:flex; align-items:center; gap:4px; min-width:0; }
.dmx-types-img img, .dmx-types-img canvas { width:28px; height:20px; object-fit:contain; flex:none; }
`;

export function mount(el, ctx) {
  ctx.ui.injectCss('dmx-types', CSS);
  mountObjects(el, ctx, (api) => {
    const { t, h, model, sel } = api;
    const fixtures = () => list(model, 'fixture');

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
    const imageCell = (r) => {
      const url = imageUrl(ctx, r.image);
      const pic = url ? h('img', { src: url, alt: '' }) : thumbCanvas(glyphThumb(model, r.id), { w: 28, h: 20 });
      const up = ctx.ui.IconBtn({
        icon: 'upload',
        title: t('image.upload'),
        onClick: async () => {
          try {
            const v = await uploadImage(ctx);
            if (v) patchRecord(ctx, recordKey('fixture-type', r.id), { image: v });
          } catch (err) {
            ctx.toast(t('image.failed', { error: err.message }), 'error');
          }
        },
      });
      return h('span', { class: 'dmx-types-img' }, pic, up);
    };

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
        return () => {
          importBtn.el.hidden = api.kind !== 'fixture-type';
          importBtn.setDisabled(!ctx.backend.online);
          importBtn.setTitle(ctx.backend.online ? t('types.importTitle') : t('types.importDown'));
        };
      },
      fields: ['name', 'image', 'channels', 'gobos'],
      cells: { image: { width: 'max(72px, var(--target) + 52px)', sortable: false, value: (r) => r.image ?? '', cell: imageCell, edit: () => null } },
      watch: ['fixture'],
      rowVersion: (r) => fixtures().filter((f) => f.fixtureType === r.id).length,
      columns: () => [
        { id: 'footprint', title: t('fixtures.footprint'), width: '72px', align: 'right', mono: true, sortable: true, value: (r) => footprintOf(r) },
        { id: 'used', title: t('types.used'), width: '64px', align: 'right', mono: true, sortable: true, value: (r) => fixtures().filter((f) => f.fixtureType === r.id).length },
      ],
    };
    return [
      fixtureTypes,
      { kind: 'channel-type', title: t('types.channels'), hint: t('types.channelTypes'), views: ['table'], empty, fields: ['name', 'family'] },
      { kind: 'family', title: t('types.families'), hint: t('types.familiesHint'), views: ['table'], empty },
    ];
  });
}
