/**
 * Rundown panel (./Rundown): the cue list with the GO transport.
 *
 *  - Header: rundown picker (the shared active list, KV rundown/active), a ⋯ menu (new rundown,
 *    import a setlist as song cues, rename, delete), and the GO transport (the
 *    promoted GO — the next cue's title lives in its tooltip — plus back and reset).
 *    The View menu shows or hides the numbers and the icons, and sets the height of the rows; like the folded groups,
 *    that is this panel's own view (ctx.state).
 *  - Rows: numbered; click selects (the Inspector follows the layout's selection), Enter or double-click
 *    fires that cue now (jump), the row's play button fires, and its context menu (right-click, a long press on
 *    touch, or the menu key) offers fire, rename, enable, duplicate, continue automatically and remove; drag or Alt+↑/↓ reorders
 *    (including below the last row), Delete removes. A cue dropped from another panel (the
 *    Library, a lighting cue) is inserted where it lands. A cue with no title
 *    is named by its content.
 *    The last row is Add cue: it appends an empty cue — a note until it gets actions — selects it for the
 *    Inspector and opens its name for typing.
 *    A picture or a clip has its thumbnail as its icon. The detail line names the content (song path, verse, graphic, level); the duration (10h11m12) is
 *    the cue's own or, dimmed, its media file's length; ⚠ marks an incomplete action and ⟶ the
 *    auto-continue wait. Red = running (its content is still on air; any number of cues), green = what GO fires
 *    next, blue = selection. A running row fills as its clip or its own duration goes, shows the time gone and left
 *    in place of the duration, and has ■; the header's ■ (a second click confirms) stops them all.
 *    A planned cue shows the time it fires by itself; the header counts down to the next one and holds them.
 *  - Groups (../groups.js): a group's subcues are set in under it, numbered 3.1, 3.2…, and folded away with its chevron
 *    (or ←/→; what is folded is this panel's own view); the icon beside it says how the group runs. A cue dropped
 *    on the middle of a group's row goes into it, picture, video and sound files from the computer are uploaded and become
 *    its subcues, and its + does both. A group has ■ in its row, one that plays by itself ‹ › as well, dimmed
 *    while there is nothing to stop or step. Its row fills as its subcues go: a group that plays by itself over all of them,
 *    any other with the running one that has the longest to go.
 *    The list scrolls itself to keep the next cue in view. When the engine stops answering, the list
 *    stays visible and the transport is disabled.
 *
 *  The panel is a pure editor/renderer: it renders from KV and asks the backend to change the list — field edits
 *  merge the cue's key, compound edits (add, move, remove, duplicate, list create/delete) are backend requests, and
 *  the backend writes the placed cues. rundown/active and rundown/cue (fire now) are parameters; GO/back/reset run
 *  the engine's commands, and the engine (backend.js) owns the playhead.
 */
export const icon = 'list'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'sequence';
import { openMenu } from '@studio/ui-kit';
import { contextMenu, cueDrop, hasCueDrop, inlineEdit } from '@studio/ui-kit';
import { extensionTitle } from '@studio/extensions';
import { ownText, t as translate } from '@studio/i18n';
import { mediaElapsed, mediaEnded, mediaKindOfFile, mediaLimit } from '@studio/media-channel';
import { knownDuration, mediaMissing, probeDuration } from '@studio/media-play';
import { mediaThumb } from '@studio/media-thumb';
import { DEFAULT_TRANSITION_SECONDS } from '@studio/rundown-format';
import { formatLength, formatRunningTime, formatTimeOfDay } from '@studio/schema-form';
import { onAirOf } from '../cues.js';
import { groupOf, holdOf, isGroup, nextIndex, roundOf, subcuesOf } from '../groups.js';
import { addressOfAction, clipLength, cueIncomplete, cueItemFor, cueSelection, detailOf, formatCountdown, formatWait, iconOf, mediaOfCue, nameOf, ownDuration, rundown, summaryOf, targetOf, targetsOfAction } from '../common.js';

