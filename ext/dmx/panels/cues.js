/**
 * Cues: the cue sheet of one cuelist, or the sheet of all cuelists (chosen in the header, remembered per panel).
 *
 * Cue sheet: one row per cue (`dmx/cue/<cuelist>/<cue>`), the live cue with the red bar and the next one with the
 * green bar; name and times edit in place. A row's GO takes that cue; ＋ stores the programmer and the effects the
 * operator runs as a new cue after the last one, a row's Update merges them into it, delete holds. The header carries the cuelist's
 * BACK / GO / OFF (the backend's commands, or an absolute take with no backend).
 * Cuelist sheet: the cuelists' settings in place, their level as a fader, current cue and GO / OFF per row;
 * double-click opens a cuelist's cue sheet. Clicking a row selects it for the Inspector.
 */
export const icon = 'cue'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'sequence';
import { createTable } from '@studio/table';
import { useShow } from '../lib/store.js';
import { cueContent, cueKey, cuesOf, fmtCue, list, mergeCue, nextId, recordKey } from '../lib/model.js';
import { currentOf, nextCueId } from '../lib/sequencer.js';
import { cueThumb } from '../lib/thumbs.js';
import { faderColumn, idColumn, schemaColumns, thumbColumn } from '../lib/objects.js';
import { dmxSelection, injectStyles, label, newCue, newRecord, pct, playback, putRecord, setOptions } from '../lib/ui.js';

const ALL = 'all';

