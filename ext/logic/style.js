/** Styles of the one Logic panel: folding functions, inline row actions, one editor. */
export const CSS = String.raw`
.lg-panel { display:flex; flex-direction:column; height:100%; min-height:0; container-type:inline-size; outline:none; }
.lg-body { flex:1; min-height:0; overflow:auto; }
.lg-list { min-height:100%; }
.lg-list[hidden], .lg-empty[hidden], .lg-help-card[hidden], .lg-fn-body[hidden], .lg-result[hidden], .lg-conflict[hidden], .lg-legacy[hidden] { display:none; }
.lg-empty { flex:1; display:flex; flex-direction:column; align-items:flex-start; gap:8px; padding:16px; }
.lg-hint { max-width:40em; font-size:13px; line-height:1.45; color:var(--text-faint); }
.lg-filter { flex:0 1 260px; width:260px; max-width:100%; }

/* ── folded function row ── */
.lg-fn { border-bottom:1px solid var(--border); background:var(--panel); }
.lg-fn.open { background:var(--panel-2); }
.lg-fn-head { display:grid; grid-template-columns:20px minmax(0,1fr) auto auto; align-items:stretch; min-height:31px; }
.lg-fn.open .lg-fn-head { grid-template-columns:20px 20px minmax(0,1fr) auto auto auto; }
.lg-fn-head > * { border:0; background:transparent; }
.lg-en { display:grid; place-items:center; width:20px; padding:0; color:var(--text-faint); cursor:pointer; }
.lg-en:hover { color:var(--text); }
.lg-en.on { color:var(--accent); }
.lg-en:focus-visible, .lg-fn-toggle:focus-visible, .lg-chev-btn:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.lg-fn-toggle { display:flex; align-items:center; gap:6px; min-width:0; padding:0 4px 0 0; color:var(--text); cursor:pointer; text-align:left; }
.lg-chev-btn { display:grid; place-items:center; width:20px; padding:0; color:var(--text-faint); cursor:pointer; }
.lg-chev-btn:hover { color:var(--text); }
.lg-name-input { align-self:center; width:auto; height:24px; margin-right:6px; font-size:13px;
  border:1px solid transparent; background:transparent; }
.lg-name-input:hover { border-color:var(--border); }
.lg-name-input:focus { border-color:var(--accent); background:var(--bg-deep); }
.lg-chev { flex:none; display:grid; place-items:center; width:16px; color:var(--text-faint); }
.lg-fn-name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:13px; }
.lg-fn-status { flex:none; margin-left:auto; font:10.5px var(--mono); color:var(--text-faint); white-space:nowrap; }
.lg-fn.open .lg-fn-status { padding-right:4px; }
.lg-fn-status.wait { color:var(--warn); }
.lg-fn-status.err { color:var(--err-text); }
.lg-fn-status.ok { color:var(--text-dim); }
.lg-fn-status.idle, .lg-fn-status.off { color:var(--text-faint); }
.lg-fn.off .lg-fn-name { opacity:.5; }
.lg-run { height:100%; padding:0 6px; color:var(--text-dim); background:transparent; }
.lg-acts { display:flex; align-items:stretch; gap:1px; }
.lg-act { width:24px; height:100%; color:var(--text-dim); background:transparent; }
.lg-act .sc-ico { width:12px; height:12px; }
.lg-run:hover, .lg-run:focus-visible, .lg-act:hover, .lg-act:focus-visible { background:var(--header-2); color:var(--text); }
.lg-act.del:hover { background:color-mix(in srgb, var(--err) 30%, transparent); color:#fff; }

/* ── open editor ── */
.lg-fn-body { display:flex; flex-direction:column; gap:1px; padding:1px; background:var(--border); }
.lg-fn-body > * { background:var(--panel); }

.lg-code-wrap { display:grid; grid-template-columns:auto minmax(0,1fr); height:32px; min-height:32px;
  background:var(--bg-deep); overflow:hidden; }
.lg-gutter { margin:0; padding:7px 5px 7px 8px; overflow:hidden; text-align:right; color:var(--text-faint);
  font:11.5px/18px var(--mono); user-select:none; background:var(--panel); border-right:1px solid var(--border); }
.lg-code { box-sizing:border-box; width:100%; height:100%; margin:0; padding:7px 9px; resize:none; border:0; outline:none;
  background:transparent; color:var(--text); font:11.5px/18px var(--mono); tab-size:2; white-space:pre; overflow:auto; }
.lg-code:focus { box-shadow:inset 2px 0 var(--accent); }

.lg-io { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:1px; background:var(--border); }
.lg-io-side { display:flex; flex-direction:column; gap:2px; padding:4px 6px 5px; background:var(--panel); min-width:0; }
.lg-io-title { display:flex; align-items:center; gap:4px; font:600 10px var(--mono); color:var(--text-faint);
  text-transform:uppercase; letter-spacing:.04em; }
.lg-io-title .sc-btn { margin-left:auto; }
.lg-io-row { display:grid; grid-template-columns:minmax(4em,.7fr) minmax(0,1.6fr) auto; gap:3px; align-items:center; }
.lg-io-side.in .lg-io-row { grid-template-columns:minmax(4em,.7fr) minmax(0,1.6fr) minmax(3em,.7fr) auto; }
.lg-io-row input { height:22px; min-width:0; font:11px var(--mono); }
.lg-io-row input.bad { border-color:var(--err); }
.lg-io-empty { font-size:11px; color:var(--text-faint); }
.lg-legacy { padding:4px 7px; font-size:11.5px; color:var(--warn); background:color-mix(in srgb, var(--warn) 10%, var(--panel)); }

.lg-conflict { display:flex; align-items:center; gap:6px; padding:4px 7px; font-size:11.5px; color:var(--err-text);
  background:color-mix(in srgb, var(--err) 13%, var(--panel)); border-top:1px solid color-mix(in srgb, var(--err) 30%, transparent); }
.lg-result { padding:3px 7px; border-top:1px solid var(--border); font-size:11px; color:var(--text-dim); }
.lg-result-line { display:flex; align-items:baseline; gap:7px; min-width:0; }
.lg-result-line.err { color:var(--err-text); }
.lg-result-line.off { color:var(--text-faint); }
.lg-result-kind { flex:none; font:600 10px var(--mono); color:var(--text-faint); text-transform:uppercase; letter-spacing:.04em; }
.lg-result-text { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.lg-result-ms { flex:none; margin-left:auto; font:10.5px var(--mono); color:var(--text-faint); }
.lg-result-logs { max-height:96px; margin-top:3px; overflow:auto; color:var(--text-faint); font-size:10.5px; line-height:1.4; }

.lg-help-card { padding:0 0 6px; background:var(--panel); border-top:1px solid var(--border); border-bottom:1px solid var(--border);
  font-size:11.5px; color:var(--text-faint); }
.lg-help-card pre { margin:2px 0 0; padding:5px 6px; overflow:auto; background:var(--bg-deep); color:var(--text-dim); font:11px/1.45 var(--mono); }
.lg-help-card > div { padding:2px 9px; line-height:1.4; }
.lg-help-title { padding:6px 9px 2px !important; font-weight:600; color:var(--text); }

@container (max-width: 460px) {
  .lg-fn:not(.open) .lg-fn-head { grid-template-columns:20px minmax(0,1fr) 28px auto; }
  .lg-fn.open .lg-fn-head { grid-template-columns:20px 20px minmax(0,1fr) 28px auto; }
  .lg-fn-status { display:none; }
  .lg-run .sc-btn-label { display:none; }
  .lg-run { width:28px; padding:0; }
  .lg-io { grid-template-columns:minmax(0,1fr); }
}
`;
