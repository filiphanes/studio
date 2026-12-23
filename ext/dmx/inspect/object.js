/**
 * The Inspector's editor of a DMX show object (selection kinds `dmx.<kind>`): the record's declared schema as a
 * form, written with a revision check, plus what a record form cannot show — the live parameters next to it.
 *
 *  - References to other records (a fixture's type, a channel type's family, an effect row's group…) are selects
 *    labelled `<id> · <name>`; the form is rebuilt when those records are renamed, added or removed.
 *  - An image is the `dmxImage` widget (lib/pictures.js): the picture and its name; a click opens the picker.
 *  - A preset's values are the `dmxPreset` widget: a bar per channel type, and a cue's effects `dmxCueEffects`: a bar
 *    per effect (level-list.js). A cue's values are `dmxValues`: a sheet of fixtures by channel types (values.js). An effect's channels are `dmxEffect`: one form for all of them or
 *    for one, with their curves (effect.js).
 *  - Live controls, above the form and set off from it, the buttons first: a group's master, a cuelist's BACK / GO / OFF,
 *    level and current cue, a cue's Take and Update, an effect's start, stop and level, a speed master's BPM.
 *  - A fixture's address says beside it where the fixture ends and which others it overlaps.
 * A multi-fixture selection edits its first fixture and says so. The editor follows the layout's DMX selection
 * itself while the Inspector keeps it mounted.
 */
import { fieldRow, recordForm } from '@studio/schema-form';
import { BLOCKING_RULES, applyAtPath, emptyValue, pathKey, validate } from '@studio/schema-registry';
import { useShow } from '../lib/store.js';
import { cueContent, cueKey, cuesOf, fmtCue, get, list, mergeCue, parseKey } from '../lib/model.js';
import { footprintOf, overlaps } from '../lib/patch-math.js';
import { levelBar, liveBar } from '../lib/bars.js';
import { refKinds } from '../lib/objects.js';
import { posesOf } from '../lib/pose.js';
import { currentOf } from '../lib/sequencer.js';
import { tapTempo } from '../lib/tap.js';
import { effectWidget } from './effect.js';
import { cueEffectsWidget, presetWidget } from './level-list.js';
import { valuesWidget } from './values.js';
import { imageWidget } from '../lib/pictures.js';
import { formSchema, injectStyles, kindTitle, label, newListItem, playback, putRecord } from '../lib/ui.js';

const CSS = `
.dmx-insp-live { margin-bottom:8px; }
.dmx-insp-btns { display:flex; gap:1px; margin-bottom:1px; }
.dmx-insp-btns > .sc-btn { flex:1; height:auto; min-height:var(--cell-h, 24px); }
.dmx-insp-text { display:flex; align-items:center; gap:8px; min-height:var(--cell-h, 24px); padding:0 6px; background:var(--bg-deep); }
.dmx-insp-text[hidden] { display:none; }
`;