export function mount(el, ctx) {
  const { h, Banner } = ctx.ui;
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

  // ── header: sheet · readout · spacer · back · GO · off · add ──
  const picker = ctx.header.addSelect({ title: t('cues.sheet'), onChange: (v) => open(v === ALL ? ALL : Number(v)) });
  const readout = ctx.header.addText('', { mono: true, title: t('playback.position') });
  ctx.header.addSpacer();
  const backBtn = ctx.header.addButton({ icon: 'chevronLeft', pin: true, title: t('playback.back'), onClick: () => cuelist() != null && pb.back(cuelist()) });
  const goBtn = ctx.header.addButton({ label: 'GO', title: t('playback.go'), variant: 'go', onClick: () => cuelist() != null && pb.go(cuelist()) });
  const offBtn = ctx.header.addButton({ icon: 'stop', pin: true, title: t('playback.off'), onClick: () => cuelist() != null && pb.off(cuelist()) });
  const addBtn = ctx.header.addButton({ icon: 'plus', title: t('cues.store'), onClick: () => add() });
  ctx.commands.context(() => (cuelist() != null ? { cuelist: cuelist() } : undefined));

  const banner = Banner({ level: 'warn', hidden: true }, t('common.outputDown'));
  const host = h('div', { class: 'dmx-body' });
  el.append(h('div', { class: 'sc-view' }, banner, host));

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

  // ── tables (one per sheet kind, built on switch; the columns are lib/objects.js's schema columns) ──
  let table = null;
  let tableFor = null;
  let level = null; // the cuelist sheet's level faders

  function cueTable(cl) {
    const effects = (r) => (r.effects ?? []).map((e) => model.rec.effect.get(e.effect)?.name || `#${e.effect}`).join(', ');
    return createTable({
      label: t('panels.cues'),
      empty: t('cues.empty'),
      rowKey: (r) => fmtCue(r.id),
      rowVersion: (r) => JSON.stringify(r),
      rowSelected: (r) => sel.isPicked('cue', r.id, cl),
      rowClass: (r) => (r.id === currentOf(model, cl) ? 'is-live' : r.id === nextCueId(model, cl) ? 'is-next' : ''),
      onRowClick: (r) => sel.pick('cue', r.id, { cuelist: cl }),
      state: ctx.state,
      store: 'cueCols',
      sort: { column: 'id', dir: 1 },
      columns: [
        { ...idColumn((r) => fmtCue(r.id)), width: '48px' },
        thumbColumn(t('objects.look'), (r) => cueThumb(model, r)),
        ...schemaColumns(ctx, model, {
          kind: 'cue',
          keyOf: (r) => cueKey(cl, r.id),
          fields: ['name', 'effects', 'fadeSec', 'delaySec', 'autoFollowSec', 'timeSec', 'values'],
          cells: { name: { cell: (r) => r.name || t('cues.unnamed') }, effects: { value: effects, cell: effects, version: effects, edit: null, width: 'minmax(64px, 1fr)', align: 'left', mono: false } },
        }),
      ],
      actions: {
        width: '96px',
        cell: (r) => [
          { icon: 'play', title: t('cues.take', { cue: fmtCue(r.id) }), onClick: () => pb.take(cl, r.id) },
          { icon: 'record', title: t('cues.update'), onClick: () => update(cl, r) },
          { icon: 'trash', title: t('cues.delete'), danger: true, hold: true, onClick: () => ctx.kv.write(cueKey(cl, r.id), undefined) },
        ],
      },
    });
  }

  function cuelistTable() {
    level = faderColumn(ctx, {
      id: 'level',
      title: t('schemas.cuelistLevel'),
      get: (id) => model.live.level.get(id) ?? 1,
      set: (id, v) => ctx.kv.write(`dmx/cuelist/${id}/level`, v, { latest: true }),
      cellTitle: (r) => pct(model.live.level.get(r.id) ?? 1),
    });
    return createTable({
      label: t('cues.cuelists'),
      empty: t('cues.none'),
      rowKey: (r) => String(r.id),
      rowVersion: (r) => JSON.stringify([r, currentOf(model, r.id)]),
      rowSelected: (r) => sel.isPicked('cuelist', r.id),
      rowAttrs: (r) => ({ 'data-cuelist': r.id }),
      rowClass: (r) => (currentOf(model, r.id) ? 'is-live' : ''),
      onRowClick: (r) => sel.pick('cuelist', r.id),
      state: ctx.state,
      store: 'cuelistCols',
      hidden: ['tcEnabled', 'tcOffset'],
      columns: [
        idColumn(),
        ...schemaColumns(ctx, model, {
          kind: 'cuelist',
          fields: ['name', 'mode', 'tracking', 'fadeSec', 'offFadeSec'],
          cells: { name: { cell: (r) => h('span', { title: t('cues.openHint') }, r.name || String(r.id)) } },
        }),
        level.column,
        {
          id: 'current',
          title: t('schemas.current'),
          width: 'minmax(64px, .8fr)',
          sortable: true,
          value: (r) => currentOf(model, r.id),
          cell: (r) => {
            const cur = currentOf(model, r.id);
            const cue = cur ? cuesOf(model, r.id).find((c) => c.id === cur) : null;
            return cue ? `${fmtCue(cue.id)} ${cue.name ?? ''}` : '—';
          },
          version: (r) => currentOf(model, r.id),
        },
        { id: 'cues', title: t('cues.count'), width: 'minmax(36px, .2fr)', align: 'right', mono: true, value: (r) => cuesOf(model, r.id).length },
      ],
      actions: {
        width: '120px',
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
    if (force || want !== tableFor || !table) {
      tableFor = want;
      table = want === ALL ? cuelistTable() : cueTable(want);
      host.replaceChildren(table.el);
    }
    banner.hidden = ctx.backend.online;
    for (const b of [backBtn, goBtn, offBtn]) b.el.hidden = want === ALL;
    addBtn.setTitle(want === ALL ? t('cues.addCuelist') : t('cues.store'));
    if (want === ALL) {
      table.setRows(cls);
      level.sync(cls.map((c) => c.id));
      readout.set('');
      return;
    }
    const cues = cuesOf(model, want);
    table.setRows(cues);
    const cur = currentOf(model, want);
    const idx = cues.findIndex((c) => c.id === cur) + 1;
    readout.set(cues.length ? `${idx || '—'}/${cues.length}` : '');
    const next = nextCueId(model, want);
    goBtn.setTitle(ctx.commands.titleFor(next != null ? t('playback.goTo', { cue: fmtCue(next), name: cues.find((c) => c.id === next)?.name ?? '' }) : t('playback.go'), 'dmx.go'));
  }

  show.on(() => render());
  sel.on(() => render());
  ctx.backend.onChange(() => render());
  render(true);
}
