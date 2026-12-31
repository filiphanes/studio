/**
 * The Media folder of the Library (`"contributes": { "shell.library": … }`): the shared media store (`files/ograf/media/`), one
 * folder at a time, and at its top the playlists and the downloads that are running (library-online.js).
 *
 *  - Using a file takes it on a media channel: the one selected in the Player of this layout, else the first that plays its kind; the
 *    menu names the others. What is on air is marked, on whichever channel it is.
 *  - A playlist is a rundown of images and videos, each going on at its end. It is made here from a folder, the files in view or
 *    one file, takes files dropped on it, and is played and edited where every rundown is. Which rundowns are playlists the
 *    provider of `media.playlists` says (the Rundown does): this module names no extension and never touches rundown records.
 *    An M3U file imports as one.
 *  - A rename keeps a file's extension. Rename and delete work inside the media folder only, the hub refuses them elsewhere.
 */
import { contributions } from '@studio/extensions';
import { fold } from '@studio/util';
import { channelAccepts, isMediaFile, mediaKindOfFile, mediaTitle } from '@studio/media-channel';
import { schemaFor } from '@studio/schemas';
import { isM3uFile } from '@studio/m3u';
import { DEFAULT_IMAGE_SECONDS, loadPlaylist, playlistSeconds, playlistTitle } from '@studio/sequence';
import { knownDuration, probeDuration } from '@studio/media-play';
import { mediaThumb, whenSeen } from '@studio/media-thumb';
import { formatLength } from '@studio/schema-form';
import { JOB_PREFIX, isJobActive } from './online.js';

const ROOT = 'media';
const MOST = 50; // files in one answer to a search
const SHOWN = new Set(['image', 'video']);

const CSS = `
.md-badge { position:absolute; right:3px; bottom:3px; padding:2px 4px; background:rgba(0,0,0,.68); color:var(--text); font:10px/1 var(--mono); }
`;

