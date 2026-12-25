/** Styles of the chat panel. The shell kit carries the view, scroll, empty, banner and control grammar. */
export const CSS = String.raw`
.chat { height: 100%; min-height: 0; }

/* The log takes the rest; the jump control floats over its bottom corner without moving the log. */
.chat-main { position: relative; flex: 1; min-height: 0; display: flex; }
.chat-scroll { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; }
.chat-feed { display: flex; flex-direction: column; min-width: 0; }

.chat-msg { padding: 6px 9px; border-bottom: 1px solid var(--border); background: var(--panel); }
.chat-msg:hover { background: var(--panel-2); }
.chat-msg.is-own { background: var(--panel-2); }
.chat-msg.is-own:hover { background: color-mix(in srgb, var(--text) 5%, var(--panel-2)); }
.chat-meta { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
.chat-author {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-dim);
  font: 600 11px var(--sans);
}
.chat-time { flex: none; margin-left: auto; color: var(--text-faint); font: 10px var(--mono); }
.chat-text {
  margin-top: 2px;
  color: var(--text);
  font: 12.5px/1.42 var(--sans);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.chat-seen { margin-top: 2px; color: var(--text-dim); font: 11px var(--sans); }

.chat-scroll > .sc-empty { padding: 16px; }
.chat-jump { position: absolute; right: 8px; bottom: 8px; z-index: 2; border: 1px solid var(--border-strong); }
.chat-jump[hidden] { display: none; }

/* Who it is for, then the messages that need no typing: big enough for a thumb. */
.chat-to, .chat-presets { flex: none; display: flex; flex-wrap: wrap; gap: 1px; padding: 4px 4px 0; background: var(--panel); }
.chat-to { border-top: 1px solid var(--border); }
.chat-to[hidden] { display: none; }
.chat-to .gone { text-decoration: line-through; color: var(--text-faint); }
.chat-presets .chat-preset { flex: 1 1 80px; height: 34px; justify-content: center; border-left: 4px solid var(--ok); }
.chat-presets .chat-preset.warn { border-left-color: var(--warn); }
.chat-presets .chat-preset.error { border-left-color: var(--err); }
.chat-msg[data-level='ok'] { box-shadow: inset 3px 0 var(--ok); }
.chat-msg[data-level='warn'] { box-shadow: inset 3px 0 var(--warn); }
.chat-msg[data-level='error'] { box-shadow: inset 3px 0 var(--err); }

.chat-compose {
  flex: none;
  display: flex;
  gap: 1px;
  padding: 4px;
  background: var(--panel);
}
.chat-input {
  flex: 1;
  min-width: 0;
  field-sizing: content; /* grows with the text, up to max-height */
  min-height: 24px;
  max-height: 160px;
  padding: 4px 5px;
  overflow: auto;
  resize: none;
  line-height: 1.35;
}
.chat-send { flex: none; width: 30px; height: auto; min-height: 24px; padding: 0; }

@container (max-width: 260px) {
  .chat-jump-label { display: none; }
}
`;
