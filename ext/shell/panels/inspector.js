/**
 * Inspector: the one editor of whatever the operator selected in this layout (`ctx.selection`).
 *
 * The Inspector knows no extension. An extension contributes the editor for its own kinds of selection in its
 * manifest, `"contributes": { "shell.inspector": { "<id>": { "kinds": ["ograf.source"], "module": "inspect/source.js" } } }`,
 * and the Inspector mounts that module as a nested view of its extension (`ctx.mountView`: that extension's bus,
 * catalog, files and backend state, the layout's selection, header items in this pane's header). While the
 * same editor serves the selection it stays mounted and follows the selection itself; a selection of another
 * extension swaps it. An item no extension edits but that names a KV value (`address`, and `path` for a field inside it)
 * gets the generic editor (lib/value-editor.js): the declared schema as a form, so a parameter is editable the moment its
 * extension declares it, or the raw JSON or bytes.
 */
export const icon = 'sliders'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'inspect';
import { contributions, extensionInfo, onExtensionsChange } from '@studio/extensions';
import { onSchemasChange } from '@studio/schemas';
import { useStyle } from '../common.js';
import { valueEditor } from '../lib/value-editor.js';

const POINT = 'shell.inspector';

/** The contributed editor for a selected item's kind, or null. */
export function editorFor(item, entries = contributions(POINT)) {
  if (!item?.kind) return null;
  return entries.find((e) => typeof e.module === 'string' && e.module && Array.isArray(e.kinds) && e.kinds.includes(item.kind)) ?? null;
}

export function mount(el, ctx) {
  useStyle(ctx);
  const { h, Empty } = ctx.ui;
  const t = ctx.t;
  const body = h('div', { class: 'sc-scroll sc-inspector' });
  el.append(h('div', { class: 'sc-view' }, body));

  let mounted = null; // { key, dispose, schemaChanged? }

  function render() {
    const item = ctx.selection.get();
    const entry = editorFor(item);
    const rev = entry ? (extensionInfo(entry.extension)?.rev ?? 0) : 0;
    const many = Array.isArray(item.ids) && item.ids.length > 1;
    const key = entry ? `view:${entry.extension}/${entry.id}@${rev}` : item.address ? `value:${JSON.stringify([item.address, item.path])}` : many ? `many:${item.kind}:${item.ids.length}` : `empty:${item.kind ?? ''}`;
    if (mounted?.key === key) return;
    mounted?.dispose();
    mounted = null;
    body.replaceChildren();
    if (entry) {
      const view = h('div', { class: 'sc-view' });
      body.append(view);
      const handle = ctx.mountView(view, entry);
      handle.ready.catch((err) => {
        ctx.reportError(err);
        view.replaceChildren(Empty(t('inspector.failed', { error: err?.message ?? String(err) })));
      });
      mounted = { key, dispose: () => handle.dispose() };
    } else if (item.address) {
      mounted = { key, ...valueEditor(body, ctx, { key: item.address, path: item.path }) };
    } else {
      if (many) body.append(Empty(t('inspector.many', { n: item.ids.length })));
      else if (item.kind) body.append(Empty(t('inspector.noEditor')));
      mounted = { key, dispose() {} };
    }
  }

  ctx.selection.on(render);
  // An editor's extension reloaded (rev) or was disabled (its contribution gone): resolve the editor again.
  ctx.addDisposer(onExtensionsChange((_id, change) => (change.manifest || change.state) && render()));
  // A form follows its schema: a manifest that changes the declaration rebuilds it.
  ctx.addDisposer(onSchemasChange((extId) => mounted?.schemaChanged?.(extId)));
  render();
  return () => {
    mounted?.dispose();
    mounted = null;
  };
}
