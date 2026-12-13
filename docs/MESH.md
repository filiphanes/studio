# Design: the show mesh

**Status: built, with open parts.** Every show machine runs the same agent (`studio-agent`), and the agents of one show form one Zenoh router mesh. The rules that hold now are in [AGENTS.md](../AGENTS.md) "The show mesh", and the operator's view is in [README.md](../README.md). This file has two parts:

- a short account of what is built, kept because code and tests link to its sections;
- the design of what is still open.

The phase-by-phase results logs and the migration plan were removed when the plan finished (phase 11). They are in the git history of this file.

## Still open

In the order a show would feel them:

- **Security** (phase 3, skipped): authentication in the native client, users and ACL by role, the REST API off by default, the show lock, credentials at admission. See "Isolation and access".
- **Output nodes:**
  - the rest of the files work: placement weighed by disk space;
  - the zenoh-pico profile;
  - 1+1 target nodes in playout.

  See "Output nodes".
- **Remote operators:** roles and identity, pending state in panels, stations that schedule GO and NEXT, longer leases, stream downsampling, the edge agent. See "Remote operators".
- **Lifecycle leftovers:** see "Lifecycle".
- **Not measured:** replication at tens of thousands of keys, Wi-Fi links, and a managed switch that filters multicast. See "Phase 0 results".

## Concepts

| Term | Meaning |
| --- | --- |
| **Agent** | The program on every show machine (`studio-agent`): a Zenoh router in the mesh, storages for the domains it hosts, the UI, and the launcher of its backends. The product is still called Studio Hub, and the bus keeps its `hub/` root. |
| **Node** | A participant that owns part of the key space and announces itself: a Node controller (lyrics, playout), a Rust engine (gst), a C engine (dmx, possibly on an ESP32). |
| **Address** | Where a node's keys live: `<kind>` for a single-instance node (`lyrics`), `<kind>/<name>` for one of several (`gst/video-a`). |
| **Owner** | The one node that writes a key. |
| **Document** | A shared record with no owner (layouts, keymaps, config). Written directly; the last writer wins. |
| **Domain** | A key expression replicated as a unit: one per core root, one per extension. |
| **Site** | The agents on one LAN. The **venue site** holds everything the show depends on; a remote site holds operators only. |

The three planes:

| Plane | Who | Rule |
| --- | --- | --- |
| **Output** | gst, dmx, browser windows, output pages | Keeps playing with nothing else alive. |
| **Control** | controllers and the shared show state | Survives the loss of any one machine. Losing it costs control, never output. |
| **Operators** | browsers | Connect to any agent, and move to another when theirs dies. |

## What is built

### Rule 1: one writer per key

Every key under a node's address is written only by that node. Anyone else asks the owner:

```
get  set/<key>   payload: the value           (queryable declared by the owner on set/<address>/**)
     ?delete · ?expect=<revision>              remove the key · apply only if the key is still at that revision
     ?settle=<ms>                              (gst specs) reply once what it builds plays or fails: + { status, settled }
→    { ok: true, value, revision }            the value as applied (coerced, clamped)
→    error { message, code }                  400 invalid · 403 read-only · 409 stale expect · 503 no owner online · 504 timeout
```

The owner validates, applies, writes and replies, so no invalid value is ever visible, and `readOnly` needs no enforcement. A write while the owner is offline fails at once. Building can fail after the write (a gst pipeline with an unknown element, a device that is gone): that is the unit's status record, and a request with `settle` gets it in its reply, matched to its own write by the status's `revision` ([ext/gst/README.md](../ext/gst/README.md) "Writes"). Channels follow the same rule: `channel/<ext>/<id>` is owned by `<ext>`. Cue actions use `op: set`.

**Documents** (`layout/*`, `keymap/*`, `config/*`, `timer/*`, …) have no owner. Clients put them directly, and the consumer validates on read.

**Timestamps.** A writer stamps each write with its own session's id and its hybrid logical clock. The clock's physical part is the show clock (`bus.now()`).

Contract details: [docs/extensions.md](extensions.md) "Parameters"; [sdk/node/params.js](../sdk/node/params.js), [public/kv.js](../public/kv.js).

### Rule 2: the key space without `kv/`

A key is state unless it says otherwise. A key is not state when:

