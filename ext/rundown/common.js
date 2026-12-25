/**
 * Shared by the Rundown panel and its Inspector editor (inspect-cue.js): the cue selection (the layout's
 * `ctx.selection`, kind `rundown.cue`), styles, and the KV list API.
 *
 * The model is deliberately dumb: a cue is a flat list of actions, each a Zenoh operation (`{ op, key, value }`)
 * in the grammar every extension shares (address.js): a state key writes that parameter, `<ext>/@command/…` runs a
 * command, a stream key (an `@` chunk) publishes. Presentation comes from the cue items extensions contribute in their manifests
 * (`"contributes": { "rundown.cue": … }`, or the generic kind icon); the engine knows nothing about either.
 */
import { commandText, contributions, extensionTitle, onExtensionsChange } from '@studio/extensions';
import { ownText } from '@studio/i18n';
import { isObj, patchOf, same } from '@studio/util';
import { commandIdOf, matchKey } from '@studio/keyexpr';
import { formatDuration as formatTime, formatLength, formatRunningTime, parseDuration as parseTime, shortFieldLabel } from '@studio/schema-form';
import { deref } from '@studio/schema-registry';
import { busSchemaFor, schemaFor, schemaT } from '@studio/schemas';
import { addressKind, isValidAddress, normalizeAction, normalizeList, opOf } from './address.js';
import { addressOfAction, channelsOf, chosenIn, cueFromDrop, cueItemFor, cueItemsFrom, firstChannel, hintFor, isActionIncomplete, isValueMissing, keysOfTarget, mediaOfCue, moveTarget, newActions, newCueId, takesTransition, targetsOfAction } from './cues.js';
import { isGroup } from './groups.js';
import { arrange, assemble, cueKey, cueOf, cuePrefix, cueValue, LIST, listKey, listOf, placeIn, split } from './store.js';

// Cue items (what extensions contribute to the Add menu), cue building and naming hints: cues.js, shared with the backend.
export { addressKind, addressOfAction, cueFromDrop, cueItemFor, cueItemsFrom, hintFor, isActionIncomplete, isValidAddress, isValueMissing, keysOfTarget, mediaOfCue, moveTarget, newActions, newCueId, opOf, takesTransition, targetsOfAction };

export const KIND_ICON = { note: 'edit', param: 'media', command: 'actions', bus: 'actions' };

const commandChannel = (action) => (kindOfAction(action) === 'command' && isObj(action.value) && typeof action.value.channel === 'string' ? action.value.channel : '');

/**
 * What an action is for, in words: "Program", "Kick", "Program · Layer 10"; '' for an item that declares no target.
 * A default nobody named says nothing (the source `cue` of a graphic) and is left out; a number does ("Layer 10"). A command goes to
 * the channel its value names.
 */
export function whereOf(action, items) {
  const found = targetsOfAction(action, items);
  if (!found) {
    const channel = commandChannel(action);
    const item = channel ? cueItemFor(addressOfAction(action), items) : null;
    return item ? item.targetName('channel', channel) || channel : '';
  }
  const { item, targets } = found;
  const silent = ({ name, value }) => value != null && value === item.targets[name]?.default && !/^\d+$/.test(value) && !item.targetName(name, value, targets);
  return targets
    .filter((target) => !silent(target))
    .map(({ name, value }) => (value == null ? '?' : item.targetLabel(name, value, targets)))
    .join(' · ');
}

/**
 * What an address outside the cue items is called where its extension declares it: "Graphics: Stop all sources",
 * "Media: Volume → Program" (what stands for the pattern's wildcards, a channel by its name); null when nobody does.
 */
export function titleOfAddress(address, items) {
  if (addressKind(address) === 'command') {
    const id = commandIdOf(address);
    const title = commandText(id);
    return title && `${extensionTitle(id.split('.')[0])}: ${title}`;
  }
  const hit = schemaFor(address) ?? busSchemaFor(address);
  if (!hit) return null;
  const chunks = address.split('/');
  const pattern = hit.pattern.split('/');
  const key = pattern.findLast((chunk) => !chunk.startsWith('*')) ?? address;
  const channels = (items ?? []).find((item) => item.extension === hit.extId)?.channels ?? [];
  const where = pattern.flatMap((chunk, i) => (chunk === '*' ? [(i === 1 && channels.find((c) => c.id === chunks[i])?.name) || chunks[i]] : []));
  return `${extensionTitle(hit.extId)}: ${shortFieldLabel(deref(hit.schema, hit.root), key, schemaT(hit.extId))}${where.length ? ` → ${where.join(' · ')}` : ''}`;
}

