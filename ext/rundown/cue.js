/**
 * Cue panel (./Cue): the editor of the cue selected in the Rundown panel (the page-shared selection).
 *
 * The cue is a flat list of writes; this panel is the structured UI over that simple model.
 * The top line names the rundown and the cue's position. Adding an effect is one click from the type
 * menu (Song, Verse, Graphic, Light, KV, Bus); the effect appears with its subject already set and is
 * edited in place. The raw editor covers everything else; its Address field autocompletes the known
 * subjects, the actions with bus commands and the existing config.* keys, and a `$KV.<bucket>.<key>`
 * address picks KV. Incomplete effects (a song without a path, a graphic without an id…) carry a ⚠ in both panels.
 * Value edits go through the fetch-merge-put queue in common.js; nothing here fires.
 *
 * The body re-renders only when the cue's *structure* changes (selection, effects, continue mode,
 * completeness); value changes flow through explicit set() calls (the OGraf Inspector pattern) so typing
 * never fights a re-render. Label + control rows keep the setup dense; narrow panes stack them.
 */
import { openMenu } from '@studio/layout-engine';
import { CSS as formCss, infoIcon, recordForm, schemaEditor, shortFieldLabel } from '@studio/schema-form';
import { applyAtPath, pathKey } from '@studio/schema-registry';
import { busSchemaFor, onSchemasChange, schemaFor, schemaT } from '@studio/schemas';
import { autocomplete } from '@studio/ui-kit';
import { addressOfFx, cueItemForSubject, iconOf, isFxIncomplete, isKvAddress, KIND_ICON, kindOfFx, kvKeyOf, rundown, selection, subjectOfFx } from './common.js';

