/**
 * Recorder panel: one live take of KV changes.
 *
 * The table is a window on the backend's service endpoint `recorder/@events`, polled incrementally by `seq`
 * (the recorder is one owner and the event log never touches KV). The header is the transport: record/stop,
 * play/stop, filter, follow, save and a held clear. The Patterns toggle opens the watched-key list: inline
 * rename, add and remove, written straight to `recorder/patterns`. The Journal toggle is the switch of the always-on
 * journal (`recorder/journal`), which records to disk whatever the take does.
 */
import { h, inlineEdit } from '@studio/ui-kit';
import { createTable } from '@studio/table';
import { isValidKey } from '@studio/keyexpr';
import { CSS } from '../style.js';

export const icon = 'record'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';

const LIMIT = 5000; // rows kept in the table and in the panel's local mirror
const POLL_ACTIVE = 500;
const POLL_IDLE = 1500;
const MAX_PREVIEW_CHARS = 512; // cap inline cell DOM text length; full payload still opens in expand()

/**
 * Fast zero-pad formatter avoiding repeated String().padStart() allocations per cell.
 */
function stamp(ms) {
  const total = ms > 0 ? Math.floor(ms) : 0;
  const msPart = total % 1000;
  const totalSec = (total - msPart) / 1000;
  const s = totalSec % 60;
  const m = (totalSec - s) / 60;

  const mStr = m < 10 ? '0' + m : '' + m;
  const sStr = s < 10 ? '0' + s : '' + s;
  const msStr = msPart < 10 ? '00' + msPart : msPart < 100 ? '0' + msPart : '' + msPart;
  return `${mStr}:${sStr}.${msStr}`;
}

function pretty(value) {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return '…';
  }
}

