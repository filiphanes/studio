/**
 * Graphics panel: every graphic and preset as a card with a thumbnail.
 *
 *  - Graphic thumbnails: the manifest's `thumbnails`, else a live render of the graphic with its default data.
 *  - Preset thumbnails: their explicit thumbnail, else a live render with the preset's data. Factory presets
 *    (`v_presets` in the graphic manifest) and user presets (`ograf/presets/*` in KV) are both listed.
 *  - Double-click (or Enter) loads the graphic/preset on a new source of the selected renderer; ＋ adds another
 *    source. Cards can be dragged onto the Sources panel or the Compositor: onto a source/box to replace it,
 *    elsewhere for a new source.
 *  - Header: filter, rescan, upload (the graphic's files: its .ograf.json, .mjs and assets).
 *  - Every card has a context menu (right-click, a long press, the menu key): a new source, add to the Rundown;
 *    a user preset's adds rename, thumbnail and update, a factory preset's a copy to user presets. User presets
 *    also have a trash button (press and hold to delete).
 */
export const icon = 'grid'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'browse';
import { ograf, thumbnail } from '../common.js';
import { encodeToken } from '../state.js';

export function mount(el, ctx) {
  const { van, t } = ctx;
  const { cx } = ctx.ui;
  const { div, span } = van.tags;
  const O = ograf(ctx);
  const selection = O.selection; // the layout's selection (kind ograf.source)

  let filter = ctx.state.get().filter ?? '';
  // Type/category filter: 'all', 'graphics', 'presets' or 'category:<folder>' (a value from clientInfo.category).
  let category = ctx.state.get().category ?? 'all';
  let categories = [];
  let graphics = [];
  let presets = [];
  let state = null;
  const CATEGORY_PREFIX = 'category:';
  const categoryName = (v) => (v.startsWith(CATEGORY_PREFIX) ? v.slice(CATEGORY_PREFIX.length) : '');
  const categoryOptions = () => [
    { value: 'all', label: t('browser.catAll') },
    { value: 'graphics', label: t('browser.catGraphics') },
    { value: 'presets', label: t('browser.catPresets') },
    // 'other' is the fallback for a graphic without a category: its label is a word, the value stays the key.
    ...categories.map((c) => ({ value: `${CATEGORY_PREFIX}${c}`, label: c === 'other' ? t('browser.catOther') : c })),
  ];
  const categoryAvailable = (v) =>
    v === 'all' || v === 'graphics' || v === 'presets' || (v.startsWith(CATEGORY_PREFIX) && categories.includes(categoryName(v)));
  const online = van.state(ctx.backend.online);
  const grid = ctx.ui.Grid({ min: '150px', class: 'og-grid', role: 'listbox', 'aria-label': t('browser.title') });
  const empty = ctx.ui.Empty('');

  const select = (card) => {
    grid.querySelectorAll('.og-card.sel').forEach((c) => c.classList.remove('sel'));
    card.classList.add('sel');
  };

  /** Focus the next card still visible under the filter: filtered-out cards stay in the DOM, hidden. */
  const focusSibling = (card, step) => {
    let next = step > 0 ? card.nextElementSibling : card.previousElementSibling;
    while (next && next.hidden) next = step > 0 ? next.nextElementSibling : next.previousElementSibling;
    next?.focus();
  };

  /** A multi-step graphic's mark: an icon, with the number of steps when the graphic declares one. */
  const stepsMark = (count) => {
    const known = count > 1;
    const title = [known ? t('browser.stepsN', { n: count }) : null, t('browser.stepsTitle')].filter(Boolean).join(' · ');
    return span({ class: 'og-badge', title, 'aria-label': title }, ctx.ui.iconEl('follow', { size: 11 }), known ? String(count) : null);
  };

  const loadOn = async (g, layer) => {
    const res = await O.run('load', { graphicId: g.id, layer });
    if (res) selection.set({ instanceId: res.graphicInstanceId, graphicId: g.id, renderer: selection.get().renderer });
    return res;
  };

  const loadPreset = async (p, layer) => {
    if (!p.available) return ctx.toast?.(t('browser.missingGraphic'), 'warn');
    const res = await O.run('load', { graphicId: p.graphic, data: p.data, label: p.name, ...(layer != null ? { layer } : {}) });
    if (res) selection.set({ instanceId: res.graphicInstanceId, graphicId: p.graphic, renderer: selection.get().renderer });
    return res;
  };

  /** Append a graphic (or a preset: its actions) to the Rundown as a cue on the selected renderer. */
  const addToRundown = async (payload) => {
    const res = await ctx.ui.addCue({ item: 'ograf.graphic', channel: selection.get().renderer ?? undefined, ...payload });
    if (res) ctx.toast?.(t('browser.added', { title: payload.title, rundown: res.rundown ?? '' }), 'info');
    else if (!ctx.ui.canAddCue()) ctx.toast?.(t('browser.noRundown'), 'warn');
  };
  /** The cue a preset makes: its graphic with its data, then played, so the default texts never show (the same cue a drag makes). */
  const presetCue = (p) => ({
    title: p.name,
    actions: [
      { address: 'ograf/{channel}/{source}/graphic', value: p.graphic },
      ...Object.entries(p.data ?? {}).map(([field, value]) => ({ address: `ograf/{channel}/{source}/data/${encodeToken(field)}`, value })),
      { address: 'ograf/{channel}/{source}/playing', value: true },
    ],
  });

  const Card = (g) => {
    const card = div(
      {
        class: cx('og-card sc-card', selection.get().graphicId === g.id && !selection.get().instanceId && 'sel'),
        role: 'option',
        tabindex: '0',
        draggable: 'true',
        'data-id': g.id,
        title: `${g.name}${g.description ? `\n${g.description}` : ''}\n${t('browser.cardHint')}`,
        onclick: () => select(card),
        ondblclick: (e) => {
          if (e.target.closest('button')) return;
          loadOn(g, O.nextLayer(state));
        },
        onkeydown: (e) => {
          if (e.target !== card) return; // card buttons handle their own keys
          if (e.key === 'Enter') loadOn(g, O.nextLayer(state));
          else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') focusSibling(card, 1);
          else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') focusSibling(card, -1);
          else return;
          e.preventDefault();
        },
        ondragstart: (e) => {
          ctx.ui.cueDrag(e, { item: 'ograf.graphic', channel: selection.get().renderer ?? undefined, value: g.id, title: g.name });
          e.dataTransfer.setData('application/x-ograf-graphic', g.id);
          e.dataTransfer.setData('text/plain', g.id);
          e.dataTransfer.effectAllowed = 'copy';
        },
      },
      thumbnail(g),
      div(
        { class: 'og-meta sc-card-body' },
        span({ class: 'og-name sc-card-title' }, g.name),
        g.stepCount > 1 || g.stepCount === -1 ? stepsMark(g.stepCount) : null,
        div(
          { class: 'sc-card-actions' },
          ctx.ui.IconBtn({ class: 'og-act', icon: 'plus', title: t('browser.add'), onClick: (e) => (e.stopPropagation(), loadOn(g, O.nextLayer(state))) }),
        ),
      ),
    );
    // The card's context menu (right-click, a long press, the menu key): what a double-click and a drag do.
    ctx.ui.contextMenu(card, () => [
      { icon: 'plus', label: t('browser.add'), onClick: () => loadOn(g, O.nextLayer(state)) },
      { icon: 'list', label: t('browser.addToRundown'), onClick: () => addToRundown({ value: g.id, title: g.name }) },
      '-',
      { icon: 'edit', label: t('browser.rename'), onClick: () => renameGraphic(g, card) },
      {
        icon: 'trash',
        label: t('browser.delete'),
        hold: true,
        onClick: () =>
          O.graphicDelete(g.id)
            .then(() => ctx.toast?.(t('browser.deleted', { name: g.name }), 'info'))
            .catch(O.fail),
      },
    ]);
    return card;
  };

  // A graphic's name is the operator's (the files keep the manifest's); an empty name brings that back.
  const renameGraphic = (g, card) => {
    const nameEl = card.querySelector('.og-name');
    if (!nameEl) return;
    ctx.ui.inlineEdit(nameEl, {
      value: g.name,
      onCommit: (value) => {
        const name = String(value).trim();
        if (name !== g.name) O.graphicRename(g.id, name).catch(O.fail);
      },
    });
  };

  const renamePreset = (p, card) => {
    const nameEl = card.querySelector('.og-name');
    if (!nameEl) return;
    ctx.ui.inlineEdit(nameEl, {
      value: p.name,
      onCommit: (value) => {
        const name = String(value).trim();
        if (name && name !== p.name) O.presetSave({ presetKey: p.key, name }).catch(O.fail);
      },
    });
  };

  const chooseThumbnail = (p) => {
    const picker = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*' });
    picker.onchange = async () => {
      const file = picker.files?.[0];
      if (!file) return;
      try {
        const safe = file.name.replace(/[^\w.-]+/g, '-').slice(-60) || 'thumbnail';
        const up = await ctx.files.put(`presets/${Date.now().toString(36)}-${safe}`, file);
        await O.presetSave({ presetKey: p.key, thumbnail: up.url });
      } catch (err) {
        O.fail(err);
      }
    };
    picker.click();
  };

  const presetMenu = (p, card) => {
    if (p.factory) {
      return [
        {
          icon: 'copy',
          label: t('presets.copy'),
          onClick: () =>
            O.presetSave({ name: p.name, graphic: p.graphic, data: p.data, ...(p.thumbnailUrl ? { thumbnail: p.thumbnailUrl } : {}) })
              .then(() => ctx.toast?.(t('presets.copied', { name: p.name }), 'info'))
              .catch(O.fail),
        },
      ];
    }
    const selected = selection.get();
    return [
      { icon: 'edit', label: t('presets.rename'), onClick: () => renamePreset(p, card) },
      ...(selected.instanceId && selected.graphicId === p.graphic
        ? [{
            icon: 'refresh',
            label: t('presets.update'),
            onClick: () =>
              O.presetSave({ presetKey: p.key, renderer: selected.renderer, graphicInstanceId: selected.instanceId })
                .then(() => ctx.toast?.(t('presets.updated', { name: p.name }), 'info'))
                .catch(O.fail),
          }]
        : []),
      { icon: 'grid', label: t('presets.setThumbnail'), onClick: () => chooseThumbnail(p) },
      ...(p.thumbnailUrl ? [{ icon: 'trash', label: t('presets.removeThumbnail'), onClick: () => O.presetSave({ presetKey: p.key, thumbnail: null }).catch(O.fail) }] : []),
    ];
  };

  const PresetCard = (p) => {
    // Deleting a user preset is destructive: press and hold, never a confirm dialog.
    const remove = p.factory
      ? null
      : ctx.ui.IconBtn({
          class: 'og-act del',
          icon: 'trash',
          title: t('presets.delete'),
          hold: true,
          onClick: () =>
            O.presetDelete({ presetKey: p.key })
              .then(() => ctx.toast?.(t('presets.deleted', { name: p.name }), 'info'))
              .catch(O.fail),
        });
    const card = div(
      {
        class: 'og-card sc-card preset',
        role: 'option',
        tabindex: '0',
        draggable: p.available ? 'true' : 'false',
        'data-id': p.id,
        title: `${p.name}\n${p.graphicName} · ${t(p.factory ? 'presets.factory' : 'presets.user')}${p.description ? `\n${p.description}` : ''}\n${t('browser.presetHint')}`,
        onclick: () => select(card),
        ondblclick: (e) => {
          if (e.target.closest('button') || !p.available) return;
          loadPreset(p, O.nextLayer(state));
        },
        onkeydown: (e) => {
          if (e.target !== card) return;
          if (e.key === 'Enter' && p.available) loadPreset(p, O.nextLayer(state));
          else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') focusSibling(card, 1);
          else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') focusSibling(card, -1);
          else return;
          e.preventDefault();
        },
        ondragstart: (e) => {
          if (!p.available) return e.preventDefault();
          // Into the Rundown: the preset becomes a cue that carries its graphic and its data.
          ctx.ui.cueDrag(e, { item: 'ograf.graphic', channel: selection.get().renderer ?? undefined, ...presetCue(p) });
          e.dataTransfer.setData('application/x-ograf-preset', JSON.stringify({ graphic: p.graphic, data: p.data, name: p.name }));
          e.dataTransfer.setData('application/x-ograf-graphic', p.graphic);
          e.dataTransfer.setData('text/plain', p.name);
          e.dataTransfer.effectAllowed = 'copy';
        },
      },
      p.available
        ? thumbnail({ id: p.graphic, mainUrl: p.mainUrl, thumbnailUrl: p.thumbnailUrl }, p.data)
        : div({ class: 'og-thumb missing' }, span({}, t('browser.missingGraphic'))),
      div(
        { class: 'og-meta sc-card-body' },
        span({ class: 'og-name sc-card-title', title: p.graphicName }, p.name),
        div(
          { class: 'sc-card-actions' },
          remove,
          ctx.ui.IconBtn({ class: 'og-act', icon: 'plus', title: t('browser.add'), onClick: (e) => (e.stopPropagation(), loadPreset(p, O.nextLayer(state))) }),
        ),
      ),
    );
    // The preset's context menu: load it, put it in the Rundown, then its own actions (rename, thumbnail…).
    ctx.ui.contextMenu(card, () => [
      { icon: 'plus', label: t('browser.add'), disabled: !p.available, onClick: () => loadPreset(p, O.nextLayer(state)) },
      { icon: 'list', label: t('browser.addToRundown'), disabled: !p.available, onClick: () => addToRundown(presetCue(p)) },
      '-',
      ...presetMenu(p, card),
    ]);
    return card;
  };

  // Cards are cached (one element per kind + id) and only rebuilt when the lists change: filtering
  // toggles `hidden` on the existing nodes, so a keystroke never reloads an <img>/<iframe> thumbnail.
  let cards = []; // the base item list in sorted order: [{ kind, item, name, text, el }]
  let cardsDirty = true;

  const buildCards = () => {
    cards = [
      ...graphics.map((g) => ({ kind: 'graphic', item: g, name: g.name, text: `${g.name} ${g.id} ${g.description ?? ''}` })),
      ...presets.map((p) => ({ kind: 'preset', item: p, name: p.name, text: `${p.name} ${p.graphicName} ${p.graphic} ${p.description ?? ''}` })),
    ]
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }) || (a.kind === b.kind ? 0 : a.kind === 'graphic' ? -1 : 1))
      .map((it) => ({ ...it, el: it.kind === 'graphic' ? Card(it.item) : PresetCard(it.item) }));
    grid.replaceChildren(...cards.map((c) => c.el));
    cardsDirty = false;
  };

  const render = () => {
    if (!online.val) {
      grid.replaceChildren();
      cards = [];
      cardsDirty = true; // come back online with cards for the lists as they are then
      empty.textContent = t('common.backendDown');
      empty.hidden = false;
      return;
    }
    if (cardsDirty) buildCards();
    const q = filter.toLowerCase();
    // A preset belongs to the category of its graphic; a preset whose graphic is gone is 'other'.
    const graphicCategory = new Map(graphics.map((g) => [g.id, g.category || 'other']));
    const categoryOf = (it) =>
      it.kind === 'graphic' ? it.item.category || 'other' : graphicCategory.get(it.item.graphic) || 'other';
    const inCategory = (it) =>
      category === 'all'
        ? true
        : category === 'graphics'
          ? it.kind === 'graphic'
          : category === 'presets'
            ? it.kind === 'preset'
            : categoryOf(it) === categoryName(category);
    let shown = 0;
    for (const it of cards) {
      it.el.hidden = !(inCategory(it) && (!q || it.text.toLowerCase().includes(q)));
      if (!it.el.hidden) shown++;
    }
    empty.textContent = graphics.length + presets.length ? (shown ? '' : t('browser.noMatch')) : t('browser.empty');
    empty.hidden = !!shown;
    scaleThumbs();
  };

  ctx.backend.onChange((up) => {
    online.val = up;
    cardsDirty = true; // availability changed: the cards may have been detached while offline
    render();
  });

  // iframe thumbnails render at 1920×1080 and are scaled to the card width (measure a visible card:
  // a filtered-out one has no layout box)
  const scaleThumbs = () => {
    const box = grid.querySelector('.og-card:not([hidden]) .og-thumb');
    if (box) grid.style.setProperty('--og-s', String(box.clientWidth / 1920));
  };
  const ro = new ResizeObserver(scaleThumbs);
  ro.observe(grid);

  van.add(el, div({ class: 'sc-view og-panel' }, div({ class: 'sc-scroll' }, empty, grid)));

  // ── header ──
  // Type/category before the text filter: 190 cards become a short list without knowing a filename.
  const categorySelect = ctx.header.addSelect({
    options: categoryOptions(),
    value: category,
    title: t('browser.categoryTitle'),
    onChange: (v) => {
      category = v;
      ctx.state.set({ category });
      render();
    },
  });
  categorySelect.el.setAttribute('aria-label', t('browser.categoryTitle'));
  ctx.header.addInput({
    value: filter,
    type: 'search',
    placeholder: t('browser.filter'),
    title: t('browser.filter'),
    onInput: (v) => {
      filter = v;
      ctx.state.set({ filter });
      render();
    },
  });
  // View mode: cards or compact rows with small thumbnails, saved per panel. The icon is the state.
  const rowsMode = ctx.state.get().rows === true;
  grid.classList.toggle('rows', rowsMode);
  const viewToggle = ctx.header.addToggle({
    icon: rowsMode ? 'list' : 'grid',
    title: t(rowsMode ? 'browser.cardsView' : 'browser.rowsView'),
    value: rowsMode,
    onChange: (v) => {
      grid.classList.toggle('rows', v);
      ctx.state.set({ rows: v });
      viewToggle.setIcon(v ? 'list' : 'grid');
      viewToggle.setTitle(t(v ? 'browser.cardsView' : 'browser.rowsView'));
      scaleThumbs();
    },
  });
  const picker = Object.assign(document.createElement('input'), { type: 'file', multiple: true, hidden: true });
  picker.addEventListener('change', async () => {
    const chosen = [...picker.files];
    picker.value = '';
    const manifest = chosen.find((f) => f.name.endsWith('.ograf.json'));
    if (!manifest) return ctx.toast?.(t('browser.needManifest'), 'warn');
    const folder = manifest.name.replace(/\.ograf\.json$/, '').replace(/[^\w.-]+/g, '-');
    try {
      for (const f of chosen) await ctx.files.upload(f, `graphics/${folder}`);
      ctx.toast?.(t('browser.uploadedN', { n: chosen.length, folder }), 'info');
    } catch (err) {
      O.fail(err);
    }
  });
  el.append(picker);
  ctx.header.addSpacer();
  ctx.header.addButton({ icon: 'upload', label: t('browser.upload'), title: t('browser.uploadTitle'), onClick: () => picker.click() });
  ctx.header.addButton({ icon: 'refresh', title: t('browser.rescan'), onClick: () => O.api('rescan').catch(O.fail) });

  const offGraphics = O.onGraphics((g, err) => {
    graphics = [...g].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    categories = [...new Set(graphics.map((x) => x.category || 'other'))].sort((a, b) => a.localeCompare(b));
    // A category that disappeared from the library falls back to all rather than hiding every card.
    if (!categoryAvailable(category)) {
      category = 'all';
      ctx.state.set({ category });
    }
    categorySelect.setOptions(categoryOptions());
    categorySelect.value = category;
    if (err) empty.textContent = t('common.backendDown');
    cardsDirty = true;
    render();
  });
  const offPresets = O.onPresets((p, err) => {
    presets = p;
    if (err) empty.textContent = t('common.backendDown');
    cardsDirty = true;
    render();
  });
  // The Browser loads into the channel of the selected source (selection.renderer). onRenderers keeps that
  // default valid when it is the only panel open; selection changes re-target the load destination.
  const offChannels = O.onRenderers(() => {});
  let offState = O.watchRenderer(selection.get().renderer, (s) => (state = s));
  const offSel = selection.on((s) => {
    if (s.renderer === state?.id) return;
    offState?.();
    offState = O.watchRenderer(s.renderer, (st) => (state = st));
  });
  return () => {
    ro.disconnect();
    offGraphics();
    offPresets();
    offSel();
    offChannels?.();
    offState?.();
  };
}
