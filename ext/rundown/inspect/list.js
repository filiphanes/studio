/**
 * The Inspector's editor for a rundown's own settings (selection kind `rundown.list`, picked from the Rundown panel's
 * manage menu): its name, Loop, and the default transition a graphic uses between cues when it plays the rundown
 * file. The cues are edited in the Rundown panel and the cue editor, so the form leaves `items` out; it is the
 * manifest's `rundown/list/*` schema, written with a revision check like every record form.
 */
import { recordForm } from '@studio/schema-form';
import { deref } from '@studio/schema-registry';
import { schemaFor, schemaT } from '@studio/schemas';

const ELSEWHERE = new Set(['id', 'items']);
export const LIST_KIND = 'rundown.list';

export function mount(el, ctx) {
  const { div, span } = ctx.van.tags;
  let shown = null; // { id, dispose }

  const render = () => {
    const item = ctx.selection.get('rundown');
    const id = item.kind === LIST_KIND ? item.id : null;
    if (shown?.id === id) return;
    shown?.dispose();
    shown = { id, dispose() {} };
    el.replaceChildren();
    if (id) shown.dispose = editor(id);
  };

  function editor(id) {
    const key = `rundown/list/${id}`;
    const hit = schemaFor(key);
    if (!hit) {
      el.append(div({ class: 'sc-empty' }, ctx.t('list.noSchema')));
      return () => {};
    }
    const schema = { ...deref(hit.schema, hit.root), $defs: hit.root.$defs };
    const edits = new Map(); // field → value
    const write = () => {
      if (!edits.size) return;
      const entry = ctx.kv.entry(key);
      if (!entry?.value) return edits.clear();
      const next = { ...entry.value };
      for (const [k, v] of edits) {
        if (v === undefined || v === '') delete next[k];
        else next[k] = v;
      }
      edits.clear();
      ctx.kv.write(key, next, { expect: entry.revision, message: (err) => ctx.t('error', { error: err.message }) });
    };
    const commit = ctx.ui.debounce(write, 180);
    const form = recordForm(schema, ctx.kv.get(key) ?? {}, {
      root: schema,
      t: schemaT(hit.extId),
      idPrefix: `rd-${ctx.instanceId}-list`,
      hide: (k, path) => path.length === 1 && ELSEWHERE.has(k),
      onChange: (segments, value) => {
        if (segments.length !== 1) return;
        edits.set(segments[0], value);
        commit();
      },
    });
    const sec = ctx.ui.Section({ title: ctx.t('list.settings') });
    sec.append(div({ class: 'rd-list-form' }, form.el), div({ class: 'sc-hint rd-list-file' }, ctx.t('list.file'), ' ', span({ class: 'mono' }, `files/rundown/${id}.rundown.json`)));
    el.append(sec);
    const off = ctx.kv.watch(key, (_k, value) => value !== undefined && !edits.size && form.set(value));
    return () => {
      commit.cancel();
      write();
      off();
    };
  }

  const offSel = ctx.selection.on(render);
  render();
  return () => {
    offSel?.();
    shown?.dispose();
  };
}
