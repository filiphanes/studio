/**
 * The Inspector's editor of a rundown cue (`"contributes": { "shell.inspector": … }`, kind `rundown.cue`): the cue
 * selected in the Rundown panel of the same layout. Mounted by the shell's Inspector as a view of this extension.
 *
 * The cue's own fields are the form of its declared schema (the manifest's `rundown/list/*\/cues/*`, the same recordForm
 * the Inspector's value editor builds): a new field in the manifest shows up here without code.
 * Only `order` stays out (the Rundown panel's drag sets it); `enabled` is a checkbox, `continue` a
 * segmented toggle (Wait for GO | Continue, also in the Rundown row's menu) and the wait shows below it while the
 * cue continues automatically (`x-ui.visibleWhen`). Two fields are
 * widgets this editor supplies (`x-ui.widget`): `cueDuration` (empty falls back to the media file's length) and
 * `cueAction`, one action of the form's generic list (its grip, remove and Add are the list's; the Add opens the
 * menu of cue items; `x-ui.expanded` shows every action's form in its row).
 *
 * The cue is a flat list of actions, each an address and a value (address.js): a plain key writes that
 * parameter, `<ext>/@command/<id>` runs a command, any other key publishes. Each action is a row of the actions list:
 * its field, with the address in the tooltip. A line divides the items of a cue that has several (a song and a
 * graphic); an item that goes to a channel shows which below its first field, one with more to choose
 * (a desk's strip, a layer) above it. Adding one is one click from the list's Add, a
 * menu of cue items the extensions register (Song, Verse, Graphic, Light…, plus Address); an item may insert
 * several actions (a song is lyrics.song + lyrics.index). Each action is edited in place with the form its
 * schema declares; an extension whose schema depends on the action's value (`x-ui.remote`, such as an OGraf
 * graphic and its data fields) answers `<ext>/@schema`, so the panel never names that extension's fields. An item
 * shows only what the cue sets; Add field, below its last action, lists what else its extension lets a cue set there (a
 * graphic's data fields, its layer and place; a clip's loop and volume), and the rest stays as it is. The
 * Address editor covers everything else and autocompletes the registered items, the declared parameters, the
 * commands and the keys this rundown already writes.
 * A value that can be held (docs/MESH.md "Held values": a fader, a switch) has a switch of its own for what happens when the cue
 * is over: it stays, or it goes back. The cue's two fades show with the first one that goes back. While the cue holds them, a
 * fader above the form says how strongly (`playback/rundown/<list>.<cue>/level`).
 * Duration is typed as 10h11m12, 1:30 or seconds; left empty, the cue lasts as long as its media file (an action
 * its contributor marks `duration: "media"`), which the field shows as its placeholder.
 * Incomplete actions (an action its contributor marks `required` with no value yet) carry a ⚠ in both views: here on
 * the field's label.
 * A text field whose schema names a search endpoint (`x-ui.suggest`) autocompletes from its owner.
 * Value edits go through the fetch-modify-merge queue in common.js (only the cue's key, only the fields that changed);
 * nothing here fires except GO-this-cue, which writes the parameter rundown/cue.
 *
 * The body re-renders only when the cue's *structure* changes (selection, the actions' addresses, the values a
 * dynamic schema depends on); value changes flow through explicit set() calls (the OGraf Inspector pattern) so typing
 * never fights a re-render. Every field edit — the cue's own and an action value's — is one path into the cue,
 * merged by one debounced queue. Label + control rows keep the setup dense; narrow panes stack them.
 */
import { commandIdOf, commandKey, matchKey } from '@studio/keyexpr';
import { liveControls } from '@studio/live-controls';
import { openMenu } from '@studio/ui-kit';
import { createFilePicker, fieldKind, formatDuration, formatLength, formatRunningTime, recordChoices, recordForm, shortFieldLabel, suggestFrom } from '@studio/schema-form';
import { applyAtPath, deref, emptyValue, isReadOnly, pathKey, pathStarts } from '@studio/schema-registry';
import { commandSchemaFor, busSchemaFor, onSchemasChange, schemaFor, schemaList, schemaT } from '@studio/schemas';
import { autocomplete } from '@studio/ui-kit';
import { extensionCommands } from '@studio/extensions';
import { mediaElapsed, mediaEnded, mediaKindOfFile } from '@studio/media-channel';
import { knownDuration, probeDuration } from '@studio/media-play';
import { MIN_TRIM, TIMELINE_CSS, createTimeline, round1 } from '@studio/media-timeline';
import { holdOf as howHeld, playbackKey } from '@studio/playback';
import { isUnchosen, normalizeAction } from './address.js';
import { groupOf, holdOf, isGroup, subcuesOf } from './groups.js';
import { addressOfAction, clipLength, clipOf, cueItemFor, cueSelection, hintFor, isActionIncomplete, isValueMissing, keysOfTarget, KIND_ICON, kindOfAction, mediaOfCue, moveTarget, newActions, opOf, ownDuration, parseDuration, rundown, takesTransition, targetsOfAction, titleOfAddress, withClip } from './common.js';

