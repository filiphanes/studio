# Chat

The operators' shared chat, for those without an intercom: every station reads and writes the same history.

- **Roles:** operators pick what they do next to their name in the top bar (director, lyrics, sound, lights, camera, video, stage; several at once). A message goes to **Everyone** or to a role somebody else online has. One to a role pops up only at the stations that have it; the history shows everything to everyone. A role is the browser's and stays until it is changed. It is part of its presence token (`public/presence.js`), so nothing about it is stored in the show.
- **Popups:** a message pops up on every other station, over whatever panel is open, and stays until someone there presses **Seen**. Unread messages share one popup. It takes no keyboard focus, so GO still works while it is up. A station that reloads or reconnects gets what it has not seen from the last ten minutes. Under their own messages, senders read who has seen them.
- **Where they do not appear:** on output pages and on single-panel pages (`/panel.html`), which may be on a projector. A tablet or phone that should get messages opens the full interface. A station is a browser: its tabs share one Seen, and two browsers are two stations.
- **One tap** sends **Stand by**, **Go** or **Problem** at once, in the sender's language.
- **History:** each message is a record of its own, `chat/message/<id>`, written by the backend, so two stations sending at once never overwrite each other. The newest `config.maxMessages` (500) are kept. While the backend is offline the history stays readable and nothing can be sent.
- **From other programs:** `chat.send { text, author?, station?, to?, level? }` posts a message and returns its key ([docs/reference/chat.md](../../docs/reference/chat.md)).