// ── cue duration: the cue's own `duration` (seconds), else the length of the media file it plays ──

/** The duration the cue sets itself (seconds), or 0. */
export const ownDuration = (item) => (Number(item?.duration) > 0 ? Number(item.duration) : 0);

/** A cue's time in the shared notation (`@studio/schema-form`), whole seconds: 4332 → "1h12m12s", 3600 → "1h"; 0 → "". */
export const formatDuration = formatLength;

/** The time left to a planned cue (ms) → "4m5s", "1h2m9s"; a day and more in days and hours. */
export function formatCountdown(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return s >= 86400 ? formatTime(s - (s % 3600)) : formatRunningTime(s);
}

/** A follow cue's wait (`postWait`, milliseconds) in the same notation, to the millisecond: 1500 → "1.5s", 250 → "250ms"; 0 → "". */
export const formatWait = (ms) => formatTime(Math.max(0, Number(ms) || 0) / 1000);

/**
 * What an operator types for a duration → seconds, as every duration field reads it ("1h2m3s", "2m", "90s",
 * "1:30", a bare number of seconds…). Empty → 0 (no duration of its own). NaN when it cannot be read.
 */
export function parseDuration(text) {
  if (!String(text ?? '').trim()) return 0;
  return parseTime(text) ?? NaN;
}

/** Whether an address is one the item inserts; its `match` may cover more of its extension (a media channel's volume). */
const isOwnAddress = (item, address) => item.template.some(({ key }) => matchKey(keysOfTarget(item, key), chosenIn(item, address)));

/** Presentation kind of one action: 'note' (no address yet) | 'param' | 'command' | 'bus'. */
export const kindOfAction = (action) => addressKind(addressOfAction(action));

/** The icon of a cue: the first action's registered cue item, else the generic kind icon. */
export function iconOf(item, items) {
  const action = (item?.actions ?? []).find((x) => addressOfAction(x));
  return (action && cueItemFor(addressOfAction(action), items)?.icon) ?? KIND_ICON[action ? kindOfAction(action) : 'note'];
}

const brief = (v) => {
  if (v == null) return '';
  if (typeof v === 'string') return v.length > 26 ? `…${v.slice(-24)}` : v;
  if (typeof v === 'object') return '{…}';
  return String(v);
};
const pct = (v) => `${Math.round(Math.min(1, Math.max(0, Number(v) || 0)) * 100)}%`;

const leafName = (path) => String(path ?? '').split('/').pop().replace(/\.[^.]+$/, '').trim();
/** The name of a file by its path or address (`/files/…`, encoded). */
const fileName = (path) => {
  const name = String(path ?? '').split('/').pop().trim();
  try {
    return String(path).startsWith('/files/') ? decodeURIComponent(name) : name;
  } catch {
    return name; // a % that encodes nothing
  }
};

/** The plain values an action sets (a command's arguments); a switch says only "off". */
const plainOf = (v, t) =>
  (isObj(v) ? Object.values(v) : [v])
    .filter((x) => x != null && x !== '' && x !== true && typeof x !== 'object')
    .map((x) => (x === false ? t('cue.off') : brief(x)))
    .join(', ');

/** One action in words, with its value: "Song: songs/grace.txt", "Desk fader: 75%" (the contributor's hint decides). */
function actionText(action, title, hint, t, items) {
  const a = addressOfAction(action);
  const v = action?.value;
  if (hint?.show) {
    const text = v == null || v === '' ? '' : hint.show === 'percent' ? pct(v) : hint.show === 'file' ? fileName(v) : hint.show === 'leaf' ? String(v) : brief(v);
    return text ? `${title ?? a}: ${text}` : (title ?? a);
  }
  if (title) {
    // An item with no hint: its name and the plain values it sets. A command's channel is where it goes (whereOf).
    const text = kindOfAction(action) === 'param' && isObj(v) ? '' : plainOf(commandChannel(action) ? { ...v, channel: null } : v, t);
    return text ? `${title}: ${text}` : title;
  }
  // An address typed or picked in the Address editor: its declared name, else the address itself.
  const kind = addressKind(a);
  const declared = titleOfAddress(a, items) ?? a;
  if (kind === 'param') return `${declared}${v !== undefined ? ` = ${brief(v)}` : ''}`;
  const args = kind === 'command' ? plainOf(v, t) : brief(v);
  return `${declared}${args ? ` (${args})` : ''}`;
}