1. **It contains a chunk starting with `@`.** In Zenoh 1.x such chunks are verbatim: `*` and `**` never match them, so a storage or watch on `lyrics/**` never sees `lyrics/@search`.
2. **Or it is under a bus root:** `set`, `event`, `node`, `lead`, `clock`, `presence`, `svc`, `run`, `hub`, `command`, `kv`.

```
lyrics/index                       state, stored in the lyrics domain
gst/video-a/producer/in=1          state, owned by the gst node, set by playout
lyrics/@search                     a service (queryable)
lyrics/@command/next               a command
playout/main/@meter                a stream: never stored
layout/…, keymap/…, config/…       documents: the core domains
```

The wire key is the KV key. A put outside every domain is not stored. [public/keyexpr.js](../public/keyexpr.js) and [core/src/keyexpr.rs](../core/src/keyexpr.rs) follow Zenoh's verbatim rules (`test/native-zenoh.test.mjs` checks them against a router).

### Rule 3: replicate by domain

Each core root (`layout`, `keymap`, `config`, `channel`, `timer`, `catalog`, …) and each extension id is its own storage. Replication is on by default (`--no-replicate` turns it off). Domains never overlap.

Zenoh pairs replicas only when their storages have the same fingerprint: the key expression plus every replication setting. So:

- a domain is the unit of replication by construction;
- every host of a domain uses identical settings, generated in [core/src/router.rs](../core/src/router.rs) and never taken from per-machine settings.

**Readiness.** An agent waits for its own replica before it starts backends: an empty replicated storage subscribes only after its initial alignment. `wait_ready` waits for the storage's aligner queryable, whose key `aligner_key` computes.

**Reading a domain you don't host** works: a get reaches some complete storage. It is not necessarily the nearest one (see "Phase 0 results").

**Keep the KV small.** Only mutable show records belong in KV; immutable bulk (media, GDTF files, images) is files. A domain stays under about 10,000 keys until replication at scale is understood.

#### Placement

`config/domain/<id>` = `{ hosts, avoid }`, matched against each agent's `--name`. It limits where an admitted node's domain is stored. An installed extension's domain is always stored by its own agent. Without a record, every agent stores the domain. A change takes effect at the next start ([core/src/catalog.rs](../core/src/catalog.rs) `hosts_here`).

#### Persistence with replicas

- **State files keep each entry's timestamp** (format 4), and restore puts it back with that timestamp, so a returning replica's old values lose to newer ones.
- **Deletions are saved as tombstones** for the retention window (`--retention <days>`, default 7). The storages remember deletions for the same window.
- **The retention rule.** An agent whose saved state is older than the window (`data/state/alive`) sets it aside and takes the current state from a peer. If no peer answers within 4 s, it restores its own copy with a warning.
- **The namespace is the show,** so a laptop from last week's show cannot merge into this one.
- **Keys aligned into a replica are saved at the next clean shutdown.** Persistence follows puts, and alignment writes into the storage directly.

#### Show file

`hub/show/export` returns `{ "studio-show": 1, exported, namespace, keys }`: the core documents, channels and every domain's saved keys (not `ext/`, `catalog/` or `"persist": false` keys), read from whichever storage answers. `hub/show/import` puts them back. `data/state/` may be reset; a show file may not ([core/src/show.rs](../core/src/show.rs)).

### Discovery

An agent with a `--namespace` (the show) autoconnects to the routers it finds, by multicast scouting and by gossip with `multihop`; `--connect` seeds it where neither works. An agent without a namespace links only where told to, so two unrelated agents on one network never merge.

Routers route among themselves by link state:

- the mesh need not be complete (an agent with two network cards bridges them);
- routes heal when a link dies;
- a client whose router dies reconnects to the next endpoint.

### Sites

`--site` (default `venue`). An agent at any other site:

- serves the UI and reads the venue's state;
- takes no part in the clock election;
- launches no backends (its records say `remote`);
- stores no extension's or node's domain, so no replication of those crosses the internet link. It still stores the core domains.

### Local launch

Every backend runs **detached** and outlives its agent:

- stdin is `/dev/null`, and stdout and stderr go to `data/run/<id>.out.log` and `.err.log`, which the agent tails into its log;
- only a stop the agent asks for ends it: shutdown, disable, restart or reload;
- a stop is `ext/<id>/@shutdown` with `{ pid, agent }`, then a signal by pid after the grace period.

The **run token** is the only "already running" signal:

