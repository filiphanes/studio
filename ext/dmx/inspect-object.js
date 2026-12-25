/**
 * The Inspector's editor of a DMX show object (selection kinds `dmx.<kind>`): the record's declared schema as a
 * form, written with a revision check, plus what a record form cannot show — the live parameters next to it.
 *
 *  - References to other records (a fixture's type, a channel type's family, an effect row's group…) are selects
 *    called by its name (ui.js label); the form is rebuilt when those records are renamed, added or removed.
 *  - An image is the `dmxImage` widget (lib/pictures.js): the picture and its name; a click opens the picker.
 *  - A cue's values are `dmxValues`: a sheet of fixtures by channel types (values.js). An
 *    effect's channels are `dmxEffect`: one form for all of them or for one, with their curves (effect.js). The colors they
 *    show are `dmxColors`: a list, or a picture and a table of its areas (colors.js).
 *  - Live controls, above the form and set off from it: the buttons that run the object (a cuelist's BACK / GO / OFF, a
 *    cue's Take and Update, an effect's start and stop), then a form of the parameters that the manifest declares beside
 *    its record (a group's master, a cuelist's level and current cue, an effect's level).
 *  - A field of an effect that the engine changes without a compile (lib/follow.js) has the ⇠ menu: it follows another
 *    value over a link or a rule of Logic (@studio/param-links), and is locked and shows what it follows meanwhile.
 *  - A fixture's address says beside it where the fixture ends and which others it overlaps.
 * Several selected fixtures share one form: a field in which they differ shows its range or ≠, and setting it sets them
 * all; their names and addresses are left out. The editor follows the layout's DMX selection
 * itself while the Inspector keeps it mounted.
 */
