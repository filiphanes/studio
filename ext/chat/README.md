# Chat

The `chat` extension is the operators' shared chat: every station on the hub reads and writes the same history.

- **One history, one owner.** Each message is its own KV record, `chat/message/<id>` = `{ text, author, station, time }` (`time` is hub time), written by the backend as a read-only property. The panel only reads them, so two stations sending at once never overwrite each other. The newest `config.maxMessages` (default 500) are kept and the rest are deleted; the history persists in `data/state/` like any extension state.
- **Commands:** `chat.send { text, author?, station? }` posts a message and returns its key (the panel fills the author and station from the station's own name and id); `chat.clear` deletes the history and returns `{ deleted }`.
- **Panel:** the log fills the panel, the composer sits at the bottom (Enter sends, Shift+Enter is a newline), and a jump-to-latest control appears when the log is scrolled up. The header's held Clear empties the history. While the backend is offline the history stays readable and the composer is disabled.
