# Bible

## The translations

Each folder in `files/bible/` is a translation, named by its id (`seb`, `kjv`). They are part of the show, and not in git or in a release, since most are licensed: copy `files/` with the show. With more than one machine, `config/files` `{ "pull": [{ "folder": "bible" }] }` keeps them the same on all of them (docs/MESH.md "Files").

- `index.json`: `{ "name", "copyright", "books": [{ "id": "jn", "abb": "Jn", "name": "Ján", "aliases": [] }] }`, the books in the order of the Bible. Use the same book ids in every translation: a cue and the parallel translation find a passage by them.
- `<book id>.json`: `{ "1": ["verse 1", "verse 2"], "2": [] }`, the verses of each chapter.

A new show starts with the translation in the manifest's `config.defaultTranslation` (`seb`), else the first one. `config.colonTranslations` names those whose references are written with a colon (`John 3:16`).

To add a translation, add its folder and restart the extension. There is nothing to build: the first search in a translation indexes it (about 0.15 s).

## Behaviour worth knowing

- **A reference** can be typed as `Jn 3,16-18`, `jn 3:16`, `1 Kor 13`, `ž 23 1-3` or `1kor13,4`, and Enter takes it live. So does a click on a verse; Shift+click takes a range. **Search words** is another field, with prefix matching and diacritics ignored: a click opens a hit's chapter, a double-click takes it live.
- **To prepare a passage** without showing it, press Shift+Enter: what is typed becomes cues in the Rundown. Several references separated by `;` or new lines become one cue each, and a chapter alone (`1 Kor 13`) is the whole chapter. With nothing typed it takes the selected verses: Alt+click selects one without going live, Alt+Shift+click extends the selection.
- **A long passage is paged:** one longer than `bible/per` verses shows one page at a time, and NEXT and PREV move through its pages. After the last page NEXT goes to the next Rundown cue when the passage came from the cue on air; otherwise it goes on past the passage, by the current range size and across chapters.
- **`H` blanks** the panel used last, so the Bible shares it with the lyrics.
- **Output pages:** `/n/bible/output.html` with optional `?mode=full`, `?bg=transparent`, `?numbers=0`, `?font=…` and `?accent=%23dc2626`.

## From other programs

Every key, command and event is in [docs/reference/bible.md](../../docs/reference/bible.md), and every write is a take: `curl -d '"Jn 3,16"' http://studio.local:8000/set/bible/ref`. What it does not say:

- `bible/ref` also takes a book id (`"jn 3,16"`). A write by a client unblanks; NEXT and PREV keep the blank state. A reference that does not resolve is refused (`invalid`), and the refusal says why.
- `bible/translation` shows the live passage again in that translation. An unknown id is refused (`invalid`).
- `bible/blank` hides the output and keeps the passage.
- `bible/per` pages again from the verse on screen.
- In `bible/live`, `page` and `pages` count the pages of the taken `passage`.