import { describeLink, fieldRow, recordForm, several } from '@studio/schema-form';
import { linkRuleId } from '@studio/link-rule';
import { createParamLinks } from '@studio/param-links';
import { BLOCKING_RULES, applyAtPath, emptyValue, pathKey, validate } from '@studio/schema-registry';
import { parametersOf } from '@studio/schemas';
import { copyText } from '@studio/ui-kit';
import { useShow } from './lib/store.js';
import { RAINBOW, moves, takesColor } from './lib/effects.js';
import { cueContent, cuesOf, fmtCue, get, list, mergeCue, parseKey, recordKey } from './lib/model.js';
import { FOLLOWED, followTarget } from './lib/follow.js';
import { footprintOf, overlaps } from './lib/patch-math.js';
import { selectionText } from './lib/selection.js';
import { refKinds } from './lib/objects.js';
import { posesOf } from './lib/pose.js';
import { jobOf } from './viz/decode.js';
import { currentOf } from './lib/sequencer.js';
import { colorsWidget } from './inspect-colors.js';
import { effectWidget } from './inspect-effect.js';
import { valuesWidget } from './inspect-values.js';
import { imageWidget } from './lib/pictures.js';
import { formSchema, injectStyles, kindTitle, label, newListItem, playback, putRecord } from './lib/ui.js';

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

  // ── what the fields of an effect follow ──
  let rules = null; // one watch of the links and rules, made when an effect is shown
  const copy = async (text) => ctx.toast((await copyText(text)) ? t('link.copied', { text }) : text, 'info');
  /** The ⇠ menus of an effect's fields, and what becomes of them when its rows change. */
  function followLinks(effect) {
    const bag = (field, row) => (rules ??= createParamLinks(ctx, { t, onError: (err) => ctx.toast(err.message, 'error') })).bag(followTarget(effect, field, row));
    const same = (a, b) => a.group === b.group && a.channelType === b.channelType;
    return {
      copy,
      /** The link of a field of the effect or of all its rows; of `row`, whose field also shows what drives all of them. */
      of(field, row = null) {
        const own = bag(field, row);
        if (!row) return own;
        const all = bag(field);
        const link = () => (all.get() ? [{ id: linkRuleId(all.address), name: describeLink(all.get(), all.targets()), enabled: true }] : []);
        return { ...own, drivers: () => [...own.drivers(), ...link(), ...all.drivers()] };
      },
      /** A row that moves another channel or group now takes its links with it; one that is gone leaves none. */
      moved(before, after) {
        before.forEach((row, i) => {
          if (after.some((r) => same(r, row))) return;
          for (const field of FOLLOWED.row) {
            const source = bag(field, row).get();
            if (!source) continue;
            bag(field, row).set(null);
            if (after.length === before.length) bag(field, after[i]).set(source);
          }
        });
      },
    };
  }

  // A form's reference selects list other records: it is rebuilt when those change (never for its own name).
  const refsKey = (address) => {
    const f = formSchema(address, model);
    const kinds = f ? [...refKinds(f.schema)].sort() : [];
    return JSON.stringify(kinds.map((k) => [...(model.rec[k] ?? [])].map(([id, r]) => [id, r.name])));
  };

  function render() {
    const item = ctx.selection.get('dmx');
    if (!item?.kind?.startsWith('dmx.') || !item.address) return swap(null);
    const there = item.kind === 'dmx.fixture' ? (item.ids ?? []).filter((id) => ctx.kv.get(recordKey('fixture', id)) !== undefined) : [];
    const ids = there.length > 1 ? there : [];
    const key = `${item.address}|${ids}|${refsKey(item.address)}`;
    if (shown?.key === key) return shown.update();
    swap({ key, address: item.address, ids });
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
      shown = { key: '', dispose() {}, update() {} };
      return;
    }
    shown = { key: next.key, ...editor(next.address, next.ids) };
  }

  /** The form of one record, or of the fixtures `ids`. */
  function editor(key, ids) {
    const keys = ids.length ? ids.map((id) => recordKey('fixture', id)).filter((k) => ctx.kv.get(k) !== undefined) : [key];
    const parsed = parseKey(key);
    const kind = parsed?.type === 'cue' ? 'cue' : parsed?.kind;
    const f = formSchema(key, model);
    const title = h('span', {}, '');
    const sec = Section({ title });
    root.append(sec);
    const setTitle = () => {
      if (keys.length > 1) return (title.textContent = `${kindTitle(t, kind)} ${selectionText(ids)}`);
      const v = ctx.kv.get(key);
      title.textContent = kind === 'cue' ? `${kindTitle(t, 'cue')} ${fmtCue(parsed.cue)} · ${label(model, 'cuelist', parsed.cuelist)}${v?.name ? ` · ${v.name}` : ''}` : `${kindTitle(t, kind)} ${label(model, kind, parsed.id)}`;
    };
    setTitle();
    if (!f) {
      sec.append(Empty(t('inspect.noSchema')));
      return { dispose() {}, update() {} };
    }
    if (!keys.length || ctx.kv.get(keys[0]) === undefined) {
      sec.append(Empty(t('inspect.gone')));
      const off = ctx.kv.watch(key, (_k, v) => v !== undefined && rebuild());
      return { dispose: off, update() {} };
    }

    // ── live controls ──
    const live = liveControls(key, kind, parsed);
    if (live) sec.append(live.el);

    // ── the record form ──
    // A fixture nobody has placed shows where it hangs on the stage's grid, and an edit of one axis starts from there.
    const placed = (values) => {
      const poses = kind === 'fixture' && values.some((v) => v && !v.position) ? posesOf(list(model, 'fixture')) : null;
      return poses ? values.map((v, i) => (v && !v.position ? { ...v, position: poses.get(parseKey(keys[i]).id)?.position } : v)) : values;
    };
    const links = kind === 'effect' ? followLinks(parsed.id) : null;
    const followed = (v) => (links && v ? { ...v, speedHz: show.followed(parsed.id, 'speedHz') ?? v.speedHz } : v);
    const held = () => several(placed(keys.map((k) => followed(ctx.kv.get(k)))));
    const edits = new Map(); // pathKey → { segments, value }
    const write = () => {
      if (!edits.size) return;
      const values = keys.map((k) => ctx.kv.entry(k)?.value);
      if (!values.some(Boolean)) return edits.clear();
      const moved = [...edits.values()].some((e) => e.segments[0] === 'position');
      const next = (moved ? placed(values) : values).map((v) => v && [...edits.values()].reduce((o, e) => applyAtPath(o, e.segments, e.value), v));
      // The backend refuses an incomplete record (a required field left empty): hold the edits — the form already
      // marks the field — and write once the record is whole.
      if (next.some((v) => v && validate(v, f.schema, f.root).some((e) => e.rule === 'required' || BLOCKING_RULES.has(e.rule)))) return;
      edits.clear();
      keys.forEach((k, i) => next[i] && ctx.kv.write(k, next[i], { message: (err) => t('write.failed', { key: k, error: err.message }) }));
    };
    const commit = ctx.ui.debounce(write, 180);
    const edit = (segments, value) => {
      if (f.readOnly) return;
      edits.delete(pathKey(segments)); // the last edit is applied last
      edits.set(pathKey(segments), { segments, value });
      commit();
    };
    const effect = effectWidget(ctx, show, parsed.id, links);
    const colors = colorsWidget(ctx, show, parsed.id, (fields) => {
      if (fields.rows) links.moved(ctx.kv.get(key)?.rows ?? [], fields.rows);
      for (const [name, value] of Object.entries(fields)) edit([name], value);
    });
    /** What an effect has no use for: a speed while all its channels stand still, a list of colors while none shows them. */
    const shows = (name, path, { rows = [], colors } = {}) => {
      if (path.length > 1) return true;
      if (name === 'colors') return !!colors || rows.some(takesColor);
      return !['tempo', 'speedHz'].includes(name) || !rows.length || moves({ rows });
    };
    /** The range of an axis that a fixture type does not have. */
    const AXES = { panRange: 'pan', tiltRange: 'tilt' };
    const turns = (name, _path, { channels = [] } = {}) => !AXES[name] || channels.some((c) => jobOf(model.rec['channel-type'].get(c.channelType)?.name)?.role === AXES[name]);
    const end = kind === 'fixture' && keys.length === 1 ? addressEnd(parsed.id) : null;
    const form = recordForm(f.schema, held() ?? emptyValue(f.schema, f.root), {
      several: keys.length > 1,
      root: f.root,
      t: f.t,
      idPrefix: `dmx-${ctx.instanceId}`,
      widgets: { dmxImage: imageWidget(ctx), dmxValues: valuesWidget(ctx, model), dmxEffect: effect.widget, dmxColors: colors.widget },
      shows: { effect: shows, 'fixture-type': turns }[kind] ?? null,
      divide: () => true, // between the lines of a group
      // A new list item names real records (a channel's type, an effect row's group…): see newListItem.
      newItem: (path, base, { schema, list }) => {
        const { item, missing } = newListItem(model, String(path.at(-1)), schema, f.root, base, list);
        if (missing) ctx.toast(t('inspect.needRecord', { kind: kindTitle(t, missing) }), 'warn');
        return item ?? null;
      },
      link: links && ((path) => (path.length === 1 && FOLLOWED.effect.includes(path[0]) ? links.of(path[0]) : null)),
      copy,
      fieldActions: end && ((name, path) => (path.length === 1 && name === 'address' ? end.el : null)),
      onChange: (segments, value) => {
        edit(segments, value);
        // The first channel that shows colors brings a list of them.
        if (kind === 'effect' && segments[0] === 'rows' && value.some(takesColor) && !ctx.kv.get(key)?.colors) edit(['colors'], { ...emptyValue(f.schema.properties.colors, f.root), ...RAINBOW });
      },
    });
    sec.append(form.el);
    const follow = () => {
      if (!edits.size) form.set(held());
      setTitle();
    };
    const followAll = ctx.ui.debounce(follow, 30); // an edit of many comes back as many
    const following = () => links && JSON.stringify([...FOLLOWED.effect, ...FOLLOWED.row].map((field) => [show.followed(parsed.id, field), ...(ctx.kv.get(key)?.rows ?? []).map((row) => show.followed(parsed.id, field, row))]));
    let follows = following();
    const offs = keys.map((k) => ctx.kv.watch(k, (_k, value) => (value === undefined ? rebuild() : keys.length > 1 ? followAll() : follow())));
    return {
      dispose() {
        commit.cancel();
        write(); // the last edit goes out while the scope is alive
        followAll.cancel();
        for (const off of offs) off();
        effect.dispose();
        colors.dispose();
        live?.dispose?.();
      },
      update() {
        live?.update();
        end?.update();
        colors.update();
        const now = following();
        if (now === follows) return;
        follows = now;
        follow();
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

  /** The cue a cuelist stands at (`dmxCue`): a choice of its cues, 0 is off. */
  const cueWidget =
    (cuelist) =>
    ({ id, value, emit }) => {
      const el = h('select', { id, class: 'sc-input', onchange: () => emit(Number(el.value)) });
      const set = (v) => {
        const options = [['0', t('playback.off')], ...cuesOf(model, cuelist).map((c) => [String(c.id), `${fmtCue(c.id)} ${c.name ?? ''}`])];
        el.replaceChildren(...options.map(([v, text]) => h('option', { value: v }, text)));
        el.value = String(v ?? 0);
      };
      set(value);
      return { el, set };
    };

  /**
   * What is live about an object, or null: the buttons that run it, and a form of the parameters that the manifest declares
   * beside its record (a level, a tempo). { el, update(), dispose() }
   */
  function liveControls(key, kind, k) {
    const { id } = k;
    const btn = (opts) => Btn({ size: 'sm', ...opts });
    const buttons = (...btns) => h('div', { class: 'dmx-insp-btns' }, ...btns);
    const form = parametersOf(key);
    const names = Object.keys(form?.schema.properties ?? {});
    const write = (name, v) => ctx.kv.write(`${key}/${name}`, v, { latest: true });
    let head = null; // the row above the form
    let foot = null; // the row below it
    let sync = () => {};
    let read = () => Object.fromEntries(names.map((name) => [name, ctx.kv.get(`${key}/${name}`) ?? form.schema.properties[name].default])); // not written yet: its default
    if (kind === 'group') {
      const count = h('span', { class: 'dmx-mono' });
      foot = fieldRow('', {}, { el: h('div', { class: 'dmx-insp-text' }, count) }, { t, label: t('fixtures.count') }).el;
      sync = () => {
        const { ids, parts } = show.groupSelection(id);
        count.textContent = ids.length ? `${ids.length} · ${selectionText(ids, parts)}` : '0';
      };
    } else if (kind === 'effect') {
      const start = btn({ icon: 'play', label: t('effects.startShort'), title: t('effects.start'), onClick: () => write('level', 1) });
      const stop = btn({ icon: 'stop', label: t('effects.stopShort'), title: t('effects.stop'), onClick: () => write('level', 0) });
      head = buttons(start, stop);
      sync = () => {
        const stopped = !model.live.effectLevel.get(id);
        start.classList.toggle('sc-btn-primary', stopped);
        stop.disabled = stopped;
      };
    } else if (kind === 'cuelist') {
      head = buttons(
        btn({ icon: 'chevronLeft', label: t('playback.back'), onClick: () => pb.back(id) }),
        btn({ label: 'GO', class: 'sc-btn-primary', title: t('playback.go'), onClick: () => pb.go(id) }),
        btn({ icon: 'stop', label: t('playback.off'), onClick: () => pb.off(id) }),
      );
      // The cue the engine is at: a step of its own (auto follow, timecode) is not written to the key.
      const declared = read;
      read = () => ({ ...declared(), current: currentOf(model, id) ?? 0 });
    } else if (kind === 'cue') {
      const isLive = h('span', { class: 'dmx-insp-text dmx-mono dmx-dim', hidden: true }, t('inspect.live'));
      const merge = () => {
        const content = cueContent(model);
        if (!content) return ctx.toast(t('cmd.emptyProgrammer'), 'warn');
        const cue = ctx.kv.get(key);
        if (cue) putRecord(ctx, key, mergeCue(cue, content));
      };
      head = buttons(
        btn({ icon: 'play', label: t('inspect.takeCue'), onClick: () => pb.take(k.cuelist, k.cue) }),
        btn({ icon: 'record', label: t('cues.updateShort'), title: t('cues.update'), onClick: merge }),
        isLive,
      );
      sync = () => (isLive.hidden = currentOf(model, k.cuelist) !== k.cue);
    }
    if (!head && !form) return null;

    let shown = ''; // what the form was last given; empty after a change by hand
    const params =
      form &&
      recordForm(form.schema, read(), {
        t: form.t,
        idPrefix: `dmx-${ctx.instanceId}-live`,
        widgets: { dmxCue: cueWidget(id) },
        onChange: ([name], v) => {
          shown = '';
          write(name, v);
        },
      });
    const banner = head && kind !== 'effect' ? Banner({ level: 'warn', hidden: true }, t('common.outputDown')) : null;
    const update = () => {
      if (banner) banner.hidden = ctx.backend.online;
      sync();
      const values = params && read();
      const now = params && JSON.stringify([values, kind === 'cuelist' && cuesOf(model, id).map((c) => [c.id, c.name])]);
      if (now === shown || !params) return;
      shown = now;
      params.set(values);
    };
    update();
    const offBackend = ctx.backend.onChange(update);
    return { el: h('div', { class: 'dmx-insp-live' }, banner, head, params?.el, foot), update, dispose: () => offBackend?.() };
  }

  show.on(render);
  const offSel = ctx.selection.on(render);
  render();
  return () => {
    offSel?.();
    shown?.dispose();
    shown = null;
    rules?.dispose();
  };
}
