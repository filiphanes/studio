/**
 * Shared bits of the lyrics panel: styles and the song-search API.
 */
import { apiFetch } from '@studio/http';

export const CSS = `
.lyr-panel { display:flex; flex-direction:column; height:100%; min-height:0; outline:none; }
.lyr-scroll { flex:1; min-height:0; overflow:auto; }
.lyr-hint { padding:14px 12px; font-size:12px; color:var(--text-faint); }
.lyr-song { padding:4px 8px; border-bottom:1px solid rgba(255,255,255,.035); cursor:pointer; user-select:none; outline:none; }
.lyr-song:hover { background:var(--panel-2); }
.lyr-song:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.lyr-main { min-width:0; }
.lyr-t { font-size:12.5px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.lyr-f { font-size:10.5px; color:var(--text-faint); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.lyr-snip { font-size:10.5px; color:#93c5fd; font-style:italic; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.lyr-folder { display:flex; justify-content:space-between; padding:6px 10px; border-bottom:1px solid rgba(255,255,255,.035); cursor:pointer; font-size:12.5px; }
.lyr-folder:hover { background:var(--panel-2); }
.lyr-fname { color:var(--text); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.lyr-fcount { flex:none; padding-left:8px; color:var(--text-faint); font:11px var(--mono); }
.tb-text.lyr-hdr-title { color:var(--text); font-weight:700; font-size:12px; padding:0 2px; }
.lyr-v { display:flow-root; padding:7px 12px 7px 9px; border-left:3px solid transparent; border-bottom:1px solid rgba(255,255,255,.035);
  cursor:pointer; outline:none; }
.lyr-v:hover { background:var(--panel-2); }
.lyr-v:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.lyr-v .lbl { float:right; margin:2px 0 2px 10px; font:700 10px/1.2 var(--sans); letter-spacing:.06em; text-transform:uppercase; color:var(--text-faint); }
.lyr-v .txt { white-space:pre-line; font-size:14px; line-height:1.45; }
.lyr-v.live { border-left-color:var(--tally); background:color-mix(in srgb, var(--tally) 22%, transparent); }
.lyr-v.live .lbl { color:#fca5a5; }
.lyr-v.live.blanked { border-left-color:var(--warn); background:color-mix(in srgb, var(--warn) 10%, transparent); }
.lyr-v.next { border-left-color:color-mix(in srgb, var(--ok) 60%, transparent); }
/* The virtual blank slide: a low, quiet row — clicking it clears the screen before the first verse. */
.lyr-v.empty { height:26px; padding:0 12px; }
/* Ad-hoc song search in the header: wide enough for a title, but never pushes the transport out. */
.tb-input.lyr-search { flex: 0 1 170px; min-width: 84px; }
/* The promoted transport: NEXT VERSE is the control this panel exists for. Dense, marginless, unmissable. */
.lyr-foot { display:flex; gap:4px; padding:6px 6px 7px; border-top:1px solid var(--border); background:var(--panel); }
.lyr-foot > button { all:unset; box-sizing:border-box; display:flex; align-items:center; justify-content:center; gap:10px;
  height:48px; border-radius:4px; cursor:pointer; font:700 13px/1 var(--sans); letter-spacing:.1em; }
.lyr-foot > button:focus-visible { outline:2px solid #fff; outline-offset:2px; }
.lyr-foot > button.lyr-next { flex:1; min-width:0; background:var(--accent); color:#fff; }
.lyr-foot > button.lyr-next:hover { filter:brightness(1.12); }
.lyr-foot > button.lyr-next .kbd { color:#fff; border-color:rgba(255,255,255,.45); background:rgba(0,0,0,.28); }
.lyr-foot > button.lyr-blank { flex:none; width:132px; color:var(--err); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--err) 55%, transparent); }
.lyr-foot > button.lyr-blank:hover { background:color-mix(in srgb, var(--err) 12%, transparent); }
.lyr-foot > button.lyr-blank.active { background:var(--warn); color:#1a1400; box-shadow:none; }
.lyr-foot > button.lyr-blank.active .kbd { color:#1a1400; border-color:rgba(0,0,0,.35); background:rgba(255,255,255,.18); }
`;

export function lyrics(ctx) {
  ctx.presenter.injectCss('lyrics-panels', CSS);
  const base = '/lyrics/v1';
  return {
    search: (q, limit) => apiFetch(`${base}/search`, { query: { q, limit } }),
    folders: () => apiFetch(`${base}/folders`),
    folder: (folder) => apiFetch(`${base}/folder`, { query: { folder } }),
    // Show-affecting commands run as actions (the backend executes them).
    load: (path) => ctx.actions.run('lyrics.load', path),
    loadAndGo: (path) => ctx.actions.run('lyrics.load', { path, go: 0 }),
  };
}