export function mount(el, ctx) {
  const { van, t } = ctx;
  const { cx } = ctx.ui;
  const { div, span, button, input, select, option, label, b } = van.tags;
  const R = rundown(ctx);
  const kvPrefix = R.kvPrefix; // `$KV.<bucket>.` — the NATS address prefix of a KV key
  ctx.presenter.injectCss('schema-form', formCss); // the shared sf-* field styles + ⓘ

  const activeId = van.state(null);
  const record = van.state(null); // the active list record (KV rundown.list.<id>)
  const selId = van.state(selection.get().cueId ?? null);
  const engineDown = van.state(false);
  const status = div({ class: 'visually-hidden', role: 'status' });
  let formKey = '';
  let syncFns = [];
  let offList = null;
  let disposed = false;
  const gfxCache = new Map(); // id → { id, name, manifest, failed? } — several graphic effects can be open at once
  const gfxLoading = new Set(); // ids being fetched
  let pendingFocus = -1; // index of a just-added effect: focus its first field once the echo renders it

  const now = () => record.val?.items?.find((x) => x.id === selId.val) ?? null;
  /** A graphic effect's value as an object: the bus also accepts a plain graphic id string. */
  const gfxValue = (v) => (v && typeof v === 'object' ? v : typeof v === 'string' ? { graphic: v } : {});
  /** An effect's value as an object, keeping the meaning of the plain-string forms the bus accepts. */
  const fxObject = (fx) => {
    if (fx?.value && typeof fx.value === 'object') return { ...fx.value };
    if (typeof fx?.value !== 'string') return {};
    const subject = subjectOfFx(fx);
    if (subject === 'ograf.cmd.play') return { graphic: fx.value };
    if (subject === 'lyrics.cmd.load') return { path: fx.value };
    if (subject === 'bible.cmd.ref') return { q: fx.value };
    return {};
  };

  // ── mutations: every edit is a read-modify-write of the list through the queue (common.js) ──
  const mutateCue = (fn) => {
    const id = selId.val;
    R.mutate(activeId.val, (rec) => {
      const x = rec.items?.find((y) => y.id === id);
      if (!x) return null; // the cue vanished elsewhere: decline the write
      const out = fn(x);
      return out === false ? null : rec;
    });
  };
  const patchCue = (patch) => mutateCue((x) => Object.assign(x, patch));
  const mutateFx = (i, fn) => mutateCue((x) => (x.effects?.[i] ? fn(x.effects[i]) : false));
  const patchFx = (i, patch) => mutateFx(i, (fx) => Object.assign(fx, patch));
  /** Merge into an effect's object value (null deletes the key); a string graphic id is preserved. */
  const setFxVal = (i, patch) =>
    mutateFx(i, (fx) => {
      const base = fxObject(fx);
      for (const [k, v] of Object.entries(patch)) v == null ? delete base[k] : (base[k] = v);
      fx.value = base;
    });
  /** One address field: `$KV.<bucket>.<key>` is a KV put, anything else a bus subject. */
  const setAddress = (i, value) => {
    const address = String(value ?? '').trim();
    mutateFx(i, (fx) => {
      delete fx.subject;
      delete fx.key;
      if (address) fx.address = address;
      else delete fx.address;
    });
  };
  // Value fields are edited live: one debounced, path-based merge per effect, like the OGraf Inspector.
  // Each entry remembers its list and cue, so a quick selection change cannot apply the edit to the
  // cue that happens to sit at the same effect index. `base` rewrites the current value before the
  // edits are applied (the graphic card works on an object even when a plain graphic id was saved).
  const pendingEdits = new Map(); // "cueId:index" → { listId, cueId, index, base, edits: Map(pathKey → { segments, value }) }
  const flushNow = () => {
    for (const entry of [...pendingEdits.values()]) {
      pendingEdits.delete(`${entry.cueId}:${entry.index}`);
      R.mutate(entry.listId, (rec) => {
        const fx = rec.items?.find((x) => x.id === entry.cueId)?.effects?.[entry.index];
        if (!fx) return null;
        let value = entry.base ? entry.base(fx.value) : fx.value;
        for (const { segments, value: v } of entry.edits.values()) value = applyAtPath(value, segments, v);
        fx.value = value;
        return rec;
      });
    }
  };
  const flush = ctx.ui.debounce(flushNow, 250);
  const queueFx = (i, segments, value, base = null) => {
    const key = `${selId.val}:${i}`;
    let entry = pendingEdits.get(key);
    if (!entry) pendingEdits.set(key, (entry = { listId: activeId.val, cueId: selId.val, index: i, base, edits: new Map() }));
    else if (base) entry.base = base;
    entry.edits.set(pathKey(segments), { segments, value });
    flush();
  };
  /** Merge one graphic data field (the editor always works on the object form of the value). */
  const setData = (i, field, value) => queueFx(i, ['data', field], value, gfxValue);
  /** The schema for an effect's value: a bus payload, a KV record, or null (hand-written editors win). */
  const schemaOfFx = (fx) => {
    const subj = subjectOfFx(fx);
    if (subj) return /^dmx\./.test(subj) ? null : busSchemaFor(subj); // the light card edits the channel in its address
    const address = addressOfFx(fx, kvPrefix());
    const key = isKvAddress(address) ? kvKeyOf(address) : '';
    return key ? schemaFor(key) : null;
  };

  /** Add an effect and edit it in place — one click, no adder dialogs. */
  const addFx = (fx = {}, what = '') => {
    mutateCue((x) => ((x.effects ??= []).push(fx), (pendingFocus = x.effects.length - 1)));
    const name = what || fx.address || fx.subject || fx.key;
    status.textContent = name ? t('cue.effectAdded', { what: name }) : t('cue.effectNew');
  };
  const removeFx = (i) => {
    flushNow(); // pending edits belong to the effects at their current indices
    flush.cancel();
    mutateCue((x) => x.effects.splice(i, 1));
    status.textContent = t('cue.effectRemoved');
  };
  const moveFx = (i, d) => {
    flushNow();
    flush.cancel();
    mutateCue((x) => {
      const j = i + d;
      if (j < 0 || j >= x.effects.length) return false;
      const [fx] = x.effects.splice(i, 1);
      x.effects.splice(j, 0, fx);
      status.textContent = t('cue.effectMoved', { n: j + 1 });
    });
  };

  // ── effect types: every extension registers its cue items in KV; Address is always last ──
  const effectKinds = () => [
    ...R.cues.list().map((item) => ({
      kind: 'declared',
      icon: item.icon,
      label: item.title,
      make: () => ({ address: item.address, ...(item.value === undefined ? {} : { value: structuredClone(item.value) }) }),
    })),
    { kind: 'address', icon: KIND_ICON.bus, label: t('cue.address'), make: () => ({ address: '', value: null }) },
  ];
  const addMenu = (anchor, kb) => {
    const kinds = effectKinds();
    const address = kinds.find((k) => k.kind === 'address');
    const declared = kinds.filter((k) => k.kind !== 'address');
    const item = (k) => ({ icon: k.icon, label: k.label, onClick: () => addFx(k.make(), k.label) });
    openMenu(anchor, [...declared.map(item), ...(declared.length ? ['-'] : []), item(address)], { fromKeyboard: kb });
  };

  // ── raw value helpers (plain text, or JSON when it parses) ──
  const valueText = (v) => (v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
  const parseValue = (s) => {
    const x = String(s).trim();
    if (!x) return undefined;
    try {
      return JSON.parse(x);
    } catch {
      return x;
    }
  };

  // ── the graphic manifest behind a graphic cue (the OGraf bus API; ograf may not be running) ──
  const defaultsOf = (manifest) => Object.fromEntries(Object.entries(manifest?.schema?.properties ?? {}).filter(([, p]) => p && 'default' in p).map(([k, p]) => [k, p.default]));
  async function ensureGfx(id) {
    if (!id) return null;
    if (gfxCache.has(id)) return gfxCache.get(id);
    try {
      const info = await R.request('ograf.api', { op: 'graphic', graphicId: id });
      gfxCache.set(id, { id, name: info?.name ?? id, manifest: info?.manifest ?? null });
    } catch (err) {
      gfxCache.set(id, { id, name: id, manifest: null, failed: true });
      ctx.toast?.(t('cue.graphicLoadFailed', { id, error: err.message }), 'error');
    }
    return gfxCache.get(id);
  }
  const wantGfx = (gid) => {
    if (!gid || gfxCache.has(gid) || gfxLoading.has(gid)) return;
    gfxLoading.add(gid);
    ensureGfx(gid).then(() => {
      gfxLoading.delete(gid);
      if (disposed) return;
      renderBody();
      syncFns.forEach((f) => f());
    });
  };
  /** 📁 menu: files in the ograf media folder (graphic data files live in the ograf namespace). */
  const fileMenu = async (anchor, onPick) => {
    let items = [];
    try {
      items = (await ctx.files.in('ograf').list('media')).filter((f) => f.type === 'file');
    } catch {
      /* none yet */
    }
    const picker = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*,video/*,audio/*,application/pdf' });
    picker.onchange = async () => {
      const f = picker.files[0];
      if (!f) return;
      try {
        onPick((await ctx.files.in('ograf').upload(f, 'media')).url);
      } catch (err) {
        ctx.toast?.(ctx.t('error', { error: err.message }), 'error');
      }
    };
    openMenu(anchor, [{ icon: '⇪', label: t('cue.upload'), onClick: () => picker.click() }, ...(items.length ? ['-', { group: t('cue.media') }] : []), ...items.map((f) => ({ icon: '▪', label: f.name, title: f.url, onClick: () => onPick(f.url) }))]);
  };

  // ── autocomplete sources for the raw effect editor ──
  // KV keys: every config.* key in the bucket plus keys this rundown already writes (scoped watch, released on unmount).
  const kvKeys = new Set();
  ctx.kv.watch('config.>', (k) => kvKeys.add(k));
  const collectKeys = (rec) => {
    for (const c of rec?.items ?? []) {
      for (const fx of c?.effects ?? []) {
        if (typeof fx?.key === 'string' && fx.key) kvKeys.add(fx.key);
        if (isKvAddress(fx?.address)) {
          const key = kvKeyOf(fx.address);
          if (key) kvKeys.add(key);
        }
      }
    }
  };
  // Extra bus subjects the cue editor suggests; registered cue items supply the rest.
  const KNOWN = [
    { subj: 'dmx.master', icon: '◐', kind: 'cue.kindLight' },
    { subj: 'dmx.blackout', icon: '◐', kind: 'cue.kindLight' },
  ];
  /** Options for the Address field: registered cue items, extra subjects, actions and KV keys. */
  const fieldOptions = () => {
    const prefix = kvPrefix();
    const items = R.cues.list();
    const known = new Set([...items.map((i) => i.address), ...KNOWN.map((k) => k.subj)]);
    const subjects = [
      ...items.map((i) => ({ value: i.address, icon: i.icon, label: i.title, title: i.address })),
      ...KNOWN.map((k) => ({ value: k.subj, icon: k.icon, hint: t(k.kind) })),
      ...ctx.actions
        .list()
        .filter((a) => a.publish?.subject && !known.has(a.publish.subject))
        .map((a) => ({ value: a.publish.subject, icon: '⌁', label: a.title ?? a.publish.subject, title: a.publish.subject, hint: t('cue.kindAction') })),
    ];
    const keys = [...kvKeys].map((k) => ({ value: prefix + k, label: k, title: prefix + k, icon: '▤', hint: t('cue.kindKv') }));
    return [...subjects, ...keys];
  };
  /** Value presets per subject: a dropdown where the subject's value is a known small set. */
  const VALUE_OPTIONS = {
    'dmx.blackout': [
      { value: 'true', set: true },
      { value: 'false', set: false },
    ],
  };

  // ── structured editors per subject family; the raw editor is the fallback and always available ──
  let songT = null; // debounce for the library search behind the song path field
  const songOptions = (q) =>
    new Promise((res) => {
      clearTimeout(songT);
      const txt = String(q).trim();
      if (!txt) return res([]);
      songT = setTimeout(async () => {
        try {
          const r = await R.request('lyrics.search', { q: txt });
          const rs = Array.isArray(r?.results) ? r.results : [];
          res(rs.length ? rs.map((s) => ({ value: s.path, label: s.title, title: s.snippet ? `${s.path}\n${s.snippet}` : s.path, hint: s.folder })) : [{ label: t('cue.noMatches'), disabled: true }]);
        } catch {
          res([{ label: t('cue.lyricsDown'), disabled: true }]);
        }
      }, 250);
    });

  const lightBody = (fx, i) => {
    const m = /^dmx\.fader\.(\d+)$/.exec(subjectOfFx(fx));
    const chIn = input({
      class: 'sf-in',
      type: 'number',
      min: 1,
      max: 512,
      step: 1,
      style: 'max-width:90px',
      value: m ? Number(m[1]) : 1,
      onchange: (e) => {
        pendingFocus = i; // the address change re-renders the card; keep the channel focused
        setAddress(i, `dmx.fader.${Math.max(1, Math.min(512, Math.round(Number(e.target.value) || 1)))}`);
      },
    });
    const lvlIn = input({ class: 'sf-in', type: 'number', min: 0, max: 1, step: 0.01, style: 'max-width:110px', value: Number(fx.value ?? 0) || 0, onchange: (e) => patchFx(i, { value: Math.max(0, Math.min(1, Number(e.target.value) || 0)) }) });
    syncFns.push(() => {
      if (document.activeElement !== lvlIn) lvlIn.value = Number(now()?.effects?.[i]?.value ?? 0) || 0;
    });
    return div({ class: 'rd-row' }, label({ class: 'rd-label' }, b(t('cue.channel')), chIn), label({ class: 'rd-label' }, b(t('cue.level')), lvlIn));
  };

  const graphicBody = (fx, i) => {
    const v = gfxValue(fx.value);
    const gid = String(v.graphic ?? '');
    const gfx = gfxCache.get(gid) ?? null;
    wantGfx(gid);
    const layerIn = input({ class: 'sf-in', type: 'number', min: 0, max: 999, step: 1, style: 'max-width:90px', value: v.layer ?? '', onchange: (e) => setFxVal(i, { layer: e.target.value === '' ? null : Math.max(0, Math.min(999, Math.round(Number(e.target.value)))) }) });
    const labelIn = input({ class: 'sf-in', spellcheck: false, style: 'max-width:140px', value: v.label ?? '', onchange: (e) => setFxVal(i, { label: e.target.value.trim() || null }) });
    syncFns.push(() => {
      const v2 = gfxValue(now()?.effects?.[i]?.value);
      if (document.activeElement !== layerIn) layerIn.value = v2.layer ?? '';
      if (document.activeElement !== labelIn) labelIn.value = v2.label ?? '';
    });
    const pick = (e) =>
      pickGraphic(e.currentTarget, gid, e.detail === 0, (info) => {
        if (info.id !== gid) pendingFocus = i; // the new graphic's id re-renders the card
        flushNow(); // don't carry unflushed fields from the previous graphic into the new one
        flush.cancel();
        setFxVal(i, { graphic: info.id, data: defaultsOf(info.manifest) });
      });
    const fields = () => {
      if (!gid) return [div({ class: 'rd-hint rd-fx-empty' }, t('cue.noGraphic'))];
      if (!gfx) return [div({ class: 'rd-hint rd-fx-empty' }, '…')];
      if (gfx.failed) return [div({ class: 'rd-hint rd-fx-empty' }, t('cue.fieldsUnavailable'))];
      const props = Object.entries(gfx.manifest?.schema?.properties ?? {});
      return props.map(([k, p]) => {
        const ed = schemaEditor(k, p, v.data?.[k], {
          onChange: (kk, val) => setData(i, kk, val),
          idPrefix: `rd-${ctx.instanceId}-${i}`,
          filePicker: fileMenu,
          browseTitle: t('cue.pickFile'),
          placeholder: '/files/ograf/media/…',
        });
        syncFns.push(() => ed.set(gfxValue(now()?.effects?.[i]?.value).data?.[k]));
        return div({ class: 'rd-field' }, label({ class: 'rd-label', for: ed.id }, b(shortFieldLabel(p, k)), infoIcon(p, k)), ed.el);
      });
    };
    return div(
      {},
      div({ class: 'rd-row' }, span({ class: 'rd-label' }, b(t('cue.graphic'))), span({ class: 'rd-grow rd-gfx' }, gfx?.name ?? (gid || '—')), button({ class: 'sf-mini', onclick: pick }, t('cue.change'))),
      div({ class: 'rd-row' }, label({ class: 'rd-label' }, b(t('cue.layer')), layerIn), label({ class: 'rd-label' }, b(t('cue.label')), labelIn)),
      ...fields(),
    );
  };

  // ── schema-driven value editors: the extension declares the payload/record shape ──
  const schemaValueOf = (fx) => {
    const subj = subjectOfFx(fx);
    if (subj === 'lyrics.cmd.load') return fxObject(fx);
    if (subj === 'bible.cmd.ref' && fx?.value && typeof fx.value === 'object') return fx.value.q ?? '';
    return fx?.value;
  };

  const songWidget = () => ({ value, id, emit, readOnly }) => {
    const el = input({ id, class: 'sf-in', spellcheck: false, value: typeof value === 'string' ? value : '', placeholder: t('cue.search'), ...(readOnly ? { disabled: true } : {}), oninput: (e) => emit(e.target.value) });
    autocomplete(el, songOptions, {
      onPick: (s) => {
        emit(s.value);
        const title = now()?.title ?? '';
        if (!title || title === t('cue.newDefault')) patchCue({ title: s.label });
      },
    });
    return {
      el,
      id,
      set(v) {
        if (document.activeElement !== el) el.value = typeof v === 'string' ? v : '';
      },
    };
  };

  const goLiveWidget = () => ({ value, id, emit, readOnly }) => {
    const el = input({ id, type: 'checkbox', checked: value != null, ...(readOnly ? { disabled: true } : {}), onchange: (e) => emit(e.target.checked ? 0 : null) });
    return {
      el,
      id,
      set(v) {
        if (document.activeElement !== el) el.checked = v != null;
      },
    };
  };

  const schemaValueBody = (fx, i, hit) => {
    const ed = recordForm(hit.schema, schemaValueOf(fx), {
      onChange: (segments, value) => queueFx(i, segments, value),
      idPrefix: `rd-${ctx.instanceId}-${i}-sch`,
      t: schemaT(hit.extId),
      widgets: { song: songWidget(), 'go-live': goLiveWidget() },
      filePicker: fileMenu,
      browseTitle: t('cue.pickFile'),
      placeholder: '/files/ograf/media/…',
    });
    syncFns.push(() => ed.set(schemaValueOf(now()?.effects?.[i])));
    return ed.el;
  };

  /** The raw write: one Address field. `$KV.<bucket>.<key>` writes KV, anything else publishes. */
  const rawBody = (fx, i) => {
    const addrId = `rd-${ctx.instanceId}-${i}-address`;
    const prefix = kvPrefix();
    const address = addressOfFx(fx, prefix);
    const key = isKvAddress(address) ? kvKeyOf(address) : '';
    const hit = key ? schemaFor(key) : null;
    const addrIn = input({
      id: addrId,
      class: 'sf-in',
      spellcheck: false,
      placeholder: t('cue.addressPh', { prefix }),
      value: address,
      onchange: (e) => setAddress(i, e.target.value),
    });
    autocomplete(addrIn, fieldOptions, {
      onPick: (it) => {
        const cur = now()?.effects?.[i];
        if (!(cur && typeof cur.address === 'string' && cur.address === it.value)) pendingFocus = i; // a migration or swap re-renders
        setAddress(i, it.value);
      },
    });
    const parts = [div({ class: 'rd-field' }, label({ class: 'rd-label', for: addrId }, b(t('cue.address'))), addrIn)];
    let valIn = null;
    if (hit) {
      parts.push(div({ class: 'rd-schema' }, schemaValueBody(fx, i, hit)));
    } else {
      const valId = `rd-${ctx.instanceId}-${i}-value`;
      valIn = input({
        id: valId,
        class: 'sf-in',
        spellcheck: false,
        placeholder: t('cue.valueHint'),
        value: valueText(fx.value),
        onchange: (e) => {
          const value = parseValue(e.target.value);
          const current = addressOfFx(now()?.effects?.[i] ?? {}, kvPrefix());
          patchFx(i, { value: isKvAddress(current) && value === undefined ? null : value }); // an empty KV write is null
        },
      });
      const presets = VALUE_OPTIONS[subjectOfFx(fx)];
      if (presets) autocomplete(valIn, () => presets, { onPick: (it) => patchFx(i, { value: it.set }) });
      parts.push(div({ class: 'rd-field' }, label({ class: 'rd-label', for: valId }, b(t('cue.value'))), valIn));
    }
    syncFns.push(() => {
      const cur = now()?.effects?.[i];
      if (document.activeElement !== addrIn) addrIn.value = addressOfFx(cur, kvPrefix());
      if (valIn && document.activeElement !== valIn) valIn.value = valueText(cur?.value);
    });
    return div({}, ...parts);
  };

  const fxBody = (fx, i) => {
    const subj = subjectOfFx(fx);
    const hit = subj ? schemaOfFx(fx) : null; // KV effects go through rawBody, which owns their Address field
    if (hit) return schemaValueBody(fx, i, hit);
    if (subj === 'ograf.cmd.play') return graphicBody(fx, i);
    if (/^dmx\.fader\.\d+$/.test(subj)) return lightBody(fx, i);
    return rawBody(fx, i); // a KV address, an unknown subject, or a fresh empty effect
  };

  const Fx = (fx, i, total) => {
    const kind = kindOfFx(fx);
    const cue = cueItemForSubject(subjectOfFx(fx), R.cues.list());
    const raw = !cue && (kind === 'bus' || kind === 'kv');
    const title = cue?.title ?? (kind === 'note' ? t('cue.effectNew') : '');
    const tech = raw ? addressOfFx(fx, kvPrefix()) : kind === 'note' ? '' : subjectOfFx(fx) || addressOfFx(fx, kvPrefix());
    return div(
      { class: 'rd-fx' },
      div(
        { class: 'rd-fx-h', title: tech || title },
        span({ class: 'rd-ico' }, cue?.icon ?? KIND_ICON[kind] ?? '⌁'),
        title ? span({ class: 'rd-fx-kind' }, title) : null,
        tech ? span({ class: cx('rd-fx-subj', !raw && 'rd-tech') }, tech) : null,
        isFxIncomplete(fx) ? span({ class: 'rd-fx-warn', role: 'img', 'aria-label': t('cue.incomplete'), title: t('cue.incomplete') }, '⚠') : null,
        span({ class: 'rd-grow' }),
        button({ class: 'rd-act', disabled: i === 0, title: t('cue.up'), 'aria-label': t('cue.up'), onclick: () => moveFx(i, -1) }, '▲'),
        button({ class: 'rd-act', disabled: i === total - 1, title: t('cue.down'), 'aria-label': t('cue.down'), onclick: () => moveFx(i, 1) }, '▼'),
        button({ class: 'rd-act del', title: t('cue.removeEffect'), 'aria-label': t('cue.removeEffect'), onclick: () => removeFx(i) }, '✕'),
      ),
      div({ class: 'rd-fx-b' }, fxBody(fx, i)),
    );
  };

  // ── the graphic picker: a menu of the graphics the OGraf backend lists (used by graphicBody's Change) ──
  const pickGraphic = async (anchor, currentId, kb, onPick) => {
    let list;
    try {
      list = await R.request('ograf.api', { op: 'graphics' });
    } catch {
      return ctx.toast?.(t('cue.ografDown'), 'error');
    }
    openMenu(
      anchor,
      list.map((g) => ({ icon: '▦', label: g.name ?? g.id, active: g.id === currentId, onClick: async () => onPick(await ensureGfx(g.id)) })),
      { fromKeyboard: kb },
    );
  };

  // ── the body: re-render on structural changes, sync values otherwise ──
  const body = div({ class: 'rd-scroll' });
  // With no cue selected, the key must still track whether data arrived (a stale "create a rundown"
  // hint would otherwise survive the watches' late delivery — the order is timing-dependent).
  // An address change is structural: a known subject swaps the editor, `$KV.` keeps the address row.
  const structural = (c) =>
    !c
      ? ['empty', selId.val ?? '', activeId.val ?? '', record.val ? '1' : '0'].join(':')
      : [
          selId.val,
          c.enabled === false ? 'off' : 'on',
          c.continue ?? 'manual',
          (c.effects ?? [])
            .map(
              (fx) =>
                `${fx?.key != null ? 'k' : 's'}${fx?.address ?? ''}|${fx?.subject ?? ''}|${fx?.key ?? ''}#${
                  subjectOfFx(fx) === 'ograf.cmd.play' ? gfxValue(fx.value).graphic ?? '' : ''
                }${isFxIncomplete(fx) ? '!' : ''}`,
            )
            .join('|'),
        ].join(':');

  function renderBody() {
    syncFns = [];
    const c = now();
    if (!activeId.val || !record.val) return body.replaceChildren(div({ class: 'rd-hint' }, t('cue.noRundown')));
    if (!c) return body.replaceChildren(div({ class: 'rd-hint' }, t('cue.pick')));

    const titleIn = input({
      class: 'sf-in rd-title-in',
      spellcheck: false,
      value: c.title ?? '',
      'aria-label': t('cue.title'),
      onchange: (e) => {
        const v = e.target.value.trim();
        if (v) patchCue({ title: v });
        else e.target.value = c.title ?? '';
      },
    });
    syncFns.push(() => {
      const cc = now();
      if (document.activeElement !== titleIn && titleIn.value !== (cc?.title ?? '')) titleIn.value = cc?.title ?? '';
    });

    const contId = `rd-${ctx.instanceId}-after`;
    const contSel = select({ id: contId, class: 'sf-in rd-auto', onchange: (e) => patchCue({ continue: e.target.value }) }, option({ value: 'manual' }, t('cue.manual')), option({ value: 'follow' }, t('cue.follow')));
    contSel.value = c.continue === 'follow' ? 'follow' : 'manual';
    const waitId = `rd-${ctx.instanceId}-wait`;
    const waitIn = input({ id: waitId, class: 'sf-in', type: 'number', min: 0, step: 100, style: 'max-width:110px', value: c.postWait ?? 0, onchange: (e) => patchCue({ postWait: Math.max(0, Math.round(Number(e.target.value) || 0)) }) });
    const waitRow = div({ class: 'rd-inline' }, label({ class: 'rd-label', for: waitId }, b(t('cue.postWait'))), waitIn);
    const syncWait = () => {
      const cc = now();
      waitRow.style.display = (cc?.continue ?? 'manual') === 'follow' ? '' : 'none';
      if (document.activeElement !== waitIn) waitIn.value = cc?.postWait ?? 0;
    };
    syncFns.push(syncWait);
    syncWait();

    const fxs = c.effects ?? [];
    const kinds = effectKinds();
    body.replaceChildren(
      div(
        { class: 'rd-sec' },
        div({ class: 'rd-row' }, span({ class: 'rd-ico' }, iconOf(c, R.cues.list())), titleIn),
        div({ class: 'rd-row' }, label({ class: 'rd-label', for: contId }, b(t('cue.after'))), contSel, waitRow),
      ),
      div(
        { class: 'rd-sec' },
        div(
          { class: 'rd-sec-h' },
          t('cue.effects'),
          span({ class: 'rd-count' }, String(fxs.length)),
          span({ class: 'rd-grow' }),
          button({ class: 'sf-mini', title: t('cue.addTitle'), onclick: (e) => addMenu(e.currentTarget, e.detail === 0) }, `＋ ${t('cue.add')}`),
        ),
        fxs.length
          ? fxs.map((fx, i) => Fx(fx, i, fxs.length))
          : div(
              { class: 'rd-empty' },
              t('cue.emptyEffects'),
              div(
                { class: 'rd-add-grid' },
                kinds.map((k) => button({ class: 'rd-add-opt', title: k.label, onclick: () => addFx(k.make(), k.label) }, span({ class: 'rd-ico' }, k.icon), k.label)),
              ),
            ),
      ),
    );
    if (pendingFocus >= 0) {
      body.querySelectorAll('.rd-fx')[pendingFocus]?.querySelector('.rd-fx-b input:not([type=radio]), .rd-fx-b button')?.focus();
      pendingFocus = -1;
    }
  }

  const fireSelected = () => {
    const c = now();
    if (!c) return;
    if (engineDown.val) return ctx.toast?.(t('rundown.backendDown'), 'error');
    ctx.actions.run('rundown.jump', c.id);
    status.textContent = t('cue.fired', { title: c.title });
  };

  function syncHeaderState() {
    const c = now();
    const down = engineDown.val;
    enabledBtn.value = c ? c.enabled !== false : false;
    enabledBtn.setDisabled(!c);
    enabledBtn.setTitle(c ? t('cue.enabledTitle') : t('cue.pick'));
    fireBtn.setDisabled(!c || down);
    fireBtn.setTitle(!c ? t('cue.pick') : down ? t('rundown.backendDown') : t('cue.fireTitle'));
    ctx.setTitle?.(c ? `${t('cue.panelTitle')} · ${c.title || c.id}` : t('cue.panelTitle'));
  }

  function onRecord() {
    collectKeys(record.val);
    const c = now();
    const key = structural(c);
    if (key !== formKey) {
      formKey = key;
      renderBody();
    } else syncFns.forEach((f) => f());
    syncHeaderState();
  }

  // ── wiring ──
  van.add(el, div({ class: 'rd-panel' }, status, div({ class: 'rd-alert', role: 'status', hidden: () => !engineDown.val }, `⚠ ${t('rundown.backendDown')}`), body));
  const enabledBtn = ctx.header.addToggle({ icon: '◉', label: t('cue.enabled'), title: t('cue.enabledTitle'), value: false, disabled: true, onChange: (v) => now() && patchCue({ enabled: v }) });
  const fireBtn = ctx.header.addButton({ icon: '▶', label: t('cue.fire'), title: t('cue.fireTitle'), disabled: true, onClick: fireSelected });
  let probeTimer = null;
  const probe = () => {
    R.request('rundown.info')
      .then(
        () => {
          if (disposed) return;
          engineDown.val = false;
          syncHeaderState();
        },
        () => {
          if (disposed) return;
          engineDown.val = true;
          syncHeaderState();
        },
      )
      .finally(() => {
        clearTimeout(probeTimer);
        if (!disposed) probeTimer = setTimeout(probe, engineDown.val ? 2000 : 5000);
      });
  };
  probe();

  const watchList = (id) => {
    offList?.();
    offList = null;
    record.val = null;
    formKey = '';
    if (typeof id === 'string' && id) offList = ctx.kv.watch(`rundown.list.${id}`, (_k, v) => ((record.val = v ?? null), onRecord()));
    onRecord(); // never leave a deleted or not-yet-loaded list showing the previous cue
  };
  ctx.kv.watch('rundown.active', (_k, v) => {
    activeId.val = typeof v === 'string' ? v : null;
    pendingFocus = -1;
    watchList(activeId.val);
  });
  const offSel = selection.on((s) => {
    selId.val = s.cueId ?? null;
    pendingFocus = -1;
    onRecord();
  });
  // A manifest reload can add or change an extension's schema; rebuild the cards against it.
  const offSchemas = onSchemasChange(() => {
    formKey = '';
    renderBody();
    syncFns.forEach((f) => f());
  });
  // A backend registers or removes cue items at runtime; rebuild the Add menu and the card titles.
  const offCues = R.cues.on(() => {
    formKey = '';
    renderBody();
    syncFns.forEach((f) => f());
  });

  return () => {
    disposed = true;
    clearTimeout(probeTimer);
    flushNow();
    flush.cancel();
    offCues();
    offSchemas();
    offSel();
    offList?.();
  };
}
