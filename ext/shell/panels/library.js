/**
 * Library: one place to find what goes on air or into the Rundown, whatever extension holds it.
 *
 * The Library knows no extension. An extension contributes a source in its manifest,
 * `"contributes": { "library.source": { "<id>": { "icon": "music", "module": "library/songs.js" } } }`, titled by
 * its catalog (`contributes.library.source.<id>`), and the Library mounts the chosen one as a nested view of its
 * extension (`ctx.mountView`: that extension's bus, catalog, files and backend state, the layout's selection,
 * header items after the source picker). Items a source shows are draggable into the Rundown (`ctx.ui.cueDrag`).
 * The choice is the tab's (`ctx.state.source`, "<ext>/<id>"), so two Library tabs can show two sources.
 */
export const icon = 'library'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)
export const role = 'browse';
import { contributions, extensionInfo, onExtensionsChange } from '@studio/extensions';
import { ownText } from '@studio/i18n';

const POINT = 'library.source';

/** The contributed sources, in extension order, each with its catalog title. */
export function librarySources(entries = contributions(POINT)) {
  return entries
    .filter((e) => typeof e.module === 'string' && e.module)
    .map((e) => ({ ...e, key: `${e.extension}/${e.id}`, title: ownText(`contributes.${POINT}.${e.id}`, e.extension) ?? e.id }));
}

export function mount(el, ctx) {
  const { h, Empty } = ctx.ui;
  const t = ctx.t;
  const body = h('div', { class: 'sc-view' });
  el.append(body);

  const picker = ctx.header.addSelect({ title: t('library.source'), onChange: (key) => choose(key) });
  let sources = [];
  let mounted = null; // { key, view }

  const current = () => {
    const want = ctx.state.get().source;
    return sources.find((s) => s.key === want) ?? sources[0] ?? null;
  };

  function choose(key) {
    ctx.state.set({ source: key });
    render();
  }

  function render() {
    sources = librarySources();
    const src = current();
    picker.setOptions(sources.map((s) => ({ value: s.key, label: s.title })));
    picker.el.disabled = sources.length < 2;
    picker.el.hidden = sources.length === 0;
    if (src) picker.value = src.key;
    const key = src ? `${src.key}@${extensionInfo(src.extension)?.rev ?? 0}` : 'none';
    if (mounted?.key === key) return;
    mounted?.view?.dispose();
    mounted = { key, view: null };
    body.replaceChildren();
    ctx.setTitle?.(src ? src.title : t('panels.library'));
    if (!src) return body.append(h('div', { class: 'sc-scroll' }, Empty(t('library.none'), t('library.noneHint'))));
    const host = h('div', { class: 'sc-view' });
    body.append(host);
    const view = ctx.mountView(host, src, null);
    mounted.view = view;
    view.ready.catch((err) => {
      if (mounted?.view !== view) return;
      console.error(err);
      host.replaceChildren(h('div', { class: 'sc-scroll' }, Empty(t('library.failed'), err.message)));
    });
  }

  ctx.addDisposer(onExtensionsChange((_id, change) => (change.manifest || change.state) && render()));
  render();
  return () => mounted?.view?.dispose();
}
