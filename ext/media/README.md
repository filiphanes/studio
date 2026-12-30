# Media

The `media` extension is a switcher for OGraf's media graphics. It owns **media channels**, not sources: you connect a channel to a
graphics source once, and the Library (or a cue, or any client) switches what it plays. The **Player** panel shows every channel, each with its
transport, timeline and settings. A click on a channel's name selects it: the Library plays files there, and the keys act on it. Every parameter, command and event:
[docs/reference/media.md](../../docs/reference/media.md) (generated from the manifest).

## Setting it up

1. **Channels** are players with a name and a kind (**Image**, **Video**, **Audio** or **Mixed**), e.g. **Program** and **Background**, or one
   per screen: `channel/media/<channel>` = `{ name, kind, order? }`, added with the Player's ＋ and managed in the ⋯ of its row. The first start makes `program`.
2. **In OGraf,** add a source with a media graphic (Media, Lower clip…) and link its media field to
   **Media · <channel> · File**. Link **Loop**, **Volume**, **Speed**, **Start**, **End** and **Position** too if those controls are wanted.

- **The Player only drives the channel.** It never reads OGraf's state, so it does not say whether a source is connected.
- **Several sources can follow one channel** (Program and Stage, or a Title card and a Lower clip): they share the file and the transport,
  and only those whose kind matches the item are shown. Play, pause and stop need no link of their own.
- **Sources on different layers stay independent,** so a Background and a Program channel run together; the exclusive layer numbers of
  OGraf apply as always.

## The library

Images, videos and audio in the media store `files/ograf/media/`, the folder the Inspector's media picker also uses. Recordings by
track are in its folder `recordings`. The Library shows them under **Media** ([library-media.js](library-media.js)).

- **A file goes on the channel selected in the Player of the layout**, when that one plays its kind, else on the first channel that does; its
  menu names the others.
- **The listing holds every agent's files:** one only another agent has plays from there and says so in its tooltip. A rename or delete
  reaches every agent with that version of the file. Cues and playlists that name a renamed file follow it.
- **Rename and Delete** work only for paths inside `media/`; a renamed file keeps its extension and its folder. Undo (Ctrl/Cmd+Z) takes both back.
- **No transcoding:** the browser decides which files play; MP4/H.264 and WebM are the safe choices. (A web page in Playout plays no H.264:
  see [ext/gst](../gst/README.md) "Web pages".)
- **Thumbnails** are made in the browser (`@studio/media-thumb`: a frame of a video, once it is in view); there is no ffmpeg.

**Playlists** (slideshows of images, videos or both) are **rundowns**: each cue a Media cue on the channel that goes on **at its end**, the list
looping. They are made in the Library (from a folder, the files in view or one file) and stand at the top of Media; files dropped on one
are added. Their order, lengths and transitions are edited like any rundown's, in the Rundown panel. Making or adding to one never changes the show's
active rundown. The Media extension knows no rundown records: it uses the service an extension declares as `media.playlists`
([docs/extensions.md](../../docs/extensions.md) "Contributions"). Open one in the Rundown panel to play it. An `.m3u` file is
imported as a playlist with a double-click.

## Playing

- **The playhead is not reported by the players.** `media/<channel>/live` stores the moment playback began (`startedAt`, hub clock ms) and
  the base `position`; the Player, every renderer and a freshly opened output page compute the elapsed time as
  `position + (now − startedAt) × speed`. So two windows stay together, and a refresh lands at the same place. Only an
  explicit `position` write moves the playhead.
- **A clip starts a moment after the take**, on every page at once: `startedAt` is `startDelayMs` (the manifest's `config`, 150 ms) ahead
  of a take, a play or a seek, and by then each page has the clip ready on its first frame (see [OGraf](../ograf/README.md)). More
  helps slow files and machines, `0` starts clips as soon as each page can. A page that is not ready in time starts late and is not
  hurried. Images do not wait.
- **Pause** freezes the item while it stays on air; **Stop** takes it off air and keeps the position, so Play resumes where it stopped. The
  playhead holds at the trim out point or the file's duration, and a looped item wraps there. Play on a finished item starts it again from
  **Start**.
- **Sound in a browser tab:** the volume starts at 100 %, but the browser's autoplay policy can block sound in a normal tab until somebody
  clicks (OBS browser sources normally allow it). A renderer page refreshed without a click starts a blocked element muted and gives it
  its sound back as soon as playback runs, so an on-air clip keeps playing instead of holding a frozen frame.

## From outside

Any client writes the channel's parameters, `media/<channel>/<param>`:
`curl -d '"/files/ograf/media/clip.mp4"' http://studio.local:8000/set/media/program/file`. A parameter is the last write; the live record is
the state. Out-of-range numbers are clamped (the reply carries the value written).

- **`file`** is a take: play from the beginning, unblank, unpause, reset the trim (title and kind come from the file name). The same file
  again restarts it. A plain write is a cut.
- **`media.take { channel, file, transition? }`** is the same with a way in, `transition: { style, duration }` (`fade`, `dip`, `slide`, `zoom`;
  ms); a Rundown cue uses it when it, its group or its rundown has a transition. The live record carries it (null for a cut), and a source
  linked to the channel's file gets it along with the file. **A picture fades into a clip only in one source that shows both** (**Media from
  URL**): an Image and a Video source side by side are two sources, and the one hides as the other shows.
