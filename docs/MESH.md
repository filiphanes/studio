# The show mesh

Every show machine runs the same agent (`studio-agent`), and the agents of one show form one Zenoh router mesh. The rules for code are in [AGENTS.md](../AGENTS.md) "Several machines", and the operator's view is in [README.md](../README.md). This file has two parts:

- what is built: the contract every part on the bus keeps (code and tests link to its sections);
- the designs of what is not built yet.

## Still open

In the order a show would feel them:

- **Security:** authentication in the native client, users and access control by role, the REST API off by default, the show lock. See "Isolation and access".
- **Output nodes:** 1+1 output nodes in playout, a second lighting engine that takes over by itself, the zenoh-pico profile. See "Output nodes".
- **Remote operators:** roles and identity, pending state in panels, stations that schedule GO and NEXT, longer leases, stream downsampling, the edge agent. See "Remote operators".
- **Lifecycle leftovers:** see "Lifecycle".
- **Not measured:** replication at tens of thousands of keys, Wi-Fi links, and a managed switch that filters multicast. See "Phase 0 results".

## Concepts

| Term | Meaning |
| --- | --- |
| **Agent** | The program on every show machine (`studio-agent`): a Zenoh router in the mesh, storages for the domains it hosts, the UI, and the launcher of its backends. The product is called Studio Hub, and its own services are under `hub/`. |
| **Node** | A participant that owns part of the key space and announces itself: a Node controller (lyrics, playout), a Rust engine (gst), a C engine (dmx, possibly on an ESP32). |
| **Address** | Where a node's keys live: `<kind>` for a single-instance node (`lyrics`), `<kind>/<name>` for one of several (`gst/video-a`). |
| **Owner** | The one node that writes a key. |
| **Playback** | Values held over what was there, from a start until a release ("Held values"). |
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
get  set/<key>   payload: the value (JSON; none is null)   queryable declared by the owner on set/<address>/**
     ?delete                                    remove the key (takes no payload)
     ?merge                                     the payload is a JSON Merge Patch (RFC 7386) of the current value
     ?create                                    refused with `exists` when the key holds a value
     ?lead=<zid>                                the sender is that controller's leader (engines fence on it)
     ?startAt=<show ms>                         applied at that instant of the show clock, not on arrival; the reply comes then
     ?check                                     validated as if applied now; nothing is applied or written
     ?settle=<ms>                               gst specs only: reply once what it builds plays or fails, + { status, settled }
→    { ok: true, value, revision }             the value as applied (coerced, clamped, merged), its revision a string
→    error { message, code }                   a code of the table below
```

The owner validates, applies, writes and replies, so no invalid value is ever visible, and `readOnly` needs no enforcement. A write while the owner is offline fails at once (`offline`).

- **Every accepted set is a write.** The same value again gets a new revision and runs its handlers again: a set is a *take* (a cue fired twice fires twice). On a key that something holds it is a hand on that ("Held values").
- **There is no compare-and-set.** A key has one writer, so an edit of part of a record is a `merge` that the owner applies to the value it holds: objects merge, a null field removes, and anything else replaces, an array too. `create` is for a new record whose name two stations might claim at once. Two operators who edit the same field: the last one wins.
- **Parameters.** An owner refuses any parameter it does not take (`unsupported`), and `delete` with `merge` or `create` (`invalid`). Every owner takes `delete`, `merge`, `create`, `check`, `lead` and `startAt`; only gst takes `settle`.
- **Declared keys only.** An owner refuses a value for a key that its manifest's `properties` do not declare (`invalid`): a misspelt key would otherwise be stored, answered with `ok` and read by nobody. A stored key that is not declared, as another version of the extension may have left it, is not applied and stays as it is.
- **A check.** `check` asks whether a request would be accepted now, and goes with any other parameter. The owner answers as for the request itself, with the value as it would be applied and a null `revision`, or with the refusal; nothing changes, and no other request waits for it. What it finds is what the owner can tell without applying: the schema, and a value that names something missing (a song's file, a media channel, a cue). The Rundown checks a whole show this way (`rundown/@check`).
- **A start time.** `startAt` works as it does for a command ("Node contract"): the request is held until that instant, a time already past runs at once, and one more than 60 s ahead is `invalid`. Requests held for one instant run in the order they arrived. A Node owner's handlers get that instant as the time of the change (`updated`), and the write is stamped with it, or just after the owner's last write when that is newer. The Rundown sends a cue's requests this way. A document has no owner to hold it, so its writer waits.
- **A late request.** A query says how long its sender waits for the answer. A Node owner, whose handlers may take long, does not apply a request whose turn comes after that (`timeout`): the sender has been told that it failed, and may have asked for something else since.

Building can fail after the write (a gst pipeline with an unknown element, a device that is gone): that is the unit's status record, and a request with `settle` gets it in its reply, matched to its own write by the status's `revision` ([ext/gst/README.md](../ext/gst/README.md) "Writes"). Channels follow the same rule: `channel/<ext>/<id>` is owned by `<ext>`. Cue actions use `op: set`.

**Documents** (`layout/*`, `keymap/*`, `config/*`, `timer/*`, …) have no owner. Clients put them directly and whole, and the consumer validates on read. Nobody is there to do what `merge`, `create`, `settle` or `startAt` ask for, so `kv.put` refuses them on a document (`unsupported`). `kv.edit(key, change)` changes a part of one: it reads the document from the hub, changes it and puts it, and writes nothing when the read fails. Two stations that edit one document in the same instant can still cross: the last write wins.

The whole contract is in "Node contract" below; its implementations are [sdk/node/params.js](../sdk/node/params.js), [public/kv.js](../public/kv.js), gst's [kv.rs](../ext/gst/engine/src/kv.rs) and dmx's [commands.c](../ext/dmx/engine/host/commands.c), and [test/contract.test.mjs](../test/contract.test.mjs) checks them the same way.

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

Each core root (`layout`, `keymap`, `config`, `channel`, `playback`, `held`, `timer`, `catalog`, …) and each extension id is its own storage. Replication is on by default (`--no-replicate` turns it off). Domains never overlap.

Zenoh pairs replicas only when their storages have the same fingerprint: the key expression plus every replication setting. So:

- a domain is the unit of replication by construction;
- every host of a domain uses identical settings, generated in [core/src/router.rs](../core/src/router.rs) and never taken from per-machine settings.

**Readiness.** An agent waits for its own replica before it starts backends: an empty replicated storage subscribes only after its initial alignment. `wait_ready` waits for the storage's aligner queryable, whose key `aligner_key` computes.

**Reading a domain you don't host** works: a get reaches some complete storage. It is not necessarily the nearest one (see "Phase 0 results").

**Keep the KV small.** Only mutable show records belong in KV; immutable bulk (media, GDTF files, images) is files. A domain stays under about 10,000 keys until replication at scale is understood.

#### Persistence with replicas

- **State files keep each entry's timestamp** (format 4), and restore puts it back with that timestamp, so a returning replica's old values lose to newer ones.
- **Deletions are saved as tombstones** for the retention window (`--retention <days>`, default 7). The storages remember deletions for the same window.
- **The retention rule.** An agent whose saved state is older than the window (`data/state/alive`) sets it aside and takes the current state from a peer. If no peer answers within 4 s, it restores its own copy with a warning.
- **The namespace is the show,** so a laptop from last week's show cannot merge into this one.
- **Keys aligned into a replica are saved at the next clean shutdown.** Persistence follows puts, and alignment writes into the storage directly.

#### Show file

`hub/show/export` returns `{ "studio-show": 1, exported, namespace, keys }`: the core documents, channels and every domain's saved keys (not `ext/`, `catalog/` or `"persist": false` keys), read from whichever storage answers. `hub/show/import` puts them back. `data/state/` may be reset; a show file may not ([core/src/show.rs](../core/src/show.rs)).

### Discovery

**The name.** All hubs of a show have one mDNS name, `studio.local`, and the one that serves the clock advertises it ([core/src/mdns.rs](../core/src/mdns.rs)), so an address with that name opens a hub that runs, also after the first one is gone. A hub at a remote site advertises it on its own network.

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
- stores no extension's domain, so no replication of those crosses the internet link. It still stores the core domains.

### Local launch

Every backend runs **detached** and outlives its agent:

- stdin is `/dev/null`, and stdout and stderr go to `data/run/<id>.out.log` and `.err.log`, which the agent tails into its log;
- only a stop the agent asks for ends it: shutdown, disable, restart or reload;
- a stop is `ext/<id>/@shutdown` with `{ pid, agent }`, then a signal by pid after the grace period.

The **run token** is the only "already running" signal:

- **What the backend declares.** A backend declares `run/<agent>/<id>/<pid>` from its first moment (the Node SDK, gst-host, dmx-host), with `<agent>` from `STUDIO_NAME`. The agent follows `run/<its name>/*/*`.
- **Adopting.** An agent adopts a backend whose token it sees instead of starting another. A disabled extension's leftover backend is adopted, then stopped.
- **After a crash.** `data/run/running` marks a run in progress and names the machine's boot; a clean shutdown removes it. If the marker is still there at start, the agent waits up to 12 s for its enabled extensions' backends before starting new ones, unless the machine has restarted since: nothing can have survived that, so every backend starts at once (Windows names no boot, so there it always waits). A disabled extension's leftover is stopped whenever its token appears, without a wait. A stop during the wait cuts it short and keeps the marker, so the next start waits again.
- **State first.** Every domain's saved keys are back before any backend is waited for or started, and only then does the agent declare `svc/studio-agent/<zid>`. A client is `online`, and reads the KV, only once it sees that token, so a slow or dead backend never holds back what is on air.
- **Missing is not deleted.** A restarted hub has only what was saved; a status or a meter is back once its owner has written it again. So a watch keeps the value of a key that a hub it has just met does not have, and reports it deleted only if it is still missing after 10 s ([public/kv.js](../public/kv.js)). An output page never empties for a missing record at all: only blank and clear empty a screen.
- **A late reconnect.** If an old backend's token appears after the agent has started a new one, the agent stops its new one and keeps the old: that one is what is on air. A second process found later for an already adopted backend is asked to stop by its own pid.

**The launch list.** `config/ext/<id>` says whether an extension is on in the show; the document `config/agent/<name>` says which of the enabled backends this machine runs ([core/src/launch.rs](../core/src/launch.rs)): `{ "launch": ["gst"] }` only those, `{ "skip": ["gst"] }` all but those, no record all of them, so a one-machine show needs none. A change applies at once: a backend left out stops, and its agent's record says `elsewhere`; readers take `elsewhere` like `remote`, as no word on the extension. The agent still stores the extension's domain. The record's `config` sets an extension's configuration on that machine, over its manifest's (`{ "config": { "gst": { "node": "video-b" } } }`: the engine there is node `video-b`); a change restarts the backend. The Extensions panel's **This machine** switch edits the list of the station's agent.

There are no pid files. A backend started by hand (no `STUDIO_NAME`) holds no run token, and is no agent's to stop. `test/local-launch.test.mjs`, `ext/playout/test/playout-survive.test.mjs` and `ext/dmx/test/dmx-survive.test.mjs` cover it.

**Status records** are one per agent, `ext/<id>/<agent>`, and name the agent's session (`zid`). A record counts only while that agent's token `svc/studio-agent/<zid>` is up, so a departed agent's last word (a `running` from a machine that is gone) never speaks for the show. Readers merge the live ones: [public/extensions.js](../public/extensions.js) `extensionStatus`, gst's [owner.rs](../ext/gst/engine/src/owner.rs), playout and rundown, the backends through [public/agent-records.js](../public/agent-records.js). The agents that remain delete a departed agent's records after `STUDIO_DEPARTED_MS` (60 s: longer than a restart and its reconnect wait); the delete is stamped just after the record it removes, so an agent that came back and wrote again keeps its new one.

### Clock

Every agent holds `clock/<rank>/<zid>` (`--rank`). The lowest rank, then the lowest zid, serves `clock/time` (`{ t, by }`, `t` in its show time, so a new master carries on from the last one's clock). Clients sample the master NTP-style, and they start a fresh estimate when `by` changes ([core/src/clock.rs](../core/src/clock.rs)). System clocks should be synced at the operating-system level (chrony, or PTP for video), so a failover is a step of milliseconds.

### Controller leadership

Every Node controller runs once per show; the others stand by ([sdk/node/host.js](../sdk/node/host.js)):

- **Election.** Each instance holds `lead/<id>/<rank>/<zid>`; the lowest rank, then the lowest zid, activates.
- **Standby.** A standby is connected, but runs no `activate`, serves no `set` and writes nothing. Its agent keeps a replica of the domain.
- **Takeover.** When the leader's token goes, the next instance activates from that replica. It takes milliseconds after the leader's agent stops (`test/leadership.test.mjs`).
- **A healed split.** A leader that sees a better one exits, and its agent restarts it as a standby.
- **Fencing.** The leader's set requests carry `lead=<zid>`. gst-host refuses (`not-leader`) a request on an owner's spec from anyone but the owner's elected leader ([ext/gst/engine/src/fence.rs](../ext/gst/engine/src/fence.rs)). An owner without leader tokens (a test, a script) is not fenced.

**The lighting engine is elected the same way** ([ext/dmx/engine/host/lead.c](../ext/dmx/engine/host/lead.c)), with `lead/dmx/<rank>/<zid>`. It also sends to the lights past the mesh, so it takes more care that only one runs:

- **One after the other.** An engine that is elected waits until no other one holds `svc/dmx/<zid>`, which goes after the last frame.
- **A healed split.** The worse one exits, and its agent restarts it as a standby. Of each key the newer write stays ("Newest wins").
- **Its hub crashes, and it lives on.** A standby elsewhere takes over, so the engine stops sending as soon as its link is closed. When the hub is back it starts over from the stored show, which holds what the other one wrote. Without a standby it keeps sending, and keeps its show when the hub is back. An engine that comes up elsewhere meanwhile runs too, and both send, since neither can see the other; if that one still runs when the hub is back, the first one starts over from the stored show.

`ext/dmx/test/dmx-takeover.test.mjs` covers these with two hubs, and counts the engines that send.

**The video engine is not elected.** A second gst engine with the same node name stays inert, also when the first is gone, because a node is a machine, not a role: its cameras, capture cards, screens and window positions are that machine's. A takeover by name would start those specs where the devices are missing. It could also send a stream twice: an engine outlives its hub and keeps streaming, and its token is gone meanwhile. And a better rank that comes back would restart every pipeline on air. The spare video machine is a node with a name of its own ("1+1 output nodes").

Promotion is automatic. It is not consensus: it relies on liveliness being accurate within the lease, and on fencing at the engines.

### The catalog

`catalog/<id>` is a core domain ([core/src/catalog.rs](../core/src/catalog.rs)): `{ id, hash, version, manifest, agent }`, one record per extension of the show, with its resolved manifest. An agent writes the record of each extension in its folder at every scan and whenever the folder's `hash` changes (a fingerprint, [core/src/manifest.rs](../core/src/manifest.rs) `fingerprint`): a new hash is a new version, which stations reload. The record of an extension that only a departed agent had stays, so its panels stay, until `hub/ext/forget` (the Extensions panel) takes it out.

#### The HTTP gateway

`/n/<id>/<path>` serves an extension's UI files ([core/src/ui.rs](../core/src/ui.rs)):

- one installed on this agent: from its folder;
- one installed only on another agent: from `data/catalog/<id>/<hash>/`, fetched from that agent's `<id>/@ui/<path>` on first use.

So any agent's gateway loads any extension of the show. `test/catalog.test.mjs` covers it.

An HTTP mount (`"http"` in a manifest) is served by every agent that has the extension installed and enabled. The gateway forwards the request as a query on `ext/<id>/@http`, so it reaches the backend on whichever agent runs it, and answers 503 when no backend answers. An agent where the extension is disabled does not know the path (404). `test/mesh.test.mjs` covers it.

### Node contract

Everything a node does on the bus. The Node SDK ([sdk/node/](../sdk/node/)), gst-host (Rust) and dmx-host (C) implement it, and [test/contract.test.mjs](../test/contract.test.mjs) checks the three, and the agent's own services, the same way.

```
run         liveliness  run/<agent>/<id>/<pid>             when launched by an agent: "this process runs"
leadership  liveliness  lead/<address>/<rank>/<zid>        the active instance of a controller or an engine
ui          queryable   <id>/@ui/<path>                    every agent: the UI files of its extensions
set         queryable   set/<address>/**                   Rule 1; also set/held/<address>/** and set/playback/<address>/** ("Held values")
commands    queryable   <address>/@command/<id>
services    queryable   <address>/@<op>
state       put         <address>/<path>                   written only by this node
held        put         held/<address>/<path>              what holds that key, written only by this node
streams     put         <address>/<path>/@<stream>         never stored
events      put         event/<origin>/<name>
config      document    config/<address>
clock       query       clock/time
files       queryable   @files/<agent>                     every agent: its files folder, by range
```

Every node validates every `set`, never writes another node's keys, and writes its records again when a new agent appears.

**Tokens.** Liveliness tokens say what runs, so nothing heartbeats: `run/…` above, `svc/<name>/<zid>` (a session that serves endpoints), `clock/<rank>/<zid>` (an agent), `presence/<layout>/<client>/~<name>` (a station), `gst/<node>/@webrtc/session/<id>` (a WHEP viewer), and `lead/<address>/<rank>/<zid>`. Under `lead/` and `clock/` the lowest rank, then the lowest zid, is elected; the rank is the agent's (`--rank`, `STUDIO_RANK` to what it launches). A controller's other instances stand by ("Controller leadership"). An engine that finds its address held stays inert until it is stopped: gst holds `lead/gst/<node>/<rank>/<zid>`, dmx `lead/dmx/<rank>/<zid>`.

**Error codes.** An error reply is `{ message, code }`, and `code` is one of these strings ([public/codes.js](../public/codes.js), the same table in [core/src/services.rs](../core/src/services.rs)). Only the HTTP gateway speaks numbers: it answers a code with its status.

| code | HTTP | when |
| --- | --- | --- |
| `invalid` | 400 | the value, argument or request is not accepted |
| `unsupported` | 400 | a parameter or operation this owner does not take |
| `read-only` | 403 | the key is written by its owner only |
| `not-found` | 404 | no such key, command, channel or file |
| `exists` | 409 | `create` of a key that holds a value, a name that is taken |
| `busy` | 409 | the owner cannot do it now (it is recording, playing, …) |
| `not-leader` | 409 | the request is not from the leader of the value's owner (fencing) |
| `too-large` | 413 | |
| `failed` | 500 | the owner tried and failed |
| `offline` | 503 | nobody serves the key: a request fails at once, not after a timeout |
| `timeout` | 504 | no answer in time |

A handler that throws an `Error` whose `code` is one of these answers with it; any other error is `failed`, from a command and from a parameter handler alike. An event or a status may name what went wrong more finely (`no-space`, `no-encoder`): that is the domain's word, not a reply code.

**Requests and services.** A request is a Zenoh get: `bus.request(key, data)` is answered by the queryable on that key, and the first reply wins. A query on a wildcard key runs only the endpoints that say they only read (`reads: true`, `serve_read`); the others leave it unanswered. Several servers on one key all receive each request (two renderer pages for one renderer both execute). A service is a name for one session's queryables, the token `svc/<name>/<zid>`; `bus.services()` joins those tokens with the router's admin space, which lists every queryable with its session. The admin space does not list a key with a verbatim `@` chunk, so a service also answers `svc/<name>/<zid>/@endpoints` with the keys it serves. No request counts, errors or timings are kept.

**Commands** are named relative changes (NEXT, BLACKOUT, STOP ALL): a request on `<address>/@command/<id>`. The argument is checked against the command's `input` schema first (`invalid`). A command takes two parameters. With `startAt=<show ms>` it runs at that instant of the show clock instead of on arrival and replies once it has run; a time already past runs at once, and one more than 60 s ahead is `invalid`. With `check` only the argument is checked and nothing runs. Any other parameter is `unsupported`.

**The kinds of keys:**

- **Parameters** are keys under the owner's address that only the owner writes (Rule 1): `<ext>/<param>`, `<ext>/<channel>/<param>`. Fast parameters (faders) use `kv.put(key, value, { latest: true })`: latest wins, one request per key in flight.
- **Read-only properties** are keys the owner derives and clients only read (`readOnly` in the schema; a set request is `read-only`): `lyrics/live`, `media/<channel>/live`.
- **Playbacks** hold values over others until they are released: `playback/<ext>/<id>`, owned by `<ext>`, and `held/<key>`, owned by the owner of the key ("Held values").
- **Channels** are the units operators create (media channels, OGraf renderers, playout channels), as records `channel/<ext>/<id>` owned by `<ext>`.
- **Documents** have no owner: `layout/<id>`, `keymap/<command id>`, `config/…`, `timer/…`, `palette/…`. Clients put them directly, the latest write wins, and their consumer validates on read.
- **Events** are what happened: `event/<origin>/<name>` with `{ level: info|warn|error, message?, code?, address?, data?, time }`, where `address` names the key or instance it concerns and `time` is show time in ms, whoever writes it (the agent, the Node SDK, the engines). Stations toast warn and error events.
- **Streams** are plain publishes nobody needs later: meters, waveforms, telemetry, under a verbatim `@` chunk. Raw bytes travel as `application/octet-stream`. `bus.publish` refuses a state key: a storage would keep the sample as a write that the key's owner knows nothing of.

**KV.** Which keys are state is Rule 2 (`keyKind` in [public/keyexpr.js](../public/keyexpr.js)). A key is stored as it is, one storage per domain (Rule 3); a key outside every domain is not stored. A watch names one domain (`lyrics/**`), never `**`: it replays the current entries and then streams changes, and after a reconnect delivers only what changed meanwhile, deletions included. Keys are `/`-separated chunks of letters, digits and `- _ = .`. An agent restores no other key from disk, and a show file that holds one is refused as a whole on import, so the KV client ([public/kv.js](../public/kv.js)) and the Node SDK refuse to write one (`invalid`).

- **A failed read is not an empty one.** Each storage holds its whole domain, so when a reply is an error, or none comes for 5 s, the answer is not all there: `kv.fetch`, `kv.fetchAll` and `kv.keys` reject, also when a part of it came. `undefined`, an empty Map or an empty list says that there is nothing. Never write what follows from a read that failed: it would go over what is there. An engine that starts reads its keys again until all have come, and is ready only then. It also takes a read for failed when a hub went away meanwhile, since the Rust and C clients report no error when a link breaks during a read (`read` in [kv.rs](../ext/gst/engine/src/kv.rs), `read_stored` in [main.c](../ext/dmx/engine/host/main.c)); [test/engine-start.test.mjs](../test/engine-start.test.mjs) checks both engines.
- **The key is the unit of atomic change.** Values that must change together are one record; everything else is its own key, so writes stay small and two operators who edit different things never collide.
- **Lists.** Zenoh has no list type. A list operators edit is a collection, one key per member under a prefix, ordered by a field: channels (`channel/<ext>/<id>`, `order`), dmx cues (`dmx/cue/<list>/<cue>`, a decimal id), rundown cues (`rundown/list/<list>/cues/<cue>`, a fractional `order`, so a move writes one key; [ext/rundown/store.js](../ext/rundown/store.js)). An array inside one record is for a short list that changes as a whole (a launch list, a cue's actions): a merge replaces it.
- **Order.** Bus messages and KV changes are separate samples and are not ordered with each other: an owner that replies after changing KV, and wants the requester to see the change, awaits its write first.
- **Persistence.** The core documents (`layout/*`, `config/*`, `channel/*`, `playback/*`, `held/*`, `timer/*`, `keymap/*`, `palette/*`), the catalog and every extension's own keys are saved in `data/state/` and restored before its backend starts (`"persist": false` in a property schema opts a key out; [docs/extensions.md](extensions.md) "The bus").

**Revisions** are the writes' Zenoh timestamps (NTP64) as decimal strings. A writer stamps its writes with an id of its own, from its own hybrid logical clock on the show clock (`bus.now()`), so a write made after seeing a value is newer than it; an owner stamps a request's write at the time the request arrived, so `updated` is the origin of what it started (a tween). Revisions order changes. They are strings: compare them with `newerRevision` ([public/revision.js](../public/revision.js)), never with `<` or arithmetic.

**Wire and payloads.** The wire is the Zenoh protocol everywhere: browsers over the router's WebSocket listener, Node backends over TCP, both through the same native client ([public/zenoh-native](../public/zenoh-native/)). QoS classes ([public/qos.js](../public/qos.js)) map what a key carries to Zenoh's priority and congestion control: `control` (requests an operator waits for), `state` (KV writes, never dropped), `event`, and `stream` (high rate, the newest wins). A publish a congested link cannot take is dropped; a KV put waits until it is sent, and so do the replies to a read (a reply travels with its query's congestion control). Payloads are JSON (`z_get -s set/lyrics/index -p 3`, or `curl -d 3 http://studio.local:8000/set/lyrics/index`); `application/octet-stream` marks raw bytes and `text/*` a string, and a payload without an encoding is read leniently (JSON, else text, else bytes). No value is an empty payload.

### Held values

A parameter keeps what it was set to. A **playback** holds values instead, from a moment of show time until it is released: it covers what is there, and what was there comes back. A Rundown cue holds the music down while a video plays; a Logic rule holds it down while somebody speaks. Both can do it at once, and each ends by itself.

```
playback/<ext>/<id>          { name, band, startedAt, fadeIn?, fadeOut?, releasedAt?, in?, then: [{ to: "<key>", value | formula … }] }
playback/<ext>/<id>/level    0…1, how strongly it holds: 1 without the key
held/<key>                   { under?, by?: [id], hand?: { <id>: { of, value } }, released?: { <id>: { of, at } } }
```

**Who writes what** is Rule 1. A playback belongs to the extension that starts it, and `<id>` is one chunk (the Rundown's is `<list>.<cue>`, Logic's the id of the rule). It never writes the keys it holds: the owner of a key follows all playbacks of the show, works out what its key should be and gives it that value, as if it had been asked to. The owner also writes `held/<key>`: what is beneath, and what holds the key now, the topmost last. So a panel, a device and an output need to know nothing of all this: **the key has the value that counts now**, also in the middle of a fade.

**What the value is.** Each key has its own stack. It begins with the value beneath, and every playback on the key is mixed over that in its order: `v + (its value − v) × amount`.

- **The order** is `band` first (`auto`, a rule, lies under `cue`), then `startedAt`, then the id. What came last covers the rest, and when it goes, the one beneath it shows again, not the value from before both.
- **The amount** follows the fades (`fadeIn` from `startedAt`, `fadeOut` from `releasedAt`, both in seconds) and the level. A level in dB goes along the travel of a fader. What is no number has the playback's value from the start until the release.
- **A formula** (`"under - 12"`) reads the sources in `in`, as in a Logic rule ([ext/logic/README.md](../ext/logic/README.md)), and also `under`, the value beneath, and `t`, the seconds since the start. A held value can therefore depend on anything in the show, and it is worked out by the owner of the key, not by who started it. Until its sources are read, as after a start of the owner, the key stays as it is.
- **Started again** while it still holds, a playback goes on from the value the key has then.

**A hand always wins.** A `set` request on a held key counts at once and in full, also during a fade. It stands in for the value of the topmost playback and goes with it, so the operator corrects this moment of the show and not the setting beneath. A set that is meant for good (a `set` action of a cue) writes what is beneath as well.

- `set/held/<key>?delete` lets go of one key, `?merge` with `{ under }` changes what comes back.
- A change that nobody asked the owner for, a fader moved on the desk itself, ends the hold on that key: the hand has it now, and nothing is sent back to the desk.
- A device that was away is not caught up. When it is back with the value it should have, its hold goes on; else it is let go.

**What can be held** is in the manifest: `"hold": true` on a property, or `{ "mix": "fader" | "switch" }` ([extensions.md](extensions.md) "Values that can be held"). Content is not: a clip or a graphic that is replaced does not come back when the next one stops, as on any playout. Its stop is the `running.stop` of its cue item.

**It outlives a crash,** since nothing is only in memory. `held/<key>` is written before the key, both records are saved and replicated, and the times are show time: an owner that starts again, or another machine that takes over, finds what is beneath and is at the same point of a fade. An extension that starts again releases those of its playbacks whose cue or rule is no more. A show file is exported with the values beneath, not with those a playback held at that moment.

The arithmetic is [public/playback.js](../public/playback.js). The Node SDK applies it for every extension ([sdk/node/holds.js](../sdk/node/holds.js)), dmx-host in C ([holds.c](../ext/dmx/engine/host/holds.c), a step every DMX frame). [public/held.js](../public/held.js) says in a panel what holds a value, and ends it.

### Several instances

Output kinds are multi-instance. A gst engine's keys are `gst/<node>/…` (`STUDIO_GST_NODE`, else `config.node`: the manifest's, or the machine's in its launch list, `config/agent/<name>` `config.gst.node`; default `main`). Inside the engine and inside playout they stay node-relative (`gst/producer/<id>`) and are mapped at the edge ([ext/gst/engine/src/kv.rs](../ext/gst/engine/src/kv.rs) `Bus`, [ext/playout/node.js](../ext/playout/node.js)).

An engine holds `lead/gst/<node>/<rank>/<zid>`, and a second engine with the same name stays inert, whatever its rank ([main.rs](../ext/gst/engine/src/main.rs) `take_name`):

- **It looks before it declares its token,** again until a whole answer has come ("KV": a failed read is not an empty one), and stays inert when another engine has one.
- **It looks again 300 ms later,** when the token of an engine that started at the same moment has come from another hub. Of two such engines the lower rank, then the lower zid, runs. One that does not give way within five looks runs already, and keeps the name.
- **Nothing settles it afterwards.** Two engines that start while their hubs do not see each other both run on when the hubs meet, so give every video machine a name of its own.

Playout targets the node in `config/playout/node`. dmx has no node names yet, so one dmx engine runs per show and the others stand by ("Controller leadership").

**What a node can run** is the node's, not the manifest's: every gst node shares one manifest, and the engine reports the factories it has in `gst/<node>/status` field `elements`. Playout refuses a record whose optional runtime (NDI, DeckLink, Pango text, a local window) is missing as `unavailable`, naming what to install, and its add menus mark those kinds as not on the node ([ext/playout/pipelines.js](../ext/playout/pipelines.js) `RUNTIME_FACTORIES`). They can still be added, for a node that gets the plugin later or for another node.

A Node extension whose manifest says `"instances": "agent"` runs one instance on every agent, with no leader election ([sdk/node/host.js](../sdk/node/host.js)). Each instance is named by its agent (`ctx.instance`) and owns only `<id>/<agent>/…`; it has no channel records, since every instance would own the same ones. What the instances share is documents (`config/<id>/…`), which any station writes. Commands reach every instance, and each acts on its own part. [ext/browser-windows](../ext/browser-windows/README.md) works this way: each window is a document `config/browser-windows/<id>` that names its machine, that machine's instance opens it, and each machine reports its displays and windows in `browser-windows/<agent>/status`.

### Newest wins

Machines that run a show in turns, or on both sides of a split, each have a saved copy of it. Of each key the write that was made last stays, a deletion too, whichever machine is switched on first and whichever one leads:

- **A starting hub** puts its saved writes back with their original times, unless the show has a newer one of that key ([core/src/persist.rs](../core/src/persist.rs) `restore`).
- **A running hub** that hears an older value of a key it knows as deleted sends the deletion again, with its own time: a storage may have taken that value ([core/src/persist.rs](../core/src/persist.rs) `delete_again`).
- **A running controller or lighting engine** compares what it holds with the storage when another hub appears, and once more 15 s after that and after its own start, since storages that meet exchange what they have within 10 s. It puts back what the storage lacks, with the time it was written. When the storage has something newer, it exits, and its agent starts it again with that ([sdk/node/values.js](../sdk/node/values.js) `reconcile`, [main.c](../ext/dmx/engine/host/main.c) `compare_stored`).

So a machine with newer changes that is switched on during a show brings them in, and the backends concerned start over: the lights hold their last values for about a second. The times are the show clock's. The merge is by key: two changes to one cue do not mix, but changes to two cues both stay.

`test/newest-wins.test.mjs` and `ext/dmx/test/dmx-takeover.test.mjs` cover it. [lighting.tla](lighting.tla) is a TLA+ model of the lighting engine's election with these rules.

### Files

Every agent serves its files folder on `@files/<agent>` ([core/src/files.rs](../core/src/files.rs) `serve_bus`). A query whose payload is `{ "path": "<ns>/<path>" }` gets `{ size, mtime, sha256 }`; one that adds `offset` (and `length`, at most 4 MiB) gets those bytes. Only an agent that holds the file answers. With `"list": true` the path is a folder, and the answer is its entries as the HTTP listing gives them (empty when the agent has no such folder). With `"walk": true` it is every file below that folder, `[path, size, mtime, hash?]` (the first 16 digits of the SHA-256, when known), and what was deleted there ("Deletions"). With `op` (`delete` with `trash`, or `rename` with `name`), `at` (when, in show time) and `files` (the versions it was applied to: the file, or each file of a folder), the agent applies that change where it has exactly those versions and answers `{ done }`; anything else is left alone. `op: "restore"` with `trash` puts back what that delete took away.

- **Time.** An upload's time is the show clock's (the agent asks `clock/time` when it writes the file), so agents order copies the same way whatever their own clocks say. It is always later than the version it replaces here, or the deleted one the agent knows of: a file from a camera or a laptop whose clock was ahead does not come back over a newer upload. A file copied onto a disk by hand keeps that machine's time.
- **Hash.** An upload's SHA-256 is kept from the upload. Any other file is hashed when first asked for: before the reply up to 256 MiB, in the background above that (the reply carries the hash once it is known). Hashes are cached by path, size and time, in memory.

**Over HTTP from any agent.** A GET or HEAD of `/files/<ns>/<path>` that an agent cannot serve from its own folder is answered from the agent with the newest copy (`serve_remote`): the same headers that agent would give (ETag, Last-Modified, the type), Range and `If-None-Match`, and `x-studio-file-agent` naming the source. The body is streamed in 4 MiB range queries and nothing is kept, so it works only while that agent is up. This covers a namespace the agent does not have too. A folder's listing holds every agent's entries: an entry only another agent has carries `agent` (the one with the newest copy), so a recording made on a video machine is in every library. An upload stays on the agent it was sent to, unless its folder is copied (below). A delete or rename is applied there and sent to every agent (`op`), so each copy of that version follows, and a file only other agents have is deleted or renamed where it is; the reply's `agents` names them. A folder follows on an agent whose folder holds the same files and no others.

**Trash.** A delete moves the file or folder to `files/<ns>/.trash/<id>/<path>`, a hidden folder that is neither listed, served nor pulled, on every agent that had that version, under one id. It takes no time and no space, and `restore` moves it back. An agent deletes it for good after a day, or sooner, the oldest first, when less than `STUDIO_FILES_RESERVE_MB` would be free. A folder on another disk than `files/<ns>` cannot be moved there and is deleted at once.

**Namespaces.** Every agent has a namespace for each extension installed on it, and `shared`.

**The lighting engine reads no show files.** Show files, GDTF files and artwork (`files/dmx/`) are handled by a Node extension beside it, [ext/dmx-files](../ext/dmx-files/README.md), which writes the show through the engine's set requests like any client. So the engine fits a machine with too little memory for a GDTF file (an ESP32), and a cue can still load a show with no panel open (`dmx-files.load`).

**The library.** The next machine to lead needs the songs too, so the folders a manifest names in `files.library` are copied between all agents that run the extension or stand by for it (`FileStore::follow_pulls`; the launch list decides, and an agent at a remote site copies nothing): songs and setlists, Bibles, graphics and media (without recordings by track), lighting shows. `config/files` = `{ "pull": [{ "folder": "<ns>/<path>", "hosts"?, "avoid"? }] }` adds a folder, or says for one of the library which agents have it: only `hosts`, or all but `avoid` (`*` is a wildcard), by each agent's `--name`. Playout records into `shared/recordings/` by default, so an entry for that folder puts every recording on every agent.

- **What is copied.** An agent copies a file another agent has in a newer version, or that it lacks, by ranges, checked against the SHA-256 and given the source's time. The version it replaces goes to the trash: two agents may have changed the file while they were apart. Of two files with the same time and other content, every agent keeps the larger one, or of one size the one with the higher SHA-256 (over 16 MiB only when both hashes are known already, so that a start does not read the whole library). The copies travel at Zenoh's lowest priority, so a new machine filling up does not hold back the show.
- **When.** An upload is copied as soon as it is announced (`event/<ns>/file`). Any other file is found by a look once a minute, or when `config/files` changes, and one changed in the last 10 s waits, so a recording is copied when it is finished. A file with a time ahead of the clock waits until it has stayed the same for 10 s.
- **Room.** A copy keeps `STUDIO_FILES_RESERVE_MB` (1024) free on the agent's disk: a file that would take that space is left out, and the agent says so once, in its log and as a warning `event/<ns>/pull` (`code: "no-space"`, `data: { folder, agent, files, bytes, reserve }`), again only when the shortfall changes.
- **A machine with a library of its own** that joins a show adds it to the show's, and of a file both have, the newer version stays.

**Deletions.** Each agent keeps a log of what was deleted or renamed away, per path: when, and which version ([core/src/gone.rs](../core/src/gone.rs), `data/files-deleted.json`, for 90 days). In a copied folder the agents exchange these entries before they copy, and the newer entry of a path wins. So an agent that was off moves its own copy to the trash when it is back, instead of giving it to the others again. A file that is restored, or put back by hand as it was, gets a newer entry that says so, and is copied again. The log belongs to one show: what a laptop deleted in another show is not deleted in the one it joins.

**References.** A gst spec names a file as `studio-file:<ns>/<path>`, with the segments percent-encoded, not as a path on some machine. Playout writes its media and recordings this way ([ext/playout/server/templates.js](../ext/playout/server/templates.js) `studioFile`); a malformed reference fails the set. The engine reads its machine's copy, else streams the file through its own agent, as over HTTP above ([ext/gst/README.md](../ext/gst/README.md) "Files"). What must play with every other machine gone belongs in a copied folder.

`test/mesh.test.mjs` covers a file read over HTTP from the other agent: whole, by range, revalidated, listed, in a namespace the first agent lacks, and with the source gone. It also covers the library and pulled folders (settled files only, subfolders, the source's time), deletes and renames reaching the copies of that version and an agent that was off, another version left alone, an upload over a file with a time ahead of the clock, two files with one time, and a pull that does not fit stopping at the reserve and saying so once.

[files.tla](files.tla) is a TLA+ model of one file and its copies; [files.cfg](files.cfg) lists what can still go wrong: a file with a time ahead of the clock beats an upload made on an agent that has not copied that file yet, and a few changes made while agents are apart undo each other.

### Failure behaviour

| Lost | Effect |
| --- | --- |
| The machine running a controller's leader | A standby leads: at once when its hub was stopped, after about 10 s when its power or cable went (Zenoh's lease). It has the state (its replica) and the files (the library), and output is unaffected. |
| The hub a page was loaded from | The page stays as it is, an output with its last picture, and after 5 s opens on another hub of the show ([public/other-hubs.js](../public/other-hubs.js)): about 5 s after a hub was stopped, 18 s after a power cut. |
| The clock master | The next rank serves the clock, and `studio.local` is that hub 2 s later. |
| A video machine | Its outputs go dark; a second node fed the same specs would cover it ("1+1 output nodes", not built). |
| The machine with the lighting engine | The lights hold their last values until a standby on another machine sends: under a second after its hub was stopped or crashed, after about 10 s when its power or cable went. |
| The hub on an output machine | Its backends keep running and its next start adopts them. |
| A hub bridging two networks | The networks are cut apart unless another path exists; each side keeps playing. |
| A network split | Each side keeps playing; control works where the leader is; engines that see the old leader refuse a standby that promoted itself on the other side. Each side with a lighting engine sends light. After the split heals, the write made last stays, of owned keys and documents alike ("Newest wins"), and of a file changed on both sides the newer version stays, the other one in the trash. |
| The internet link | The venue keeps full local control; remote operators see "disconnected, read-only". |

**A page that moves** goes as a whole, since its files and modules come from the hub's address too. While it is connected it reads what each hub of the show says of itself (`hub/agent/<zid>`, the same as `/api/info`), and it takes the first by rank that answers with that name. What the browser keeps for the studio (the storage keys `studio.…`: the operator's name and roles, the language, unsaved text) goes along in the address. A preview inside another page goes with that page. A page over HTTPS stays: it came through a proxy, which has to know the hubs itself. No page goes back by itself.

**A machine that comes back** starts with the state it had, takes the newer values from the others, and leads again if its rank is the lowest.

`test/takeover.test.mjs` covers it with two hubs and a browser: a power cut (every process of the first machine frozen), the next song from the second machine's own copy, the pages, and the first machine's return, which must not put its old song back on air.

## Still open: the designs

### Isolation and access

A mesh of self-describing nodes makes "trusted LAN, no authentication" untenable. Venue networks carry guests, hired crews and streaming vendors. Today any of them can reach the REST API on `0.0.0.0:8000` and change any state or run any command. What Zenoh itself can restrict (its access control by interface or certificate) an agent already takes from a file (`--zenoh-config`); nothing is set up by default. Zenoh's own mechanisms carry the planned model:

- **Namespace:** the show. This is the only isolation today.
- **Authentication:** username and password on every link, one user per kind of participant (`agent`, `node`, `station`).
- **Access control by role** (Zenoh ACL, matching username, interface, certificate name or protocol):
  - `station` users may put only documents and may query anything, including `set/**`. Rule 1 then holds even against a modified browser.
  - `node` users may put state, streams and events, and may declare queryables.
  - The guest Wi-Fi interface is denied everything.
  - No rule uses zids, which are not authenticated.
- **Downsampling per interface:** meters leaving on Wi-Fi are limited (for example to 10 Hz).
- **REST API off by default.**
- **A show lock** that, while on, refuses launch changes, dev mode, and new extension versions.

Limits:

- **No runtime ACL changes.** Zenoh 1.10.2 cannot change its ACL at runtime, so rules name roles, not nodes. Each owner enforces ownership within the `node` role through the `set` request.
- **The native client** ([public/zenoh-native/](../public/zenoh-native/)) must implement Zenoh's user and password handshake.
- **zenoh-pico 1.10.2 has none,** so pico nodes need another way in, still to be designed.

### Output nodes

An output node keeps playing with nothing else alive:

- **Local state.** Its agent hosts its domain, which is its desired state.
- **Local media.** Its agent copies the library and the folders of `config/files`, and the engine plays those copies (built, see "Files"). A file outside them is streamed from the agent that has it, and one no agent has is that unit's error; a `set` is not refused for it.
- **Its own clock.**

What is missing:

- **The rest of the files work** (see "Files"):
  - **Nothing weighs free disk space.** A copy that does not fit stops at the reserve and says so, but nothing moves it to an agent with room.
  - **A file copied onto a disk by hand** has that machine's time, which may not agree with the show clock; an upload is the reliable way to replace media.
  - **What is copied is set per folder.** Nothing derives it from rundowns or playlists.
- **One lighting engine.** A show runs one dmx engine, and the others stand by ("Controller leadership"). There are no per-node dmx addresses and no fencing.
- **The zenoh-pico profile** (an ESP32 dmx node):
  - it answers `set` and its services, and keeps its records small; dmx-host does this today, and its show lists grow as they are used;
  - it starts without an agent, on the manifest built into it, and an agent with ext/dmx installed stores its keys and serves its UI (built);
  - it keeps the id of every key that it lets go of while it runs, since zenoh-pico 1.10.2 takes the hub's next message with an id that was withdrawn for a broken link (built: [main.c](../ext/dmx/engine/host/main.c) `known_key`, [dmx-link.test.mjs](../ext/dmx/test/dmx-link.test.mjs));
  - not built: an ESP-IDF project. dmx-host keeps its OS calls behind zenoh-pico's platform layer (threads, locks, sleeps, random) and BSD sockets, which lwIP has, but it is built and tested on macOS and Linux only.
- **1+1 redundancy in playout.** Designed, not built: see "1+1 output nodes".
- **Separate releases.** gst and dmx ship in the agent's payload today; they should ship as their own releases.

### 1+1 output nodes

Two gst nodes run the same channels, and either one carries the show alone. Losing a video machine then costs a switch, not the programme. Not covered here: spreading channels over several nodes, one spare for several nodes (N+1), and lighting (see "Open" below).

**The pair.** A document `config/playout/nodes` gets `["video-a", "video-b"]`, in order of preference; `config/playout/node` stays for a single node. The playout leader derives the specs once and writes each one to every node of the pair, with its `lead` as now, so fencing is unchanged. Each node's specs are the same apart from two fields: a consumer's `standby` rank and a recording's path (both below). A node that was away gets its whole set again when its engine token `lead/gst/<node>/<rank>/<zid>` returns, and it is not active until it plays.

**In step.** Media positions and tweens are already placed on the hub clock (ext/gst/README.md "Transport following"), so the two engines show the same frame, give or take the clock offset between the machines and one frame. With chrony that is a few milliseconds; with PTP, under one. A seamless SDI changeover also needs the machines genlocked. A live input is received by each node on its own, so both must use the same latency setting.

**Inputs.** Every node runs every producer. What that asks of a source:

| Input | What the pair needs |
| --- | --- |
| media, color, text | nothing: each node's agent has the library's files ("Files") |
| page | nothing: each node renders the page from the same keys |
| stream: SRT caller, RTMP, RTSP, HTTP | a source that takes two receivers (an SRT listener, an RTSP server, an RTMP relay) |
| stream: SRT listener | the sender calls both nodes, or a relay calls them |
| stream: NDI | nothing: NDI sends to several receivers |
| DeckLink, device | the signal split to both machines (a distribution amplifier) |

The input side is only as redundant as its sources. A single camera cable into one machine is still a single point of failure.

**Outputs: on every node, or on one at a time.** An output record gets `redundancy: "every" | "one"`. Its default depends on the kind:

| Output | Default | Why |
| --- | --- | --- |
| DeckLink | every | both feed a changeover switch or a router, which picks |
| screen | every | each machine drives its own display |
| record | every | two recordings, each with its own path |
| stream: RTSP served, SRT listener | every | each node offers its own address; the receiver connects to one, or to both as main and backup |
| stream: SRT caller or rendezvous, RTMP, UDP, RTSP published to a server | one | a destination takes one sender |
| stream: NDI | one | NDI names a source by its machine, so two senders would be two sources (see "Open") |
| custom | one | the engine cannot know |

**One at a time: the engines choose.** The controller is not needed to fail over, so the output survives the playout leader's loss too:

- **The pair's tokens.** A consumer spec carries `standby: { group, rank }`. The group is playout's output id, and the rank is the node's place in `nodes`. While the consumer's chain plays up to its encoder, the engine holds `gst/@pair/<group>/<rank>/<zid>`.
- **Who sends.** The node holding the lowest live rank sends, unless another node already holds `gst/@pair/<group>/active/<since>/<rank>/<zid>`. The sender takes that `active` token, where `since` is the show time (ms) at which it began to send, and keeps sending until it fails, leaves or gives way.
- **Two senders.** Tokens take time to arrive, so two nodes that start together may both begin to send, and after a split both do. A sender that sees another one's `active` token gives way when its own `since` is the later one, or, at the same `since`, when its rank is the worse one: it closes its sink and drops its `active` token. So the node that was on air first stays. The rank alone would not do: after a split it would move the output back to the preferred node.
- **Starting.** A node waits for the tokens that exist before it decides, as the lighting engine does ([ext/dmx/engine/host/lead.c](../ext/dmx/engine/host/lead.c)). Otherwise one that returns could send for a moment beside the other.
- **Hot standby.** A standby node builds and encodes the output. A valve in front of the network sink drops the stream, and the sink does not connect, so a destination never sees two senders.
- **Taking over.** When the `active` token goes, the next live rank opens its sink and takes `active`. It forces a key unit upstream of its encoder, as WHEP does when a viewer joins (`webrtc.rs` `force_key_unit`), so the receiver locks on without waiting up to one keyframe interval. Its status says `active: true`.
- **Failing.** A node whose consumer fails withdraws both tokens, so the next node takes over.
- **No failback.** A node that returns stays standby: switching back would cost the audience a second glitch. A command `playout.failback { output }` moves the output to the preferred node when the operator chooses.
- **A split between the two nodes.** Each may then send. Two senders are better than none: an SRT listener refuses the second caller, and when the network heals, the later one gives way ("Two senders").

[pair.tla](pair.tla) is a TLA+ model of these rules, and its header says how to check it. For two nodes, TLC finds that every order of starts, failures, splits and failbacks it tries (up to 5 failures) ends with one sender while the network is whole. It relies on the show clock for who was first: with clocks that disagree one sender still remains, but maybe the wrong one.

**How long a failover takes.** For outputs on every node, nothing switches in the mesh: the changeover switch or the receiver decides. For an output on one node at a time:

| What failed | Detected | Then |
| --- | --- | --- |
| the consumer (its pipeline errors) | at once: the engine withdraws its tokens | the standby opens its sink: an SRT handshake plus the latency, then the forced keyframe |
| the engine process | at once: its session closes and the tokens go | the same |
| the machine (power, network) | when the liveliness lease ends ("Open questions") | the same |

**Statuses.** Each engine writes its own statuses, as now. A playout record's status gets `nodes: { "<node>": { state, active?, error? } }`. Its overall state is:

- `playing` when it plays where it should: on the active node for an output on one node, on every node for an output on every node;
- `degraded` when it still plays but a node of the pair does not;
- otherwise the worst of the nodes' states.

A node lost or back, and the active node moving, are each `event/playout/redundancy` (`warn`). Inputs report the same way.

**Preview and panels.**
- **Preview.** WHEP is per node (`gst/<node>/@webrtc/offer`). Preview shows the active node, or the first node for an output on every node.
- **Checking the backup.** A node switch in the Outputs and Multiview panels previews the other node, so the operator can check the backup before relying on it.
- **The Outputs panel** shows each node's state and which node is active.
- **The add menus** mark a kind as missing when any node of the pair lacks its factories ("Several instances"). Such a record is `degraded`, not `unavailable`, while one node can still run it.

**Recordings.** Both nodes recording `shared/recordings/<id>.ts` would make two versions of one path. A copy of the newer replaces the older ("The library"), so one recording would be lost. In a pair, a recording's path therefore names its node: `shared/recordings/<id>.<node>.ts`, or `{node}` anywhere in the record's `file`.

**Build order.**
1. **Playout:**
   - the `nodes` list, with specs written to every node;
   - each node's statuses in the record's status;
   - the recording path;
   - the panels' node switch.

   Outputs on every node then work with no engine change.
2. **gst:**
   - `standby` validated;
   - the pair's tokens, and giving way to an earlier sender;
   - the valve and the sink connecting on activation;
   - the forced keyframe;
   - `active` in the status.
3. **Playout:** `redundancy` in output records, with en and sk strings.
4. **Tests.** Two engines on one machine under two node names:
   - `kill -9` the active one, and an SRT listener receives again within the handshake plus a second;
   - the returning engine stays standby;
   - two engines started together, and two that sent apart in a split, end with one sender, after the split the one that was on air first;
   - the record goes `playing` → `degraded` → `playing`;
   - two recordings, each with its own path;
   - with the playout backend stopped, the failover still happens.

**Open.**
- **NDI.** gst's `ndisink` has no failover source, so receivers would have to follow a renamed sender. NDI's own failover, set on the sender, is the likely path.
- **Frame-accurate switching** between machines that are not genlocked.
- **N+1.** One spare for several nodes needs the controller to write a failed node's specs to the spare. That is slower and depends on the leader.
- **Lighting.** Two dmx engines sending sACN at different priorities are a 1+1 that receivers already understand: they take the highest priority they hear. It needs a second dmx address, against "One lighting engine".
- **Preview cost.** Previewing both nodes costs two WHEP encodes.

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

- **Storages** are added but never removed at runtime, and an agent restores into its storages after linking, rather than before.
- **Homebrew.** [Formula/studio-agent.rb](../Formula/studio-agent.rb) names archives that do not exist yet: the first `studio-agent` release publishes them and rewrites the formula. Homebrew users of `studio-hub` install `studio-agent` anew.
- **Possibly removable:**
  - the `@studio-sync` barrier;
  - client-side write timestamps for documents.

## Phase 0 results

Measured on 2026-12-12 with real Zenoh 1.10.2 routers with the storage manager linked statically, several routers per process, on loopback on one Mac, with a 1 s replication interval.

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
- **Lease length and replication interval.** Shorter means faster failover and repair, but more traffic and false positives. With Zenoh's default (10 s) a power cut costs control for about 10 s; a stopped hub costs none of it.
- **Windows service packaging** for output nodes.
- **VPN or edge agent first** for remote operators.
- **Which roles may be remote.** A timing-critical GO cannot be, unless it is scheduled. Lyrics NEXT is in between.
- **Documents beyond layouts and keymaps.** Does any shared record need an owner after all (timers, operator presence)?
