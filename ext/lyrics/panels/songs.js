/**
 * Songs panel: the whole song library.
 *
 *  - Header: search (title, folder, lyric line; diacritics ignored).
 *  - Below it, inside a folder, its path: a folder icon opens the top level, each segment its folder.
 *  - Without a query: one level at a time, its folders (folder icon, song count) then its songs, with no headings.
 *  - With a query: the matching songs, each with the folder it lives in.
 *  - Click loads the song into the Song panel; double-click loads it and goes live; + adds it to the end of the
 *    Rundown open in this layout (the same cue a drag makes). The row's context menu (right-click, a long press)
 *    offers those two, then Edit lyrics… (the Inspector's song editor), Rename (the title, in its row: Enter or
 *    leaving the field renames, Escape leaves it as it was; the file keeps its format and folder) and Delete (a second click confirms).
 *    A folder's menu renames or deletes it. Rundown cues of a renamed song follow it.
 *  - New song (header, or an empty folder) asks for a title and opens the editor; the first save makes the file.
 *  - Upload (files dropped on the list, or the button of an empty folder) adds .txt/.md/.xml/.json song files to
 *    the open folder; a file of the same name is replaced. The backend checks that each file reads as verses.
 *  - Song order lives in the Rundown; this panel is for ad-hoc songs and browsing.
 */
export const icon = 'lyrics'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'browse';
import { lyrics } from '../common.js';

