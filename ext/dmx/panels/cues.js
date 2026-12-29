/**
 * Cues: all cuelists under each other, every one with a header of its own; the pane header stays empty.
 *
 * A cuelist's header: the button that folds its cues away, its name, where it is, its look (table, pictures of the stage), BACK / GO / OFF (the backend's
 * commands, or an absolute take with no backend) and ＋, which stores the programmer and the effects the operator runs
 * as a new cue after the last one. A click on the name selects the cuelist: the Inspector has its settings and level, and
 * Space and ← are for it. So they are for the cuelist that was used last. Its context menu deletes it (a second click confirms).
 * Both looks show a cue by its own image, else the colors the cue makes, or a picture of the stage in it
 * (lib/stage-pictures.js).
 * Tiles: a tile takes its cue, dragged to the Rundown it is a cue there; its name and number stand on the picture. The live tile has a red frame and the next one a green frame.
 * Table: one row per cue (`dmx/cue/<cuelist>/<cue>`), the live cue with the red bar and the next one with the green bar;
 * name and times edit in place. A row's GO takes that cue, Update merges the programmer into it, delete holds. The
 * tables have their columns in common.
 * The panel's state: `cuelist` (the selected one), `tables`, `stage` and `folded` (the cuelists that show so), `cueCols`.
 */
export const icon = 'cue'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'sequence';
import { useShow } from '../lib/store.js';
import { cueContent, cueKey, cuesOf, fmtCue, list, mergeCue, nextId, recordKey } from '../lib/model.js';
import { currentOf, nextCueId } from '../lib/sequencer.js';
import { cueThumb, effectThumb } from '../lib/thumbs.js';
import { createTiles, idColumn, showTable } from '../lib/objects.js';
import { openPictures } from '../lib/pictures.js';
import { stagePictures } from '../lib/stage-pictures.js';
import { dmxSelection, injectStyles, kindTitle, label, newCue, newRecord, patchRecord, playback, putRecord } from '../lib/ui.js';

const CSS = `
.dmx-cl-h { position:sticky; top:0; z-index:5; display:flex; align-items:stretch; gap:1px; min-height:24px; background:var(--header); }
.dmx-cl-h.is-live::before { content:''; position:absolute; z-index:1; inset:0 auto 0 0; width:3px; background:var(--tally); pointer-events:none; }
.dmx-cl-h.is-sel { background:var(--select); }
.dmx-cl-h > * { flex:none; }
.dmx-cl-h > [hidden] { display:none; }
.dmx-cl-h > .sc-btn { height:auto; }
.dmx-cl-name { all:unset; box-sizing:border-box; flex:1; min-width:0; padding:0 8px; font:600 12px/24px var(--sans); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; cursor:pointer; }
.dmx-cl-name:hover { background:color-mix(in srgb, var(--text) 8%, transparent); }
.dmx-cl-name:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.dmx-cl-pos { align-self:center; padding:0 8px; font:12px var(--mono); font-variant-numeric:tabular-nums; color:var(--text-dim); }
.dmx-cl-body { overflow-x:auto; }
.dmx-cl-add { width:100%; }
.sc-tiles.dmx-cue-grid { grid-template-columns:repeat(8, minmax(0, 1fr)); }
.dmx-cue-grid .sc-tile { justify-content:flex-end; align-items:stretch; aspect-ratio:1; min-height:0; padding:0; background:var(--bg-deep); text-align:left; }
.dmx-cue-grid .sc-tile > .sc-tile-thumb { inset:0; width:100%; height:100%; opacity:1; }
.dmx-cue-grid img.sc-tile-thumb { object-fit:cover; }
.dmx-cue-grid svg.sc-tile-thumb { box-sizing:border-box; padding:8%; }
.dmx-cue-grid .sc-tile:hover > .sc-tile-thumb { filter:brightness(1.2); }
.dmx-cue-grid :is(.sc-tile-num, .sc-tile-label) { color:#fff; text-shadow:0 0 2px #000, 0 0 2px #000, 0 1px 4px #000; }
.dmx-cue-grid .sc-tile-num { top:4px; right:5px; font-size:12px; }
.dmx-cue-grid .sc-tile-label { margin:0 5px 4px; }
.dmx-cue-grid .sc-tile:is(.is-live, .is-next, .is-sel)::before { inset:0; width:auto; background:none; border:2px solid var(--accent); box-shadow:inset 0 0 0 1px var(--bg-deep); }
.dmx-cue-grid .sc-tile.is-next::before { border-color:color-mix(in srgb, var(--ok) 65%, transparent); }
.dmx-cue-grid .sc-tile.is-live::before { border-color:var(--tally); }
`;

