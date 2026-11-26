/**
 * Lyrics Library panel (./LyricsLibrary): the whole LenVerse song library.
 *
 *  - Header: search (title, folder, lyric line; diacritics ignored) and chevron-left back to folders while one is open.
 *  - Without a query: browse by folder.
 *  - Click loads the song into the Verses panel; double-click loads it and goes live.
 *  - Song order lives in the Rundown; this panel is for ad-hoc songs and browsing.
 */
export const icon = 'library'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)
import { lyrics } from '../common.js';

export function mount(el, ctx) {
  const { van, t } = ctx;
  const { debounce } = ctx.ui;
  const { div, span } = van.tags;
  const L = lyrics(ctx);

  const query = van.state(ctx.state.get().query ?? '');
  const results = van.state(null); // search response
  const folders = van.state([]);
  const folder = van.state(ctx.state.get().folder ?? null);
  const folderSongs = van.state([]);
  const online = van.state(ctx.backend.online);
  ctx.backend.onChange((up) => (online.val = up));

  // A rejected request with a `code` is the backend answering with an error (surfaced to the caller); without
  // one the bus or the backend is down, which the shared offline state above already shows.
  const call = async (fn) => {
    try {
      return await fn();
    } catch (err) {
      if (err.code) throw err; // the backend answered with an error (an HTTP problem status)
      return null;
    }
  };
  const arr = (res, fallback = []) => (Array.isArray(res) ? res : fallback);
  const loadFolders = async () => (folders.val = arr(await call(() => L.folders())));
  const openFolder = async (f) => {
    folder.val = f;
    ctx.state.set({ folder: f });
    syncBack();
    folderSongs.val = f ? arr(await call(() => L.folder(f))) : [];
  };
  const search = debounce(async (q) => {
    ctx.state.set({ query: q });
    results.val = q.trim() ? await call(() => L.search(q, 120)) : null;
  }, 140);

  const Song = (s) =>
    div(
      {
        class: 'lyr-song',
        tabindex: '0',
        title: t('library.songTitle', { path: `${s.folder}/${s.title}` }),
        draggable: 'true', // drag into the Rundown to make it a cue
        ondragstart: (e) => ctx.ui.cueDrag(e, { item: 'lyrics.song', value: s.path, title: s.title }),
        onclick: () => L.load(s.path),
        ondblclick: () => L.loadAndGo(s.path),
        onkeydown: (e) => e.key === 'Enter' && L.load(s.path),
      },
      div({ class: 'lyr-main' }, div({ class: 'lyr-t' }, s.title), s.snippet ? div({ class: 'lyr-snip' }, `“${s.snippet}”`) : div({ class: 'lyr-f' }, s.folder || '—')),
    );

  van.add(
    el,
    div(
      { class: 'lyr-panel' },
      div({ class: 'lyr-scroll' }, () => {
        if (!online.val) return div({ class: 'lyr-hint' }, t('common.backendDown'));
        if (query.val.trim()) {
          const r = results.val;
          if (!r) return div({ class: 'lyr-hint' }, '…');
          if (!r.results.length) return div({ class: 'lyr-hint' }, r.indexed < r.total ? t('noMatchesIndexing', { done: r.indexed, total: r.total }) : t('noMatches'));
          return div({}, r.results.map(Song));
        }
        if (folder.val) return div({}, folderSongs.val.map(Song));
        return div(
          {},
          folders.val.map((f) => div({ class: 'lyr-folder', onclick: () => openFolder(f.folder) }, span({ class: 'lyr-fname' }, f.folder || '—'), span({ class: 'lyr-fcount' }, String(f.count)))),
        );
      }),
    ),
  );

  // ── header ──
  // Back before the search, like the Media panel: navigation, then filters.
  const back = ctx.header.addButton({ icon: 'chevronLeft', title: t('library.back'), onClick: () => openFolder(null) });
  const searchBox = ctx.header.addInput({
    value: query.val,
    type: 'search',
    placeholder: t('library.search'),
    title: t('library.search'),
    onInput: (v) => {
      query.val = v;
      syncBack();
      search(v);
    },
    onSubmit: (v) => search(v),
  });
  function syncBack() {
    back.el.hidden = !folder.val || !!query.val.trim();
    back.setLabel(folder.val ?? '');
  }
  syncBack();
  ctx.commands.define({ id: 'lyrics.searchSongs', scope: 'panel', keys: ['/'] });
  ctx.commands.handle('lyrics.searchSongs', () => searchBox.focus());

  ctx.bus.on('status', (s) => s === 'online' && loadFolders());
  loadFolders();
  if (folder.val) openFolder(folder.val);
  if (query.val) search(query.val);
  return () => search.cancel();
}
