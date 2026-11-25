/**
 * Shared bits of the lyrics panel: styles and the song-search API.
 */
import { apiFetch } from '@studio/http';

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
.tb-text.lyr-hdr-title { color:var(--text); font-weight:700; font-size:13px; padding:0 2px; }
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
.tb-input.lyr-search { flex: 0 1 170px; min-width: 84px; }
/* The promoted transport: NEXT VERSE is the control this panel exists for. Dense, marginless, unmissable. */
.lyr-foot { display:flex; gap:1px; padding:4px 4px 5px; border-top:1px solid var(--border); background:var(--panel); }
.lyr-foot > button { box-sizing:border-box; display:flex; align-items:center; justify-content:center; gap:9px;
  height:46px; border-radius:0; cursor:pointer; font:700 13px/1 var(--sans); letter-spacing:.1em; }
.lyr-foot > button:focus-visible { outline:2px solid #fff; outline-offset:2px; }
.lyr-foot > button.lyr-next { flex:1; min-width:0; background:var(--accent); color:#fff; }
.lyr-foot > button.lyr-next:hover { background:color-mix(in srgb, var(--accent) 80%, #fff); }
.lyr-foot > button.lyr-next .kbd { color:#fff; border-color:rgba(255,255,255,.45); background:rgba(0,0,0,.28); }
.lyr-foot > button.lyr-blank { flex:none; width:128px; color:var(--err); background:transparent; }
.lyr-foot > button.lyr-blank:hover { background:color-mix(in srgb, var(--err) 12%, transparent); }
.lyr-foot > button.lyr-blank.active { background:var(--warn); color:#1a1400; border-color:var(--warn); }
.lyr-foot > button.lyr-blank.active .kbd { color:#1a1400; border-color:rgba(0,0,0,.35); background:rgba(255,255,255,.18); }
`;

const put = (ctx, key, value) => ctx.kv.put(key, value).catch((err) => ctx.toast?.(ctx.t('error', { error: err.message }), 'error'));

export function lyrics(ctx) {
  ctx.presenter.injectCss('lyrics-panels', CSS);
  const base = '/lyrics/v1';
  return {
    search: (q, limit) => apiFetch(`${base}/search`, { query: { q, limit } }),
    folders: () => apiFetch(`${base}/folders`),
    folder: (folder) => apiFetch(`${base}/folder`, { query: { folder } }),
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
