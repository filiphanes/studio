/**
 * The Inspector's editor of one KV value, or of a field inside it: `{ key, path }`. A value its extension declares is a form
 * of its schema (one that only its owner writes: the same form, to read), which the JSON button of the header turns into the
 * raw text. A value whose schema is missing, or says nothing about what is in it, is always the text: JSON, or hex for raw bytes.
 * Above a whole value stands what its extension declares for that object: its commands, and the live values under its key
 * (public/live-controls.js).
 *
 * Text is written when the operator leaves it (or presses Ctrl/⌘+Enter); Escape brings the value back. A change from elsewhere
 * shows at once, except over what is being typed.
 */
import { fieldAt } from '@studio/link';
import { liveControls } from '@studio/live-controls';
import { createFilePicker, recordForm } from '@studio/schema-form';
import { applyAtPath, deref, emptyValue, isReadOnly, pathKey, schemaAt } from '@studio/schema-registry';
import { schemaFor, schemaT } from '@studio/schemas';
import { isObj } from '@studio/util';
import { bytesText, parseBytes } from './bytes.js';

const textOf = (value) => (value === undefined ? '' : value instanceof Uint8Array ? bytesText(value) : JSON.stringify(value, null, 2));

/** Whether a form of this schema shows all of the value: an object needs declared fields (or a map's entries), a list declared items. */
function draws(schema, root, value) {
  const s = deref(schema, root);
  if (value instanceof Uint8Array) return false;
  const types = [s.type ?? []].flat();
  if (Array.isArray(value) || (value == null && types[0] === 'array')) return !!s.items;
  if ((value !== null && typeof value === 'object') || (value == null && types[0] === 'object')) return !!s.properties || isObj(s.additionalProperties);
  return true;
}

