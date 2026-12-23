/**
 * Shared bits of the lyrics panels: styles, the song-search API and the library's requests.
 */

/** The selection kind of a song (`id`: its path), which the Inspector opens in inspect/song.js. */
export const SONG_KIND = 'lyrics.song';

export const CSS = `
.lyr-panel { outline:none; }
.lyr-song { display:flex; align-items:stretch; gap:4px; padding:0 0 0 7px; min-height:max(28px, var(--target)); border-bottom:1px solid rgba(255,255,255,.035); cursor:pointer; user-select:none; -webkit-user-select:none; outline:none; }
.lyr-song .lyr-main { flex:1; align-self:center; padding:3px 0; }
/* a row's buttons (edit, "+ to the rundown"): squares as tall as the row; quiet until the row is hovered or focused, always there for touch and keyboard. */
.lyr-add { flex:none; width:auto; min-width:28px; height:auto; aspect-ratio:1; padding:0; justify-content:center; color:var(--text-faint); background:transparent; }
/* under the search: the open folder's path from the top level (an icon), every segment a way back */
.lyr-crumbs { flex:none; display:flex; align-items:center; flex-wrap:wrap; gap:0 2px; padding:3px 4px; border-bottom:1px solid var(--border); font-size:12px; }
.lyr-root { width:max(24px, var(--target)); height:max(22px, var(--target)); color:var(--text-dim); background:transparent; }
.lyr-crumb { min-width:0; max-width:100%; padding:2px 3px; border:0; background:transparent; color:var(--text-dim); font:inherit; cursor:pointer;
  overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
button.lyr-crumb:hover, button.lyr-crumb:focus-visible { color:var(--text); background:var(--panel-2); }
button.lyr-crumb:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.lyr-crumb.current { color:var(--text); font-weight:600; cursor:default; }
.lyr-crumb-sep { color:var(--text-faint); }
.lyr-song:hover .lyr-add, .lyr-song:focus-within .lyr-add { color:var(--text); }
.lyr-add:hover { background:var(--header-2); }
/* song files dragged over the Songs list: the whole list is the drop target */
.lyr-songs { position:relative; }
.lyr-songs.lyr-dropping::after { content:attr(data-drop-hint); position:absolute; inset:4px; z-index:5; display:grid; place-items:center;
  border:2px dashed var(--accent); background:color-mix(in srgb, var(--accent) 14%, var(--bg)); color:var(--text);
  font:600 13px var(--sans); pointer-events:none; }
.lyr-songs.lyr-uploading .sc-scroll { opacity:.6; }
.lyr-song:hover { background:var(--panel-2); }
.lyr-song:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.lyr-main { min-width:0; }
.lyr-t { font-size:13px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.lyr-f { font-size:11px; color:var(--text-faint); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.lyr-snip { font-size:11px; color:var(--accent); font-style:italic; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.lyr-folder { display:flex; gap:6px; align-items:center; min-height:max(28px, var(--target)); box-sizing:border-box; padding:0 8px 0 7px; border-bottom:1px solid rgba(255,255,255,.035); cursor:pointer; font-size:13px; }
.lyr-folder:hover { background:var(--panel-2); }
.lyr-fico { flex:none; display:grid; place-items:center; color:var(--text-faint); }
.lyr-fico .sc-ico { width:12px; height:12px; }
.lyr-fname { flex:1; min-width:0; color:var(--text); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.lyr-fcount { flex:none; padding-left:8px; color:var(--text-faint); font:12px var(--mono); }
/* The loaded song: a fixed heading above the verse list, so the operator always knows what is loaded. */
.lyr-head { display:flex; align-items:center; gap:1px; flex:none; padding:5px 9px 6px; border-bottom:1px solid var(--border);
  background:var(--panel); font:700 13.5px/1.3 var(--sans); color:var(--text); white-space:nowrap; overflow:hidden; }
.lyr-title { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; }
.lyr-head.empty { color:var(--text-faint); font-weight:600; }
.lyr-edit { flex:none; width:max(24px, var(--target)); height:max(20px, var(--target)); margin:-2px -5px -3px 4px; padding:0; justify-content:center; color:var(--text-dim); background:transparent; }
.lyr-edit:hover { color:var(--text); background:var(--header-2); }
.lyr-edit[hidden] { display:none; }
/* A compact single-item tally, amber while the output is blanked (no red "on air elsewhere" variant). Clicking
   returns to the blanked song. */
.lyr-tally { flex:none; max-width:46%; height:18px; padding:0 5px; border:1px solid var(--warn); border-radius:0;
  background:var(--warn); color:var(--on-warn); font:700 10px/1 var(--sans); letter-spacing:.07em; text-transform:uppercase;
  white-space:nowrap; overflow:hidden; text-overflow:ellipsis; cursor:pointer; }
.lyr-tally:hover { border-color:color-mix(in srgb, var(--warn) 78%, #fff); background:color-mix(in srgb, var(--warn) 84%, #fff); }
.lyr-tally:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.lyr-tally[hidden] { display:none; }
.lyr-v { display:flow-root; padding:5px 9px 5px 7px; border-left:3px solid transparent; border-bottom:1px solid rgba(255,255,255,.035);
  cursor:pointer; outline:none; }
.lyr-v:hover { background:var(--panel-2); }
.lyr-v:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.lyr-v .lbl { float:right; margin:2px 0 2px 9px; font:700 10px/1.2 var(--sans); letter-spacing:.06em; text-transform:uppercase; color:var(--text-faint); }
.lyr-v .txt { white-space:pre-line; font-size:14.5px; line-height:1.4; }
.lyr-v.live { border-left-color:var(--tally); background:color-mix(in srgb, var(--tally) 22%, transparent); }
.lyr-v.live .lbl { color:var(--err-text); }
.lyr-v.live.blanked { border-left-color:var(--warn); background:color-mix(in srgb, var(--warn) 10%, transparent); }
.lyr-v.next { border-left-color:color-mix(in srgb, var(--ok) 60%, transparent); }
/* The virtual blank slide: a low, quiet row — clicking it clears the screen before the first verse. */
.lyr-v.empty { height:24px; padding:0 10px; }
/* Ad-hoc song search in the header: wide enough for a title, but never pushes the transport out. */
.sc-input.lyr-search { flex: 0 1 170px; min-width: 84px; }
`;

