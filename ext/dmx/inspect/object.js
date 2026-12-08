/**
 * The Inspector's editor of a DMX show object (selection kinds `dmx.<kind>`): the record's declared schema as a
 * form, written with a revision check, plus what a record form cannot show — the live parameters next to it.
 *
 *  - References to other records (a fixture's type, a channel type's family, an effect row's group…) are selects
 *    labelled `<id> · <name>`; the form is rebuilt when those records are renamed, added or removed.
 *  - A fixture type's image is the `dmxImage` widget: the picture, upload into files/dmx/media/, clear.
 *  - Live: a group's master, a cuelist's level, current cue and GO / BACK / OFF, a cue's GO and Update, an
 *    effect's size, a speed master's BPM, a fixture's address range and overlaps.
 * A multi-fixture selection edits its first fixture and says so. The editor follows the layout's DMX selection
 * itself while the Inspector keeps it mounted.
 */
import { recordForm } from '@studio/schema-form';
import { BLOCKING_RULES, applyAtPath, emptyValue, pathKey, validate } from '@studio/schema-registry';
import { useShow } from '../lib/store.js';
import { cuesOf, fmtCue, get, list, mergeValues, parseKey, programmerValues } from '../lib/model.js';
import { footprintOf, overlaps } from '../lib/patch-math.js';
import { refKinds } from '../lib/objects.js';
import { currentOf } from '../lib/sequencer.js';
import { formSchema, imageWidget, injectStyles, kindTitle, label, newListItem, playback, putRecord } from '../lib/ui.js';

const CSS = `
.dmx-insp-live { display:flex; flex-direction:column; gap:4px; }
.dmx-insp-live .dmx-insp-row { display:flex; align-items:center; gap:6px; min-height:28px; }
.dmx-insp-live .dmx-insp-row > span:first-child { width:96px; flex:none; color:var(--text-dim); font-size:11px; }
.dmx-insp-live sc-fader { flex:1; height:30px; }
.dmx-insp-live .sc-input, .dmx-insp-live select { flex:1; min-width:0; }
`;