- **What the backend declares.** A backend declares `run/<agent>/<id>/<pid>` from its first moment (the Node SDK, gst-host, dmx-host), with `<agent>` from `STUDIO_NAME`. The agent follows `run/<its name>/*/*`.
- **Adopting.** An agent adopts a backend whose token it sees instead of starting another. A disabled extension's leftover backend is adopted, then stopped.
- **After a crash.** `data/run/running` marks a run in progress, and a clean shutdown removes it. If the marker is still there at start, the agent waits up to 12 s for its enabled extensions' backends before starting new ones. A disabled extension's leftover is stopped whenever its token appears, without a wait. A stop during the wait cuts it short and keeps the marker, so the next start waits again.
- **A late reconnect.** If an old backend's token appears after the agent has started a new one, the agent stops its new one and keeps the old: that one is what is on air. A second process found later for an already adopted backend is asked to stop by its own pid.

**The launch list.** `config/ext/<id>` says whether an extension is on in the show; the document `config/agent/<name>` says which of the enabled backends this machine runs ([core/src/launch.rs](../core/src/launch.rs)): `{ "launch": ["gst"] }` only those, `{ "skip": ["gst"] }` all but those, no record all of them, so a one-machine show needs none. A change applies at once: a backend left out stops, and its agent's record says `elsewhere`; readers take `elsewhere` like `remote`, as no word on the extension. The agent still stores the extension's domain. The record's `config` sets an extension's configuration on that machine, over its manifest's (`{ "config": { "gst": { "node": "video-b" } } }`: the engine there is node `video-b`); a change restarts the backend. The Extensions panel's **This machine** switch edits the list of the station's agent.

There are no pid files. A backend run as an operating-system service ([ext/gst/service/](../ext/gst/service/)) has no `STUDIO_NAME`, holds no run token, and is no agent's to stop. `test/local-launch.test.mjs`, `ext/playout/test/playout-survive.test.mjs` and `ext/dmx/test/dmx-survive.test.mjs` cover it.

**Status records** are one per agent, `ext/<id>/<agent>`, and name the agent's session (`zid`). A record counts only while that agent's token `svc/studio-agent/<zid>` is up, so a departed agent's last word (a `running` from a machine that is gone) never speaks for the show. Readers merge the live ones: [public/extensions.js](../public/extensions.js) `extensionStatus`, gst's [owner.rs](../ext/gst/engine/src/owner.rs), playout and rundown, the backends through [public/agent-records.js](../public/agent-records.js). The agents that remain delete a departed agent's records after `STUDIO_DEPARTED_MS` (60 s: longer than a restart and its reconnect wait); the delete is stamped just after the record it removes, so an agent that came back and wrote again keeps its new one.

### Clock

Every agent holds `clock/<rank>/<zid>` (`--rank`). The lowest rank, then the lowest zid, serves `clock/time` (`{ t, by }`). Clients sample the master NTP-style, and they start a fresh estimate when `by` changes ([core/src/clock.rs](../core/src/clock.rs)). System clocks should be synced at the operating-system level (chrony, or PTP for video), so a failover is a step of milliseconds.

### Controller leadership

Every Node controller runs once per show; the others stand by ([sdk/node/host.js](../sdk/node/host.js)):

- **Election.** Each instance holds `lead/<id>/<rank>/<zid>`; the lowest rank, then the lowest zid, activates.
- **Standby.** A standby is connected and describes itself, but runs no `activate`, serves no `set` and writes nothing. Its agent keeps a replica of the domain.
- **Takeover.** When the leader's token goes, the next instance activates from that replica. It takes milliseconds after the leader's agent stops (`test/leadership.test.mjs`).
- **A healed split.** A leader that sees a better one exits, and its agent restarts it as a standby.
- **Fencing.** The leader's set requests carry `lead=<zid>`. gst-host refuses (409) a request on an owner's spec from anyone but the owner's elected leader ([ext/gst/engine/src/fence.rs](../ext/gst/engine/src/fence.rs)). An owner without leader tokens (a test, a script) is not fenced.

Promotion is automatic. It is not consensus: it relies on liveliness being accurate within the lease, and on fencing at the engines.

### Self-description

A node answers:

- `<id>/@info`: `{ contract, id, version, hash, kind, caps, urls }`;
- `<id>/@manifest`: the resolved manifest;
- `<id>/@ui/<path>`.

