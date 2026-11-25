/**
 * Cue panel (./Cue): the editor of the cue selected in the Rundown panel (the page-shared selection).
 *
 * The cue is a flat list of actions, each an address and a value (address.js): a plain key writes that
 * parameter, `$command.<ext>.<id>` runs a command, `$bus.<subject>` publishes. This panel is the structured UI
 * over that model. The top line names the rundown and the cue's position. Adding an action is one click from the
 * menu of cue items the extensions register (Song, Verse, Graphic, Light…, plus Address); an item may insert
 * several actions (a song is lyrics.song + lyrics.index). Each action is edited in place with the form its
 * parameter's schema declares; a graphic action picks the graphic and adds one action per data field, each
 * edited with the graphic manifest's field schema. The Address editor covers everything else and autocompletes
 * the registered items, the declared parameters, the commands and the keys this rundown already writes.
 * Incomplete actions (a song without a path, a graphic without an id…) carry a ⚠ in both panels.
 * Value edits go through the fetch-merge-put queue in common.js; nothing here fires except GO-this-cue, which
 * writes the parameter rundown.cue.
 *
 * The body re-renders only when the cue's *structure* changes (selection, actions, continue mode,
 * completeness); value changes flow through explicit set() calls (the OGraf Inspector pattern) so typing
 * never fights a re-render. Label + control rows keep the setup dense; narrow panes stack them.
 */
export const icon = 'cue'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)
import { openMenu } from '@studio/layout-engine';
import { CSS as formCss, infoIcon, recordForm, schemaEditor, shortFieldLabel } from '@studio/schema-form';
import { applyAtPath, isReadOnly, pathKey } from '@studio/schema-registry';
import { commandSchemaFor, busSchemaFor, onSchemasChange, schemaFor, schemaList, schemaT } from '@studio/schemas';
import { autocomplete } from '@studio/ui-kit';
import { addressOfAction, cueItemFor, iconOf, isActionIncomplete, KIND_ICON, kindOfAction, rundown, selection, targetOf } from '../common.js';

const GRAPHIC_RE = /^(ograf\.[^.]+\.[^.]+)\.graphic$/;
const DATA_RE = /^(ograf\.[^.]+\.[^.]+)\.data\.([\w-]+)$/;
const LIGHT_RE = /^dmx\.([^.]+)\.ch\.(\d+)$/;

