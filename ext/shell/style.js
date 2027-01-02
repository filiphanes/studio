/** Styles of the shell panels (moved with them from public/styles.css); injected once per page by useStyle(). */
export const CSS = String.raw`
.web {
  height: 100%;
  display: flex;
}
.bi-ext {
  height: 100%;
  min-height: 0;
}
.bi-ext .sc-tbl-row.st-crashed {
  border-left: 2px solid var(--err);
}
.bi-ext .sc-tbl-row.st-disabled {
  opacity: 0.65;
}
.ext-name {
  font-weight: 700;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ext-desc {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  max-height: 2.7em;
  overflow: hidden;
  white-space: normal;
  color: var(--text-dim);
  font-size: 12px;
  line-height: 1.35;
}
.ext-panels {
  color: var(--text-dim);
  font-size: 12px;
  white-space: normal;
  overflow-wrap: anywhere;
}
.ext-outs {
  display: flex;
  flex-wrap: wrap;
  gap: 3px;
  min-width: 0;
}
.ext-outs .chip {
  height: 18px;
  padding: 0 5px;
  font-size: 10.5px;
}
.bi-mon .mon-time {
  color: var(--text-faint);
}
.bi-mon .mon-key {
  color: var(--accent);
}
.bi-mon .mon-data {
  color: var(--text-dim);
}
.tree-row {
  display: flex;
  align-items: center;
  height: 20px;
  padding-inline: calc(2px + var(--depth) * 12px) 6px;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  -webkit-user-select: none;
}
/* A long list draws only what is in view; the first screenful always draws. */
.tree-row:nth-child(n + 80) {
  content-visibility: auto;
  contain-intrinsic-size: auto none auto 20px;
}
.tree-row:hover {
  background: var(--panel-2);
}
.tree-row.is-sel {
  background: var(--select);
}
.tree-row:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
.tree-fold {
  flex: none;
  display: grid;
  place-items: center;
  align-self: stretch;
  width: 16px;
  color: var(--text-faint);
}
.tree-row:not([aria-expanded]) > .tree-fold {
  visibility: hidden;
}
.tree-row[aria-expanded='true'] > .tree-fold > .sc-ico {
  rotate: 90deg;
}
.tree-name {
  flex: none;
  max-width: 60%;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tree-row.is-field > .tree-name {
  color: var(--accent);
}
.tree-value {
  flex: 1;
  min-width: 0;
  margin-left: 10px;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--text-faint);
}
.value-raw {
  display: block;
  width: 100%;
  height: auto;
  field-sizing: content;
  min-height: 60px;
  resize: vertical;
  font-size: 12px;
  line-height: 1.45;
  white-space: pre;
}
.hx-status {
  display: flex;
  align-items: center;
  gap: 6px;
}
.bi-clock {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 100%;
  padding: 8px;
  container-type: inline-size;
}
.tc-label {
  font: 700 10px/1 var(--sans);
  letter-spacing: 0.16em;
  color: var(--text-faint);
}
.tc {
  font-size: clamp(22px, 13cqi, 76px);
  font-weight: 600;
  line-height: 1;
  letter-spacing: 0.02em;
  color: var(--text);
}
.tc-date {
  font-size: 13px;
  color: var(--text-dim);
}
.tc-row {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 8px;
}
.tc-tblock {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.tc-timer {
  font-size: clamp(16px, 6cqi, 32px);
  color: var(--text-dim);
}
.bi-clock.running .tc-timer {
  color: var(--ok);
}
.web-stage {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: grid;
  place-items: center;
  container-type: size;
  background: var(--bg-deep);
}
.web-frame {
  width: 100%;
  height: 100%;
  border: 0;
  display: block;
}
.web-stage.aspect .web-frame {
  width: min(100cqw, calc(100cqh * 16 / 9));
  height: auto;
  aspect-ratio: 16 / 9;
  outline: 1px solid var(--border-strong);
}
.web-frame[hidden],
.web-empty[hidden] {
  display: none;
}
.web-empty {
  max-width: 520px;
  padding: 16px;
  text-align: center;
}
.web-empty-title {
  font-weight: 700;
  margin-bottom: 4px;
}
.web-empty-sub {
  font-size: 13px;
  color: var(--text-faint);
  margin-bottom: 10px;
}
.web-empty-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  justify-content: center;
}
.bi-sc {
  height: 100%;
  min-height: 0;
}
.sc-tbl-row.tr-inactive .sc-title {
  color: var(--text-dim);
}
.sc-run {
  all: unset;
  flex: none;
  display: grid;
  place-items: center;
  width: 21px;
  height: 21px;
  border-radius: 0;
  color: var(--ok);
  font-size: 11px;
  cursor: pointer;
}
.sc-run:hover,
.sc-run:focus-visible {
  background: var(--header-2);
  color: var(--text);
}
.sc-run:disabled {
  color: var(--text-faint);
  border-color: var(--border);
  cursor: default;
  opacity: 0.5;
}
.sc-title {
  font-size: 13.5px;
  font-weight: 600;
}
.sc-desc {
  font-size: 12px;
  color: var(--text-dim);
  margin-top: 1px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sc-command-detail {
  color: var(--text-dim);
  font-size: 13px;
  line-height: 1.45;
  white-space: pre-wrap;
}
.sc-scope {
  font-size: 11px;
}
.sc-id,
.sc-idle {
  font-size: 11px;
  color: var(--text-faint);
}
.sc-keys {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}
.sc-key {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 20px;
  padding: 0 2px 0 5px;
  border-radius: 0;
  border: 1px solid var(--border-strong);
  background: var(--bg-deep);
}
.sc-key kbd {
  font: 600 12px var(--mono);
  color: var(--text);
}
.sc-key.clash {
  border-color: var(--warn);
}
.sc-key.clash kbd {
  color: var(--warn);
}
.sc-key.recording {
  padding: 0 8px;
  border-color: var(--accent);
  color: var(--accent);
  font-size: 12px;
  animation: blink 1s steps(2) infinite;
}
.sc-x,
.sc-add,
.sc-reset {
  all: unset;
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  border-radius: 0;
  color: var(--text-faint);
  cursor: pointer;
  font-size: 13px;
}
.sc-add,
.sc-reset {
  width: 22px;
  height: 22px;
  background: var(--header-2);
}
.sc-x:hover,
.sc-add:hover,
.sc-reset:hover,
.sc-x:focus-visible,
.sc-add:focus-visible,
.sc-reset:focus-visible {
  color: var(--text);
  background: var(--header-2);
}
.sc-x .sc-ico,
.sc-add .sc-ico,
.sc-reset .sc-ico {
  width: 11px;
  height: 11px;
}
/* ── Library ── */
.lib-panel { position: relative; }
.lib-list { outline: none; }
/* The open folder's path; every step leads back to it. */
.lib-crumbs { flex: none; padding: 2px 4px; border-bottom: 1px solid var(--border); font-size: 12px; }
.lib-crumbs[hidden] { display: none; }
.lib-crumbs > ol { display: flex; flex-wrap: wrap; align-items: center; margin: 0; padding: 0; list-style: none; }
.lib-crumbs li { display: flex; align-items: center; min-width: 0; }
.lib-crumbs li + li::before { content: '›'; content: '›' / ''; color: var(--text-faint); }
.lib-crumb { display: grid; place-items: center; min-width: 24px; min-height: max(22px, var(--target)); max-width: 100%; padding: 0 5px; border: 0; background: transparent; color: var(--text-dim); font: inherit; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; }
.lib-crumb:hover { color: var(--text); background: var(--panel-2); }
.lib-crumb:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.lib-crumb[aria-current] { color: var(--text); font-weight: 600; }
/* One library's part of the results. */
.lib-title { position: sticky; top: 0; z-index: 3; display: flex; align-items: center; gap: 6px; padding: 4px 7px; background: var(--header); color: var(--text-dim); font: 700 11px/1.3 var(--sans); }
.lib-title[hidden], .lib-group[hidden] { display: none; }
.lib-title > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sc-btn.lib-offer { width: 100%; min-height: max(28px, var(--target)); justify-content: flex-start; padding: 0 7px; background: transparent; }
.sc-btn.lib-offer:hover { background: var(--panel-2); }
/* An item: a row, and a card where the library has pictures. */
.lib-item { position: relative; display: flex; flex-wrap: wrap; align-items: center; min-width: 0; min-height: max(28px, var(--target)); border-bottom: 1px solid rgba(255, 255, 255, .035); outline: none; cursor: pointer; touch-action: manipulation; user-select: none; -webkit-user-select: none; }
.lib-item:hover { background: var(--panel-2); }
.lib-item.is-sel { background: var(--select); }
.lib-item:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.lib-item.is-over { outline: 2px dashed var(--accent); outline-offset: -2px; }
/* A long list draws only what is in view; the first screenful always draws. */
.lib-item:nth-child(n + 60) { content-visibility: auto; contain-intrinsic-size: auto none auto 40px; }
.lib-thumb { position: relative; flex: none; width: 64px; aspect-ratio: 16 / 9; overflow: hidden; background: var(--bg-deep); }
.lib-thumb.is-icon { display: grid; place-items: center; color: var(--text-faint); }
.is-folder > .lib-thumb.is-icon { width: 26px; aspect-ratio: auto; align-self: stretch; background: none; }
.lib-thumb[hidden], .lib-badge[hidden], .lib-acts[hidden], .lib-under[hidden] { display: none; }
.lib-body { flex: 1; display: flex; align-items: center; min-width: 0; align-self: stretch; }
.lib-text { flex: 1; min-width: 0; padding: 3px 7px; }
.is-folder .lib-text { padding-left: 2px; }
.lib-head { display: flex; align-items: center; gap: 5px; }
.lib-name { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; font-weight: 600; }
.lib-name:has(input) { flex: 1; }
.is-folder .lib-name { font-weight: 400; }
.lib-badge { flex: none; display: inline-flex; align-items: center; gap: 3px; color: var(--text-faint); font: 11px/1 var(--mono); }
.lib-sub, .lib-snip, .lib-fault { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; color: var(--text-faint); }
.lib-snip { color: var(--accent); font-style: italic; }
.lib-fault { color: var(--err-text); }
.lib-acts { flex: none; display: flex; align-self: stretch; gap: 1px; }
.sc-btn.lib-act { position: relative; height: auto; min-width: max(28px, var(--target)); justify-content: center; overflow: hidden; color: var(--text-dim); background: transparent; }
.lib-item:is(:hover, .is-sel, :focus-within) .lib-act { color: var(--text); }
.sc-btn.lib-act:hover:enabled { background: var(--header-2); }
.sc-btn.lib-act:has(.lib-act-sign) { gap: 1px; padding: 0 4px; }
.lib-act-sign { display: grid; opacity: .75; }
.sc-btn.lib-act:has(.lib-act-bar) { opacity: .8; }
.lib-act-bar, .lib-bar { position: absolute; left: 0; bottom: 0; height: 2px; background: var(--accent); }
.lib-under { flex: 1 0 100%; }
/* On air: red. Taken off, but still on its channel: amber. */
.lib-item.is-live { background: color-mix(in srgb, var(--tally) 16%, transparent); }
.lib-item:is(.is-live, .is-loaded)::before { content: ''; position: absolute; z-index: 2; inset: 0 auto 0 0; width: 3px; background: var(--tally); pointer-events: none; }
.lib-item.is-loaded::before { background: var(--warn); }
.lib-item.is-live.is-sel { background: color-mix(in srgb, var(--tally) 22%, var(--select)); }
/* Cards. */
.cards > :is(.lib-folders, .lib-items) { display: grid; }
.cards > .lib-folders { grid-template-columns: repeat(auto-fill, minmax(132px, 1fr)); }
.cards > .lib-items { grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); }
.cards .lib-item { border: 1px solid var(--border); background: var(--panel-2); }
.cards .lib-item:hover { border-color: var(--border-strong); }
.cards .lib-item.is-sel { border-color: var(--accent); background: var(--select); }
.cards > .lib-items > .lib-item { flex-flow: column; align-items: stretch; }
.cards > .lib-items > .lib-item > .lib-thumb { width: auto; }
.cards > .lib-items > .lib-item > .lib-body { flex: none; min-height: max(28px, var(--target)); }
.cards > .lib-items > .lib-item:nth-child(n + 60) { contain-intrinsic-size: auto none auto 116px; }
/* Several buttons stand in a line of their own under the text. */
.cards > .lib-items > .lib-item:has(.lib-act + .lib-act) > .lib-body { flex: 1 0 auto; flex-wrap: wrap; align-content: space-between; }
.cards > .lib-items > .lib-item:has(.lib-act + .lib-act) :is(.lib-text, .lib-acts) { flex: 1 0 100%; box-sizing: border-box; }
.cards > .lib-items > .lib-item:has(.lib-act + .lib-act) .lib-act { flex: 1; min-height: max(24px, var(--target)); }
/* A player needs more than a card: its item takes the whole row, and looks like one. */
.cards > .lib-items > .lib-item:has(> .lib-under:not([hidden])) { grid-column: 1 / -1; flex-flow: row wrap; }
.cards > .lib-items > .lib-item:has(> .lib-under:not([hidden])) > .lib-thumb { width: 64px; }
.cards > .lib-items > .lib-item:has(> .lib-under:not([hidden])) > .lib-body { flex: 1; flex-wrap: nowrap; }
.cards > .lib-items > .lib-item:has(> .lib-under:not([hidden])) .lib-text { flex: 1; }
.cards > .lib-items > .lib-item:has(> .lib-under:not([hidden])) :is(.lib-acts, .lib-act) { flex: none; }
.cards .lib-name { font-size: 12px; }
.cards .lib-text { padding: 3px 5px; }
/* The frame of a card on air stands above its picture. */
.cards .lib-item:is(.is-live, .is-loaded)::before { inset: -1px; width: auto; background: none; border: 2px solid var(--tally); }
.cards .lib-item.is-loaded::before { border-color: color-mix(in srgb, var(--warn) 60%, transparent); }
/* Files from the computer over the panel: the open folder takes them. */
.lib-panel.is-dropping::after { content: attr(data-hint); position: absolute; inset: 4px; z-index: 5; display: grid; place-items: center; border: 2px dashed var(--accent); background: color-mix(in srgb, var(--accent) 14%, var(--bg)); color: var(--text); font: 600 13px var(--sans); text-align: center; pointer-events: none; }
/* Global settings: each network value on its own line. */
.set-vals { display: flex; flex-direction: column; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
`;
