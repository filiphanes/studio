/**
 * The OGraf folder of the Library (`"contributes": { "shell.library": … }`): a folder for each category of graphics, with the
 * presets that come with them, and the operator's own presets at the top.
 *
 *  - Using one makes a new source of it on the selected renderer, on the next free layer and not playing yet. Dragged onto a
 *    source in the Sources panel or the Compositor it replaces that one, elsewhere there it is a new source too.
 *  - As a cue a preset is its graphic with its data, then played, so the default texts never show.
 *  - The picture is the manifest's thumbnail or a live render, with a preset's data.
 *  - A graphic is renamed and deleted in the library only, its files stay. An upload is the files of one graphic together: its
 *    .ograf.json, .mjs and assets.
 */
import { fold } from '@studio/util';
import { ograf, thumbnail } from './common.js';
import { encodeToken } from './state.js';

const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });

export function mount(_el, ctx, library) {
  const { t } = ctx;
  const O = ograf(ctx);
  let graphics = null;
  let presets = null;
  let lost = null; // why the last list did not come
  let listed = ''; // the last list of graphics, to tell a graphic whose files changed: the list says the same then
  let edition = 0; // so their pictures are made again
  let state = null; // the selected renderer, for the next free layer
  let offState = null;

  // ── the two lists are read when the folder or a search first asks for them, and followed from then on ──
  let reading = null;
  const lists = () =>
    (reading ??= new Promise((resolve) => {
      const got = () => {
        if (graphics && presets) resolve();
        library.changed();
      };
      ctx.addDisposer(
        O.onGraphics((g, err) => {
          if (JSON.stringify(g) === listed) edition++;
          listed = JSON.stringify(g);
          graphics = [...g].sort(byName);
          lost = err ?? null;
          got();
        }),
      );
      ctx.addDisposer(O.onPresets((p, err) => ((presets = [...p].sort(byName)), (lost ??= err ?? null), got())));
      O.onRenderers(() => {}); // keeps the renderer a graphic goes to one that exists
    }));
  const known = async () => {
    await lists();
    if (!ctx.backend.online) throw Object.assign(new Error(t('common.backendDown')), { code: 'offline' });
    if (lost && !graphics.length) throw lost;
  };

  const renderer = () => O.selection.get().renderer;
  const follow = () => {
    if (state?.id === renderer()) return;
    offState?.();
    offState = O.watchRenderer(renderer(), (s) => (state = s));
  };
  O.selection.on(follow);
  follow();

  const categoryOf = (g) => g?.category || 'other';
  const categoryName = (c) => (c === 'other' ? t('browser.catOther') : c);
  const load = async (graphicId, more = {}) => {
    const res = await O.run('load', { graphicId, layer: O.nextLayer(state), ...more });
    if (res) O.selection.set({ instanceId: res.graphicInstanceId, graphicId, renderer: renderer() });
  };
  const useOf = (run, disabled = false) => ({ icon: 'sources', label: t('browser.add'), disabled, run });
  const cueOf = (more) => ({ item: 'ograf.graphic', channel: renderer() ?? undefined, ...more });

  const Graphic = (g) => ({
    id: g.id,
    title: g.name,
    tip: [g.name, g.description, t('browser.dragHint')].filter(Boolean).join('\n'),
    badge: g.stepCount > 1 || g.stepCount === -1 ? { icon: 'follow', text: g.stepCount > 1 ? String(g.stepCount) : '', title: [g.stepCount > 1 && t('browser.stepsN', { n: g.stepCount }), t('browser.stepsTitle')].filter(Boolean).join(' · ') } : null,
    thumb: () => thumbnail(g),
    thumbKey: `${g.thumbnailUrl ?? ''} ${g.mainUrl} ${edition}`,
    use: useOf(() => load(g.id)),
    cue: () => cueOf({ value: g.id, title: g.name }),
    drag: (data) => {
      data.setData('application/x-ograf-graphic', g.id);
      data.setData('text/plain', g.id);
    },
    // The operator's name for it; the files keep the manifest's.
    rename: { save: (name) => O.graphicRename(g.id, name).then(() => undefined) },
    remove: { label: t('browser.delete'), run: () => O.graphicDelete(g.id).then(() => ctx.toast(t('browser.deleted', { name: g.name }), 'info')) },
  });

  const presetCue = (p) =>
    cueOf({
      title: p.name,
      actions: [
        { address: 'ograf/{channel}/{source}/graphic', value: p.graphic },
        ...Object.entries(p.data ?? {}).map(([field, value]) => ({ address: `ograf/{channel}/{source}/data/${encodeToken(field)}`, value })),
        { address: 'ograf/{channel}/{source}/playing', value: true },
      ],
    });
  const missing = () => ctx.ui.h('div', { class: 'og-thumb missing' }, t('browser.missingGraphic'));
  const Preset = (p) => ({
    id: `preset:${p.id ?? p.key}`,
    title: p.name,
    sub: p.graphicName,
    tip: [p.name, `${p.graphicName} · ${t(p.factory ? 'presets.factory' : 'presets.user')}`, p.description, p.available && t('browser.dragHint')].filter(Boolean).join('\n'),
    thumb: () => (p.available ? thumbnail({ id: p.graphic, mainUrl: p.mainUrl, thumbnailUrl: p.thumbnailUrl }, p.data) : missing()),
    thumbKey: JSON.stringify([p.available, p.thumbnailUrl, p.mainUrl, p.data, edition]),
    use: useOf(() => load(p.graphic, { data: p.data, label: p.name }), !p.available),
    cue: p.available ? () => presetCue(p) : null,
    drag: (data) => {
      data.setData('application/x-ograf-preset', JSON.stringify({ graphic: p.graphic, data: p.data, name: p.name }));
      data.setData('application/x-ograf-graphic', p.graphic);
      data.setData('text/plain', p.name);
    },
    menu: () => (p.factory ? [{ icon: 'copy', label: t('presets.copy'), run: () => copyPreset(p) }] : ownMenu(p)),
    ...(p.factory
      ? {}
      : {
          rename: { save: (name) => O.presetSave({ presetKey: p.key, name }).then(() => undefined) },
          remove: { label: t('presets.delete'), run: () => O.presetDelete({ presetKey: p.key }).then(() => ctx.toast(t('presets.deleted', { name: p.name }), 'info')) },
        }),
  });
  const copyPreset = (p) =>
    O.presetSave({ name: p.name, graphic: p.graphic, data: p.data, ...(p.thumbnailUrl ? { thumbnail: p.thumbnailUrl } : {}) }).then(() => ctx.toast(t('presets.copied', { name: p.name }), 'info'));
  const ownMenu = (p) => {
    const { instanceId, graphicId, renderer: channel } = O.selection.get();
    return [
      ...(instanceId && graphicId === p.graphic
        ? [{ icon: 'refresh', label: t('presets.update'), run: () => O.presetSave({ presetKey: p.key, renderer: channel, graphicInstanceId: instanceId }).then(() => ctx.toast(t('presets.updated', { name: p.name }), 'info')) }]
        : []),
      { icon: 'media', label: t('presets.setThumbnail'), run: () => chooseThumbnail(p) },
      ...(p.thumbnailUrl ? [{ icon: 'close', label: t('presets.removeThumbnail'), run: () => O.presetSave({ presetKey: p.key, thumbnail: null }) }] : []),
    ];
  };
  const chooseThumbnail = (p) => {
    const picker = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*' });
    picker.onchange = async () => {
      const [file] = picker.files;
      if (!file) return;
      try {
        const safe = file.name.replace(/[^\w.-]+/g, '-').slice(-60) || 'thumbnail';
        const { url } = await ctx.files.put(`presets/${Date.now().toString(36)}-${safe}`, file);
        await O.presetSave({ presetKey: p.key, thumbnail: url });
      } catch (err) {
        O.fail(err);
      }
    };
    picker.click();
  };

  async function upload(files) {
    const manifest = files.find((f) => f.name.endsWith('.ograf.json'));
    if (!manifest) return ctx.toast(t('browser.needManifest'), 'warn');
    const folder = manifest.name.replace(/\.ograf\.json$/, '').replace(/[^\w.-]+/g, '-');
    for (const f of files) await ctx.files.upload(f, `graphics/${folder}`);
    ctx.toast(t('browser.uploadedN', { n: files.length, folder }), 'info');
  }

  library.provide({
    empty: t('browser.empty'),
    async list(path) {
      await known();
      if (!path) {
        const counts = new Map();
        for (const g of graphics) counts.set(categoryOf(g), (counts.get(categoryOf(g)) ?? 0) + 1);
        const folders = [...counts].map(([c, n]) => ({ folder: c, title: categoryName(c), badge: { text: String(n) } })).sort((a, b) => a.title.localeCompare(b.title));
        return { entries: () => [...folders, ...presets.filter((p) => !p.factory).map(Preset)] };
      }
      const here = graphics.filter((g) => categoryOf(g) === path);
      const ids = new Set(here.map((g) => g.id));
      const factory = presets.filter((p) => p.factory && ids.has(p.graphic));
      return { entries: () => [...here.map((g) => [g, Graphic]), ...factory.map((p) => [p, Preset])].sort(([a], [b]) => byName(a, b)).map(([x, Entry]) => Entry(x)) };
    },
    async search(query) {
      await known();
      const words = fold(query).split(/\s+/);
      const has = (...texts) => ((text) => words.every((w) => text.includes(w)))(fold(texts.filter(Boolean).join(' ')));
      const found = [
        ...graphics.filter((g) => has(g.name, g.id, g.description, categoryName(categoryOf(g)))).map((g) => [g, Graphic]),
        ...presets.filter((p) => has(p.name, p.graphicName, p.graphic, p.description)).map((p) => [p, Preset]),
      ];
      return { entries: () => found.sort(([a], [b]) => byName(a, b)).map(([x, Entry]) => Entry(x)) };
    },
    refresh: () => O.api('rescan'),
    upload: { label: t('browser.upload'), hint: t('browser.uploadTitle'), run: upload },
  });
  ctx.backend.onChange(library.changed);
  return () => offState?.();
}