- **`paused`** commits the position; resuming goes on from it (at the out point: restart from the in point). It is not a linkable value:
  every source linked to the channel's file freezes and resumes with it.
- **`blank`**: `true` stops (off air, position kept), `false` plays.
- **`in`**, **`out`**, **`duration`**, **`loop`**, **`volume`** and **`speed`**: `speed` takes 0.25 to 4 (the Player offers up to 2×), and a change
  keeps the visible playhead. An in point past the playhead moves it there. A new file starts untrimmed and at speed 1; a cue sets its own
  after it (the timeline of a Media cue in the Inspector).
- **`stream`** is what is played of a video: `audio_video`, `video` (its picture, silent) or `audio` (its sound; the screen stays free for what
  is below). It changes a running video without a restart, and it stays for the next files, as loop does. An image or a sound file
  plays as it is. Every source and Playout input that follows the channel's file follows it, without a link of its own.
- **Commands** take `{ channel }` or the channel id: `media.playPause` (`K`), `media.stop` (`Shift+K`) and `media.restart` (seek to the in point
  and play). From the keyboard they act on the channel whose controls have the focus, else on the one selected in the Player.
- **`media/@suggest { q, limit?, address? }`** searches the media store of every agent by file and folder name; a channel that plays one kind is
  offered only that kind. Without a text it lists the newest files, without the recordings, which would fill the list.

## Online

Enter in the Library's search also searches YouTube and Pexels, or opens a YouTube or Pexels link that was pasted.
YouTube is the **Online** section ([library-online.js](library-online.js)); Pexels has its own **Pexels** section beside it
([library-pexels.js](library-pexels.js)), with its own search button and results. A result can be previewed in the operator's
browser and downloaded; from then on it is a file of the media library like any other. Nothing goes on air directly from the
internet, and nothing is downloaded without a click. Commands and keys: [docs/reference/media.md](../../docs/reference/media.md).

- **Tools.** YouTube searches and links use `yt-dlp`, downloads `ffmpeg` too: on `PATH`, or `config.ytDlp` / `config.ffmpeg`,
  `STUDIO_YTDLP` / `STUDIO_FFMPEG`. A missing tool is reported as `unsupported` before a job starts. Keep `yt-dlp` current for
  YouTube. Pexels searches and links use the Pexels API: set `config.pexelsApiKey` or `STUDIO_PEXELS_API_KEY` (a free key from
  pexels.com/api). Pexels downloads are direct HTTP and need neither tool. Without a key, YouTube results still show and the
  Pexels section says why it failed; one provider failing does not hide the other's results.
- **Formats.** YouTube: **Audio** is MP3 and **Video** is MP4; its button asks for the quality, the most lines it may have
  (360p to 4K), and YouTube gives the best it has up to that. Live streams can be listened to but not downloaded. Pexels: a photo
  downloads as its original JPG (**Image**), a video as the best MP4 up to the chosen quality.
- **Files.** Downloads land in `files/ograf/media/` as `Artist - Title.mp3|.mp4` or `Photographer - Title.jpg` (names made unique)
  through the hub's `/files` API, so they replicate like any other media file. Keep Media and OGraf enabled.
- **Commands.** `media.resolve { input }` and `media.search { query, limit? }` (YouTube) or `media.searchPexels { query, limit? }`
  (Pexels photos and videos, interleaved) reply with what they found, to the one who asked: each item has its `pageUrl`, and in
  `formats` the files the library has of it already, by the name a download gets. `media.download { url, format, height? }` takes
  the `pageUrl` of an item, or any link to one YouTube video, Pexels photo or Pexels video, and replies with the job id; the progress
  is in `media/job/<id>`, cleared on restart. Formats are `audio` and `video` for YouTube, `video` for Pexels videos and `image` for
  Pexels photos. A video without `height` has at most `videoHeight` lines (720).
- **Limits.** Jobs run `maxConcurrent` at a time (1) and keep `maxJobs` (50); files are capped by `maxFileMb` (2048 MB). There
  is no authentication on the hub.