export function mount(el, ctx) {
  const { h, Empty, Section, Banner, Btn } = ctx.ui;
  const t = ctx.t;
  injectStyles(ctx);
  const show = useShow(ctx);
  const model = show.model;
  const pb = playback(ctx, show);
  const root = h('div', { class: 'dmx-insp' }, h('style', {}, CSS));
  el.append(root);

  let shown = null; // { key, dispose, update() }

  // A form's reference selects list other records: it is rebuilt when those change (never for its own name).
  const refsKey = (address) => {
    const f = formSchema(address, model);
    const kinds = f ? [...refKinds(f.schema)].sort() : [];
    return JSON.stringify(kinds.map((k) => [...(model.rec[k] ?? [])].map(([id, r]) => [id, r.name])));
  };

  function render() {
    const item = ctx.selection.get('dmx');
    if (!item?.kind?.startsWith('dmx.') || !item.address) return swap(null);
    const many = item.kind === 'dmx.fixture' && Array.isArray(item.ids) && item.ids.length > 1 ? item.ids.length : 0;
    const key = `${item.address}|${many}|${refsKey(item.address)}`;
    if (shown?.key === key) return shown.update();
    swap({ key, item, many });
  }

  /** Build the editor again (its record appeared or went away). */
  const rebuild = () => {
    if (shown) shown.key = '';
    queueMicrotask(render);
  };

  function swap(next) {
    shown?.dispose();
    shown = null;
    root.replaceChildren(root.firstChild);
    if (!next) {
      root.append(Empty(t('inspect.none'), t('inspect.noneHint')));
      shown = { key: '', dispose() {}, update() {} };
      return;
    }
    shown = { key: next.key, ...editor(next.item, next.many) };
  }

  function editor(item, many) {
    const key = item.address;
    const parsed = parseKey(key);
    const kind = parsed?.type === 'cue' ? 'cue' : parsed?.kind;
    const f = formSchema(key, model);
    const title = h('span', {}, '');
    const sec = Section({ title });
    root.append(sec);
    const setTitle = () => {
      const v = ctx.kv.get(key);
      title.textContent = kind === 'cue' ? `${kindTitle(t, 'cue')} ${fmtCue(parsed.cue)} · ${label(model, 'cuelist', parsed.cuelist)}${v?.name ? ` · ${v.name}` : ''}` : `${kindTitle(t, kind)} ${label(model, kind, parsed.id)}`;
    };
    setTitle();
    if (many) sec.append(h('div', { class: 'sc-hint' }, t('inspect.many', { n: many, name: label(model, 'fixture', item.ids[0]) })));
    if (!f) {
      sec.append(Empty(t('inspect.noSchema')));
      return { dispose() {}, update() {} };
    }
    if (ctx.kv.get(key) === undefined) {
      sec.append(Empty(t('inspect.gone')));
      const off = ctx.kv.watch(key, (_k, v) => v !== undefined && rebuild());
      return { dispose: off, update() {} };
    }

    // ── live controls ──
    const live = liveControls(kind, parsed);
    if (live) root.append(live.el);

    // ── the record form ──
    const edits = new Map(); // pathKey → { segments, value }
    const write = () => {
      if (!edits.size) return;
      const entry = ctx.kv.entry(key);
      if (!entry?.value) return edits.clear();
      let next = entry.value;
      for (const e of edits.values()) next = applyAtPath(next, e.segments, e.value);
      // The backend refuses an incomplete record (a required field left empty): hold the edits — the form already
      // marks the field — and write once the record is whole.
      if (validate(next, f.schema, f.root).some((e) => e.rule === 'required' || BLOCKING_RULES.has(e.rule))) return;
      edits.clear();
      ctx.kv.write(key, next, { expect: entry.revision, message: (err) => t('write.failed', { key, error: err.message }) });
    };
    const commit = ctx.ui.debounce(write, 180);
    const form = recordForm(f.schema, ctx.kv.get(key) ?? emptyValue(f.schema, f.root), {
      root: f.root,
      t: f.t,
      idPrefix: `dmx-${ctx.instanceId}`,
      widgets: { dmxImage: imageWidget(ctx) },
      // A new list item names real records (a channel's type, an effect row's group…): see newListItem.
      addItem: (path, { insert, schema }) => {
        const listKey = String(path[path.length - 1]);
        const current = path.reduce((o, k) => (o == null ? undefined : o[k]), ctx.kv.get(key));
        const { item, missing } = newListItem(model, listKey, schema, f.root, Array.isArray(current) ? current : []);
        if (missing) ctx.toast(t('inspect.needRecord', { kind: kindTitle(t, missing) }), 'warn');
        else insert([item]);
        return true;
      },
      onChange: (segments, value) => {
        if (f.readOnly) return;
        edits.set(pathKey(segments), { segments, value });
        commit();
      },
    });
    sec.append(form.el);
    const off = ctx.kv.watch(key, (_k, value) => {
      if (value === undefined) return rebuild();
      if (!edits.size) form.set(value);
      setTitle();
    });
    return {
      dispose() {
        commit.cancel();
        write(); // the last edit goes out while the scope is alive
        off();
        live?.dispose?.();
      },
      update() {
        live?.update();
      },
    };
  }

  /** The live parameters of an object, or null. { el, update(), dispose? } */
  function liveControls(kind, k) {
    const rows = [];
    const row = (name, ...ctl) => {
      const r = h('div', { class: 'dmx-insp-row' }, h('span', {}, name), ...ctl);
      rows.push(r);
      return r;
    };
    const fader = (keyOf, read, dflt = 1) => {
      const fd = h('sc-fader', { orientation: 'horizontal', format: 'pct', default: String(dflt) });
      fd.addEventListener('input', (e) => ctx.kv.write(keyOf, e.detail.value, { latest: true }));
      return { fd, sync: () => (fd.value = read()) };
    };
    const banner = Banner({ level: 'warn', hidden: true }, t('common.outputDown'));
    let sync = () => {};
    const id = k.id;
    switch (kind) {
      case 'group': {
        const m = fader(`dmx/group/${id}/master`, () => model.live.groupMaster.get(id) ?? 1);
        row(t('schemas.groupMaster'), m.fd);
        const count = h('span', { class: 'dmx-mono dmx-dim' });
        row(t('fixtures.count'), count);
        sync = () => {
          m.sync();
          count.textContent = String(show.groupIds(id).length);
        };
        break;
      }
      case 'effect': {
        const m = fader(`dmx/effect/${id}/size`, () => model.live.effectSize.get(id) ?? 0, 1);
        row(t('schemas.effectSize'), m.fd);
        sync = m.sync;
        break;
      }
      case 'speed-master': {
        const input = h('input', { class: 'sc-input dmx-mono', type: 'number', min: 1, max: 999, step: 0.1 });
        input.addEventListener('change', () => {
          const v = Number(input.value);
          if (v > 0) ctx.kv.write(`dmx/speed-master/${id}/bpm`, v);
        });
        let taps = [];
        const tap = Btn({
          label: t('inspect.tap'),
          size: 'sm',
          onClick: () => {
            const now = performance.now();
            taps = [...taps.filter((x) => now - x < 2500), now].slice(-6);
            if (taps.length < 2) return;
            const bpm = Math.round((60000 / ((taps.at(-1) - taps[0]) / (taps.length - 1))) * 10) / 10;
            ctx.kv.write(`dmx/speed-master/${id}/bpm`, bpm, { latest: true });
          },
        });
        row(t('schemas.bpm'), input, tap);
        sync = () => {
          if (document.activeElement !== input) input.value = String(model.live.bpm.get(id) ?? 120);
        };
        break;
      }
      case 'cuelist': {
        const m = fader(`dmx/cuelist/${id}/level`, () => model.live.level.get(id) ?? 1);
        row(t('schemas.cuelistLevel'), m.fd);
        const cur = h('select', { class: 'sc-select', 'aria-label': t('schemas.current') });
        cur.addEventListener('change', () => pb.take(id, Number(cur.value)));
        row(t('schemas.current'), cur);
        row(
          '',
          Btn({ icon: 'chevronLeft', label: t('playback.back'), size: 'sm', onClick: () => pb.back(id) }),
          Btn({ label: 'GO', class: 'sc-btn-primary', size: 'sm', title: t('playback.go'), onClick: () => pb.go(id) }),
          Btn({ icon: 'stop', label: t('playback.off'), size: 'sm', onClick: () => pb.off(id) }),
        );
        let optsKey = '';
        sync = () => {
          m.sync();
          const cues = cuesOf(model, id);
          const ok = JSON.stringify(cues.map((c) => [c.id, c.name]));
          if (ok !== optsKey) {
            optsKey = ok;
            cur.replaceChildren(h('option', { value: '0' }, t('playback.off')), ...cues.map((c) => h('option', { value: String(c.id) }, `${fmtCue(c.id)} ${c.name ?? ''}`)));
          }
          cur.value = String(currentOf(model, id) ?? 0);
        };
        break;
      }
      case 'cue': {
        const isLive = h('span', { class: 'dmx-mono dmx-dim' });
        row(
          '',
          Btn({ icon: 'play', label: t('inspect.takeCue'), size: 'sm', onClick: () => pb.take(k.cuelist, k.cue) }),
          Btn({
            icon: 'record',
            label: t('cues.update'),
            size: 'sm',
            onClick: () => {
              const values = programmerValues(model);
              if (!values.length) return ctx.toast(t('cmd.emptyProgrammer'), 'warn');
              const cur = ctx.kv.get(k.key ?? `dmx/cue/${k.cuelist}/${fmtCue(k.cue)}`);
              if (cur) putRecord(ctx, `dmx/cue/${k.cuelist}/${fmtCue(k.cue)}`, { ...cur, values: mergeValues(cur.values ?? [], values) });
            },
          }),
          isLive,
        );
        sync = () => (isLive.textContent = currentOf(model, k.cuelist) === k.cue ? t('inspect.live') : '');
        break;
      }
      case 'fixture': {
        const range = h('span', { class: 'dmx-mono' });
        const warn = h('span', { class: 'dmx-warn' });
        row(t('inspect.channels'), range, warn);
        sync = () => {
          const fx = get(model, 'fixture', id);
          if (!fx) return;
          const fp = footprintOf(model.rec['fixture-type'].get(fx.fixtureType));
          range.textContent = fp ? `${fx.universe}.${fx.address}–${fx.universe}.${fx.address + fp - 1} (${fp})` : '—';
          const o = overlaps(list(model, 'fixture'), model.rec['fixture-type'], fx);
          warn.textContent = o.length ? `⚠ ${t('fixtures.overlapTitle', { ids: o.join(', ') })}` : '';
        };
        break;
      }
      default:
        return null;
    }
    const needsBackend = kind === 'cuelist' || kind === 'cue';
    const el = Section({ title: t('inspect.live') }, needsBackend ? banner : null, h('div', { class: 'dmx-insp-live' }, ...rows));
    const update = () => {
      banner.hidden = ctx.backend.online;
      sync();
    };
    update();
    const offBackend = ctx.backend.onChange(update);
    return { el, update, dispose: () => offBackend?.() };
  }

  show.on(render);
  const offSel = ctx.selection.on(render);
  render();
  return () => {
    offSel?.();
    shown?.dispose();
    shown = null;
  };
}