/**
 * Autocomplete options for the lyrics search endpoint, shared by the Lyrics panels and the Rundown Cue
 * editor (which scopes the translator to this extension's catalog). `request` defaults to the panel's bus.
 */
export function songSearch(ctx, { request = ctx.bus.request, t = ctx.t, limit = 12 } = {}) {
  let timer = 0;
  let seq = 0;
  return (q) =>
    new Promise((resolve) => {
      const text = String(q).trim();
      clearTimeout(timer);
      if (!text) return resolve([]);
      const me = ++seq;
      timer = setTimeout(async () => {
        try {
          const r = await request('lyrics/@search', { q: text, limit });
          if (me !== seq) return;
          const results = Array.isArray(r?.results) ? r.results : [];
          resolve(
            results.length
              ? results.map((s) => ({ value: s.path, label: s.title, hint: s.folder, title: s.snippet ? `${s.path}\n${s.snippet}` : s.path }))
              : [{ label: r?.indexed < r?.total ? t('noMatchesIndexing', { done: r.indexed, total: r.total }) : t('noMatches'), disabled: true }],
          );
        } catch {
          if (me === seq) resolve([{ label: t('common.backendDown'), disabled: true }]);
        }
      }, 180);
    });
}

const put = (ctx, key, value) => ctx.kv.put(key, value).catch((err) => ctx.toast?.(ctx.t('error', { error: err.message }), 'error'));

export function lyrics(ctx) {
  ctx.ui.injectCss('lyrics-panels', CSS);
  return {
    search: (q, limit) => ctx.bus.request('lyrics/@search', { q, limit }),
    folders: () => ctx.bus.request('lyrics/@folders'),
    folder: (folder) => ctx.bus.request('lyrics/@folder', folder),
    upload: (song) => ctx.bus.request('lyrics/@upload', song), // { folder, name, text } → { path, title, folder, verses }
    rename: (path, name) => ctx.bus.request('lyrics/@rename', { path, name }), // a song's title (its extension stays) or a folder → { path, from }
    retitle: (path, title) => ctx.bus.request('lyrics/@rename', { path, title, create: true }), // the title in the file too → the song as open() gives it, `was`: its base before
    remove: (path) => ctx.bus.request('lyrics/@delete', { path }), // a song, or a folder and its songs
    open: (path, { create = false } = {}) => ctx.bus.request('lyrics/@open', { path, create }), // a song as text to edit
    save: (song) => ctx.bus.request('lyrics/@save', song), // { path, text, base, force? } → the song as open() gives it
    /** Edit a song in the Inspector, at a verse; `create`: a new song, whose file the first save makes. */
    edit: (path, { verse = null, create = false } = {}) => {
      ctx.selection.set({ kind: SONG_KIND, id: path, verse, create, asked: performance.now() });
      const missing = () => ctx.toast?.(ctx.t('editor.noInspector'), 'warn');
      if (!ctx.commands.run('open.shell/inspector')) return missing(); // a panel page has no other panels
      setTimeout(() => document.querySelector('.lyr-ed') ?? missing(), 3000); // a locked layout adds none
    },
    // State is the interface: loading a song and taking a verse are parameter writes the backend applies
    // (KV order is kept, so the song is loaded before its first verse is taken).
    load: (path) => put(ctx, 'lyrics/song', path),
    loadAndGo: async (path) => {
      await put(ctx, 'lyrics/song', path);
      await put(ctx, 'lyrics/index', 0);
    },
    take: (index) => put(ctx, 'lyrics/index', index),
  };
}
