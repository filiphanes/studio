/**
 * Built-in shell panels (VanJS). Same mount(container, ctx) contract as
 * extension panels. Reactive state where it pays off (picker, clock);
 * imperative, throttled table updates for high-rate views (bus log, KV).
 */
import van from 'vanjs-core';
import { cx, fmtNum, throttle, holdable, iconEl } from '@studio/ui-kit';
import { createTable } from '@studio/table';
import { t, catalogVersion, formatDate, localized } from '@studio/i18n';
import * as actions from '@studio/actions';
import { isInternal } from '@studio/bus';
import { outputDef } from '@studio/registry';
import { CSS as formCss, recordForm } from '@studio/schema-form';
import { applyAtPath, pathKey } from '@studio/schema-registry';
import { onSchemasChange, schemaFor, schemaT } from '@studio/schemas';
import { extensionInfo, extensionList, onExtensionsChange } from './extensions.js';
import { displaysPanel } from './display-panel.js';

const { div, span, button, input, iframe, label, kbd, pre } = van.tags;
const { 'sc-led': scLed } = van.tags;

/** Titles are locale keys `panel.<ext>.<id>` / `output.<ext>.<id>` in the extension catalog. */
const catalogText = (key, ns) => {
  if (!ns) return null;
  const v = t(key, null, ns);
  return v === key ? null : v;
};
const outputTitle = (o) => {
  const id = String(o.id ?? '').split('/')[1] ?? '';
  return catalogText(`output.${o.extension}.${id}`, o.extension) ?? localized(o, 'title') ?? o.id ?? '';
};

const pad = (n, w = 2) => String(n).padStart(w, '0');
const fmtDuration = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
};

const STATUS_CLASS = { running: 'ok', starting: 'info', restarting: 'warn', crashed: 'err', stopped: '', disabled: '', 'ui-only': 'info', remote: 'info', unreachable: 'err' };
export const statusInfo = (s) => [STATUS_CLASS[s] ?? '', s in STATUS_CLASS ? t(`status.${s}`) : String(s ?? '?').toUpperCase()];
const STATUS_RANK = { running: 0, starting: 1, restarting: 2, crashed: 3, stopped: 4, disabled: 5, 'ui-only': 6, remote: 7, unreachable: 8 };

/** Column choices survive panel remounts and are private to each layout tab (ctx.state). */
const storedColumns = (ctx, key, fallback = []) => {
  const v = ctx.state.get()[key];
  return Array.isArray(v) ? v : fallback;
};
const storeColumns = (ctx, key) => (hidden) => ctx.state.set({ [key]: hidden });

const copyText = async (text) => {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    /* plain-HTTP LAN or denied permission: fall back to a selection copy */
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.cssText = 'position:fixed;inset:0;opacity:0;pointer-events:none';
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
};

// ───────────────────────── Empty (panel picker) ─────────────────────────

const empty = {
  mount(el, ctx) {
    const rev = van.state(0);
    ctx.kv.watch('panel.>', throttle(() => rev.val++, 200));
    van.add(
      el,
      div(
        { class: 'bi-empty' },
        div({ class: 'bi-empty-head' }, div({ class: 'bi-empty-title' }, t('empty.title')), div({ class: 'bi-empty-sub' }, t('empty.sub'))),
        () =>
          div(
            { class: 'bi-empty-grid', 'data-rev': rev.val },
            ctx
              .listPanels()
              .filter((d) => d.id !== 'shell/empty')
              .map((d) =>
                button(
                  { class: 'bi-empty-item', title: d.description ?? '', onclick: () => ctx.replaceWith(d.id) },
                  span({ class: 'bi-empty-ico' }, iconEl(d.icon ?? 'panel', { size: 18 })),
                  span({ class: 'bi-empty-name' }, d.title),
                  span({ class: 'bi-empty-group' }, d.group ?? ''),
                ),
              ),
          ),
      ),
    );
  },
};

// ───────────────────────── Bus Monitor ─────────────────────────

