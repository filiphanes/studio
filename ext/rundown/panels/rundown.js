/**
 * Rundown panel (./Rundown): the cue list with the GO transport.
 *
 *  - Header: rundown picker (the shared active list, KV rundown/active), a ⋯ menu (new rundown,
 *    import a setlist as song cues, rename, delete), and the GO transport (the
 *    promoted GO — the next cue's title lives in its tooltip — plus back and reset).
 *  - Rows: numbered; click selects (the Inspector follows the layout's selection), Enter or double-click
 *    fires that cue now (jump), the row's play button fires, and its context menu (right-click, a long press on
 *    touch, or the menu key) offers fire, rename, enable, duplicate, continue automatically and remove; drag or Alt+↑/↓ reorders
 *    (including below the last row), Delete removes. A cue dropped from another panel (the song
 *    library, the media library, the Graphics panel) is inserted where it lands. A cue with no title
 *    is named by its content.
 *    The last row is Add cue: it appends an empty cue — a note until it gets actions — selects it for the
 *    Inspector and opens its name for typing.
 *    The detail line names the content (song path, verse, graphic, level); the duration (10h11m12s) is
 *    the cue's own or, dimmed, its media file's length; ⚠ marks an incomplete action and ⟶ the
 *    auto-continue wait. Red = running (its content is still on air; any number of cues), green = what GO fires
 *    next, blue = selection. A running row fills as its clip or its own duration goes, shows the time gone and left
 *    in place of the duration, and has ■; the header's ■ (press and hold) stops them all.
 *    A planned cue shows the time it fires by itself; the header counts down to the next one and holds them.
 *    The list scrolls itself to keep the next cue in view. When the engine stops answering, the list
 *    stays visible and the transport is disabled.
 *
 *  The panel is a pure editor/renderer: every change goes to KV — the key of each cue it changes (a move writes
 *  that cue's `order` alone, store.js), the list's own fields, rundown/active, rundown/cue to fire a cue now —
 *  GO/back/reset run the engine's commands, and the engine (backend.js) owns the playhead.
 */
export const icon = 'list'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'sequence';
import { openMenu } from '@studio/ui-kit';
import { contextMenu, cueDrop, hasCueDrop, inlineEdit } from '@studio/ui-kit';
import { extensionTitle } from '@studio/extensions';
import { ownText, t as translate } from '@studio/i18n';
import { idFrom } from '@studio/keyexpr';
import { mediaElapsed, mediaLimit } from '@studio/media-channel';
import { knownDuration, mediaMissing, probeDuration } from '@studio/media-play';
import { formatRunningTime, formatTimeOfDay } from '@studio/schema-form';
import { cueIncomplete, cueSelection, detailOf, formatCountdown, formatDuration, formatWait, iconOf, mediaOfCue, nameOf, newCueId, ownDuration, rundown, summaryOf, targetOf } from '../common.js';

