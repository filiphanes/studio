/**
 * Cues: the cue sheet of one cuelist, or the sheet of all cuelists (chosen in the header, remembered per panel).
 *
 * Cue sheet: one row per cue (`dmx/cue/<cuelist>/<cue>`), the live cue with the red bar and the next one with the
 * green bar; name and times edit in place. A row's GO takes that cue; ＋ stores the programmer and the effects the
 * operator runs as a new cue after the last one, a row's Update merges them into it, delete holds. The header carries the cuelist's
 * BACK / GO / OFF (the backend's commands, or an absolute take with no backend).
 * Cue grid: the same sheet as tiles for whoever only runs the show (a toggle in the header, `view` in the panel's state).
 * A tile takes its cue; it shows the cue's own image, else the colors the cue makes, or with the header's other toggle a
 * picture of the stage in it (lib/stage-pictures.js). The header keeps its buttons; editing stays with the table and the Inspector.
 * Cuelist sheet: the cuelists' settings in place, their level as a knob, current cue and GO / OFF per row;
 * double-click opens a cuelist's cue sheet. Clicking a row selects it for the Inspector.
 */
export const icon = 'cue'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'sequence';
import { useShow } from '../lib/store.js';
import { cueContent, cueKey, cuesOf, fmtCue, list, mergeCue, nextId, recordKey } from '../lib/model.js';
import { currentOf, nextCueId } from '../lib/sequencer.js';
import { areasSpec, cueThumb, effectSpec } from '../lib/thumbs.js';
import { createTiles, idColumn, pickView, showTable, thumbColumn } from '../lib/objects.js';
import { openPictures } from '../lib/pictures.js';
import { stagePictures } from '../lib/stage-pictures.js';
import { dmxSelection, injectStyles, kindTitle, label, newCue, newRecord, patchRecord, playback, putRecord, setOptions } from '../lib/ui.js';

const ALL = 'all';

const CSS = `
.sc-tiles.dmx-cue-grid { grid-template-columns:repeat(5, minmax(0, 1fr)); }
.dmx-cue-grid .sc-tile { display:grid; grid-template:minmax(0, 1fr) auto / auto minmax(0, 1fr); align-items:center; aspect-ratio:4 / 3; padding:0; background:var(--bg-deep); font-size:15px; text-align:left; }
.dmx-cue-grid .sc-tile > .sc-tile-thumb { position:static; grid-area:1 / 1 / 2 / 3; width:100%; height:100%; min-height:0; opacity:1; }
.dmx-cue-grid img.sc-tile-thumb { object-fit:cover; }
.dmx-cue-grid svg.sc-tile-thumb { box-sizing:border-box; padding:20px; }
.dmx-cue-grid :is(.sc-tile-num, .sc-tile-label) { position:static; grid-row:2; align-self:stretch; display:flex; align-items:center; min-height:34px; padding:0 8px; background:var(--panel-2); text-shadow:none; }
.dmx-cue-grid .sc-tile-num { padding-right:0; font-size:13px; color:var(--text-dim); }
.dmx-cue-grid .sc-tile-label { display:block; line-height:34px; white-space:nowrap; text-overflow:ellipsis; }
.dmx-cue-grid .sc-tile:hover :is(.sc-tile-num, .sc-tile-label) { background:color-mix(in srgb, var(--text) 12%, var(--panel-2)); }
.dmx-cue-grid .sc-tile:is(.is-live, .is-next, .is-sel)::before { inset:0; width:auto; background:none; border:2px solid var(--accent); box-shadow:inset 0 0 0 1px var(--bg-deep); }
.dmx-cue-grid .sc-tile.is-next::before { border-color:color-mix(in srgb, var(--ok) 65%, transparent); }
.dmx-cue-grid .sc-tile.is-live::before { border-color:var(--tally); }
`;