export function mount(el, ctx) {
  const { h, Empty, Section, Banner, Btn } = ctx.ui;
  const t = ctx.t;
  injectStyles(ctx);
  const show = useShow(ctx, { frames: true }); // an effect's curves move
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
    if (live) sec.append(live.el);

    // ── the record form ──
    // A fixture nobody has placed shows where it hangs on the stage's grid, and an edit of one axis starts from there.
    const placed = (value) => (kind === 'fixture' && value && !value.position ? { ...value, position: posesOf(list(model, 'fixture')).get(parsed.id)?.position } : value);
    const edits = new Map(); // pathKey → { segments, value }
    const write = () => {
      if (!edits.size) return;
      const entry = ctx.kv.entry(key);
      if (!entry?.value) return edits.clear();
      let next = [...edits.values()].some((e) => e.segments[0] === 'position') ? placed(entry.value) : entry.value;
      for (const e of edits.values()) next = applyAtPath(next, e.segments, e.value);
      // The backend refuses an incomplete record (a required field left empty): hold the edits — the form already
      // marks the field — and write once the record is whole.
      if (validate(next, f.schema, f.root).some((e) => e.rule === 'required' || BLOCKING_RULES.has(e.rule))) return;
      edits.clear();
      ctx.kv.write(key, next, { message: (err) => t('write.failed', { key, error: err.message }) });
    };
    const commit = ctx.ui.debounce(write, 180);
    const effect = effectWidget(ctx, show, parsed.id);
    const end = kind === 'fixture' ? addressEnd(parsed.id) : null;
    const form = recordForm(f.schema, placed(ctx.kv.get(key)) ?? emptyValue(f.schema, f.root), {
      root: f.root,
      t: f.t,
      idPrefix: `dmx-${ctx.instanceId}`,
      widgets: { dmxImage: imageWidget(ctx), dmxPreset: presetWidget(ctx, model), dmxCueEffects: cueEffectsWidget(ctx, model), dmxValues: valuesWidget(ctx, model), dmxEffect: effect.widget },
      // A new list item names real records (a channel's type, an effect row's group…): see newListItem.
      addItem: (path, { insert, schema }) => {
        const listKey = String(path[path.length - 1]);
        const current = path.reduce((o, k) => (o == null ? undefined : o[k]), ctx.kv.get(key));
        const { item, missing } = newListItem(model, listKey, schema, f.root, Array.isArray(current) ? current : []);
        if (missing) ctx.toast(t('inspect.needRecord', { kind: kindTitle(t, missing) }), 'warn');
        else insert([item]);
        return true;
      },
      fieldActions: end && ((name, path) => (path.length === 1 && name === 'address' ? end.el : null)),
      onChange: (segments, value) => {
        if (f.readOnly) return;
        edits.set(pathKey(segments), { segments, value });
        commit();
      },
    });
    sec.append(form.el);
    const off = ctx.kv.watch(key, (_k, value) => {
      if (value === undefined) return rebuild();
      if (!edits.size) form.set(placed(value));
      setTitle();
    });
    return {
      dispose() {
        commit.cancel();
        write(); // the last edit goes out while the scope is alive
        off();
        effect.dispose();
        live?.dispose?.();
      },
      update() {
        live?.update();
        end?.update();
      },
    };
  }

  /** The last address a fixture takes and the fixtures it overlaps: { el, update() }. */
  function addressEnd(id) {
    const last = h('span', { class: 'dmx-mono' });
    const warn = h('span', { class: 'dmx-warn' });
    const el = h('div', { class: 'dmx-insp-text' }, last, warn);
    const update = () => {
      const fx = get(model, 'fixture', id);
      const n = fx ? footprintOf(model.rec['fixture-type'].get(fx.fixtureType)) : 0;
      const others = n ? overlaps(list(model, 'fixture'), model.rec['fixture-type'], fx) : [];
      el.hidden = !n;
      last.textContent = n ? `– ${fx.address + n - 1}` : '';
      last.title = `${t('fixtures.end')} · ${t('fixtures.footprint')}: ${n}`;
      warn.textContent = others.length ? `⚠ ${others.join(', ')}` : '';
      warn.title = others.length ? t('fixtures.overlapTitle', { ids: others.join(', ') }) : '';
      warn.hidden = !others.length;
    };
    update();
    return { el, update };
  }

  /** The live parameters of an object, or null. { el, update(), dispose? } */
  function liveControls(kind, k) {
    const rows = [];
    const idPrefix = `dmx-${ctx.instanceId}-live`;
    // The form's rows: a control, a read-only text, a row of buttons, a level's bar (it returns its refresh).
    const row = (name, control, actions = null) => rows.push(fieldRow('', {}, { el: control, id: control.id || null }, { t, label: name, actions }).el);
    const text = (name, ...parts) => row(name, h('div', { class: 'dmx-insp-text' }, ...parts));
    const buttons = (...btns) => rows.push(h('div', { class: 'dmx-insp-btns' }, ...btns));
    const level = (name, key, read) => {
      const bar = levelBar(ctx, { id: `${idPrefix}-level`, label: name, defaultValue: 1, onChange: (v) => ctx.kv.write(key, v, { latest: true }) });
      rows.push(bar.row);
      return () => bar.show(read());
    };
    const banner = Banner({ level: 'warn', hidden: true }, t('common.outputDown'));
    let sync = () => {};
    const id = k.id;
    switch (kind) {
      case 'group': {
        const syncMaster = level(t('schemas.groupMaster'), `dmx/group/${id}/master`, () => model.live.groupMaster.get(id) ?? 1);
        const count = h('span', { class: 'dmx-mono' });
        text(t('fixtures.count'), count);
        sync = () => {
          syncMaster();
          count.textContent = String(show.groupIds(id).length);
        };
        break;
      }
      case 'effect': {
        const amount = () => model.live.effectLevel.get(id) ?? 0;
        const set = (v) => ctx.kv.write(`dmx/effect/${id}/level`, v, { latest: true });
        const start = Btn({ icon: 'play', label: t('effects.startShort'), title: t('effects.start'), size: 'sm', onClick: () => set(1) });
        const stop = Btn({ icon: 'stop', label: t('effects.stopShort'), title: t('effects.stop'), size: 'sm', onClick: () => set(0) });
        buttons(start, stop);
        const syncLevel = level(t('schemas.effectLevel'), `dmx/effect/${id}/level`, amount);
        sync = () => {
          syncLevel();
          start.classList.toggle('sc-btn-primary', amount() === 0);
          stop.disabled = amount() === 0;
        };
        break;
      }
      case 'speed-master': {
        const write = (bpm) => ctx.kv.write(`dmx/speed-master/${id}/bpm`, Math.min(bpm, 999), { latest: true });
        const tapped = tapTempo();
        const tap = Btn({
          label: t('inspect.tap'),
          size: 'sm',
          onClick: () => {
            const bpm = tapped();
            if (bpm) write(bpm);
          },
        });
        const bar = liveBar(ctx, {
          id: `${idPrefix}-bpm`,
          label: t('schemas.bpm'),
          unit: 'bpm',
          min: 1, // no max: a bar over the whole range would drag 3 BPM a pixel, this way it is 1
          step: 1,
          defaultValue: 120,
          formatValue: (v) => `${Number(v.toFixed(1))} bpm`, // Tap finds tenths
          actions: tap,
          onChange: write,
        });
        rows.push(bar.row);
        sync = () => bar.show(model.live.bpm.get(id) ?? 120);
        break;
      }
      case 'cuelist': {
        buttons(
          Btn({ icon: 'chevronLeft', label: t('playback.back'), size: 'sm', onClick: () => pb.back(id) }),
          Btn({ label: 'GO', class: 'sc-btn-primary', size: 'sm', title: t('playback.go'), onClick: () => pb.go(id) }),
          Btn({ icon: 'stop', label: t('playback.off'), size: 'sm', onClick: () => pb.off(id) }),
        );
        const syncLevel = level(t('schemas.cuelistLevel'), `dmx/cuelist/${id}/level`, () => model.live.level.get(id) ?? 1);
        const cur = h('select', { id: `${idPrefix}-current`, class: 'sc-input' });
        cur.addEventListener('change', () => pb.take(id, Number(cur.value)));
        row(t('schemas.current'), cur);
        let optsKey = '';
        sync = () => {
          syncLevel();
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
        const isLive = h('span', { class: 'dmx-insp-text dmx-mono dmx-dim', hidden: true }, t('inspect.live'));
        buttons(
          Btn({ icon: 'play', label: t('inspect.takeCue'), size: 'sm', onClick: () => pb.take(k.cuelist, k.cue) }),
          Btn({
            icon: 'record',
            label: t('cues.updateShort'),
            title: t('cues.update'),
            size: 'sm',
            onClick: () => {
              const content = cueContent(model);
              if (!content) return ctx.toast(t('cmd.emptyProgrammer'), 'warn');
              const cue = ctx.kv.get(cueKey(k.cuelist, k.cue));
              if (cue) putRecord(ctx, cueKey(k.cuelist, k.cue), mergeCue(cue, content));
            },
          }),
          isLive,
        );
        sync = () => (isLive.hidden = currentOf(model, k.cuelist) !== k.cue);
        break;
      }
      default:
        return null;
    }
    const needsBackend = kind === 'cuelist' || kind === 'cue';
    const el = h('div', { class: 'dmx-insp-live' }, ...(needsBackend ? [banner] : []), ...rows);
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