export function mount(el, ctx) {
  const { van, t } = ctx;
  const { debounce, cx } = ctx.ui;
  const { div, span, input, nav, button } = van.tags;
  const L = lyrics(ctx);

  const query = van.state(ctx.state.get().query ?? '');
  const searching = van.derive(() => !!query.val.trim()); // what the views follow: a keystroke draws nothing, its results do
  const results = van.state(null); // search response
  const folders = van.state([]); // [{ folder, count }] every folder, flat
  const level = van.state(ctx.state.get().folder ?? null); // the open folder, null at the root
  const songs = van.state([]); // the songs of the open folder
  const online = van.state(ctx.backend.online);
  ctx.backend.onChange((up) => (online.val = up));

  // A rejected request is the backend answering with an error (surfaced to the caller), unless nobody answered
  // (`offline`, `timeout`: the bus or the backend is down, which the shared offline state above already shows).
  const answered = (err) => err?.code && err.code !== 'offline' && err.code !== 'timeout';
  const call = async (fn) => {
    try {
      return await fn();
    } catch (err) {
      if (answered(err)) throw err;
      return null;
    }
  };
  const arr = (res, fallback = []) => (Array.isArray(res) ? res : fallback);
  const error = van.state(null); // a backend error while loading (a bus outage shows as offline instead)
  let naming = false; // a name is typed in its row: drawing the list again would take the field away
  let stale = false; // what came meanwhile is loaded when it is done
  const load = async (fn, set) => {
    try {
      const list = arr(await fn());
      if (naming) return void (stale = true);
      set(list);
      error.val = null;
    } catch (err) {
      if (naming) stale = true;
      else if (answered(err)) error.val = err.message;
    }
  };
  /** The same list again leaves the rows as they are. */
  const put = (state, list) => JSON.stringify(state.val) === JSON.stringify(list) || (state.val = list);
  const loadFolders = () => load(() => L.folders(), (v) => put(folders, v));
  const loadSongs = () => load(() => L.folder(level.val ?? ''), (v) => put(songs, v));
  const openLevel = (path) => {
    level.val = path || null;
    ctx.state.set({ folder: level.val });
    loadSongs();
  };

  /** The open folder as path segments, the last is where the list is; an icon stands for the top level (the panel itself). */
  const Crumbs = () => {
    const parts = level.val.split('/');
    const crumbs = parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join('/') }));
    return nav(
      { class: 'lyr-crumbs', 'aria-label': t('songs.path') },
      ctx.ui.IconBtn({ class: 'lyr-root', icon: 'folder', title: t('songs.root'), onClick: () => openLevel(null) }),
      crumbs.map((c, i) => {
        const last = i === crumbs.length - 1;
        return [
          span({ class: 'lyr-crumb-sep', 'aria-hidden': 'true' }, '›'),
          last
            ? span({ class: 'lyr-crumb current', 'aria-current': 'location' }, c.name)
            : button({ class: 'lyr-crumb', type: 'button', onclick: () => openLevel(c.path) }, c.name),
        ];
      }),
    );
  };

  /**
   * The direct subfolders of the open level, summed from the flat folder list (folder paths are "a/b"):
   * the folder itself and its deeper descendants collapse into one row per child.
   */
  const subfolders = () => {
    const base = level.val ? `${level.val}/` : '';
    const counts = new Map();
    for (const f of folders.val) {
      if (!f.folder?.startsWith(base)) continue;
      const rest = f.folder.slice(base.length);
      if (!rest) continue; // the open folder itself: its songs are listed below
      const head = rest.split('/')[0];
      counts.set(head, (counts.get(head) ?? 0) + (Number(f.count) || 0));
    }
    return [...counts]
      .map(([name, count]) => ({ name, path: `${base}${name}`, count }))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  };

  const search = debounce(async (q) => {
    ctx.state.set({ query: q });
    if (!q.trim()) return void (results.val = null);
    try {
      const found = await L.search(q, 120);
      if (naming) return void (stale = true);
      put(results, found);
      error.val = null;
    } catch (err) {
      if (naming) return void (stale = true);
      if (answered(err)) error.val = err.message;
      results.val = { results: [], indexed: 0, total: 0 };
    }
  }, 140);

  /** A row's context menu: right-click, a long press on touch, or the menu key (ui-kit contextMenu). */
  const withMenu = (row, items) => (ctx.ui.contextMenu(row, () => (isNaming(row) ? [] : items())), row);
  /** Whether the row's name is being typed: a press in it then neither opens, loads nor takes anything live. */
  const isNaming = (row) => !!row.querySelector('.inline-edit');
  /** A press beside the field, in its own row, leaves it open; one anywhere else ends it (its blur). */
  const keepNaming = (e) => isNaming(e.currentTarget) && !e.target.closest('input') && e.preventDefault();
  const Folder = (f) => {
    const row = div(
      {
        class: 'lyr-folder',
        'data-path': f.path,
        tabindex: '0',
        onmousedown: keepNaming,
        onclick: () => isNaming(row) || openLevel(f.path),
        onkeydown: (e) => e.key === 'Enter' && openLevel(f.path),
      },
      span({ class: 'lyr-fico' }, ctx.ui.iconEl('folder', { size: 12 })),
      span({ class: 'lyr-fname' }, f.name),
      span({ class: 'lyr-fcount' }, String(f.count)),
    );
    return withMenu(row, () => manage({ path: f.path, name: f.name, folder: true }));
  };

  // ── rename and delete (the backend keeps both inside the song library) ──
  const failed = (err) => ctx.toast?.(t('songs.failed', { error: err.message }), 'error');
  /** Rename in the row itself, as it is in the list now: the list may have been drawn again while the menu was open. */
  const rename = (item) => {
    const row = el.querySelector(`${item.folder ? '.lyr-folder' : '.lyr-song'}[data-path="${CSS.escape(item.path)}"]`);
    if (!row) return; // renamed or deleted elsewhere meanwhile
    const host = row.querySelector(item.folder ? '.lyr-fname' : '.lyr-t');
    naming = true;
    ctx.ui.inlineEdit(host, {
      value: item.name,
      label: t(item.folder ? 'songs.renameFolder' : 'songs.renameSong'),
      onCommit: (name) => {
        host.textContent = name; // until the list is loaded again
        saveName(item, name).then((path) => path && path !== item.path || (host.textContent = item.name)); // refused, or the same name after all
      },
      onEnd: (byKey) => {
        naming = false;
        if (byKey) row.focus();
        if (stale) reload();
        stale = false;
      },
    });
    host.querySelector('input').select();
  };
  const saveName = async (item, name) => {
    try {
      const res = await L.rename(item.path, name);
      if (item.folder && level.val && (level.val === item.path || level.val.startsWith(`${item.path}/`))) openLevel(res.path + level.val.slice(item.path.length));
      reload();
      return res.path;
    } catch (err) {
      failed(err);
      return null;
    }
  };
  const remove = async (item) => {
    try {
      await L.remove(item.path);
      reload();
    } catch (err) {
      failed(err);
    }
  };
  const manage = (item) => [
    { icon: 'edit', label: t('songs.rename'), onClick: () => rename(item) },
    { icon: 'trash', label: t(item.folder ? 'songs.deleteFolder' : 'songs.delete'), confirm: true, onClick: () => remove(item) },
  ];

  /** A new song in the open folder: its title, then the editor. The backend refuses a title that is no file name. */
  const newSong = async (anchor) => {
    const typed = await ctx.ui.promptPopover(anchor, { label: t('songs.newTitle'), okLabel: t('songs.newOk'), cancelLabel: t('songs.cancel') });
    const name = String(typed ?? '').trim();
    if (!name) return;
    const path = `${level.val ? `${level.val}/` : ''}${name}.txt`;
    try {
      if ((await L.open(path, { create: true })).base != null) return void ctx.toast?.(t('songs.exists', { title: name }), 'warn');
      L.edit(path, { create: true });
    } catch (err) {
      failed(err);
    }
  };

  /** Append the song to the Rundown as a song cue (ui-kit's cue sink: this panel never names the Rundown). */
  const addToRundown = async (s) => {
    const res = await ctx.ui.addCue({ item: 'lyrics.song', value: s.path, title: s.title });
    if (res) ctx.toast?.(t('songs.added', { title: s.title, rundown: res.rundown ?? '' }), 'info');
    else if (!ctx.ui.canAddCue()) ctx.toast?.(t('songs.noRundown'), 'warn');
  };

  /** One song row. `folder` adds the song's folder line (search results span folders; a folder view does not). */
  const Song = (s, { folder = false } = {}) => {
    const row = div(
      {
        class: 'lyr-song',
        'data-path': s.path,
        tabindex: '0',
        draggable: 'true', // drag into the Rundown to make it a cue
        ondragstart: (e) => (isNaming(row) ? e.preventDefault() : ctx.ui.cueDrag(e, { item: 'lyrics.song', value: s.path, title: s.title })), // typing a name: a drag selects its text
        onmousedown: keepNaming,
        onclick: () => isNaming(row) || L.load(s.path),
        ondblclick: () => isNaming(row) || L.loadAndGo(s.path),
        onkeydown: (e) => e.target === e.currentTarget && e.key === 'Enter' && L.load(s.path),
      },
      div(
        { class: 'lyr-main' },
        div({ class: 'lyr-t' }, s.title),
        s.snippet ? div({ class: 'lyr-snip' }, `“${s.snippet}”`) : null,
        folder && s.folder ? div({ class: 'lyr-f' }, s.folder) : null,
      ),
      // Pressing it does not load the song, and a quick second press does not take it live.
      ctx.ui.IconBtn({
        class: 'lyr-add',
        icon: 'plus',
        title: t('songs.addToRundown'),
        ondblclick: (e) => e.stopPropagation(),
        onClick: (e) => {
          e.stopPropagation();
          addToRundown(s);
        },
      }),
    );
    return withMenu(row, () => [
      { icon: 'play', label: t('songs.loadAndGo'), onClick: () => L.loadAndGo(s.path) },
      { icon: 'plus', label: t('songs.addToRundown'), onClick: () => addToRundown(s) },
      '-',
      { icon: 'edit', label: t('songs.edit'), onClick: () => L.edit(s.path) },
      ...manage({ path: s.path, name: s.title }),
    ]);
  };

  // ── upload: song files into the open folder ──
  const SONG_FILE = /\.(txt|md|xml|json)$/i;
  /** UTF-8 when the bytes are valid UTF-8, else Windows-1250 (older Slovak/Czech song files). */
  const readText = async (file) => {
    const buf = await file.arrayBuffer();
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      return new TextDecoder('windows-1250').decode(buf);
    }
  };
  const uploading = van.state(false);
  async function uploadFiles(list) {
    const files = list.filter((f) => f && f.size >= 0);
    if (!files.length) return;
    const folder = level.val ?? '';
    const where = folder || t('songs.rootFolder');
    uploading.val = true;
    const done = [];
    try {
      for (const file of files) {
        try {
          if (!SONG_FILE.test(file.name)) throw new Error(t('songs.uploadType'));
          done.push(await L.upload({ folder, name: file.name, text: await readText(file) }));
        } catch (err) {
          ctx.toast?.(t('songs.uploadFailed', { name: file.name, error: err.message }), 'error');
        }
      }
    } finally {
      uploading.val = false;
    }
    if (!done.length) return;
    ctx.toast?.(done.length === 1 ? t('songs.uploadedOne', { title: done[0].title, folder: where }) : t('songs.uploaded', { n: done.length, folder: where }), 'info');
    reload();
  }
  const picker = input({
    type: 'file',
    multiple: true,
    accept: '.txt,.md,.xml,.json,text/plain,text/markdown,application/json,application/xml,text/xml',
    hidden: true,
    onchange: (e) => {
      uploadFiles([...e.target.files]);
      e.target.value = ''; // the same file can be picked again
    },
  });
  // Files dragged from the desktop (a song row dragged to the Rundown carries no files and is left alone).
  const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files');
  const dropping = van.state(false);
  let dragDepth = 0;

  van.add(
    el,
    div(
      {
        class: () => cx('sc-view', 'lyr-songs', dropping.val && 'lyr-dropping', uploading.val && 'lyr-uploading'),
        'data-drop-hint': t('songs.dropHint'),
        ondragenter: (e) => {
          if (!hasFiles(e)) return;
          dragDepth++;
          dropping.val = true;
        },
        ondragover: (e) => {
          if (!hasFiles(e)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
        },
        ondragleave: (e) => {
          if (!hasFiles(e)) return;
          dragDepth = Math.max(0, dragDepth - 1);
          if (!dragDepth) dropping.val = false;
        },
        ondrop: (e) => {
          if (!hasFiles(e)) return;
          e.preventDefault();
          dragDepth = 0;
          dropping.val = false;
          uploadFiles([...e.dataTransfer.files]);
        },
      },
      picker,
      // Only inside a folder (the root is the panel itself), and not for search results, which span folders.
      () => (level.val && !searching.val ? Crumbs() : span({ hidden: true })),
      div({ class: 'sc-scroll' }, () => {
        if (!online.val) return ctx.ui.Empty(t('common.backendDown'));
        if (error.val) {
          return div({}, ctx.ui.Banner({ level: 'err' }, error.val), div({ class: 'sc-row-acts' }, ctx.ui.Btn({ label: t('songs.retry'), icon: 'refresh', onClick: () => reload() })));
        }
        if (searching.val) {
          const r = results.val;
          if (!r) return ctx.ui.Empty('…');
          if (!r.results.length) return ctx.ui.Empty(r.indexed < r.total ? t('noMatchesIndexing', { done: r.indexed, total: r.total }) : t('noMatches'));
          return div({}, r.results.map((s) => Song(s, { folder: true })));
        }
        // The folder level on top, then the songs of this folder: one list, the folder icon tells them apart.
        const subs = subfolders();
        if (!subs.length && !songs.val.length) {
          return div(
            {},
            ctx.ui.Empty(t('songs.empty')),
            div(
              { class: 'sc-row-acts' },
              ctx.ui.Btn({ label: t('songs.new'), icon: 'plus', onClick: (e) => newSong(e.currentTarget) }),
              ctx.ui.Btn({ label: t('songs.uploadBtn'), icon: 'upload', title: t('songs.upload'), disabled: uploading.val, onClick: () => picker.click() }),
            ),
          );
        }
        return div({}, subs.map(Folder), songs.val.map((s) => Song(s)));
      }),
    ),
  );

  // ── header ──
  const searchBox = ctx.header.addInput({
    value: query.val,
    type: 'search',
    placeholder: t('songs.search'),
    title: t('songs.search'),
    onInput: (v) => {
      query.val = v;
      search(v);
    },
    onSubmit: (v) => search(v),
  });
  ctx.header.addButton({ icon: 'plus', title: t('songs.new'), onClick: (_e, btn) => newSong(btn.el) });
  ctx.commands.define({ id: 'lyrics.searchSongs', scope: 'panel', keys: ['/'] });
  ctx.commands.handle('lyrics.searchSongs', () => searchBox.focus());

  const reload = () => {
    loadFolders();
    loadSongs();
    if (query.val.trim()) search(query.val);
  };
  ctx.bus.on('status', (s) => s === 'online' && reload());
  // Something was added, renamed or deleted, here or elsewhere: the lists follow.
  const reloadSoon = debounce(() => reload(), 120);
  ctx.bus.subscribe('event/lyrics/changed', reloadSoon);
  ctx.bus.subscribe('event/lyrics/renamed', reloadSoon);
  ctx.bus.subscribe('event/lyrics/deleted', reloadSoon);
  ctx.backend.onChange((up) => up && reload()); // a backend that starts after the panel opened
  reload();
  if (query.val) search(query.val);
  return () => search.cancel();
}
