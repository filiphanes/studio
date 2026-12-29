/** Styles of the Logic panel: folding rules, inline row actions, the open rule's builder. */
export const CSS = String.raw`
.lg-panel { display:flex; flex-direction:column; height:100%; min-height:0; container-type:inline-size; outline:none; }
.lg-body { flex:1; min-height:0; overflow:auto; }
.lg-list { min-height:100%; }
.lg-list[hidden], .lg-empty[hidden], .lg-help-card[hidden], .lg-fn-body[hidden], .lg-result[hidden], .lg-conflict[hidden] { display:none; }
.lg-empty { flex:1; display:flex; flex-direction:column; align-items:flex-start; gap:8px; padding:16px; }
.lg-hint { max-width:40em; font-size:13px; line-height:1.45; color:var(--text-faint); }
.lg-filter { flex:0 1 260px; width:260px; max-width:100%; }

/* ── folded rule row ── */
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
.lg-fn-name { flex:0 1 auto; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:13px; }
.lg-fn-flow { flex:1 1 0; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font:10.5px var(--mono); color:var(--text-faint); }
.lg-fn-status { flex:none; margin-left:auto; font:10.5px var(--mono); color:var(--text-faint); white-space:nowrap; }
.lg-fn.open .lg-fn-status { align-self:center; padding-right:4px; }
.lg-fn-status.wait { color:var(--warn); }
.lg-fn-status.err { color:var(--err-text); }
.lg-fn-status.ok { color:var(--text-dim); }
.lg-fn-status.idle, .lg-fn-status.off { color:var(--text-faint); }
.lg-fn.off .lg-fn-name { opacity:.5; }
.lg-run { height:100%; padding:0 6px; color:var(--text-dim); background:transparent; }
.lg-acts { display:flex; align-items:stretch; gap:1px; }
.lg-act { width:24px; height:100%; color:var(--text-dim); background:transparent; }
.lg-act .sc-ico { width:12px; height:12px; }
.lg-run[hidden] { display:none; } /* a rule that holds is not run by hand */
.lg-run:hover, .lg-run:focus-visible, .lg-act:hover, .lg-act:focus-visible { background:var(--header-2); color:var(--text); }
.lg-act.del:hover { background:color-mix(in srgb, var(--err) 30%, transparent); color:#fff; }

/* ── open editor ── */
.lg-fn-body { display:flex; flex-direction:column; gap:1px; padding:1px; background:var(--border); }
.lg-fn-body > * { background:var(--panel); }

/* the builder: what the rule reads, when it applies, what it writes; every line ends with its value now */
.lg-builder { display:flex; flex-direction:column; gap:1px; background:var(--border); }
/* wide panes: a line stays short enough for the eye to carry its value back to its name */
.lg-builder > * { background:var(--panel); padding:5px max(7px, calc(100% - 74em)) 6px 7px; }
.lg-mode { display:flex; align-items:center; gap:8px; }
.lg-mode .sf-seg { flex:none; }
.lg-mode .sf-seg-btn { flex:none; }
.lg-builder .lg-hint { font-size:11.5px; }
.lg-section { display:flex; flex-direction:column; gap:3px; }
.lg-section-title { display:flex; align-items:center; gap:6px; min-height:20px; font:600 10px var(--mono); color:var(--text-faint);
  text-transform:uppercase; letter-spacing:.04em; }
.lg-section-title > span { flex:1; }
.lg-section-title .sf-seg { text-transform:none; letter-spacing:0; }
.lg-line { display:flex; align-items:center; gap:4px; min-width:0; }
.lg-line > .sc-input, .lg-line > .sc-select { height:24px; min-width:0; }
.lg-line .lg-act { flex:none; height:24px; }
.lg-builder .bad { border-color:var(--err); }
.lg-name { flex:0 1 9em; font:11px var(--mono); }
.lg-address { flex:1 1 12em; font:11px var(--mono); }
.lg-learn { flex:none; height:24px; }
.lg-learn[aria-pressed="true"] { background:var(--accent-fill); color:#fff; }
.lg-fallback { flex:0 1 7.5em; font:11px var(--mono); }
.lg-live { flex:0 1 11em; min-width:4em; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; text-align:right;
  font:11px var(--mono); color:var(--ok, var(--text)); }
.lg-live.none, .lg-live.held { color:var(--text-faint); }
.lg-check { flex:none; width:8px; height:8px; margin:0 4px; border-radius:50%; border:1px solid var(--text-faint); }
.lg-check.yes { background:var(--ok); border-color:var(--ok); }
.lg-check.open { border-style:dotted; }
.lg-source { flex:0 1 9em; }
.lg-op { flex:0 0 auto; width:auto; }
.lg-fill { flex:1 1 8em; min-width:0; }
.lg-fill > *, .lg-cell > * { width:100%; }
.lg-formula { flex:1 1 12em; font:11.5px var(--mono); }
.lg-target { display:flex; flex-direction:column; gap:3px; padding-bottom:4px; }
.lg-target + .lg-target { padding-top:5px; border-top:1px solid var(--border); }
.lg-arrow { flex:none; display:grid; place-items:center; min-width:12px; color:var(--text-faint); }
.lg-how { flex-wrap:wrap; }
.lg-how, .lg-table, .lg-value-form { margin-left:16px; }
.lg-conversion { flex:0 0 auto; width:auto; }
.lg-scale { flex:1 1 auto; display:flex; align-items:center; gap:4px; color:var(--text-faint); }
.lg-scale .lg-num { width:5em; height:24px; min-width:0; font:11px var(--mono); }
.lg-scale .lg-digits { width:3.5em; }
.lg-scale .lg-digits-label { margin-left:10px; font-size:11.5px; }
.lg-table { display:flex; flex-direction:column; gap:2px; }
.lg-cell { flex:1 1 0; min-width:0; }
.lg-else { font-size:11.5px; color:var(--text-faint); }
.lg-legacy { display:flex; align-items:center; gap:8px; padding:4px 7px; font-size:11.5px; color:var(--warn); background:color-mix(in srgb, var(--warn) 10%, var(--panel)); }
.lg-old-code { margin:0; padding:6px 9px; overflow:auto; font-size:11.5px; color:var(--text-dim); }

.lg-conflict { display:flex; align-items:center; gap:6px; padding:4px 7px; font-size:11.5px; color:var(--err-text);
  background:color-mix(in srgb, var(--err) 13%, var(--panel)); border-top:1px solid color-mix(in srgb, var(--err) 30%, transparent); }
.lg-result { padding:3px 7px; border-top:1px solid var(--border); font-size:11px; color:var(--text-dim); }
.lg-result-line { display:flex; align-items:baseline; gap:7px; min-width:0; }
.lg-result-line.err { color:var(--err-text); }
.lg-result-line.warn { color:var(--warn); }
.lg-result-line.off { color:var(--text-faint); }
.lg-result-kind { flex:none; font:600 10px var(--mono); color:var(--text-faint); text-transform:uppercase; letter-spacing:.04em; }
.lg-result-text { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }

.lg-help-card { padding:0 0 6px; background:var(--panel); border-top:1px solid var(--border); border-bottom:1px solid var(--border);
  font-size:11.5px; color:var(--text-faint); }
.lg-help-card > div { padding:2px 9px; line-height:1.4; }
.lg-help-title { padding:6px 9px 2px !important; font-weight:600; color:var(--text); }

@container (max-width: 460px) {
  .lg-fn:not(.open) .lg-fn-head { grid-template-columns:20px minmax(0,1fr) 28px auto; }
  .lg-fn.open .lg-fn-head { grid-template-columns:20px 20px minmax(0,1fr) 28px auto; }
  .lg-fn-status { display:none; }
  .lg-run .sc-btn-label { display:none; }
  .lg-run { width:28px; padding:0; }
  .lg-fn-flow { display:none; }
  .lg-source-line { flex-wrap:wrap; }
  .lg-source-line .lg-address { order:-1; flex-basis:80%; }
  .lg-source-line .lg-live { flex:1 1 4em; }
  .lg-mode { flex-wrap:wrap; }
}
`;
