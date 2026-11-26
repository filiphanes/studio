/**
 * Rundown panel (./Rundown): the cue list with the GO transport.
 *
 *  - Header: rundown picker (the shared active list, KV rundown.active), a ⋯ menu (new rundown,
 *    import a LenVerse setlist as song cues, rename, delete), and the GO transport (the
 *    promoted GO — the next cue's title lives in its tooltip — plus back and reset).
 *  - Rows: numbered; click selects (the Cue panel follows the page-shared selection), Enter or
 *    double-click fires that cue now (jump), the row's buttons fire, toggle "continue automatically",
 *    and open the ⋯ quick menu (rename in place, enable, duplicate, remove); drag or Alt+↑/↓ reorders
 *    (including below the last row), Delete removes. A cue with no title is named by its content.
 *    The last row is Add cue: it appends an empty cue and opens it in the Cue panel.
 *    The detail line names the content (song path, verse, graphic, level); ⚠ marks an incomplete
 *    action and ⟶ the auto-continue wait. Red bar = playhead, green = next, blue = selection.
 *    The list scrolls itself to keep the next cue in view. When the engine stops answering, the list
 *    stays visible and the transport is disabled.
 *
 *  The panel is a pure editor/renderer: every change goes to KV — the list records, rundown.active,
 *  rundown.cue to fire a cue now — GO/back/reset run the engine's commands, and the engine (backend.js)
 *  owns the playhead.
 */
export const icon = 'list'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)
import { openMenu } from '@studio/ui-kit';
import { inlineEdit } from '@studio/ui-kit';
import { idFrom } from '@studio/subject';
import { cueIncomplete, detailOf, iconOf, nameOf, newCueId, rundown, selection, summaryOf } from '../common.js';

