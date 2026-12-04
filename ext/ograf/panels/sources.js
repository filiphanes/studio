/**
 * OGraf Sources panel (./OgrafSources): the sources (OGraf RenderTargets) of the selected renderer, top source first.
 *
 *  - Row (the kit's .sc-row): layer number gutter, play and stop, name, clear. Hidden sources are dimmed;
 *    a playing source carries the on-air bar. Sources with the same layer number are exclusive: one is on
 *    at a time and the latest visible wins.
 *  - Click selects (shared with the Inspector and Compositor). Double-click renames the source; the
 *    slugified name is the source key used by bus subjects and presenter links, independent of the
 *    layer number. Drag a source onto another to use its layer number (same numbers are an exclusive
 *    slot); drag a graphic from the Browser onto a source to replace it, or onto the empty area for a
 *    new source. Keys: ↑/↓ select, Space play/stop, Delete clear (on air it focuses the clear button,
 *    which is held with Enter or Space).
 *  - The row's context menu (right-click, a long press, the menu key): play, stop, rename, layer number, clear.
 *  - Header: renderer, Stop all, Clear all, open the output page.
 */
export const icon = 'sources'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)
export const role = 'operate';
import { draggedGraphic, hasGraphicDrop, ograf, sourcesOf, RENDERER_PAGE, copy } from '../common.js';
import { sourceWarnings } from '../requirements.js';