export function mount(el, ctx) {
  const { h, Banner, Empty } = ctx.ui;
  const t = ctx.t;
  injectStyles(ctx);
  const show = useShow(ctx);
  const model = show.model;
  const sel = dmxSelection(ctx, show);
  const pb = playback(ctx, show);

  let sheet = ctx.state.get().sheet ?? null; // ALL or a cuelist id
  const cuelist = () => {
    if (sheet === ALL) return null;
    const id = Number(sheet);
    return model.rec.cuelist.has(id) ? id : (list(model, 'cuelist')[0]?.id ?? null);
  };
  const open = (s) => {
    sheet = s;
    ctx.state.set({ sheet });
    render(true);
  };

  // ── header: sheet · readout · table or grid · pictures of the stage · spacer · back · GO · off · add ──
  const picker = ctx.header.addSelect({ title: t('cues.sheet'), onChange: (v) => open(v === ALL ? ALL : Number(v)) });
  const readout = ctx.header.addText('', { mono: true, title: t('playback.position') });
  let view = pickView(ctx.state.get().view, undefined, 'table');
  const viewToggle = ctx.header.addToggle({
    icon: 'list',
    title: t('objects.table'),
    value: view === 'table',
    onChange: (on) => {
      view = on ? 'table' : 'tiles';
      ctx.state.set({ view });
      render();
    },
  });
  const stageToggle = ctx.header.addToggle({
    icon: 'stage',
    title: t('cues.stage'),
    value: ctx.state.get().pictures === 'stage',
    onChange: (on) => {
      ctx.state.set({ pictures: on ? 'stage' : null });
      render();
    },
  });
  ctx.header.addSpacer();
  const backBtn = ctx.header.addButton({ icon: 'chevronLeft', pin: true, title: t('playback.back'), onClick: () => cuelist() != null && pb.back(cuelist()) });
  const goBtn = ctx.header.addButton({ label: 'GO', title: t('playback.go'), variant: 'go', onClick: () => cuelist() != null && pb.go(cuelist()) });
  const offBtn = ctx.header.addButton({ icon: 'stop', pin: true, title: t('playback.off'), onClick: () => cuelist() != null && pb.off(cuelist()) });
  const addBtn = ctx.header.addButton({ icon: 'plus', title: t('cues.store'), onClick: () => add() });
  ctx.commands.context(() => (cuelist() != null ? { cuelist: cuelist() } : undefined));

  const banner = Banner({ level: 'warn', hidden: true }, t('common.outputDown'));
  const host = h('div', { class: 'dmx-body' });
  el.append(h('div', { class: 'sc-view' }, h('style', {}, CSS), banner, host));

  // ── actions ──
  function add() {
    // The sheet shown, not the one chosen: a show without a cuelist shows the sheet of all cuelists, and stays on it.
    if (tableFor === ALL) {
      const id = nextId(model, 'cuelist');
      if (sheet !== ALL) open(ALL);
      putRecord(ctx, recordKey('cuelist', id), newRecord(model, 'cuelist', id, t));
      return sel.pick('cuelist', id);
    }
    const cl = tableFor;
    const last = cuesOf(model, cl).at(-1)?.id ?? 0;
    const id = Math.floor(last) + 1;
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

  // ── the grid ──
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
  /** What a tile shows: the cue's image, the stage or its colors; a cue of effects alone looks like its first effect. */
  function pictureOf(cl, cue) {
    if (cue.image) return { image: cue.image };
    const thumb = lookOf(cue);
    const effect = cue.effects?.length ? model.rec.effect.get(cue.effects[0].effect) : null;
    if (!thumb && effect) return { image: effect.image, thumb: effectSpec(model, effect, (row) => show.effectLook(cue.effects[0].effect, row)) ?? areasSpec(effect.pixels) };
    return { image: (thumb && stage?.of(`${cl}/${cue.id}`, cue)) || '', thumb };
  }
  function cueGrid(cl) {
    const cueOf = (id) => cuesOf(model, cl).find((c) => c.id === id);
    const tiles = createTiles(ctx, {
      className: 'dmx-cue-grid',
      size: { w: 320, h: 200 },
      onClick: ({ id }) => id !== currentOf(model, cl) && pb.take(cl, id),
      menu: ({ id }) => [
        { icon: 'edit', label: t('objects.edit'), onClick: () => sel.pick('cue', id, { cuelist: cl }) },
        { icon: 'image', label: t('image.pick'), onClick: () => openPictures(ctx, tiles.el.querySelector(`[data-id="${id}"]`), { value: cueOf(id)?.image ?? '', set: 'preset', onPick: (image) => patchRecord(ctx, cueKey(cl, id), { image }) }) },
      ],
    });
    const empty = h('div', {}, Empty(t('cues.empty')));
    return {
      el: h('div', { class: 'sc-scroll' }, empty, tiles.el),
      setRows(cues) {
        empty.hidden = cues.length > 0;
        const [live, next] = [currentOf(model, cl), nextCueId(model, cl)];
        tiles.set(
          cues.map((c) => {
            const state = [c.id === live ? 'is-live' : c.id === next ? 'is-next' : '', sel.isPicked('cue', c.id, cl) ? 'is-sel' : ''].filter(Boolean).join(' ');
            const name = c.name || `${kindTitle(t, 'cue')} ${fmtCue(c.id)}`;
            return { id: c.id, num: fmtCue(c.id), label: name, title: name, state, current: c.id === live, ...pictureOf(cl, c) };
          }),
        );
      },
    };
  }

  // ── what is shown: the grid of a cuelist, or a table (built on switch: lib/objects.js showTable) ──
  let table = null;
  let tableFor = null;
  let shown = '';

  function cueTable(cl) {
    const effects = (r) => (r.effects ?? []).map((e) => model.rec.effect.get(e.effect)?.name || `#${e.effect}`).join(', ');
    return showTable(ctx, model, {
      kind: 'cue',
      keyOf: (r) => cueKey(cl, r.id),
      before: [{ ...idColumn((r) => fmtCue(r.id)), width: '48px' }, thumbColumn(t('objects.look'), (r) => cueThumb(model, r))],
      fields: ['name', 'effects', 'fadeSec', 'delaySec', 'autoFollowSec', 'timeSec', 'values'],
      cells: { name: { cell: (r) => r.name || t('cues.unnamed') }, effects: { value: effects, cell: effects, version: effects, edit: null, width: 'minmax(64px, 1fr)', align: 'left', mono: false } },
      label: t('panels.cues'),
      empty: t('cues.empty'),
      rowSelected: (r) => sel.isPicked('cue', r.id, cl),
      rowClass: (r) => (r.id === currentOf(model, cl) ? 'is-live' : r.id === nextCueId(model, cl) ? 'is-next' : ''),
      onRowClick: (r) => sel.pick('cue', r.id, { cuelist: cl }),
      store: 'cueCols',
      hidden: ['image'],
      sort: { column: 'id', dir: 1 },
      actions: {
        cell: (r) => [
          { icon: 'play', title: t('cues.take', { cue: fmtCue(r.id) }), onClick: () => pb.take(cl, r.id) },
          { icon: 'record', title: t('cues.update'), onClick: () => update(cl, r) },
          { icon: 'trash', title: t('cues.delete'), danger: true, hold: true, onClick: () => ctx.kv.write(cueKey(cl, r.id), undefined) },
        ],
      },
    });
  }

  function cuelistTable() {
    return showTable(ctx, model, {
      kind: 'cuelist',
      fields: ['name', 'mode', 'tracking', 'fadeSec', 'offFadeSec'],
      cells: {
        name: { cell: (r) => h('span', { title: t('cues.openHint') }, r.name || String(r.id)) },
        // The cue the engine is at: a step of its own (auto follow, timecode) is not written to the key.
        current: {
          width: 'minmax(64px, .8fr)',
          sortable: true,
          value: (r) => currentOf(model, r.id),
          cell: (r) => {
            const cur = currentOf(model, r.id);
            const cue = cur ? cuesOf(model, r.id).find((c) => c.id === cur) : null;
            return cue ? `${fmtCue(cue.id)} ${cue.name ?? ''}` : '—';
          },
          version: (r) => currentOf(model, r.id),
          edit: null,
        },
      },
      label: t('cues.cuelists'),
      empty: t('cues.none'),
      rowSelected: (r) => sel.isPicked('cuelist', r.id),
      rowAttrs: (r) => ({ 'data-cuelist': r.id }),
      rowClass: (r) => (currentOf(model, r.id) ? 'is-live' : ''),
      onRowClick: (r) => sel.pick('cuelist', r.id),
      store: 'cuelistCols',
      hidden: ['tcEnabled', 'tcOffset'],
      actions: {
        cell: (r) => [
          { icon: 'list', title: t('cues.open'), onClick: () => open(r.id) },
          { icon: 'play', title: t('playback.go'), onClick: () => pb.go(r.id) },
          { icon: 'stop', title: t('playback.off'), onClick: () => pb.off(r.id) },
          { icon: 'trash', title: t('cues.deleteCuelist'), danger: true, hold: true, onClick: () => removeCuelist(r.id) },
        ],
      },
    });
  }

  host.addEventListener('dblclick', (e) => {
    if (tableFor !== ALL) return;
    const id = Number(e.target.closest?.('[data-cuelist]')?.dataset.cuelist);
    if (Number.isFinite(id) && model.rec.cuelist.has(id)) open(id);
  });

  function render(force = false) {
    const cls = list(model, 'cuelist');
    setOptions(picker, [{ value: ALL, label: t('cues.cuelists') }, ...cls.map((c) => ({ value: String(c.id), label: label(model, 'cuelist', c.id) }))]);
    const cl = cuelist();
    picker.value = sheet === ALL ? ALL : cl != null ? String(cl) : ALL;
    const want = sheet === ALL || cl == null ? ALL : cl;
    const cues = want === ALL ? [] : cuesOf(model, want);
    const grid = view === 'tiles' && want !== ALL;
    if (force || shown !== `${want} ${grid}`) {
      shown = `${want} ${grid}`;
      tableFor = want;
      table = want === ALL ? cuelistTable() : grid ? cueGrid(want) : cueTable(want);
      host.replaceChildren(table.el);
    }
    if (!grid || !stageToggle.value) stopStage();
    else stage ??= stagePictures(ctx, show, { onPicture: () => render(), onError });
    viewToggle.el.hidden = want === ALL;
    stageToggle.el.hidden = !grid;
    banner.hidden = ctx.backend.online;
    for (const b of [backBtn, goBtn, offBtn]) b.el.hidden = want === ALL;
    addBtn.setTitle(want === ALL ? t('cues.addCuelist') : t('cues.store'));
    if (want === ALL) {
      table.setRows(cls);
      readout.set('');
      return;
    }
    table.setRows(cues);
    const cur = currentOf(model, want);
    const idx = cues.findIndex((c) => c.id === cur) + 1;
    readout.set(cues.length ? `${idx || '—'}/${cues.length}` : '');
    const next = nextCueId(model, want);
    goBtn.setTitle(ctx.commands.titleFor(next != null ? t('playback.goTo', { cue: fmtCue(next), name: cues.find((c) => c.id === next)?.name ?? '' }) : t('playback.go'), 'dmx.go'));
  }

  function onError(err) {
    console.warn('dmx cues: pictures of the stage:', err);
    ctx.toast(t('stage.noWebgl'), 'warn');
    stageToggle.value = false;
    render();
  }

  // The programmer moves at fader speed and shows nowhere here.
  show.on((change) => (change.all || change.structural || [...change.kinds].some((k) => k !== 'programmer')) && render());
  sel.on(() => render());
  ctx.backend.onChange(() => render());
  render(true);
}