Once active, it holds `node/<id>/<instance>`. `hash` is a fingerprint of the folder, computed the same way by [core/src/manifest.rs](../core/src/manifest.rs) `fingerprint`. A new hash is a new version.

- **Node backends.** The Node SDK reads the folder ([sdk/node/describe.js](../sdk/node/describe.js)).
- **Engines.** gst-host and dmx-host carry their extension folder in the binary. Their builds run [sdk/node/describe-bundle.mjs](../sdk/node/describe-bundle.mjs), which writes the info, the resolved manifest and the UI files: JSON for gst's `build.rs`, C for dmx's Makefile. They answer `@info`, `@manifest` and `@ui/**` from the start, and hold `node/<id>/<zid>` once ready. A service-run engine therefore needs no folder on any agent: an operator admits it. dmx-host started without `STUDIO_EXTENSION` also reads its manifest and demo show from those copies.
- **Keys written before admission.** Until a node is admitted no agent stores its domain, so its writes are lost. The admitting agent creates the storage before it writes the admitted record, every agent stores an admitted node's domain when the record arrives, and the node writes its keys again when it sees its own record turn admitted (the Node SDK host, gst `kv::follow_admission`, dmx `hub_watch`).

#### Catalog, cache and admission

`catalog/<id>` is a core domain ([core/src/catalog.rs](../core/src/catalog.rs)):

- **Installed extensions.** An agent writes the record of each extension in its folder whenever the fingerprint changes.
- **Other nodes.** A node in no agent's folder is pending until `hub/ext/admit`. From then on its manifest is recorded, its domain is stored, and its UI is cached, so stations keep its panels while it is offline.

A panel runs with the full bus, so an unadmitted node's code never reaches an operator's browser.

#### The HTTP gateway

`/n/<id>/<path>` serves a node's UI files ([core/src/ui.rs](../core/src/ui.rs)):

- an installed extension's from its folder;
- an admitted node's from `data/catalog/<id>/<hash>/`, fetched from `<id>/@ui/<path>` on first use.

Every agent also serves `@ui/**` for what it installed, so any agent's gateway can load any installed extension.

An HTTP mount (`"http"` in a manifest) is served by every agent that installed the extension. The gateway forwards the request as a query on `ext/<id>/@http`, whatever the extension's status on that agent is, so the query reaches the backend on whichever agent runs it. It answers 503 only when no backend answers. `test/mesh.test.mjs` covers it.

### Node contract

```
run         liveliness  run/<agent>/<id>/<pid>             when launched by an agent: "this process runs"
presence    liveliness  node/<address>/<instance>          online = a token exists
leadership  liveliness  lead/<address>/<rank>/<zid>        controllers
info        queryable   <address>/@info
manifest    queryable   <address>/@manifest
ui          queryable   <address>/@ui/<path>
set         queryable   set/<address>/**                   Rule 1
commands    queryable   <address>/@command/<id>
services    queryable   <address>/@<op>
state       put         <address>/<path>                   written only by this node
streams     put         <address>/<path>/@<stream>         never stored
events      put         event/<kind>/<name>
config      document    config/<address>
clock       query       clock/time
files       queryable   @files/<agent>                     every agent: its files folder, by range
```

Every node validates every `set`, never writes another node's keys, and writes its records again when a new agent appears. A twin that finds its address already held (by an engine token or by leadership) stays inert or stands by.

### Several instances

Output kinds are multi-instance. A gst engine's keys are `gst/<node>/…` (`STUDIO_GST_NODE`, else `config.node`: the manifest's, or the machine's in its launch list, `config/agent/<name>` `config.gst.node`; default `main`). Inside the engine and inside playout they stay node-relative (`gst/producer/<id>`) and are mapped at the edge ([ext/gst/engine/src/kv.rs](../ext/gst/engine/src/kv.rs) `Bus`, [ext/playout/node.js](../ext/playout/node.js)).

An engine holds `gst/<node>/@engine/<zid>`, and a second engine with the same name stays inert. Playout targets the node in `config/playout`. dmx has no node names yet, so one dmx engine runs per show (`dmx/@engine/<zid>`).

**What a node can run** is the node's, not the manifest's: every gst node shares one manifest, and the engine reports the factories it has in `gst/<node>/status` field `elements`. Playout refuses a record whose optional runtime (NDI, DeckLink, Pango text, a local window) is missing as `unavailable`, naming what to install, and its add menus mark those kinds as not on the node ([ext/playout/pipelines.js](../ext/playout/pipelines.js) `RUNTIME_FACTORIES`). They can still be added, for a node that gets the plugin later or for another node.