const SIZES = ['compact', 'normal', 'large']; // the heights of a row (common.js CSS)
const PRESS_MS = 1000; // how long a pointer held down keeps the list as it is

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
  const playing = van.state([]); // KV rundown/groups — the groups that play by themselves, and the subcue each is at
  const folded = van.state(new Set(ctx.state.get().folded ?? [])); // the ids of the groups folded in this panel
  const viewOf = ({ numbers, icons, size }) => ({ numbers: numbers !== false, icons: icons !== false, size: SIZES.includes(size) ? size : 'normal' });
  const view = van.state(viewOf(ctx.state.get())); // what the rows show in this panel, and how tall they are
  const planned = van.state(null); // KV rundown/planned — the next planned cue and when it fires
  const hold = van.state(false); // KV rundown/hold — planned cues wait
  const engineDown = van.state(!ctx.backend.online);
  const selId = van.state(selection.get().cueId);
  let renameOnMount = null; // the id of a cue just added with the Add row: its name opens for typing once it renders
  const status = div({ class: 'visually-hidden', role: 'status' }); // one announcement per edit
  let checking = false; // a show check is under way
  const found = van.state(new Map()); // the last show check: cue id → { actions (as checked), texts }

  const active = () => lists.val.find((l) => l.id === activeId.val) ?? null;
  const items = () => active()?.items ?? [];
  const groupIn = (c) => groupOf(items(), c);
  /** The kind of picture a cue shows: 'image', 'video' (a frame of it), or null. */
  const pictureOf = (c) => ['image', 'video'].find((kind) => kind === mediaKindOfFile(mediaOfCue(c, R.cues.list()))) ?? null;
  const subcues = (c) => subcuesOf(items(), c);
  /** Whether a cue plays by itself in its group: how it goes on is the group's business. */
  const isPlayed = (c) => groupIn(c)?.group === 'playlist';
  const isHidden = (c) => !!c?.parent && folded.val.has(c.parent);
  /** The number a row shows: 3, and 3.2 for a subcue. */
  const numberOf = (c) => {
    const n = (cues, x) => cues.indexOf(x) + 1;
    const top = items().filter((x) => !x.parent);
    const group = groupIn(c);
    return group ? `${n(top, group)}.${n(subcues(group), c)}` : String(n(top, c));
  };
  const fold = (id, on) => {
    const next = new Set(folded.val);
    if (on) next.add(id);
    else next.delete(id);
    folded.val = next;
    ctx.state.set({ folded: [...next].filter((x) => lists.val.some((l) => l.items.some((c) => c.id === x))) });
  };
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
  const showLists = (next) => {
    lists.val = next;
    syncHeader();
    checkAuto();
    tryOpenRename();
  };
  // A click is a press and a release on the same element. A press on another row ends a rename, whose echo is back before the
  // release: rows drawn again in between would lose the click, so while the pointer is down the list waits (PRESS_MS at most).
  let pressed = null; // the timer of a press
  let waiting = null; // the lists that came meanwhile
  const released = () => {
    if (!pressed) return;
    clearTimeout(pressed);
    pressed = null;
    setTimeout(() => {
      if (pressed || disposed || !waiting) return;
      const next = waiting;
      waiting = null;
      showLists(next);
    }); // after the click
  };
  const onPress = () => {
    clearTimeout(pressed);
    pressed = setTimeout(released, PRESS_MS);
  };
  el.addEventListener('pointerdown', onPress, true);
  for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, released, true);
  ctx.addDisposer(() => {
    clearTimeout(pressed);
    el.removeEventListener('pointerdown', onPress, true);
    for (const type of ['pointerup', 'pointercancel']) window.removeEventListener(type, released, true);
  });
  const offLists = R.watch((next) => (pressed ? (waiting = next) : showLists(next)));
  const offActive = ctx.kv.watch('rundown/active', (_k, v) => {
    const before = activeId.val;
    activeId.val = typeof v === 'string' ? v : null;
    if (before !== null && before !== activeId.val) selection.set({ cueId: null }); // the selection belongs to the list on screen
    syncHeader();
    requestAnimationFrame(scrollToPlayhead); // a switched rundown starts at its playhead, not an old scroll position
  });
  let disposed = false;
  Promise.all([offActive.ready, offLists.ready])
    .then(() => {
      if (disposed) return;
      activeKnown = listsKnown = true;
      checkAuto();
      // The selected cue was picked in the list that was on screen then.
      const { cueId } = selection.get();
      if (cueId && !lists.val.find((l) => l.id === activeId.val)?.items?.some((c) => c.id === cueId)) selection.set({ cueId: null });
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
  ctx.kv.watch('rundown/groups', (_k, v) => {
    playing.val = Array.isArray(v) ? v : [];
    for (const show of runShown.values()) show();
  });
  // `rawVal` in playOf and runOf: rows read them while the list is drawn, which would tie the whole list to every GO. The
  // watches above bring the rows up to date (runShown), and a row's classes name both states themselves.
  /** The playing state of a group: { cue, followAt, followDuration, paused, left }, or null. */
  const playOf = (group) => (group && playing.rawVal.find((g) => g.group === group.id && g.list === activeId.val)) ?? null;
  const runShown = new Map(); // cue id → its row shows whether and how far it runs

  const runOf = (id) => running.rawVal.find((r) => r.cue === id && r.list === activeId.val) ?? null;
  const runTick = setInterval(() => {
    const ids = new Set(); // what runs, and the groups it is in
    for (const r of running.val) if (r.list === activeId.val) ids.add(r.cue).add(items().find((c) => c.id === r.cue)?.parent);
    for (const g of playing.val) if (g.list === activeId.val) ids.add(g.group);
    for (const id of ids) runShown.get(id)?.();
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

  // ── playhead math (on the KV list; the engine is authoritative) ──
  // One memoized pass per state change: each row's class binding then compares ids (O(1)) instead of
  // scanning the cue array several times for every row.
  let playheadCache = null;
  const playhead = () => {
    const key = [lists.val, activeId.val, live.val];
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
    const next = active() ? nextIndex(active(), liveIndex) : -1; // the engine's own rule (groups.js)
    playheadCache = {
      key,
      grouped: arr.some(isGroup), // the rows leave room for a group's chevron beside its icon
      pics: new Set(arr.filter(pictureOf).map((x) => x.parent ?? '')), // where a cue has a thumbnail: its group, or '' for the list
      liveIndex,
      liveId: liveIndex >= 0 ? arr[liveIndex]?.id ?? null : null,
      nextIndex: next,
      nextId: next >= 0 ? arr[next]?.id ?? null : null,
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

  const rowsEl = () => el.querySelector('.rd-rows');
  const rows = () => [...(rowsEl()?.children ?? [])];
  /** What the undo history calls a cue edit: the schema's word for a cue and the cue's own title. */
  const cueUndoTitle = (title) => [t('schemas.list.cues'), typeof title === 'string' ? title.trim() : ''].filter(Boolean).join(' ');
  const listUndoTitle = (name) => [t('schemas.list'), String(name ?? '').trim()].filter(Boolean).join(' ');

  const leaving = new Set(); // the cues this panel is removing
  /**
   * Every change draws the rows again, and the one with the focus would lose it: Alt+↓ would move a cue once. Called before the
   * rows are drawn; afterwards the row of the same cue has the focus, or for one removed here the row in its place.
   */
  function keepFocus() {
    const row = document.activeElement;
    const i = row?.classList?.contains('rd-cue') ? rows().indexOf(row) : -1;
    if (i < 0) return;
    const id = row.dataset.cue;
    queueMicrotask(() => {
      if (row.isConnected || disposed || document.activeElement !== document.body) return;
      const now = rows();
      let next = now.find((x) => x.dataset.cue === id);
      if (!next && leaving.has(id)) next = now.slice(i).find((x) => x.offsetHeight) ?? now.slice(0, i).findLast((x) => x.offsetHeight);
      next?.focus({ preventScroll: true });
    });
  }

  /** Keep the next cue in view while the show moves; never fight an inline field being edited. */
  function scrollToPlayhead() {
    if (dragged) return;
    const focus = document.activeElement;
    if (focus && el.contains(focus) && focus.closest?.('.rd-rows') && /^(INPUT|TEXTAREA|SELECT)$/.test(focus.tagName)) return;
    const i = nextIdx() >= 0 ? nextIdx() : liveIdx();
    const c = items()[i];
    rows()[isHidden(c) ? items().indexOf(groupIn(c)) : i]?.scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }

  /** The cue after `c` among those it is with: the subcues of its group, or the cues of the list. */
  const siblingAfter = (c) => {
    const peers = items().filter((x) => (x.parent ?? null) === (c.parent ?? null));
    return peers[peers.findIndex((x) => x.id === c.id) + 1] ?? null;
  };
  /**
   * A cue as the list has it now, or null: a menu left open or a drag under way still holds the record it began with, and
   * another station's edit has replaced that since. Every action on a cue starts here.
   */
  const current = (c) => (c && items().find((x) => x.id === c.id)) ?? null;
  /** Open a cue's name for typing in its row. */
  function renameInRow(c, row) {
    inlineEdit(row?.querySelector('.rd-t'), {
      value: c.title ?? '',
      allowEmpty: true,
      onCommit: (v) => {
        const titleEl = row?.querySelector('.rd-t');
        if (titleEl) titleEl.textContent = nameOf({ ...c, title: v }, t, R.cues.list()); // an emptied name falls back to the derived one
        patchCueById(c.id, { title: v });
      },
    });
  }
  let renameRaf = 0;
  /** Open the name of a cue just added once its row is on screen (the KV echo may arrive before or after the reply). */
  function tryOpenRename() {
    if (!renameOnMount || renameRaf || disposed) return;
    renameRaf = requestAnimationFrame(() => {
      renameRaf = 0;
      const id = renameOnMount;
      if (!id || disposed) return;
      const i = items().findIndex((x) => x.id === id);
      const row = rows()[i];
      if (!row) return;
      renameOnMount = null;
      row.scrollIntoView({ block: 'nearest' });
      renameInRow(items()[i], row);
    });
  }
  /** Move a cue, a group with its subcues, to a place; the backend writes the keys, KV redraws the list. */
  const moveTo = (cue, spot) => {
    const c = current(cue);
    if (!c || !activeId.val) return;
    const listId = activeId.val;
    const title = cueName(c);
    let target;
    let parent = null;
    if (Number.isInteger(spot.delta)) target = { delta: spot.delta };
    else {
      parent = spot.parent ?? null;
      if (parent && (isGroup(c) || !current({ id: parent }))) return;
      const before = spot.before?.id === c.id ? siblingAfter(c) : current(spot.before);
      if (parent === (c.parent ?? null) && (before?.id ?? null) === (siblingAfter(c)?.id ?? null)) return; // it is there
      target = { parent, before: before?.id ?? null };
    }
    return R.cue.move(listId, c.id, target, cueUndoTitle(c.title)).then((res) => {
      if (res?.moved) {
        if (res.n != null) status.textContent = t('cue.moved', { title, n: res.n, total: res.total });
        if (parent) fitLength({ ...c, parent });
      }
      return res;
    });
  };
  /** Alt+↑/↓: the backend moves the cue one place up or down; past the end of its group, out of it. */
  const step = (cue, delta) => moveTo(cue, { delta });
  /** ↑/↓: the focus and the selection go together, so Enter and Delete act on the cue the Inspector shows. */
  const selectAt = (i, delta = 1) => {
    while (isHidden(items()[i])) i += delta;
    const c = items()[i];
    if (!c) return;
    rows()[i]?.focus();
    selection.set({ cueId: c.id });
  };
  const removeCue = async (cue) => {
    const c = current(cue);
    // No dialog, also for the live cue: the backend removes the cue (and a group's subcues) and the next cue takes over at once.
    if (!c || !activeId.val) return;
    const listId = activeId.val;
    const arr = items();
    const at = arr.indexOf(c);
    if (at < 0) return;
    const n = 1 + subcues(c).length;
    const fallback = arr[at + n] ?? arr[at - 1] ?? null;
    if (selId.val === c.id || c.id === arr.find((x) => x.id === selId.val)?.parent) selection.set({ cueId: fallback?.id ?? null });
    const title = cueName(c);
    leaving.add(c.id);
    const res = await R.cue.remove(listId, c.id, cueUndoTitle(c.title));
    setTimeout(() => leaving.delete(c.id), 1000); // the rows may be drawn after the reply
    if (res) status.textContent = t('cue.removed', { title, total: arr.length - n });
  };
  /** Patch one cue by id: a parameter request its owner applies; KV redraws the rows. */
  const patchCueById = (id, patch) => {
    if (!activeId.val || !items().some((x) => x.id === id)) return;
    return R.cue.patch(activeId.val, id, patch);
  };
  const duplicate = async (cue) => {
    const c = current(cue);
    if (!c || !activeId.val) return;
    const copyTitle = c.title ? t('cue.copyOf', { title: c.title }) : undefined;
    const res = await R.cue.duplicate(activeId.val, c.id, copyTitle, cueUndoTitle(copyTitle));
    if (res) selection.set({ cueId: res.id });
  };
  /** An empty cue, no title: the row derives one, the cue editor starts empty. */
  const addCue = async (spot = {}) => {
    if (!active()) return;
    const listId = activeId.val;
    const before = spot.before?.id ? current(spot.before) : null;
    if (spot.parent) fold(spot.parent, false);
    const res = await R.cue.add(listId, { actions: [] }, { parent: spot.parent ?? null, before: before?.id ?? null, undoTitle: cueUndoTitle() });
    if (!res) return;
    selection.set({ cueId: res.id });
    renameOnMount = res.id; // a note is mostly its name: type it at once (Escape keeps the derived one)
    tryOpenRename();
    status.textContent = t('cue.added', { title: t('cue.newDefault') });
    fitLength({ ...items().find((x) => x.id === res.id), ...res });
  };

  // ── groups ──
  const GROUP_ICON = { step: 'list', playlist: 'playlist', together: 'tiles' };
  /** A new group; one that plays by itself goes round and round, one picture fading into the next, like a slideshow. */
  const newGroup = (mode) => ({ group: mode, ...(mode === 'playlist' ? { loop: true, transition: 'fade', transitionDuration: DEFAULT_TRANSITION_SECONDS } : {}), actions: [] });
  const groupMenu = (make) => Object.entries(GROUP_ICON).map(([mode, icon]) => ({ icon, label: t(`group.${mode}`), title: t(`group.${mode}.hint`), onClick: () => make(newGroup(mode)) }));
  const addGroup = (e) =>
    openMenu(
      e.currentTarget,
      groupMenu(async (group) => {
        if (!activeId.val) return;
        const listId = activeId.val;
        const res = await R.cue.add(listId, group, { undoTitle: cueUndoTitle(group.title) });
        if (!res) return;
        selection.set({ cueId: res.id });
        renameOnMount = res.id;
        tryOpenRename();
        status.textContent = t('cue.added', { title: nameOf(group, t, R.cues.list()) });
      }),
      { fromKeyboard: e.detail === 0 },
    );
  const wrap = async (c, group) => {
    const res = await R.cue.add(activeId.val, group, { before: c.id });
    if (res) await R.cue.move(activeId.val, c.id, { parent: res.id });
  };
  /** Its subcues take its place in the list. */
  const ungroup = async (group) => {
    const g = current(group);
    if (!g || !activeId.val) return;
    const after = siblingAfter(g);
    for (const sub of subcues(g)) await R.cue.move(activeId.val, sub.id, { parent: null, before: after?.id ?? null });
    await removeCue(g);
  };
  /** A clip in a group that plays by itself needs its length: the engine cannot read it from the file. */
  async function fitLength(c) {
    const url = isPlayed(c) && !ownDuration(c) ? mediaOfCue(c, R.cues.list()) : null;
    if (!['video', 'audio'].includes(mediaKindOfFile(url))) return;
    const secs = clipLength(c, await probeDuration(url), R.cues.list());
    if (secs > 0 && !disposed && !ownDuration(c)) patchCueById(c.id, { duration: Math.round(secs * 1000) / 1000 });
    for (const show of runShown.values()) show();
  }

  // ── files from the computer ──
  /** The cue item that plays a file, and where its extension keeps them (`files` of the contribution). */
  const fileItem = () => R.cues.list().find((item) => item.files?.in) ?? null;
  /** The channel the others of a group go to, so a new picture joins them. */
  const channelOf = (parent, item) => {
    for (const c of items().filter((x) => parent && x.parent === parent)) {
      for (const action of c.actions ?? []) {
        if (cueItemFor(addressOfAction(action), [item])) return targetsOfAction(action, [item])?.targets.find((x) => x.name === 'channel')?.value ?? undefined;
      }
    }
    return undefined;
  };
  /**
   * Upload files and make a cue of each, in the order of their names. A file the store has already (its name and size) is
   * used as it is; another one of the same name gets a new name, since a cue elsewhere may play the old one.
   */
  async function addFiles(list, spot = {}) {
    const item = fileItem();
    const all = [...list].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    const fits = item ? all.filter((f) => mediaKindOfFile(f.name)) : [];
    if (!active()) return ctx.toast?.(t('rundown.pick'), 'warn');
    const listId = activeId.val;
    if (fits.length) ctx.toast?.(t('files.uploading', { n: fits.length }), 'info');
    const urls = [];
    try {
      const store = item && ctx.files.in(item.files.in);
      const there = new Map(fits.length ? (await store.list(item.files.folder)).map((x) => [x.name, x]) : []);
      for (const file of fits) {
        const [, base, ext] = /^(.*?)(\.[^.]*)$/.exec(file.name);
        let name = file.name;
        for (let n = 2; there.has(name) && there.get(name).size !== file.size; n++) name = `${base} ${n}${ext}`;
        const url = there.get(name)?.url ?? (await store.put(`${item.files.folder}/${name}`, file)).url;
        there.set(name, { name, size: file.size, url });
        urls.push(url);
      }
    } catch (err) {
      ctx.toast?.(t('error', { error: err.message }), 'error');
    }
    if (disposed) return;
    // Their cues in one go, so each finds its place after the one before it.
    if (activeId.val === listId) for (const url of urls) await appendCue({ item: item.id, value: url }, spot, listId);
    if (urls.length) ctx.toast?.(t('files.added', { n: urls.length }), 'info');
    const odd = all.filter((f) => !fits.includes(f)).map((f) => f.name);
    if (odd.length) ctx.toast?.(t('files.odd', { names: odd.slice(0, 3).join(', ') + (odd.length > 3 ? '…' : '') }), 'warn');
  }
  const pickFiles = (spot) => {
    const input = Object.assign(document.createElement('input'), { type: 'file', multiple: true, accept: 'image/*,video/*,audio/*' });
    input.addEventListener('change', () => addFiles(input.files, spot));
    input.click();
  };
  const hasFiles = (e) => !!fileItem() && !!e.dataTransfer?.types?.includes('Files');

  /**
   * A cue dropped from another panel (the Library, a lighting cue): the payload names the cue item it fills (common.js cueFromDrop) and the cue lands where it was dropped (at = -1
   * appends). Dropped over nothing in particular — the empty list, the Add row — it appends.
   */
  /** Insert a cue built from a cue payload (a drop, or another panel's "add to rundown") at a place (else the end). */
  const appendCue = async (payload, spot = {}, listId = activeId.val) => {
    if (!listId) {
      ctx.toast?.(t('rundown.pick'), 'warn');
      return false;
    }
    if (spot.parent) fold(spot.parent, false);
    const item = payload?.channel == null && R.cues.list().find((x) => x.id === payload?.item);
    const channel = item ? channelOf(spot.parent, item) : undefined;
    const res = await R.cue.drop(listId, channel ? { ...payload, channel } : payload, {
      parent: spot.parent ?? null,
      before: spot.before?.id ?? null,
      undoTitle: cueUndoTitle(typeof payload?.title === 'string' ? payload.title : undefined),
    });
    if (!res) return false;
    if (res.key) ctx.kv.fetch(res.key).then((value) => value && fitLength({ id: res.id, ...value })).catch(() => {});
    status.textContent = t('cue.added', { title: res.title || payload?.title || t('cue.newDefault') });
    return { title: res.title || payload?.title || '', rundown: res.rundown ?? listName(listId) };
  };
  const listName = (id) => lists.val.find((l) => l.id === id)?.name ?? id;
  const dropCue = (e, spot) => (hasCueDrop(e) ? appendCue(cueDrop(e), spot) : addFiles(e.dataTransfer.files, spot));
  // Other panels offer content with ctx.ui.addCue(payload) (the Library's "+"): this panel appends it to the end.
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
    const play = playOf(groupIn(c)); // in a group that plays by itself: its time there
    if (play?.cue === c.id && play.followDuration) {
      const left = play.paused ? play.left : play.followAt - now;
      return { at: Math.max(0, play.followDuration - left) / 1000, total: play.followDuration / 1000, moving: !play.paused, loop: false, rate: 1 };
    }
    const since = Math.max(0, (run.pausedAt ?? now) - run.since) / 1000;
    const own = ownDuration(c);
    if (own) return { at: Math.min(own, since), total: own, moving: !run.pausedAt, loop: false, rate: 1 };
    const known = run.clock?.file ? knownDuration(run.clock.file) : null;
    const limit = run.clock ? mediaLimit(run.clock, known ?? 0) : 0;
    if (!limit) return { at: run.clock ? mediaElapsed(run.clock, now) : since, total: 0 };
    const start = Math.max(0, Number(run.clock.start) || 0);
    return { at: Math.max(0, mediaElapsed(run.clock, now, known ?? 0) - start), total: limit - start, moving: !run.clock.paused, loop: run.clock.loop === true, rate: Number(run.clock.speed) || 1 };
  };

  /** The playing group a row's Pause is for: its own, or the one whose subcue it is at. */
  const heldBy = (c) => playOf(c) ?? [playOf(groupIn(c))].find((play) => play?.cue === c.id) ?? null;
  /** What ▶ on a row does: `pause` or `resume` for what can wait (a playing group, a clip that is not over), else `fire`. */
  const mainOf = (c) => {
    const clock = runOf(c.id)?.clock;
    const now = heldBy(c) ?? (clock && !mediaEnded(clock, ctx.bus.now(), knownDuration(clock.file) ?? 0) && onAirOf(c, R.cues.list()).some((x) => x.clock && x.pause) ? clock : null);
    return !now ? 'fire' : now.paused ? 'resume' : 'pause';
  };
  const mainLabel = (c, does) => t(`${heldBy(c) ? 'group' : 'cue'}.${does}`);
  /** It says which of the two it means, so a press that comes late never starts the cue again. */
  const main = (c, does = mainOf(c)) => {
    if (does === 'fire') return fire(c);
    if (engineDown.val) return ctx.toast?.(t('common.backendDown'), 'error');
    ctx.commands.run('rundown.playPause', { cue: c.id, paused: does === 'pause' });
  };

  /** The follow marker: an arrow plus the wait, never a badge that competes with the playhead colors. */
  const followOf = (c) => {
    if (c.continue === 'end' && isGroup(c)) return { wait: '', title: t('group.followEnd') };
    if (c.continue === 'end') {
      const time = ownDuration(c) ? formatLength(ownDuration(c)) : '';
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
  const continues = (c) => (c.continue === 'follow' || c.continue === 'end') && c.group !== 'step' && !isPlayed(c);
  const rowLabel = (row, n) => {
    const title = row.querySelector('.rd-t')?.textContent ?? '';
    const detail = [row.querySelector('.rd-to')?.textContent, row.querySelector('.rd-dur')?.textContent].filter(Boolean).join(', ');
    row.setAttribute('aria-label', [String(n), title, detail, row.dataset.flags].filter(Boolean).join('. '));
  };

  // ── rows ──
  /** Whether a cue runs: what it put on air is there; a group while it plays or one of its subcues runs. */
  const isRunning = (c) => !!runOf(c.id) || !!playOf(c) || (isGroup(c) && subcues(c).some((x) => runOf(x.id)));
  /** How long a subcue is on in a group that plays by itself (seconds), as far as it is known. */
  const lengthOf = (c) => {
    const url = mediaOfCue(c, R.cues.list());
    return ownDuration(c) || (['video', 'audio'].includes(mediaKindOfFile(url)) ? clipLength(c, knownDuration(url), R.cues.list()) : holdOf(groupIn(c)));
  };
  /**
   * How far a group is, like progressOf, or null when that cannot be told: one that plays by itself in its round of all its
   * subcues, any other as far as the running subcue with the longest to go.
   */
  const groupProgressOf = (c) => {
    if (c.group === 'playlist') {
      const play = playOf(c);
      const cue = play?.followDuration ? subcues(c).find((x) => x.id === play.cue) : null;
      if (!cue) return null;
      const { at, total, moving } = progressOf(cue, runOf(cue.id));
      const round = roundOf(items(), c, { id: cue.id, secs: at, length: total }, lengthOf);
      return round && { ...round, moving, loop: c.loop === true, rate: 1 };
    }
    const left = (p) => (p.total - p.at) / p.rate;
    return subcues(c)
      .filter((x) => runOf(x.id))
      .map((x) => progressOf(x, runOf(x.id)))
      .filter((p) => p.total && !p.loop)
      .reduce((a, b) => (a && left(a) >= left(b) ? a : b), null);
  };
  /** The time gone and, unless it goes round and round, the time left. */
  const timesOf = ({ at, total, loop }) => `${formatRunningTime(at)}${total && !loop ? ` / −${formatRunningTime(Math.ceil(total - at))}` : ''}`;
  let dragged = null; // the cue a drag inside the list moves
  const Row = (c) => {
    let row;
    /** The row's place for an action. */
    const at = () => items().findIndex((x) => x.id === c.id);
    const detail = detailOf(c, t, R.cues.list());
    const target = targetOf(c, t, R.cues.list());
    const tech = summaryOf(c);
    const media = mediaOfCue(c, R.cues.list());
    const noLength = () => isPlayed(c) && !ownDuration(c) && ['video', 'audio'].includes(mediaKindOfFile(media)) && !(knownDuration(media) > 0);
    const problem = problemsOf(c) || (cueIncomplete(c, R.cues.list()) ? t('cue.incompleteCue') : noLength() ? t('group.noLength') : '');
    const group = isGroup(c);
    const followTitle = () => (continues(c) ? followOf(c).title : '');
    /** "Playing", or how much of it: "2 of 3 playing" once something else took a place of the cue. */
    const runText = () => {
      const run = runOf(c.id);
      return !run ? '' : run.held && !Object.keys(run.on).length ? t('cue.holding') : run.of > 1 ? t('cue.playingOf', { n: Object.keys(run.on).length, of: run.of }) : t('cue.playing');
    };
    const tooltip = () =>
      [cueName(c), runText(), detail === cueName(c) ? '' : detail, tech === detail ? '' : tech, c.plannedTime ? t('cue.plannedAt', { time: formatTimeOfDay(c.plannedTime) }) : '', followTitle(), problem, group ? t(`group.${c.group}.hint`) : !(c.actions ?? []).length ? t('cue.noteHint') : ''].filter(Boolean).join('\n');
    /** Whether the row stands for the cue `id`: its own, or, folded, one of its subcues. */
    const isAt = (x, id) => !!id && (x.id === id || (folded.val.has(x.id) && subcues(x).some((sub) => sub.id === id)));
    const classes = () => {
      const p = playhead(); // one shared derivation
      running.val, playing.val; // isRunning reads them without following them
      return cx(
        'rd-cue',
        group && 'group',
        c.parent && 'sub',
        !c.parent && p.grouped && 'grouped',
        p.pics.has(c.parent ?? '') && 'pics',
        isHidden(c) && 'folded',
        !group && !(c.actions ?? []).length && 'note',
        (c.enabled === false || groupIn(c)?.enabled === false) && 'off',
        selId.val === c.id && 'sel',
        isRunning(c) && 'onair',
        isAt(c, p.liveId) && 'last',
        isAt(c, p.nextId) && 'up',
        planned.val?.cue === c.id && 'timed',
      );
    };
    const rename = () => renameInRow(c, row);
    /** The row's context menu (right-click, a long press, or the menu key on the focused row). */
    const menuItems = () => {
      selection.set({ cueId: c.id }); // the menu acts on this cue: the Inspector follows it
      const others = c.parent || group ? [] : items().filter(isGroup);
      return [
        ...[mainOf(c)].filter((does) => does !== 'fire').map((does) => ({ icon: does === 'pause' ? 'pause' : 'play', label: mainLabel(c, does), onClick: () => main(c, does) })),
        { icon: 'play', label: t('cue.fire'), onClick: () => fire(c) },
        ...(isRunning(c) ? [{ icon: 'stop', label: t('cue.stop'), onClick: () => stop(c) }] : []),
        { icon: 'edit', label: t('cue.rename'), onClick: rename },
        { icon: c.enabled === false ? 'dot' : 'empty', label: c.enabled === false ? t('cue.enable') : t('cue.disable'), onClick: () => patchCueById(c.id, { enabled: c.enabled === false }) },
        { icon: 'copy', label: t('cue.duplicate'), onClick: () => duplicate(c) },
        ...(c.group === 'step' || isPlayed(c) ? [] : [{ icon: 'follow', label: t(group ? 'group.follow' : 'cue.follow'), active: continues(c), onClick: toggleFollow }]),
        ...(c.group === 'playlist' ? [{ icon: 'loop', label: t('group.loop'), active: c.loop === true, onClick: () => patchCueById(c.id, { loop: c.loop !== true }) }] : []),
        '-',
        ...(group ? [...addItems(), { icon: 'unlink', label: t('group.ungroup'), onClick: () => ungroup(c) }] : []),
        ...(c.parent ? [{ icon: 'arrowLeft', label: t('group.leave'), onClick: () => moveTo(c, { before: siblingAfter(groupIn(c)) }) }] : []),
        ...(others.length ? [{ group: t('group.into') }, ...others.map((x) => ({ icon: GROUP_ICON[x.group], label: `${numberOf(x)}. ${cueName(x)}`, onClick: () => moveTo(c, { parent: x.id }) }))] : []),
        ...(c.parent || group ? [] : [{ group: t('group.wrap') }, ...groupMenu((made) => wrap(c, made))]),
        '-',
        { icon: 'trash', label: t(group ? 'group.remove' : 'cue.remove'), confirm: true, onClick: () => removeCue(c) },
      ];
    };
    /** What a group's + offers: files from the computer, an empty cue. */
    const addItems = () => [
      ...(fileItem() ? [{ icon: 'upload', label: t('group.addFiles'), onClick: () => pickFiles({ parent: c.id }) }] : []),
      { icon: 'plus', label: t('cue.new'), onClick: () => addCue({ parent: c.id }) },
    ];
    /**
     * Where a drop on this row goes, `{ parent, before, mark }`: before or after it; into a group on the middle of its row,
     * or as its first subcue under it. A group goes only between the cues of the list.
     */
    const dropAt = (e) => {
      const box = e.currentTarget.getBoundingClientRect();
      const y = (e.clientY - box.top) / box.height;
      const top = groupIn(c) ?? c;
      if (dragged && isGroup(dragged)) return y < 0.5 && top === c ? { before: c, mark: 'before' } : { before: siblingAfter(top), mark: 'after' };
      if (!group) return { parent: c.parent, before: y < 0.5 ? c : siblingAfter(c), mark: y < 0.5 ? 'before' : 'after' };
      if (y < 0.3) return { before: c, mark: 'before' };
      if (y < 0.7) return { parent: c.id, mark: 'into' };
      return folded.val.has(c.id) ? { before: siblingAfter(c), mark: 'after' } : { parent: c.id, before: subcues(c)[0], mark: 'after' };
    };
    const MARKS = ['drop-before', 'drop-after', 'drop-into'];
    function toggleFollow() {
      const follow = !continues(c);
      patchCueById(c.id, { continue: follow ? (group ? 'end' : 'follow') : 'manual' });
      status.textContent = t(follow ? 'cue.followSet' : 'cue.followUnset', { title: cueName(c) });
    }
    const loopFlag = span({ class: 'rd-loop', role: 'img', title: t('group.loops'), 'aria-label': t('group.loops') }, ctx.ui.iconEl('loop', { size: 11 }));
    const followFlag = span({ class: 'rd-follow', role: 'img' });
    const planFlag = span({ class: () => cx('rd-plan', hold.val && 'held') });
    const durFlag = span({ class: 'rd-dur' });
    const runFlag = span({ class: 'rd-time', hidden: true });
    const fill = span({ class: 'rd-fill', 'aria-hidden': 'true', hidden: true });
    const stopBtn = ctx.ui.IconBtn({ class: 'rd-act stop', icon: 'stop', title: t('cue.stop'), onClick: (e) => (e.stopPropagation(), stop(c)) });
    stopBtn.hidden = !group; // a group keeps its buttons, dimmed while they have nothing to do
    // A group that plays by itself is driven from its own row, also while the show is somewhere else.
    const steer = (command, icon, title) => ctx.ui.IconBtn({ class: 'rd-act steer', icon, title: t(title), onClick: (e) => (e.stopPropagation(), ctx.commands.run(`rundown.${command}`, c.id)) });
    const steers = c.group === 'playlist' ? [steer('prev', 'chevronLeft', 'group.previous'), steer('next', 'chevronRight', 'group.next')] : [];
    const addBtn = group && ctx.ui.IconBtn({ class: 'rd-act', icon: 'plus', title: t('group.add'), onClick: (e) => (e.stopPropagation(), openMenu(e.currentTarget, addItems(), { fromKeyboard: e.detail === 0 })) });
    let does = 'fire'; // what the button shows, and so does
    const mainBtn = ctx.ui.IconBtn({ class: 'rd-act fire', icon: 'play', title: t('cue.fire'), onClick: (e) => (e.stopPropagation(), main(c, does)) });
    const showMain = () => {
      const next = mainOf(c);
      const label = mainLabel(c, next);
      if (next === does && mainBtn.title === label) return;
      does = next;
      mainBtn.title = label;
      mainBtn.setAttribute('aria-label', label);
      mainBtn.querySelector('.sc-btn-ico').replaceChildren(ctx.ui.iconEl(does === 'pause' ? 'pause' : 'play', { size: 13 }));
    };
    const foldBtn = () =>
      button(
        {
          class: 'rd-fold sc-btn',
          tabindex: '-1', // ←/→ on the row
          title: () => t(folded.val.has(c.id) ? 'group.unfold' : 'group.fold'),
          'aria-expanded': () => String(!folded.val.has(c.id)),
          onclick: (e) => (e.stopPropagation(), fold(c.id, !folded.val.has(c.id))),
          ondblclick: (e) => e.stopPropagation(),
        },
        () => ctx.ui.iconEl(folded.val.has(c.id) ? 'chevronRight' : 'chevronDown', { size: 12 }),
      );
    let shown = null; // what the fill was drawn from
    /** Fill the row as far as `p` (progressOf) says; nothing without a length. */
    const drawFill = (p) => {
      fill.hidden = !p?.total;
      if (fill.hidden) return;
      const ms = (s) => Math.round((s * 1000) / p.rate);
      fill.style.animation = 'none'; // the same animation again starts over only after it was off
      void fill.offsetWidth;
      fill.style.animation = `rd-fill ${ms(p.total)}ms linear ${-ms(p.at)}ms ${p.loop ? 'infinite' : 1} both ${p.moving ? 'running' : 'paused'}`;
    };
    /**
     * A running cue: its times in place of the duration, and the row filled as far as it is. The fill is one CSS
     * animation set off at the cue's position, drawn again only when that changes (a pause, a seek); the times tick.
     */
    function showRun() {
      showMain();
      if (group) return showGroup();
      const run = runOf(c.id);
      if (!row || (!run && !shown)) return;
      durFlag.hidden = !!run;
      runFlag.hidden = stopBtn.hidden = !run;
      if (!run) {
        shown = null;
        fill.hidden = true;
        row.title = tooltip();
        rowLabel(row, numberOf(c));
        return;
      }
      const p = progressOf(c, run);
      runFlag.textContent = timesOf(p);
      const drawn = JSON.stringify([run, p.total, playOf(groupIn(c))]);
      if (shown === drawn) return;
      shown = drawn;
      const file = run.clock?.file;
      if (file && knownDuration(file) === undefined) probeDuration(file).then(() => row?.isConnected && showRun());
      drawFill(p);
      row.title = tooltip();
      rowLabel(row, numberOf(c));
    }
    /** A group: how far it is ("3/12 · 0:41") while it plays, else how long its cues take. */
    function showGroup() {
      if (!row) return;
      const play = playOf(c);
      const subs = subcues(c);
      const p = groupProgressOf(c);
      durFlag.hidden = !!(play || p);
      runFlag.hidden = !durFlag.hidden;
      stopBtn.disabled = !isRunning(c);
      loopFlag.hidden = c.group !== 'playlist' || c.loop !== true;
      for (const b of steers) b.disabled = !play;
      runFlag.textContent = [play && `${subs.findIndex((x) => x.id === play.cue) + 1}/${subs.length}`, p && timesOf(p)].filter(Boolean).join(' · ');
      const secs = c.group === 'playlist' ? subs.filter((x) => x.enabled !== false).reduce((sum, x) => sum + lengthOf(x), 0) : 0;
      durFlag.textContent = formatLength(secs);
      const drawn = JSON.stringify([play, p?.total, subs.map((x) => runOf(x.id)), durFlag.textContent]);
      if (shown === drawn) return;
      shown = drawn;
      drawFill(p);
      rowLabel(row, numberOf(c));
    }
    /** The cue's own duration, else its media file's length (probed once per file, then the row redraws). */
    function showDuration() {
      if (group) return showGroup();
      const own = ownDuration(c);
      const url = own ? null : mediaOfCue(c, R.cues.list());
      const known = url ? knownDuration(url) : undefined;
      if (url && known === undefined) probeDuration(url).then(() => row?.isConnected && (showDuration(), runShown.get(c.parent)?.()));
      const secs = own || clipLength(c, known, R.cues.list()) || (isPlayed(c) && !noLength() ? holdOf(groupIn(c)) : 0);
      // A cue whose file is gone says so before it is fired, not when nothing comes on air.
      const gone = !!url && known !== undefined && mediaMissing(url);
      durFlag.textContent = gone ? t('cue.mediaMissing') : formatLength(secs);
      durFlag.classList.toggle('auto', !own && !gone);
      durFlag.classList.toggle('missing', gone);
      durFlag.title = gone ? t('cue.mediaMissingTitle', { url }) : secs ? t(own ? 'cue.durationRow' : known ? 'cue.durationRowAuto' : 'group.durationRow', { time: formatLength(secs) }) : '';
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
      rowLabel(row, numberOf(c));
      shown = null; // its own duration may have changed
      showRun();
    }
    row = div(
      {
        class: classes,
        'data-cue': c.id,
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
          else if (e.altKey && e.key === 'ArrowUp') step(c, -1);
          else if (e.altKey && e.key === 'ArrowDown') step(c, 1);
          else if (e.key === 'Delete' || e.key === 'Backspace') subcues(c).length ? ctx.toast?.(t('group.removeHint'), 'info') : removeCue(c);
          else if (e.key === 'ArrowDown') selectAt(at() + 1);
          else if (e.key === 'ArrowUp') selectAt(at() - 1, -1);
          else if (e.key === 'ArrowLeft' && c.parent) selectAt(items().indexOf(groupIn(c)));
          else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && group) fold(c.id, e.key === 'ArrowLeft');
          else return;
          e.preventDefault();
        },
        ondragstart: (e) => {
          if (row.querySelector('input')) return e.preventDefault(); // renaming: a drag selects text
          dragged = c;
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', c.id);
          e.currentTarget.classList.add('dragging');
        },
        ondragend: (e) => {
          e.currentTarget.classList.remove('dragging');
          el.querySelectorAll('.drop-before, .drop-after, .drop-into').forEach((x) => x.classList.remove(...MARKS));
          dragged = null;
        },
        ondragover: (e) => {
          const drop = !dragged && (hasCueDrop(e) || hasFiles(e)); // a cue from another panel, or files from the computer
          if (!dragged && !drop) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = drop ? 'copy' : 'move'; // must match effectAllowed, or the drop is refused
          const { mark } = dropAt(e);
          for (const x of MARKS) e.currentTarget.classList.toggle(x, x === `drop-${mark}`);
        },
        ondragleave: (e) => e.currentTarget.classList.remove(...MARKS),
        ondrop: (e) => {
          const drop = !dragged && (hasCueDrop(e) || hasFiles(e));
          if (!dragged && !drop) return;
          e.preventDefault();
          e.currentTarget.classList.remove(...MARKS);
          const { mark, ...to } = dropAt(e);
          const moved = dragged;
          dragged = null; // its row is drawn again: a `dragend` may not reach it
          if (drop) dropCue(e, to); // it lands where it dropped
          else moveTo(moved, to);
        },
      },
      fill,
      countdownBar(c),
      span({ class: 'rd-n' }, numberOf(c)),
      group ? div({ class: 'rd-lead' }, foldBtn(), span({ class: 'rd-ico', role: 'img', title: t(`group.${c.group}`), 'aria-label': t(`group.${c.group}`) }, ctx.ui.iconEl(GROUP_ICON[c.group], { size: 12 }))) : span({ class: 'rd-ico' }, pictureOf(c) ? mediaThumb(media, { size: 12 }) : ctx.ui.iconEl(iconOf(c, R.cues.list()), { size: 12 })),
      // One line: its name, where it goes, its length. What the content is, the icon says; the tooltip says it all.
      div({ class: 'rd-main' }, div({ class: 'rd-t' }, cueName(c)), target ? span({ class: 'rd-to' }, target) : null, durFlag, runFlag),
      div(
        { class: 'rd-flags' },
        problem ? span({ class: 'rd-warn', role: 'img', 'aria-label': problem, title: problem }, ctx.ui.iconEl('warning', { size: 11 })) : null,
        planFlag,
        group ? loopFlag : null,
        followFlag,
      ),
      div(
        { class: 'rd-acts', ondblclick: (e) => e.stopPropagation() },
        addBtn || null,
        ...steers,
        stopBtn,
        mainBtn,
      ),
    );
    contextMenu(row, menuItems);
    runShown.set(c.id, showRun);
    refresh();
    return row;
  };

  /** The list's own last row: adding a cue is a list action, so the button lives after the cues. */
  const AddCueRow = () =>
    div(
      { class: 'rd-adds' },
      button({ class: 'rd-add', title: t('cue.newTitle'), onclick: () => addCue() }, ctx.ui.iconEl('plus', { size: 12 }), span({ class: 'rd-add-label' }, t('cue.new'))),
      button({ class: 'rd-add', title: t('group.newTitle'), 'aria-haspopup': 'menu', onclick: addGroup }, ctx.ui.iconEl('library', { size: 12 }), span({ class: 'rd-add-label' }, t('group.new'))),
    );

  van.add(
    el,
    div(
      { class: () => cx('rd-panel', view.val.size, !view.val.numbers && 'no-numbers', !view.val.icons && 'no-icons') },
      status,
      div({ class: 'rd-alert', role: 'status', hidden: () => !engineDown.val }, ctx.ui.iconEl('warning', { size: 12 }), t('common.backendDown')),
      div(
        {
          class: 'rd-scroll',
          // A cue dropped between rows or on the Add row / empty list appends to the end; so does a row dragged there.
          ondragover: (e) => {
            if (e.target.closest?.('.rd-cue') || (!dragged && !hasCueDrop(e) && !hasFiles(e))) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = dragged ? 'move' : 'copy';
          },
          ondrop: (e) => {
            if (e.target.closest?.('.rd-cue') || (!dragged && !hasCueDrop(e) && !hasFiles(e))) return;
            e.preventDefault();
            const moved = dragged;
            dragged = null;
            if (moved) moveTo(moved, {});
            else dropCue(e, {});
          },
        },
        () => {
          R.cues.version.val; // a backend registered a cue item: row icons and detail lines follow
          keepFocus();
          runShown.clear();
          if (!lists.val.length) return ctx.ui.Empty(t('rundown.none'));
          if (!active()) return ctx.ui.Empty(t('rundown.pick'));
          return div(
            { class: 'rd-list' },
            items().length ? div({ class: 'rd-rows' }, items().map((c) => Row(c))) : ctx.ui.Empty(t('rundown.empty')),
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
          { icon: 'trash', label: t('rundown.delete'), confirm: true, disabled: !active(), onClick: deleteList },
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
  const setView = (patch) => {
    view.val = { ...view.val, ...patch };
    ctx.state.set(patch);
  };
  ctx.header.addMenu({
    icon: 'settings',
    title: t('view.title'),
    items: () => {
      const { numbers, icons, size } = view.val;
      const item = (label, on, patch) => ({ icon: on ? 'check' : null, label, active: on, onClick: () => setView(patch) });
      return [
        item(t('view.numbers'), numbers, { numbers: !numbers }),
        item(t('view.icons'), icons, { icons: !icons }),
        { group: t('view.size') },
        ...SIZES.map((s) => item(t(`view.size.${s}`), size === s, { size: s })),
      ];
    },
  });
  // No cue count: the list itself shows how long the rundown is.
  // The promoted transport: only GO carries a label; back and reset are icons, and the next cue's title
  // is GO's tooltip (the header has no room for a second line). Back comes first, like PREV/NEXT.
  ctx.header.addSpacer();
  const backBtn = ctx.header.addButton({ icon: 'chevronLeft', title: t('rundown.backTitle'), pin: true, disabled: true, onClick: () => ctx.commands.run('rundown.back') });
  const goBtn = ctx.header.addButton({ label: 'GO', title: t('rundown.atEnd'), variant: 'go', disabled: true, onClick: () => ctx.commands.run('rundown.go') });
  goBtn.el.classList.add('rd-go-hdr');
  const stopAllBtn = ctx.header.addButton({ icon: 'stop', title: t('rundown.stopAll'), disabled: true, confirm: true, onClick: () => ctx.commands.run('rundown.stop') });
  const resetBtn = ctx.header.addButton({ icon: 'arrowUp', title: t('rundown.resetTitle'), disabled: true, confirm: true, onClick: () => ctx.commands.run('rundown.reset') });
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
      return { icon: 'warning', label: `${numberOf(cue)}. ${cueName(cue)}: ${texts.join(' · ')}`, title: texts.join('\n'), onClick: () => selection.set({ cueId: id }) };
    });
    if (!show.length && !cues.length) return ctx.toast?.(t('check.ok', { n: res.checked }), 'info');
    openMenu(checkBtn.el, [...(show.length ? [{ group: t('check.show') }, ...show] : []), ...(cues.length ? [{ group: t('check.cues') }, ...cues] : [])], { fromKeyboard: kb });
  }

  async function createList(name, cues) {
    const res = await R.list.create(name, cues, listUndoTitle(name));
    if (!res) return null;
    await ctx.kv.write('rundown/active', res.id);
    return res;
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
    inlineEdit(picker.el, {
      instead: 'sc-input grow',
      value: list.name ?? '',
      label: t('rundown.nameLabel'),
      onCommit: (name) => {
        if (activeId.val !== list.id) return; // the active rundown changed while the field was open
        R.list.patch(list.id, { name });
      },
    });
  };

  const toggleLoop = () => {
    const list = active();
    if (!list) return;
    const loop = list.loop !== true;
    R.list.patch(list.id, { loop });
    status.textContent = t(loop ? 'rundown.loopOn' : 'rundown.loopOff', { name: list.name ?? list.id });
  };
  /** The rundown's own settings (name, loop, transition) in the Inspector (inspect-list.js). */
  const openSettings = () => {
    const list = active();
    if (list) ctx.selection.set({ kind: 'rundown.list', id: list.id });
  };
  const deleteList = async () => {
    const list = active();
    if (!list) return;
    const next = lists.val.find((l) => l.id !== list.id);
    // The active rundown cannot be deleted: switch to another one first, then delete this one.
    await ctx.kv.write('rundown/active', next ? next.id : '');
    await R.list.remove(list.id, listUndoTitle(list.name ?? list.id)); // its owner deletes its cues along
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
          const made = await createList(String(l.name ?? src.title), l.cues);
          if (made) ctx.toast?.(t('rundown.imported', { name: l.name, n: made.n }), 'info');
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