const busMonitor = {
  mount(el, ctx) {
    const MAX = 250;
    let pending = []; // received since the last render (raw data; serialized lazily)
    let seq = 0;
    let pattern = ctx.state.get().pattern ?? '>';
    let paused = false;
    let count = 0;
    let off = null;
    let patternInput = null;

    // Binary payloads (meter frames, DMX universes) show as hex.
    const hex = (b, max) => {
      const shown = Array.from(b.subarray(0, max), (x) => x.toString(16).padStart(2, '0')).join(' ');
      return `‹${b.length} B${b.length ? `: ${shown}${b.length > max ? ' …' : ''}` : ''}›`;
    };
    const bytesAsText = (max) => (_k, v) => (v instanceof Uint8Array ? hex(v, max) : v);
    const previewText = (data) => {
      try {
        if (data instanceof Uint8Array) return hex(data, 24);
        return typeof data === 'string' ? data.replace(/\n/g, '\\n') : (JSON.stringify(data, bytesAsText(24)) ?? 'undefined');
      } catch {
        return String(data);
      }
    };
    const fullText = (data) => {
      try {
        if (data instanceof Uint8Array) return hex(data, 4096);
        return typeof data === 'string' ? data : (JSON.stringify(data, bytesAsText(4096), 2) ?? 'undefined');
      } catch {
        return String(data);
      }
    };

    const table = createTable({
      className: 'bi-mon',
      label: t('panel.busMonitor'),
      rowKey: (r) => r.id,
      limit: MAX,
      empty: t('mon.empty'),
      hidden: storedColumns(ctx, 'busCols'),
      onColumnsChange: storeColumns(ctx, 'busCols'),
      columns: [
        { id: 'time', title: t('mon.time'), width: '106px', mono: true, sortable: true, value: (r) => r.id, cell: (r) => r.ts, className: 'mon-time' },
        { id: 'subject', title: t('mon.subject'), width: 'minmax(90px, 28%)', mono: true, sortable: true, value: (r) => r.subject, cell: (r) => r.subject, className: 'mon-subject' },
        {
          id: 'data',
          title: t('mon.data'),
          width: 'minmax(0, 1fr)',
          mono: true,
          sortable: true,
          value: (r) => r.text,
          cell: (r) => r.text,
          className: 'mon-data',
          expandable: () => true,
          expand: (r) => fullText(r.data),
        },
      ],
      actions: {
        width: '64px',
        title: '',
        cell: (r) => [
          { icon: 'crosshair', title: t('mon.usePattern'), onClick: () => applyPattern(r.subject) },
          {
            icon: 'copy',
            title: t('table.copy'),
            onClick: async () => {
              const ok = await copyText(fullText(r.data));
              ctx.toast?.(ok ? t('table.copied') : t('table.copyFailed'), ok ? 'ok' : 'error', 1500);
            },
          },
        ],
      },
    });

    // Incremental: new messages are prepended in one batch; the table trims the oldest at `limit`.
    const render = throttle(() => {
      if (paused || !pending.length) return;
      const batch = pending.length > MAX ? pending.slice(-MAX) : pending;
      pending = [];
      table.addRows(
        batch.map((r) => ({ ...r, text: previewText(r.data) })),
        { at: 'start' },
      );
    }, 120);

    const subscribe = () => {
      off?.();
      try {
        // NATS's own traffic also matches wildcards (see isInternal); it is listed only for a pattern starting with "$".
        const hideInternal = !pattern.startsWith('$');
        off = ctx.bus.subscribe(pattern, (data, subject) => {
          if (hideInternal && isInternal(subject, data)) return;
          count++;
          if (paused) return;
          const d = new Date();
          pending.push({ id: ++seq, ts: `${d.toTimeString().slice(0, 8)}.${pad(d.getMilliseconds(), 3)}`, subject, data });
          if (pending.length > MAX * 4) pending = pending.slice(-MAX);
          render();
        });
      } catch (err) {
        ctx.toast?.(t('mon.invalid', { error: err.message }), 'error');
      }
    };

    van.add(el, table.el);
    // Header: [subject pattern][msg/s] [❚❚][⌫]
    const applyPattern = (v) => {
      const next = String(v).trim() || '>';
      if (next === pattern) return;
      pattern = next;
      ctx.state.set({ pattern });
      pending = [];
      table.clear();
      if (patternInput && patternInput.value !== next) patternInput.value = next;
      subscribe();
    };
    patternInput = ctx.header.addInput({ value: pattern, placeholder: '>', title: t('mon.patternTitle'), mono: true, onSubmit: applyPattern });
    patternInput.el.addEventListener('change', () => applyPattern(patternInput.value)); // also on blur
    const rateText = ctx.header.addText(t('mon.rate', { n: 0 }), { mono: true });
    subscribe();
    const timer = setInterval(() => {
      rateText.set(t('mon.rate', { n: count }));
      count = 0;
    }, 1000);

    const pauseBtn = ctx.header.addButton({
      icon: 'pause',
      title: t('mon.pause'),
      onClick: () => {
        paused = !paused;
        pauseBtn.setActive(paused);
        render();
      },
    });
    ctx.header.addButton({
      icon: 'trash',
      title: t('mon.clear'),
      onClick: () => {
        pending = [];
        table.clear();
      },
    });
    return () => clearInterval(timer);
  },
};

// ───────────────────────── KV Browser ─────────────────────────

