/**
 * OGraf Browser panel (./OgrafBrowser): every graphic and preset as a card with a thumbnail.
 *
 *  - Graphic thumbnails: the manifest's `thumbnails`, else a live render of the graphic with its default data.
 *  - Preset thumbnails: their explicit thumbnail, else a live render with the preset's data. Factory presets
 *    (`v_presets` in the graphic manifest) and user presets (`ograf.presets.*` in KV) are both listed.
 *  - Double-click (or Enter) loads the graphic/preset on a new source of the selected renderer; ＋ adds another
 *    source. Cards can be dragged onto the Sources panel or the Compositor: onto a source/box to replace it,
 *    elsewhere for a new source.
 *  - Header: filter, rescan, upload (the graphic's files: its .ograf.json, .mjs and assets).
 *  - User preset cards have a ⋯ menu (rename, thumbnail, delete); factory presets can be copied to user presets.
 */
export const icon = 'grid'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)
import { openMenu } from '@studio/ui-kit';
import { ograf, selection, thumbnail } from '../common.js';

export function mount(el, ctx) {
  const { van, t } = ctx;
  const { cx } = ctx.ui;
  const { div, span, button } = van.tags;
  const O = ograf(ctx);

  let filter = ctx.state.get().filter ?? '';
  let graphics = [];
  let presets = [];
  let state = null;
  const online = van.state(ctx.backend.online);
  const grid = ctx.ui.Grid({ min: '150px', class: 'og-grid', role: 'listbox', 'aria-label': t('browser.title') });
  const empty = div({ class: 'og-hint' });

  const select = (card) => {
    grid.querySelectorAll('.og-card.sel').forEach((c) => c.classList.remove('sel'));
    card.classList.add('sel');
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
          else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') card.nextElementSibling?.focus();
          else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') card.previousElementSibling?.focus();
          else return;
          e.preventDefault();
        },
        ondragstart: (e) => {
          e.dataTransfer.setData('application/x-ograf-graphic', g.id);
          e.dataTransfer.setData('text/plain', g.id);
          e.dataTransfer.effectAllowed = 'copy';
        },
      },
      thumbnail(g),
      div(
        { class: 'og-meta sc-card-body' },
        span({ class: 'og-name sc-card-title' }, g.name),
        g.stepCount > 1 || g.stepCount === -1 ? span({ class: 'og-badge', title: t('browser.stepsTitle') }, g.stepCount === -1 ? t('browser.steps') : t('browser.stepsN', { n: g.stepCount })) : null,
        ctx.ui.IconBtn({ class: 'og-act', icon: 'plus', title: t('browser.add'), onClick: (e) => (e.stopPropagation(), loadOn(g, O.nextLayer(state))) }),
      ),
    );
    return card;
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
          icon: '⧉',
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
      { icon: '✎', label: t('presets.rename'), onClick: () => renamePreset(p, card) },
      ...(selected.instanceId && selected.graphicId === p.graphic
        ? [{
            icon: '⟳',
            label: t('presets.update'),
            onClick: () =>
              O.presetSave({ presetKey: p.key, renderer: selected.renderer, graphicInstanceId: selected.instanceId })
                .then(() => ctx.toast?.(t('presets.updated', { name: p.name }), 'info'))
                .catch(O.fail),
          }]
        : []),
      { icon: '▧', label: t('presets.setThumbnail'), onClick: () => chooseThumbnail(p) },
      ...(p.thumbnailUrl ? [{ icon: '⌫', label: t('presets.removeThumbnail'), onClick: () => O.presetSave({ presetKey: p.key, thumbnail: null }).catch(O.fail) }] : []),
      '-',
      {
        icon: '✕',
        label: t('presets.delete'),
        onClick: () => {
          if (!confirm(t('presets.deleteConfirm', { name: p.name }))) return;
          O.presetDelete({ presetKey: p.key })
            .then(() => ctx.toast?.(t('presets.deleted', { name: p.name }), 'info'))
            .catch(O.fail);
        },
      },
    ];
  };

  const PresetCard = (p) => {
    const actions = ctx.ui.IconBtn({
      class: 'og-act',
      icon: 'more',
      title: t('presets.menu'),
      onClick: (e) => {
        e.stopPropagation();
        openMenu(actions, presetMenu(p, card), { fromKeyboard: e.detail === 0 });
      },
    });
    const card = div(
      {
        class: 'og-card sc-card preset',
        role: 'option',
        tabindex: '0',
        draggable: p.available ? 'true' : 'false',
        'data-id': p.id,
        title: `${p.name}\n${p.graphicName}${p.factory ? ` · ${t('presets.factory')}` : ''}${p.description ? `\n${p.description}` : ''}\n${t('browser.presetHint')}`,
        onclick: () => select(card),
        ondblclick: (e) => {
          if (e.target.closest('button') || !p.available) return;
          loadPreset(p, O.nextLayer(state));
        },
        onkeydown: (e) => {
          if (e.target !== card) return;
          if (e.key === 'Enter' && p.available) loadPreset(p, O.nextLayer(state));
          else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') card.nextElementSibling?.focus();
          else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') card.previousElementSibling?.focus();
          else return;
          e.preventDefault();
        },
        ondragstart: (e) => {
          if (!p.available) return e.preventDefault();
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
        span({ class: 'og-badge preset', title: p.factory ? t('presets.factory') : t('presets.user') }, t('browser.preset')),
        actions,
        ctx.ui.IconBtn({ class: 'og-act', icon: 'plus', title: t('browser.add'), onClick: (e) => (e.stopPropagation(), loadPreset(p, O.nextLayer(state))) }),
      ),
    );
    return card;
  };

  const render = () => {
    if (!online.val) {
      grid.replaceChildren();
      empty.textContent = t('common.backendDown');
      empty.hidden = false;
      return;
    }
    const q = filter.toLowerCase();
    const items = [
      ...graphics.map((g) => ({ kind: 'graphic', item: g, name: g.name, text: `${g.name} ${g.id} ${g.description ?? ''}` })),
      ...presets.map((p) => ({ kind: 'preset', item: p, name: p.name, text: `${p.name} ${p.graphicName} ${p.graphic} ${p.description ?? ''}` })),
    ];
    const shown = items
      .filter((it) => !q || it.text.toLowerCase().includes(q))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }) || (a.kind === b.kind ? 0 : a.kind === 'graphic' ? -1 : 1));
    grid.replaceChildren(...shown.map((it) => (it.kind === 'graphic' ? Card(it.item) : PresetCard(it.item))));
    empty.textContent = graphics.length + presets.length ? (shown.length ? '' : t('browser.noMatch')) : t('browser.empty');
    empty.hidden = !!shown.length;
    scaleThumbs();
  };

  ctx.backend.onChange((up) => {
    online.val = up;
    render();
  });

  // iframe thumbnails render at 1920×1080 and are scaled to the card width
  const scaleThumbs = () => {
    const box = grid.querySelector('.og-thumb');
    if (box) grid.style.setProperty('--og-s', String(box.clientWidth / 1920));
  };
  const ro = new ResizeObserver(scaleThumbs);
  ro.observe(grid);

  van.add(el, div({ class: 'og-panel' }, div({ class: 'og-scroll' }, empty, grid)));

  // ── header ──
  // View mode: cards or compact rows with small thumbnails, saved per panel. The icon is the state.
  const rowsMode = ctx.state.get().rows === true;
  grid.classList.toggle('rows', rowsMode);
  const viewToggle = ctx.header.addToggle({
    icon: rowsMode ? '☰' : '▦',
    title: t(rowsMode ? 'browser.cardsView' : 'browser.rowsView'),
    value: rowsMode,
    onChange: (v) => {
      grid.classList.toggle('rows', v);
      ctx.state.set({ rows: v });
      viewToggle.setIcon(v ? '☰' : '▦');
      viewToggle.setTitle(t(v ? 'browser.cardsView' : 'browser.rowsView'));
      scaleThumbs();
    },
  });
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
  ctx.header.addButton({ icon: '⟳', title: t('browser.rescan'), onClick: () => O.api('rescan').catch(O.fail) });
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
  ctx.header.addButton({ icon: '⇪', label: t('browser.upload'), title: t('browser.uploadTitle'), onClick: () => picker.click() });

  const offGraphics = O.onGraphics((g, err) => {
    graphics = [...g].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    if (err) empty.textContent = t('common.backendDown');
    render();
  });
  const offPresets = O.onPresets((p, err) => {
    presets = p;
    if (err) empty.textContent = t('common.backendDown');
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