export function mount(el, ctx) {
  const { van, t } = ctx;
  const { cx } = ctx.ui;
  const { div, span, button } = van.tags;
  const R = rundown(ctx);
  const selection = cueSelection(ctx); // the layout's selection: a picked cue opens in the Inspector

  const lists = van.state([]); // [{ id, name, items }] assembled from KV rundown/list/** (each list and its cues)
  const activeId = van.state(null); // KV rundown/active
  const live = van.state(null); // KV rundown/live — the playhead
  const running = van.state([]); // KV rundown/running — the cues whose content is still on air
  const planned = van.state(null); // KV rundown/planned — the next planned cue and when it fires
  const hold = van.state(false); // KV rundown/hold — planned cues wait
  const engineDown = van.state(!ctx.backend.online);
  const selId = van.state(null);
  const bump = van.state(0); // local cue patches suppress the KV echo; row bindings restyle on this instead
  let dragFrom = -1;
  let renameOnMount = null; // the id of a cue just added with the Add row: its name opens for typing once it renders
  const status = div({ class: 'visually-hidden', role: 'status' }); // one announcement per edit
  let checking = false; // a show check is under way
  const found = van.state(new Map()); // the last show check: cue id → { actions (as checked), texts }

  const active = () => lists.val.find((l) => l.id === activeId.val) ?? null;
  const items = () => active()?.items ?? [];
  /** A cue's display name: its title, or one derived from its first action (see common.js). */
  const cueName = (c) => nameOf(c, t, R.cues.list());

  // Auto-activate the first list only after BOTH watches have replayed. A late list entry can arrive
  // after rundown/active and must not make the active id look stale (that would clobber a shared show).
  let activeKnown = false;
  let listsKnown = false;
  const checkAuto = () => {
    if (!activeKnown || !listsKnown || !lists.val.length || lists.val.some((l) => l.id === activeId.val)) return;
    ctx.kv.write('rundown/active', lists.val[0].id);
  };
  // Our own edits echoing back leave a list as it is: no new value, so the row nodes stay (focus, scroll).
  const offLists = R.watch((next) => {
    lists.val = next;
    syncHeader();
    checkAuto();
  });
  const offActive = ctx.kv.watch('rundown/active', (_k, v) => {
    activeId.val = typeof v === 'string' ? v : null;
    selection.set({ cueId: null }); // the selection belongs to the list on screen
    syncHeader();
    requestAnimationFrame(scrollToPlayhead); // a switched rundown starts at its playhead, not an old scroll position
  });
  let disposed = false;
  Promise.all([offActive.ready, offLists.ready])
    .then(() => {
      if (disposed) return;
      activeKnown = listsKnown = true;
      checkAuto();
    })
    .catch(() => {});
  ctx.kv.watch('rundown/live', (_k, v) => {
    live.val = v ?? null;
    syncTransport(); // the next cue changed: GO's target and enabled state follow
    requestAnimationFrame(scrollToPlayhead); // keep the next cue in view without hunting for the red bar
  });

  ctx.kv.watch('rundown/running', (_k, v) => {
    running.val = Array.isArray(v) ? v : [];
    for (const show of runShown.values()) show();
    syncTransport();
  });
  const runShown = new Map(); // cue id → its row shows whether and how far it runs
  const runOf = (id) => running.val.find((r) => r.cue === id && r.list === activeId.val) ?? null;
  const runTick = setInterval(() => {
    for (const r of running.val) if (r.list === activeId.val) runShown.get(r.cue)?.();
  }, 250);
  ctx.addDisposer(() => clearInterval(runTick));

  ctx.kv.watch('rundown/planned', (_k, v) => {
    planned.val = v ?? null;
    syncPlanned();
  });
  ctx.kv.watch('rundown/hold', (_k, v) => {
    hold.val = v === true;
    syncPlanned();
  });

  // A crash mid-show disables GO but leaves the cue list visible; a restart re-enables it without a reload.
  const offEngine = ctx.backend.onChange((up) => {
    engineDown.val = !up;
    syncTransport();
  });
  const offSel = selection.on((s) => (selId.val = s.cueId ?? null));

  // ── playhead math (on the local mirror of the list; the engine is authoritative) ──
  // One memoized pass per state change: each row's class binding then compares ids (O(1)) instead of
  // scanning the cue array several times for every row.
  let playheadCache = null;
  const playhead = () => {
    const key = [lists.val, activeId.val, live.val, bump.val];
    if (playheadCache && playheadCache.key.every((v, i) => v === key[i])) return playheadCache;
    const arr = items();
    let liveIndex = -1;
    if (live.val && live.val.list === activeId.val) {
      const found = arr.findIndex((x) => x.id === live.val.cue);
      // The cue id is the reliable address; the engine's index is only the fallback for a playhead whose
      // cue is gone from a list that changed elsewhere.
      liveIndex =
        found >= 0 || !live.val.cue
          ? found
          : Number.isInteger(live.val.index) && live.val.index >= 0 && live.val.index < arr.length
            ? live.val.index
            : -1;
    }
    let nextIndex = -1;
    for (let i = liveIndex + 1; i < arr.length; i++) {
      if (arr[i]?.enabled !== false) {
        nextIndex = i;
        break;
      }
    }
    // A looping rundown goes on from the top after its last cue (the engine does the same).
    if (nextIndex < 0 && active()?.loop === true) nextIndex = arr.findIndex((x) => x?.enabled !== false);
    playheadCache = {
      key,
      liveIndex,
      liveId: liveIndex >= 0 ? arr[liveIndex]?.id ?? null : null,
      nextIndex,
      nextId: nextIndex >= 0 ? arr[nextIndex]?.id ?? null : null,
    };
    return playheadCache;
  };
  const liveIdx = () => playhead().liveIndex;
  const nextIdx = () => playhead().nextIndex;

  /**
   * The auto-continue countdown behind the next row: how long until it fires. The schedule is in `rundown/live` on the hub clock, so
   * a station that joins mid-wait offsets its sweep with a negative animation delay and lands in step; the
   * bar is gone as soon as the next cue lands or a manual command cancels the chain. No text, no space.
   * The span is always in the row (VanJS drops a binding whose first value is null); `hidden` shows it only
   * while a follow is pending.
   */
  const countdownBar = (c) => {
    const waiting = () => {
      const l = live.val;
      if (!l || l.list !== activeId.val || playhead().nextId !== c.id) return null;
      const duration = Math.max(0, Number(l.followDuration) || 0);
      const followAt = Number(l.followAt) || 0;
      const now = ctx.bus.now();
      return duration > 0 && followAt > now ? { duration, followAt, now } : null;
    };
    return span({
      class: 'rd-countdown',
      'aria-hidden': 'true',
      hidden: () => !waiting(),
      style: () => {
        const w = waiting();
        if (!w) return '';
        const elapsed = Math.min(w.duration, Math.max(0, w.now - (w.followAt - w.duration)));
        return `animation-duration:${w.duration}ms;animation-delay:-${elapsed}ms`;
      },
    });
  };

  // ── row-preserving DOM edits (the setlist pattern): reorder nodes in place, save through the queue ──
  const rowsEl = () => el.querySelector('.rd-rows');
  const rows = () => [...(rowsEl()?.children ?? [])];
  const renumber = () =>
    rows().forEach((row, i) => {
      const n = row.querySelector('.rd-n');
      if (n) n.textContent = String(i + 1);
      rowLabel(row, i + 1);
    });
  // A view transition changes the rows a frame later, while the list has changed already. The next action applies
  // that change first (flushRows), or it would count rows in the old order and act on another cue.
  let pendingRows = null;
  const flushRows = () => {
    const update = pendingRows;
    pendingRows = null;
    update?.();
  };
  const reorderDom = (update) => {
    flushRows();
    const list = rowsEl();
    const root = list?.startViewTransition ? list : document;
    if (!root.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) return update();
    pendingRows = () => {
      if (list === rowsEl()) update(); // else the list was drawn again meanwhile, in the new order
    };
    root.startViewTransition(flushRows).ready.catch((err) => {
      // Only the animation is lost: a newer change replaced it (AbortError), or the list was drawn again.
      if (err.name !== 'AbortError' && list === rowsEl()) throw err;
    });
  };
  const place = (container, node, before) => (Object.hasOwn(Element.prototype, 'moveBefore') ? container.moveBefore(node, before) : container.insertBefore(node, before));

  /** Keep the next cue in view while the show moves; never fight an inline field being edited. */
  function scrollToPlayhead() {
    if (dragFrom >= 0) return;
    const focus = document.activeElement;
    if (focus && el.contains(focus) && focus.closest?.('.rd-rows') && /^(INPUT|TEXTAREA|SELECT)$/.test(focus.tagName)) return;
    const i = nextIdx() >= 0 ? nextIdx() : liveIdx();
    rows()[i]?.scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }

  const move = (from, to) => {
    flushRows();
    const arr = items();
    if (from < 0 || from >= arr.length || to < 0 || to >= arr.length || from === to) return;
    const [c] = arr.splice(from, 1);
    arr.splice(to, 0, c);
    bump.val++; // the local mirror changed in place: derive the playhead again (the KV echo is skipped)
    const all = rows();
    const node = all[from];
    const wasFocused = document.activeElement === node;
    reorderDom(() => {
      const ref = rows().filter((r) => r !== node)[to] ?? null;
      if (node) place(rowsEl(), node, ref);
      renumber();
      if (wasFocused) node?.focus({ preventScroll: true }); // Alt+↑/↓ stays on the cue it is moving
    });
    status.textContent = t('cue.moved', { title: cueName(c), n: to + 1, total: arr.length });
    R.cue.move(activeId.val, arr, to); // its new `order` alone
  };
  /** ↑/↓: the focus and the selection go together, so Enter and Delete act on the cue the Inspector shows. */
  const selectAt = (i) => {
    const c = items()[i];
    if (!c) return;
    rows()[i]?.focus();
    selection.set({ cueId: c.id });
  };
  const removeAt = (i) => {
    flushRows();
    const c = items()[i];
    if (!c) return;
    // No dialog, also for the live cue: the removal is one KV write and the next cue takes over at once.
    const arr = items();
    const at = arr.findIndex((x) => x.id === c.id);
    if (at < 0) return;
    const fallback = arr[at + 1] ?? arr[at - 1] ?? null;
    arr.splice(at, 1);
    bump.val++; // the local mirror changed in place: derive the playhead again (the KV echo is skipped)
    const node = rows()[at];
    const next = node?.nextElementSibling ?? node?.previousElementSibling;
    reorderDom(() => {
      node?.remove();
      renumber();
    });
    next?.focus();
    status.textContent = t('cue.removed', { title: cueName(c), total: arr.length });
    if (selId.val === c.id) selection.set({ cueId: fallback?.id ?? null });
    R.cue.remove(activeId.val, c.id);
  };
  /** Patch one cue by id: locally (the rows we already have) and in its key (a merge of those fields). */
  const patchCueById = (id, patch) => {
    const c = items().find((x) => x.id === id);
    if (!c) return;
    Object.assign(c, patch);
    bump.val++; // rows read this in their class bindings: enable/disable restyles at once
    R.cue.patch(activeId.val, id, patch);
  };
  const duplicate = (i) => {
    const arr = items();
    if (i < 0 || i >= arr.length) return;
    const source = arr[i];
    // Actions are cloned: the copy must not share arrays with the original while the KV echo is in flight.
    // An untitled cue stays untitled, so it keeps showing the same derived name.
    const c = {
      ...(source.title ? { title: t('cue.copyOf', { title: source.title }) } : {}),
      id: newCueId(arr),
      actions: structuredClone(source.actions ?? []),
    };
    R.cue.insert(activeId.val, arr, c, i + 1);
    lists.val = [...lists.val]; // the cue is in the local list already: its row now, the echo changes nothing
    selection.set({ cueId: c.id });
    status.textContent = t('cue.added', { title: cueName(c) });
  };
  const addCue = () => {
    if (!active()) return;
    const c = { id: newCueId(items()), actions: [] }; // no title: the row derives one, the cue editor starts empty
    renameOnMount = c.id; // a note is mostly its name: type it at once (Escape keeps the derived one)
    R.cue.insert(activeId.val, items(), c);
    lists.val = [...lists.val];
    selection.set({ cueId: c.id }); // the Inspector opens it when the watch echoes
    status.textContent = t('cue.added', { title: cueName(c) });
  };

  /**
   * A cue dropped from another panel (the song library, the media library, the Graphics panel): the payload
   * names the cue item it fills (common.js cueFromDrop) and the cue lands where it was dropped (at = -1
   * appends). Dropped over nothing in particular — the empty list, the Add row — it appends.
   */
  /** Insert a cue built from a cue payload (a drop, or another panel's "add to rundown") at `at` (−1 = the end). */
  const appendCue = (payload, at = -1) => {
    const built = R.cueFrom(payload);
    if (!built) return false;
    if (!active()) {
      ctx.toast?.(t('rundown.pick'), 'warn');
      return false;
    }
    const c = { id: newCueId(items()), ...built };
    R.cue.insert(activeId.val, items(), c, at);
    lists.val = [...lists.val];
    selection.set({ cueId: c.id });
    status.textContent = t('cue.added', { title: cueName(c) });
    return { title: cueName(c), rundown: active()?.name ?? active()?.id };
  };
  const dropCue = (e, at) => appendCue(cueDrop(e), at);
  // Other panels offer content with ctx.ui.addCue(payload) (the Songs "+"): this panel appends it to the end.
  ctx.addDisposer(ctx.ui.onCueAdd((payload) => appendCue(payload)));

  /** Fire a cue now: a write of the parameter rundown/cue (a write is a take: the engine fires it). */
  const fire = (c) => {
    if (engineDown.val) return ctx.toast?.(t('common.backendDown'), 'error');
    ctx.kv.write('rundown/cue', c.id, { message: (err) => t('error', { error: err.message }) });
    status.textContent = t('cue.fired', { title: cueName(c) });
  };

  /** Take a running cue off air: what it put there goes, by the engine. */
  const stop = (c) => {
    if (engineDown.val) return ctx.toast?.(t('common.backendDown'), 'error');
    ctx.commands.run('rundown.stop', c.id);
    status.textContent = t('cue.stopped', { title: cueName(c) });
  };
  /**
   * How far a running cue is: `{ at, total, moving, loop, rate }` in seconds. The cue's own duration counts from when it
   * began; else its clip's transport (paused, trimmed and looped like the picture); else only the time on air (`total` 0).
   */
  const progressOf = (c, run) => {
    const now = ctx.bus.now();
    const since = Math.max(0, now - run.since) / 1000;
    const own = ownDuration(c);
    if (own) return { at: Math.min(own, since), total: own, moving: true, loop: false, rate: 1 };
    const known = run.clock?.file ? knownDuration(run.clock.file) : null;
    const limit = run.clock ? mediaLimit(run.clock, known ?? 0) : 0;
    if (!limit) return { at: run.clock ? mediaElapsed(run.clock, now) : since, total: 0 };
    const start = Math.max(0, Number(run.clock.start) || 0);
    return { at: Math.max(0, mediaElapsed(run.clock, now, known ?? 0) - start), total: limit - start, moving: !run.clock.paused, loop: run.clock.loop === true, rate: Number(run.clock.speed) || 1 };
  };

  /** The follow marker: an arrow plus the wait, never a badge that competes with the playhead colors. */
  const followOf = (c) => {
    if (c.continue === 'end') {
      const time = ownDuration(c) ? formatDuration(ownDuration(c)) : '';
      return { wait: time, title: time ? t('cue.followEnd', { time }) : t('cue.followEndUnknown') };
    }
    const wait = formatWait(c.postWait);
    return { wait, title: wait ? t('cue.followAfter', { time: wait }) : t('cue.follow') };
  };
  /** What the last check found wrong with a cue, one per line; an edited cue is no longer the one that was checked. */
  const problemsOf = (c) => {
    const f = found.val.get(c.id);
    return f && f.actions === JSON.stringify(c.actions) ? f.texts.join('\n') : '';
  };
  const continues = (c) => c.continue === 'follow' || c.continue === 'end';
  const rowLabel = (row, n) => {
    const title = row.querySelector('.rd-t')?.textContent ?? '';
    const detail = [row.querySelector('.rd-to')?.textContent, row.querySelector('.rd-dur')?.textContent].filter(Boolean).join(', ');
    row.setAttribute('aria-label', [String(n), title, detail, row.dataset.flags].filter(Boolean).join('. '));
  };

  // ── rows ──
  const Row = (c, i0) => {
    let row;
    const idx = () => (row ? rows().indexOf(row) : i0);
    /** The row's place for an action: after a change still waiting for its animation. */
    const at = () => {
      flushRows();
      return idx();
    };
    const detail = detailOf(c, t, R.cues.list());
    const target = targetOf(c, t, R.cues.list());
    const tech = summaryOf(c);
    const problem = problemsOf(c) || (cueIncomplete(c, R.cues.list()) ? t('cue.incompleteCue') : '');
    const followTitle = () => (continues(c) ? followOf(c).title : '');
    /** "Playing", or how much of it: "2 of 3 playing" once something else took a place of the cue. */
    const runText = () => {
      const run = runOf(c.id);
      return !run ? '' : run.of > 1 ? t('cue.playingOf', { n: Object.keys(run.on).length, of: run.of }) : t('cue.playing');
    };
    const tooltip = () =>
      [cueName(c), runText(), detail === cueName(c) ? '' : detail, tech === detail ? '' : tech, c.plannedTime ? t('cue.plannedAt', { time: formatTimeOfDay(c.plannedTime) }) : '', followTitle(), problem, !(c.actions ?? []).length ? t('cue.noteHint') : ''].filter(Boolean).join('\n');
    const classes = () => {
      const p = playhead(); // one shared derivation; also re-evaluates on local cue patches (bump)
      return cx(
        'rd-cue',
        !(c.actions ?? []).length && 'note',
        c.enabled === false && 'off',
        selId.val === c.id && 'sel',
        runOf(c.id) && 'onair',
        p.liveId === c.id && 'last',
        p.nextId === c.id && 'up',
        planned.val?.cue === c.id && 'timed',
      );
    };
    const rename = () =>
      inlineEdit(row?.querySelector('.rd-t'), {
        value: c.title ?? '',
        allowEmpty: true,
        onCommit: (v) => {
          c.title = v;
          const titleEl = row.querySelector('.rd-t');
          if (titleEl) titleEl.textContent = cueName(c); // an emptied name falls back to the derived one
          refresh();
          patchCueById(c.id, { title: v });
        },
      });
    /** The row's context menu (right-click, a long press, or the menu key on the focused row). */
    const menuItems = () => {
      selection.set({ cueId: c.id }); // the menu acts on this cue: the Inspector follows it
      return [
        { icon: 'play', label: t('cue.fire'), onClick: () => fire(c) },
        ...(runOf(c.id) ? [{ icon: 'stop', label: t('cue.stop'), onClick: () => stop(c) }] : []),
        { icon: 'edit', label: t('cue.rename'), onClick: rename },
        { icon: c.enabled === false ? 'dot' : 'empty', label: c.enabled === false ? t('cue.enable') : t('cue.disable'), onClick: () => patchCueById(c.id, { enabled: c.enabled === false }) },
        { icon: 'copy', label: t('cue.duplicate'), onClick: () => duplicate(at()) },
        { icon: 'follow', label: t('cue.follow'), active: continues(c), onClick: toggleFollow },
        '-',
        { icon: 'trash', label: t('cue.remove'), hold: true, onClick: () => removeAt(at()) },
      ];
    };
    const afterOf = (e) => {
      const r = e.currentTarget.getBoundingClientRect();
      return e.clientY > r.top + r.height / 2;
    };
    function toggleFollow() {
      const follow = !continues(c);
      patchCueById(c.id, { continue: follow ? 'follow' : 'manual' });
      refresh();
      status.textContent = t(follow ? 'cue.followSet' : 'cue.followUnset', { title: cueName(c) });
    }
    const followFlag = span({ class: 'rd-follow', role: 'img' });
    const planFlag = span({ class: () => cx('rd-plan', hold.val && 'held') });
    const durFlag = span({ class: 'rd-dur' });
    const runFlag = span({ class: 'rd-time', hidden: true });
    const fill = span({ class: 'rd-fill', 'aria-hidden': 'true', hidden: true });
    const stopBtn = ctx.ui.IconBtn({ class: 'rd-act stop', icon: 'stop', title: t('cue.stop'), onClick: (e) => (e.stopPropagation(), stop(c)) });
    stopBtn.hidden = true;
    let shown = null; // what the fill was drawn from
    /**
     * A running cue: its times in place of the duration, and the row filled as far as it is. The fill is one CSS
     * animation set off at the cue's position, drawn again only when that changes (a pause, a seek); the times tick.
     */
    function showRun() {
      const run = runOf(c.id);
      if (!row || (!run && !shown)) return;
      durFlag.hidden = !!run;
      runFlag.hidden = stopBtn.hidden = !run;
      if (!run) {
        shown = null;
        fill.hidden = true;
        row.title = tooltip();
        rowLabel(row, idx() + 1);
        return;
      }
      const { at: secs, total, moving, loop, rate } = progressOf(c, run);
      const left = total && !loop ? ` / −${formatRunningTime(Math.ceil(total - secs))}` : '';
      runFlag.textContent = `${formatRunningTime(secs)}${left}`;
      const drawn = JSON.stringify([run, total]);
      if (shown === drawn) return;
      shown = drawn;
      const file = run.clock?.file;
      if (file && knownDuration(file) === undefined) probeDuration(file).then(() => row?.isConnected && showRun());
      fill.hidden = !total;
      if (total) {
        const ms = (s) => Math.round((s * 1000) / rate);
        fill.style.animation = 'none'; // the same animation again starts over only after it was off
        void fill.offsetWidth;
        fill.style.animation = `rd-fill ${ms(total)}ms linear ${-ms(secs)}ms ${loop ? 'infinite' : 1} both ${moving ? 'running' : 'paused'}`;
      }
      row.title = tooltip();
      rowLabel(row, idx() + 1);
    }
    /** The cue's own duration, else its media file's length (probed once per file, then the row redraws). */
    function showDuration() {
      const own = ownDuration(c);
      const url = own ? null : mediaOfCue(c, R.cues.list());
      const known = url ? knownDuration(url) : undefined;
      if (url && known === undefined) probeDuration(url).then(() => row?.isConnected && showDuration());
      const secs = own || known || 0;
      // A cue whose file is gone says so before it is fired, not when nothing comes on air.
      const gone = !!url && known !== undefined && mediaMissing(url);
      durFlag.textContent = gone ? t('cue.mediaMissing') : formatDuration(secs);
      durFlag.classList.toggle('auto', !own && !gone);
      durFlag.classList.toggle('missing', gone);
      durFlag.title = gone ? t('cue.mediaMissingTitle', { url }) : secs ? t(own ? 'cue.durationRow' : 'cue.durationRowAuto', { time: formatDuration(secs) }) : '';
    }
    function refresh() {
      if (!row) return;
      showDuration();
      const follow = continues(c) ? followOf(c) : null;
      followFlag.hidden = !follow;
      followFlag.title = follow?.title ?? '';
      followFlag.setAttribute('aria-label', follow?.title ?? '');
      followFlag.textContent = follow ? `⟶${follow.wait ? ` ${follow.wait}` : ''}` : '';
      planFlag.hidden = !c.plannedTime;
      planFlag.textContent = formatTimeOfDay(c.plannedTime);
      planFlag.title = c.plannedTime ? t('cue.plannedAt', { time: formatTimeOfDay(c.plannedTime) }) : '';
      const flags = [problem, planFlag.title, follow?.title ?? ''].filter(Boolean).join('. ');
      if (flags) row.dataset.flags = flags;
      else delete row.dataset.flags;
      row.title = tooltip();
      rowLabel(row, idx() + 1);
      shown = null; // its own duration may have changed
      showRun();
    }
    row = div(
      {
        class: classes,
        tabindex: '0',
        draggable: 'true',
        title: tooltip(),
        onclick: () => selection.set({ cueId: c.id }),
        ondblclick: (e) => {
          if (!e.target.closest?.('input, textarea, select')) fire(c); // renaming: a double-click selects text
        },
        onkeydown: (e) => {
          if (e.target.closest?.('.rd-act')) return; // the row's buttons keep their own keys
          if (e.key === 'Enter') fire(c);
          else if (e.altKey && e.key === 'ArrowUp') move(at(), at() - 1);
          else if (e.altKey && e.key === 'ArrowDown') move(at(), at() + 1);
          else if (e.key === 'Delete' || e.key === 'Backspace') removeAt(at());
          else if (e.key === 'ArrowDown') selectAt(at() + 1);
          else if (e.key === 'ArrowUp') selectAt(at() - 1);
          else return;
          e.preventDefault();
        },
        ondragstart: (e) => {
          if (row.querySelector('input')) return e.preventDefault(); // renaming: a drag selects text
          dragFrom = at();
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', c.id);
          e.currentTarget.classList.add('dragging');
        },
        ondragend: (e) => {
          e.currentTarget.classList.remove('dragging');
          el.querySelectorAll('.drop-before, .drop-after').forEach((x) => x.classList.remove('drop-before', 'drop-after'));
          dragFrom = -1;
        },
        ondragover: (e) => {
          const drop = dragFrom < 0 && hasCueDrop(e); // a cue dragged in from another panel
          if (dragFrom < 0 && !drop) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = drop ? 'copy' : 'move'; // must match effectAllowed, or the drop is refused
          const after = afterOf(e);
          e.currentTarget.classList.toggle('drop-after', after);
          e.currentTarget.classList.toggle('drop-before', !after);
        },
        ondragleave: (e) => e.currentTarget.classList.remove('drop-before', 'drop-after'),
        ondrop: (e) => {
          const drop = dragFrom < 0 && hasCueDrop(e);
          if (dragFrom < 0 && !drop) return;
          e.preventDefault();
          const i = at();
          let to = afterOf(e) ? i + 1 : i;
          if (drop) return dropCue(e, to); // a cue from another panel lands where it dropped
          if (dragFrom < to) to -= 1; // dropping below the last row now works as well
          move(dragFrom, to);
        },
      },
      fill,
      countdownBar(c),
      span({ class: 'rd-n' }, String(i0 + 1)),
      span({ class: 'rd-ico' }, ctx.ui.iconEl(iconOf(c, R.cues.list()), { size: 12 })),
      // One line: its name, where it goes, its length. What the content is, the icon says; the tooltip says it all.
      div({ class: 'rd-main' }, div({ class: 'rd-t' }, cueName(c)), target ? span({ class: 'rd-to' }, target) : null, durFlag, runFlag),
      div(
        { class: 'rd-flags' },
        problem ? span({ class: 'rd-warn', role: 'img', 'aria-label': problem, title: problem }, ctx.ui.iconEl('warning', { size: 11 })) : null,
        planFlag,
        followFlag,
      ),
      div(
        { class: 'rd-acts', ondblclick: (e) => e.stopPropagation() },
        stopBtn,
        ctx.ui.IconBtn({ class: 'rd-act fire', icon: 'play', title: t('cue.fire'), onClick: (e) => (e.stopPropagation(), fire(c)) }),
      ),
    );
    contextMenu(row, menuItems);
    runShown.set(c.id, showRun);
    refresh();
    if (renameOnMount === c.id) {
      requestAnimationFrame(() => {
        if (renameOnMount !== c.id || !row.isConnected) return; // drawn again meanwhile: that row opens it
        renameOnMount = null;
        row.scrollIntoView({ block: 'nearest' });
        rename();
      });
    }
    return row;
  };

  /** The list's own last row: adding a cue is a list action, so the button lives after the cues. */
  const AddCueRow = () =>
    button({ class: 'rd-add', title: t('cue.newTitle'), onclick: addCue }, ctx.ui.iconEl('plus', { size: 12 }), span({ class: 'rd-add-label' }, t('cue.new')));

  van.add(
    el,
    div(
      { class: 'rd-panel' },
      status,
      div({ class: 'rd-alert', role: 'status', hidden: () => !engineDown.val }, ctx.ui.iconEl('warning', { size: 12 }), t('common.backendDown')),
      div(
        {
          class: 'rd-scroll',
          // A cue dropped between rows or on the Add row / empty list appends to the end; so does a row dragged there.
          ondragover: (e) => {
            if (e.target.closest?.('.rd-cue') || (dragFrom < 0 && !hasCueDrop(e))) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = dragFrom >= 0 ? 'move' : 'copy';
          },
          ondrop: (e) => {
            if (e.target.closest?.('.rd-cue') || (dragFrom < 0 && !hasCueDrop(e))) return;
            e.preventDefault();
            if (dragFrom >= 0) move(dragFrom, items().length - 1);
            else dropCue(e, -1);
          },
        },
        () => {
          R.cues.version.val; // a backend registered a cue item: row icons and detail lines follow
          runShown.clear();
          if (!lists.val.length) return ctx.ui.Empty(t('rundown.none'));
          if (!active()) return ctx.ui.Empty(t('rundown.pick'));
          return div(
            { class: 'rd-list' },
            items().length ? div({ class: 'rd-rows' }, items().map((c, i) => Row(c, i))) : ctx.ui.Empty(t('rundown.empty')),
            AddCueRow(),
          );
        },
      ),
    ),
  );

  // ── header ──
  const picker = ctx.header.addSelect({
    title: t('rundown.select'),
    onChange: (id) => {
      ctx.kv.write('rundown/active', id);
      selection.set({ cueId: null });
    },
  });
  picker.el.classList.add('rd-picker');
  ctx.header.addButton({
    icon: 'more',
    title: t('rundown.manage'),
    onClick: (e, h) => {
      const kb = e.detail === 0;
      openMenu(
        h.el,
        [
          { icon: 'plus', label: t('rundown.newList'), onClick: newList },
          // What extensions offer as whole lists (`rundown.import`): a setlist, a playlist…
          ...R.cues.imports().map((src) => ({ icon: src.icon ?? 'upload', label: src.title, onClick: () => importFrom(src, h.el, kb) })),
          { icon: 'edit', label: t('rundown.rename'), disabled: !active(), onClick: renameList },
          { icon: 'loop', label: t('rundown.loop'), active: active()?.loop === true, disabled: !active(), onClick: toggleLoop },
          { icon: 'settings', label: t('rundown.settings'), disabled: !active(), onClick: openSettings },
          '-',
          { icon: 'trash', label: t('rundown.delete'), hold: true, disabled: !active(), onClick: deleteList },
        ],
        { fromKeyboard: kb },
      );
    },
  });
  const checkBtn = ctx.header.addButton({ icon: 'check', title: t('check.run'), disabled: true, onClick: (e) => checkShow(e.detail === 0) });
  // The time left to the next planned cue; a press holds them all (the operator runs the show by hand) or lets them go.
  const planBtn = ctx.header.addButton({ icon: 'clock', title: '', onClick: () => ctx.commands.run('rundown.hold') });
  planBtn.el.classList.add('rd-plan-hdr');
  function syncPlanned() {
    planBtn.el.hidden = !items().some((c) => c.plannedTime && c.enabled !== false);
    if (planBtn.el.hidden) return;
    const p = planned.val;
    const cue = p && items().find((c) => c.id === p.cue);
    planBtn.setActive(hold.val);
    planBtn.setIcon(hold.val ? 'pause' : 'clock');
    planBtn.setDisabled(engineDown.val);
    planBtn.setLabel(hold.val ? t('planned.held') : cue ? formatCountdown(p.at - ctx.bus.now()) : '');
    planBtn.setTitle(hold.val ? t('planned.heldTitle') : cue ? t('planned.next', { title: cueName(cue), time: formatTimeOfDay(cue.plannedTime) }) : t('planned.none'));
  }
  const planTick = setInterval(() => planned.val && !hold.val && syncPlanned(), 1000);
  ctx.addDisposer(() => clearInterval(planTick));
  // No cue count: the list itself shows how long the rundown is.
  // The promoted transport: only GO carries a label; back and reset are icons, and the next cue's title
  // is GO's tooltip (the header has no room for a second line). Back comes first, like PREV/NEXT.
  ctx.header.addSpacer();
  const backBtn = ctx.header.addButton({ icon: 'chevronLeft', title: t('rundown.backTitle'), pin: true, disabled: true, onClick: () => ctx.commands.run('rundown.back') });
  const goBtn = ctx.header.addButton({ label: 'GO', title: t('rundown.atEnd'), variant: 'go', disabled: true, onClick: () => ctx.commands.run('rundown.go') });
  goBtn.el.classList.add('rd-go-hdr');
  const stopAllBtn = ctx.header.addButton({ icon: 'stop', title: t('rundown.stopAll'), disabled: true, hold: true, onClick: () => ctx.commands.run('rundown.stop') });
  const resetBtn = ctx.header.addButton({ icon: 'arrowUp', title: t('rundown.resetTitle'), disabled: true, hold: true, onClick: () => ctx.commands.run('rundown.reset') });
  function syncTransport() {
    const down = engineDown.val;
    const i = nextIdx();
    syncPlanned();
    checkBtn.setDisabled(down || checking || !active());
    goBtn.setDisabled(down || i < 0);
    // The shortcut follows a keymap override; the dynamic target ("Next: …") stays in front of it.
    goBtn.setTitle(ctx.commands.titleFor(i >= 0 ? t('rundown.next', { title: cueName(items()[i]) }) : t('rundown.atEnd'), 'rundown.go'));
    backBtn.setDisabled(down);
    backBtn.setTitle(ctx.commands.titleFor(t('rundown.backTitle'), 'rundown.back'));
    stopAllBtn.setDisabled(down || !running.val.length);
    stopAllBtn.setTitle(ctx.commands.titleFor(t('rundown.stopAll'), 'rundown.stop'));
    resetBtn.setDisabled(down);
    resetBtn.setTitle(ctx.commands.titleFor(t('rundown.resetTitle'), 'rundown.reset'));
  }
  const offCommands = ctx.commands.onChange(syncTransport);
  function syncHeader() {
    picker.setOptions(lists.val.map((l) => ({ value: l.id, label: l.name ?? l.id })));
    if (activeId.val) picker.value = activeId.val;
    picker.el.title = active()?.name ? `${t('rundown.select')}: ${active().name}` : t('rundown.select');
    syncTransport();
  }

  /** A problem in the words of who reports it (its catalog's `check.<code>`), else the owner's own message. */
  const problemText = (p, ext = 'rundown') => {
    const key = `check.${p.code}`;
    return ownText(key, ext) == null ? (p.message ?? p.code) : translate(key, { ...p, name: extensionTitle(p.about ?? p.owner) }, ext);
  };
  /**
   * The show check: every cue's owners are asked whether they could carry it out now (rundown/@check, check.js), and
   * nothing goes on air. The cues in trouble are marked in the list, and a menu names every problem.
   */
  async function checkShow(kb) {
    const list = active();
    checking = true;
    syncTransport();
    let res;
    try {
      res = await ctx.bus.request('rundown/@check', { list: list.id }, { timeout: 30_000 });
    } catch (err) {
      return ctx.toast?.(t('error', { error: err.message }), 'error');
    } finally {
      checking = false;
      if (!disposed) syncTransport();
    }
    if (disposed || activeId.val !== list.id) return; // another rundown is on screen by now
    const next = new Map();
    for (const p of res.cues) {
      const cue = items().find((c) => c.id === p.cue);
      if (!cue) continue; // removed meanwhile
      if (!next.has(cue.id)) next.set(cue.id, { actions: JSON.stringify(cue.actions), texts: [] });
      next.get(cue.id).texts.push(problemText(p));
    }
    found.val = next;
    const show = res.show.map((p) => ({ icon: 'warning', label: problemText(p, p.extension), title: p.message ?? '' }));
    const cues = [...next].map(([id, { texts }]) => {
      const cue = items().find((c) => c.id === id);
      return { icon: 'warning', label: `${items().indexOf(cue) + 1}. ${cueName(cue)}: ${texts.join(' · ')}`, title: texts.join('\n'), onClick: () => selection.set({ cueId: id }) };
    });
    if (!show.length && !cues.length) return ctx.toast?.(t('check.ok', { n: res.checked }), 'info');
    openMenu(checkBtn.el, [...(show.length ? [{ group: t('check.show') }, ...show] : []), ...(cues.length ? [{ group: t('check.cues') }, ...cues] : [])], { fromKeyboard: kb });
  }

  async function createList(name, cues) {
    const id = idFrom(name, lists.val.map((l) => l.id), { max: 64, fallback: 'rundown' });
    try {
      await R.list.create(id, name, cues);
    } catch (err) {
      return ctx.toast?.(t('error', { error: err.message }), 'error');
    }
    await ctx.kv.write('rundown/active', id);
    return id;
  }
  /** Create a rundown with a default name and open it; rename it in place (the header select) afterwards. */
  const newList = () => {
    const base = t('rundown.newName');
    let name = base;
    for (let n = 2; lists.val.some((l) => l.name === name); n++) name = `${base} ${n}`;
    return createList(name, []);
  };
  /** Rename the active rundown in place: the list select becomes an input until Enter/Escape. */
  const renameList = () => {
    const list = active();
    if (!list) return;
    const el = picker.el;
    const input = Object.assign(document.createElement('input'), { className: 'sc-input grow', value: list.name ?? '', spellcheck: false, 'aria-label': t('rundown.nameLabel') });
    el.before(input);
    el.hidden = true;
    input.focus();
    input.select();
    let done = false;
    const finish = (commit) => {
      if (done) return;
      done = true;
      const name = input.value.trim();
      input.remove();
      el.hidden = false;
      el.focus();
      if (!commit || !name || name === list.name) return;
      if (activeId.val !== list.id) return; // the active rundown changed while the input was open
      list.name = name; // local: the echo is then identical and skips re-rendering
      syncHeader();
      R.list.patch(list.id, { name });
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        finish(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
      }
    });
    input.addEventListener('blur', () => finish(true));
  };
  /** Loop: after the last cue, GO and an automatic continue go on with the first (the engine reads `loop`). */
  const toggleLoop = () => {
    const list = active();
    if (!list) return;
    const loop = list.loop !== true;
    list.loop = loop;
    R.list.patch(list.id, { loop });
    status.textContent = t(loop ? 'rundown.loopOn' : 'rundown.loopOff', { name: list.name ?? list.id });
  };
  /** The rundown's own settings (name, loop, transition) in the Inspector (inspect/list.js). */
  const openSettings = () => {
    const list = active();
    if (list) ctx.selection.set({ kind: 'rundown.list', id: list.id });
  };
  const deleteList = () => {
    const list = active();
    if (!list) return;
    R.list.remove(list.id); // its owner deletes its cues along
    if (activeId.val === list.id) {
      const next = lists.val.find((l) => l.id !== list.id);
      ctx.kv.write('rundown/active', next ? next.id : '');
    }
  };
  /**
   * Import one list an extension offers (`"contributes": { "rundown.import": { id: { request } } }`). The endpoint
   * answers `[{ name, cues: [<cue drop payload>] }]`: each cue names the contributor's own cue item and its value,
   * so the Rundown builds the cues exactly as for a drag & drop and knows nothing about the content.
   */
  const importFrom = async (src, anchor, kb) => {
    let res;
    try {
      res = await R.request(src.request);
    } catch {
      return ctx.toast?.(t('rundown.importDown', { source: src.title }), 'error');
    }
    const lists = Array.isArray(res) ? res.filter((l) => l && Array.isArray(l.cues)) : [];
    if (!lists.length) return ctx.toast?.(t('rundown.importEmpty', { source: src.title }), 'info');
    openMenu(
      anchor,
      lists.map((l) => ({
        icon: 'list',
        label: `${l.name} (${l.cues.length})`,
        onClick: async () => {
          const cues = [];
          for (const payload of l.cues) {
            const cue = R.cueFrom(payload);
            if (cue) cues.push({ id: newCueId(cues), ...cue });
          }
          await createList(String(l.name ?? src.title), cues);
          ctx.toast?.(t('rundown.imported', { name: l.name, n: cues.length }), 'info');
        },
      })),
      { fromKeyboard: kb },
    );
  };

  syncHeader();
  requestAnimationFrame(scrollToPlayhead);
  return () => {
    disposed = true;
    offEngine();
    offSel();
    offActive();
    offLists();
    offCommands();
  };
}