/** The content itself, for an action whose hint says its value names it (a song, a file, a verse, a graphic), else ''. */
function contentOf(action, hint) {
  const v = action?.value;
  if (hint?.show === 'leaf') return leafName(v);
  // A file is named by its file name, extension included: the library and the transport show it the same way.
  if (hint?.show === 'file') return fileName(v);
  return hint?.show === 'value' ? String(v ?? '').trim() : '';
}

/**
 * What a cue does, one entry per cue item: `[{ name, text, where }]`. Consecutive actions of one item (a song:
 * lyrics/song + lyrics/index) are one entry, named by the action the item declares a naming hint for (a playlist: its
 * file, not the graphic it loads first). `name` is the content alone ("walk-in.mp4") or else `text`, which says what
 * kind it is as well ("Media: walk-in.mp4"); `where` is what it is for ("Background", "Kick").
 */
function partsOf(item, t, items) {
  const groups = []; // [{ cue, base, where, actions }] runs of one cue item; two graphics of a channel are two
  for (const action of item?.actions ?? []) {
    const a = addressOfAction(action);
    if (!a) continue;
    const cue = cueItemFor(a, items);
    const where = whereOf(action, items);
    const base = targetsOfAction(action, items)?.base;
    const last = groups.at(-1);
    if (cue && last?.cue === cue && last.base === base) last.actions.push(action);
    else groups.push({ cue, base, where, actions: [action] });
  }
  return groups.map(({ cue, where, actions }) => {
    const own = (action) => cue?.hints?.find((h) => h.show && matchKey(h.pattern, addressOfAction(action)));
    const named = actions.find(own);
    const action = named ?? actions[0];
    const a = addressOfAction(action);
    // Another address of the item's extension goes by its own declared name, which says where as well.
    const other = cue && !named && !isOwnAddress(cue, a) && titleOfAddress(a, items);
    const hint = other ? null : named ? own(named) : hintFor(a, items);
    const text = actionText(action, other ? null : (cue?.title ?? null), hint, t, items);
    return { name: contentOf(action, hint) || text, text, where: other ? '' : where };
  });
}

/** Everything a cue does, one item per line, for its tooltip: "Media: walk-in.mp4 → Background". */
export const detailOf = (item, t, items) => partsOf(item, t, items).map(({ text, where }) => (where ? `${text} → ${where}` : text)).join('\n');

/** What follows a cue's name in its row: where its first item goes and how many more items it has ("→ Background +1"), or ''. */
export function targetOf(item, t, items) {
  const [first, ...more] = partsOf(item, t, items);
  return [first?.where && `→ ${first.where}`, more.length > 0 && `+${more.length}`].filter(Boolean).join(' ');
}

/** Technical lines for tooltips: every address with its value. */
export function summaryOf(item) {
  return (item?.actions ?? [])
    .map((action) => {
      const a = addressOfAction(action);
      if (!a) return '';
      return addressKind(a) === 'param' ? `${a} = ${brief(action.value ?? null)}` : `${a}${action.value != null ? ` ${brief(action.value)}` : ''}`;
    })
    .filter(Boolean)
    .join('\n');
}

/**
 * The name of a cue in the list, GO's tooltip and announcements: its own title, or one derived from its first item:
 * the song, verse, graphic or media file it puts on air ("walk-in.mp4"), else what it does ("Desk fader: 75%"). The
 * row's icon says which kind of content it is.
 */
export const nameOf = (item, t, items) => String(item?.title ?? '').trim() || (partsOf(item, t, items)[0]?.name ?? t(isGroup(item) ? 'group.default' : 'cue.newDefault'));

export const cueIncomplete = (item, items = []) => (item?.actions ?? []).some((action) => isActionIncomplete(action, items));

/**
 * The cue selection of the panel's layout (`ctx.selection`, kind `rundown.cue`) in the shape the Rundown panels
 * use: `get()` → `{ cueId }`, `set({ cueId })` (null clears), `on(fn)` (released with the panel). Selecting a
 * cue makes it the layout's current item, so the Inspector opens it.
 */
