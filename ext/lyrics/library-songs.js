/**
 * The Songs folder of the Library (`"contributes": { "shell.library": … }`): the song library, one folder at a time, and its
 * search by title, folder or lyric line (diacritics ignored).
 *
 *  - Using a song loads it into the Song panel, at the empty slide before its first verse; its menu also takes it live at once.
 *  - A song that is selected is the layout's selection, so the Inspector shows its words (inspect-song.js).
 *  - A new song is asked for its title and opens in the editor; the first save makes the file. Song files (the formats in
 *    format.js SONG_EXTENSIONS, and the song libraries in SONG_LIBRARY_EXTENSIONS) go into the open folder, one of the same name is replaced; the backend checks that each reads as verses.
 *  - A rename is the song's title, the file keeps its format and folder; the cues of a renamed song follow it.
 */
import { SONG_KIND, lyrics } from './common.js';
import { SONG_EXTENSIONS, SONG_FILE_RE, SONG_LIBRARY_EXTENSIONS, SONG_LIBRARY_RE } from './format.js';

const UPLOAD_EXTENSIONS = [...new Set([...SONG_EXTENSIONS, ...SONG_LIBRARY_EXTENSIONS])].map((ext) => `.${ext}`).join(',');
const ACCEPT = `${UPLOAD_EXTENSIONS},text/plain,text/markdown,application/json,application/xml,text/xml`;
const LIBRARY_LIST = SONG_LIBRARY_EXTENSIONS.map((ext) => `.${ext}`).join(', ');
const MOST = 120; // songs in one answer to a search

/** The text of a song file: UTF-8 when its bytes are valid UTF-8, else Windows-1250 (older Slovak and Czech files). */
function decodeText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1250').decode(bytes);
  }
}
function toBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}

/** The direct subfolders of `path`, from the flat list of all ("a/b"), each with the songs in it and below it. */
export function subfolders(folders, path) {
  const base = path ? `${path}/` : '';
  const counts = new Map();
  for (const { folder, count } of folders) {
    const rest = folder?.startsWith(base) ? folder.slice(base.length) : '';
    if (!rest) continue; // elsewhere, or the open folder itself
    const [name] = rest.split('/');
    counts.set(name, (counts.get(name) ?? 0) + (Number(count) || 0));
  }
  return [...counts].map(([name, count]) => ({ name, path: base + name, count })).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

export function mount(_el, ctx, library) {
  const { t } = ctx;
  const L = lyrics(ctx);
  let live = null; // lyrics/live
  const onAir = () => (live?.visible ? (live.path ?? null) : null);

  const remove = (path, label) => ({ label, run: () => L.remove(path) });
  const Folder = (f) => ({
    folder: f.path,
    title: f.name,
    badge: { text: String(f.count) },
    rename: { label: t('songs.renameFolder'), save: async (name) => `folder:${(await L.rename(f.path, name)).path}` },
    remove: remove(f.path, t('songs.deleteFolder')),
  });
  const Song = (s, { folder = false } = {}) => ({
    id: s.path,
    title: s.title,
    sub: folder ? s.folder : '',
    snippet: s.snippet ? `“${s.snippet}”` : '',
    mark: onAir() === s.path ? 'live' : null,
    cue: () => ({ item: 'lyrics.song', value: s.path, title: s.title }),
    use: { icon: 'lyrics', label: t('songs.load'), run: () => L.load(s.path) },
    select: () => ctx.selection.set({ kind: SONG_KIND, id: s.path }),
    menu: () => [
      { icon: 'play', label: t('songs.loadAndGo'), run: () => L.loadAndGo(s.path) },
      { icon: 'edit', label: t('songs.edit'), run: () => L.edit(s.path) },
    ],
    rename: { label: t('songs.renameSong'), save: async (name) => (await L.rename(s.path, name)).path },
    remove: remove(s.path, t('songs.delete')),
  });

  async function newSong(anchor, path) {
    const typed = await ctx.ui.promptPopover(anchor, { label: t('songs.newTitle'), okLabel: t('songs.newOk'), cancelLabel: t('songs.cancel') });
    const name = String(typed ?? '').trim();
    if (!name) return;
    const file = `${path ? `${path}/` : ''}${name}.txt`;
    if ((await L.open(file, { create: true })).base != null) return void ctx.toast(t('songs.exists', { title: name }), 'warn');
    L.edit(file, { create: true });
  }

  async function upload(files, folder) {
    const done = [];
    for (const file of files) {
      try {
        if (!SONG_FILE_RE.test(file.name) && !SONG_LIBRARY_RE.test(file.name)) throw new Error(t('songs.uploadType', { extensions: LIBRARY_LIST }));
        const bytes = new Uint8Array(await file.arrayBuffer());
        const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
        const binary = SONG_LIBRARY_RE.test(file.name) && (!file.name.toLowerCase().endsWith('.vpc') || isZip);
        const res = binary
          ? await L.importFile({ folder, name: file.name, data: toBase64(bytes) })
          : await L.upload({ folder, name: file.name, text: decodeText(bytes) });
        if (res?.songs?.length) done.push(...res.songs);
        else done.push(res);
      } catch (err) {
        ctx.toast(t('songs.uploadFailed', { name: file.name, error: err.message }), 'error');
      }
    }
    const where = folder || t('songs.rootFolder');
    if (done.length) ctx.toast(done.length === 1 ? t('songs.uploadedOne', { title: done[0].title, folder: where }) : t('songs.uploaded', { n: done.length, folder: where }), 'info');
    library.changed();
  }

  library.provide({
    view: 'rows',
    empty: t('songs.empty'),
    async list(path) {
      const [folders, songs] = await Promise.all([L.folders(), L.folder(path)]);
      return { entries: () => [...subfolders(folders ?? [], path).map(Folder), ...(songs ?? []).map((s) => Song(s))] };
    },
    async search(query) {
      const found = await L.search(query, MOST);
      const songs = found?.results ?? [];
      const reading = !songs.length && found?.indexed < found?.total;
      return { entries: () => songs.map((s) => Song(s, { folder: true })), note: reading ? t('noMatchesIndexing', { done: found.indexed, total: found.total }) : '' };
    },
    tools: [{ icon: 'plus', label: t('songs.new'), make: true, run: newSong }],
    upload: { label: t('songs.uploadBtn'), hint: t('songs.dropHint'), accept: ACCEPT, run: upload },
  });

  // Something was added, renamed or deleted, here or elsewhere; or the backend is there again.
  const changed = ctx.ui.debounce(library.changed, 120);
  for (const event of ['changed', 'renamed', 'deleted']) ctx.bus.subscribe(`event/lyrics/${event}`, changed);
  ctx.backend.onChange(library.changed);
  ctx.kv.watch('lyrics/live', (_key, value) => {
    const before = onAir();
    live = value ?? null;
    if (onAir() !== before) library.redraw();
  });
  return () => changed.cancel();
}