export function mount(el, ctx) {
  const { van, t } = ctx;
  const { cx } = ctx.ui;
  const { div, span } = van.tags;
  const O = ograf(ctx);
  const selection = O.selection; // the layout's selection (kind ograf.source)

  let state = null;
  const online = van.state(ctx.backend.online);
  let graphicsById = new Map();
  let dragFrom = null;
  const rows = div({ class: 'sc-list', role: 'listbox', 'aria-label': t('layers.title'), title: t('layers.sameHint') });
  const hint = ctx.ui.Empty('');
  // The dashed drop zone stays as a target; it carries no label (the gesture is discoverable by dragging).
  const drop = div({ class: 'og-drop', 'aria-label': t('layers.drop') });

  const sel = () => selection.get().instanceId;
  // Pick carries the owner channel: the Inspector edits that channel's source; the panel's own channel stays.
  const pick = (l) => selection.set({ instanceId: l?.instanceId ?? null, graphicId: l?.graphicId ?? null, ...(l ? { renderer: channel } : {}) });
  const run = (op, l, extra = {}) => O.run(op, { renderer: state.id, graphicInstanceId: l.instanceId, key: l.key, layer: l.layer, ...extra });
  // Plain value changes are parameter writes (the backend applies them); Play stays the step-advancing op.
  const param = (l, name, value) => O.set(state.id, l.key, name, value);
  const clearSource = (l) => param(l, 'graphic', undefined);
  const steps = (l) => graphicsById.get(l.graphicId)?.stepCount ?? 1;
  const warningsOf = (l) => sourceWarnings(graphicsById.get(l.graphicId), state);
  const warningText = (w) =>
    w.code === 'renderType'
      ? t(w.type === 'non-realtime' ? 'layers.warnNonRealtime' : 'layers.warnRealtime')
      : t('layers.warnRequirements');
  /** Static action-duration progress, synced to a station that joins mid-animation. */
  const actionProgress = (l) => {
    const a = l.action;
    if (!a || !(a.duration > 0)) return null;
    const elapsed = Date.now() - (Number(a.at) || 0);
    if (!Number.isFinite(elapsed) || elapsed >= a.duration) return null;
    return span({ class: 'og-progress', style: `animation-duration:${a.duration}ms;animation-delay:-${Math.max(0, elapsed)}ms` });
  };

  const acceptGraphic = (e) => hasGraphicDrop(e);
  /** Mark a dragover target as a copy drop (Safari rejects drops whose dropEffect does not match). */
  const allowDrop = (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = dragFrom ? 'move' : 'copy';
  };
  const dropGraphic = async (e, target) => {
    const spec = draggedGraphic(e);
    if (!spec || !state) return;
    const res = await O.run('load', {
      renderer: state.id,
      graphicId: spec.graphic,
      ...(spec.data ? { data: spec.data } : {}),
      ...(spec.label ? { label: spec.label } : {}),
      ...(target
        ? { graphicInstanceId: target.instanceId, key: target.key, layer: target.layer }
        : { layer: O.nextLayer(state) }),
    });
    if (res) selection.set({ instanceId: res.graphicInstanceId, graphicId: spec.graphic, renderer: channel });
  };

  const Row = (l, groupSize = 1) => {
    const playing = l.playing;
    const warn = warningsOf(l);
    const warnTitle = warn.map(warningText).join(' · ');
    const totalSteps = steps(l);
    const stepText = l.step != null && totalSteps !== 1 ? ` · ${l.step + 1}${totalSteps === -1 ? '' : `/${totalSteps}`}` : '';
    // On air, clearing is press-and-hold; an idle source clears on click. holdable fires without an event.
    const clearBtn = ctx.ui.IconBtn({ class: 'og-act del', icon: 'trash', title: t('layers.clear'), hold: !!playing, onClick: (e) => (e?.stopPropagation(), clearSource(l)) });
    // Rename in place: the title becomes an input; Enter or blur commits, Escape cancels.
    const rename = () => ctx.ui.inlineEdit(row.querySelector('.og-row-t'), { value: l.label ?? l.name, onCommit: (label) => run('rename', l, { label }) });
    /** The layer number in place (same numbers are an exclusive slot). */
    const editLayer = () => {
      const host = row.querySelector('.og-layer-n');
      ctx.ui.inlineEdit(host, {
        value: String(l.layer),
        onCommit: (v) => {
          const to = Number(v);
          if (!Number.isInteger(to) || to < 0 || to > 999 || to === l.layer) return;
          param(l, 'layer', to);
        },
      });
      const input = host?.querySelector('input');
      if (input) {
        input.inputMode = 'numeric';
        input.autocomplete = 'off';
      }
    };
    const row = div(
      {
        class: cx('sc-row og-row', l.instanceId === sel() && 'is-sel', playing && 'is-live', l.visible === false && 'is-off', groupSize > 1 && 'grouped'),
        role: 'option',
        tabindex: '0',
        'aria-selected': String(l.instanceId === sel()),
        'aria-label': `${t('layers.layerN', { n: l.layer })} · ${l.label ?? l.name}${warnTitle ? ` · ${warnTitle}` : ''}`,
        draggable: 'true',
        'data-id': l.instanceId,
        onclick: () => pick(l),
        ondblclick: (e) => {
          if (!e.target.closest('button')) rename();
        },
        onkeydown: (e) => {
          if (e.target !== row) return; // let the row buttons handle their own keys
          if (e.key === 'ArrowDown') row.nextElementSibling?.focus(), row.nextElementSibling?.click();
          else if (e.key === 'ArrowUp') row.previousElementSibling?.focus(), row.previousElementSibling?.click();
          else if (e.key === ' ') (l.playing ? param(l, 'playing', false) : run('play', l));
          else if (e.key === 'Delete' || e.key === 'Backspace') {
            // Destructive, so never a confirm dialog: an idle source clears, an on-air one hands focus to its
            // clear button, where Enter or Space is held like the mouse.
            e.preventDefault();
            if (playing) clearBtn.focus();
            else clearSource(l);
            return;
          } else return;
          e.preventDefault();
        },
        ondragstart: (e) => {
          dragFrom = l;
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('application/x-ograf-source', l.instanceId);
          row.classList.add('dragging');
        },
        ondragend: () => {
          dragFrom = null;
          row.classList.remove('dragging');
          el.querySelectorAll('.drop-same, .drop-add').forEach((x) => x.classList.remove('drop-same', 'drop-add'));
        },
        ondragover: (e) => {
          if (!dragFrom && !acceptGraphic(e)) return;
          allowDrop(e);
          row.classList.add(dragFrom ? 'drop-same' : 'drop-add');
        },
        ondragleave: () => row.classList.remove('drop-same', 'drop-add'),
        ondrop: (e) => {
          e.preventDefault();
          row.classList.remove('drop-same', 'drop-add');
          // Dragging one source onto another puts it in the same layer number (an exclusive slot);
          // dropping a Browser graphic on a row replaces that source.
          if (dragFrom && dragFrom.instanceId !== l.instanceId) param(dragFrom, 'layer', l.layer);
          else if (!dragFrom) dropGraphic(e, l);
        },
      },
      actionProgress(l),
      span(
        {
          class: 'og-layer-n',
          title: t('layers.layerEdit', { n: l.layer }),
          ondblclick: (e) => {
            e.stopPropagation(); // do not start the name rename underneath
            editLayer();
          },
        },
        String(l.layer),
      ),
      // Separate Play and Stop, like the Inspector header; no next-step button (Play advances steps).
      div(
        { class: 'sc-row-acts' },
        ctx.ui.IconBtn({ class: cx('og-act', playing && 'on'), icon: 'play', title: t('layers.play'), onClick: (e) => (e.stopPropagation(), run('play', l)) }),
        ctx.ui.IconBtn({ class: 'og-act', icon: 'stop', title: t('layers.stop'), onClick: (e) => (e.stopPropagation(), param(l, 'playing', false)) }),
      ),
      div(
        { class: 'sc-row-main' },
        div(
          { class: 'sc-row-t og-row-t', title: t('layers.rename') },
          span({ class: 'og-row-name' }, l.label ?? l.name),
          warn.length ? span({ class: 'og-warn', role: 'img', 'aria-label': warnTitle, title: warnTitle }, ctx.ui.iconEl('warning', { size: 11 })) : null,
        ),
        div({ class: 'sc-row-s' }, `${l.key} · ${l.graphicId}${stepText}`),
      ),
      div({ class: 'sc-row-acts' }, clearBtn),
    );
    // The row's context menu (right-click, a long press, the menu key): its buttons and its in-place edits.
    ctx.ui.contextMenu(row, () => {
      pick(l);
      return [
        { icon: 'play', label: t('layers.play'), onClick: () => run('play', l) },
        { icon: 'stop', label: t('layers.stop'), onClick: () => param(l, 'playing', false) },
        { icon: 'edit', label: t('layers.renameItem'), onClick: rename },
        { icon: 'arrowUpDown', label: t('layers.layerItem'), onClick: editLayer },
        '-',
        { icon: 'trash', label: t('layers.clear'), hold: !!playing, onClick: () => clearSource(l) },
      ];
    });
    return row;
  };

  const render = () => {
    // Top layer first; within a layer always by name, so on-air changes never reshuffle the list.
    const nameOf = (l) => l.label ?? l.name ?? l.key ?? '';
    const sources = sourcesOf(state).sort(
      (a, b) => b.layer - a.layer || nameOf(a).localeCompare(nameOf(b), undefined, { sensitivity: 'base', numeric: true }) || (a.key ?? '').localeCompare(b.key ?? ''),
    );
    const groupSize = new Map();
    for (const l of sources) groupSize.set(l.layer, (groupSize.get(l.layer) ?? 0) + 1);
    // Rebuild only when a source actually changed. A selection-only change patches row state in place —
    // rebuilding would tear down the rows mid-interaction (the first click of a rename double-click).
    const dataSig = JSON.stringify([
      graphicsRev,
      state?.renderType ?? 'realtime',
      sources.map((l) => [l.instanceId, l.key, l.layer, l.label ?? l.name, l.playing, l.visible === false, l.step, l.action?.type ?? '', l.action?.at ?? 0, l.action?.duration ?? 0]),
    ]);
    if (dataSig !== lastSig || rows.children.length !== sources.length) {
      lastSig = dataSig;
      const focusedId = el.contains(document.activeElement) ? document.activeElement.closest?.('.og-row')?.dataset.id : null;
      rows.replaceChildren(...sources.map((l) => Row(l, groupSize.get(l.layer))));
      if (focusedId) rows.querySelector(`[data-id="${CSS.escape(focusedId)}"]`)?.focus();
    } else {
      const selected = sel();
      for (const row of rows.querySelectorAll('.og-row')) {
        const on = row.dataset.id === selected;
        row.classList.toggle('is-sel', on);
        row.setAttribute('aria-selected', String(on));
      }
    }
    hint.textContent = !online.val ? t('common.backendDown') : sources.length ? '' : t('layers.empty');
    hint.hidden = !!(online.val && sources.length);
  };
  ctx.backend.onChange((up) => {
    online.val = up;
    render();
  });
  let lastSig = null;
  let graphicsRev = 0;

  Object.assign(drop, {
    ondragover: (e) => (acceptGraphic(e) ? (allowDrop(e), drop.classList.add('over')) : null),
    ondragleave: () => drop.classList.remove('over'),
    ondrop: (e) => {
      e.preventDefault();
      drop.classList.remove('over');
      dropGraphic(e, null);
    },
  });

  van.add(el, div({ class: 'sc-view og-panel' }, div({ class: 'sc-scroll' }, hint, rows, drop)));

  // ── header ──
  // The channel is per panel (tab state): several Sources panels can watch different channels at once.
  // selection.renderer follows the *selected source's* channel instead, shared with the Inspector.
  let channel = ctx.state.get().renderer ?? selection.get().renderer ?? null;
  const setChannel = (id) => {
    if (!id || id === channel) return;
    channel = id;
    ctx.state.set({ renderer: id });
    watch(id);
    picker.setValue(id);
  };
  const picker = ctx.ui.channelPicker(ctx, {
    ext: 'ograf',
    value: channel,
    onChange: (id) => setChannel(id),
    title: t('layers.renderer'),
    menu: true,
    labels: {
      add: t('channels.resolution'),
      rename: t('channels.rename'),
      remove: t('channels.remove'),
      menu: t('channels.title'),
    },
    addItems: () => [
      { icon: 'frame', label: '1920×1080', onClick: () => addChannel(1920, 1080) },
      { icon: 'frame', label: '1280×720', onClick: () => addChannel(1280, 720) },
      { icon: 'frame', label: '3840×2160', onClick: () => addChannel(3840, 2160) },
      { icon: 'framePortrait', label: '1080×1920', onClick: () => addChannel(1080, 1920) },
    ],
    menuBefore: () => [
      { group: t('channels.group') },
      ...picker.channels.map((r) => ({ icon: 'media', label: r.name, title: `${r.width}×${r.height}`, active: r.id === picker.value, onClick: () => picker.select(r.id) })),
      '-',
      { group: t('channels.mode') },
      { icon: 'play', label: t('channels.realtime'), active: currentRenderType() === 'realtime', onClick: () => setRenderType('realtime') },
      { icon: 'clock', label: t('channels.nonRealtime'), active: currentRenderType() === 'non-realtime', onClick: () => setRenderType('non-realtime') },
    ],
    menuAfter: () => [
      { icon: 'copy', label: t('channels.copyUrl'), onClick: () => copy(ctx, `${location.origin}${RENDERER_PAGE}?renderer=${encodeURIComponent(channel ?? '')}`) },
    ],
    save: (id, cfg) => O.putRenderer(id, cfg),
    removeChannel: (id) => O.putRenderer(id, null),
    rename: () => renameChannel(),
  });
  ctx.header.addSpacer();
  const stopAllBtn = ctx.header.addButton({ icon: 'stop', label: t('layers.stopAll'), title: t('layers.stopAllTitle'), hold: true, onClick: () => ctx.commands.run('ograf.stopAll') });
  const clearAllBtn = ctx.header.addButton({ icon: 'trash', title: t('layers.clearAll'), hold: true, onClick: () => ctx.commands.run('ograf.clearAll') });
  // The shortcut hint is assigned in the Commands panel (ograf.stopAll/clearAll have no default keys).
  const syncTitles = () => {
    stopAllBtn.setTitle(ctx.commands.titleFor(t('layers.stopAllTitle'), 'ograf.stopAll'));
    clearAllBtn.setTitle(ctx.commands.titleFor(t('layers.clearAll'), 'ograf.clearAll'));
  };
  syncTitles();
  ctx.commands.onChange(syncTitles); // released with the panel's ctx
  ctx.header.addButton({ icon: 'external', title: t('layers.openOutput'), onClick: () => window.open(`${RENDERER_PAGE}?renderer=${encodeURIComponent(channel ?? '')}`, '_blank', 'noopener') });

  // Commands are executed by the backend. A panel-scoped key gets the selected source as its argument (the
  // selection is shared with the Inspector and Compositor).
  ctx.commands.context(() => {
    const l = sourcesOf(state).find((x) => x.instanceId === sel());
    return l ? { renderer: state.id, key: l.key, layer: l.layer, graphicInstanceId: l.instanceId } : undefined;
  });

  // ── channels: renderer instances (channel.ograf.<id>; the backend applies changes immediately) ──
  let channelDefs = [];
  const offRenderers = O.onRenderers((rs) => {
    channelDefs = rs;
    picker.setChannels(rs, { prefer: selection.get().renderer });
    if (!channel) setChannel(picker.value);
    else picker.setValue(channel);
    if (channel) watch(channel);
  });
  /** Write one channel's instance record (null removes the channel). */
  const saveChannel = (id, patch) => {
    if (patch === null) return O.putRenderer(id, null);
    const { id: _id, ...cfg } = channelDefs.find((x) => x.id === id) ?? {};
    return O.putRenderer(id, { ...cfg, ...patch });
  };
  const addChannel = (width, height) => {
    const n = channelDefs.length + 1;
    let id = 'stage';
    if (channelDefs.some((r) => r.id === id)) id = `channel-${n}`;
    for (let i = 2; channelDefs.some((r) => r.id === id); i++) id = `channel-${n}-${i}`;
    saveChannel(id, { name: t('channels.newName', { n }), width, height, frameRate: 50, renderType: 'realtime', order: n - 1 }).then(() => picker.select(id));
  };
  const renameChannel = () => {
    const rid = channel;
    const r = channelDefs.find((x) => x.id === rid);
    if (!r) return;
    // Inline rename where the name is: the select swaps for an input until Enter/Escape.
    const input = Object.assign(document.createElement('input'), { className: 'sc-input grow', value: r.name, spellcheck: false });
    picker.el.before(input);
    picker.el.hidden = true;
    input.focus();
    input.select();
    let done = false;
    const finish = (commit) => {
      if (done) return;
      done = true;
      const name = input.value.trim();
      input.remove();
      picker.el.hidden = false;
      if (commit && name && name !== r.name) saveChannel(rid, { name });
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') finish(true);
      else if (e.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
  };
  const currentRenderType = () => (channelDefs.find((r) => r.id === channel)?.renderType === 'non-realtime' ? 'non-realtime' : 'realtime');
  const setRenderType = (type) => saveChannel(channel, { renderType: type });
  O.onGraphics((g) => {
    graphicsById = new Map(g.map((x) => [x.id, x]));
    graphicsRev++;
    render();
  });
  let offState = null;
  const watch = (rid) => {
    if (!rid) return;
    offState?.();
    offState = O.watchRenderer(rid, (s) => {
      state = s;
      if (sel() && !sourcesOf(s).some((l) => l.instanceId === sel())) pick(null);
      render();
    });
  };
  watch(channel);
  // The selection is shared (Inspector/Compositor follow the picked source); only the channel is per panel.
  const offSel = selection.on(() => render());
  return () => {
    offSel();
    offState?.();
    offRenderers?.();
  };
}