export function mount(el, ctx) {
  const { van, t } = ctx;
  const { cx } = ctx.ui;
  const { div, span, button, input, select, option, label, b } = van.tags;
  const R = rundown(ctx);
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
  const gfxCache = new Map(); // id → { id, name, manifest, failed? } — several graphic actions can be open at once
  const gfxLoading = new Set(); // ids being fetched
  let pendingFocus = -1; // index of a just-added action: focus its first field once the echo renders it

  const now = () => record.val?.items?.find((x) => x.id === selId.val) ?? null;
  /** The graphic id a data-field action belongs to: the cue's own `<source>.graphic` action. */
  const graphicOfSource = (base, c = now()) => {
    const action = (c?.actions ?? []).find((x) => addressOfAction(x) === `${base}.graphic`);
    return typeof action?.value === 'string' ? action.value : '';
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
  const mutateAction = (i, fn) => mutateCue((x) => (x.actions?.[i] ? fn(x.actions[i]) : false));
  const patchAction = (i, patch) => mutateAction(i, (action) => Object.assign(action, patch));
  /** One address field: the grammar decides what the action does (address.js). */
  const setAddress = (i, value) => {
    const address = String(value ?? '').trim();
    mutateAction(i, (action) => {
      delete action.subject;
      delete action.key;
      action.address = address;
    });
  };
  // Value fields are edited live: one debounced, path-based merge per action, like the OGraf Inspector.
  // Each entry remembers its list and cue, so a quick selection change cannot apply the edit to the
  // cue that happens to sit at the same action index.
  const pendingEdits = new Map(); // "cueId:index" → { listId, cueId, index, edits: Map(pathKey → { segments, value }) }
  const flushNow = () => {
    for (const entry of [...pendingEdits.values()]) {
      pendingEdits.delete(`${entry.cueId}:${entry.index}`);
      R.mutate(entry.listId, (rec) => {
        const action = rec.items?.find((x) => x.id === entry.cueId)?.actions?.[entry.index];
        if (!action) return null;
        let value = action.value;
        for (const { segments, value: v } of entry.edits.values()) value = applyAtPath(value, segments, v);
        action.value = value;
        return rec;
      });
    }
  };
  const flush = ctx.ui.debounce(flushNow, 250);
  const queueAction = (i, segments, value) => {
    const key = `${selId.val}:${i}`;
    let entry = pendingEdits.get(key);
    if (!entry) pendingEdits.set(key, (entry = { listId: activeId.val, cueId: selId.val, index: i, edits: new Map() }));
    entry.edits.set(pathKey(segments), { segments, value });
    flush();
  };
  /** The schema for an action's value: the parameter's (KV), the command's input, or the payload's (bus). */
  const schemaOfAction = (action) => {
    const a = addressOfAction(action);
    const kind = kindOfAction(action);
    if (kind === 'param') return schemaFor(a);
    if (kind === 'command') return commandSchemaFor(a.slice('$command.'.length));
    if (kind === 'bus') return busSchemaFor(targetOf(a));
    return null;
  };

  /** Add actions (a cue item may insert several) and edit them in place — one click, no adder dialogs. */
  const addAction = (actions, what = '') => {
    const list = (Array.isArray(actions) ? actions : [actions]).map((action) => structuredClone(action));
    mutateCue((x) => {
      x.actions ??= [];
      pendingFocus = x.actions.length;
      x.actions.push(...list);
    });
    const name = what || list[0]?.address;
    status.textContent = name ? t('cue.actionAdded', { what: name }) : t('cue.actionNew');
  };
  const removeAction = (i) => {
    flushNow(); // pending edits belong to the actions at their current indices
    flush.cancel();
    mutateCue((x) => x.actions.splice(i, 1));
    status.textContent = t('cue.actionRemoved');
  };
  const moveAction = (i, d) => {
    flushNow();
    flush.cancel();
    mutateCue((x) => {
      const j = i + d;
      if (j < 0 || j >= x.actions.length) return false;
      const [action] = x.actions.splice(i, 1);
      x.actions.splice(j, 0, action);
      status.textContent = t('cue.actionMoved', { n: j + 1 });
    });
  };

  // ── action types: every extension registers its cue items in KV; Address is always last ──
  const actionKinds = () => [
    ...R.cues.list().map((item) => ({ kind: 'declared', icon: item.icon, label: item.title, make: () => item.actions })),
    { kind: 'address', icon: KIND_ICON.bus, label: t('cue.address'), make: () => [{ address: '', value: null }] },
  ];
  const addMenu = (anchor, kb) => {
    const kinds = actionKinds();
    const address = kinds.find((k) => k.kind === 'address');
    const declared = kinds.filter((k) => k.kind !== 'address');
    const item = (k) => ({ icon: k.icon, label: k.label, onClick: () => addAction(k.make(), k.label) });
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

  // ── the graphic manifest behind a graphic action (the OGraf panel API; ograf may not be running) ──
  const defaultsOf = (manifest) => Object.fromEntries(Object.entries(manifest?.schema?.properties ?? {}).filter(([, p]) => p && 'default' in p).map(([k, p]) => [k, p.default]));
  async function ensureGfx(id) {
    if (!id) return null;
    if (gfxCache.has(id)) return gfxCache.get(id);
    try {
      const info = await R.request('ograf.graphic', { graphicId: id });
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
      formKey = '';
      onRecord();
    });
  };
  /** Folder menu: files in the ograf media folder (graphic data files live in the ograf namespace). */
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

  // ── autocomplete sources for the Address field ──
  // Backend commands (KV command.<ext>.<id>) and the parameters this rundown already writes.
  const backendCommands = new Set();
  ctx.kv.watch('command.>', (k, v) => (v === undefined ? backendCommands.delete(k.slice('command.'.length)) : backendCommands.add(k.slice('command.'.length))));
  const usedKeys = new Set();
  const collectKeys = (rec) => {
    for (const c of rec?.items ?? []) for (const action of c?.actions ?? []) if (kindOfAction(action) === 'param') usedKeys.add(addressOfAction(action));
  };
  /** Options for the Address field: registered cue items, declared parameters, commands, keys in use. */
  const fieldOptions = () => {
    const seen = new Set();
    const out = [];
    const add = (o) => {
      if (seen.has(o.value)) return;
      seen.add(o.value);
      out.push(o);
    };
    for (const item of R.cues.list()) for (const action of item.actions) add({ value: action.address, icon: item.icon, label: item.title, title: action.address });
    for (const e of schemaList()) {
      if (e.kind !== 'kv' || /[*>]/.test(e.pattern) || isReadOnly(e.schema) || !e.pattern.startsWith(`${e.extId}.`)) continue;
      add({ value: e.pattern, icon: KIND_ICON.param, title: e.pattern, hint: t('cue.kindParam') });
    }
    for (const id of [...backendCommands].sort()) add({ value: `$command.${id}`, icon: 'actions', label: ctx.commands.get(id)?.title ?? id, title: `$command.${id}`, hint: t('cue.kindCommand') });
    for (const k of usedKeys) add({ value: k, icon: KIND_ICON.param, title: k, hint: t('cue.kindParam') });
    return out;
  };

  // ── structured editors; the Address editor is the fallback and always available ──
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

  const lightBody = (action, i) => {
    const m = LIGHT_RE.exec(addressOfAction(action));
    const chIn = input({
      class: 'sf-in',
      type: 'number',
      min: 1,
      max: 512,
      step: 1,
      style: 'max-width:90px',
      value: Number(m[2]),
      onchange: (e) => {
        pendingFocus = i; // the address change re-renders the card; keep the channel focused
        setAddress(i, `dmx.${m[1]}.ch.${Math.max(1, Math.min(512, Math.round(Number(e.target.value) || 1)))}`);
      },
    });
    const lvlIn = input({ class: 'sf-in', type: 'number', min: 0, max: 1, step: 0.01, style: 'max-width:110px', value: Number(action.value ?? 0) || 0, onchange: (e) => patchAction(i, { value: Math.max(0, Math.min(1, Number(e.target.value) || 0)) }) });
    syncFns.push(() => {
      if (document.activeElement !== lvlIn) lvlIn.value = Number(now()?.actions?.[i]?.value ?? 0) || 0;
    });
    return div({ class: 'rd-row' }, label({ class: 'rd-label' }, b(t('cue.channel')), chIn), label({ class: 'rd-label' }, b(t('cue.level')), lvlIn));
  };

  /** `ograf.<r>.<source>.graphic`: pick the graphic; its data fields become one action each, with defaults. */
  const graphicBody = (action, i) => {
    const base = GRAPHIC_RE.exec(addressOfAction(action))[1];
    const gid = typeof action.value === 'string' ? action.value : '';
    const gfx = gfxCache.get(gid) ?? null;
    wantGfx(gid);
    const pick = (e) =>
      pickGraphic(e.currentTarget, gid, e.detail === 0, (info) => {
        flushNow(); // don't carry unflushed fields from the previous graphic into the new one
        flush.cancel();
        pendingFocus = i;
        mutateCue((x) => {
          const actions = x.actions ?? [];
          const at = actions.findIndex((y) => addressOfAction(y) === `${base}.graphic`);
          if (at < 0) return false;
          actions[at].value = info.id;
          // The previous graphic's fields go; the new graphic's fields come with their defaults, right after it.
          const kept = actions.filter((y) => !addressOfAction(y).startsWith(`${base}.data.`));
          const start = kept.indexOf(actions[at]) + 1;
          kept.splice(start, 0, ...Object.entries(defaultsOf(info.manifest)).map(([k, v]) => ({ address: `${base}.data.${k}`, value: v })));
          x.actions = kept;
        });
      });
    return div(
      {},
      div(
        { class: 'rd-row' },
        span({ class: 'rd-label' }, b(t('cue.graphic'))),
        span({ class: 'rd-grow rd-gfx' }, gfx?.name ?? (gid || '—')),
        button({ class: 'sf-mini sc-btn sc-btn-xs', onclick: pick }, t('cue.change')),
      ),
      !gid ? div({ class: 'rd-hint rd-action-empty' }, t('cue.noGraphic')) : gfx?.failed ? div({ class: 'rd-hint rd-action-empty' }, t('cue.fieldsUnavailable')) : null,
    );
  };

  /** `ograf.<r>.<source>.data.<field>`: the field's editor from the graphic manifest (when the cue names the graphic). */
  const dataBody = (action, i, prop, field) => {
    const ed = schemaEditor(field, prop, action.value, {
      onChange: (_k, val) => queueAction(i, [], val),
      idPrefix: `rd-${ctx.instanceId}-${i}`,
      filePicker: fileMenu,
      browseTitle: t('cue.pickFile'),
      placeholder: '/files/ograf/media/…',
    });
    syncFns.push(() => ed.set(now()?.actions?.[i]?.value));
    return div({ class: 'rd-field sc-field' }, label({ class: 'rd-label sc-field-label', for: ed.id }, b(shortFieldLabel(prop, field)), infoIcon(prop, field)), ed.el);
  };
  /** The manifest property of a data-field action, or null while unknown (then the Address editor shows). */
  const dataProp = (action) => {
    const m = DATA_RE.exec(addressOfAction(action));
    if (!m) return null;
    const gid = graphicOfSource(m[1]);
    wantGfx(gid);
    const prop = gfxCache.get(gid)?.manifest?.schema?.properties?.[m[2]];
    return prop ? { prop, field: m[2] } : null;
  };

  // ── schema-driven value editors: the extension declares each parameter ──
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

  const schemaValueBody = (action, i, hit) => {
    const ed = recordForm(hit.schema, action?.value, {
      onChange: (segments, value) => queueAction(i, segments, value),
      idPrefix: `rd-${ctx.instanceId}-${i}-sch`,
      t: schemaT(hit.extId),
      widgets: { song: songWidget() },
      filePicker: fileMenu,
      browseTitle: t('cue.pickFile'),
      placeholder: '/files/ograf/media/…',
    });
    syncFns.push(() => ed.set(now()?.actions?.[i]?.value));
    return ed.el;
  };

  /** The Address editor: one Address field, then the value (the parameter's form when it declares a schema). */
  const rawBody = (action, i) => {
    const addrId = `rd-${ctx.instanceId}-${i}-address`;
    const address = addressOfAction(action);
    const hit = schemaOfAction(action);
    const addrIn = input({
      id: addrId,
      class: 'sf-in',
      spellcheck: false,
      placeholder: t('cue.addressPh'),
      value: address,
      onchange: (e) => setAddress(i, e.target.value),
    });
    autocomplete(addrIn, fieldOptions, {
      onPick: (it) => {
        if (addressOfAction(now()?.actions?.[i]) !== it.value) pendingFocus = i; // a new address re-renders
        setAddress(i, it.value);
      },
    });
    const parts = [div({ class: 'rd-field sc-field' }, label({ class: 'rd-label sc-field-label', for: addrId }, b(t('cue.address'))), addrIn)];
    let valIn = null;
    if (hit) {
      parts.push(div({ class: 'rd-schema' }, schemaValueBody(action, i, hit)));
    } else {
      const valId = `rd-${ctx.instanceId}-${i}-value`;
      valIn = input({
        id: valId,
        class: 'sf-in',
        spellcheck: false,
        placeholder: t('cue.valueHint'),
        value: valueText(action.value),
        onchange: (e) => {
          const value = parseValue(e.target.value);
          patchAction(i, { value: value === undefined && kindOfAction(now()?.actions?.[i]) === 'param' ? null : value }); // an empty parameter write is null
        },
      });
      parts.push(div({ class: 'rd-field sc-field' }, label({ class: 'rd-label sc-field-label', for: valId }, b(t('cue.value'))), valIn));
    }
    syncFns.push(() => {
      const cur = now()?.actions?.[i];
      if (document.activeElement !== addrIn) addrIn.value = addressOfAction(cur);
      if (valIn && document.activeElement !== valIn) valIn.value = valueText(cur?.value);
    });
    return div({}, ...parts);
  };

  const actionBody = (action, i) => {
    const a = addressOfAction(action);
    if (GRAPHIC_RE.test(a)) return graphicBody(action, i);
    const data = dataProp(action);
    if (data) return dataBody(action, i, data.prop, data.field);
    if (LIGHT_RE.test(a)) return lightBody(action, i);
    // A registered item's parameter with a schema: just its form (the address is in the card header).
    const hit = cueItemFor(a, R.cues.list()) ? schemaOfAction(action) : null;
    if (hit) return schemaValueBody(action, i, hit);
    return rawBody(action, i); // anything else, or a fresh empty action
  };

  const Action = (action, i, total) => {
    const kind = kindOfAction(action);
    const a = addressOfAction(action);
    const cue = cueItemFor(a, R.cues.list());
    const raw = !cue && kind !== 'note';
    const title = cue?.title ?? (kind === 'note' ? t('cue.actionNew') : '');
    return div(
      { class: 'rd-action' },
      div(
        { class: 'rd-action-h', title: a || title },
        span({ class: 'rd-ico' }, ctx.ui.iconEl(cue?.icon ?? KIND_ICON[kind] ?? 'actions', { size: 12 })),
        title ? span({ class: 'rd-action-kind' }, title) : null,
        a ? span({ class: cx('rd-action-subj', !raw && 'rd-tech') }, a) : null,
        isActionIncomplete(action) ? span({ class: 'rd-action-warn', role: 'img', 'aria-label': t('cue.incomplete'), title: t('cue.incomplete') }, ctx.ui.iconEl('warning', { size: 11 })) : null,
        span({ class: 'rd-grow' }),
        ctx.ui.IconBtn({ class: 'rd-act', icon: 'arrowUp', disabled: i === 0, title: t('cue.up'), onClick: () => moveAction(i, -1) }),
        ctx.ui.IconBtn({ class: 'rd-act', icon: 'arrowDown', disabled: i === total - 1, title: t('cue.down'), onClick: () => moveAction(i, 1) }),
        ctx.ui.IconBtn({ class: 'rd-act del', icon: 'close', title: t('cue.removeAction'), onClick: () => removeAction(i) }),
      ),
      div({ class: 'rd-action-b' }, actionBody(action, i)),
    );
  };

  // ── the graphic picker: a menu of the graphics the OGraf backend lists (used by graphicBody's Change) ──
  const pickGraphic = async (anchor, currentId, kb, onPick) => {
    let list;
    try {
      list = await R.request('ograf.graphics');
    } catch {
      return ctx.toast?.(t('cue.ografDown'), 'error');
    }
    openMenu(
      anchor,
      list.map((g) => ({ icon: 'grid', label: g.name ?? g.id, active: g.id === currentId, onClick: async () => onPick(await ensureGfx(g.id)) })),
      { fromKeyboard: kb },
    );
  };

  // ── the body: re-render on structural changes, sync values otherwise ──
  const body = div({ class: 'rd-scroll' });
  // With no cue selected, the key must still track whether data arrived (a stale "create a rundown"
  // hint would otherwise survive the watches' late delivery — the order is timing-dependent).
  // An address change is structural (it swaps the editor), and so is a graphic change (its fields' schemas).
  const structural = (c) =>
    !c
      ? ['empty', selId.val ?? '', activeId.val ?? '', record.val ? '1' : '0'].join(':')
      : [
          selId.val,
          c.enabled === false ? 'off' : 'on',
          c.continue ?? 'manual',
          (c.actions ?? []).map((action) => `${addressOfAction(action)}#${GRAPHIC_RE.test(addressOfAction(action)) ? String(action.value ?? '') : ''}${isActionIncomplete(action) ? '!' : ''}`).join('|'),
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

    const actions = c.actions ?? [];
    const kinds = actionKinds();
    body.replaceChildren(
      div(
        { class: 'rd-sec' },
        div({ class: 'rd-row' }, span({ class: 'rd-ico' }, ctx.ui.iconEl(iconOf(c, R.cues.list()), { size: 12 })), titleIn),
        div({ class: 'rd-row' }, label({ class: 'rd-label', for: contId }, b(t('cue.after'))), contSel, waitRow),
      ),
      div(
        { class: 'rd-sec' },
        div(
          { class: 'rd-sec-h' },
          t('cue.actions'),
          span({ class: 'rd-count' }, String(actions.length)),
          span({ class: 'rd-grow' }),
          button({ class: 'sf-mini sc-btn sc-btn-xs', title: t('cue.addTitle'), onclick: (e) => addMenu(e.currentTarget, e.detail === 0) }, ctx.ui.iconEl('plus', { size: 10 }), ` ${t('cue.add')}`),
        ),
        actions.length
          ? actions.map((action, i) => Action(action, i, actions.length))
          : div(
              { class: 'rd-empty' },
              t('cue.emptyActions'),
              div(
                { class: 'rd-add-grid' },
                kinds.map((k) => button({ class: 'rd-add-opt sc-btn sc-btn-sm', title: k.label, onclick: () => addAction(k.make(), k.label) }, span({ class: 'rd-ico' }, ctx.ui.iconEl(k.icon, { size: 12 })), k.label)),
              ),
            ),
      ),
    );
    if (pendingFocus >= 0) {
      body.querySelectorAll('.rd-action')[pendingFocus]?.querySelector('.rd-action-b input:not([type=radio]), .rd-action-b button')?.focus();
      pendingFocus = -1;
    }
  }

  /** GO this cue: a write of the parameter rundown.cue (a write is a take: the engine fires it now). */
  const fireSelected = () => {
    const c = now();
    if (!c) return;
    if (engineDown.val) return ctx.toast?.(t('rundown.backendDown'), 'error');
    ctx.kv.put('rundown.cue', c.id).catch((err) => ctx.toast?.(ctx.t('error', { error: err.message }), 'error'));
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
  van.add(el, div({ class: 'rd-panel' }, status, div({ class: 'rd-alert', role: 'status', hidden: () => !engineDown.val }, ctx.ui.iconEl('warning', { size: 12 }), t('rundown.backendDown')), body));
  const enabledBtn = ctx.header.addToggle({ icon: '◉', label: t('cue.enabled'), title: t('cue.enabledTitle'), value: false, disabled: true, onChange: (v) => now() && patchCue({ enabled: v }) });
  const fireBtn = ctx.header.addButton({ icon: '▶', label: t('cue.fire'), title: t('cue.fireTitle'), disabled: true, onClick: fireSelected });
  const offEngine = R.onEngine((up) => {
    if (disposed) return;
    engineDown.val = !up;
    syncHeaderState();
  });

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
    offEngine();
    flushNow();
    flush.cancel();
    offCues();
    offSchemas();
    offSel();
    offList?.();
  };
}