const isDir = (entry) => entry.type === 'dir';
// One collator for every comparison: localeCompare re-reads its options each time.
const collator = new Intl.Collator(undefined, { numeric: true });
const byName = (a, b) => collator.compare(a.name, b.name);
const extOf = (name) => /.\.[^.]+$/.exec(name)?.[0].slice(1) ?? '';
/** The file name in a file's address. */
export function urlName(url) {
  const last = String(url ?? '').split(/[?#]/)[0].split('/').pop() ?? '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/**
 * The media channels as a library uses them: `list(kind)` those that play a kind of file, the one it goes to first; `take(url,
 * channel)` puts a file on one; `cue(url, title)` the cue it makes. `onChange` runs when they change, or another is selected in the Player.
 */
export function mediaChannels(ctx, onChange) {
  const channelKinds = schemaFor('channel/media/media')?.schema?.properties?.kind?.enum ?? [];
  const cache = new Map(); // kind → the channels that play it, until a channel record or the selection changes
  const changed = () => {
    cache.clear();
    onChange?.();
  };
  const records = ctx.kv.map('channel/media/*', changed);
  ctx.selection.on((_item, { ext }) => ext === 'media' && changed());
  const order = (c) => (Number.isFinite(c.order) ? c.order : 1e9);
  const list = (kind) => {
    if (cache.has(kind)) return cache.get(kind);
    const shown = ctx.selection.get('media.player').channel;
    const channels = [...records]
      .map(([id, rec]) => ({ id, name: rec?.name || id, order: rec?.order, kind: channelKinds.includes(rec?.kind) ? rec.kind : 'any' }))
      .sort((a, b) => (a.id === shown ? 0 : 1) - (b.id === shown ? 0 : 1) || order(a) - order(b) || a.name.localeCompare(b.name))
      .filter((c) => channelAccepts(c.kind, kind));
    cache.set(kind, channels);
    return channels;
  };
  return {
    list,
    /** Its length follows, when a look at the file has told it already: the playhead holds at the end then. */
    async take(url, channel) {
      const duration = knownDuration(url) || 0;
      const done = await ctx.kv.write(`media/${channel}/file`, url, { message: (err) => ctx.t('error', { error: err.message }) });
      if (done !== null && duration) await ctx.kv.write(`media/${channel}/duration`, duration);
    },
    cue: (url, title) => ({ item: 'media.media', channel: list(mediaKindOfFile(url))[0]?.id, value: url, title }),
  };
}

export function mount(_el, ctx, library) {
  const { t } = ctx;
  ctx.ui.injectCss('media-library', CSS);
  const files = ctx.files.in('ograf'); // the shared media store; nothing of OGraf's own
  let version = 0; // bumps when channels, live records or playlists change; entries are rebuilt then, not on job progress
  const touched = () => {
    version++;
    library.redraw();
  };
  /** Caches an entries builder until `version` changes: job progress alone never rebuilds it. */
  const cachedByVersion = (build) => {
    let at = -1;
    let entries = null;
    return () => {
      if (at !== version) {
        at = version;
        entries = build();
      }
      return entries;
    };
  };
  const channels = mediaChannels(ctx, touched);
  const live = ctx.kv.map('media/*/live', touched); // channel → its live record

  // ── files ──
  const inStore = (path) => (path ? `${ROOT}/${path}` : ROOT);
  /** url → 'live' | 'loaded' for every file on a channel now (live wins when two channels have it). */
  const liveMarks = () => {
    const marks = new Map();
    for (const rec of live.values()) {
      const url = rec?.file;
      if (typeof url !== 'string' || !url) continue;
      if (rec.blank === true) {
        if (!marks.has(url)) marks.set(url, 'loaded');
      } else marks.set(url, 'live');
    }
    return marks;
  };

  /** A file's picture with its length on it, as far as it has one. */
  function picture(url, kind) {
    const badge = ctx.ui.h('span', { class: 'md-badge', hidden: true });
    const length = () => {
      const seconds = knownDuration(url);
      badge.textContent = formatLength(seconds);
      badge.hidden = !(seconds > 0);
    };
    const box = mediaThumb(url, { kind, onPoster: length });
    if (kind === 'audio') whenSeen(box, () => probeDuration(url).then(length));
    if (kind !== 'image') length();
    box.append(badge);
    return box;
  }

  const renameOf = (path, name, dir = false) => {
    const ext = dir ? '' : extOf(name);
    return {
      value: ext ? name.slice(0, -ext.length) : name,
      label: t('rename.label'),
      async save(typed) {
        if (/[/\\]/.test(typed) || typed.startsWith('.')) throw new Error(t('rename.invalid'));
        const to = typed + ext;
        await files.rename(path, to);
        library.changed();
        return `${dir ? 'folder:' : ''}${[...path.split('/').slice(dir ? 1 : 0, -1), to].join('/')}`;
      },
    };
  };
  const removeOf = (path, dir = false) => ({ label: t(dir ? 'deleteFolder' : 'delete'), run: () => files.remove(path).then(() => library.changed()) });

  /** `file`: { name, url, path, agent? }, `path` in the store. */
  function File(file, { sub = '', marks }) {
    const kind = mediaKindOfFile(file.name);
    const title = mediaTitle(file.name);
    const [first, ...others] = channels.list(kind);
    const take = (c) => async () => {
      const on = live.get(c.id);
      if (on?.file !== file.url || on.blank) await channels.take(file.url, c.id); // on air already: Restart in the Player plays it again
    };
    return {
      id: file.path,
      title,
      sub,
      tip: [file.name, file.agent && t('onAgent', { agent: file.agent })].filter(Boolean).join('\n'),
      mark: marks.get(file.url) ?? null,
      thumb: () => picture(file.url, kind),
      thumbKey: file.url,
      use: { icon: 'play', label: first ? t('playOn', { channel: first.name }) : t('noChannel'), disabled: !first, run: first && take(first) },
      cue: () => channels.cue(file.url, title),
      menu: () => [
        ...others.map((c) => ({ icon: 'play', label: t('playOn', { channel: c.name }), run: take(c) })),
        ...(SHOWN.has(kind)
          ? [
              ...(lists.length ? ['-', { group: t('playlist.addTo') }, ...lists.map((rec) => ({ icon: 'list', label: nameOfList(rec), run: () => appendTo(rec.id, [file]) }))] : []),
              { icon: 'list', label: t('playlist.new'), run: (anchor) => newPlaylist(anchor, [file], title) },
            ]
          : []),
      ],
      rename: renameOf(file.path, file.name),
      remove: removeOf(file.path),
    };
  }
  const Folder = (path, entry) => ({
    folder: path ? `${path}/${entry.name}` : entry.name,
    title: entry.name,
    sub: entry.agent ? t('folderOn', { agent: entry.agent }) : '',
    menu: () => [{ icon: 'list', label: t('playlist.fromFolder'), run: () => playlistOfFolder(entry) }],
    rename: renameOf(entry.path, entry.name, true),
    remove: removeOf(entry.path, true),
  });

  // ── playlists ──
  let lists = []; // [{ id, name, url, cues, loop }]
  const provider = () => contributions('media.playlists')[0] ?? null;
  const call = (op, arg) => {
    const request = provider()?.[op];
    return request ? ctx.bus.request(request, arg) : Promise.reject(new Error(t('playlist.noService')));
  };
  const nameOfList = (rec) => rec.name || rec.id;
  const kindOf = (file) => mediaKindOfFile(file.name);
  /** The cue a file becomes in a playlist: it goes on at its end, with a length, an image the default and a video its own. */
  const cueIn = async (file, seconds = null) => {
    const cue = channels.cue(file.url);
    const duration = Number(seconds);
    return {
      ...cue,
      continue: 'end',
      duration: duration > 0 ? duration : kindOf(file) === 'image' ? DEFAULT_IMAGE_SECONDS : (await probeDuration(file.url)) || undefined,
    };
  };
  /** Make a playlist that loops; `list` holds files, or `{ file, duration }`. */
  async function makePlaylist(name, list) {
    const base = String(name ?? '').replace(/\.(m3u8?|rundown\.json)$/i, '').trim().slice(0, 80);
    if (!base) return;
    if (!list.length) return void ctx.toast(t('playlist.nothing'), 'warn');
    const cues = await Promise.all(list.map((x) => (x.file ? cueIn(x.file, x.duration) : cueIn(x))));
    const made = await call('create', { name: base, loop: true, cues });
    ctx.toast(t('playlist.made', { name: made.name, n: made.n }), 'info');
  }
  async function newPlaylist(anchor, list, value) {
    if (!list.length) return void ctx.toast(t('playlist.nothing'), 'warn');
    await makePlaylist(await ctx.ui.promptPopover(anchor, { label: t('playlist.name'), value, okLabel: t('playlist.create'), cancelLabel: t('cancel') }), list);
  }
  const playlistOfFolder = async (dir) => makePlaylist(dir.name, (await files.list(dir.path)).filter((x) => !isDir(x) && SHOWN.has(kindOf(x))).sort(byName));
  const importM3u = async (entry) => {
    const items = (await loadPlaylist(entry.url)).map((x) => ({ file: { name: urlName(x.url), url: x.url }, duration: x.duration }));
    await makePlaylist(playlistTitle(entry.name), items.filter((x) => SHOWN.has(kindOf(x.file))));
  };
  async function appendTo(id, list) {
    for (const file of list) await call('append', { ...(await cueIn(file)), list: id });
    ctx.toast(t('playlist.added', { name: nameOfList(lists.find((rec) => rec.id === id) ?? { id }), n: list.length }), 'info');
  }

  /** A playlist's picture: its icon, with its length once it is in view (a video without a length of its own is looked at). */
  function listPicture(rec) {
    const box = mediaThumb('', { icon: 'list' });
    const badge = ctx.ui.h('span', { class: 'md-badge', hidden: true });
    box.append(badge);
    whenSeen(box, async () => {
      const seconds = await loadPlaylist(rec.url).then((items) => playlistSeconds(items, { probe: probeDuration })).catch(() => 0);
      badge.textContent = formatLength(seconds);
      badge.hidden = !seconds;
    });
    return box;
  }
  const Playlist = (rec) => ({
    id: `playlist:${rec.id}`,
    title: nameOfList(rec),
    sub: [t('playlist.items', { n: rec.cues }), rec.loop === true && t('playlist.loops')].filter(Boolean).join(' · '),
    tip: `${nameOfList(rec)}\n${t('playlist.hint')}`,
    thumb: () => listPicture(rec),
    thumbKey: `${rec.url} ${rec.cues}`,
    drop: (cue) => (cue?.item === 'media.media' && typeof cue.value === 'string' && cue.value ? appendTo(rec.id, [{ name: urlName(cue.value), url: cue.value }]) : undefined),
    remove: { label: t('playlist.delete'), run: () => call('remove', { id: rec.id }) },
  });
  const M3u = (entry) => ({
    id: entry.path,
    title: entry.name,
    sub: t('playlist.m3u'),
    thumb: () => mediaThumb('', { icon: 'list' }),
    use: { icon: 'list', label: t('playlist.import'), run: () => importM3u(entry) },
    rename: renameOf(entry.path, entry.name),
    remove: removeOf(entry.path),
  });

  // ── downloads that are running: each is a file of this folder soon ──
  const jobs = ctx.kv.map(`${JOB_PREFIX}*`, (id, job) => {
    if (isJobActive(job)) library.redraw(`job:${id}`); // a progress tick changes that row alone
    else library.redraw(); // it came or went: the list itself changed
  });
  const Download = (job) => ({ id: `job:${job.id}`, title: job.title, sub: t(`online.stage.${job.stage}`), thumb: () => mediaThumb('', { icon: 'download' }), progress: job.progress });
  const running = () => [...jobs.values()].filter(isJobActive).sort((a, b) => a.createdAt - b.createdAt);

  // ── the library ──
  let here = []; // the files of the folder that was listed last
  async function upload(list, path) {
    const known = new Set(here.map((x) => x.name));
    let done = 0;
    let replaced = 0;
    for (const file of list) {
      if (!isMediaFile(file.name) && !isM3uFile(file.name)) continue;
      try {
        await files.upload(file, inStore(path));
        done++;
        if (known.has(file.name)) replaced++; // no question: the toast tells how many
      } catch (err) {
        ctx.toast(t('error', { error: err.message }), 'error');
      }
    }
    if (!done) return;
    ctx.toast(t('uploaded', { n: done }), 'info');
    if (replaced) ctx.toast(t('overwriteDone', { n: replaced }), 'info');
    library.changed();
  }

  library.provide({
    empty: t('empty'),
    async list(path) {
      const found = await files.list(inStore(path)).catch((err) => {
        if (err.status === 404) return []; // no media yet, or a folder that was deleted meanwhile
        throw err;
      });
      const all = found.map((x) => ({ ...x, path: `${inStore(path)}/${x.name}` })).sort(byName);
      const shown = all.filter((x) => !isDir(x) && isMediaFile(x.name)); // this answer's own: `here` may be another folder's by the time it is redrawn
      here = shown;
      const dirs = all.filter(isDir);
      const m3us = all.filter((x) => !isDir(x) && isM3uFile(x.name));
      const staticEntries = cachedByVersion(() => {
        const marks = liveMarks();
        return [
          ...(path ? [] : lists.map(Playlist)),
          ...dirs.map((x) => Folder(path, x)),
          ...m3us.map(M3u),
          ...shown.map((x) => File(x, { marks })),
        ];
      });
      return { entries: () => [...(path ? [] : running().map(Download)), ...staticEntries()] };
    },
    async search(query) {
      const words = fold(query).split(/\s+/);
      const { items = [] } = (await ctx.bus.request('media/@suggest', { q: query, limit: MOST })) ?? {};
      const found = items.map((x) => ({ name: x.label, url: x.value, folder: x.hint, path: `${inStore(x.hint)}/${x.label}` }));
      const entries = cachedByVersion(() => {
        const marks = liveMarks();
        return [
          ...lists.filter((rec) => words.every((w) => fold(nameOfList(rec)).includes(w))).map(Playlist),
          ...found.map((x) => File(x, { sub: x.folder, marks })),
        ];
      });
      return { entries };
    },
    tools: [{ icon: 'list', label: t('playlist.fromHere'), run: (anchor, path) => newPlaylist(anchor, here.filter((x) => SHOWN.has(kindOf(x))), path.split('/').pop() || t('playlist.kind')) }],
    upload: { label: t('upload'), hint: t('drop'), accept: 'image/*,video/*,audio/*,.m3u,.m3u8', run: upload },
  });

  const changed = ctx.ui.debounce(library.changed, 350);
  ctx.addDisposer(files.onChange(changed));
  ctx.backend.onChange(library.changed); // the search is the backend's

  // Playlists are rundowns: the provider lists them and says when they change (here, in the Rundown, another station).
  let reads = 0;
  const readLists = ctx.ui.debounce(async () => {
    const run = ++reads;
    const res = await call('list', { media: true }).catch(() => null);
    if (run !== reads) return;
    lists = Array.isArray(res?.items) ? res.items : [];
    touched();
  }, 60);
  let offProvider = [];
  let followed = null;
  function followProvider() {
    const api = provider();
    if (JSON.stringify(api) === followed) return;
    followed = JSON.stringify(api);
    for (const off of offProvider) off();
    offProvider = [api?.event && ctx.bus.subscribe(api.event, () => readLists()), api?.ready && ctx.bus.alive(api.ready, (_key, alive) => alive && readLists())].filter(Boolean);
    readLists();
  }
  ctx.onExtensionsChange(followProvider);
  ctx.bus.on('status', (s) => s === 'online' && readLists());
  followProvider();
  return () => {
    reads++;
    changed.cancel();
    readLists.cancel();
  };
}
