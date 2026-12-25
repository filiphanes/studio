# Media

The `media` extension is a switcher for OGraf's media graphics. It owns **media channels**, not sources: you connect a channel to a
graphics source once, and the panel (or a cue, or any client) switches what it plays. Every parameter, command and event:
[docs/reference/media.md](../../docs/reference/media.md) (generated from the manifest).

## Setting it up

1. **Channels** are players with a name and a kind (**Image**, **Video**, **Audio** or **Mixed**), e.g. **Program** and **Background**, or one
   per screen: `channel/media/<channel>` = `{ name, kind, order? }`, managed in the panel's header. The first start makes `program`.
2. **In OGraf,** add a source with a media graphic (Image, Video, Audio, Lower clip, Media from URL…) and link its media field to
   **Media · <channel> · File**. Link **Loop**, **Volume**, **Speed**, **Start**, **End** and **Position** too if those controls are wanted.

- **The panel only drives the channel.** It never reads OGraf's state, so it does not say whether a source is connected.
- **Several sources can follow one channel** (Program and Stage, or an image and a video source): they share the file and the transport,
  and only those whose kind matches the item are shown. Play, pause and stop need no link of their own.
- **Sources on different layers stay independent,** so a Background and a Program channel run together; the exclusive layer numbers of
  OGraf apply as always.

## The library

Images, videos and audio in the media store `files/ograf/media/`, the folder the Inspector's media picker also uses. Recordings by
track are in its folder `recordings`.

- **The listing holds every agent's files:** one only another agent has plays from there and says so in its tooltip. A rename or delete
  reaches every agent with that version of the file. Cues and playlists that name a renamed file follow it.
- **Rename and Delete** work only for paths inside `media/`; a renamed file keeps its extension and its folder. Undo (Ctrl/Cmd+Z) takes both back.
- **No transcoding:** the browser decides which files play; MP4/H.264 and WebM are the safe choices. (A web page in Playout plays no H.264:
  see [ext/gst](../gst/README.md) "Web pages".)
- **Thumbnails** are made in the browser (`@studio/media-thumb`: a frame of a video, once its card is in view); there is no ffmpeg.

**Playlists** (slideshows of images, videos or both) are **rundowns**: each cue a Media cue on the channel that goes on **at its end**, the list
looping. The panel makes them (a folder's menu, the files in view, files dropped on a playlist's card) and shows them as cards; their
order, lengths and transitions are edited like any rundown's, in the Rundown panel. Making or adding to one never changes the show's
active rundown. The panel knows no rundown records: it uses the service an extension declares as `media.playlists`
([docs/extensions.md](../../docs/extensions.md) "Contributions"). A playlist dragged to a rundown makes a Playlist cue, which plays the
rundown file in the OGraf **Playlist** graphic. An `.m3u` file is imported as a playlist (click), or plays as it is from a Playlist cue
(drag).

## Playing

- **The playhead is not reported by the players.** `media/<channel>/live` stores the moment playback began (`startedAt`, hub clock ms) and
  the base `position`; the panel, every renderer and a freshly opened output page compute the elapsed time as
  `position + (now − startedAt) × speed`. So two windows stay together, and a refresh lands at the same frame. Only an explicit
  `position` write moves the playhead.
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
- **`in`**, **`out`**, **`duration`**, **`loop`**, **`volume`** and **`speed`**: `speed` takes 0.25 to 4 (the panel offers up to 2×), and a change
  keeps the visible playhead.
- **Commands** take `{ channel }` or the channel id: `media.playPause` (`K`), `media.stop` (`Shift+K`) and `media.restart` (seek to the in point
  and play). From the keyboard they act on the channel the Media panel shows.
- **`media/@suggest { q, limit?, address? }`** searches the media store of every agent by file and folder name; a channel that plays one kind is
  offered only that kind. Without a text it lists the newest files, without the recordings, which would fill the list.