export function mount(el, ctx) {
  ctx.ui.injectCss('recorder-panel', CSS);
  const t = (key, params) => ctx.t(key, params);
  const deletedLabel = t('recorder.deleted');
  const filterByKeyTitle = t('recorder.filterByKey');

  let epoch = null;
  let lastSeq = 0;

  // Fixed-size circular buffer so 500ms polls at capacity never copy/shift 5,000 items
  const ring = new Array(LIMIT);
  let ringStart = 0;
  let ringLen = 0;

  let filter = '';
  let state = null;
  let disposed = false;
  let loading = false;
  let follow = true;
  let pollTimer = 0;
  let nudgeTimer = 0;
  let scrollRaf = 0;
  let filterRaf = 0;

  let patterns = [];
  let patternsSig = null;
  let patternsToggle = null;
  let patternsOpen = ctx.state.get().patterns === true;

  // Serialize value once per row; reuse raw serialization if search is later needed
  const makeRow = (event) => {
    let rawValStr = '';
    let previewStr = deletedLabel;

    if (event.op !== 'del') {
      try {
        if (typeof event.value === 'string') {
          rawValStr = event.value;
          previewStr = rawValStr.length > MAX_PREVIEW_CHARS
            ? rawValStr.slice(0, MAX_PREVIEW_CHARS).replace(/\n/g, '\\n') + '…'
            : rawValStr.replace(/\n/g, '\\n');
        } else {
          rawValStr = JSON.stringify(event.value) ?? String(event.value);
          previewStr = rawValStr.length > MAX_PREVIEW_CHARS
            ? rawValStr.slice(0, MAX_PREVIEW_CHARS) + '…'
            : rawValStr;
        }
      } catch {
        previewStr = '…';
      }
    } else if (event.value !== null && event.value !== undefined) {
      try {
        rawValStr = typeof event.value === 'string' ? event.value : (JSON.stringify(event.value) ?? '');
      } catch {
        rawValStr = '';
      }
    }

    return {
      seq: event.seq,
      at: event.at,
      key: event.key,
      value: event.value,
      op: event.op,
      revision: event.revision,
      initial: event.initial,
      preview: previewStr,
      _rawVal: rawValStr, // retained without lowercasing; freed if GC'd or converted lazily
      _search: null,      // lazily populated only when `filter` is non-empty
    };
  };

  const matches = (row) => {
    if (!filter) return true;
    let s = row._search;
    if (s === null) {
      s = `${row.key} ${row.op} ${row._rawVal}`.toLowerCase();
      row._search = s;
      row._rawVal = ''; // release duplicate raw string once `_search` is cached
    }
    return s.includes(filter);
  };

  const clearRing = () => {
    ring.fill(undefined);
    ringStart = 0;
    ringLen = 0;
  };

  const pushRing = (row) => {
    if (ringLen < LIMIT) {
      ring[(ringStart + ringLen) % LIMIT] = row;
      ringLen++;
    } else {
      ring[ringStart] = row;
      ringStart = (ringStart + 1) % LIMIT;
    }
  };

  const collectMatchingRows = () => {
    const out = [];
    for (let i = 0; i < ringLen; i++) {
      const row = ring[(ringStart + i) % LIMIT];
      if (matches(row)) out.push(row);
    }
    return out;
  };

  const table = createTable({
    className: 'bi-rec',
    label: t('panels.recorder'),
    rowKey: (r) => r.seq,
    rowVersion: (r) => r.seq,
    rowClass: (r) => (r.op === 'del' ? 'rec-del' : r.initial ? 'rec-initial' : ''),
    limit: LIMIT,
    empty: t('recorder.empty'),
    hidden: ['rev'],
    state: ctx.state,
    store: 'recorderCols',
    columns: [
      { id: 'time', title: t('recorder.time'), width: '92px', mono: true, sortable: true, value: (r) => r.at, cell: (r) => stamp(r.at), className: 'rec-time' },
      { id: 'key', title: t('recorder.key'), width: 'minmax(150px, 34%)', mono: true, sortable: true, value: (r) => r.key, cell: (r) => r.key, className: 'rec-key' },
      {
        id: 'value',
        title: t('recorder.value'),
        width: 'minmax(0, 1fr)',
        mono: true,
        sortable: true,
        value: (r) => r.preview,
        cell: (r) => r.preview,
        cellTitle: (r) => r.preview,
        expandable: (r) => r.op !== 'del',
        expand: (r) => pretty(r.value),
        className: 'rec-val',
      },
      { id: 'rev', title: t('recorder.rev'), width: '58px', mono: true, sortable: true, value: (r) => r.revision ?? 0, cell: (r) => `r${r.revision || '?'}`, className: 'rec-rev' },
    ],
    actions: {
      width: '38px',
      title: '',
      cell: (r) => [
        {
          icon: 'crosshair',
          title: filterByKeyTitle,
          onClick: () => setFilter(r.key, true),
        },
      ],
    },
  });

  const scrollEl = table.el.querySelector('.sc-tbl-scroll');
  const scrollDown = () => {
    if (scrollRaf || !scrollEl) return; // coalesce multiple calls in the same frame
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      if (!disposed && scrollEl) scrollEl.scrollTop = scrollEl.scrollHeight;
    });
  };

  const refresh = () => {
    if (disposed) return;
    table.setRows(collectMatchingRows());
    if (follow) scrollDown();
  };

  let recordBtn = null;
  let playBtn = null;
  let saveBtn = null;
  let clearBtn = null;
  let filterInput = null;
  let prevHasFilter = null;

  const syncClearTitle = () => {
    const hasFilter = Boolean(filter);
    if (hasFilter === prevHasFilter) return;
    prevHasFilter = hasFilter;
    clearBtn?.setTitle(hasFilter ? t('recorder.clearFiltered') : t('recorder.clear'));
  };

  // `syncInput = true` only for programmatic callers (e.g., crosshair click) so typing never resets cursor
  const setFilter = (value, syncInput = false) => {
    const next = String(value ?? '').trim().toLowerCase();
    if (syncInput && filterInput && filterInput.value !== value) {
      filterInput.value = value;
    }
    if (next === filter) return;
    filter = next;
    syncClearTitle();

    if (filterRaf) cancelAnimationFrame(filterRaf);
    filterRaf = requestAnimationFrame(() => {
      filterRaf = 0;
      refresh();
    });
  };

  const nudgeLoad = () => {
    clearTimeout(nudgeTimer);
    nudgeTimer = setTimeout(load, 120);
  };

  // ───────────────────────── patterns ─────────────────────────
  const savePatterns = (next) => ctx.kv.write('recorder/patterns', next);

  const renamePattern = (from, to) => {
    const pattern = String(to ?? '').trim();
    if (!pattern || pattern === from) return;
    if (!isValidKey(pattern, true)) {
      ctx.toast?.(t('patterns.invalid'), 'error');
      return;
    }
    if (patterns.includes(pattern)) {
      ctx.toast?.(t('patterns.duplicate'), 'error');
      return;
    }
    savePatterns(patterns.map((p) => (p === from ? pattern : p)));
  };

  const removePattern = (pattern) => {
    if (patterns.length <= 1) {
      ctx.toast?.(t('patterns.needOne'), 'warn');
      return;
    }
    savePatterns(patterns.filter((p) => p !== pattern));
  };

  // No prompt: the new pattern is a row with a default value, renamed in place (the same inlineEdit as
  // an existing one). Duplicates are refused, so the default is the first free common pattern.
  const PATTERN_DEFAULTS = ['**', 'lyrics/**', 'media/**', 'channel/**', 'event/**', 'layout/**'];
  const addPattern = async () => {
    const pattern = PATTERN_DEFAULTS.find((p) => !patterns.includes(p));
    if (!pattern) return void ctx.toast?.(t('patterns.full'), 'warn');
    await savePatterns([...patterns, pattern]);
    // The row is drawn when the KV watch echoes the write, which can be after the write resolves: wait for it
    // (about half a second at most; a failed write never draws it) and open it for renaming.
    for (let i = 0; i < 30 && !disposed; i++) {
      const row = patternList.querySelector(`.rec-pattern[data-pattern="${globalThis.CSS.escape(pattern)}"]`);
      if (row) return editPattern(row, pattern);
      await new Promise((r) => requestAnimationFrame(r));
    }
  };

  const editPattern = (host, pattern) => {
    inlineEdit(host, {
      value: pattern,
      placeholder: t('patterns.pattern'),
      onCommit: (value) => renamePattern(pattern, value),
    });
  };

  const patternRow = (pattern) => {
    const name = h(
      'button',
      {
        type: 'button',
        class: 'rec-pattern',
        'data-pattern': pattern,
        title: t('patterns.rename'),
        onclick: () => editPattern(name, pattern),
        onkeydown: (e) => {
          if (e.key !== 'F2') return;
          e.preventDefault();
          editPattern(name, pattern);
        },
      },
      pattern,
    );
    // Removing a watched pattern is destructive: press and hold, like every other remove in the shell.
    const row = h('div', { class: 'sc-row' }, name, h('div', { class: 'sc-row-acts' }, ctx.ui.IconBtn({ icon: 'trash', title: t('patterns.remove'), hold: true, onClick: () => removePattern(pattern) })));
    // The row's context menu (right-click, a long press, the menu key).
    ctx.ui.contextMenu(row, () => [
      { icon: 'edit', label: t('patterns.rename'), onClick: () => editPattern(name, pattern) },
      '-',
      { icon: 'trash', label: t('patterns.remove'), hold: true, onClick: () => removePattern(pattern) },
    ]);
    return row;
  };

  const patternCount = h('span', { class: 'rec-patterns-count' });
  const patternList = h('div', { class: 'sc-list' });
  const patternsBar = ctx.ui.Section(
    { title: t('patterns.title'), actions: patternCount, class: 'rec-patterns', hidden: !patternsOpen, role: 'region', 'aria-label': t('patterns.title') },
    patternList,
  );

  let prevPatternsLen = -1;
  const renderPatterns = () => {
    const len = patterns.length;
    if (len !== prevPatternsLen) {
      prevPatternsLen = len;
      patternCount.textContent = String(len);
      patternCount.title = t('patterns.count', { n: len });
      patternsToggle?.setTitle(t('patterns.toggleTitle', { n: len }));
    }
    const sig = patterns.join('\n');
    if (sig === patternsSig) return;
    patternsSig = sig;
    patternList.replaceChildren(
      ...(len ? patterns.map(patternRow) : [ctx.ui.Empty(t('patterns.empty'))]),
    );
  };

  let prevHeaderSig = '';
  const syncHeader = () => {
    if (disposed) return;
    const online = Boolean(ctx.backend.online);
    const status = state?.status ?? 'idle';
    const hasEvents = (Number(state?.count) || 0) > 0;
    const sig = `${online ? 1 : 0}:${status}:${hasEvents ? 1 : 0}`;
    if (sig === prevHeaderSig) return; // skip 12 DOM/button updates when UI-relevant state is unchanged
    prevHeaderSig = sig;

    const recording = status === 'recording';
    const playing = status === 'playing';
    recordBtn.setDisabled(!online || playing);
    recordBtn.setIcon(recording ? 'stop' : 'record');
    recordBtn.setActive(recording);
    recordBtn.setTitle(recording ? t('recorder.stop') : t('recorder.startTitle'));
    playBtn.setDisabled(!online || recording || !hasEvents);
    playBtn.setIcon(playing ? 'stop' : 'play');
    playBtn.setActive(playing);
    playBtn.setTitle(playing ? t('recorder.stopPlayback') : t('recorder.play'));
    saveBtn.setDisabled(!online || !hasEvents);
    clearBtn.setDisabled(!online || recording || playing);
  };

  const addRows = (incoming) => {
    const len = incoming?.length;
    if (!len) return;

    // If incoming batch exceeds LIMIT, only process the tail LIMIT items
    const startIdx = len > LIMIT ? len - LIMIT : 0;
    const shown = [];

    for (let i = startIdx; i < len; i++) {
      const row = makeRow(incoming[i]);
      pushRing(row);
      if (matches(row)) shown.push(row);
    }

    if (!shown.length) return;
    table.addRows(shown);
    if (follow) scrollDown();
  };

  const resetTableAndBuffer = () => {
    clearRing();
    lastSeq = 0;
    if (filterRaf) {
      cancelAnimationFrame(filterRaf);
      filterRaf = 0;
    }
    table.clear();
  };

  const load = async () => {
    if (disposed || loading) return;
    if (!ctx.backend.online) {
      syncHeader();
      return;
    }
    loading = true;
    try {
      let res;
      let since = lastSeq;

      for (let attempt = 0; attempt < 3; attempt++) {
        res = await ctx.bus.request('recorder/@events', { since, limit: LIMIT }, { timeout: 2000 });
        if (!res || disposed) return;
        if (epoch === null) {
          epoch = res.epoch;
          break;
        }
        if (res.epoch === epoch) break;
        if (attempt === 2) return;
        epoch = res.epoch;
        resetTableAndBuffer();
        since = 0;
      }
      if (!res) return;
      if (res.reset) {
        resetTableAndBuffer();
      }
      const incoming = Array.isArray(res.events) ? res.events : [];
      addRows(incoming);
      lastSeq = incoming.length ? incoming[incoming.length - 1].seq : Math.max(lastSeq, Number(res.seq) || 0);
      state = res.state ?? null;
      syncHeader();
    } catch {
      return;
    } finally {
      loading = false;
    }
  };

  const scheduleNextPoll = () => {
    if (disposed) return;
    clearTimeout(pollTimer);
    if (ctx.suspended) return; // do not wake CPU on timer while tab/panel is suspended
    const delay = state?.status === 'idle' ? POLL_IDLE : POLL_ACTIVE;
    pollTimer = setTimeout(poll, delay);
  };

  const poll = async () => {
    if (disposed || ctx.suspended) return;
    await load();
    scheduleNextPoll();
  };

  // Header: [filter, which takes the free width] [follow][patterns][add pattern] … [record][play] [journal][save] [clear].
  filterInput = ctx.header.addInput({
    placeholder: t('recorder.filter'),
    type: 'search',
    title: t('recorder.filterTitle'),
    onInput: (v) => setFilter(v, false),
  });
  ctx.header.addToggle({
    icon: 'follow',
    value: true,
    title: t('recorder.follow'),
    onChange: (v) => {
      follow = v;
      if (v) scrollDown();
    },
  });
  patternsToggle = ctx.header.addToggle({
    icon: 'list',
    label: t('patterns.title'),
    title: t('patterns.toggleTitle', { n: patterns.length }),
    value: patternsOpen,
    onChange: (v) => {
      patternsOpen = v;
      patternsBar.hidden = !v;
      patternAdd.el.hidden = !v;
      ctx.state.set({ patterns: v });
    },
  });
  const patternAdd = ctx.header.addButton({ icon: 'plus', title: t('patterns.add'), onClick: () => addPattern() });
  patternAdd.el.hidden = !patternsOpen;
  recordBtn = ctx.header.addButton({
    icon: 'record',
    title: t('recorder.startTitle'),
    onClick: () => {
      const recording = state?.status === 'recording';
      if (!ctx.commands.run(recording ? 'recorder.stop' : 'recorder.start')) {
        ctx.toast?.(t('recorder.offline'), 'error');
        return;
      }
      nudgeLoad();
    },
  });
  playBtn = ctx.header.addButton({
    icon: 'play',
    title: t('recorder.play'),
    onClick: () => {
      const playing = state?.status === 'playing';
      if (!ctx.commands.run(playing ? 'recorder.stopPlayback' : 'recorder.play')) {
        ctx.toast?.(t('recorder.offline'), 'error');
        return;
      }
      nudgeLoad();
    },
  });
  const journalToggle = ctx.header.addToggle({
    icon: 'database',
    label: t('journal.title'),
    title: t('journal.on'),
    value: true,
    onChange: async (on) => {
      try {
        await ctx.kv.put('recorder/journal', on);
      } catch (err) {
        if (disposed) return;
        ctx.toast?.(err.message, 'error');
        journalToggle.value = !on; // refused: the switch shows what is true
      }
    },
  });
  const offJournal = ctx.kv.watch('recorder/journalState', (_key, journal) => {
    if (!journal) return;
    const { recording, file, count, error } = journal;
    journalToggle.value = recording;
    journalToggle.setIcon(recording && error ? 'warning' : 'database');
    journalToggle.setTitle(!recording ? t('journal.off') : error ? t('journal.error', { error }) : file ? t('journal.onFile', { n: count, file }) : t('journal.on'));
  });
  saveBtn = ctx.header.addButton({
    icon: 'download',
    title: t('recorder.save'),
    onClick: async () => {
      if (!state?.count) return;
      try {
        const res = await ctx.commands.request('recorder.save', null, { timeout: 10000 });
        if (disposed) return;
        const file = res?.url ?? res?.file ?? '';
        ctx.toast?.(t('recorder.saved', { file }), 'ok', 3000);
      } catch (err) {
        if (!disposed) ctx.toast?.(err.message, 'error');
      }
    },
  });
  clearBtn = ctx.header.addButton({
    icon: 'trash',
    title: t('recorder.clear'),
    hold: true,
    onClick: () => {
      if (state?.status === 'recording' || state?.status === 'playing') {
        ctx.toast?.(t('recorder.clearBlocked'), 'warn');
        return;
      }
      if (!ctx.commands.run('recorder.clear', filter ? { query: filter } : null)) {
        ctx.toast?.(t('recorder.offline'), 'error');
        return;
      }
      nudgeLoad();
    },
  });
  syncClearTitle();

  const offPatterns = ctx.kv.watch('recorder/patterns', (_key, value) => {
    patterns = Array.isArray(value) ? value.filter((p) => typeof p === 'string') : [];
    renderPatterns();
  });
  renderPatterns();

  el.classList.add('sc-view', 'rec-body');
  el.append(patternsBar, table.el);

  const offBackend = ctx.backend.onChange(() => {
    syncHeader();
    if (ctx.backend.online && !ctx.suspended) {
      void load().then(scheduleNextPoll);
    }
  });

  const offSuspend = ctx.onSuspend?.((on) => {
    if (on) {
      clearTimeout(pollTimer);
      pollTimer = 0;
    } else {
      void load().then(scheduleNextPoll);
    }
  });

  syncHeader();
  void poll();

  return () => {
    disposed = true;
    clearTimeout(pollTimer);
    clearTimeout(nudgeTimer);
    if (scrollRaf) cancelAnimationFrame(scrollRaf);
    if (filterRaf) cancelAnimationFrame(filterRaf);
    offBackend?.();
    offSuspend?.();
    offPatterns?.();
    offJournal?.();
    clearRing();
    table.destroy?.();
  };
}