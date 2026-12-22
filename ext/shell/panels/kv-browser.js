/** kv-browser panel of the shell extension (moved from the shell's built-in panels). */
import van from 'vanjs-core';
import { copyText, openMenu, throttle } from '@studio/ui-kit';
import { createTable } from '@studio/table';
import { t } from '@studio/i18n';
import { createFilePicker, formatLink, recordForm } from '@studio/schema-form';
import { applyAtPath, isReadOnly, pathKey } from '@studio/schema-registry';
import { onSchemasChange, schemaFor, schemaT } from '@studio/schemas';
import { CORE_DOMAINS } from '@studio/keyexpr';
import { useStyle } from '../common.js';

export const icon = 'kv'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'system';

const { div, button, label, pre } = van.tags;

export function mount(el, ctx) {
  useStyle(ctx);
  const entries = new Map();
  let filter = ctx.state.get().filter ?? '';
  let changed = 0; // updates since the last render, to avoid animating a whole bulk rewrite
  let flashTimer = 0;
  let countText = null;

  const previewOf = (value) => {
    try {
      return JSON.stringify(value) ?? '';
    } catch {
      return '…';
    }
  };
  const prettyOf = (value) => {
    try {
      return JSON.stringify(value, null, 2) ?? String(value);
    } catch {
      return '…';
    }
  };

  // ── generated value forms: extension schemas, one detail row per key ──
  const details = new Map(); // key → { extId, el, form, json, mode, stale, rebuild }
  const pending = new Map(); // key → Map(pathKey → { segments, value })
  const timers = new Map(); // key → timeout

  /** A record's value with the edits its form has not written yet: what the form shows. */
  const withPending = (key, value) => [...(pending.get(key)?.values() ?? [])].reduce((v, e) => applyAtPath(v, e.segments, e.value), value);

  const flush = async (key) => {
    clearTimeout(timers.get(key));
    timers.delete(key);
    const edits = pending.get(key);
    if (!edits?.size) return;
    pending.delete(key);
    const merge = (base) => [...edits.values()].reduce((v, e) => applyAtPath(v, e.segments, e.value), base);
    const cur = ctx.kv.entry(key);
    if (!cur) {
      ctx.toast?.(t('kv.gone'), 'error');
      return;
    }
    const write = async (base) => {
      const next = merge(base);
      const res = await ctx.kv.put(key, next);
      const entry = entries.get(key);
      if (entry) {
        entry.value = next;
        entry.revision = res.revision;
      }
      return res;
    };
    try {
      await write(cur.value);
    } catch (err) {
      // Refused: the form shows the value as it is again.
      details.get(key)?.form.set(ctx.kv.entry(key)?.value);
      ctx.toast?.(err.message, 'error');
    }
  };

  const queueField = (key, segments, value) => {
    let edits = pending.get(key);
    if (!edits) pending.set(key, (edits = new Map()));
    edits.set(pathKey(segments), { segments, value });
    clearTimeout(timers.get(key));
    timers.set(key, setTimeout(() => flush(key), 220));
  };

  /** The ⌁ per-field menu: the strings other tools consume — the record's key and its "<key>#<path>" link. */
  const fieldMenu = (key, path) => {
    const btn = button({ type: 'button', class: 'sf-mini sc-btn sc-btn-xs', title: t('kv.refTitle') }, ctx.ui.iconEl('actions', { size: 11 }));
    btn.onclick = (e) => {
      const link = formatLink(key, path.map(String).join('.'));
      openMenu(
        e.currentTarget,
        [
          { icon: 'copy', label: t('kv.copyKey'), title: key, onClick: () => copyRef(key) },
          ...(link === key ? [] : [{ icon: 'copy', label: t('kv.copyLink'), title: link, onClick: () => copyRef(link) }]),
        ],
        { fromKeyboard: e.detail === 0 },
      );
    };
    return btn;
  };
  const copyRef = async (text) => {
    const ok = await copyText(text);
    ctx.toast?.(ok ? t('table.copied') : t('table.copyFailed'), ok ? 'ok' : 'error', 1500);
  };

  const formOf = (key, row) => {
    let d = details.get(key);
    if (!d) {
      const hit = schemaFor(key);
      if (!hit) return null;
      const body = div({ class: 'bi-kv-form' });
      const json = pre({ class: 'mono bi-kv-json' });
      const buildForm = ({ schema, root, extId }, value) =>
        recordForm(schema, withPending(key, value), {
          root,
          onChange: (segments, v) => queueField(key, segments, v),
          fieldActions: (_fieldKey, path) => fieldMenu(key, path),
          idPrefix: `kv-${ctx.instanceId}-${key.replace(/[^a-zA-Z0-9_-]+/g, '_')}`,
          t: schemaT(extId),
          filePicker: createFilePicker(ctx.files.in(extId), {
            uploadLabel: t('kv.upload'),
            groupLabel: t('kv.media'),
            onError: (err) => ctx.toast?.(err.message, 'error'),
          }),
          browseTitle: t('kv.pickFile'),
        });
      const formBtn = button({ type: 'button', class: 'bi-kv-mode', 'aria-pressed': 'true' }, t('kv.form'));
      const jsonBtn = button({ type: 'button', class: 'bi-kv-mode', 'aria-pressed': 'false' }, t('kv.json'));
      const el = div({ class: 'bi-kv-detail' }, div({ class: 'bi-kv-modes' }, formBtn, jsonBtn), body);
      const setMode = (mode) => {
        if (d.mode === mode) return;
        if (d.mode === 'form') flush(key);
        d.mode = mode;
        formBtn.setAttribute('aria-pressed', String(mode === 'form'));
        jsonBtn.setAttribute('aria-pressed', String(mode === 'json'));
        body.replaceChildren(mode === 'form' ? d.form.el : json);
      };
      formBtn.onclick = () => setMode('form');
      jsonBtn.onclick = () => setMode('json');
      /** The form against the current schema. Never under the operator's hands: with focus inside it waits. */
      const rebuild = () => {
        d.stale = body.contains(document.activeElement);
        if (d.stale) return;
        const next = schemaFor(key);
        if (!next) {
          details.delete(key);
          return table.refresh(); // no schema any more: plain JSON
        }
        d.form = buildForm(next, entries.get(key)?.value);
        if (d.mode === 'form') body.replaceChildren(d.form.el);
      };
      body.addEventListener('focusout', (e) => {
        if (!d.stale || body.contains(e.relatedTarget)) return;
        // Not inside the event: it also fires while the table takes the row out.
        queueMicrotask(() => d.stale && details.get(key) === d && rebuild());
      });
      d = { extId: hit.extId, el, form: buildForm(hit, row.value), json, mode: 'form', stale: false, rebuild };
      body.append(d.form.el);
      details.set(key, d);
    }
    d.form.set(withPending(key, row.value));
    d.json.textContent = prettyOf(row.value);
    return d.el;
  };

  const editOf = (row) => {
    const hit = schemaFor(row.key);
    if (hit && isReadOnly(hit.schema)) return null;
    const schema = hit?.schema ?? null;
    const isString = typeof row.value === 'string';
    const raw = isString ? row.value : (JSON.stringify(row.value) ?? 'null');
    const commit = async (next) => {
      let value = next;
      if (!schema && !isString) {
        try {
          value = JSON.parse(next);
        } catch {
          ctx.toast?.(t('kv.invalidJson'), 'error');
          return;
        }
      }
      try {
        await ctx.kv.put(row.key, value);
        ctx.toast?.(t('toast.kvSaved', { key: row.key }), 'ok', 1500);
      } catch (err) {
        ctx.toast?.(err.message, 'error');
      }
    };
    if (!schema) return { value: raw, placeholder: isString ? t('kv.value') : 'JSON', onCommit: commit };
    return {
      schema,
      root: hit.root ?? hit.schema,
      value: row.value,
      t: schemaT(hit.extId),
      filePicker: createFilePicker(ctx.files.in(hit.extId), {
        uploadLabel: t('kv.upload'),
        groupLabel: t('kv.media'),
        onError: (err) => ctx.toast?.(err.message, 'error'),
      }),
      browseTitle: t('kv.pickFile'),
      onCommit: commit,
    };
  };

  const table = createTable({
    className: 'bi-kv',
    label: ctx.t('panels.kv-browser'),
    rowKey: (r) => r.key,
    rowVersion: (r) => r.revision,
    rowClass: (r) => (r.flash ? 'flash' : ''),
    empty: t('kv.none'),
    sort: { column: 'key', dir: 1 },
    state: ctx.state,
    store: 'kvCols',
    columns: [
      {
        id: 'key',
        title: t('kv.key'),
        width: 'minmax(140px, 34%)',
        mono: true,
        sortable: true,
        value: (r) => r.key,
        cell: (r) => r.key,
        className: 'kv-key',
        version: (r) => r.key,
      },
      {
        id: 'revision',
        title: t('kv.revision'),
        width: '58px',
        mono: true,
        sortable: true,
        value: (r) => r.revision ?? 0,
        cell: (r) => `r${r.revision ?? '?'}`,
        className: 'kv-rev',
        version: (r) => r.revision,
      },
      {
        id: 'value',
        title: t('kv.value'),
        width: 'minmax(0, 1fr)',
        mono: true,
        sortable: true,
        value: (r) => previewOf(r.value),
        cell: (r) => previewOf(r.value),
        cellTitle: (r) => previewOf(r.value),
        className: 'kv-val',
        expandable: () => true,
        expand: (r) => formOf(r.key, r) ?? prettyOf(r.value),
        edit: editOf,
        version: (r) => r.revision,
      },
    ],
    actions: {
      width: '38px',
      title: '',
      version: (r) => r.key,
      cell: (r) => [
        {
          icon: 'trash',
          title: t('kv.delete'),
          danger: true,
          hold: true,
          onClick: async () => {
            try {
              await ctx.kv.delete(r.key);
            } catch (err) {
              ctx.toast?.(err.message, 'error');
            }
          },
        },
      ],
    },
  });

  const currentRows = () => [...entries].filter(([key]) => !filter || key.includes(filter)).map(([key, e]) => ({ key, ...e }));

  const clearFlash = () => {
    for (const entry of entries.values()) entry.flash = false;
  };

  const render = throttle(() => {
    const bulk = changed > 50; // a bulk rewrite should not animate hundreds of rows
    const flash = changed > 0 && !bulk;
    changed = 0;
    if (bulk) {
      if (flashTimer) {
        clearTimeout(flashTimer);
        flashTimer = 0;
      }
      clearFlash();
    }
    table.setRows(currentRows());
    countText?.set(t('kv.count', { n: table.count }));
    if (flash && !flashTimer) {
      flashTimer = setTimeout(() => {
        flashTimer = 0;
        clearFlash();
        render();
      }, 450);
    }
  }, 250);

  van.add(el, table.el);
  // Header: [key filter][N keys] [expand all][collapse all]
  ctx.header.addInput({
    value: filter,
    placeholder: t('kv.filter'),
    title: t('kv.label'),
    mono: true,
    onInput: (v) => {
      filter = v.trim();
      ctx.state.set({ filter });
      render();
    },
  });
  countText = ctx.header.addText('', { mono: true });
  ctx.header.addButton({ icon: 'expand', title: t('kv.expandAll'), onClick: () => table.expandAll() });
  ctx.header.addButton({ icon: 'collapse', title: t('kv.collapseAll'), onClick: () => table.collapseAll() });

  // Every state key, domain by domain: the core's, then each extension's as an `ext/<id>/<agent>` record appears.
  const onEntry = (key, value, meta) => {
    if (value === undefined) {
      entries.delete(key);
      details.delete(key);
      pending.delete(key);
      clearTimeout(timers.get(key));
      timers.delete(key);
    } else {
      entries.set(key, { value, revision: meta.revision, flash: !meta.initial });
      if (!meta.initial) changed++;
    }
    render();
  };
  const domains = new Map(); // domain → unwatch
  const follow = (domain) => {
    if (!domains.has(domain)) domains.set(domain, ctx.kv.watch(`${domain}/**`, onEntry));
  };
  for (const domain of CORE_DOMAINS) follow(domain);
  ctx.kv.watch('ext/*/*', (key, value) => {
    if (value !== undefined) follow(key.split('/')[1]);
  });
  const offSchemas = onSchemasChange((extId) => {
    for (const d of [...details.values()]) if (d.extId === extId) d.rebuild();
    table.refresh(); // an expanded plain value may have a schema now
  });
  ctx.addDisposer(() => {
    offSchemas();
    if (flashTimer) clearTimeout(flashTimer);
    for (const key of [...pending.keys()]) flush(key);
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  });
}