export function mount(el, ctx) {
  const { h, Banner, Btn, Empty, IconBtn } = ctx.ui;
  const t = ctx.t;
  injectStyles(ctx);
  const show = useShow(ctx);
  const model = show.model;
  const sel = dmxSelection(ctx, show);
  const pb = playback(ctx, show);

  // ── the selected cuelist: the one that was picked or used last ──
  let chosen = ctx.state.get().cuelist ?? null;
  const cuelist = () => (model.rec.cuelist.has(chosen) ? chosen : (list(model, 'cuelist')[0]?.id ?? null));
  const choose = (cl) => {
    if (cl === chosen || !model.rec.cuelist.has(cl)) return;
    ctx.state.set({ cuelist: (chosen = cl) });
    render();
  };
  ctx.commands.context(() => (cuelist() != null ? { cuelist: cuelist() } : undefined));

  // ── the look of each cuelist ──
  const looksSo = (key, cl) => (ctx.state.get()[key] ?? []).includes(cl);
  const setLook = (key, cl, on) => {
    const others = (ctx.state.get()[key] ?? []).filter((id) => id !== cl && model.rec.cuelist.has(id));
    ctx.state.set({ [key]: on ? [...others, cl] : others });
    render();
  };

  const banner = Banner({ level: 'warn', hidden: true }, t('common.outputDown'));
  const none = Empty(t('cues.none'));
  const host = h('div', {});
  const addBtn = Btn({ class: 'dmx-cl-add', icon: 'plus', title: t('cues.addCuelist'), onClick: addCuelist });
  el.append(h('div', { class: 'sc-view' }, h('style', {}, CSS), banner, h('div', { class: 'sc-scroll dmx-cues' }, none, host, addBtn)));

  // ── actions ──
  function addCuelist() {
    const id = nextId(model, 'cuelist');
    putRecord(ctx, recordKey('cuelist', id), newRecord(model, 'cuelist', id, t));
    sel.pick('cuelist', id);
  }
  function store(cl) {
    const id = Math.floor(cuesOf(model, cl).at(-1)?.id ?? 0) + 1;
    putRecord(ctx, cueKey(cl, id), newCue(model, cl, cueContent(model) ?? { values: [], effects: [] }));
    sel.pick('cue', id, { cuelist: cl });
  }
  function update(cl, cue) {
    const content = cueContent(model);
    if (!content) return ctx.toast(t('cmd.emptyProgrammer'), 'warn');
    putRecord(ctx, cueKey(cl, cue.id), mergeCue(cue, content));
  }
  function removeCuelist(id) {
    for (const c of cuesOf(model, id)) ctx.kv.write(cueKey(id, c.id), undefined);
    ctx.kv.write(recordKey('cuelist', id), undefined);
  }

  // ── what a cue looks like ──
  let stage = null; // the pictures of the stage, while they show
  function stopStage() {
    stage?.dispose();
    stage = null;
  }
  ctx.addDisposer(stopStage);

  // Thumbnails by a cue's values: the panel renders on every change of the show, the colors are worked out once.
  let looks = new WeakMap();
  let looksOf = null; // the rig they are of
  function lookOf(cue) {
    if (looksOf !== show.index()) [looks, looksOf] = [new WeakMap(), show.index()];
    if (!cue.values) return null;
    if (!looks.has(cue.values)) looks.set(cue.values, cueThumb(model, cue));
    return looks.get(cue.values);
  }
  /** The picture of a cue: the cue's image, the stage or its colors; a cue of effects alone looks like its first effect. */
  function pictureOf(cl, cue) {
    if (cue.image) return { image: cue.image };
    const thumb = lookOf(cue);
    const effect = cue.effects?.length ? model.rec.effect.get(cue.effects[0].effect) : null;
    if (!thumb && effect) return { image: effect.image, thumb: effectThumb(model, effect, (row) => show.effectLook(cue.effects[0].effect, row)) };
    return { image: (thumb && looksSo('stage', cl) && stage?.of(`${cl}/${cue.id}`, cue)) || '', thumb };
  }

  // ── the grid ──
  const nameOfCue = (c) => c.name || `${kindTitle(t, 'cue')} ${fmtCue(c.id)}`;
  async function addToRundown(cue) {
    const res = await ctx.ui.addCue(cue);
    if (res) ctx.toast(t('common.addedToRundown', { title: cue.title, rundown: res.rundown ?? '' }), 'info');
    else if (!ctx.ui.canAddCue()) ctx.toast(t('common.noRundown'), 'warn');
  }
  function cueGrid(cl) {
    const cueOf = (id) => cuesOf(model, cl).find((c) => c.id === id);
    /** The cue of a rundown that takes this one. */
    const inRundown = ({ id }) => ({ item: 'dmx.cue', title: nameOfCue(cueOf(id)), actions: [{ address: `dmx/cuelist/${cl}/current`, value: id }] });
    const tiles = createTiles(ctx, {
      className: 'dmx-cue-grid',
      size: { w: 240, h: 240 },
      onClick: ({ id }) => {
        choose(cl);
        if (id !== currentOf(model, cl)) pb.take(cl, id);
      },
      cue: inRundown,
      menu: ({ id }) => [
        { icon: 'plus', label: t('common.addToRundown'), onClick: () => addToRundown(inRundown({ id })) },
        { icon: 'edit', label: t('objects.edit'), onClick: () => sel.pick('cue', id, { cuelist: cl }) },
        { icon: 'image', label: t('image.pick'), onClick: () => openPictures(ctx, tiles.el.querySelector(`[data-id="${id}"]`), { value: cueOf(id)?.image ?? '', set: 'preset', onPick: (image) => patchRecord(ctx, cueKey(cl, id), { image }) }) },
      ],
    });
    const empty = Empty(t('cues.empty'));
    return {
      el: h('div', {}, empty, tiles.el),
      setRows(cues) {
        empty.hidden = cues.length > 0;
        const [live, next] = [currentOf(model, cl), nextCueId(model, cl)];
        tiles.set(
          cues.map((c) => {
            const state = [c.id === live ? 'is-live' : c.id === next ? 'is-next' : '', sel.isPicked('cue', c.id, cl) ? 'is-sel' : ''].filter(Boolean).join(' ');
            const name = nameOfCue(c);
            return { id: c.id, num: fmtCue(c.id), label: name, title: name, state, current: c.id === live, ...pictureOf(cl, c) };
          }),
        );
      },
    };
  }

  // ── the cuelists ──
  const parts = new Map(); // cuelist → its header, and the view under it (`table`: which one)

  /** The panel's state for the table of a cuelist: the columns changed in it are those of the other tables too. */
  const columnsOf = (cl) => ({
    get: ctx.state.get,
    set(patch) {
      ctx.state.set(patch);
      for (const [id, p] of parts) if (id !== cl && p.table) p.view = null;
      render();
    },
  });

  function cueTable(cl) {
    const effects = (r) => (r.effects ?? []).map((e) => model.rec.effect.get(e.effect)?.name || `#${e.effect}`).join(', ');
    return showTable(ctx, model, {
      kind: 'cue',
      keyOf: (r) => cueKey(cl, r.id),
      before: [{ ...idColumn((r) => fmtCue(r.id)), width: '48px' }],
      look: (r) => pictureOf(cl, r),
      fields: ['name', 'effects', 'fadeSec', 'delaySec', 'autoFollowSec', 'timeSec', 'values'],
      cells: { name: { cell: (r) => r.name || t('cues.unnamed') }, effects: { value: effects, cell: effects, version: effects, edit: null, width: 'minmax(64px, 1fr)', align: 'left', mono: false } },
      label: t('panels.cues'),
      empty: t('cues.empty'),
      rowSelected: (r) => sel.isPicked('cue', r.id, cl),
      rowClass: (r) => (r.id === currentOf(model, cl) ? 'is-live' : r.id === nextCueId(model, cl) ? 'is-next' : ''),
      onRowClick: (r) => sel.pick('cue', r.id, { cuelist: cl }),
      fill: false,
      state: columnsOf(cl),
      store: 'cueCols',
      sort: { column: 'id', dir: 1 },
      actions: {
        cell: (r) => [
          { icon: 'play', title: t('cues.take', { cue: fmtCue(r.id) }), onClick: () => pb.take(cl, r.id) },
          { icon: 'record', title: t('cues.update'), onClick: () => update(cl, r) },
          { icon: 'trash', title: t('cues.delete'), danger: true, confirm: true, onClick: () => ctx.kv.write(cueKey(cl, r.id), undefined) },
        ],
      },
    });
  }

  function cuelistPart(cl) {
    /** A button of the header: what it does is for this cuelist, which is the selected one from then on. */
    const act = (fn) => () => {
      choose(cl);
      fn(cl);
    };
    const foldBtn = IconBtn({ icon: 'chevronDown', title: t('cues.fold'), onClick: () => setLook('folded', cl, !looksSo('folded', cl)) });
    const name = h('button', { type: 'button', class: 'dmx-cl-name', onclick: () => sel.pick('cuelist', cl) });
    const position = h('span', { class: 'dmx-cl-pos', title: t('playback.position') });
    const tableBtn = IconBtn({ icon: 'list', title: t('objects.table'), onClick: () => setLook('tables', cl, !looksSo('tables', cl)) });
    const stageBtn = IconBtn({ icon: 'stage', title: t('cues.stage'), onClick: () => setLook('stage', cl, !looksSo('stage', cl)) });
    const goBtn = Btn({ label: 'GO', class: 'sc-btn-primary', onClick: act(pb.go) });
    const head = h(
      'div',
      { class: 'dmx-cl-h' },
      foldBtn,
      name,
      position,
      tableBtn,
      stageBtn,
      IconBtn({ icon: 'chevronLeft', title: t('playback.back'), onClick: act(pb.back) }),
      goBtn,
      IconBtn({ icon: 'stop', title: t('playback.off'), onClick: act(pb.off) }),
      IconBtn({ icon: 'plus', title: t('cues.store'), onClick: () => store(cl) }),
    );
    ctx.ui.contextMenu(head, () => [{ icon: 'trash', label: t('cues.deleteCuelist'), confirm: true, onClick: () => removeCuelist(cl) }]);
    const body = h('div', { class: 'dmx-cl-body' });
    const part = { el: h('section', { 'data-cuelist': cl }, head, body), view: null, table: false };
    const press = (btn, on) => {
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', String(on));
    };
    part.update = () => {
      const [table, folded] = [looksSo('tables', cl), looksSo('folded', cl)];
      if (!folded && (!part.view || part.table !== table)) {
        part.table = table;
        part.view = table ? cueTable(cl) : cueGrid(cl);
        body.replaceChildren(part.view.el);
      }
      const cues = cuesOf(model, cl);
      if (!folded) part.view.setRows(cues);
      const [cur, next, selected] = [currentOf(model, cl), nextCueId(model, cl), cl === cuelist()];
      head.classList.toggle('is-live', cur > 0);
      head.classList.toggle('is-sel', selected);
      name.textContent = name.title = label(model, 'cuelist', cl);
      name.setAttribute('aria-pressed', String(selected));
      position.textContent = cues.length ? `${cues.findIndex((c) => c.id === cur) + 1 || '—'}/${cues.length}` : '';
      if (body.hidden !== folded || !foldBtn.hasAttribute('aria-expanded')) {
        body.hidden = folded;
        foldBtn.firstChild.replaceChildren(ctx.ui.iconEl(folded ? 'chevronRight' : 'chevronDown', { size: 13 }));
        foldBtn.title = t(folded ? 'cues.unfold' : 'cues.fold');
        foldBtn.setAttribute('aria-label', foldBtn.title);
        foldBtn.setAttribute('aria-expanded', String(!folded));
      }
      press(tableBtn, table);
      press(stageBtn, looksSo('stage', cl));
      tableBtn.hidden = stageBtn.hidden = folded;
      const go = next != null ? t('playback.goTo', { cue: fmtCue(next), name: cues.find((c) => c.id === next)?.name ?? '' }) : t('playback.go');
      goBtn.title = selected ? ctx.commands.titleFor(go, 'dmx.go') : go;
      goBtn.setAttribute('aria-label', go);
    };
    return part;
  }

  function render() {
    const ids = list(model, 'cuelist').map((c) => c.id);
    if (ids.some((cl) => looksSo('stage', cl) && !looksSo('folded', cl))) stage ??= stagePictures(ctx, show, { onPicture: render, onError });
    else stopStage();
    for (const id of parts.keys()) if (!ids.includes(id)) parts.delete(id);
    for (const id of ids) {
      if (!parts.has(id)) parts.set(id, cuelistPart(id));
      parts.get(id).update();
    }
    const els = ids.map((id) => parts.get(id).el);
    if (els.length !== host.children.length || els.some((x, i) => host.children[i] !== x)) host.replaceChildren(...els);
    none.hidden = ids.length > 0;
    banner.hidden = ctx.backend.online;
  }

  function onError(err) {
    console.warn('dmx cues: pictures of the stage:', err);
    ctx.toast(t('stage.noWebgl'), 'warn');
    ctx.state.set({ stage: [] });
    render();
  }

  // The programmer moves at fader speed and shows nowhere here.
  show.on((change) => (change.all || change.structural || [...change.kinds].some((k) => k !== 'programmer')) && render());
  sel.on((cur) => {
    const cl = cur.kind === 'dmx.cuelist' ? cur.id : cur.kind === 'dmx.cue' ? cur.cuelist : null;
    if (cl != null && cl !== chosen) ctx.state.set({ cuelist: (chosen = cl) });
    render();
  });
  ctx.backend.onChange(render);
  render();
}
