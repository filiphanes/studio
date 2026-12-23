# Bible

The translations are part of the show: each folder in `files/bible/` is one, named by its id (`seb`, `kjv`). They are not in git or in a release, since most are licensed: copy `files/` with the show. With more than one machine, `config/files` `{ "pull": [{ "folder": "bible" }] }` keeps them the same on all of them (docs/MESH.md "Files").

- `index.json`: `{ "name", "copyright", "books": [{ "id": "jn", "abb": "Jn", "name": "Ján", "aliases": [] }] }`, the books in the order of the Bible. Use the same book ids in every translation: a cue and the parallel translation find a passage by them.
- `<book id>.json`: `{ "1": ["verse 1", "verse 2"], "2": [] }`, the verses of each chapter.

To add a translation, add its folder and restart the extension. There is nothing to build: the first search in a translation indexes it (about 0.15 s).

- **Bible Operator** panel:
  - Type a reference (`Jn 3,16-18`, `jn 3:16`, `1 Kor 13`, `ž 23 1-3`, `1kor13,4`) and press Enter to go live, or click verses. Shift+click sends a range.
  - Chapter chips let you browse, and a second dropdown adds a parallel translation (book abbreviations are shared across translations).
  - The header shows the translation, the parallel translation (`—`: none) and how many verses go on screen at a time (`∞`: the whole passage) by their short values; each opens a menu with the full names. The book's chapters are a row of buttons, with the passage as the heading below it (`John 3,16`: the verses picked last, or the live ones once they move).
  - The header has two search fields. The first takes a reference and shows its chapter; the second, **Search words**, searches full text, with prefix matching and diacritics ignored. The list shows what the field used last asks for, and emptying the words brings the chapter back. Click a hit to open its chapter, or double-click to go live.
  - **Preparing scripture:** Shift+Enter (or the header's **+**) adds what is typed to the Rundown as Bible Verse cues instead of going live: several references separated by `;` or new lines become one cue each, and a chapter alone (`1 Kor 13`) is the whole chapter. With nothing typed, it adds the selected verses: Alt+click selects a verse without going live, Alt+Shift+click extends the selection. The header's **per page** select (All, 1–5) sets `bible/per`.
  - **Paging a passage:** a taken passage longer than `bible/per` verses shows one page at a time; NEXT/PREV move through its pages, and the red verses are the page on screen. NEXT after the last page goes to the next Rundown cue when the passage came from the cue on air; otherwise it pages on past the passage as before.
  - With the panel focused: `→`/`Space` next (pages by the current range size and crosses chapters), `←` previous, `H` blank (the key that blanks lyrics: the panel used last gets it), `Esc` clear, `/` focuses the input. All of these are commands whose shortcuts can be reassigned in the Commands panel.
- **Outputs** (lower third, full screen, transparent): in the Web panel's ★ Outputs menu, or as OBS sources: `/n/bible/output.html` with optional `?mode=full`, `?bg=transparent`, `?numbers=0`, `?font=…` and `?accent=%23dc2626`.
- **State is the interface.** The backend applies these parameters (KV; any client writes them: the panel, a rundown cue, `curl -d '"Jn 3,16"' http://studio.local:8000/set/bible/ref`), and every write is a take. Every parameter, command and event: [docs/reference/bible.md](../../docs/reference/bible.md) (generated from the manifest). Behaviour the manifest does not describe:

  - `bible/ref`: a reference (`"Jn 3,16-18"`, or a book id `"jn 3,16"`). A write by a client unblanks; NEXT/PREV keep the blank state.
  - `bible/translation`: re-shows the live passage. An unknown id is refused (`invalid`), and nothing is written.
  - `bible/blank`: `true` hides the output and keeps the passage.
  - `bible/per`: re-pages from the verse on screen.

  The output is `bible/live` (read-only: `{ t, t2, book, chapter, verse, vcount, ref, verses, ref2, verses2, text, text2, visible, blank, page, pages, passage }`; `page`/`pages` count the pages of the taken `passage`), which the output pages and OGraf source links read. The commands `bible.next` / `prev` (the next/previous range; NEXT writes `bible/ref`), `blank` (`true`/`false`, none toggles) and `clear` are requests the backend answers. A reference that does not resolve is reported as `event/bible/error` (with `address: "bible/ref"`), which every station shows as a toast.