export function mount(el, ctx) {
  const { van, t } = ctx;
  const { div, input, label, b, button } = van.tags;
  const R = rundown(ctx);
  ctx.ui.injectCss('media-timeline', TIMELINE_CSS);
  const selection = cueSelection(ctx);

  const activeId = van.state(null);
  const record = van.state(null); // the active list with its cues (watch.js)
  const selId = van.state(selection.get().cueId ?? null);
  const engineDown = van.state(!ctx.backend.online);
  const status = div({ class: 'visually-hidden', role: 'status' });
  let formKey = '';
  let syncFns = [];
  let lists = [];
  let disposed = false;
  // Schema an extension supplies for a dynamic action (`x-ui.remote`), keyed by the action and the cue
  // snapshot it was resolved against. Several dynamic actions can be open at once.
  const remoteSchemas = new Map();
  const remoteLoading = new Set();
  let pendingFocus = -1; // index of an action whose address was picked: focus its first field once the echo renders it

  const now = () => record.val?.items?.find((x) => x.id === selId.val) ?? null;

  // ── mutations: every edit is a read-modify-write of the cue's key through the queue (common.js) ──
  const mutateCue = (fn) => R.cue.edit(activeId.val, selId.val, (x) => (fn(x) === false ? null : x));
  // The actions are items of the form's generic list; each row's widget registers how to edit its action, so an
  // edit goes through the form (its value stays in step for a reorder or removal right after) and then the queue.
  let actionEditors = new Map(); // index → (fn: action → action)
  const editAction = (i, fn) => actionEditors.get(i)?.(fn);
  const patchAction = (i, patch) => editAction(i, (action) => ({ ...action, ...patch }));
  /** One address field: the grammar decides what the action does (address.js). */
  const setAddress = (i, value) => {
    const key = String(value ?? '').trim();
    editAction(i, ({ address, ...action }) => ({ ...action, key, op: opOf(key) }));
  };
  // Fields are edited live: one debounced, path-based merge per cue, like the OGraf Inspector. A path starts at
  // the cue (['title'], ['actions', 2, 'value', 'text']). Each entry remembers its list and cue, so a quick
  // selection change cannot apply the edit to the cue that happens to sit at the same place.
  const pendingEdits = new Map(); // "listId\0cueId" → { listId, cueId, edits: Map(pathKey → { segments, value }) }
  const flushNow = () => {
    for (const [key, entry] of [...pendingEdits]) {
      pendingEdits.delete(key);
      R.cue.edit(entry.listId, entry.cueId, (cue) => {
        for (const { segments, value } of entry.edits.values()) {
          // An edit inside one action is dropped when that action is gone; the whole list (an add, a move) always applies.
          if (segments[0] === 'actions' && segments.length > 1 && !cue.actions?.[segments[1]]) continue;
          cue = applyAtPath(cue, segments, value);
        }
        return cue;
      });
    }
  };
  const flush = ctx.ui.debounce(flushNow, 250);
  const queueEdit = (segments, value) => {
    const key = `${activeId.val}\u0000${selId.val}`;
    let entry = pendingEdits.get(key);
    if (!entry) pendingEdits.set(key, (entry = { listId: activeId.val, cueId: selId.val, edits: new Map() }));
    // The newest edit applies last; an edit of a whole branch (a reorder of the actions) already holds the older
    // edits inside it, which would otherwise land on the wrong index.
    for (const [k, edit] of entry.edits) if (pathStarts(edit.segments, segments)) entry.edits.delete(k);
    entry.edits.set(pathKey(segments), { segments, value });
    flush();
  };
  const queueAction = (i, segments, value) => editAction(i, (action) => applyAtPath(action, ['value', ...segments], value));
  const ownActions = (actions) =>
    (actions ?? []).map((a) => {
      const n = normalizeAction(a);
      return { ...n, address: n.key ?? '' };
    });
  /** The schema for an action's value: the parameter's (KV), the command's input, or the payload's (bus). */
  const schemaOfAction = (action) => {
    const kind = kindOfAction(action);
    // With a target still to choose, the pattern its item covers has the same schema (audio/*/*/fader).
    const address = addressOfAction(action);
    const a = isUnchosen(address) ? (cueItemFor(address, R.cues.list())?.match ?? address) : address;
    if (kind === 'param') return schemaFor(a);
    if (kind === 'command') return commandSchemaFor(commandIdOf(a));
    if (kind === 'bus') return busSchemaFor(a);
    return null;
  };

  /**
   * The cue's declared schema (`rundown/list/*\/cues/*`), as a self-contained root (its `$defs` travel along) so
   * recordForm resolves `$ref`s.
   */
  const cueRoots = new WeakMap(); // entry root → cue root (stable per manifest, so the form's validator memo holds)
  const cueSchema = () => {
    const hit = schemaFor(`rundown/list/${activeId.val}/cues/${selId.val}`);
    const root = hit?.root; // the entry's root carries the resolved $defs (with their derived catalog keys)
    if (!root) return null;
    if (!cueRoots.has(root)) cueRoots.set(root, { ...deref(hit.schema, root), $defs: root.$defs });
    return { root: cueRoots.get(root), extId: hit.extId };
  };
  // The id is internal (the cue is the one selected in the Rundown) and so is its place (the Rundown's drag).
  const ELSEWHERE = new Set(['id', 'order', 'parent']);
  const OF_GROUP = new Set(['group', 'loop', 'hold']);
  const NOT_OF_GROUP = new Set(['duration', 'actions']); // what its subcues do is theirs
  const GOES_ON = new Set(['continue', 'postWait']);
  const WAY_IN = new Set(['transition', 'transitionDuration']);
  const FADES = new Set(['fadeIn', 'fadeOut']); // of the values that go back when the cue is over
  const isHeld = (action) => action?.op === 'hold';
  /** Whether what a cue shows (a group: one of its cues, or none yet) can come in with a transition. */
  const comesIn = (c) => {
    const cues = isGroup(c) ? subcuesOf(record.val?.items ?? [], c) : [c];
    return !cues.length || cues.some((x) => (x.actions ?? []).some((action) => takesTransition(action, R.cues.list())));
  };
  const inPlaylist = (c) => groupOf(record.val?.items ?? [], c)?.group === 'playlist';
  /** The fields that say nothing about this cue: a group's own on another cue, how it goes on where its group decides. */
  const isIdle = (c, key) => (isGroup(c) ? NOT_OF_GROUP : OF_GROUP).has(key) || (GOES_ON.has(key) && (c.group === 'step' || inPlaylist(c))) || (WAY_IN.has(key) && !comesIn(c)) || (FADES.has(key) && !(c.actions ?? []).some(isHeld));

  // ── action types: every extension registers its cue items in KV; Address is always last ──
  const actionKinds = () => [
    ...R.cues.list().map((item) => ({ kind: 'declared', icon: item.icon, label: item.title, make: () => newActions(item, now()?.actions, R.cues.list()) })),
    { kind: 'address', icon: KIND_ICON.bus, label: t('cue.address'), make: () => [{ op: 'put', key: '', value: null }] },
  ];
  /** The list's Add: the cue items menu (an item may insert several actions — a song is lyrics.song + lyrics.index). */
  const addMenu = (anchor, insert, kb) => {
    const kinds = actionKinds();
    const address = kinds.find((k) => k.kind === 'address');
    const declared = kinds.filter((k) => k.kind !== 'address');
    const item = (k) => ({
      icon: k.icon,
      label: k.label,
      onClick: () => {
        insert(k.make());
        status.textContent = t('cue.actionAdded', { what: k.label });
      },
    });
    openMenu(anchor, [...declared.map(item), ...(declared.length ? ['-'] : []), item(address)], { fromKeyboard: kb });
  };
  /** Whether row i begins another cue item than the row before: a song after a graphic, or a second graphic. */
  const beginsItem = (i, actions) => {
    const [before, here] = [actions[i - 1], actions[i]].map((action) => cueItemFor(addressOfAction(action), R.cues.list()));
    if (before?.id !== here?.id) return true;
    if (!here) return false;
    const first = here.hints.find((h) => matchKey(h.pattern, here.address))?.pattern ?? here.address; // e.g. ograf/*/*/graphic
    return matchKey(first, addressOfAction(actions[i]));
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

  /** Folder menu for a file field: the schema owner's `media` folder, plus upload. */
  const fileMenu = (ext) =>
    createFilePicker(ctx.files.in(ext), {
      uploadLabel: t('cue.upload'),
      groupLabel: t('cue.media'),
      onError: (err) => ctx.toast?.(ctx.t('error', { error: err.message }), 'error'),
    });

  // ── dynamic schemas: an extension answers `<ext>/schema { address, actions }` for `x-ui.remote` actions ──
  const actionsKey = (actions = []) => JSON.stringify(actions.map((action) => [addressOfAction(action), action?.value ?? null]));
  const schemaCacheKey = (action, actions) => `${addressOfAction(action)}\u0000${actionsKey(actions)}`;
  const remoteSchemaFor = (action, actions) => remoteSchemas.get(schemaCacheKey(action, actions)) ?? null;
  /** An owner's schema with the declared title when it answers only the limits (a desk's fader). */
  const titled = (schema, { title, titleKey }) => (schema.title || schema.titleKey ? schema : { ...(title && { title }), ...(titleKey && { titleKey }), ...schema });
  const wantRemoteSchema = (action, hit) => {
    const c = now();
    const key = schemaCacheKey(action, c?.actions);
    if (!hit?.extId || remoteSchemas.has(key) || remoteLoading.has(key)) return;
    remoteLoading.add(key);
    R.request(`${hit.extId}/@schema`, { address: addressOfAction(action), actions: ownActions(c?.actions) })
      .then((res) => remoteSchemas.set(key, res?.schema ? { ...res, schema: titled(res.schema, hit.schema), extId: res.extId ?? hit.extId } : { failed: true }), () => remoteSchemas.set(key, { failed: true }))
      .finally(() => {
        remoteLoading.delete(key);
        if (disposed) return;
        formKey = '';
        onRecord();
      });
  };
  /** The action values a loaded dynamic schema depends on; a change re-renders and refetches it. */
  const remoteContext = (c) => {
    const deps = new Set();
    for (const hit of remoteSchemas.values()) for (const dep of hit.dependsOn ?? []) deps.add(dep);
    if (!deps.size) return '';
    return [...deps]
      .sort()
      .map((dep) => {
        const action = (c?.actions ?? []).find((x) => addressOfAction(x) === dep);
        return `${dep}=${JSON.stringify(action?.value ?? null)}`;
      })
      .join('|');
  };

  // ── autocomplete sources for the Address field ──
  // The declared commands of online backends, and the parameters this rundown already writes.
  const usedKeys = new Set();
  const collectKeys = (rec) => {
    for (const c of rec?.items ?? []) for (const action of c?.actions ?? []) if (kindOfAction(action) === 'param') usedKeys.add(addressOfAction(action));
  };
  /**
   * Options for the Address field: registered cue items, declared parameters (`<ext>/*\/…` once for each of the
   * extension's channels), commands, keys in use. Each has its name and its address, or the address alone.
   */
  const fieldOptions = () => {
    const seen = new Set();
    const out = [];
    const items = R.cues.list();
    const add = (value, icon, label = titleOfAddress(value, items)) => {
      if (seen.has(value)) return;
      seen.add(value);
      out.push({ value, icon, label: label ?? value, title: value, hint: label ? value : '' });
    };
    // An item's name is its first write's; the others (a song's verse) have their own.
    for (const item of items) item.actions.forEach((action, i) => add(action.key, item.icon, i ? undefined : item.title));
    for (const e of schemaList()) {
      if (e.kind !== 'kv' || isReadOnly(e.schema) || !e.pattern.startsWith(`${e.extId}/`)) continue;
      const channels = e.pattern.split('/')[1] === '*' ? ctx.kv.entries(`channel/${e.extId}/*`).map(({ key }) => key.split('/')[2]) : [null];
      for (const id of channels) {
        const key = id ? e.pattern.replace('*', id) : e.pattern;
        if (!key.includes('*')) add(key, KIND_ICON.param);
      }
    }
    for (const { id } of extensionCommands().sort((a, b) => a.id.localeCompare(b.id))) add(commandKey(id), KIND_ICON.command);
    for (const key of usedKeys) add(key, KIND_ICON.param);
    return out;
  };

  // ── schema-driven value editors: the extension declares each parameter ──
  // A field that names a search endpoint (`x-ui.suggest`, e.g. a song) autocompletes from its owner.
  const suggest = suggestFrom(R.request, { kv: ctx.kv, labels: { none: t('common.noMatches'), down: t('common.backendDown') } });

  /** A dynamic schema may say which fields its new value has (a graphic's): the cue keeps what it sets of those, and drops the rest. */
  const applyRemoteActions = async (action, i, hit, value) => {
    if (!hit.actionsPrefix) return;
    const c = now();
    if (!c) return;
    flushNow(); // pending fields belong to the actions this replacement is about to remove
    flush.cancel();
    const actions = (c.actions ?? []).map((x, j) => (j === i ? { ...x, value } : x));
    try {
      const next = await R.request(`${hit.extId}/@schema`, { address: addressOfAction(action), actions: ownActions(actions) });
      if (!next?.actionsPrefix || !Array.isArray(next.fields)) return;
      const has = new Map(next.fields.map((field) => [field.address, field.value]));
      const fits = (y) => has.has(addressOfAction(y)) && (has.get(addressOfAction(y)) == null || typeof has.get(addressOfAction(y)) === typeof y.value);
      mutateCue((x) => {
        const kept = x.actions.filter((y) => !addressOfAction(y).startsWith(next.actionsPrefix) || fits(y));
        if (kept.length === x.actions.length) return false;
        x.actions = kept;
      });
    } catch {
      /* the extension may be down; the value itself still changes */
    }
  };

  const schemaValueBody = (action, i, hit) => {
    const ed = recordForm(hit.schema, action?.value, {
      root: hit.root,
      name: addressOfAction(action).split('/').pop(),
      onChange: (segments, value) => {
        queueAction(i, segments, value);
        if (!segments.length) applyRemoteActions(action, i, hit, value);
      },
      idPrefix: `rd-${ctx.instanceId}-${i}-sch`,
      t: schemaT(hit.extId),
      suggest: (endpoint, q) => suggest(endpoint, q, { address: addressOfAction(action), value: now()?.actions?.[i]?.value }), // a video channel's field offers videos, a scene's those of the chosen desk
      filePicker: fileMenu(hit.extId),
      browseTitle: t('cue.pickFile'),
      placeholder: hit.extId && fieldKind(deref(hit.schema, hit.root)) === 'file' ? `/files/${hit.extId}/media/…` : '',
    });
    syncFns.push(() => ed.set(now()?.actions?.[i]?.value));
    return ed.el;
  };

  // ── a clip's own trim and speed (`clip` of its cue item): a timeline and its fields in the row of the file ──
  /** The clip an action puts on; none for a picture. */
  const clipAt = (i, actions = now()?.actions) => {
    const file = actions?.[i]?.value;
    return ['video', 'audio'].includes(typeof file === 'string' ? mediaKindOfFile(file) : null) ? clipOf(actions[i], actions, R.cues.list()) : null;
  };
  /** Whether an action is part of a clip, so the file's row shows it. */
  const inClip = (i, actions = now()?.actions) => (actions ?? []).some((_, j) => clipAt(j, actions)?.of.includes(i));
  let runs = []; // rundown/running
  let clipFlushes = []; // writes what is typed in a clip's fields, before the cue is another one
  let clocks = []; // draws the playheads
  let frame = 0;
  const tick = () => {
    frame = 0;
    if (!disposed && el.getClientRects().length && clocks.map((draw) => draw()).some(Boolean)) frame = requestAnimationFrame(tick);
  };
  const runClocks = () => void (frame ||= requestAnimationFrame(tick));
  const clipRows = (i) => {
    const first = clipAt(i);
    if (!first) return [];
    const id = `rd-${ctx.instanceId}-${i}-clip`;
    let clip = first; // with what was just set, before its echo
    let seeked = null; // { value, at }
    const url = () => String(now()?.actions?.[i]?.value ?? '');
    const span = () => knownDuration(url()) || 0;
    /** The clip's clock while this cue has it on air. */
    const clock = () => {
      const run = runs.find((x) => x.list === activeId.val && x.cue === selId.val)?.clock;
      return run?.file === url() ? run : null;
    };
    const trim = () => {
      const length = span();
      const end = clip.end > clip.start && clip.end < length ? clip.end : length;
      return { start: Math.min(clip.start, Math.max(0, end - MIN_TRIM)), end };
    };
    const set = (patch) => {
      clip = { ...clip, ...patch };
      flushNow(); // pending fields still carry the old indexes
      flush.cancel();
      const length = span();
      mutateCue((x) => {
        const items = R.cues.list();
        // A cue of a playlist keeps the length of its clip as its duration, which follows as long as it is that.
        const follows = ownDuration(x) && Math.abs(ownDuration(x) - clipLength(x, length, items)) < 0.01;
        x.actions = withClip(x.actions, i, patch, items);
        if (follows) x.duration = Math.round(clipLength(x, length, items) * 1000) / 1000;
      });
      update();
    };
    const elapsed = (at) => {
      if (seeked && performance.now() - seeked.at > 2000) seeked = null;
      return seeked?.value ?? mediaElapsed(at, ctx.bus.now(), span());
    };
    const time = div({ class: 'rd-clip-time' });
    const play = ctx.ui.IconBtn({ size: 'xs', icon: 'pause', title: t('cue.pause'), onclick: () => ctx.commands.run('rundown.playPause', { cue: selId.val, paused: !clock()?.paused }) });
    const rail = createTimeline({
      t: (word) => t(`clip.${word}`),
      id,
      getSpan: span,
      getTrim: () => rail.trimDrag ?? trim(),
      getPlayhead: () => (clock() ? elapsed(clock()) : trim().start),
      onSeek: (seconds) => {
        if (!clock() || !clip.keys.position) return draw();
        const { start, end } = trim();
        const value = round1(Math.min(end, Math.max(start, seconds)));
        seeked = { value, at: performance.now() };
        ctx.kv.write(clip.keys.position, value, { latest: true, message: (err) => t('error', { error: err.message }) });
        draw();
      },
      onTrim: (start, end, length) => set({ start: start < 0.05 ? 0 : round1(start), end: length - end < 0.05 ? 0 : round1(end) }),
      onUpdate: () => draw(),
    });
    let glyph = '';
    /** → whether it goes on moving. */
    function draw() {
      const at = clock();
      const { start, end } = rail.trimDrag ?? trim();
      const shown = at ? (rail.seekValue ?? elapsed(at)) : start;
      rail.update({ span: span(), start, end, shown });
      const length = formatLength((end - start) / clip.speed) || '—';
      time.textContent = at ? `${formatRunningTime(shown)} / ${formatLength(span())}` : length;
      play.hidden = !at || mediaEnded(at, ctx.bus.now(), span());
      const next = at?.paused ? 'play' : 'pause';
      if (next !== glyph) {
        glyph = next;
        play.querySelector('.sc-btn-ico').replaceChildren(ctx.ui.iconEl(next, { size: 10 }));
        play.title = t(at?.paused ? 'cue.resume' : 'cue.pause');
        play.setAttribute('aria-label', play.title);
      }
      return !!at && !at.paused && !mediaEnded(at, ctx.bus.now(), span());
    }
    const fields = ['start', 'end', 'speed'].flatMap((name) => {
      const hit = schemaFor(clip.keys[name]);
      if (!hit) return [];
      const form = recordForm(hit.schema, clip[name], {
        root: hit.root,
        name: clip.keys[name].split('/').pop(),
        idPrefix: `${id}-${name}-field`,
        t: schemaT(hit.extId),
        onChange: (_segments, value) => {
          typed.set(name, Number.isFinite(value) ? value : name === 'speed' ? 1 : 0);
          clip = { ...clip, ...Object.fromEntries(typed) };
          draw();
          commit();
        },
      });
      return [{ name, form }];
    });
    const typed = new Map(); // what is being typed or dragged in the fields
    const flushTyped = () => {
      if (!typed.size) return;
      const patch = Object.fromEntries(typed);
      typed.clear();
      set(patch);
    };
    const commit = ctx.ui.debounce(flushTyped, 250);
    clipFlushes.push(flushTyped);
    function update() {
      for (const { name, form } of fields) form.set(clip[name]);
      draw();
      runClocks();
    }
    syncFns.push(() => {
      if (!typed.size) clip = clipAt(i) ?? clip;
      if (span() === 0) probeDuration(url()).then(() => time.isConnected && draw());
      update();
    });
    clocks.push(draw);
    if (!span()) probeDuration(url()).then(() => time.isConnected && draw());
    draw();
    runClocks();
    return [div({ class: 'rd-clip' }, div({ class: 'rd-clip-h' }, play, time), rail.el), ...fields.map(({ form }) => form.el)];
  };

  /** Send the item's actions to another target: their addresses change together. */
  const chooseTarget = (found, target, value) => {
    flushNow(); // pending fields still carry the old addresses
    flush.cancel();
    mutateCue((x) => void (x.actions = moveTarget(x.actions ?? [], found, target, value, R.cues.list())));
  };
  /** The channel, also when there is only one: a choice of the extension's channels, a missing one marked ⚠. */
  const channelField = (found, target, id) => {
    const { channels } = found.item;
    const options = channels.some((c) => c.id === target.value) ? channels : [{ id: target.value, name: `⚠ ${target.value}` }, ...channels];
    const schema = { type: 'string', title: found.item.targetTitle('channel'), enum: options.map((c) => c.id), gddOptions: { labels: Object.fromEntries(options.map((c) => [c.id, c.name])) } };
    return recordForm(schema, target.value, { t, idPrefix: id, onChange: (_segments, value) => chooseTarget(found, target, value) });
  };
  /** Any other target its item declares: picked among the keys that exist, or typed (a desk may be off while preparing). */
  const targetField = (found, target, id) => {
    const { item, targets } = found;
    const declared = item.targets[target.name] ?? {};
    const pattern = declared.pattern ?? '^[^/\\s{}*$?#]+$';
    const others = targets.filter((x) => x.name !== target.name && x.value != null);
    const nameOf = (value) => item.targetName(target.name, value, targets);
    const options = async (q) => {
      const keys = keysOfTarget(item, declared.suggest ?? declared.names ?? '', others);
      const found = keys ? (await recordChoices(ctx.kv, keys, q, { nameOf })).filter((it) => new RegExp(pattern).test(it.value)) : [];
      const kind = (it) => pattern.indexOf(it.value.split('/')[0]); // channels before buses: the pattern's own order
      return found.length || !q ? found.sort((a, b) => kind(a) - kind(b)) : [{ label: t('common.noMatches'), disabled: true }];
    };
    const schema = { type: 'string', title: item.targetTitle(target.name), pattern, 'x-ui': { pick: target.name } };
    return recordForm(schema, target.value, {
      t,
      idPrefix: id,
      suggest: (_endpoint, q) => options(q),
      labelOf: (value) => (value && nameOf(value) ? `${nameOf(value)} · ${value}` : null),
      onChange: (_segments, value) => chooseTarget(found, target, value),
    });
  };
  /** The targets of the cue item that begins with this action: once for all its actions, which move together. */
  const targetRows = (action, i) => {
    const items = R.cues.list();
    const found = targetsOfAction(action, items);
    const same = (x) => x?.base === found?.base && x?.item.id === found?.item.id;
    if (!found || (now()?.actions ?? []).findIndex((x, j) => same(targetsOfAction(x, items)) && !inClip(j)) !== i) return [];
    return found.targets.map((target) => {
      const field = (target.name === 'channel' ? channelField : targetField)(found, target, `rd-${ctx.instanceId}-${i}-${target.name}`).el;
      return div({ class: `rd-target${target.value == null ? ' missing' : ''}` }, field);
    });
  };
  // ── Add field: what else a cue may set of the thing its item is about ──
  /** What the item's actions share up to their last chunk (`ograf/main/cue`, `media/program`, `lyrics`), or null. */
  const placeOf = (action) => {
    const items = R.cues.list();
    const address = addressOfAction(action);
    const item = cueItemFor(address, items);
    if (!item || isUnchosen(address) || kindOfAction(action) !== 'param') return null;
    const depth = item.template[0].key.split('/').length - 1;
    const base = targetsOfAction(action, items)?.base ?? address.split('/').slice(0, depth).join('/');
    return depth > 0 ? { item, base } : null;
  };
  const samePlace = (a, b) => !!a && !!b && a.base === b.base && a.item.id === b.item.id;
  /** The parameters its extension declares for this place, less what the cue sets already and what other items are for. */
  const declaredFields = ({ item, base }) => {
    const clips = (now()?.actions ?? []).flatMap((_, i) => Object.values(clipAt(i)?.keys ?? {})); // the timeline has these
    const depth = base.split('/').length;
    const out = [];
    for (const e of schemaList()) {
      const chunks = e.pattern.split('/');
      if (e.kind !== 'kv' || e.extId !== item.extension || chunks.length !== depth + 1 || chunks.at(-1).includes('*') || isReadOnly(e.schema)) continue;
      const address = `${base}/${chunks.at(-1)}`;
      if (!clips.includes(address) && matchKey(e.pattern, address) && cueItemFor(address, R.cues.list())?.id === item.id) out.push({ address });
    }
    return out;
  };
  /** The value a field starts with: the owner's, the declared default, what it is now, or an empty one. */
  const startValue = async ({ address, value }) => {
    if (value !== undefined) return structuredClone(value);
    const hit = schemaFor(address);
    const schema = hit && deref(hit.schema, hit.root);
    if (schema && Object.hasOwn(schema, 'default')) return structuredClone(schema.default);
    return (await ctx.kv.fetch(address).catch(() => undefined)) ?? (hit ? emptyValue(hit.schema, hit.root) : '');
  };
  const addField = async (place, field) => {
    const value = await startValue(field);
    flushNow();
    flush.cancel();
    const mine = (x) => samePlace(placeOf(x), place);
    const last = place.item.template.length > 1 ? keysOfTarget(place.item, place.item.template.at(-1).key) : null;
    mutateCue((x) => {
      const actions = x.actions ?? [];
      let at = actions.findLastIndex(mine);
      if (at < 0 || actions.some((y) => addressOfAction(y) === field.address)) return false;
      if (!last || !matchKey(last, addressOfAction(actions[at]))) at += 1; // the item's last step (play) stays last
      actions.splice(at, 0, { op: 'set', key: field.address, value });
      x.actions = actions;
      pendingFocus = at;
    });
    status.textContent = t('cue.actionAdded', { what: field.label });
  };
  /** The menu: the fields the owner names for the item's value (a graphic's own), then the declared parameters. */
  const fieldMenu = async (anchor, place, kb) => {
    const actions = now()?.actions ?? [];
    const first = actions.find((x) => samePlace(placeOf(x), place) && schemaOfAction(x)?.schema?.['x-ui']?.remote === true);
    const ext = place.item.extension;
    const reply = first ? await R.request(`${ext}/@schema`, { address: addressOfAction(first), actions: ownActions(actions) }).catch(() => null) : null;
    if (disposed || !anchor.isConnected) return;
    const named = Array.isArray(reply?.fields) ? reply.fields : [];
    const taken = new Set(actions.map(addressOfAction));
    const entry = (field) => {
      const hit = field.schema ? { schema: field.schema, root: field.schema } : schemaFor(field.address);
      const label = shortFieldLabel(hit ? deref(hit.schema, hit.root) : {}, field.address.split('/').pop(), schemaT(ext));
      return { label, title: field.address, onClick: () => addField(place, { ...field, label }) };
    };
    const own = named.filter((f) => f.schema && !taken.has(f.address)).map(entry);
    const seen = new Set(named.filter((f) => f.schema).map((f) => f.address));
    const rest = new Map([...declaredFields(place), ...named.filter((f) => !f.schema)].filter((f) => !taken.has(f.address) && !seen.has(f.address)).map((f) => [f.address, f]));
    const others = [...rest.values()].map(entry);
    if (!own.length && !others.length) return openMenu(anchor, [{ label: t('cue.noFields'), disabled: true }], { fromKeyboard: kb });
    openMenu(anchor, [...own, ...(own.length && others.length ? ['-'] : []), ...others], { fromKeyboard: kb, search: own.length + others.length > 10 });
  };
  /** Add field, below the last action of an item that has more to set. */
  const fieldAdder = (action, i) => {
    const place = placeOf(action);
    const actions = now()?.actions ?? [];
    if (!place || actions.findLastIndex((x, j) => samePlace(placeOf(x), place) && !inClip(j)) !== i) return [];
    const more = declaredFields(place).some(({ address }) => !actions.some((x) => addressOfAction(x) === address));
    if (!more) return [];
    return [button({ type: 'button', class: 'rd-field-add sc-btn sc-btn-xs', title: t('cue.addFieldTitle'), onclick: (e) => fieldMenu(e.currentTarget, place, e.detail === 0) }, ctx.ui.iconEl('plus', { size: 10 }), ` ${t('cue.addField')}`)];
  };
  /** Whether the value stays when the cue is over, for one that can go back; and how it is worked out, where it is not a fixed one. */
  const holdRows = (action, i) => {
    const hit = kindOfAction(action) === 'param' ? schemaOfAction(action) : null;
    const schema = hit && deref(hit.schema, hit.root);
    const how = howHeld(schema);
    if (!isHeld(action) && !how) return [];
    const form = recordForm({ type: 'boolean', title: t('cue.held'), description: t('cue.held.description') }, isHeld(action), {
      t,
      idPrefix: `rd-${ctx.instanceId}-${i}-held`,
      onChange: (_segments, on) => editAction(i, ({ formula, ...rest }) => ({ ...rest, op: on ? 'hold' : 'set', ...(on && formula != null && { formula }) })),
    });
    syncFns.push(() => form.set(isHeld(now()?.actions?.[i])));
    const counts = isHeld(action) && (action.formula != null || (how && ['number', 'integer'].includes(schema.type)));
    return [div({ class: 'rd-hold' }, form.el, counts ? formulaRow(action, i, how?.mix) : null)];
  };
  /** What a held number is worked out from, in place of the value above; emptied, the value counts again. */
  const EXAMPLE = { fader: 'under - 12', switch: 'under + 1' };
  const formulaRow = (action, i, mix) => {
    const id = `rd-${ctx.instanceId}-${i}-formula`;
    const text = input({
      id,
      class: 'sc-input rd-formula',
      spellcheck: false,
      autocomplete: 'off',
      placeholder: EXAMPLE[mix] ?? 'under * 0.5',
      maxlength: 2000,
      value: action.formula ?? '',
      onchange: (e) => editAction(i, ({ formula, ...rest }) => ({ ...rest, ...(e.target.value.trim() && { formula: e.target.value.trim() }) })),
    });
    syncFns.push(() => {
      if (document.activeElement !== text) text.value = now()?.actions?.[i]?.formula ?? '';
    });
    return div({ class: 'sc-field' }, label({ class: 'sc-field-label', for: id, title: t('cue.formula.description') }, b(t('cue.formula'))), text);
  };
  /** Content (a graphic, a file) comes before where it goes, which has a default; a level or a switch after its strip or layer. */
  const CONTENT = new Set(['value', 'file', 'leaf']);
  /** An action's row: its value and where it goes, then Add field at the end of its item. */
  const actionRow = (action, i) => {
    const rows = targetRows(action, i);
    const items = R.cues.list();
    const targets = Object.values(cueItemFor(addressOfAction(action), items)?.targets ?? {});
    const first = targets.length > 0 && !(targets.every((x) => x?.default != null) && CONTENT.has(hintFor(addressOfAction(action), items)?.show));
    const value = isHeld(action) && action.formula != null ? [] : [actionBody(action, i)];
    return [...(first ? [...rows, ...value] : [...value, ...rows]), ...clipRows(i), ...holdRows(action, i), ...fieldAdder(action, i)];
  };

  /** The Address editor: one Address field, then the value (the parameter's form when it declares a schema). */
  const rawBody = (action, i) => {
    const addrId = `rd-${ctx.instanceId}-${i}-address`;
    const address = addressOfAction(action);
    const hit = schemaOfAction(action);
    const addrIn = input({
      id: addrId,
      class: 'sc-input',
      spellcheck: false,
      placeholder: t('cue.addressPh'),
      value: address,
      onchange: (e) => setAddress(i, e.target.value),
    });
    autocomplete(addrIn, fieldOptions, {
      limit: Infinity,
      onPick: (it) => {
        if (addressOfAction(now()?.actions?.[i]) !== it.value) pendingFocus = i; // a new address re-renders
        setAddress(i, it.value);
      },
    });
    const parts = [div({ class: 'sc-field' }, label({ class: 'sc-field-label', for: addrId }, b(t('cue.address'))), addrIn)];
    let valIn = null;
    if (hit) {
      parts.push(schemaValueBody(action, i, hit));
    } else {
      const valId = `rd-${ctx.instanceId}-${i}-value`;
      valIn = input({
        id: valId,
        class: 'sc-input',
        spellcheck: false,
        placeholder: t('cue.valueHint'),
        value: valueText(action.value),
        onchange: (e) => {
          const value = parseValue(e.target.value);
          patchAction(i, { value: value === undefined && kindOfAction(now()?.actions?.[i]) === 'param' ? null : value }); // an empty parameter write is null
        },
      });
      parts.push(div({ class: 'sc-field' }, label({ class: 'sc-field-label', for: valId }, b(t('cue.value'))), valIn));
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
    const hit = schemaOfAction(action);
    // A dynamic schema (`x-ui.remote`) is owned by the extension; the static entry is only the fallback
    // while it loads or when the extension has no schema for this address.
    if (hit?.schema?.['x-ui']?.remote === true && !isUnchosen(a)) {
      const remote = remoteSchemaFor(action, now()?.actions);
      if (remote && !remote.failed) return schemaValueBody(action, i, remote);
      if (!remote) wantRemoteSchema(action, hit);
      if (remote?.failed || hit.schema.type) return schemaValueBody(action, i, hit);
      return rawBody(action, i);
    }
    // A registered item's parameter with a schema: just its form (the address is in the card header).
    if (hit && cueItemFor(a, R.cues.list())) return schemaValueBody(action, i, hit);
    return rawBody(action, i); // anything else, or a fresh empty action
  };

  // ── the body: re-render on structural changes, sync values otherwise ──
  const body = div({ class: 'sc-scroll' });
  // An address change is structural (it swaps the editor), and so is a value a dynamic schema depends on.
  const structural = (c) =>
    !c
      ? 'empty'
      : [selId.val, c.group ?? '', groupOf(record.val.items, c)?.group ?? '', comesIn(c), (c.actions ?? []).map((action) => `${addressOfAction(action)}${isHeld(action) ? (action.formula != null ? ' formula' : ' held') : ''}`).join('|'), (c.actions ?? []).map((_, i) => (clipAt(i, c.actions) ? 'clip' : '')).join(), remoteContext(c)].join(':');

  function renderBody() {
    syncFns = [];
    clocks = [];
    clipFlushes = [];
    actionEditors = new Map();
    const c = now();
    if (!c) return body.replaceChildren();

    const cs = cueSchema();
    if (!cs) return body.replaceChildren(); // the manifest's schemas load with it: onSchemasChange renders again

    /**
     * Duration (the cueDuration widget): the cue's own, typed as 10h11m12, 1:30 or seconds; empty takes its media
     * file's length, shown as the placeholder. The generic duration bar cannot be emptied, which is the point here.
     */
    const cueDuration = ({ id }) => {
      const durIn = input({
        id,
        class: 'sc-input rd-dur-in',
        spellcheck: false,
        autocomplete: 'off',
        value: formatDuration(ownDuration(c)),
        onkeydown: (e) => {
          if (e.key === 'Enter') e.target.blur();
          else if (e.key === 'Escape') {
            e.target.value = formatDuration(ownDuration(now()));
            e.target.blur();
          }
        },
        onchange: (e) => {
          const text = e.target.value;
          const secs = parseDuration(text);
          if (Number.isNaN(secs) || secs < 0) {
            ctx.toast?.(t('cue.durationBad', { text: text.trim() }), 'warn');
            e.target.value = formatDuration(ownDuration(now()));
            return;
          }
          const rounded = Math.round(secs * 1000) / 1000;
          e.target.value = formatDuration(rounded);
          mutateCue((x) => {
            if (rounded > 0) {
              if (Number(x.duration) === rounded) return false;
              x.duration = rounded;
            } else if (Object.hasOwn(x, 'duration')) delete x.duration;
            else return false;
          });
        },
      });
      const sync = () => {
        const cc = now();
        if (document.activeElement !== durIn) durIn.value = formatDuration(ownDuration(cc));
        const url = mediaOfCue(cc, R.cues.list());
        const known = url ? knownDuration(url) : undefined;
        if (url && known === undefined) probeDuration(url).then(() => durIn.isConnected && sync());
        const hold = !url || mediaKindOfFile(url) === 'image' ? inPlaylist(cc) && holdOf(groupOf(record.val.items, cc)) : 0;
        durIn.placeholder = hold ? t('cue.durationHold', { time: formatLength(hold) }) : known ? t('cue.durationAuto', { time: formatLength(clipLength(cc, known, R.cues.list())) }) : t('cue.durationPlaceholder');
      };
      sync();
      return { el: durIn, set: sync };
    };

    /** One action (the cueAction widget, an item of the form's generic list): the editor its address declares. */
    const cueAction = ({ value, path, emit }) => {
      const i = path[path.length - 1];
      let cur = value;
      actionEditors.set(i, (fn) => {
        cur = fn(cur);
        emit(cur);
        mark();
      });
      const address = addressOfAction(value);
      const row = div({ class: `rd-action-b${inClip(i) ? ' rd-in-clip' : ''}`, 'data-address': address, title: address }, ...actionRow(value, i));
      // The labels explain themselves on hover, which would hide the row's own tooltip: the address follows there too.
      for (const el of row.querySelectorAll('.sc-field-label[title], .sf-group-h[title]')) el.title = [el.title, address].filter(Boolean).join('\n');
      const mark = () => {
        const items = R.cues.list();
        const incomplete = isActionIncomplete(cur, items);
        row.classList.toggle('incomplete', incomplete);
        // Its first field is marked, unless only a target is missing: that has its own mark.
        row.classList.toggle('no-value', incomplete && (!isUnchosen(address) || isValueMissing(cur, items)));
      };
      mark();
      return { el: row, set: (v) => ((cur = v), mark()) };
    };

    const form = recordForm(cs.root, c, {
      t: schemaT(cs.extId),
      idPrefix: `rd-${ctx.instanceId}-cue`,
      hide: (key, path) => path.length === 1 && (ELSEWHERE.has(key) || isIdle(c, key)),
      widgets: { cueDuration, cueAction },
      divide: (path, i, actions) => path.length === 1 && path[0] === 'actions' && beginsItem(i, actions),
      addItem: (path, { anchor, insert, event }) => path.length === 1 && path[0] === 'actions' && (addMenu(anchor, insert, event?.detail === 0), true),
      onChange: (segments, value) => queueEdit(segments, value),
    });
    syncFns.push(() => form.set(now()));

    // A structural edit can still rebuild the cards (an address or graphic changed). If the operator was
    // editing a field with a stable id, put focus back into the new node instead of dropping it to the body.
    const focusedId = body.contains(document.activeElement) ? document.activeElement.id : '';
    body.replaceChildren(div({ class: 'sc-sec rd-cue-form' }, form.el));
    const picked = c.actions?.[pendingFocus];
    if (picked && schemaOfAction(picked)?.schema?.['x-ui']?.remote === true && !isUnchosen(addressOfAction(picked)) && !remoteSchemaFor(picked, c.actions)) {
      // Its own form is on its way and renders this again: the focus waits for it.
    } else if (pendingFocus >= 0) {
      body.querySelectorAll('.rd-action-b')[pendingFocus]?.querySelector('input:not([type=radio]), button')?.focus();
      pendingFocus = -1;
    } else if (focusedId) {
      body.querySelector(`#${CSS.escape(focusedId)}`)?.focus({ preventScroll: true });
    }
  }

  /** GO this cue: a write of the parameter rundown/cue (a write is a take: the engine fires it now). */
  const fireSelected = () => {
    const c = now();
    if (!c) return;
    if (engineDown.val) return ctx.toast?.(t('common.backendDown'), 'error');
    ctx.kv.write('rundown/cue', c.id, { message: (err) => ctx.t('error', { error: err.message }) });
    status.textContent = t('cue.fired', { title: c.title });
  };

  function syncHeaderState() {
    const c = now();
    const down = engineDown.val;
    fireBtn.setDisabled(!c || down);
    banner.hidden = !down;
    fireBtn.setTitle(down ? t('common.backendDown') : t('cue.fireTitle'));
  }

  // How strongly the cue holds its values, while it does.
  const strength = div({ class: 'sc-sec', hidden: true });
  let held = new Set(); // the playbacks of the cues that hold values: "<list>.<cue>"
  let live = null; // { of, dispose }
  function syncStrength() {
    const id = `${activeId.val}.${selId.val}`;
    const of = now() && held.has(id) ? id : null;
    if ((live?.of ?? null) === of) return;
    live?.dispose();
    const made = of && liveControls(ctx, playbackKey('rundown', of));
    live = made ? { of, dispose: made.dispose } : null;
    strength.replaceChildren(...(made ? [made.el] : []));
    strength.hidden = !made;
  }

  function onRecord() {
    syncStrength();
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
  const banner = ctx.ui.Banner({ hidden: !engineDown.val }, t('common.backendDown'));
  van.add(el, div({ class: 'sc-view rd-panel' }, status, banner, strength, body));
  // Header (AGENTS.md order): spacer, then fire this cue (transport). The cue's fields, enabled included, are the
  // form; adding an action is the actions list's own Add, like any list in a form.
  ctx.header.addSpacer();
  const fireBtn = ctx.header.addButton({ icon: 'play', label: t('cue.fire'), title: t('cue.fireTitle'), disabled: true, onClick: fireSelected });
  const offEngine = ctx.backend.onChange((up) => {
    if (disposed) return;
    engineDown.val = !up;
    syncHeaderState();
  });

  const showList = () => {
    record.val = lists.find((l) => l.id === activeId.val) ?? null;
    onRecord(); // never leave a deleted or not-yet-loaded list showing the previous cue
  };
  const offLists = R.watch((next) => {
    lists = next;
    showList();
  });
  ctx.kv.watch('rundown/active', (_k, v) => {
    activeId.val = typeof v === 'string' ? v : null;
    pendingFocus = -1;
    formKey = '';
    showList();
  });
  ctx.kv.watch('rundown/running', (_k, v) => {
    runs = Array.isArray(v) ? v : [];
    runClocks();
    held = new Set(runs.filter((run) => run.held != null).map((run) => `${run.list}.${run.cue}`));
    syncStrength();
  });
  const offSel = selection.on((s) => {
    for (const write of clipFlushes) write();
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
    for (const write of clipFlushes) write();
    disposed = true;
    cancelAnimationFrame(frame);
    offEngine();
    live?.dispose();
    flushNow();
    flush.cancel();
    offCues();
    offSchemas();
    offSel();
    offLists();
  };
}
