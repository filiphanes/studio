/**
 * Shared bits of the lyrics panel: styles and the song-search API.
 */

export const CSS = `
.lyr-panel { display:flex; flex-direction:column; height:100%; min-height:0; outline:none; }
.lyr-scroll { flex:1; min-height:0; overflow:auto; }
.lyr-hint { padding:10px 8px; font-size:13px; color:var(--text-faint); }
.lyr-song { padding:3px 7px; border-bottom:1px solid rgba(255,255,255,.035); cursor:pointer; user-select:none; outline:none; }
.lyr-song:hover { background:var(--panel-2); }
.lyr-song:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.lyr-main { min-width:0; }
.lyr-t { font-size:13px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.lyr-f { font-size:11px; color:var(--text-faint); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.lyr-snip { font-size:11px; color:var(--accent); font-style:italic; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.lyr-folder { display:flex; justify-content:space-between; padding:5px 8px; border-bottom:1px solid rgba(255,255,255,.035); cursor:pointer; font-size:13px; }
.lyr-folder:hover { background:var(--panel-2); }
.lyr-fname { color:var(--text); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.lyr-fcount { flex:none; padding-left:8px; color:var(--text-faint); font:12px var(--mono); }
/* The loaded song: a fixed heading above the verse list, so the operator always knows what is loaded. */
.lyr-head { display:flex; align-items:center; gap:1px; flex:none; padding:5px 9px 6px; border-bottom:1px solid var(--border);
  background:var(--panel); font:700 13.5px/1.3 var(--sans); color:var(--text); white-space:nowrap; overflow:hidden; }
.lyr-title { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; }
.lyr-head.empty { color:var(--text-faint); font-weight:600; }
/* A compact single-item tally: red = on air elsewhere, amber = the output is blanked. Clicking returns. */
.lyr-tally { flex:none; max-width:46%; height:18px; padding:0 5px; border:1px solid var(--tally); border-radius:0;
  background:var(--tally); color:#fff; font:700 10px/1 var(--sans); letter-spacing:.07em; text-transform:uppercase;
  white-space:nowrap; overflow:hidden; text-overflow:ellipsis; cursor:pointer; }
.lyr-tally:hover { border-color:color-mix(in srgb, var(--tally) 78%, #fff); background:color-mix(in srgb, var(--tally) 84%, #fff); }
.lyr-tally:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.lyr-tally.blank { border-color:var(--warn); background:var(--warn); color:#1a1400; }
.lyr-tally.blank:hover { border-color:color-mix(in srgb, var(--warn) 78%, #fff); background:color-mix(in srgb, var(--warn) 84%, #fff); }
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
/* The promoted transport lives in the pane header: NEXT and BLANK are the controls this panel exists for. */
.tb-btn.lyr-next-hdr { background:var(--accent); color:#fff; padding:0 10px; }
.tb-btn.lyr-next-hdr:hover { background:color-mix(in srgb, var(--accent) 80%, #fff); color:#fff; }
.tb-btn.lyr-blank-hdr { color:var(--err); }
.tb-btn.lyr-blank-hdr:hover { background:color-mix(in srgb, var(--err) 12%, transparent); color:var(--err-text); }
.tb-btn.lyr-blank-hdr.active { background:var(--warn); color:#1a1400; }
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
          const r = await request('lyrics.search', { q: text, limit });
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
    search: (q, limit) => ctx.bus.request('lyrics.search', { q, limit }),
    folders: () => ctx.bus.request('lyrics.folders'),
    folder: (folder) => ctx.bus.request('lyrics.folder', folder),
    // State is the interface: loading a song and taking a verse are parameter writes the backend applies
    // (KV order is kept, so the song is loaded before its first verse is taken).
    load: (path) => put(ctx, 'lyrics.song', path),
    loadAndGo: async (path) => {
      await put(ctx, 'lyrics.song', path);
      await put(ctx, 'lyrics.index', 0);
    },
    take: (index) => put(ctx, 'lyrics.index', index),
  };
}