export function mount(el, ctx) {
  const { van, t } = ctx;
  const { cx } = ctx.ui;
  const { div, span, button } = van.tags;
  const R = rundown(ctx);

  const lists = van.state([]); // [{ id, name, items }] from KV rundown.list.>
  const activeId = van.state(null); // KV rundown.active
  const live = van.state(null); // KV rundown.live — the playhead
  const engineDown = van.state(!ctx.backend.online);
  const selId = van.state(null);
  const bump = van.state(0); // local cue patches suppress the KV echo; row bindings restyle on this instead
  let dragFrom = -1;
  const status = div({ class: 'visually-hidden', role: 'status' }); // one announcement per edit

  const active = () => lists.val.find((l) => l.id === activeId.val) ?? null;
  const items = () => active()?.items ?? [];
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  /** A cue's display name: its title, or one derived from its first action (see common.js). */
  const cueName = (c) => nameOf(c, t, R.cues.list());

  // Auto-activate the first list only after BOTH watches have replayed. A late list entry can arrive
  // after rundown.active and must not make the active id look stale (that would clobber a shared show).
  let activeKnown = false;
  let listsKnown = false;
  const checkAuto = () => {
    if (!activeKnown || !listsKnown || !lists.val.length || lists.val.some((l) => l.id === activeId.val)) return;
    ctx.kv.write('rundown.active', lists.val[0].id);
  };
  const offLists = ctx.kv.watch('rundown.list.>', (key, value) => {
    const id = key.slice('rundown.list.'.length);
    const cur = lists.val.find((l) => l.id === id) ?? null;
    if (cur && value && same(cur, value)) return; // our own save echoing back: keep the row nodes (focus, scroll)
    const next = new Map(lists.val.map((l) => [l.id, l]));
    if (value == null) next.delete(id);
    else next.set(id, value);
    lists.val = [...next.values()].sort((a, b) => String(a.name ?? a.id).localeCompare(String(b.name ?? b.id), undefined, { numeric: true }));
    checkAuto();
  });
  const offActive = ctx.kv.watch('rundown.active', (_k, v) => {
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
  ctx.kv.watch('rundown.live', (_k, v) => {
    live.val = v ?? null;
    syncTransport(); // the next cue changed: GO's target and enabled state follow
    requestAnimationFrame(scrollToPlayhead); // keep the next cue in view without hunting for the red bar
  });

  // A crash mid-show disables GO but leaves the cue list visible; a restart re-enables it without a reload.
  const offEngine = ctx.backend.onChange((up) => {
    engineDown.val = !up;
    syncTransport();
  });
  const offSel = selection.on((s) => (selId.val = s.cueId ?? null));

  // ── playhead math (on the local mirror of the list; the engine is authoritative) ──
  const liveIdx = () => {
    if (!live.val || live.val.list !== activeId.val) return -1;
    const arr = items();
    const i = arr.findIndex((x) => x.id === live.val.cue);
    if (i >= 0 || !live.val.cue) return i;
    return Number.isInteger(live.val.index) && live.val.index >= 0 && live.val.index < arr.length ? live.val.index : -1;
  };
  const nextIdx = () => {
    const arr = items();
    for (let i = liveIdx() + 1; i < arr.length; i++) if (arr[i]?.enabled !== false) return i;
    return -1;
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
  const reorderDom = (update) => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return update();
    if (rowsEl()?.startViewTransition) rowsEl().startViewTransition(update);
    else if (document.startViewTransition) document.startViewTransition(update);
    else update();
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
    const arr = items();
    if (from < 0 || from >= arr.length || to < 0 || to >= arr.length || from === to) return;
    const [c] = arr.splice(from, 1);
    arr.splice(to, 0, c);
    const order = arr.map((x) => x.id);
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
    R.mutate(activeId.val, (rec) => {
      const i = rec.items.findIndex((x) => x.id === c.id);
      if (i < 0) return null;
      const [x] = rec.items.splice(i, 1);
      const beforeId = order[order.indexOf(c.id) + 1];
      const j = beforeId ? rec.items.findIndex((y) => y.id === beforeId) : -1;
      if (j >= 0) rec.items.splice(j, 0, x);
      else rec.items.push(x);
      return rec;
    });
  };
  const removeAt = (i) => {
    const arr = items();
    if (i < 0 || i >= arr.length) return;
    const c = arr[i];
    if (live.val?.list === activeId.val && liveIdx() === i && !confirm(t('cue.confirmDeleteLive', { title: cueName(c) }))) return;
    const fallback = arr[i + 1] ?? arr[i - 1] ?? null;
    arr.splice(i, 1);
    const node = rows()[i];
    const next = node?.nextElementSibling ?? node?.previousElementSibling;
    reorderDom(() => {
      node?.remove();
      renumber();
    });
    next?.focus();
    status.textContent = t('cue.removed', { title: cueName(c), total: arr.length });
    if (selId.val === c.id) selection.set({ cueId: fallback?.id ?? null });
    R.mutate(activeId.val, (rec) => {
      const j = rec.items.findIndex((x) => x.id === c.id);
      if (j >= 0) rec.items.splice(j, 1);
      return rec;
    });
  };
  /** Patch one cue by id: locally (the rows we already have) and through the queue (the bucket copy). */
  const patchCueById = (id, patch) => {
    const c = items().find((x) => x.id === id);
    if (c) Object.assign(c, patch);
    bump.val++; // rows read this in their class bindings: enable/disable restyles at once
    R.mutate(activeId.val, (rec) => {
      const x = rec.items.find((y) => y.id === id);
      if (!x) return null; // the cue vanished elsewhere: decline the write
      Object.assign(x, patch);
      return rec;
    });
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
    R.mutate(activeId.val, (rec) => {
      const j = rec.items.findIndex((x) => x.id === source.id);
      if (j < 0) return null;
      rec.items.splice(j + 1, 0, c);
      return rec;
    });
    selection.set({ cueId: c.id });
    status.textContent = t('cue.added', { title: cueName(c) });
  };
  const addCue = () => {
    if (!active()) return;
    const c = { id: newCueId(items()), actions: [] }; // no title: the row derives one, the Cue panel starts empty
    R.mutate(activeId.val, (rec) => (rec.items.push(c), rec));
    selection.set({ cueId: c.id }); // the Cue panel opens it when the watch echoes
    status.textContent = t('cue.added', { title: cueName(c) });
  };

  /** Fire a cue now: a write of the parameter rundown.cue (a write is a take: the engine fires it). */
  const fire = (c) => {
    if (engineDown.val) return ctx.toast?.(t('common.backendDown'), 'error');
    ctx.kv.write('rundown.cue', c.id, { message: (err) => t('error', { error: err.message }) });
    status.textContent = t('cue.fired', { title: cueName(c) });
  };

  /** The follow marker: an arrow plus the wait, never a badge that competes with the playhead colors. */
  const followOf = (c) => {
    const ms = Math.max(0, Number(c.postWait) || 0);
    const wait = !ms ? '' : ms < 1000 ? `${ms}ms` : ms % 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms / 1000}s`;
    return { wait, title: ms ? t('cue.followAfter', { ms }) : t('cue.follow') };
  };
  const rowLabel = (row, n) => {
    const title = row.querySelector('.rd-t')?.textContent ?? '';
    const detail = row.querySelector('.rd-s')?.textContent ?? '';
    row.setAttribute('aria-label', [String(n), title, detail, row.dataset.flags].filter(Boolean).join('. '));
  };

  // ── rows ──
  const Row = (c, i0) => {
    let row;
    const idx = () => (row ? rows().indexOf(row) : i0);
    const at = () => items().findIndex((x) => x.id === c.id);
    const detail = detailOf(c, t, R.cues.list());
    const tech = summaryOf(c);
    const incomplete = cueIncomplete(c);
    const followTitle = () => (c.continue === 'follow' ? `${followOf(c).title} · ${t('cue.followOff')}` : t('cue.follow'));
    const tooltip = () =>
      [cueName(c), tech, followTitle(), incomplete ? t('cue.incompleteCue') : '', !(c.actions ?? []).length ? t('cue.noteHint') : ''].filter(Boolean).join('\n');
    const classes = () => {
      bump.val; // re-evaluate when a cue was patched locally (the echo is suppressed to keep row nodes)
      return cx(
        'rd-cue',
        c.enabled === false && 'off',
        selId.val === c.id && 'sel',
        liveIdx() >= 0 && at() === liveIdx() && 'onair',
        at() >= 0 && at() === nextIdx() && 'up',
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
    const quickMenu = (e) =>
      openMenu(
        e.currentTarget,
        [
          { icon: '▶', label: t('cue.fire'), onClick: () => fire(c) },
          { icon: '✎', label: t('cue.rename'), onClick: rename },
          { icon: c.enabled === false ? '◉' : '◌', label: c.enabled === false ? t('cue.enable') : t('cue.disable'), onClick: () => patchCueById(c.id, { enabled: c.enabled === false }) },
          { icon: '⧉', label: t('cue.duplicate'), onClick: () => duplicate(idx()) },
          '-',
          { icon: '✕', label: t('cue.remove'), onClick: () => removeAt(idx()) },
        ],
        { fromKeyboard: e.detail === 0 },
      );
    const afterOf = (e) => {
      const r = e.currentTarget.getBoundingClientRect();
      return e.clientY > r.top + r.height / 2;
    };
    // "Continue automatically" is a toggle in the row (the Cue panel keeps only its wait); the row's own
    // buttons stay visible, so the control is reachable without hovering.
    const followBtn = ctx.ui.IconBtn({
      class: 'rd-act follow',
      icon: 'follow',
      title: followTitle(),
      onClick: (e) => {
        e.stopPropagation();
        const follow = c.continue !== 'follow';
        patchCueById(c.id, { continue: follow ? 'follow' : 'manual' });
        refresh();
        status.textContent = t(follow ? 'cue.followSet' : 'cue.followUnset', { title: cueName(c) });
      },
    });
    const followFlag = span({ class: 'rd-follow', role: 'img' });
    function refresh() {
      if (!row) return;
      const follow = c.continue === 'follow' ? followOf(c) : null;
      followBtn.classList.toggle('on', !!follow);
      followBtn.setAttribute('aria-pressed', String(!!follow));
      followBtn.title = followTitle();
      followBtn.setAttribute('aria-label', followTitle());
      followFlag.hidden = !follow;
      followFlag.title = follow?.title ?? '';
      followFlag.setAttribute('aria-label', follow?.title ?? '');
      followFlag.textContent = follow ? `⟶${follow.wait ? ` ${follow.wait}` : ''}` : '';
      const flags = [incomplete ? t('cue.incompleteCue') : '', follow?.title ?? ''].filter(Boolean).join('. ');
      if (flags) row.dataset.flags = flags;
      else delete row.dataset.flags;
      row.title = tooltip();
      rowLabel(row, idx() + 1);
    }
    row = div(
      {
        class: classes,
        tabindex: '0',
        title: tooltip(),
        onclick: () => selection.set({ cueId: c.id }),
        ondblclick: (e) => {
          if (!e.target.closest?.('input, textarea, select')) fire(c); // renaming: a double-click selects text
        },
        onkeydown: (e) => {
          if (e.target.closest?.('.rd-act')) return; // the row's buttons keep their own keys
          if (e.key === 'Enter') fire(c);
          else if (e.altKey && e.key === 'ArrowUp') move(idx(), idx() - 1);
          else if (e.altKey && e.key === 'ArrowDown') move(idx(), idx() + 1);
          else if (e.key === 'Delete' || e.key === 'Backspace') removeAt(idx());
          else if (e.key === 'ArrowDown') row.nextElementSibling?.focus();
          else if (e.key === 'ArrowUp') row.previousElementSibling?.focus();
          else return;
          e.preventDefault();
        },
        ondragstart: (e) => {
          dragFrom = idx();
          e.dataTransfer.actionAllowed = 'move';
          e.dataTransfer.setData('text/plain', c.id);
          e.currentTarget.classList.add('dragging');
        },
        ondragend: (e) => {
          e.currentTarget.classList.remove('dragging');
          el.querySelectorAll('.drop-before, .drop-after').forEach((x) => x.classList.remove('drop-before', 'drop-after'));
          dragFrom = -1;
        },
        ondragover: (e) => {
          if (dragFrom < 0) return;
          e.preventDefault();
          e.dataTransfer.dropAction = 'move'; // Safari rejects drops without a matching dropAction
          const after = afterOf(e);
          e.currentTarget.classList.toggle('drop-after', after);
          e.currentTarget.classList.toggle('drop-before', !after);
        },
        ondragleave: (e) => e.currentTarget.classList.remove('drop-before', 'drop-after'),
        ondrop: (e) => {
          if (dragFrom < 0) return;
          e.preventDefault();
          const i = idx();
          let to = afterOf(e) ? i + 1 : i;
          if (dragFrom < to) to -= 1; // dropping below the last row now works as well
          move(dragFrom, to);
        },
      },
      span({ class: 'rd-n' }, String(i0 + 1)),
      span({ class: 'rd-ico' }, ctx.ui.iconEl(iconOf(c, R.cues.list()), { size: 12 })),
      div({ class: 'rd-main' }, div({ class: 'rd-t' }, cueName(c)), detail ? div({ class: 'rd-s' }, detail) : null),
      div(
        { class: 'rd-flags' },
        incomplete ? span({ class: 'rd-warn', role: 'img', 'aria-label': t('cue.incompleteCue'), title: t('cue.incompleteCue') }, ctx.ui.iconEl('warning', { size: 11 })) : null,
        followFlag,
      ),
      div(
        { class: 'rd-acts', ondblclick: (e) => e.stopPropagation() },
        followBtn,
        ctx.ui.IconBtn({ class: 'rd-act fire', icon: 'play', title: t('cue.fire'), onClick: (e) => (e.stopPropagation(), fire(c)) }),
        ctx.ui.IconBtn({ class: 'rd-act more', icon: 'more', title: t('cue.menu'), onClick: (e) => (e.stopPropagation(), quickMenu(e)) }),
      ),
    );
    refresh();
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
        { class: 'rd-scroll' },
        () => {
          R.cues.version.val; // a backend registered a cue item: row icons and detail lines follow
          if (!lists.val.length) return div({ class: 'rd-hint' }, t('rundown.none'));
          if (!active()) return div({ class: 'rd-hint' }, t('rundown.pick'));
          return div(
            { class: 'rd-list' },
            items().length ? div({ class: 'rd-rows' }, items().map((c, i) => Row(c, i))) : div({ class: 'rd-hint' }, t('rundown.empty')),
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
      ctx.kv.write('rundown.active', id);
      selection.set({ cueId: null });
    },
  });
  picker.el.classList.add('rd-picker');
  ctx.header.addButton({
    icon: '⋯',
    title: t('rundown.manage'),
    onClick: (e, h) => {
      const kb = e.detail === 0;
      openMenu(
        h.el,
        [
          { icon: '＋', label: t('rundown.newList'), onClick: newList },
          { icon: '⇪', label: t('rundown.import'), onClick: () => importSetlist(h.el, kb) },
          { icon: '✎', label: t('rundown.rename'), disabled: !active(), onClick: renameList },
          '-',
          { icon: '✕', label: t('rundown.delete'), disabled: !active(), onClick: deleteList },
        ],
        { fromKeyboard: kb },
      );
    },
  });
  // No cue count: the list itself shows how long the rundown is.
  // The promoted transport: only GO carries a label; back and reset are icons, and the next cue's title
  // is GO's tooltip (the header has no room for a second line).
  const goBtn = ctx.header.addButton({ label: 'GO', title: t('rundown.atEnd'), disabled: true, onClick: () => ctx.commands.run('rundown.go') });
  goBtn.el.classList.add('rd-go-hdr');
  const backBtn = ctx.header.addButton({ icon: 'chevronLeft', title: t('rundown.backTitle'), disabled: true, onClick: () => ctx.commands.run('rundown.back') });
  const resetBtn = ctx.header.addButton({ icon: 'arrowUp', title: t('rundown.resetTitle'), disabled: true, onClick: () => ctx.commands.run('rundown.reset') });
  function syncTransport() {
    const down = engineDown.val;
    const i = nextIdx();
    goBtn.setDisabled(down || i < 0);
    goBtn.setTitle(i >= 0 ? t('rundown.next', { title: cueName(items()[i]) }) : t('rundown.atEnd'));
    backBtn.setDisabled(down);
    resetBtn.setDisabled(down);
  }
  function syncHeader() {
    picker.setOptions(lists.val.map((l) => ({ value: l.id, label: l.name ?? l.id })));
    if (activeId.val) picker.value = activeId.val;
    picker.el.title = active()?.name ? `${t('rundown.select')}: ${active().name}` : t('rundown.select');
    syncTransport();
  }
  const offHeader = ctx.kv.watch('rundown.list.>', () => syncHeader());

  async function createList(name, cues) {
    const id = idFrom(name, lists.val.map((l) => l.id), { max: 64, fallback: 'rundown' });
    await ctx.kv.write(`rundown.list.${id}`, { id, name, items: cues });
    await ctx.kv.write('rundown.active', id);
    return id;
  }
  const newList = async () => {
    const name = prompt(t('rundown.promptName'))?.trim();
    if (name) await createList(name, []);
  };
  const renameList = async () => {
    const list = active();
    if (!list) return;
    const name = prompt(t('rundown.promptRename'), list.name ?? '')?.trim();
    if (!name || name === list.name) return;
    list.name = name; // local: the echo is then identical and skips re-rendering
    syncHeader();
    R.mutate(activeId.val, (rec) => ((rec.name = name), rec));
  };
  const deleteList = async () => {
    const list = active();
    if (!list) return;
    if (!confirm(t('rundown.confirmDelete', { name: list.name ?? list.id }))) return;
    await ctx.kv.write(`rundown.list.${list.id}`, undefined);
    if (activeId.val === list.id) {
      const next = lists.val.find((l) => l.id !== list.id);
      await ctx.kv.write('rundown.active', next ? next.id : '');
    }
  };
  const importSetlist = async (anchor, kb) => {
    let res;
    try {
      res = await R.request('lyrics.lists');
    } catch {
      return ctx.toast?.(t('cue.lyricsDown'), 'error');
    }
    if (!Array.isArray(res) || !res.length) return ctx.toast?.(t('cue.noSetlists'), 'info');
    openMenu(
      anchor,
      res.map((l) => ({
        icon: '☰',
        label: `${l.name} (${l.songs?.length ?? 0})`,
        onClick: async () => {
          const used = new Set();
          const cues = (l.songs ?? []).map((s) => {
            let id;
            do id = `c-${Math.random().toString(36).slice(2, 8)}`;
            while (used.has(id));
            used.add(id);
            // A song cue: load the song, then take its first verse (two parameter writes, in order).
            const actions = [
              { address: 'lyrics.song', value: s.path },
              { address: 'lyrics.index', value: 0 },
            ];
            return { id, title: s.title || s.path, actions };
          });
          await createList(l.name, cues);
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
    offHeader();
  };
}
