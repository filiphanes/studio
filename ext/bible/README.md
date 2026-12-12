# Bible

The `bible` extension reads `../web-overlays/static/bible/`: the translation indexes (`{t}.json.js`), the per-book chapter files and the prebuilt full-text index (`search/{t}.binverted.bin` + `addr.bin`, decoded with web-overlays' own `binverted.mjs`). Only translations with local text are listed: ampc, bot, csp, kjv, roh, seb, sep and ssv. Book files and indexes load lazily. Change the location with `config.webOverlaysRoot` or `BIBLE_ROOT=/path`. It only reads from web-overlays and never writes there.

- **Bible Operator** panel:
  - Type a reference (`Jn 3,16-18`, `jn 3:16`, `1 Kor 13`, `ž 23 1-3`, `1kor13,4`) and press Enter to go live, or click verses. Shift+click sends a range.
  - Chapter chips let you browse, and a second dropdown adds a parallel translation (book abbreviations are shared across translations).
  - The **WORDS** tab searches full text, with prefix matching and diacritics ignored. Click a hit to open its chapter, or double-click to go live.
  - **Preparing scripture:** Shift+Enter (or the header's **+**) adds what is typed to the Rundown as Bible Verse cues instead of going live: several references separated by `;` or new lines become one cue each, and a chapter alone (`1 Kor 13`) is the whole chapter. With nothing typed, it adds the selected verses: Alt+click selects a verse without going live, Alt+Shift+click extends the selection. The header's **per page** select (All, 1–5) sets `bible/per`.
  - **Paging a passage:** a taken passage longer than `bible/per` verses shows one page at a time; NEXT/PREV move through its pages (the tally shows `Jn 3,16-21 · 2/3`). NEXT after the last page goes to the next Rundown cue when the passage came from the cue on air; otherwise it pages on past the passage as before.
  - With the panel focused: `→`/`Space` next (pages by the current range size and crosses chapters), `←` previous, `B` blank, `Esc` clear, `/` focuses the input. All of these are commands whose shortcuts can be reassigned in the Commands panel.
- **Outputs** (lower third, full screen, transparent): in the Web panel's ★ Outputs menu, or as OBS sources: `/ext/bible/output.html` with optional `?mode=full`, `?bg=transparent`, `?numbers=0`, `?font=…` and `?accent=%23dc2626`.
- **State is the interface.** The backend applies these parameters (KV; any client writes them: the panel, a rundown cue, `curl -X PUT -d '"Jn 3,16"' http://studio.local:8000/kv/bible/ref`), and every write is a take. Every parameter, command and event: [docs/reference/bible.md](../../docs/reference/bible.md) (generated from the manifest). Behaviour the manifest does not describe:

  - `bible/ref`: a reference (`"Jn 3,16-18"`, or a book id `"jn 3,16"`). A write by a client unblanks; NEXT/PREV keep the blank state.
  - `bible/translation`: re-shows the live passage. An unknown id is refused (the previous one is restored).
  - `bible/blank`: `true` hides the output and keeps the passage.
  - `bible/per`: re-pages from the verse on screen.

  The output is `bible/live` (read-only: `{ t, t2, book, chapter, verse, vcount, ref, verses, ref2, verses2, text, text2, visible, blank, page, pages, passage }`; `page`/`pages` count the pages of the taken `passage`), which the output pages and OGraf source links read. The commands `bible.next` / `prev` (the next/previous range; NEXT writes `bible/ref`), `blank` (`true`/`false`, none toggles) and `clear` are requests the backend answers. A reference that does not resolve is reported as `event/bible/error` (with `address: "bible/ref"`), which every station shows as a toast.