export const CUE_KIND = 'rundown.cue';
export function cueSelection(ctx) {
  const read = () => {
    const s = ctx.selection.get('rundown');
    return { cueId: s.kind === CUE_KIND ? s.id : null };
  };
  return {
    get: read,
    set: ({ cueId } = {}) => (cueId ? ctx.selection.set({ kind: CUE_KIND, id: cueId }) : ctx.selection.clear('rundown')),
    on: (fn) => ctx.selection.on((_current, { ext }) => ext === 'rundown' && fn(read())),
  };
}

/**
 * Every rundown as one record, from its keys (store.js): `fn(lists)` with [{ id, name, …, items: [{ id, order, …cue }] }]
 * by name, whenever a list changes (one watch of `rundown/list/**`). A change that leaves a list as it was (an edit of this station echoing back,
 * already made to the record in place) is not reported, so the rows keep their nodes (focus, scroll). Returns off(),
 * with `ready` once both watches have replayed.
 */
export function watchRundowns(ctx, fn) {
  const fields = new Map(); // list id → its own fields
  const cues = new Map(); // list id → Map(cue id → value)
  const built = new Map(); // list id → the record last reported
  const dirty = new Set();
  const byName = (a, b) => String(a.name ?? a.id).localeCompare(String(b.name ?? b.id), undefined, { numeric: true });
  const report = () => {
    let changed = false;
    for (const id of dirty) {
      const next = fields.has(id) ? normalizeList(assemble(id, fields.get(id), cues.get(id) ?? [])) : null; // actions in the current shape
      const cur = built.get(id);
      if (next ? cur && same(cur, next) : !cur) continue;
      if (next) built.set(id, next);
      else built.delete(id);
      changed = true;
    }
    dirty.clear();
    if (changed) fn([...built.values()].sort(byName));
  };
  const onKey = (key, value) => {
    const list = listOf(key);
    const cue = list ? null : cueOf(key);
    const id = list ?? cue?.list;
    if (!id) return;
    if (list) value == null ? fields.delete(id) : fields.set(id, value);
    else {
      const map = cues.get(id) ?? cues.set(id, new Map()).get(id);
      if (value == null) map.delete(cue.cue);
      else map.set(cue.cue, value);
    }
    if (!dirty.size) queueMicrotask(report);
    dirty.add(id);
  };
  const watch = ctx.kv.watch(`${LIST}**`, onKey); // the lists and their cues
  const off = () => watch();
  off.ready = watch.ready.then(report);
  return off;
}

