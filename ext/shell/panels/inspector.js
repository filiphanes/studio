/**
 * Inspector: the one editor of whatever the operator selected in this layout (`ctx.selection`).
 *
 * The Inspector knows no extension. An extension contributes the editor for its own kinds of selection in its
 * manifest, `"contributes": { "shell.inspector": { "<id>": { "kinds": ["ograf.source"], "module": "inspect/source.js" } } }`,
 * and the Inspector mounts that module as a nested view of its extension (`ctx.mountView`: that extension's bus,
 * catalog, files and backend state, the layout's selection, header items in this pane's header). While the
 * same editor serves the selection it stays mounted and follows the selection itself; a selection of another
 * extension swaps it. An item no extension edits but that names one KV record (`address`) gets the record's
 * declared schema as a form, so a parameter is editable the moment its extension declares it.
 */
export const icon = 'sliders'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)
export const role = 'inspect';
import { contributions, extensionInfo, onExtensionsChange } from '@studio/extensions';
import { recordForm } from '@studio/schema-form';
import { applyAtPath, deref, emptyValue, isReadOnly, pathKey } from '@studio/schema-registry';
import { onSchemasChange, schemaFor, schemaT } from '@studio/schemas';

const POINT = 'shell.inspector';

/** The contributed editor for a selected item's kind, or null. */
export function editorFor(item, entries = contributions(POINT)) {
  if (!item?.kind) return null;
  return entries.find((e) => typeof e.module === 'string' && e.module && Array.isArray(e.kinds) && e.kinds.includes(item.kind)) ?? null;
}

export function mount(el, ctx) {
  const { h, Empty } = ctx.ui;
  const t = ctx.t;
  const body = h('div', { class: 'sc-scroll' });
  el.append(h('div', { class: 'sc-view' }, body));

  let mounted = null; // { key, dispose }

  /** The generic editor of one KV record: its declared schema as a form, written with revision CAS. */
  function recordEditor(key) {
    const hit = schemaFor(key);
    const sec = ctx.ui.Section({ title: h('span', { class: 'mono' }, key) });
    body.append(sec);
    if (!hit) {
      sec.append(Empty(t('inspector.noSchema')));
      return () => {};
    }
    const schema = { ...deref(hit.schema, hit.root), $defs: hit.root.$defs };
    const readOnly = isReadOnly(hit.schema);
    const edits = new Map(); // pathKey → { segments, value }
    const write = () => {
      if (!edits.size) return;
      const entry = ctx.kv.entry(key);
      let next = entry?.value ?? emptyValue(schema, schema);
      for (const e of edits.values()) next = applyAtPath(next, e.segments, e.value);
      edits.clear();
      ctx.kv.write(key, next, { expect: entry?.revision, message: (err) => t('inspector.writeError', { error: err.message }) });
    };
    const commit = ctx.ui.debounce(write, 180);
    const form = recordForm(schema, ctx.kv.get(key) ?? emptyValue(schema, schema), {
      root: schema,
      t: schemaT(hit.extId),
      idPrefix: `insp-${ctx.instanceId}`,
      onChange: (segments, value) => {
        if (readOnly) return;
        edits.set(pathKey(segments), { segments, value });
        commit();
      },
    });
    sec.append(form.el);
    const off = ctx.kv.watch(key, (_k, value) => !edits.size && value !== undefined && form.set(value));
    return () => {
      commit.cancel();
      write(); // the last edit is written while the panel's scope is still alive
      off();
    };
  }

  function render() {
    const item = ctx.selection.get();
    const entry = editorFor(item);
    const rev = entry ? (extensionInfo(entry.extension)?.rev ?? 0) : 0;
    const many = Array.isArray(item.ids) && item.ids.length > 1;
    const key = entry ? `view:${entry.extension}/${entry.id}@${rev}` : item.address ? `record:${item.address}` : many ? `many:${item.kind}:${item.ids.length}` : `empty:${item.kind ?? ''}`;
    if (mounted?.key === key) return;
    mounted?.dispose();
    mounted = null;
    body.replaceChildren();
    ctx.setTitle?.(t('panels.inspector'));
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
      mounted = { key, dispose: recordEditor(item.address) };
    } else {
      body.append(many ? Empty(t('inspector.many', { n: item.ids.length }), t('inspector.manyHint')) : item.kind ? Empty(t('inspector.noEditor')) : Empty(t('inspector.none'), t('inspector.noneHint')));
      mounted = { key, dispose() {} };
    }
  }

  ctx.selection.on(render);
  // An editor's extension reloaded (rev) or was disabled (its contribution gone): resolve the editor again.
  ctx.addDisposer(onExtensionsChange((_id, change) => (change.manifest || change.state) && render()));
  // A record editor follows its schema: a manifest that changes the declaration rebuilds the form.
  ctx.addDisposer(
    onSchemasChange(() => {
      if (!mounted?.key.startsWith('record:')) return;
      mounted.dispose();
      mounted = null;
      render();
    }),
  );
  render();
  return () => {
    mounted?.dispose();
    mounted = null;
  };
}
