# Lyrics

## The library

The song library is part of the show. It is not in git or in a release: copy `files/` with the show.

- `files/lyrics/songs/` holds the songs: text, Markdown, OpenLyrics/OpenLP, OpenSong, ProPresenter JSON, ChordPro, SongBeamer, EasySlides, Quelea, VideoPsalm, VerseVIEW or MediaShout, in any folders ([format.js](format.js) reads them).
- `files/lyrics/lists/*.txt` holds setlists, one song path per line. The Rundown's header imports one as song cues, once: later edits of the list do not change the rundown.

A change on disk is picked up by itself, also by the loaded song and the verse on air. With more than one machine, each keeps a copy of both folders (docs/MESH.md "Files").

The Library shows the songs under **Songs** ([library-songs.js](library-songs.js)).

**Files dropped there** go into the open folder: .txt, .md, .xml, .json, .cho, .crd, .chopro, .chordpro, .chord, .onsong, .pro, .sng, .vpc or .ssc, where a file of the same name is replaced, a file that reads as no verses or is larger than 512 KB is refused, and text that is not UTF-8 is read as Windows-1250 (or UTF-16 with a BOM). A songbook with several songs in one file is split into one text song for each title. A song library dropped there is imported too: SoftProjector .sps, OpenLP .sqlite, EasyWorship SongWords.db, Quelea .qsp and VideoPsalm .vpc; each song in it becomes a text song in the folder. A rename keeps the file's format and folder, and a name is never reused. Cues that load a renamed song, or a song in a renamed folder, follow it, and so does the loaded song.

**Undo** (Ctrl/Cmd+Z) takes back a save, an upload, a new song, a rename and a deletion made in this browser tab, unless the file was changed since. A song that is loaded or on air is not taken away.

## Behaviour worth knowing

- **Loading another song selects its empty slide** before the first verse: the previous song leaves the screen, and NEXT takes the first verse.
- **`H` hides and shows the lyrics from anywhere,** except while typing in a field. Search ignores diacritics.
- **The order of songs lives in the Rundown.** The Library is for ad-hoc songs: a click shows the words in the Inspector, a double-click loads the song (its menu also takes it live at once), and dragging it (or its +) into the Rundown makes a cue.
- **The stage screen** (`/n/lyrics/stage-screen.html`) is for the musicians: the whole song from the verse on air (white), the verses after it in grey under their names, □ at the end, and the show clock. A song shows as soon as it is loaded. BLANK hides only the audience's screen: here the words stay, with a crossed-out eye. `?size=4` sets the text size (% of the width, 5 by default), `?font=…` the font, and `?until=17:45` adds the time left to that time.
- **Output pages** are full screen, lower third and transparent lower third (`/n/lyrics/output.html?mode=lower&bg=transparent`), for OBS, vMix or a browser window.
- **Another program can read the live verse:** `config.mirrorFile` names a file that always holds it as HTML (relative to the hub's folder; empty: off). For LenVerse: `../lenverse/var/song/verse.txt`.

## Editing a song

The editor opens the whole song as one text in the Inspector, at the verse it was opened from ([inspect-song.js](inspect-song.js)). `Ctrl/⌘+S` or **Save** writes it; nothing changes before that.

- **The title is a field:** Enter, or leaving it, renames the song at once. OpenLyrics, OpenSong, ProPresenter, ChordPro, SongBeamer, EasySlides, Quelea, VerseVIEW, VideoPsalm and MediaShout hold the title in the file, so it changes there and in the file's name: `Víno (N. N.).xml` titled “Nové víno” becomes `Nové víno (N. N.).xml`. Cues, setlists, the loaded song and unsaved text follow.
- An empty line starts a new verse. Names are optional: `[Chorus]` names all verses below it, up to the next name (`[]`: none), and **alone it repeats all of them**, so a chorus is written once, also one on several slides. In Markdown a line with `#` starts a verse and names it, a heading with nothing under it repeats the last one of that name, and `[C]` chords stay in the file. ChordPro is edited as it is too: directives and `[C]` chords stay.
- **On air:** a saved change to the verse on the screen shows at once (also while blanked, or with another song loaded). The verse is found again when others were added, removed or moved around it ([follow.js](follow.js)); one that was removed stays on the screen until the next take, and NEXT goes on from its place.
- **The file keeps its format** ([write.js](write.js)). ChordPro and Markdown open as the file itself. OpenLyrics, OpenSong, ProPresenter, SongBeamer, EasySlides, Quelea, VerseVIEW, VideoPsalm, MediaShout and text with HTML open as their verses as plain text, and a save changes only the edited verses in the file: authors, copyright, slide notes and sizes, and the lines that were not touched stay as they are. A verse sung several times is written once, and the song's order (`verseOrder`, `presentation`) follows. In OpenLyrics and OpenSong a new name becomes the format's own: `[Refrén 2]` is saved, and then shown, as `[C2]`.
- Unsaved text stays in the browser tab when something else is picked or the page reloads. A song somebody else changed meanwhile is never overwritten by accident: the editor offers their version or yours.

## From other programs

Every key and command is in [docs/reference/lyrics.md](../../docs/reference/lyrics.md). What it does not say:

- `lyrics/song` (a song path) loads it at its empty slide, so the output clears; the song already on air keeps its verse.
- `lyrics/index` takes that verse of the loaded song: the first is 1, and 0 is the empty slide. A repeated write takes it again, for example after loading another song: `curl -d 3 http://studio.local:8000/set/lyrics/index`.
- `lyrics/@suggest` is the search behind the Rundown's song field (its `x-ui.suggest`).
- `lyrics/@open { path, create? }` → `{ path, title, folder, format, text, base }`.
- `lyrics/@save { path, text, base, force? }` → the same and `verses`. A save whose `base` is not the file's any more is refused (`exists`, `not-found`).
- `lyrics/@rename { path, title }` is the editor's rename → the song as `@open` gives it; `{ path, name }` renames only the file, or a folder → `{ path, from }`. `lyrics/@delete { path }` deletes a song, or a folder with its songs, and `lyrics/@restore { path, trash }` puts it back; `{ path, raw, base }` gives a file the text it had. Every change replies with the `undo` that takes it back ([docs/extensions.md](../../docs/extensions.md#undo)). All refuse a path outside the songs folder.
