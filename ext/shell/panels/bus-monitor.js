/** bus-monitor panel of the shell extension (moved from the shell's built-in panels). */
import van from 'vanjs-core';
import { throttle } from '@studio/ui-kit';
import { createTable } from '@studio/table';
import { t } from '@studio/i18n';
import { isInternal } from '@studio/bus';
import { copyText, pad, storeColumns, storedColumns, useStyle } from '../common.js';

export const icon = 'bus'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)

const { label } = van.tags;

export function mount(el, ctx) {
  useStyle(ctx);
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
    label: ctx.t('panels.bus-monitor'),
    rowKey: (r) => r.id,
    rowVersion: (r) => r.id, // each message is immutable and has a unique seq: only new rows rebuild cells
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
}