/** Returns { dispose, schemaChanged(extId) }. */
export function valueEditor(host, ctx, { key, path = [] }) {
  const { h, debounce, Section } = ctx.ui;
  const t = ctx.t;
  const top = h('div');
  const box = h('div');
  host.append(Section({ title: h('span', { class: 'mono' }, [key, ...path].join(' › ')) }, top, box));

  let extId = null; // whose schema this is
  let view = null; // () → writes what is not written yet, and ends
  let live = null; // the live controls of the object
  let stale = false; // the schema changed under the operator's hands
  let raw = false; // the JSON button
  let formed = false; // a form can show the value

  const current = () => fieldAt(ctx.kv.get(key), path);
  const watch = (fn) => ctx.kv.watch(key, (_key, value) => value !== undefined && fn(fieldAt(value, path)));
  /** Writes the value with `next` at the path; false when it was refused (and said so). */
  const write = async (next) => {
    const entry = ctx.kv.entry(key);
    if (path.length && !entry) {
      ctx.toast?.(t('inspector.gone'), 'error');
      return false;
    }
    const value = path.length ? applyAtPath(entry.value, path, next) : next;
    return (await ctx.kv.write(key, value, { message: (err) => t('inspector.writeError', { error: err.message }) })) !== null;
  };

  function formView({ schema, root, readOnly }) {
    const own = { ...deref(schema, root), $defs: root.$defs };
    const edits = new Map(); // pathKey → { segments, value }
    const flush = async () => {
      if (!edits.size) return;
      let next = current() ?? emptyValue(own, own);
      for (const e of edits.values()) next = applyAtPath(next, e.segments, e.value);
      edits.clear();
      if (!(await write(next))) form.set(current()); // refused: the form shows the value as it is
    };
    const commit = debounce(flush, 180);
    const form = recordForm(own, current() ?? emptyValue(own, own), {
      root: own,
      readOnly,
      name: String(path.at(-1) ?? key.split('/').at(-1)),
      t: schemaT(extId),
      idPrefix: `insp-${ctx.instanceId}`,
      filePicker: createFilePicker(ctx.files.in(extId), { uploadLabel: t('inspector.upload'), groupLabel: t('inspector.media'), onError: (err) => ctx.toast?.(err.message, 'error') }),
      browseTitle: t('inspector.pickFile'),
      onChange: (segments, value) => {
        if (readOnly) return;
        edits.set(pathKey(segments), { segments, value });
        commit();
      },
    });
    box.append(form.el);
    const off = watch((value) => !edits.size && form.set(value));
    return () => {
      commit.cancel();
      flush(); // the last edit is written while the panel's scope is still alive
      off();
    };
  }

  function rawView(readOnly) {
    const error = h('div', { class: 'sf-err', role: 'status' });
    const text = h('textarea', { class: 'sc-input mono value-raw', rows: 8, spellcheck: 'false', autocomplete: 'off', wrap: 'off', 'aria-label': [key, ...path].join(' › ') });
    text.readOnly = readOnly;
    let bytes = false;
    let loaded = '';
    const show = (value) => {
      const dirty = text.value !== loaded;
      bytes = value instanceof Uint8Array;
      const next = textOf(value);
      if (dirty || next === loaded) return;
      const at = [text.selectionStart, text.selectionEnd];
      text.value = next;
      loaded = text.value; // as the browser keeps it
      if (document.activeElement === text) text.setSelectionRange(...at);
    };
    const revert = () => {
      text.value = loaded;
      error.textContent = '';
      show(current());
    };
    const commit = async () => {
      if (readOnly || text.value === loaded) return;
      let value;
      if (bytes) {
        value = parseBytes(text.value);
        if (!value) return void (error.textContent = t('inspector.invalidBytes'));
      } else {
        try {
          value = JSON.parse(text.value);
        } catch (err) {
          return void (error.textContent = t('inspector.invalidJson', { error: err.message }));
        }
      }
      error.textContent = '';
      const before = loaded;
      loaded = text.value;
      if (await write(value)) show(current());
      else if (text.value === loaded) loaded = before; // refused: the text stays, to be corrected
    };
    text.addEventListener('change', commit);
    text.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) commit();
      else if (e.key === 'Escape' && text.value !== loaded) revert();
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
    box.append(text, error);
    show(current());
    const off = watch(show);
    return () => {
      commit();
      off();
    };
  }

  const toggle = ctx.header.addToggle({
    label: t('inspector.json'),
    title: t('inspector.jsonTitle'),
    onChange: (on) => {
      raw = on;
      build();
    },
  });

  /** What is declared for the value, and whether a form of it shows all there is. */
  const declared = () => {
    const hit = schemaFor(key);
    const at = hit && schemaAt(hit.schema, path, hit.root);
    return { hit, at, form: !!at && draws(at.schema, hit.root, current()) };
  };

  function build() {
    stale = false;
    view?.();
    box.replaceChildren();
    const { hit, at, form } = declared();
    extId = hit?.extId ?? null;
    formed = form;
    toggle.el.hidden = !form;
    const readOnly = !!hit && (at ? at.readOnly : isReadOnly(deref(hit.schema, hit.root)));
    view = form && !raw ? formView({ schema: at.schema, root: hit.root, readOnly }) : rawView(readOnly);
  }

  function buildLive() {
    live?.dispose();
    live = path.length ? null : liveControls(ctx, key);
    top.replaceChildren(...(live ? [live.el] : []));
  }

  // The form against a changed schema, never under the operator's hands: with the focus inside it waits.
  box.addEventListener('focusout', (e) => {
    if (stale && !box.contains(e.relatedTarget)) queueMicrotask(() => stale && box.isConnected && build());
  });
  buildLive();
  build();
  // A value of another kind (or the first one to arrive) may need the other editor.
  const off = watch(() => declared().form !== formed && !box.contains(document.activeElement) && build());

  return {
    schemaChanged(id) {
      if (id !== extId && schemaFor(key)?.extId !== id) return;
      buildLive();
      if (box.contains(document.activeElement)) stale = true;
      else build();
    },
    dispose() {
      off();
      live?.dispose();
      view?.();
      view = null;
      stale = false;
      toggle.remove();
    },
  };
}