export function rundown(ctx) {
  ctx.ui.injectCss('rundown-panels', CSS);
  // Reads from other extensions (a dynamic schema, an import) are requests to the endpoints they declare.
  const request = (key, data) => ctx.bus.request(key, data);
  // Cue items are contributions in the extensions' manifests (`"contributes": { "rundown.cue": … }`): they follow
  // the extensions (enabled, manifest revision), their channels (for `{channel}`) and their catalogs (titles).
  const cueVersion = ctx.van.state(0);
  const cueSubs = new Set();
  let cueCache = null;
  const cuesChanged = () => {
    cueCache = null;
    cueVersion.val++;
    for (const fn of cueSubs) fn();
  };
  // The names of what cues are for (a desk's strips, cue lists, outputs): the keys their items' targets declare.
  const names = new Map(); // key → name
  const named = new Set(); // the key patterns watched
  let namesTimer = 0;
  ctx.addDisposer(() => clearTimeout(namesTimer));
  const followNames = (item) => {
    for (const target of Object.values(item.targets)) {
      if (typeof target?.names !== 'string') continue;
      const pattern = keysOfTarget(item, target.names);
      if (named.has(pattern)) continue;
      named.add(pattern);
      ctx.kv.watch(pattern, (key, value) => {
        const name = String((isObj(value) ? value.name : value) ?? '').trim();
        if (name === (names.get(key) ?? '')) return;
        if (name) names.set(key, name);
        else names.delete(key);
        clearTimeout(namesTimer);
        namesTimer = setTimeout(cuesChanged, 50); // a desk sends all its names at once
      });
    }
  };
  /** An item for the panels: with its extension's channels and the names of its targets. */
  const itemFor = (item) => {
    followNames(item);
    const own = channelsOf(channels, item.extension);
    const targetName = (name, value, all = []) => {
      if (name === 'channel') return own.find((c) => c.id === value)?.name ?? '';
      const chosen = new Map([...all.map((x) => [x.name, x.value]), [name, value]]);
      return names.get(String(item.targets[name]?.names ?? '').replace(/\{([\w-]+)\}/g, (whole, x) => chosen.get(x) ?? whole)) ?? '';
    };
    const targetTitle = (name) => ownText(item.targets[name]?.titleKey ?? '', item.extension) ?? (name === 'channel' ? ctx.t('cue.channel') : name);
    /** Its name; without one the value, a bare number with what it counts ("Layer 10"). */
    const targetLabel = (name, value, all) => targetName(name, value, all) || (/^\d+$/.test(value) ? `${targetTitle(name)} ${value}` : value);
    return { ...item, channels: own, targetName, targetTitle, targetLabel };
  };
  const channels = new Map(); // channel/<ext>/<id> → record
  ctx.kv.watch('channel/**', (key, value) => {
    if (value === undefined) channels.delete(key);
    else channels.set(key, value);
    cuesChanged();
  });
  const channelOf = (ext) => firstChannel(channels, ext);
  const titleOf = (e) => {
    return ownText(`contributes.rundown.cue.${e.id}`, e.extension) ?? (typeof e.title === 'string' && e.title ? e.title : null);
  };
  // Contributors' catalogs load with their manifests (public/extensions.js), which reports it as a change.
  ctx.addDisposer(onExtensionsChange((_id, change) => (change.manifest || change.state) && cuesChanged()));
  const cueItems = {
    /** The items (cues.js), each with its channels and the names of its targets (itemFor). */
    list: () => (cueCache ??= cueItemsFrom(contributions('rundown.cue'), { channelOf, titleOf }).map(itemFor)),
    /** What extensions offer to import as whole lists (`"contributes": { "rundown.import": … }`). */
    imports: () =>
      contributions('rundown.import')
        .filter((e) => typeof e.request === 'string' && e.request)
        .map((e) => ({ ...e, title: ownText(`contributes.rundown.import.${e.id}`, e.extension) ?? e.id })),
    version: cueVersion,
    on(fn) {
      cueSubs.add(fn);
      return () => cueSubs.delete(fn);
    },
  };
  // Every edit is a write of the keys it changes (store.js): a cue's fields as a merge, a move its `order` alone.
  // A read-modify-write of one cue goes through a queue, from the storage (not the watch cache), so two quick edits
  // from this station never overwrite each other with an older copy.
  const failed = (err) => ctx.toast?.(ctx.t('error', { error: err.message }), 'error');
  let queue = Promise.resolve();
  const queued = (fn) => (queue = queue.then(fn).catch(failed));
  const write = (key, value, opts) => (value === undefined ? ctx.kv.delete(key, opts) : ctx.kv.put(key, value, opts)).catch(failed);
  /** The keys that go with a cue when it is deleted, for the undo (public/undo.js `along`). */
  const subcuesOf = (list, id) => [{ keys: `${cuePrefix(list)}*`, where: { parent: id } }];
  const cues = {
    /** Merge `patch` into one cue (a field set to null is removed). */
    patch: (list, id, patch) => write(cueKey(list, id), patch, { merge: true }),
    /** `fn(cue)` → the cue as it should be (or null to leave it): only the fields it changes are written. */
    edit: (list, id, fn) =>
      queued(async () => {
        const key = cueKey(list, id);
        const before = (await ctx.kv.fetchEntry(key).catch(() => null))?.value;
        if (!before) return; // the cue was removed elsewhere
        const cue = structuredClone(before);
        if (Array.isArray(cue.actions)) cue.actions = cue.actions.map(normalizeAction); // an older action shape is written in the current one
        const after = fn(cue);
        const patch = after && patchOf(before, after);
        if (patch) await ctx.kv.put(key, patch, { merge: true });
      }),
    /** Delete a cue, and a group with its subcues: the owner deletes them. */
    remove: (list, id) => write(cueKey(list, id), undefined, { along: subcuesOf(list, id) }),
    /**
     * Insert `cue` (with its id) at index `at` of `items` (the list's cues in order, without it; −1 appends). When no
     * `order` fits between its neighbours any more, they are numbered again first. The cue goes into `items` at once, so a
     * second insert before the echo places itself after it. Its `parent` is the group it goes into.
     */
    insert: (list, items, cue, at = -1) => {
      const i = at < 0 ? items.length : Math.min(at, items.length);
      const done = place(list, items.slice(), cue, i, { create: true, along: subcuesOf(list, cue.id) });
      items.splice(i, 0, cue);
      items.splice(0, items.length, ...arrange(items));
      return done;
    },
    /**
     * Move `cue` to index `at` of `items` (the list's cues in order, without it and its subcues), into the group `parent`
     * (null: none). Only the cue is written, its `order` and, when that changes, its group.
     */
    move: (list, items, cue, at, parent = null) => {
      const joins = (cue.parent ?? null) !== parent;
      if (parent) cue.parent = parent;
      else delete cue.parent;
      return place(list, items, cue, at, { merge: true, ...(joins && { patch: { parent } }) });
    },
  };
  async function place(list, others, cue, at, { patch = {}, ...opts }) {
    const { order, moved } = placeIn(others, cue, at);
    cue.order = order; // the local copies too, so the echo leaves the rows as they are
    for (const { id, order: n } of moved) others.find((x) => x.id === id).order = n;
    // With nothing to number again it is sent at once: a removal right after it must not overtake it.
    if (moved.length) await Promise.all(moved.map((x) => write(cueKey(list, x.id), { order: x.order }, { merge: true })));
    return write(cueKey(list, cue.id), opts.merge ? { order, ...patch } : { ...cueValue(cue), order }, opts);
  }
  const lists = {
    /** Merge `patch` into a list's own fields (name, loop, transition…). */
    patch: (list, patch) => write(listKey(list), patch, { merge: true }),
    /** A new list of `items` (cues with ids): its key, then its cues'. */
    create: async (id, name, items = []) => {
      const [[key, value], ...rest] = split({ id, name, items });
      await ctx.kv.put(key, value, { create: true });
      await Promise.all(rest.map(([k, v]) => ctx.kv.put(k, v, { create: true })));
    },
    /** Delete a list: its owner deletes its cues along. */
    remove: (list) => write(listKey(list), undefined),
  };
  return {
    request,
    cue: cues,
    list: lists,
    watch: (fn) => watchRundowns(ctx, fn),
    cues: cueItems,
    /** The cue a dropped payload names (ui-kit's `cueDrop`), or null when it names no cue item. */
    cueFrom: (payload) => cueFromDrop(payload, { items: cueItems.list(), channelOf }),
  };
}

