/**
 * Types: what the rig is made of, as tables in one scrolling panel. Fixture types on top (image, gobos, channels,
 * footprint, how many fixtures use each), then channel types and families, each with its own ＋. Every declared
 * field edits in place; a type's channel list opens as a form from its cell or in the Inspector. The header adds
 * the standard types the show lacks (lib/library.js) and imports a GDTF file (the backend parses it and extracts
 * its artwork into files/dmx/media/). Built on lib/objects.js.
 */
export const icon = 'database'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'configure';
import { mergeLibrary } from '../lib/library.js';
import { list, recordKey } from '../lib/model.js';
import { mountObjects, objectSection } from '../lib/objects.js';
import { footprintOf } from '../lib/patch-math.js';
import { glyphThumb } from '../lib/thumbs.js';
import { imageUrl, importGdtf, patchRecord, thumbCanvas, uploadImage } from '../lib/ui.js';

const CSS = `
.dmx-types-img { display:flex; align-items:center; gap:4px; min-width:0; }
.dmx-types-img img, .dmx-types-img canvas { width:28px; height:20px; object-fit:contain; flex:none; }
`;

export function mount(el, ctx) {
  ctx.ui.injectCss('dmx-types', CSS);
  mountObjects(el, ctx, ({ t, h, model, sel }) => {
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

    let importBtn = null;
    return {
      kind: 'fixture-type',
      views: ['table'],
      empty: [t('types.empty'), t('types.emptyHint')],
      header: () => {
        ctx.header.addButton({ icon: 'library', label: t('types.library'), title: t('types.libraryTitle'), onClick: addStandard });
        importBtn = ctx.header.addButton({ icon: 'upload', label: t('types.import'), title: t('types.importTitle'), onClick: importFile });
        const sync = () => {
          importBtn.setDisabled(!ctx.backend.online);
          importBtn.setTitle(ctx.backend.online ? t('types.importTitle') : t('types.importDown'));
        };
        ctx.backend.onChange(sync);
        sync();
      },
      fields: ['name', 'image', 'channels', 'gobos'],
      cells: { image: { width: 'max(72px, var(--target) + 52px)', sortable: false, value: (r) => r.image ?? '', cell: imageCell, edit: () => null } },
      watch: ['fixture'],
      rowVersion: (r) => fixtures().filter((f) => f.fixtureType === r.id).length,
      columns: () => [
        { id: 'footprint', title: t('fixtures.footprint'), width: '72px', align: 'right', mono: true, sortable: true, value: (r) => footprintOf(r) },
        { id: 'used', title: t('types.used'), width: '64px', align: 'right', mono: true, sortable: true, value: (r) => fixtures().filter((f) => f.fixtureType === r.id).length },
      ],
      below: (api) => [
        objectSection(api, { kind: 'channel-type', title: t('types.channelTypes'), fields: ['name', 'family'] }),
        objectSection(api, { kind: 'family', title: t('types.families') }),
      ],
    };
  });
}