const kvBrowser = {
  mount(el, ctx) {
    ctx.presenter.injectCss('schema-form', formCss); // the generated value forms use the shared sf-* styles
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
    const details = new Map(); // key → { el, body, form, pre, mode }
    const pending = new Map(); // key → Map(pathKey → { segments, value })
    const timers = new Map(); // key → timeout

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
      const write = async (base, revision) => {
        const next = merge(base);
        const res = await ctx.kv.put(key, next, { expect: revision });
        const entry = entries.get(key);
        if (entry) {
          entry.value = next;
          entry.revision = res.revision;
        }
        return res;
      };
      try {
        await write(cur.value, cur.revision);
      } catch {
        // One merge retry against the freshest cache (the watch usually has the competing write already).
        const fresh = ctx.kv.entry(key);
        if (fresh && fresh.revision !== cur.revision) {
          try {
            await write(fresh.value, fresh.revision);
            return;
          } catch {
            /* fall through to the conflict hint */
          }
        }
        const latest = ctx.kv.entry(key);
        details.get(key)?.form.set(latest?.value);
        ctx.toast?.(t('kv.conflict'), 'error');
      }
    };

    const queueField = (key, segments, value) => {
      let edits = pending.get(key);
      if (!edits) pending.set(key, (edits = new Map()));
      edits.set(pathKey(segments), { segments, value });
      clearTimeout(timers.get(key));
      timers.set(key, setTimeout(() => flush(key), 220));
    };

    const formOf = (key, row) => {
      const hit = schemaFor(key);
      if (!hit) return null;
      let d = details.get(key);
      if (!d) {
        const body = div({ class: 'bi-kv-form' });
        const json = pre({ class: 'mono bi-kv-json' });
        const form = recordForm(hit.schema, row.value, {
          onChange: (segments, value) => queueField(key, segments, value),
          idPrefix: `kv-${ctx.instanceId}-${key.replace(/[^a-zA-Z0-9_-]+/g, '_')}`,
          t: schemaT(hit.extId),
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
          body.replaceChildren(mode === 'form' ? form.el : json);
        };
        formBtn.onclick = () => setMode('form');
        jsonBtn.onclick = () => setMode('json');
        d = { el, body, form, json, mode: 'form', setMode };
        body.append(form.el);
        details.set(key, d);
      }
      d.form.set(row.value);
      d.json.textContent = prettyOf(row.value);
      return d.el;
    };

    const editOf = (row) => {
      const isString = typeof row.value === 'string';
      const raw = isString ? row.value : (JSON.stringify(row.value) ?? 'null');
      return {
        value: raw,
        placeholder: isString ? t('kv.value') : 'JSON',
        onCommit: async (text) => {
          let next;
          if (isString) next = text;
          else {
            try {
              next = JSON.parse(text);
            } catch {
              ctx.toast?.(t('kv.invalidJson'), 'error');
              return;
            }
          }
          try {
            await ctx.kv.put(row.key, next, { expect: row.revision });
            ctx.toast?.(t('toast.kvSaved', { key: row.key }), 'ok', 1500);
          } catch (err) {
            ctx.toast?.(err.message, 'error');
          }
        },
      };
    };

    const table = createTable({
      className: 'bi-kv',
      label: t('panel.kvBrowser'),
      rowKey: (r) => r.key,
      rowVersion: (r) => r.revision,
      rowClass: (r) => (r.flash ? 'flash' : ''),
      empty: t('kv.none'),
      sort: { column: 'key', dir: 1 },
      hidden: storedColumns(ctx, 'kvCols'),
      onColumnsChange: storeColumns(ctx, 'kvCols'),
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

    ctx.kv.watch('>', (key, value, meta) => {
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
    });
    const offSchemas = onSchemasChange(() => {
      details.clear();
      table.refresh();
    });
    ctx.addDisposer(() => {
      offSchemas();
      if (flashTimer) clearTimeout(flashTimer);
      for (const key of [...pending.keys()]) flush(key);
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    });
  },
};

// ───────────────────────── System Health ─────────────────────────

const health = {
  mount(el, ctx) {
    const extTable = createTable({
      label: t('health.extensions'),
      fill: false,
      rowKey: (x) => x.id,
      rowVersion: (x) => JSON.stringify(x),
      empty: t('ext.none'),
      sort: { column: 'name', dir: 1 },
      hidden: storedColumns(ctx, 'healthExtCols'),
      onColumnsChange: storeColumns(ctx, 'healthExtCols'),
      columns: [
        {
          id: 'status',
          title: t('health.status'),
          width: '96px',
          sortable: true,
          sortValue: (x) => STATUS_RANK[x.status] ?? 99,
          value: (x) => x.status,
          cell: (x) => {
            const [cls, lbl] = statusInfo(x.status);
            const pulse = x.status === 'restarting' || x.status === 'starting';
            return div({ class: 'hx-status' }, scLed({ state: cls || 'off', ...(pulse ? { pulse: '' } : {}) }), span({ class: `badge ${cls}` }, lbl));
          },
        },
        { id: 'name', title: t('health.name'), width: 'minmax(120px, 1fr)', sortable: true, value: (x) => localized(x, 'name'), cell: (x) => span({ class: 'hx-name' }, localized(x, 'name')) },
        {
          id: 'meta',
          title: t('health.meta'),
          width: '150px',
          mono: true,
          cell: (x) => span({ class: 'hx-meta' }, `${x.pid ? `pid ${x.pid}` : '—'}${x.restarts ? ` · ↻${x.restarts}` : ''}`),
        },
      ],
    });

    const svcTable = createTable({
      label: t('health.services'),
      fill: false,
      rowKey: (e) => `${e.service}|${e.subject}`,
      rowVersion: (e) => JSON.stringify(e),
      empty: t('health.svcNone'),
      sort: { column: 'service', dir: 1 },
      hidden: storedColumns(ctx, 'healthSvcCols'),
      onColumnsChange: storeColumns(ctx, 'healthSvcCols'),
      columns: [
        {
          id: 'status',
          title: t('health.status'),
          width: '72px',
          cell: (e) => div({ class: 'hx-status' }, scLed({ state: e.num_errors ? 'warn' : 'ok' })),
        },
        { id: 'service', title: t('health.service'), width: 'minmax(90px, 0.8fr)', mono: true, sortable: true, value: (e) => e.service, cell: (e) => e.service },
        {
          id: 'endpoint',
          title: t('health.endpoint'),
          width: 'minmax(140px, 1.4fr)',
          mono: true,
          sortable: true,
          value: (e) => e.subject,
          cell: (e) => e.subject,
          expandable: (e) => !!e.last_error,
          expand: (e) => e.last_error || null,
        },
        { id: 'requests', title: t('health.requests'), width: '62px', align: 'right', mono: true, sortable: true, value: (e) => e.num_requests ?? 0, cell: (e) => String(e.num_requests ?? 0) },
        {
          id: 'errors',
          title: t('health.errors'),
          width: '60px',
          align: 'right',
          mono: true,
          sortable: true,
          value: (e) => e.num_errors ?? 0,
          cell: (e) => span({ class: e.num_errors ? 'hx-err' : '' }, String(e.num_errors ?? 0)),
        },
        {
          id: 'avg',
          title: t('health.avg'),
          width: '110px',
          align: 'right',
          mono: true,
          sortable: true,
          value: (e) => e.average_processing_time ?? 0,
          cell: (e) => fmtNum((e.average_processing_time ?? 0) / 1e6, 1),
        },
      ],
    });

    van.add(
      el,
      div(
        { class: 'bi-health' },
        div({ class: 'bi-section' }, t('health.extensions')),
        extTable.el,
        button({ class: 'btn sm bi-health-manage', onclick: () => ctx.shell?.openExtensionManager() }, t('health.manage')),
        div({ class: 'bi-section' }, t('health.services')),
        svcTable.el,
      ),
    );

    // Every NATS service in the studio answers $SRV.STATS (the hub, extensions, pages that serve something).
    let svcJson = '';
    const pollServices = async () => {
      try {
        const all = await ctx.bus.services();
        const next = all
          .flatMap((s) => (s.endpoints ?? []).map((e) => ({ ...e, service: s.name })))
          .sort((a, b) => a.service.localeCompare(b.service) || a.name.localeCompare(b.name));
        const json = JSON.stringify(next);
        if (json !== svcJson) {
          svcJson = json;
          svcTable.setRows(next); // redraw only when the stats actually changed
        }
      } catch {
        /* offline: keep the last list */
      }
    };
    pollServices();
    const svcTimer = setInterval(pollServices, 3000);
    ctx.addDisposer(() => clearInterval(svcTimer));

    extTable.setRows(extensionList());
    const offExts = onExtensionsChange(() => extTable.setRows(extensionList()));
    ctx.addDisposer(offExts);
  },
};

// ───────────────────────── Clock / On-Air timer ─────────────────────────

const clock = {
  mount(el, ctx) {
    const FPS = 25;
    const timer = van.state({ running: false, startedAt: 0, accumulated: 0 });
    const dateText = () => formatDate(ctx.bus.now(), { weekday: 'long', year: 'numeric', month: 'short', day: 'numeric' });
    const date = van.state(dateText());
    const tc = div({ class: 'tc mono' });
    const timerEl = div({ class: 'tc-timer mono' });
    const elapsed = () => timer.val.accumulated + (timer.val.running ? ctx.bus.now() - timer.val.startedAt : 0);

    van.add(
      el,
      div(
        { class: () => cx('bi-clock', timer.val.running && 'running') },
        div({ class: 'tc-label' }, t('clock.tod', { fps: FPS })),
        tc,
        div({ class: 'tc-date' }, date),
        div({ class: 'tc-row' }, div({ class: 'tc-tblock' }, div({ class: 'tc-label' }, t('clock.timer')), timerEl)),
      ),
    );

    let raf = 0;
    let lastKey = -1;
    // A clock behind an inactive tab (or otherwise off screen) skips its 25 fps DOM writes.
    let visible = true;
    const io = new IntersectionObserver(([entry]) => (visible = entry?.isIntersecting ?? true), { threshold: 0 });
    io.observe(el);
    const tick = () => {
      raf = requestAnimationFrame(tick);
      if (!visible) return;
      const now = new Date(ctx.bus.now());
      const frame = Math.floor((now.getMilliseconds() / 1000) * FPS);
      const key = now.getSeconds() * FPS + frame;
      if (key === lastKey) return;
      lastKey = key;
      tc.textContent = `${now.toTimeString().slice(0, 8)}:${pad(frame)}`;
      const elapsedText = fmtDuration(elapsed());
      if (timerEl.textContent !== elapsedText) timerEl.textContent = elapsedText;
      if (key === 0) date.val = dateText();
    };
    tick();

    const putTimer = (t) => ctx.kv.put('timer.onair', t).catch((err) => ctx.toast?.(err.message, 'error'));
    const startBtn = ctx.header.addButton({
      icon: 'play',
      label: t('clock.start'),
      title: t('clock.startTitle'),
      onClick: () =>
        timer.val.running
          ? putTimer({ running: false, startedAt: 0, accumulated: elapsed() })
          : putTimer({ running: true, startedAt: ctx.bus.now(), accumulated: timer.val.accumulated }),
    });
    ctx.header.addButton({ icon: 'reset', title: t('clock.reset'), hold: true, onClick: () => putTimer({ running: false, startedAt: 0, accumulated: 0 }) });
    const setTimer = (v) => {
      timer.val = v ?? { running: false, startedAt: 0, accumulated: 0 };
      startBtn.setActive(timer.val.running);
      startBtn.setLabel(t(timer.val.running ? 'clock.stop' : 'clock.start'));
    };
    ctx.kv.watch('timer.onair', (_k, v) => setTimer(v));
    return () => {
      cancelAnimationFrame(raf);
      io.disconnect();
    };
  },
};

// ───────────────────────── Extensions ─────────────────────────

function fmtAgo(ts) {
  if (!ts) return '—';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m`;
}

const extensions = {
  mount(el, ctx) {
    const outMap = new Map();
    let outputs = [];
    // Extension control is a NATS service of the hub (hub.ext.*), so any NATS client can do the same.
    const act = (msg, op, data) =>
      ctx.bus.request(`hub.ext.${op}`, data ?? null, { timeout: 10_000 }).then(
        () => ctx.toast?.(msg, 'ok', 2500),
        (err) => ctx.toast?.(err.message, 'error'),
      );

    const actBtn = (label, title, onClick, { danger = false, disabled = false, hold = false } = {}) => {
      const btn = button({ type: 'button', class: cx('btn xs', danger && 'danger'), title, 'aria-label': title, disabled }, label);
      if (hold) holdable(btn, { onConfirm: onClick });
      else btn.addEventListener('click', onClick);
      return btn;
    };

    // An extension's panels are its panel.<ext>.<id> registry records (panels/<id>.js files or manifest entries).
    const panelIds = new Map(); // extension id → Set(panel id)
    const panelsOf = (x) => [...(panelIds.get(x.id) ?? [])];
    const panelNames = (x) => panelsOf(x).map((id) => catalogText(`panel.${x.id}.${id}`, x.id) ?? id).join(', ');

    const table = createTable({
      className: 'bi-ext-table',
      label: t('panel.extensions'),
      rowKey: (x) => x.id,
      rowClass: (x) => `st-${x.status}`,
      empty: t('ext.none'),
      hidden: storedColumns(ctx, 'extCols'),
      onColumnsChange: storeColumns(ctx, 'extCols'),
      columns: [
        {
          id: 'status',
          title: t('ext.status'),
          width: '98px',
          sortable: true,
          sortValue: (x) => STATUS_RANK[x.status] ?? 99,
          value: (x) => x.status,
          cell: (x) => {
            const [cls, lbl] = statusInfo(x.status);
            const pulse = x.status === 'restarting' || x.status === 'starting';
            return div({ class: 'hx-status' }, scLed({ state: cls || 'off', ...(pulse ? { pulse: '' } : {}) }), span({ class: `badge ${cls}` }, lbl));
          },
          expandable: (x) => !!x.lastError,
          expand: (x) => x.lastError || null,
          version: (x) => `${x.status}|${x.pid}|${x.lastError ?? ''}`,
        },
        {
          id: 'name',
          title: t('ext.name'),
          width: 'minmax(170px, 1.3fr)',
          multiline: true,
          sortable: true,
          value: (x) => localized(x, 'name'),
          cell: (x) =>
            div(
              {},
              div({ class: 'ext-title' }, span({}, localized(x, 'name')), span({ class: 'ext-ver mono' }, `v${x.version}`), span({ class: 'ext-id mono' }, x.id)),
              localized(x, 'description') ? div({ class: 'ext-desc' }, localized(x, 'description')) : null,
            ),
          version: (x) => `${localized(x, 'name')}|${localized(x, 'description')}|${x.version}|${x.id}`,
        },
        {
          id: 'meta',
          title: t('ext.meta'),
          width: 'minmax(150px, 1fr)',
          mono: true,
          multiline: true,
          cell: (x) =>
            div(
              { class: 'ext-meta' },
              div(
                {},
                x.hasBackend
                  ? t('ext.backendMeta', {
                      pid: x.pid ? `pid ${x.pid}` : '—',
                      uptime: x.status === 'running' ? fmtAgo(x.startedAt) : '—',
                      restarts: x.restarts,
                    })
                  : t('ext.uiOnly'),
              ),
              panelsOf(x).length ? div({}, t('ext.panels', { list: panelNames(x) })) : null,
            ),
          version: (x) => `${x.pid}|${x.restarts}|${x.hasBackend}|${panelNames(x)}|${x.status === 'running' ? Math.floor(Date.now() / 1000) : 0}`,
        },
        {
          id: 'outputs',
          title: t('ext.outputsCol'),
          width: 'minmax(100px, 0.8fr)',
          cell: (x) => {
            const outs = outputs.filter((o) => o.extension === x.id);
            return outs.length
              ? div({ class: 'ext-outs' }, outs.map((o) => button({ class: 'chip', title: o.url, onclick: () => ctx.shell?.openUrl(o.url) }, `↗ ${outputTitle(o)}`)))
              : '';
          },
          version: (x) => outputs.filter((o) => o.extension === x.id).map((o) => `${o.url}|${outputTitle(o)}`).join(','),
        },
        {
          id: 'actions',
          title: t('ext.actions'),
          width: '240px',
          hideable: false,
          version: (x) => `${x.status}|${x.enabled}|${x.hasBackend}|${x.pid}|${localized(x, 'name')}`,
          cell: (x) => {
            const name = localized(x, 'name');
            return div(
              { class: 'sc-row-actions' },
              actBtn(t('ext.reload'), t('ext.reloadTitle'), () => act(t('toast.reloaded', { name }), 'reload', x.id)),
              x.hasBackend && x.enabled ? actBtn(t('ext.restart'), t('ext.restart'), () => act(t('toast.restarted', { name }), 'restart', x.id)) : null,
              x.hasBackend && x.enabled
                ? actBtn(t('ext.kill'), t('ext.killTitle'), () => act(t('toast.killed', { name }), 'kill', x.id), { danger: true, disabled: !x.pid, hold: true })
                : null,
              label(
                { class: 'switch', title: t(x.enabled ? 'ext.disable' : 'ext.enable') },
                input({ type: 'checkbox', checked: x.enabled, onchange: (e) => act(t(e.target.checked ? 'toast.enabled' : 'toast.disabled', { name }), 'toggle', { id: x.id, enabled: e.target.checked }) }),
                span({ class: 'switch-track' }),
              ),
            );
          },
        },
      ],
    });

    van.add(el, div({ class: 'bi-ext' }, table.el));

    const summaryText = ctx.header.addText('');
    ctx.header.addSpacer();
    ctx.header.addButton({ icon: 'refresh', label: t('ext.rescanShort'), title: t('ext.rescanTitle'), onClick: () => act(t('toast.rescanned'), 'reload', null) });
    const updateSummary = () => {
      const list = extensionList();
      const crashed = list.filter((x) => x.status === 'crashed').length;
      summaryText.set(t('ext.summary', { n: list.length }) + (crashed ? ` · ${t('ext.crashedCount', { n: crashed })}` : ''));
    };

    const refreshOutputs = () => {
      outputs = [...outMap].map(([id, r]) => outputDef(r, id, extensionInfo(id.split('/')[0])));
      refresh();
    };
    const refresh = () => table.setRows(extensionList());

    updateSummary();
    refresh();
    const offExts = onExtensionsChange(() => {
      refresh();
      updateSummary();
    });
    ctx.addDisposer(offExts);
    ctx.kv.watch('output.>', (key, value) => {
      const [extId, outputId] = key.slice('output.'.length).split('.');
      const id = `${extId}/${outputId}`;
      value === undefined ? outMap.delete(id) : outMap.set(id, value);
      refreshOutputs();
    });
    ctx.kv.watch('panel.>', (key, value) => {
      const [extId, panelId] = key.slice('panel.'.length).split('.');
      const set = panelIds.get(extId) ?? new Set();
      value === undefined ? set.delete(panelId) : set.add(panelId);
      panelIds.set(extId, set);
      refresh();
    });
    const timer = setInterval(refresh, 1000);
    return () => clearInterval(timer);
  },
};

// ───────────────────────── Web (iframe) ─────────────────────────

/** "studio.local:8080/x" → "http://studio.local:8080/x"; "/ext/…" stays same-origin. */
export function normalizeUrl(raw) {
  const v = String(raw ?? '').trim();
  if (!v) return '';
  // "host:port/…" is not a scheme: only scheme://… and a few schemes without slashes count.
  if (v.startsWith('/') || /^[a-z][a-z0-9+.-]*:\/\//i.test(v) || /^(about|data|blob|mailto):/i.test(v)) return v;
  return `http://${v}`;
}

const web = {
  mount(el, ctx) {
    const st = ctx.state.get();
    let url = st.url ?? '';
    let aspect = st.aspect ?? false;
    const outputRecords = new Map();
    const outputDefs = () => [...outputRecords].map(([id, r]) => outputDef(r, id, extensionInfo(id.split('/')[0])));
    const frame = iframe({ class: 'web-frame', allow: 'autoplay; fullscreen; clipboard-read; clipboard-write', referrerpolicy: 'no-referrer-when-downgrade' });
    const empty = div({ class: 'web-empty' });
    const stage = div({ class: cx('web-stage', aspect && 'aspect') }, frame, empty);
    van.add(el, div({ class: 'web' }, stage));

    const outputItems = () => {
      const groups = new Map();
      for (const o of outputDefs()) {
        const g = localized(o, 'extensionName') ?? o.extension;
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g).push(o);
      }
      return [...groups].flatMap(([g, os]) => [{ group: g }, ...os.map((o) => ({ icon: 'displays', label: outputTitle(o), title: o.url, active: o.url === url, onClick: () => go(o.url) }))]);
    };

    const renderEmpty = () => {
      empty.hidden = !!url;
      frame.hidden = !url;
      empty.replaceChildren(
        div({ class: 'web-empty-title' }, t('web.emptyTitle')),
        div({ class: 'web-empty-sub' }, t('web.emptySub')),
        div({ class: 'web-empty-list' }, [...outputDefs()].map((o) => button({ class: 'chip', title: o.url, onclick: () => go(o.url) }, `▣ ${outputTitle(o)}`))),
      );
    };

    const go = (raw) => {
      url = normalizeUrl(raw);
      ctx.state.set({ url });
      address.value = url;
      if (url) frame.src = url;
      else frame.removeAttribute('src');
      const out = outputDefs().find((o) => o.url === url);
      ctx.setTitle(out ? outputTitle(out) : url ? url.replace(/^https?:\/\//, '').split(/[/?#]/)[0] || url : t('panel.web'));
      renderEmpty();
    };

    ctx.header.addMenu({ icon: 'star', label: t('web.outputs'), title: t('web.outputsTitle'), items: outputItems });
    const address = ctx.header.addInput({ value: url, placeholder: t('web.placeholder'), title: t('web.address'), mono: true, onSubmit: (v) => go(v) });
    ctx.header.addButton({ icon: 'refresh', title: t('web.reload'), onClick: () => url && (frame.src = url) });
    ctx.header.addToggle({
      icon: '16:9',
      title: t('web.aspect'),
      value: aspect,
      onChange: (v) => {
        aspect = v;
        ctx.state.set({ aspect });
        stage.classList.toggle('aspect', v);
      },
    });
    ctx.header.addButton({ icon: 'external', title: t('web.open'), onClick: () => url && window.open(new URL(url, location.href).href, '_blank', 'noopener') });

    ctx.kv.watch('output.>', (key, value) => {
      const [extId, outputId] = key.slice('output.'.length).split('.');
      const id = `${extId}/${outputId}`;
      value === undefined ? outputRecords.delete(id) : outputRecords.set(id, value);
      if (!url) renderEmpty();
    });
    go(url);
  },
};

// ───────────────────────── Actions ─────────────────────────

const actionsPanel = {
  mount(el, ctx) {
    let filter = '';
    let capture = null; // action id whose shortcut is being recorded
    const panelTitle = (id) => ctx.listPanels?.().find((p) => p.id === id)?.title ?? id;
    // Action strings are locale keys `action.<ext>.<id>[.description]` in the extension catalog.
    const catalog = (key, ns) => {
      if (!ns) return null;
      const v = t(key, null, ns);
      return v === key ? null : v;
    };
    const titleOf = (a) =>
      catalog(`action.${a.id}`, a.extension) ??
      (a.titleKey ? t(a.titleKey, { ...a.titleParams, ...(a.openPanel ? { panel: panelTitle(a.openPanel) } : {}) }) : localized(a, 'title') ?? a.id);
    const descOf = (a) => catalog(`action.${a.id}.description`, a.extension) ?? localized(a, 'description') ?? '';
    const groupOf = (a) => (a.group === 'Shell' ? t('group.shell') : a.group === 'Panels' ? t('group.panels') : (localized(a, 'extensionName') ?? a.group ?? '—'));
    const groupRank = (g) => {
      const first = [t('group.shell'), t('group.panels')];
      return first.includes(g) ? first.indexOf(g) : first.length;
    };

    const startCapture = (id) => {
      capture = id;
      actions.state.capturing = true;
      refreshTable();
    };
    const stopCapture = () => {
      capture = null;
      actions.state.capturing = false;
      refreshTable();
    };
    const onCaptureKey = (e) => {
      if (!capture) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') return stopCapture();
      const combo = actions.comboFromEvent(e);
      if (!combo) return; // a lone modifier: keep waiting
      actions.setKeys(capture, [...actions.keysFor(capture), combo]);
      stopCapture();
    };
    window.addEventListener('keydown', onCaptureKey, true);

    const keyChips = (a) =>
      div(
        { class: 'sc-keys' },
        a.keys.map((k) => {
          const clash = actions.conflicts(a.id, k);
          return span(
            { class: cx('sc-key', clash.length && 'clash'), title: clash.length ? t('sc.conflict', { list: clash.map(titleOf).join(', ') }) : '' },
            kbd(actions.format(k)),
            button({ class: 'sc-x', 'aria-label': t('sc.removeKey', { key: actions.format(k) }), onclick: () => actions.setKeys(a.id, a.keys.filter((x) => x !== k)) }, iconEl('close', { size: 11 })),
          );
        }),
        a.capturing ? span({ class: 'sc-key recording' }, t('sc.press')) : button({ class: 'sc-add', title: t('sc.addKey'), 'aria-label': t('sc.addKey'), onclick: () => startCapture(a.id) }, '+'),
        a.overridden ? button({ class: 'sc-reset', title: t('sc.resetTitle'), onclick: () => actions.setKeys(a.id, null) }, iconEl('reset', { size: 12 })) : null,
      );

    const table = createTable({
      className: 'bi-sc-table',
      label: t('panel.actions'),
      rowKey: (a) => a.id,
      group: (a) => a.group,
      rowClass: (a) => (a.active ? '' : 'tr-inactive'),
      empty: t('sc.none'),
      sort: { column: 'title', dir: 1 },
      hidden: storedColumns(ctx, 'actionCols', ['id']),
      onColumnsChange: storeColumns(ctx, 'actionCols'),
      columns: [
        {
          id: 'run',
          title: '',
          width: '44px',
          hideable: false,
          cell: (a) =>
            button(
              { class: 'sc-run', title: a.active ? t('sc.runTitle') : t('sc.notRunnable'), 'aria-label': `${t('sc.run')}: ${a.title}`, disabled: !a.active, onclick: () => actions.run(a.id) },
              iconEl('play', { size: 11 }),
            ),
        },
        {
          id: 'title',
          title: t('sc.action'),
          width: 'minmax(160px, 1.4fr)',
          sortable: true,
          value: (a) => a.title,
          cell: (a) =>
            div(
              {},
              div({ class: 'sc-title' }, a.title),
              a.description ? div({ class: 'sc-desc' }, a.description) : null,
              a.active ? null : div({ class: 'sc-idle' }, t('sc.inactive')),
            ),
          expandable: (a) => !!a.description,
          expand: (a) => (a.description ? div({ class: 'sc-action-detail' }, a.description) : null),
          version: (a) => `${a.title}|${a.description}|${a.active}`,
        },
        {
          id: 'scope',
          title: t('sc.scope'),
          width: '72px',
          sortable: true,
          value: (a) => a.scope,
          cell: (a) => span({ class: `badge ${a.scope === 'global' ? 'info' : ''} sc-scope`, title: t(`sc.scope.${a.scope}Title`) }, t(`sc.scope.${a.scope}`)),
        },
        {
          id: 'keys',
          title: t('sc.keys'),
          width: 'minmax(140px, 1.3fr)',
          cell: keyChips,
          version: (a) => `${a.keys.join('|')}|${a.capturing}|${a.overridden}`,
        },
        {
          id: 'id',
          title: t('sc.id'),
          width: 'minmax(120px, 0.8fr)',
          mono: true,
          sortable: true,
          value: (a) => a.id,
          cell: (a) => a.id,
          className: 'sc-id',
        },
      ],
    });

    const currentRows = () => {
      const q = filter.toLowerCase();
      const rows = [];
      for (const a of actions.list()) {
        const title = titleOf(a);
        const description = descOf(a);
        if (q && !`${title} ${a.id} ${a.keys.join(' ')}`.toLowerCase().includes(q)) continue;
        rows.push({ ...a, title, description, group: groupOf(a), overridden: actions.isOverridden(a.id), capturing: capture === a.id });
      }
      return rows.sort((a, b) => groupRank(a.group) - groupRank(b.group) || a.group.localeCompare(b.group) || a.title.localeCompare(b.title, undefined, { numeric: true }));
    };
    const refreshTable = () => table.setRows(currentRows());

    van.add(el, div({ class: 'bi-sc' }, table.el));

    ctx.header.addInput({ placeholder: t('sc.search'), type: 'search', title: t('sc.search'), onInput: (v) => ((filter = v), refreshTable()) });
    ctx.header.addSpacer();
    ctx.header.addButton({ icon: 'reset', label: t('sc.resetAll'), title: t('sc.resetAllTitle'), onClick: () => confirm(t('sc.resetAllConfirm')) && actions.resetAll() });
    const off = actions.onChange(() => refreshTable());
    refreshTable();
    let catalogRev = catalogVersion.val;
    const catalogTimer = setInterval(() => {
      const rev = catalogVersion.val;
      if (rev === catalogRev) return;
      catalogRev = rev;
      refreshTable(); // action titles/descriptions come from lazily loaded extension catalogs
    }, 500);
    return () => {
      clearInterval(catalogTimer);
      off();
      stopCapture();
      window.removeEventListener('keydown', onCaptureKey, true);
    };
  },
};

// Titles and descriptions come from the shell catalog: `${titleKey}` and `${titleKey}.desc`.
export const builtinPanels = [
  { id: 'shell/empty', titleKey: 'panel.empty', icon: 'empty', module: empty },
  { id: 'shell/clock', titleKey: 'panel.clock', icon: 'clock', module: clock },
  { id: 'shell/bus-monitor', titleKey: 'panel.busMonitor', icon: 'bus', module: busMonitor },
  { id: 'shell/kv-browser', titleKey: 'panel.kvBrowser', icon: 'kv', module: kvBrowser },
  { id: 'shell/health', titleKey: 'panel.health', icon: 'health', module: health },
  { id: 'shell/extensions', titleKey: 'panel.extensions', icon: 'extensions', module: extensions },
  { id: 'shell/displays', titleKey: 'panel.displays', icon: 'displays', module: displaysPanel },
  { id: 'shell/web', titleKey: 'panel.web', icon: 'web', module: web },
  { id: 'shell/actions', titleKey: 'panel.actions', icon: 'actions', module: actionsPanel },
];