export const CSS = `
.rd-panel { display:flex; flex-direction:column; height:100%; min-height:0; outline:none; container-type:inline-size;
  --rd-h:28px; --rd-thumb:46px; } /* a row's height, and the width of a 16:9 thumbnail in it */
.rd-panel.compact { --rd-h:22px; --rd-thumb:36px; }
.rd-panel.large { --rd-h:44px; --rd-thumb:74px; }
.rd-scroll { flex:1; min-height:0; overflow:auto; }
.rd-alert { display:flex; align-items:center; gap:6px; padding:5px 10px; font-size:12px; color:var(--err-text);
  background:color-mix(in srgb, var(--err) 14%, transparent); border-bottom:1px solid color-mix(in srgb, var(--err) 28%, transparent); }
.rd-alert .sc-ico { width:12px; height:12px; }
.rd-alert[hidden] { display:none; }

/* rows: number · kind · name, target, duration · follow or warning · the row's buttons (always visible).
   --rd-cn and --rd-ci are the columns of the number and the icon; the View menu empties them. */
.rd-cue { --rd-cn:22px; --rd-ci:15px; position:relative; display:grid; grid-template-columns:var(--rd-cn) var(--rd-ci) minmax(0,1fr) auto auto; align-items:center; column-gap:5px;
  padding:0 0 0 6px; min-height:var(--rd-h); border-bottom:1px solid rgba(255,255,255,.035); cursor:pointer; user-select:none; -webkit-user-select:none; outline:none; background:var(--panel); }
.rd-cue:hover { background:var(--panel-2); }
.rd-cue:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.rd-cue.sel { background:var(--select); }
/* red: running (any number of rows); green: what GO fires next; a grey mark: the last one fired, when it is over */
.rd-cue.onair { background:color-mix(in srgb, var(--tally) 12%, var(--panel)); }
.rd-cue.onair.sel { background:color-mix(in srgb, var(--tally) 14%, var(--select)); }
.rd-cue.last::before, .rd-cue.onair::before, .rd-cue.up::before { content:''; position:absolute; left:0; top:0; bottom:0; width:3px; z-index:2; pointer-events:none; }
.rd-cue.last::before { background:var(--text-faint); }
.rd-cue.onair::before { background:var(--tally); }
.rd-cue.up::before { background:color-mix(in srgb, var(--ok) 65%, transparent); }
/* The row's background is its progress. A running row fills up as its clip or its duration goes; the next row empties
   while an automatic continue waits, until it fires. */
.rd-cue > :not(.rd-fill, .rd-countdown) { position:relative; z-index:1; }
.rd-fill, .rd-countdown { position:absolute; inset:0; z-index:0; pointer-events:none; transform-origin:left; }
.rd-fill { background:color-mix(in srgb, var(--tally) 26%, transparent); }
.rd-countdown { background:color-mix(in srgb, var(--ok) 16%, transparent); animation:rd-countdown linear forwards; }
@keyframes rd-fill { from { transform:scaleX(0); } to { transform:scaleX(1); } }
@keyframes rd-countdown { from { transform:scaleX(1); } to { transform:scaleX(0); } }
@media (prefers-reduced-motion: reduce) { .rd-countdown { animation:none; } }
.rd-time { flex:none; margin-left:auto; white-space:nowrap; font:10.5px var(--mono); font-variant-numeric:tabular-nums; color:var(--text); }
.rd-time[hidden], .rd-dur[hidden], .rd-fill[hidden], .rd-act[hidden] { display:none; }
.rd-cue.onair .rd-n { color:var(--err-text); }
.rd-cue.up .rd-n { color:var(--ok); }
.rd-cue.off .rd-main, .rd-cue.off .rd-flags { opacity:.45; }
/* a note (a cue without actions) only marks the list: its name reads as a comment */
.rd-cue.note .rd-t { font-weight:500; font-style:italic; color:var(--text-dim); }
.rd-cue.drop-before::after, .rd-cue.drop-after::after { content:''; position:absolute; left:0; right:0; height:2px; background:var(--accent); pointer-events:none; }
.rd-cue.drop-before::after { top:-1px; }
.rd-cue.drop-after::after { bottom:-1px; }
.rd-cue.dragging { opacity:.4; }
.rd-rows > .rd-cue { view-transition-name: match-element; content-visibility: auto; contain-intrinsic-size: auto var(--rd-h); scroll-margin-block: 6px; }
/* A picture or a clip has its thumbnail as its icon; the cues beside it keep its width, so the names stay in line. */
.rd-cue.pics { --rd-ci:var(--rd-thumb); }
.rd-cue.pics .rd-ico { width:var(--rd-thumb); height:calc(var(--rd-h) - 2px); }
.rd-ico .sc-thumb { background:var(--bg-deep); }
/* Groups: the subcues are set in under their group, with a line along them. */
.rd-cue.sub { --rd-cn:28px; padding-left:20px; background:var(--panel-2); }
.rd-cue.sub:hover { background:color-mix(in srgb, var(--panel-2) 80%, var(--border)); }
.rd-cue.sub.sel { background:var(--select); }
.rd-cue.sub.onair { background:color-mix(in srgb, var(--tally) 12%, var(--panel-2)); }
.rd-cue.sub.onair.sel { background:color-mix(in srgb, var(--tally) 14%, var(--select)); }
.rd-cue.folded { display:none; }
.rd-fold { width:21px; height:100%; margin-left:-3px; padding:0; color:var(--text-dim); background:transparent; }
.rd-fold:hover { color:var(--text); }
.rd-fold .sc-ico { width:12px; height:12px; }
.rd-cue.drop-into { box-shadow:inset 0 0 0 2px var(--accent); }
.rd-loop { display:grid; place-items:center; }
.rd-loop[hidden] { display:none; }
.rd-loop .sc-ico { width:11px; height:11px; }
/* The list's own last row: add a cue or a group at the end, in the list rather than in the pane header. */
.rd-adds { display:flex; }
.rd-adds .rd-add:last-child { width:auto; flex:none; padding-right:12px; }
.rd-add { box-sizing:border-box; display:flex; align-items:center; gap:7px; width:100%; min-height:28px; padding:0 8px;
  border:0; border-bottom:1px solid rgba(255,255,255,.035); background:transparent; color:var(--text-faint); cursor:pointer;
  font:600 12px var(--sans); text-align:left; }
.rd-add:hover, .rd-add:focus-visible { background:var(--panel-2); color:var(--text); }
.rd-add:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.rd-add .sc-ico { width:12px; height:12px; }
@media (prefers-reduced-motion: reduce) { ::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) { animation: none; } }
.rd-n { font:10.5px/1 var(--mono); color:var(--text-faint); text-align:left; font-variant-numeric:tabular-nums; }
.rd-ico { width:15px; height:15px; display:grid; place-items:center; color:var(--text-dim); font-size:13px; }
.rd-ico .sc-ico { width:12px; height:12px; }
.rd-main { display:flex; align-items:baseline; gap:6px; min-width:0; padding:2px 0; }
.rd-t { flex:0 1 auto; min-width:0; font-size:13px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.rd-t:has(input) { flex:1; }
.rd-to { flex:0 1 auto; min-width:0; max-width:50%; font-size:11px; color:var(--text-faint); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.rd-flags { display:flex; align-items:center; gap:3px; font:10.5px/1 var(--mono); color:var(--text-faint); }
.rd-follow { white-space:nowrap; }
/* The planned time: bright on the one the clock fires next, struck out while they are held. */
.rd-plan { white-space:nowrap; font-variant-numeric:tabular-nums; }
.rd-cue.timed .rd-plan { color:var(--text); font-weight:700; }
.rd-plan.held { text-decoration:line-through; }
.rd-plan-hdr .tb-label { font-family:var(--mono); font-variant-numeric:tabular-nums; }
.rd-plan-hdr.active { background:var(--warn); color:var(--on-warn); }
.rd-dur { flex:none; margin-left:auto; white-space:nowrap; font:10.5px var(--mono); color:var(--text-dim); }
.rd-dur.auto { color:var(--text-faint); }
.rd-dur.missing { color:var(--warn); font-family:var(--sans); font-weight:600; }
.rd-dur:empty { display:none; }
.rd-warn { display:grid; place-items:center; color:var(--warn); font-size:12px; }
.rd-warn .sc-ico { width:11px; height:11px; }
.rd-acts { display:flex; align-items:stretch; align-self:stretch; gap:1px; }
.rd-act { width:22px; height:100%; color:var(--text-dim); background:transparent; }
/* play: a square as tall as the row (--rd-h), the row's main target after the row itself */
.rd-act.fire { width:auto; min-width:var(--rd-h); aspect-ratio:1; color:var(--text); }
.rd-act.fire .sc-ico { width:14px; height:14px; }
.rd-act.stop { color:var(--text); }
.rd-act .sc-ico { width:12px; height:12px; }
.rd-act:hover { background:var(--header-2); color:var(--text); }
.rd-act.on { color:var(--accent); background:color-mix(in srgb, var(--accent) 14%, transparent); }
.rd-act.del:hover { background:color-mix(in srgb, var(--err) 30%, transparent); color:#fff; }
.rd-act:disabled { opacity:.3; cursor:default; }

/* the View menu: larger text in large rows, and the columns it hides (a group keeps its chevron, which folds it) */
.rd-panel.compact .rd-main { padding:0; }
.rd-panel.large .rd-t { font-size:16px; }
.rd-panel.large :is(.rd-to, .rd-dur, .rd-time, .rd-flags) { font-size:13px; }
.rd-panel.large .rd-n { font-size:12px; }
.rd-panel.large .rd-cue.sub { --rd-cn:32px; }
.rd-panel.no-numbers .rd-cue { --rd-cn: ; }
.rd-panel.no-icons .rd-cue:not(.group) { --rd-ci: ; }
.rd-panel.no-icons .rd-cue.group { --rd-ci:15px; }
.rd-panel.no-numbers .rd-n, .rd-panel.no-icons .rd-ico { display:none; }

/* the promoted transport lives in the pane header: GO is the control this panel exists for */
.tb-select.rd-picker { flex:0 1 150px; min-width:96px; max-width:150px; }
.tb-btn.rd-go-hdr { letter-spacing:.12em; }
.tb-btn.rd-go-hdr:disabled, .tb-btn.rd-go-hdr:disabled:hover { background:var(--panel-2); color:var(--text-faint); }

/* cue editor: the generated form of the cue's schema (its actions are the form's generic list) */
.rd-cue-form { --field-label: clamp(58px, 30%, 130px); }
/* an action's label column ends where the cue's own does: its row starts after the list's step and the grip */
.rd-action-b { --field-label: max(50px, calc(clamp(58px, 30%, 130px) - 23px)); }
.rd-action-b.no-value > :not(.rd-target) .sc-field:not(.sc-field ~ .sc-field) > .sc-field-label b::before,
.rd-target.missing .sc-field-label b::before { content:'⚠ '; color:var(--warn); }
.rd-field-add { margin-top:2px; font:11.5px var(--sans); color:var(--text-dim); }
.rd-field-add:hover, .rd-field-add:focus-visible { color:var(--text); background:var(--border); }
`;