A Node extension whose manifest says `"instances": "agent"` runs one instance on every agent, with no leader election ([sdk/node/host.js](../sdk/node/host.js)). Each instance is named by its agent (`ctx.instance`) and owns only `<id>/<agent>/…`; it has no channel records, since every instance would own the same ones. What the instances share is documents (`config/<id>/…`), which any station writes. Commands reach every instance, and each acts on its own part. [ext/browser-windows](../ext/browser-windows/README.md) works this way: each window is a document `config/browser-windows/<id>` that names its machine, that machine's instance opens it, and each machine reports its displays and windows in `browser-windows/<agent>/status`.

### Files

Every agent serves its files folder on `@files/<agent>` ([core/src/files.rs](../core/src/files.rs) `serve_bus`). A query whose payload is `{ "path": "<ns>/<path>" }` gets `{ size, mtime, sha256, zid }` (`zid` is the agent's session, so an engine tells its own agent's answer from the others'); one that adds `offset` (and `length`, at most 4 MiB) gets those bytes. Only an agent that holds the file answers. With `"list": true` the path is a folder, and the answer is its entries as the HTTP listing gives them (empty when the agent has no such folder). With `op` (`delete`, or `rename` with `name`) plus the `size` and `mtime` of a version, the agent applies that change to its own file of that version and answers `{ done }`; a file of another version is left alone.

- **Time.** An upload's time is the show clock's (the agent asks `clock/time` when it writes the file), so agents order copies the same way whatever their own clocks say. A file copied onto a disk by hand keeps that machine's time.
- **Hash.** An upload's SHA-256 is kept from the upload. Any other file is hashed when first asked for: before the reply up to 256 MiB, in the background above that (the reply carries the hash once it is known). Hashes are cached by path, size and time, in memory.

**Over HTTP from any agent.** A GET or HEAD of `/files/<ns>/<path>` that an agent cannot serve from its own folder is answered from the agent with the newest copy (`serve_remote`): the same headers that agent would give (ETag, Last-Modified, the type), Range and `If-None-Match`, and `x-studio-file-agent` naming the source. The body is streamed in 4 MiB range queries and nothing is kept, so it works only while that agent is up. This covers a namespace the agent does not have too. A folder's listing holds every agent's entries: an entry only another agent has carries `agent` (the one with the newest copy), so a recording made on a video machine is in every library. An upload stays on the agent it was sent to. A delete or rename of a file is applied there and sent to every agent (`op`), so each copy of that version follows, and one only other agents have is deleted or renamed where it is; the reply's `agents` names them. A folder is deleted or renamed on the agent it was sent to only, since other agents' folders may hold files of their own.

**Writing over the bus.** A client without HTTP writes with a query on `@files/<agent>` whose payload is the file and whose attachment is `{ "op": "put", "path": "<ns>/<path>" }`. The agent writes it as it writes an HTTP PUT (`write_in`: the show clock's time, announced), within the same size limit. Every agent has a namespace for each extension installed on it and for each node admitted to the show, so an engine with no folder on any agent still has its files.

**An engine's own files.** dmx-host keeps its show files, GDTF files and artwork on the agents ([ext/dmx/engine/host/files.c](../ext/dmx/engine/host/files.c)): it reads the newest copy, lists every agent's `dmx/shows/`, and writes to its own agent, or to every agent when it runs as a service with none. Nothing is on its own disk, so it runs on any machine of the show. `test/engine-describe.test.mjs` saves, lists and loads with dmx-host as a service. The GDTF import and the show files stay in the engine: the station's copy of the engine (`ext/dmx/lib/show.wasm`) has no GDTF importer, and a cue can load a show with no panel open. An engine with too little memory for a GDTF file (an ESP32) would need the import elsewhere.

**Pulled folders.** `config/files` = `{ "pull": [{ "folder": "<ns>/<path>", "hosts"?, "avoid"? }] }` names folders the agents keep copied from each other (`FileStore::follow_pulls`), placed like a domain (`hosts`/`avoid` against each agent's `--name`; an agent at a remote site pulls nothing). An agent copies a file another agent has in a newer version, or that it lacks, by ranges, checked against the SHA-256 and given the source's time. It checks when the record changes, when an agent announces a change in the folder, and once a minute. A file changed in the last 10 s waits, so a recording is pulled when it is finished. A pull keeps `STUDIO_FILES_RESERVE_MB` (1024) free on the agent's disk, as the gst engine does for its copies: a file that would take that space is left out, and the agent says so once, in its log and as a warning `event/<ns>/pull` (`code: "no-space"`, `data: { folder, agent, files, bytes, reserve }`), again only when the shortfall changes. Nothing is deleted by a pull: deletes travel as above. Playout records into `shared/recordings/` by default, so `{ "pull": [{ "folder": "shared/recordings" }] }` puts every recording on every agent. So a page or graphic rendered on an output machine, or a tablet connected to another agent, loads media from wherever it is.

A spec names a file as `studio-file:<ns>/<path>`, with the segments percent-encoded, not as a path on some machine. Playout writes its media and recordings this way ([ext/playout/server/templates.js](../ext/playout/server/templates.js) `studioFile`). The gst engine resolves a reference under its own files folder (`STUDIO_FILES_DIR`): to a path for a `location` property, to a `file://` URI for any other ([ext/gst/engine/src/mirror.rs](../ext/gst/engine/src/mirror.rs)). A malformed reference fails the set.

- **Reading.** A Producer reads what it names. Before it is built, it reports `loading` with the files it names, and the engine brings each file up to date:
  - It asks `@files/*`, and the agent with the newest copy answers.
  - A local copy of another size or time is replaced: it is copied by ranges into a hidden file, checked against the source's SHA-256 when it reported one, given the source's time, and renamed into place.
  - With no agent answering, a local copy is used as it is, so an output node keeps playing on its own.
  - A file no agent has is the unit's error, retried like a failed build.
- **Writing.** A Consumer writes what it names (a recording); the engine only makes its folder.
- **The copies are a cache.** The engine lists the copies it made in `.studio-mirror.json` in its files folder and never touches a file it did not copy. A copy follows its source: when an agent announces a change to it, and every 10 minutes, the engine asks the agent the copy came from. A new version is copied again. A copy is removed only when that agent answers that the file is gone and no other agent has that version, so an agent that cannot be reached (a split) removes nothing. Before a copy, the disk keeps `STUDIO_FILES_RESERVE_MB` (1024) free, and the copies stay within `STUDIO_FILES_CACHE_MB` when it is set: the copies used longest ago are evicted, never one a unit names, one in a prefetched folder, or the last copy of its version; when nothing can go, the unit's error says there is not enough disk space.
- **Prefetch.** `gst/<node>/prefetch` = `{ "folders": ["<ns>/<path>", …] }` names folders the engine keeps copied ahead, so a clip taken straight to program does not wait in `loading` ([ext/gst/engine/src/prefetch.rs](../ext/gst/engine/src/prefetch.rs)). It lists them on every agent (subfolders to 8 levels), copies what is not current, and does so again when a file in them changes on an agent (`event/<ns>/file`) and once a minute. `gst/<node>/prefetch/status` reports `copying`, `current` or `error`, with the counts and the files that failed.

The engine's files folder should be its own agent's, so that agent serves the copies too. `ext/gst/test/gst-mirror.test.mjs` covers the engine with two agents: a file only one of them has, a newer upload, a missing file, the first agent gone, a merged listing, a prefetched folder kept copied through an upload, a copy evicted to make room, and a copy removed after its source was deleted. `test/mesh.test.mjs` covers HTTP from the other agent: whole, by range, revalidated, listed, a namespace it lacks, and the source gone; and pulled folders (settled files only, subfolders, the source's time), deletes and renames reaching the copies of that version, another version left alone, and a pull that does not fit stopping at the reserve and saying so once.

## Still open: the designs

### Isolation and access

A mesh of self-describing nodes makes "trusted LAN, no authentication" untenable. Venue networks carry guests, hired crews and streaming vendors. Today any of them can reach the REST API on `0.0.0.0:8000` and run code through Logic. Zenoh's own mechanisms carry the planned model:

- **Namespace:** the show. This is the only isolation today.
- **Authentication:** username and password on every link, one user per kind of participant (`agent`, `node`, `station`). Nodes receive theirs at admission.
- **Access control by role** (Zenoh ACL, matching username, interface, certificate name or protocol):
  - `station` users may put only documents and may query anything, including `set/**`. Rule 1 then holds even against a modified browser.
  - `node` users may put state, streams and events, and may declare queryables.
  - The guest Wi-Fi interface is denied everything.
  - No rule uses zids, which are not authenticated.
- **Downsampling per interface:** meters leaving on Wi-Fi are limited (for example to 10 Hz).
- **REST API off by default.**
- **A show lock** that, while on, refuses launch changes, dev mode, new node versions, admission and placement changes.

Limits:

- **No runtime ACL changes.** Zenoh 1.10.2 cannot change its ACL at runtime, so rules name roles, not admitted nodes. Each owner enforces ownership within the `node` role through the `set` request.
- **The native client** ([public/zenoh-native/](../public/zenoh-native/)) must implement Zenoh's user and password handshake.
- **zenoh-pico 1.10.2 has none,** so pico nodes need another way in, still to be designed.

### Output nodes

An output node keeps playing with nothing else alive:

- **Local state.** Its agent hosts its domain, which is its desired state.
- **Local media.** It mirrors the files its specs name from the agents and plays its own copies (built, see "Files"). A unit waits in `loading` while its files are copied, and a file no agent has is that unit's error; a `set` is not refused for it.
- **Its own clock.**

What is missing:

- **The rest of the files work** (see "Files"):
  - **Pulls are placed by hand.** `config/files` names agents; nothing weighs their free disk space. A pull that does not fit stops at the reserve and says so, but nothing moves it to an agent with room.
  - **A file copied onto a disk by hand** has that machine's time, which may not agree with the show clock; an upload is the reliable way to replace media.
  - **Prefetch is per folder and set by hand.** Nothing derives it from rundowns or playlists, and a file outside the prefetched folders is still copied when a unit first names it.
  - **Eviction knows only the engine's files.** Recordings and other files on that disk count against the free space but are never removed.
- **One lighting engine.** A show runs one dmx engine; the first holds `dmx/@engine/<zid>`, and another one stays inert. There are no per-node dmx addresses and no fencing.
- **The zenoh-pico profile** (an ESP32 dmx node):
  - it answers `@info`, `set` and its services, and keeps its records small;
  - it serves no UI; its manifest names a UI package (`"ui": { "from": "library", "package": "dmx", "contract": 2 }`), and the agents serve that UI.
- **1+1 redundancy in playout.** A controller record naming several target nodes, with the same spec sent to both, needs its own design for:
  - inputs shared by channels on different nodes;
  - statuses from two engines;
  - WHEP per node.
- **Separate releases.** gst and dmx ship in the agent's payload today; they should ship as their own releases.

### Remote operators

Some operators work over the internet. The link is slow (50–200 ms round trips), lossy, shared with the programme stream and untrusted. The design treats it as a **network split waiting to happen** and places nothing the show depends on behind it. Sites are built; the rest is open.

**Getting in.** Neither way opens an inbound port at the venue.

- **A VPN** (WireGuard, Tailscale). Nothing in the agent changes. It works as soon as authentication and roles exist.
- **An edge agent** on a public host:
  - venue agents connect outbound to it over TLS or QUIC with mutual certificates;
  - remote browsers reach it over HTTPS with a real certificate;
  - it holds no domains and serves UIs from the catalog cache;
  - its ACL and downsampling are the boundary.

A remote laptop should still run its own agent (router and UI, core domains only), so its UI survives an outage of the edge or the VPN.

**Identity and roles.**

- **Personal logins.** One per remote person, so withdrawing one cuts off that person and nobody else.
- **ACL roles scoped to addresses.** `remote-graphics` may query `set/ograf/**` only; `remote-producer` may only read.
- **Account changes** restart the edge agent.
- **Audit.** A station puts the person's name in each `set` request's attachment, and owners record it in their events.

**Latency.**

- **Pending state.** A remote press shows "sent" until the owner's reply confirms it.
- **Scheduled triggers.** Timing-critical triggers are scheduled on the shared clock instead of fired on press. Built: playout's take has `startAt`, and every SDK command (rundown GO, presenter NEXT) and dmx-host's (lighting GO) take `startAt=<hub ms>` as a request parameter ([sdk/node/commands.js](../sdk/node/commands.js)). Open: the stations that send it, with the lead a remote link needs.
- **Longer leases.** Remote sessions take a long lease (as browsers do, 180 s), so a flaky link does not flap presence.

**Bandwidth.**

- No replication crosses the link.
- Meters are downsampled to a few Hz where they leave the venue.
- Remote traffic gets the lowest priority.
- Previews are low-bitrate proxies over WebRTC, with TURN at the edge.

**Remote sites with outputs** are second full sites, with their own agents, output nodes and leaders. Media between sites travels over SRT, never over Zenoh.

### Lifecycle

- **Placement is static:**
  - `replicas` and volunteering in rank order are not built;
  - storages are added but never removed at runtime;
  - an agent restores into its storages after linking, rather than before.
- **After the rename,** the next release publishes `studio-agent-<version>-<target>` archives and rewrites [Formula/studio-agent.rb](../Formula/studio-agent.rb). Until then that formula names archives that do not exist. Homebrew users of `studio-hub` install `studio-agent` anew.
- **Possibly removable:**
  - the `@studio-sync` barrier;
  - client-side write timestamps for documents;
  - separate engine caches for nodes that have a local agent.

### Failure behaviour (target)

| Lost | Effect |
| --- | --- |
| A video or lighting machine | Its outputs go dark; a second node fed the same specs covers it (1+1, not built). |
| The machine running a controller's leader | The standby takes over within the liveliness lease. Output is unaffected. |
| The only reachable host of a domain | That domain cannot be read or changed until a host returns; its output node keeps playing. Keep at least two hosts for any domain that matters. |
| The machine a tablet was loaded from | The tablet reconnects to another agent. |
| An agent bridging two networks | The networks are cut apart unless another path exists; each side keeps playing. |
| The clock master | The next rank takes over. |
| The agent on an output machine | Its backends keep running and its next start adopts them. |
| A network split | Each side keeps playing; control works where the leader is; engines that see the old leader refuse a standby that promoted itself on the other side. After the split heals, each owned key merges safely (one writer); documents end last-writer-wins. |
| The internet link | The venue keeps full local control; remote operators see "disconnected, read-only". |

## Phase 0 results

The spike ([core/spike/](../core/spike/src/main.rs), `cargo spike [scenario…]`) ran on 2026-12-12. It used real Zenoh 1.10.2 routers with the storage manager linked statically, several routers per process, on loopback on one Mac, with a 1 s replication interval.

**Confirmed:**

- `@` chunks are verbatim, for storages, subscribers and gets.
- Domains replicate apart.
- A namespace isolates shows.
- Gossip with router autoconnect keeps A reaching C after B dies.
- Restores need original timestamps and tombstones. Without them, a returning replica overwrites newer values and deleted keys come back.
- Values restored before a fresh storage has started are lost.
- A get for a domain you don't host is answered by *a* complete storage, not the nearest one: two hops away instead of one, in all four runs.
- ACL cannot change at runtime in 1.10.2 (read in the source).

**Replication at scale is the open risk.** Initial alignment of an empty replica:

| Keys × value size | Total | Time |
| --- | --- | --- |
| 3,000 × 100 KB | 300 MB | 0.9 s |
| 10,000 × 100 B | 1 MB | 2.9 s |
| 30,000 × 100 B | 3 MB | 64 s |
| 30,000 × 10 KB | 300 MB | 193 s |

The time follows the number of keys, not the bytes, and grows much faster than linearly. A replica returning with 30,000 saved keys served stale values for about two minutes. A likely contributor is `LogLatest::remove_older` in the storage manager's replication log. Profile it and report it upstream; until then, domains stay under about 10,000 keys.

**Not run:** Wi-Fi links and a managed switch filtering multicast. They need show hardware.

## Open questions

- **Automatic or confirmed promotion.** Automatic is faster; operator-confirmed is safer during a split. Should the choice be per show, per controller, or global?
- **Lease length and replication interval.** Shorter means faster failover and repair, but more traffic and false positives. We start with Zenoh's defaults and measure.
- **Placement automation.** Is volunteering in rank order enough, or should placement weigh disk, wired links and machine role?
- **Pending-node preview.** May stations load a pending node's UI to decide on admission? The design says no.
- **Node runtime.** Agents that launch Node controllers need Node 22+: should the payload bundle it, or the agent require it?
- **Windows service packaging** for output nodes.
- **VPN or edge agent first** for remote operators.
- **Which roles may be remote.** A timing-critical GO cannot be, unless it is scheduled. Lyrics NEXT is in between.
- **Documents beyond layouts and keymaps.** Does any shared record need an owner after all (timers, operator presence)?
