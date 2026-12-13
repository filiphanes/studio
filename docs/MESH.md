# Design: the show mesh

**Status: in progress.** Phases 0–2, 4–7 and 9 of the migration plan are done; phases 8, 10 and 11 are done in part, and phase 3 (security) was skipped (see the results sections). The settled rules are in [AGENTS.md](../AGENTS.md) "The show mesh" and in [README.md](../README.md); this file keeps the design and what is still open.

## Still open

Collected from the results sections below, in the order a show would feel them:

- **Security (phase 3):** authentication in the native client, users and ACL by role, REST off by default, the show lock, credentials at admission. zenoh-pico 1.10.2 has no user/password authentication, so pico nodes need another way in (see "Isolation and access").
- **Lifecycle:** `survivesHub`, pid files and adoption stay: they work on one machine, and local launch (start a node when no presence token for it appears) would still need the pid to stop a backend. The status records are per agent now (`ext/<id>/<agent>`, see "After phase 11"); an agent that leaves the show for good leaves its last record behind.
- **Output nodes (phase 8):** the files mirror and logical file URIs; dmx addresses and fencing, its file work moved to the station side and its zenoh-pico profile; displays on several machines; Rust and C nodes describing themselves; per-channel target nodes in playout (1+1).
- **Remote operators (phase 10):** roles, pending state in panels, scheduled GO and NEXT, longer leases, stream downsampling, the edge agent.
- **After the rename:** the next release publishes `studio-agent-<version>-<target>` archives and rewrites [Formula/studio-agent.rb](../Formula/studio-agent.rb); until then that formula names archives that do not exist. Operators change their launch scripts, and Homebrew users install `studio-agent` anew (`brew install studio-hub` users get no upgrade).

## Summary

Today one hub process carries the show's router, KV storage, persistence, clock, UI, file store and process supervisor. If it goes down, the on-air engines keep playing (`survivesHub`), but nobody can control them until it comes back.

This proposal removes the central hub. Every show machine runs the same **agent** (the `studio-agent` binary, formerly `studio-hub`, with roles), and the agents form one Zenoh router mesh. Engines such as GStreamer and DMX become standalone **nodes** that can run on dedicated machines. Every participant describes itself over Zenoh.

Show state is split into **replication domains**, one per node plus a small core. Each domain is replicated only to the agents that need it. Three rules make this safe without any consensus protocol:

1. **One writer per key.** Clients ask the owner to change a value; only the owner writes it.
2. **A key is state unless it says otherwise.** The `kv/` prefix goes away; keys that are not state carry an `@` chunk or live in a reserved namespace.
3. **Output never depends on another machine.** An output node holds everything it needs to keep playing.

## Why

- **Live shows need the picture to outlive the control plane.** `survivesHub` already does this for one machine. A show spread over several machines (video, lighting, graphics, operator laptops) still has a single point of control failure.
- **Engines belong on dedicated machines.** GStreamer wants the machine with the capture cards and GPU. DMX wants the machine with the lighting network card, or an ESP32. Today both assume they run next to the hub (see "What ties engines to the hub today").
- **Show state can be large.** A big lighting show can hold hundreds of megabytes of records. Copying all of it to every laptop and tablet machine is wasteful; it should live where it is used.
- **A lot of current machinery exists only to compensate for the central, multi-writer design:**
  - echo tracking and restore in [sdk/node/values.js](../sdk/node/values.js);
  - client-stamped timestamps in [public/kv.js:131](../public/kv.js#L131);
  - the `@studio-sync` barrier in [public/zenoh-native/session.js:68](../public/zenoh-native/session.js#L68);
  - compare-and-set through a per-key lock in one process ([core/src/control.rs:55](../core/src/control.rs#L55));
  - the `kv/` subtree and the translation between wire keys and KV keys ([public/keyexpr.js:85](../public/keyexpr.js#L85), [ext/rundown/address.js:45](../ext/rundown/address.js#L45), [ext/gst/engine/src/kv.rs](../ext/gst/engine/src/kv.rs));
  - pid adoption in [core/src/ext.rs](../core/src/ext.rs) and [core/src/supervisor.rs](../core/src/supervisor.rs).

  This design deletes most of it.

## Goals and non-goals

Goals:

- Any single machine can fail without stopping the output of the others.
- Losing a machine costs at most the control it hosted, for at most the liveliness lease (seconds).
- GStreamer, DMX and display engines run on any machine, several of each, with their own lifecycle and releases.
- Each machine stores only the state it needs, and the show decides how many copies each part has.
- An extension is fully described over Zenoh: manifest, schemas, translations, panels, output pages.
- A one-machine setup (a church with one computer) stays exactly as easy as today: one executable, one command.

Non-goals:

- Strong consistency across machines. The design avoids needing it; it does not provide it.
- Running the show across the internet. Output and control stay on the venue's LAN; remote operators connect across the internet as guests of it (see "Remote operators").
- Frame-accurate sync between video nodes. That needs a GStreamer network clock or PTP, and it is a node capability, not part of this design.

## Concepts

| Term | Meaning |
| --- | --- |
| **Agent** | The program on every show machine: a Zenoh router in the mesh, storages for the domains it hosts, the UI, a local launcher. `studio-agent` (named `studio-hub` until the rename after phase 11). |
| **Node** | A participant that owns part of the key space and announces itself. A Node controller (lyrics, playout), a Rust engine (gst), a C engine (dmx, possibly on an ESP32). |
| **Address** | Where a node's keys live: `<kind>` for a single-instance node (`lyrics`), `<kind>/<name>` for one of several (`gst/video-a`, `dmx/truss`). |
| **Owner** | The one node that writes a key. Every key under an address is owned by that node. |
| **Document** | A shared record with no owner (layouts, keymaps, node config). Written directly, last writer wins. |
| **Domain** | A key expression replicated as a unit: `<address>/**` for a node, plus the core domains for documents. |
| **Output node** | A node whose job is on-air output: gst, dmx, displays, renderer pages. |
| **Controller** | A node that holds operator state and drives output nodes: playout, ograf, rundown, lyrics. |
| **Site** | The agents on one LAN. The **venue site** holds everything the show depends on; a remote site holds operators only. |

## The three planes

| Plane | Who | Rule |
| --- | --- | --- |
| **Output** | gst, dmx, displays, OBS/vMix output pages | Keeps playing with nothing else alive. It holds its last state, the media it plays and its own clock locally. |
| **Control** | controllers and the shared show state | Survives the loss of any one machine. Losing it costs control, never output. |
| **Operators** | browsers | Connect to any agent, and move to another when theirs dies. |

## Rule 1: one writer per key

### Owned state

Every key under a node's address is written only by that node. Anyone else, including a controller driving an output node, changes it with a request:

```
get  set/<key>   payload: the value           (queryable declared by the owner on set/<address>/**)
     ?delete · ?expect=<revision>              remove the key · apply only if the key is still at that revision
→    { ok: true, value, revision }            the value as applied (coerced, clamped)
→    error { message, code }                  400 invalid · 403 read-only · 409 stale expect · 503 no owner online · 504 timeout
```

The owner validates, applies, writes the key, and replies. Consequences:

- The operator gets "out of range" or "lyrics offline" as the answer to the button press, not as an event toast later.
- No invalid value is ever visible to watchers.
- `readOnly` needs no enforcement: nobody but the owner can write anyway.
- The SDK's echo tracking, restore with compare-and-set, and read-only reverts go away. `ctx.params` becomes "validate, apply, write, reply".
- Ordering is the owner's: it serializes its own writes, so the hub's compare-and-set is no longer needed for owned state. An editor that must not overwrite a competing edit still sends `expect`, and the owner checks it.
- A write while the owner is offline fails at once (503) instead of waiting in KV to be applied later. For a live show that is the right behaviour.
- **Output nodes own their desired state.** Playout no longer writes `gst/…` keys: it sends `set gst/video-a/producer/<id>`, and the gst node validates the spec, starts applying it, writes the record and replies. The node applies on receipt, so a take is no slower than today, and a rejected spec is an error reply to playout instead of a status to watch for.

Cue actions keep their shape, with `op: set` replacing `op: put` for parameters, so a rundown still records and replays state and any new parameter is cue-able. Devices and scripts use the same request (`z_get -s set/lyrics/index -p 3`).

Channels follow the same rule: `channel/<ext>/<id>` is owned by `<ext>`, so creating a channel is `set channel/media/main`.

### Documents

Layouts (`layout/*`), key overrides (`keymap/*`) and node configuration (`config/<address>`) have no owner process. Clients put them directly, and the latest timestamp wins. The consumer validates on read: a node with an invalid config reports it in its status and keeps its last good config.

This is acceptable for UI arrangement and configuration. It is not acceptable for show state, which is why show state has owners.

### Timestamps

A writer stamps each write with its own session's Zenoh id and its hybrid logical clock, so a key's revisions come from one monotonic source. The clock's physical part is the show clock (the session's estimate of the clock master's time, `bus.now()`), not the machine's own clock: a record's `updated` is a tween's origin in show time, and an owner stamps a set request at its arrival. The estimate only feeds one writer's clock, so a skewed station can no longer make another writer's value look old. Phase 7 replaces the estimate's source, not the rule.

## Rule 2: the key space without `kv/`

Today stored state lives under `kv/`, because any client may put anywhere and the prefix was the only way to say "store this". With one writer per key, the owner decides what is state, so the prefix can go.

**A key is state unless it says otherwise.** A key is *not* state when:

1. **It contains a chunk starting with `@`.** In Zenoh 1.x such chunks are verbatim: `*` and `**` never match them. A storage on `lyrics/**` therefore never stores `lyrics/@search`, and a watch on `playout/**` never receives `playout/main/@meter`. (Confirmed on a 1.10.2 router in the phase 0 spike: a storage, a subscriber and a get on `a/**` all leave out `a/@s` and `a/b/@m`, while `a/*/@m` receives `a/b/@m`. See "Phase 0 results".)
2. **Or it is in a reserved global namespace:** `set/`, `event/`, `node/`, `lead/`, `clock/`, `presence/`. No domain is ever declared there.

So the key layout is:

```
lyrics/index                       state: stored and replicated in the lyrics domain
playout/main/layer/1/live          state
gst/video-a/producer/in=1          state: owned by the gst node, set by playout
gst/video-a/producer/in=1/status   state: "persist": false, never written to disk

lyrics/@search                     a service (queryable)
lyrics/@command/next               a command (queryable); replaces command/lyrics/next
gst/video-a/@info|@manifest|@ui/…  self-description
playout/main/@meter                a stream: never stored

layout/worship, keymap/…, config/…, channel/…, timer/…   documents: the core domains
set/…, event/…, node/…, lead/…, clock/…, presence/…      reserved: never stored
```

Consequences:

- **The wire key is the KV key.** `keyKind` and `kvKeyOf` ([public/keyexpr.js:85](../public/keyexpr.js#L85)) go away, the rundown's address grammar loses its `kv/` form ([ext/rundown/address.js:45](../ext/rundown/address.js#L45)), and so do the storage prefix in [core/src/router.rs](../core/src/router.rs) and the wire mapping in [ext/gst/engine/src/kv.rs](../ext/gst/engine/src/kv.rs). `z_get -s lyrics/index` reads state as typed.
- **Services, commands and streams must move under `@`.** Otherwise a watch's initial get on `lyrics/**` would reach the `lyrics/search` queryable along with the storage. Today `lyrics/search` and `playout/<c>/meter` sit in the extension's plain namespace; they become `lyrics/@search` and `playout/<c>/@meter`.
- **A put outside every domain is not stored.** That is a useful default: a mistyped key is a stream nobody hears, not a value that persists forever.
- **Our own key-expression code must follow the verbatim rules.** [public/keyexpr.js](../public/keyexpr.js) (which the native client uses for local dispatch) and [core/src/keyexpr.rs](../core/src/keyexpr.rs) do not handle `@` chunks today. They must match Zenoh exactly before anything relies on them.

## Rule 3: replicate by domain

### Domains

A domain is one Zenoh storage key expression, replicated among the agents that host it:

| Domain | Key expression | Size | Default hosts |
| --- | --- | --- | --- |
| Core | `layout/**`, `keymap/**`, `config/**`, `channel/**`, `timer/**` (one storage each) | small: kilobytes | every agent with the `store` role |
| Node | `<address>/**`, e.g. `lyrics/**`, `dmx/truss/**`, `gst/video-a/**` | anything up to hundreds of megabytes | the node's own agent, plus enough others to reach its `replicas` count |

Domains never overlap: a key belongs to exactly one domain. Multi-instance kinds have one domain per instance (`dmx/truss/**`, not `dmx/**`).

**How Zenoh pairs replicas.** A replicated storage publishes a digest of its content on `@-digest/<zid>/<fingerprint>` every interval, and only storages with the same fingerprint compare and align. The fingerprint is a hash of the key expression, `strip_prefix` and every replication parameter (`interval`, `sub_intervals`, `hot`, `warm`, `propagation_delay`). (zenoh-plugin-storage-manager 1.10.2, `src/replication/configuration.rs` and `src/replication/core.rs`.) Two consequences:

- The domain is the unit of replication by construction: an agent hosting `dmx/truss/**` never exchanges anything with one that only hosts `lyrics/**`.
- Every host of a domain must use byte-identical settings. The agents therefore generate storage configuration from one shared description, never from per-machine settings.

### Placement

Where each domain lives is a document in the core domain, so every agent knows it:

```json
config/domain/dmx/truss = { "replicas": 3, "hosts": ["lighting", "foh"], "avoid": ["tablet-*"] }
```

- **Defaults come from the manifest.** A node declares how important and how large its state is (`"state": { "replicas": 2 }`). The show overrides it with `config/domain/<address>`.
- **Automatic hosts.** The agent on the node's own machine always hosts its domain, which also makes it the output node's local cache (see "Output nodes"). A controller's standby machine always hosts the controller's domain, so it can take over.
- **Filling up.** If the named and automatic hosts are fewer than `replicas`, agents with the `store` role volunteer in rank order until the count is reached. An agent leaving or arriving changes the count, and placement recomputes.
- **Hosting is persisting.** Every host keeps its replica in `data/state/`.
- **Only the venue site hosts node domains.** Agents of a remote site host at most the core domains (kilobytes), never a node's domain (see "Remote operators").

For a large lighting show that means: the 300 MB `dmx/truss/**` domain lives on the lighting machine, the dmx controller's standby, and one backup. Operator laptops, tablets and the video machine hold only the core domains.

### Reading a domain you don't host

Reading does not require hosting. Zenoh routes a get to one storage that declares itself `complete` for the key expression, and subscriptions work regardless of storage. It is not necessarily the nearest: in the spike, a get from a router two hops from one replica and one hop from another was answered by the farther one every time. Reads of a domain you don't host may therefore cross more links than needed; that is fine on a wired LAN and one more reason remote sites never read large domains in bulk. A laptop that hosts nothing but the core domains still shows the dmx panels: its watches read the dmx domain from the lighting machine and follow changes live, as browsers already do.

### Keep the KV small anyway

Only mutable show records belong in KV. Immutable bulk (GDTF files, fixture libraries, media, pixel maps, images) are files: content-addressed, mirrored by the nodes that need them, never replicated through KV.

**A domain's size is measured in keys.** Until replication at tens of thousands of keys is understood (see "Phase 0 results"), a domain stays under about 10,000 keys. A large lighting show splits by object kind (`dmx/truss/fixture/**`, `dmx/truss/cue/**`, … as separate domains), or its records become coarser where atomicity allows: one key per cuelist rather than one per cue, if cues of a list change together anyway.

### Replication behaviour to expect

- **Normal writes are immediate.** Every replica subscribes to its domain, so a write reaches all hosts through pub/sub at once. Replication only repairs what a host missed.
- **Repair is periodic.** Digests go out every `interval` (Zenoh's default is 10 s), which bounds how long replicas can disagree after a missed message.
- **A new, empty host copies everything at once.** An empty storage asks one discovered replica for its whole content ("initial alignment"). Its cost grows with the **number of keys**, not the bytes, and faster than linearly: on loopback, 300 MB in 3,000 keys aligned in 0.9 s, but 3 MB in 30,000 keys took 64 s (see "Phase 0 results").
- **Deletions are kept as events.** Zenoh's replication log keeps the latest event per key, deletions included, but only in memory (see "Persistence").

## Persistence with replicas

Before phase 4, restore re-put saved values with fresh timestamps and the state files stored none. That is harmless with one hub. With replicas, a machine restarting with week-old files would stamp them as newest and overwrite every other replica. So (done in phase 4, see "Phase 4 results"):

- **State files keep each entry's timestamp,** and restore puts it with the original timestamp (state file format 4). A returning replica's old values then lose to newer ones, as they should.
- **Deletions are saved as tombstones** with their timestamp for a retention window. (The log already writes `null` entries for deletions; they gain a timestamp and survive compaction until the window ends.) Without them, a key deleted while a machine was off would come back when it returns, once every replica that saw the deletion has restarted.
- **Restore after the storage is ready, before linking.** In the spike, values restored before a fresh storage had started were lost. The hub already waits for its storage (`wait_for_storage` in [core/src/router.rs](../core/src/router.rs)); an agent also restores before it links to the mesh, so its saved copy is complete when alignment starts.
- **A replica older than the retention window does not merge.** Its agent drops it and starts that domain empty, letting Zenoh's initial alignment fetch the current content.
- **The namespace is the show.** Agents of one show share a Zenoh namespace (today's `--namespace`). Different shows on one network never see each other, so a laptop from last week's show cannot merge its state into this one.

### Show file

A show file is the persisted key space as JSON, minus derived outputs and statuses:

- **Export** gathers every domain with gets on their key expressions, from whichever hosts are online.
- **Import** loads into a fresh namespace.

It provides a backup before doors open, a way to hand a show to a spare machine, and something to keep in version control. It also gives the "no migrations" rule a clear boundary: `data/state/` may be reset, a show file may not.

## The Zenoh mesh

Zenoh already provides the mesh this design needs. What follows is how the agents use it.

### Who is what

| Participant | Zenoh mode | Connects to |
| --- | --- | --- |
| Agent | **router** | other agents (see "Discovery") |
| Node with a local agent (gst, dmx-host, Node controllers) | client | its own agent over loopback, with the other agents as fallback endpoints |
| zenoh-pico node (ESP32) | client | any agent |
| Browser station, output page | client (WebSocket) | the agent it loaded from, then any other |

Routers in Zenoh compute routes among themselves with **link-state routing**. Consequences for a show:

- **The mesh does not have to be complete.** An agent with two network cards (the show LAN and the lighting network) carries traffic between them. A DMX node on the lighting network is reachable from a laptop on the show LAN through that agent, with no bridging configured by hand.
- **Routes heal.** When a link or an agent dies, routers recompute and traffic takes another path if one exists.
- **Wired links can be preferred.** `routing.router.linkstate.transport_weights` makes a Wi-Fi hop expensive, so traffic between two wired machines never detours through a wireless one.
- **Clients fail over.** A client whose router dies reconnects to the next endpoint in its list. When an agent dies, its clients' liveliness tokens disappear across the whole mesh, which is what presence and controller leadership rely on.

### Discovery

Zenoh offers three ways for agents to find each other. A show uses all three:

- **Multicast scouting** (UDP `224.0.0.224:7446` by default) finds agents on the same segment. Many venue networks block or isolate multicast (Wi-Fi client isolation, IGMP snooping on managed switches), so it cannot be the only way.
- **Gossip scouting** spreads what each router knows over the links it already has (`scouting.gossip.multihop` for more than one hop). One working link is enough for the rest of the mesh to be found. In the spike, with multicast off and A and C each linked only to B, router autoconnect gave A a direct link to C, and A still reached C after B died; with Zenoh's default (no router autoconnect) A and C were cut apart.
- **Seed endpoints** (`connect`, today's `--connect`) for networks where nothing else works.

Zenoh routers do not connect to discovered routers by default (`autoconnect: { router: [] }`). Today the hub keeps that default on purpose: linking hubs is a deliberate choice. In the mesh, agents autoconnect to routers, which is only acceptable together with authentication and the namespace check below.

### Isolation and access

Zenoh's own mechanisms carry the security model:

- **Namespace:** the show. Agents of another show never exchange traffic with this one.
- **Authentication:** username and password on every link. Each kind of participant gets a user: `agent`, `node`, `station`. Nodes receive theirs at admission (see "Catalog, cache and admission").
- **Access control:** Zenoh ACL rules match subjects by username, network interface, TLS certificate name or link protocol. Rules for a show:
  - `station` users may put only documents (`layout/**`, `keymap/**`, `config/**`) and may query anything, including `set/**`. They cannot write state directly, so Rule 1 holds even against a modified browser.
  - `node` users may put state, streams and events, and may declare queryables.
  - The guest Wi-Fi interface is denied everything.
  - Zenoh's documentation warns that zids are not authenticated, so no rule uses them.
- **Downsampling per interface:** meter and loudness streams leaving on the Wi-Fi interface are limited (for example to 10 Hz), so tablets are never flooded by streams meant for wired monitors.

Two limits:

- Zenoh's ACL is configuration loaded at start, so it cannot name individual nodes as they are admitted. (In 1.10.2 the interceptor rebuild, `TablesLock::update_config`, is called only from Zenoh's own tests; a change needs a router restart.) The rules above are by role, which is static. Ownership of each address within the `node` role is enforced by the owners themselves, through the `set` request.
- The native JavaScript client ([public/zenoh-native/](../public/zenoh-native/)) must implement Zenoh's user and password authentication handshake. zenoh-pico 1.10.2 does not implement it, so pico nodes need another way in, still to be designed.

## The agent

Every show machine runs the same agent. Roles are on by default except where noted:

| Role | What it does |
| --- | --- |
| `router` | A Zenoh router in the mesh. Always on. |
| `store` | Hosts the core domains, volunteers for node domains (see "Placement"), and persists what it hosts. Off on machines that should hold nothing (a tablet kiosk). |
| `ui` | Serves the shell and the `/n/<address>/…` gateway for node UIs. |
| `launch` | Starts the nodes listed for this machine in `config/agent/<name>` (see "Local launch"). |
| `clock` | Takes part in the clock election with a rank. |
| `library` | Accepts file uploads and serves files to mirrors. Off by default; at least one agent in a show has it. |
| `edge` | The public endpoint for remote operators: TLS, the UI from the catalog cache, no domains (see "Remote operators"). Off by default; never on a venue machine. |

A one-machine show is one agent with every role, which is what `studio-agent` does out of the box.

### Local launch

An agent starts the nodes configured for its machine, but only when **no presence token** for that address appears within a few seconds. A restarted agent sees that its nodes are still running and leaves them alone. A node that should outlive its agent is simply started detached.

This replaces `survivesHub`, the pid files in `data/run/`, the command-line check and pid adoption: a liveliness token is the only "already running" signal. A node installed as an operating-system service (launchd, systemd, a Windows service) is not in any agent's launch list at all.

### Clock

`hub/time` becomes `clock/time`, served by the elected clock master:

- Each agent with the `clock` role holds a liveliness token `clock/<rank>/<zid>`. The lowest rank wins, with ties broken by zid.
- Clients sample the master as today (an NTP-style burst, then every 15 s). When the master changes, they resample.
- Show machines sync their system clocks at the operating-system level (chrony, or PTP for video). A master failover is then a step of milliseconds, not seconds.

## Nodes

### Node contract

Everything a node needs comes over Zenoh. The only local configuration is a bootstrap: agent endpoints, address, namespace, credentials, cache folder.

```
presence   liveliness  node/<address>/<zid>               online = a token exists; no heartbeat
info       queryable   <address>/@info                    { contract, version, hash, kind, caps, urls }
manifest   queryable   <address>/@manifest                the resolved manifest (see "Self-description")
ui         queryable   <address>/@ui/<path>               bytes with their encoding
set        queryable   set/<address>/**                   Rule 1
commands   queryable   <address>/@command/<id>            replaces command/<ext>/<id>
services   queryable   <address>/@<op>                    devices, probe, search, …
state      put         <address>/<path>                   written only by this node; its domain
status     put         <address>/<path>/status            state with "persist": false
streams    put         <address>/<path>/@<stream>         never stored
events     put         event/<kind>/<name>                { address: "<address>/…", … } as today
config     document    config/<address>
clock      query       clock/time
files      logical     "files/<ns>/<path>"                never a local path or a file:// URI
```

Rules for every node:

- **It validates every `set`.** A rejected value is an error reply; the node keeps running what it had.
- **It never writes another node's keys.**
- **Its contract has a version.** `info.contract` is checked by every consumer, which reports a mismatch instead of driving a node it does not understand.
- **Its URLs are advertised, not derived.** RTSP mounts and WHEP endpoints are in `info.urls`; the UI's base URL is whatever agent the reader is using.
- **Its statuses are written again** whenever the replicas of its domain change hosts, as today's backends do when a new hub appears.

### Output nodes

Additionally:

- **Its state is local.** The agent on its machine hosts and persists its domain, which is exactly its desired state. After a reboot with no other machine reachable, the node reads it from the local agent and comes back to the last picture or the last look. A node without a local agent (an ESP32) keeps its own copy.
- **Local media.** It mirrors the files its state names from a `library` agent, follows `event/<ns>/file`, and reports each file `ready` or `missing` in its status. It never plays media over the network on air. A `set` naming a file that is not ready is refused, before the show.
- **Fencing.** It accepts `set` only from the current leader of its controller (see "Controller leadership"). A query carries its sender's session id (as source info, or in an attachment); the leader's token names the leader's zid.
- **Machine-dependent manifest.** A gst node without the DeckLink runtime does not declare DeckLink consumers, so the UI never offers them.

### Several instances

Output kinds are multi-instance: `gst/video-a/producer/<id>`, `gst/video-b/consumer/<id>`, `dmx/truss/…`. A controller's record names the nodes it targets (`nodes: ["video-a"]`). Naming two nodes is 1+1 redundancy: the controller sends the same spec to both. Moving a channel to a spare machine is a change of that field.

### The zenoh-pico profile

A node on zenoh-pico (an ESP32 DMX node) answers `@info`, `set` and its services, and keeps its records small. It does not serve UI, files or HTTP. Its manifest names a UI package instead (see "Self-description"). The DMX command line, show files and GDTF parsing move to the station-side panel library ([ext/dmx/lib/](../ext/dmx/lib/)) or a small Node controller: the DMX node only compiles records and sends Art-Net and sACN.

## Self-description

### What a node announces

`<address>/@manifest` returns today's resolved manifest: properties, commands, events, panels, outputs, contributions, the list of locales, its domain's default `state` policy, plus where its UI comes from:

```json
"ui": { "from": "node" }
"ui": { "from": "library", "package": "dmx", "contract": 2 }
```

- `node`: the node serves its own panels, inspectors, translations, output pages and WASM under `@ui/`.
- `library`: the agents serve the UI from an installed UI package matching the contract version. This is for zenoh-pico nodes and any node too small to carry its UI.

Manifest resolution moves from the hub into the node runtime:

- The Node SDK ([sdk/node/host.js](../sdk/node/host.js)) resolves the extension folder: the `panels/` scan, the `export const icon` and `role` literals, the locales. Today [core/src/manifest.rs](../core/src/manifest.rs) does this.
- Rust and C nodes ship a pre-resolved manifest and UI bundle built with them.

`hash` in `@info` is the content hash of manifest plus UI. A new hash is a new version: stations refetch, exactly as they cache-bust by `rev` today. Hot reload in development is a node announcing a new hash.

### The HTTP gateway

Browsers load panels with `import(url)`, so the UI needs URLs:

- A service worker resolving fetches over Zenoh would need a secure context, which a LAN page over plain HTTP is not.
- Blob URLs break relative imports between a panel's modules.

Every agent with the `ui` role therefore serves `/n/<address>/<path>` by sending `get <address>/@ui/<path>` and returning the bytes as they come, or by serving from the catalog cache. This is the existing extension HTTP bridge ([core/src/http.rs:245](../core/src/http.rs#L245)) without its JSON and base64 wrapping. It carries static bytes only, immutable per hash, so they can be cached for a long time and every agent serves identical files.

### Catalog, cache and admission

The catalog is the set of admitted nodes, each with its last manifest and UI, keyed by hash. It is a core domain (`catalog/**`, content stored outside KV values when large), so every agent has it.

- **An offline node keeps its UI.** Stations read schemas and panels from the cache and show "video-a: offline, v1.4 cached". The cue editor, Inspector and rundown keep working for an engine that is rebooting.
- **Persistence and placement learn from the cache** which domains exist, their default policies, and which properties are `"persist": false`.
- **Admission.** A newly discovered node is *pending* until an operator accepts it in the Extensions panel. Acceptance pins its address, issues its `node` credentials, and from then on the node is cached, served by the gateway and listed to stations. A panel runs in the shell's origin with the full bus, so an unadmitted node must never get its code into an operator's browser.
- **New versions.** A changed hash from an admitted node is accepted and logged as an event. While the show lock is on, it waits for an operator.

[public/extensions.js](../public/extensions.js) builds its catalog from the catalog domain and `node/**` tokens, instead of `/ext/<id>/manifest.json` ([public/extensions.js:58](../public/extensions.js#L58)) plus `ext/<id>` records.

## Controller leadership

Controllers that can simply restart (lyrics, bible, logic) need no standby: an agent that has the extension in its launch list starts it when no presence token exists for a few seconds, and the lowest-ranked agent goes first.

Controllers whose loss would interrupt operation (playout, rundown during a show) run as **primary and standby** on two machines:

- **Leadership.** Each instance holds `lead/<address>/<rank>/<zid>`. The lowest live rank leads.
- **Standby behaviour.** The standby's agent hosts the controller's domain, so the standby follows the state, but it writes nothing and serves no `set` queryable.
- **Takeover.** When the leader's token disappears, the standby declares the `set` queryable, starts writing, and continues from its local replica without a reload.
- **Fencing.** Output nodes accept `set` only from the zid in the current leader's token. After a network split, an old leader that keeps sending is refused by every engine that sees the new leader.

Promotion is automatic by default. A show may require an operator to confirm it (a "take over" control) where an automatic promotion during a split would be worse than a pause.

This is not consensus. It relies on liveliness being accurate within the lease on a working LAN, and on fencing at the engines to contain the cases where it is not.

## Browsers

- **Machines with an agent** (operator laptops, the OBS/vMix machine) load the UI from `localhost`. Their origin never dies with another machine, output pages included.
- **Devices without an agent** (tablets) load from any agent. When it dies, the loaded shell reconnects its Zenoh WebSocket to another agent from the list in `/api/info` and the `node/**` tokens. WebSockets need no CORS. Panels not loaded yet are fetched from a live agent by absolute URL, which works because the bytes are identical everywhere.

## Remote operators

Some operators work from another location, over the internet: a graphics operator at home, a director in another building, a producer following the rundown. The internet link is slow (50–200 ms round trips, with jitter), lossy, shared with the programme stream, and untrusted. The design treats it as a **network split waiting to happen**, and places nothing the show depends on behind it.

### Sites

Every agent belongs to a site (`--site`, default `venue`). The rules:

- **The venue site holds everything the show depends on:** output nodes, controller leaders and their standbys, the clock master, the hosts of every node domain, the `library`.
- **A remote site holds operators only.** Placement and leader election refuse a remote agent as a domain host, controller leader, standby or clock master, whatever its rank.
- **Losing the internet link is a split with a known winner.** The venue keeps running with full local control. Remote operators see "disconnected, read-only" until the link returns, then resync as any reconnecting station does.

### Getting in

There are two ways to connect a remote operator. Neither ever opens an inbound port at the venue.

**A VPN** (WireGuard, or a managed one such as Tailscale). The remote machine appears on the venue network as if it were there. Encryption, NAT traversal and device identity come from the VPN, and nothing in the agent changes. This is the first step: it works as soon as authentication and roles exist (migration phase 3). Its cost is installing the VPN on every remote device.

**An edge agent** on a public host, for operators who cannot install a VPN:

- Venue agents connect **outbound** to the edge, over TLS (or QUIC) with mutual certificates. The edge is a router in the mesh, in its own site.
- Remote browsers reach the edge over HTTPS and secure WebSockets, with a real certificate (ACME).
- The edge holds **no domains**. It serves the shell and node UIs from the catalog cache, so UI files never cross the venue's uplink after the first fetch.
- Its ACL and downsampling rules are the boundary: everything that crosses the internet passes them.

A remote operator's laptop should still run its own agent, with only the `router` and `ui` roles and the core domains. Its UI then loads from `localhost` and survives an outage of the edge or the VPN.

Removing WebTransport stays right for the LAN. Behind an edge with a real certificate it becomes possible again, and QUIC copes better with loss than a TCP-based WebSocket. Revisit it only if remote control proves sluggish over secure WebSockets.

### Identity and roles

A shared show PIN is fine in the room. It is not fine on the internet, where it leaks the first time it is shared and cannot be withdrawn from one person. Remote access therefore means:

- **People, not devices.** Each remote person has their own login: a Zenoh username, or the person's VPN identity. Withdrawing it cuts that person off and nobody else.
- **Roles enforced by the routers.** Every change is a `set/<address>/…` request, so static ACL rules can scope a role to addresses: `remote-graphics` may query `set/ograf/**` and nothing else under `set/`; `remote-producer` may only read. This fits Zenoh's ACL being loaded at start, because it names roles and addresses, not admitted nodes.
- **Accounts change at the edge.** Zenoh reads usernames and passwords from a file at start. Adding a person restarts the edge agent, which costs remote operators a reconnect and the venue nothing.
- **Audit.** A station puts the person's name in each `set` request's attachment, and owners record it in their events, so "who took that?" has an answer. The routers guarantee the role; the name is as honest as the station that sends it.

### Latency

A remote press is a round trip to the owner. Three rules keep that from hurting the show:

- **Pending state.** A remote button shows "sent" until the owner's reply confirms it, then shows the confirmed state. Panels already render only confirmed state; this adds an indicator, not a model change. With one writer per key the reply *is* the confirmation.
- **Timing-critical triggers stay local, or are scheduled.** A GO on a musical beat must not depend on the internet. A remote operator arms a take for a time on the shared clock instead of firing it on press. Playout already supports this: a take's `startAt` becomes its `notBefore` ([ext/playout/server/layer.js:240](../ext/playout/server/layer.js#L240)). The same field is added to rundown GO and to presenter NEXT.
- **Longer leases.** Remote sessions ask for a long lease, as browser sessions already do (180 s), so a flaky link does not flap presence. Nothing remote holds leadership, so noticing a dead remote session late costs nothing.

The clock works across the internet as it is: sampling keeps the lowest round trip, and an asymmetric route leaves an error of a few milliseconds, which is irrelevant for control and for scheduled takes.

### Bandwidth

The venue's uplink is usually shared with the programme stream, and the programme must win:

- **No replication crosses the link.** Remote agents query the venue's domains and watch them; a watch sends only changes.
- **Streams are cut where they cross.** Meters and loudness are downsampled to a few Hz on the venue's outbound interface or at the edge.
- **Remote traffic has the lowest priority,** in Zenoh and in the venue router's QoS.
- **Previews are proxies.** WHEP previews use WebRTC, which suits the internet, but remote viewers need STUN/TURN for NAT (the edge can run TURN) and a low-bitrate proxy encode. A remote multiview is one small mosaic, not one stream per source.

### Remote sites with outputs

A remote studio that contributes video or runs its own screens is not a remote operator: it is a second full site, with its own agents, its own output nodes and the leaders for what is physically there. Media between sites travels over SRT, which playout already supports, never over Zenoh. Zenoh between sites carries control, status and operator traffic only.

## Security

A mesh of self-describing nodes makes the current "trusted LAN, no authentication" model untenable. Venue networks carry guests, hired crews and streaming vendors. Today any of them can reach the REST API on `0.0.0.0:8000` and run code through Logic's `new Function` ([ext/logic/backend.js:304](../ext/logic/backend.js#L304)). The baseline, designed for the whole mesh as [AGENTS.md](../AGENTS.md) asks:

- **Authentication and access control by role,** as described in "Isolation and access".
- **Admission** of nodes, which also hands out their credentials.
- **REST API off by default.**
- **A show lock** that, while on, refuses launch-list changes, dev mode, new node versions, admission and placement changes.
- **For remote operators:** personal logins, roles scoped to addresses, and no inbound port at the venue (see "Remote operators").

## What ties engines to the hub today

These are the gaps to close for gst and dmx:

| Tie | Where | Change |
| --- | --- | --- |
| Local file paths | playout builds `file://` URIs under the hub's files folder ([ext/playout/server/templates.js:94](../ext/playout/server/templates.js#L94)); dmx-host reads `files/dmx/shows` and `gdtf` from disk ([ext/dmx/engine/host/commands.c:264](../ext/dmx/engine/host/commands.c#L264)) | Logical `files/<ns>/<path>`, resolved by the node's mirror; DMX file work moves to the station side |
| Loopback HTTP | playout page inputs resolve against `STUDIO_HTTP_URL`; dmx-host PUTs show files with `STUDIO_FILES_TOKEN` ([ext/dmx/engine/host/http.c](../ext/dmx/engine/host/http.c)) | Advertised URLs; no HTTP from engines |
| Config in the environment | `STUDIO_EXTENSION` ([ext/gst/engine/src/main.rs:284](../ext/gst/engine/src/main.rs#L284), [ext/dmx/engine/host/main.c:386](../ext/dmx/engine/host/main.c#L386)) | `config/<address>` document |
| Parent/child lifecycle | stdin EOF, `survivesHub`, pid adoption ([core/src/ext.rs](../core/src/ext.rs) `adopt`) | Presence tokens; local launch or operating-system services |
| One engine per kind | `gst/producer/<id>`, `gst/channel/<id>`, `gst/consumer/<id>`: since phase 1 written by the engine on playout's `set/gst/…` requests | `gst/<name>/…`, one address per node; the target nodes named in the controller's records |
| ~~Writes through the hub~~ | Done in phase 1: dmx-host writes its own keys and serves `set/dmx/**`; the hub's `hub/kv/put` and `hub/kv/delete` are gone | |

Everything else they use is already mesh-ready: watches, the clock query, following the hub's token to rewrite outputs, and meter streams.

## Failure behaviour

| Lost | Effect |
| --- | --- |
| A video machine | Its outputs go dark; a second node fed the same specs covers it. Nothing else changes. |
| A lighting machine | As above. An ESP32 node reboots in seconds back to its cached look. |
| The machine running a controller's leader | The standby takes over within the liveliness lease. Output is unaffected. |
| The machine running a restartable controller | Another agent starts it; its panels show offline from the cache meanwhile. Output is unaffected. |
| The only reachable host of a domain | That domain cannot be read or changed until a host returns; its output node, which hosts it locally, keeps playing. This is why placement keeps at least two hosts for any domain that matters. |
| The machine a tablet was loaded from | The tablet reconnects to another agent. |
| An agent with two network cards bridging two networks | The networks are cut apart unless another path exists; each side keeps playing. Give the bridge a second machine. |
| The clock master | The next rank takes over: a millisecond step with synced system clocks. |
| The library agent | No uploads until it returns. Nothing on air depends on it once files are mirrored. |
| A network split | Each side keeps playing. Control works on the side that holds a controller's leader. Engines that see the old leader refuse a standby that promoted itself on the other side. After the split heals, replication merges each domain: safe, because each owned key had one writer. Documents (layouts) edited on both sides end last-writer-wins. |
| Every machine but one output node | It keeps playing its local state. |
| The internet link (or the edge agent) | The venue keeps running with full local control. Remote operators see "disconnected, read-only" and resync when the link returns. Scheduled remote takes already armed still fire, because they run at the owner. |

## What gets deleted

- **Hub-side process management:** `survivesHub`, pid files and pid adoption ([core/src/ext.rs](../core/src/ext.rs), [core/src/supervisor.rs](../core/src/supervisor.rs)), `data/run/*.log` tailing.
- ~~**Write correction:** echo tracking, restore and read-only reverts in [sdk/node/values.js](../sdk/node/values.js).~~ Deleted in phase 1, with dmx-host's echo ring and restores.
- **Client clocks in writes:** client-side write timestamps in [public/kv.js](../public/kv.js) now stamp only the client's own writes (documents); probably the `@studio-sync` barrier.
- ~~**Compare-and-set:** `hub/kv/put` and `hub/kv/delete` ([core/src/control.rs](../core/src/control.rs)).~~ Deleted in phase 1, with the hub's revision tracker.
- **The `kv/` subtree:** the storage prefix, `keyKind` and `kvKeyOf`, the rundown's `kv/` address form, the gst engine's wire mapping, and the `command/` namespace (commands move under `<address>/@command/`).
- **Folder-based catalog:** manifest scanning and `/ext/<id>/manifest.json` serving, and the `ext/<id>` live-status records (presence tokens and node status replace them).
- **Separate engine caches** for nodes that have a local agent: the agent's replica of their domain is the cache.
- **Engine builds in the hub payload:** gst and dmx ship as their own releases.
- **The word "hub" in docs and code,** at the end.

## Phase 0 results

The spike ([core/spike/](../core/spike/src/main.rs), `cargo spike [scenario…]`) ran on 2026-12-12: real Zenoh 1.10.2 routers with the storage manager linked statically (as in the hub), several per process, on loopback on one Mac. Replication used a 1 s interval to keep runs short; every replica of a domain had identical settings. Nothing was measured on Wi-Fi or on a managed switch.

### Confirmed

| Question | Result |
| --- | --- |
| `@` chunks are verbatim | A storage, a subscriber and a get on `a/**` leave out `a/@s` and `a/b/@m`. A get on `a/**` does not reach a queryable on `a/@q`, which a get on `a/@q` does. `a/*/@m` receives `a/b/@m`; `a/**/@m` is a valid key expression. |
| Domains replicate apart | R1 (`lyrics/**`), R2 (`lyrics/**` and `dmx/**`), R3 (`dmx/**`) in a chain: each held exactly its own domains. |
| Reading a domain you don't host | Works: a get from R1 for `dmx/x` was answered. It was answered by R3, two hops away, rather than R2, one hop away, in all four runs: Zenoh picks *a* complete storage, not the nearest. |
| The namespace is the show | Routers in namespaces `show1` and `show2`, linked, with identical `x/**` storages: neither stored the other's values. An empty `show1` router joining later received `show1`'s value by initial alignment. |
| Original timestamps and tombstones | See the table below: today's restore corrupts the other replicas, and timestamps plus tombstones fix it. |
| Restore after the storage is ready | Values put before a fresh storage had started were lost (the first run of the case below, without a wait, gave inconsistent results). |
| Gossip with router autoconnect | A–B–C with multicast off: with Zenoh's default, A never linked to C and was cut off from it when B died. With `gossip.autoconnect.router: ["router"]`, A linked to C directly and still reached it after B died. |
| ACL at runtime | Not possible in 1.10.2: the ACL interceptors are rebuilt only by `TablesLock::update_config`, which only Zenoh's tests call. (Read in the source, not run.) |
| Regions | 1.10.2 has `region_name` and `gateway.south`: a router assigns remotes to south subregions by mode, interface, zid or region name, and routes between regions as their gateway. Not tried yet; it belongs to phase 10. |

Deletions and restarts. R10 wrote `a=v1` and `b=v1`, then went off; R9 wrote `a=v2` and deleted `b`. The correct end state is `a=v2` and no `b`. Each case ran three times with the same result:

| Case | Both replicas ended with |
| --- | --- |
| R10 returns and restores with fresh timestamps (today's hub) | `a=v1`, `b=v1`: the stale copy overwrote R9, and the deleted key came back |
| R10 returns and restores with original timestamps | `a=v2`, no `b` |
| Both restart, original timestamps, no tombstones | `a=v2`, `b=v1`: the deleted key came back |
| Both restart, original timestamps and tombstones | `a=v2`, no `b` |

### Not as expected: replication at scale

An empty replica joining a replica that holds one domain ("initial alignment"):

| Keys × value size | Total | Time until the new replica held 100 sampled keys |
| --- | --- | --- |
| 3,000 × 1 KB | 3 MB | 0.8 s |
| 3,000 × 100 KB | 300 MB | 0.9 s |
| 10,000 × 100 B | 1 MB | 2.9 s |
| 30,000 × 100 B | 3 MB | 64 s |
| 30,000 × 10 KB | 300 MB | 193 s |

The time follows the number of keys, not the bytes, and grows much faster than linearly. The times include Zenoh's 500 ms scouting delay before alignment starts.

A replica returning with its own saved copy: R7 stayed up and holds 100 changes that R8 missed while it was off. R8 starts linked to R7, waits for its storage and restores its stale copy with original timestamps:

| Keys | Restore finished | R8 held the 100 changes |
| --- | --- | --- |
| 3,000 | 2.0 s | 2.0 s |
| 10,000 | 2.0 s | 2.8 s |
| 30,000 | 7.0 s | 114 s, and R8 still lacked 255 of the 30,000 keys when checked right after |

Up to 10,000 keys a returning machine is current within a second of its restore. At 30,000 keys it serves stale values for about two minutes, and its copy is briefly incomplete. (An earlier version of this scenario restored with Zenoh's default drop congestion control instead of the hub's Block; samples were dropped, and digest alignment had not repaired them after 600 s at 30,000 keys. The hub writes with Block, so that case does not arise from a restore, but it shows how slow repair is at that size.)

The cause is not known yet. A likely contributor is that every insertion into the storage manager's replication log searches the intervals for the key's older event (`LogLatest::remove_older`); profiling it is the first task of the open question "Replication at tens of thousands of keys". Until then, the domain budget in "Keep the KV small anyway" applies.

### Not run

- **Two of today's hubs with `--connect` and `--kv-replicate`, one killed.** Each hub would start its own copy of every extension backend, so two lyrics backends would both write `lyrics/live`: the result would describe a configuration the mesh design removes, not the mesh. It moves to phase 6, with agents and one writer per key in place.
- **Wi-Fi links and a managed switch filtering multicast.** These need show hardware; run them before phase 6 ships.

## Phase 1 results

One writer per key is in place for every extension, the cue actions and both engines; the `kv/` prefix stays until phase 2.

- **The contract.** `public/kv.js` sends `kv.put`/`kv.set`/`kv.delete` of an owned key (`<ext>/…`, `channel/<ext>/…`) as a `set/<key>` request and puts a document directly; `kv.write`/`kv.remove` are the owner's (and a document's) stamped writes. The Node host serves `set/<id>/**` and `set/channel/<id>/*` after `activate()` (`sdk/node/params.js`, `sdk/node/channels.js`): check the key, `readOnly` (403), `expect` (409) and the schema (400), run the handlers, write, reply. A handler that throws refuses the request with a 400 and its message. Handlers see the value they apply (`params.get`) before it is written; a refusal puts the last one back.
- **Own writes are validated too.** An owner's write that breaks its own schema throws instead of reaching the KV (OGraf's preset `thumbnail` schema had to admit the `null` its backend writes).
- **Logic** sends its outputs as set requests, latest-wins per key. **Rundown** cue actions on `kv/` keys are `op: "set"`; a stored `op: "put"` on a `kv/` key is read as `set`.
- **gst** serves `set/gst/**` (`kv::serve_set`): it checks the key (400, 403 for a status record or a root other than `producer`, `channel`, `consumer`), writes it, and its spec watch applies the write. The reply does not yet validate the spec: an unbuildable spec is still reported in its status record. Full validation in the reply belongs to phase 8. Playout retries a refused gst write at its next sync.
- **dmx-host** serves `set/dmx/**` (`rec_set`: 400 invalid or overlapping, 403 for an output, 409 for a stale `expect`), reads the KV once at startup and no longer watches it. On a new hub it writes back what it holds, but unlike the Node host it does not remove stored keys it no longer holds.
- **The hub** writes nothing on a client's behalf: `hub/kv/put`, `hub/kv/delete`, the per-key locks and the revision tracker are gone.
- **Tests** that act as an owner nobody runs (a `probe/…` key, a fake media channel) write with `kv.write`, or answer `set/<root>/**` with `test/helpers/owner.mjs`. Several workflow tests had passed only by catching an invalid value in the KV before the SDK restored it; they now assert the refusal.

## Phase 2 results

The key space has no `kv/`: a key is stored as it is, and services, commands and streams sit under `@`.

- **Verbatim rules.** [public/keyexpr.js](../public/keyexpr.js) and [core/src/keyexpr.rs](../core/src/keyexpr.rs) follow Zenoh: `*` never matches an `@` chunk and `**` never spans one. `test/native-zenoh.test.mjs` checks the local dispatch against a router.
- **The new keys.** Commands are `<ext>/@command/<id>`, services `<ext>/@<op>` (`lyrics/@search`, `playout/@schema`, `logic/@status`), streams `playout/<c>/@meter|@loudness`, `dmx/timecode/@qf`, `ograf/renderer/<r>/@hello|@exec`, gst's WHEP endpoints `gst/@webrtc/offer|close`, and an extension's HTTP mount and shutdown `ext/<id>/@http` and `ext/<id>/@shutdown`. The hub's own `hub/…` services keep their keys: `hub/` is a bus root, never a domain.
- **Classification.** `keyKind` stays, without `kv/`: `command` for `<ext>/@command/<id>`, `bus` for a key with an `@` chunk or under a bus root (`set`, `event`, `node`, `lead`, `clock`, `presence`, `svc`, `hub`, `command`, `kv`), otherwise state. `public/kv.js` refuses a key that is not state, and a watch or read whose first chunk is a wildcard: a get on `**` or `*/…` would also reach the owners' `set/…` queryables.
- **Storages.** The router starts with one storage per core domain (`core-<d>` on `<d>/**`) and `hub` on `hub/started`. The extension manager adds `domain-<id>` when it first discovers an extension, before restoring its saved keys, through the storage manager's runtime config (`plugins/storage_manager/storages/<name>`), and waits until a querier with `AllComplete` matches it. `--domain <id>` (`STUDIO_DOMAINS`) stores a domain with no extension, for a client such as an external controller; the tests use it for their `probe/…` keys. Persistence follows each domain on its own instead of all of `kv/**`.
- **The hub's name means its storages are up.** `svc/studio-hub/<zid>` (`svc/studio-agent/<zid>` since the rename) is now declared after the extension manager has created every domain, so a backend that survives the hub cannot write its keys back before its domain's storage exists.
- **Startup order.** A storage per extension makes the extension scan slower (it waits for each storage), which exposed two gaps a write during startup could fall into. Persistence now follows the KV before the extensions start (it used to start after them, so an extension enabled during the scan was never saved), and the enable switches (`config/ext/*`) are watched before the scan reads them.
- **The admin space does not list `@` queryables**, not even for a query that names the key exactly (its own reply space is `…/queryable/**`). A service therefore describes itself: it answers `svc/<name>/<zid>/@endpoints` with the keys it serves, and `public/services.js` merges those lists with the admin space. The Node SDK, gst-host and dmx-host serve it.
- **Readers of all state** (the KV Browser) watch the core domains and each extension's from its `ext/<id>` records (`ext/<id>/<agent>` since "After phase 11"), never `**`.
- **Old content.** Rundown files keep loading: `kv/<key>` reads as `<key>` and `command/<ext>/<id>` as `<ext>/@command/<id>`, and a `set` or `put` on state is sent to its owner. A legacy `$bus.` address under a plain root now names state. A Logic rule that still names a `kv/` key is refused with an error that names the key to use; it is not rewritten.
- **gst and dmx** read and write their domains' plain keys; dmx's replay reads `[<ns>/]dmx/**`.

## Phase 4 results

Saved state keeps its timestamps; phase 3 (security baseline) was skipped for now and stays open.

- **Format 4.** A state file entry is `[key, value | null, timestamp]`: the NTP64 time (8 bytes, big-endian) and the writer's id (its significant little-endian bytes). An entry without a valid timestamp is dropped and its file rewritten. Format 3 files are moved aside (`*.cbor.v3`) like any other format; there is no conversion.
- **Restore with the original timestamp** (`Kv::put_at`), at startup for the core domains and when an extension's domain is added. A restored key keeps its revision across a restart (`test/kv-persist.test.mjs`). An older write never replaces a newer saved one, the same rule as the storage's.
- **Tombstones.** A deletion stays in the file with its timestamp until the first rewrite after the retention window, `--retention <days>` (`STUDIO_RETENTION_DAYS`, default 7). With `--kv-replicate` a tombstone is restored as a deletion at its timestamp, and the storages remember each key's latest change, deletions included, for the same window (`garbage_collection.lifespan`; Zenoh's default is one day). Without replicas the files are the only copy and tombstones only take up their bytes until the window ends.
- **The retention rule.** The hub marks its saved state as current in `data/state/alive` (ms since 1970) hourly and at shutdown. With `--kv-replicate`, a hub whose `alive` is older than the window moves its files aside (`*.cbor.stale`) and starts empty, taking the current state from the other replicas. Without replicas nothing is set aside. A missing `alive` (a copied-in backup) counts as current: the operator chose those files.
- **Not done here.** The agents' "restore before linking" belongs to phase 6; today's hub restores into its storages after they are up, while already linked (`--connect`), and lets last-writer-wins sort it out.

## Phase 5 results

Stations read the catalog domain instead of the extensions folder.

- **The Node SDK describes itself** ([sdk/node/describe.js](../sdk/node/describe.js)): `<id>/@info` (`{ contract: 1, id, version, hash, kind, caps, urls }`), `<id>/@manifest` (resolved: the `panels/` scan with its `icon` and `role` literals, the `locales/` list) and `<id>/@ui/<path>`, served from the start, and `node/<id>/<instance>` once activated. The `hash` is a fingerprint of the folder (paths, sizes, modification times), not of its bytes: cheap enough to compute at every scan, and computed identically by [core/src/manifest.rs](../core/src/manifest.rs) `fingerprint` (`test/catalog.test.mjs` checks the two agree).
- **The catalog** ([core/src/catalog.rs](../core/src/catalog.rs)) is the core domain `catalog/<id>`, saved like the other core domains. An agent writes the record of each extension in its folder (signed with its `--name`, `STUDIO_NAME`, default the host name) whenever the fingerprint changes, and removes the ones it signed for folders that are gone. A node in no agent's folder is pending (`admitted: false`, its `info`) until `hub/ext/admit`; then its manifest is recorded, its domain gets a storage and its state is saved. A new hash from an admitted node is fetched and recorded; the show lock that should hold it back belongs to phase 3, which was skipped.
- **The gateway** `/n/<id>/<path>` replaces `/ext/<id>/…`: an installed extension from its folder, an admitted node from `data/catalog/<id>/<hash>/`, fetched from `<id>/@ui/<path>` on first use, so its UI keeps loading while it is offline. `/ext/<id>/manifest.json` is gone; `public/extensions.js` and the Rundown's cue items read `catalog/*`. The cache-busting `rev` of the status record is gone too: panels and catalogs are busted by the hash.
- **The Extensions panel** lists pending nodes with Admit and Forget, and nodes from the mesh as `remote` (token up) or `offline`.
- **Not done here.** Admission issues no credentials (phase 3). The manifest is still resolved by the hub for the folders it installed, panel-only extensions and disabled ones included, since no node serves those; Rust and C nodes (gst, dmx) do not describe themselves yet: they are installed folders, and describing them belongs with making them independent output nodes (phase 8). `ext/<id>` status records stay until local launch replaces them (phase 11).

## Phase 6 results

Hubs act as agents of one mesh; the rename to `studio-agent` waited for phase 11 (done; see "After phase 11").

- **Discovery.** A hub with a `--namespace` (the show) autoconnects to the routers it finds, by multicast and by gossip with `multihop`; `--connect` stays the seed. A hub without a namespace links only where told to, as before, so two unrelated hubs on one network never merge. The namespace check is the only isolation until authentication (phase 3).
- **Replication is on by default** (`--no-replicate`, `STUDIO_KV_REPLICATE=0`, turns it off). `test/mesh.test.mjs`: a second hub of the same show aligns (the core domains at once, a domain added at runtime with the next digest, within Zenoh's 10 s interval, then a few seconds of interval, sub-interval and value queries) and keeps every key when the first stops.
- **The retention rule now needs a peer.** With replication the default, a single machine stopped for longer than the window would have lost its only copy. A hub past the window waits up to 4 s for another hub's `svc/studio-hub/*` token (now `svc/studio-agent/*`), sets its state aside only if one answers, and otherwise restores it with a warning.
- **Placement** ([core/src/catalog.rs](../core/src/catalog.rs) `hosts_here`): `config/domain/<id>` = `{ hosts, avoid }`, matched against `--name` (`STUDIO_NAME`, default the host name). It applies to admitted nodes; an installed extension's domain is always stored by its own agent. A storage is added when placement allows it and is not removed at runtime (a change takes effect at the next start). `replicas` and volunteering in rank order are not implemented: without `hosts`, every agent stores the domain.
- **Every agent serves the UI.** Besides its gateway, an agent serves `<id>/@ui/**` for each extension it installed, so another agent's gateway loads a panel-only or disabled extension from wherever it is installed.
- **The show file** ([core/src/show.rs](../core/src/show.rs)): `hub/show/export` → `{ "studio-show": 1, exported, namespace, keys }` with the core documents, channels and every registered domain's saved keys (not `ext/`, `catalog/` or `"persist": false` keys), read from whichever storage answers; `hub/show/import` puts them back.
- **Keys aligned into a replica are saved at the next clean shutdown**, not at once: persistence follows puts, and alignment writes into the storage directly. A replica that crashes before then has them in its peers.

## Phase 7 results

- **The election** ([core/src/clock.rs](../core/src/clock.rs)): every hub holds `clock/<rank>/<zid>` (`--rank`, `STUDIO_RANK`, default 100; named `--clock-rank` until phase 9 gave it a second use) and follows the others' tokens; the lowest rank, then the lowest zid, declares the `clock/time` queryable, and a hub that loses the election undeclares it. `hub/time` is gone.
- **The reply names its master:** `{ t, by }`. The bus client also follows the tokens and samples a new master at once; the gst and dmx engines notice the new `by` at their next sample (within 15 s) and start their estimate afresh, so samples of two machines' clocks are never mixed.
- **The SDK's settle round trip** (what a backend sent is handled before it announces itself) uses `clock/time`: any round trip through its router does.
- `test/clock-election.test.mjs`: two hubs of one show, ranks 50 and 100; the first serves, and the second takes over when it stops.
- **Startup with replication.** Replication being on by default (phase 6) made the hub start in about 7 s instead of 0.3 s: an empty replicated storage waits Zenoh's scouting delay (500 ms) before its initial alignment and only then answers, and the extension domains were declared one after the other. They are declared concurrently now ([core/src/router.rs](../core/src/router.rs) `Domains::ensure_all`).

## Phase 8 results

The gst engine is an addressed node that can run on its own machine; the rest of the output-node work is still to do.

- **Addresses.** An engine's keys are `gst/<node>/…` (`STUDIO_GST_NODE`, else the manifest's `config.node`, default `main`), its set queryable is `set/gst/<node>/**` and its WHEP queryables are `gst/<node>/@webrtc/offer|close`. Inside the engine and inside playout the keys stay node-relative (`gst/producer/<id>`): [ext/gst/engine/src/kv.rs](../ext/gst/engine/src/kv.rs) `Bus::wire`/`local` and [ext/playout/node.js](../ext/playout/node.js) map them at the edge, so derive, transport, WHEP and the engine's domain code did not change.
- **Playout targets one node**, the one in `config/playout` (`{ node }`), read when its backend starts; the panels follow the document. A controller record naming several nodes per channel (1+1 redundancy) is not built: inputs shared by channels on different nodes, statuses from two engines and WHEP per node need a design of their own.
- **Operating-system services** ([ext/gst/service/](../ext/gst/service/)): a systemd template unit (one instance per node name) and a launchd user agent start `gst-host` against the local agent with its node name. `ext/gst/test/gst-workflow.test.mjs` runs the engine that way, with no hub parent, as node `video-a`.
- **Not done here:**
  - **Logical files and the mirror.** Playout still builds `file://` URIs under the agent's files folder, which is only right when the engine runs on the same machine as the library. The mirror (fetch from a `library` agent, report `ready`/`missing`, refuse a `set` naming a missing file) needs a chunked file service on the bus first.
  - **Fencing** belongs with the leader tokens it checks: phase 9.
  - **dmx**: instance addresses (`dmx/<node>/…`), moving show-file and GDTF work to the station side, and the zenoh-pico profile. **displays**: instance addresses for windows on several machines.
  - **Self-description of the Rust and C nodes** (`@info`, `@manifest`): gst and dmx are still installed folders whose manifests their agent publishes, so a service-run engine needs the folder installed (disabled) on some agent for its panels and schemas.
  - The engine's events (`event/gst/error`) carry node-relative addresses.

## Phase 9 results

Every Node controller runs once per show, with standbys; output nodes fence off a controller that no longer leads.

- **Leadership is in the SDK** ([sdk/node/host.js](../sdk/node/host.js)), for every Node backend rather than playout and rundown alone: two agents with the same extension would otherwise run two writers of its keys. Each instance holds `lead/<id>/<rank>/<zid>`; the lowest rank, then the lowest zid, activates. A standby is connected and describes itself, but runs no `activate`, serves no `set/<id>/**` and writes nothing; its agent keeps a replica of the domain. When the leader's token goes, the next instance activates from that replica (`test/leadership.test.mjs`: the takeover is within milliseconds of the leader's agent stopping). A leader that sees a better leader (a healed split) exits, and its agent starts it again as a standby. Promotion is automatic; the operator-confirmed mode in "Open questions" is not built.
- **One rank per agent**: `--rank` (`STUDIO_RANK`) orders both the clock election and the controllers; agents pass it to their backends. It replaces phase 7's `--clock-rank`.
- **Fencing** ([ext/gst/engine/src/fence.rs](../ext/gst/engine/src/fence.rs)): the leader's set requests carry `lead=<zid>` ([public/kv.js](../public/kv.js) `kv.lead`). `gst-host` follows `lead/*/*/*`, and while the spec's `owner` has leader tokens it refuses (409) a request whose `lead` is not the elected zid. A spec's sub-keys (`/transport`, runtime records) and deletions take the owner of the spec they belong to. An owner without tokens (a test, a script) is not fenced. dmx-host does not fence yet.
- **A shutdown names its process.** `ext/<id>/@shutdown` reaches every instance of an extension in the show, so stopping one hub's standby used to stop the other hub's leader too. The put is now `{ pid, agent }`, and the Node host and `gst-host` stop only when both are theirs (`STUDIO_NAME`, which agents now pass to backends).
- **A bug in the native Zenoh client** ([public/zenoh-native/session.js](../public/zenoh-native/session.js)): a token's undeclaration was looked up by id before its key. Token ids are the declaring sessions' own, so two instances of one backend declare the same id, and a standby saw its own token go instead of the leader's. The key in the undeclaration now wins.
- **Not done here:**
  - **A replica was not ready when its agent said so** (fixed after phase 11, see "After phase 11"). `Domains::ensure` waited until a complete storage matches the domain, and in a mesh that can be another agent's. An empty replicated storage subscribes only after its initial alignment (Zenoh's storage manager, `initial_alignment` before `start_storage_queryable_subscriber`). A standby that takes over within about a second of its agent's start writes only to the departing leader's storage, and those writes are lost. Waiting for the local storage needs a signal the storage manager does not offer per storage; its aligner queryable's key carries a hash of the storage's configuration.
  - An agent marks an extension `running` as soon as any instance's `svc/<id>/*` token appears, so a standby's agent shows the remote leader's state; the `ext/<id>` records go in phase 11.
  - HTTP mounts (`ext/<id>/@http`) are served by the leader only. An agent forwards a request as a query, which reaches the leader wherever it runs; that path is not tested across agents yet.

## Phase 10 results

Remote operators get the site boundary; their roles wait for authentication.

- **Sites** (`--site`, `STUDIO_SITE`, default `venue`; [core/src/config.rs](../core/src/config.rs) `remote`): an agent at any other site serves the UI and reads the venue's state, but takes no part in the clock election, launches no backends (their status is `remote`), and stores and saves no extension's or admitted node's domain, so no replication of those crosses the internet link. It still stores the core domains (documents, catalog), as "Getting in" intends. `/api/info` names the agent's `name` and `site`. `test/leadership.test.mjs`: a home agent with rank 1 next to a venue agent with rank 100 wins neither election.
- **Not done here:**
  - **Roles and identity** need authentication (phase 3, skipped): per-person logins, ACL by role, the audit name in each `set`.
  - **Pending state** in panels ("sent" until the owner replies) and **scheduled triggers** for rundown GO and presenter NEXT (playout's `startAt` exists).
  - **Longer leases** for remote sessions, and downsampling of streams on the venue's uplink.
  - **The edge agent.** A VPN works with the site boundary as it is.

## Phase 11 results

Part of the cleanup; the rest waits for what it depends on (see "Still open").

- **The settled rules moved** into [AGENTS.md](../AGENTS.md) "The show mesh", and this file opens with what is still open.
- **One gst engine per node name.** Every agent of a show reads the same `config/ext/gst`, so enabling gst started an engine on every machine that has it, all named `main`: two writers of `gst/main/…`. An engine now holds `gst/<node>/@engine/<zid>` and stays inert, with an error in its log, when another engine already holds its name (`ext/gst/test/gst-workflow.test.mjs`). dmx-host has the same guard now (see "After phase 11").
- **Not done:** the removal of `survivesHub`, pid adoption and the `ext/<id>` records (split per agent after phase 11 instead), and the rename (done after phase 11). Each one needs its replacement first (local launch, presence records) or a release decision; see "Still open".

## After phase 11

- **An agent waits for its own replica.** A replicated storage declares its aligner queryable, `@zid/<router zid>/<hash>/aligner`, when its initial alignment is done and right before it subscribes. The hash is the storage manager's xxh3 of the storage's key expression and replica settings, which [core/src/router.rs](../core/src/router.rs) `aligner_key` computes the same way. `wait_ready` waits for that queryable after any complete storage answers, for the core domains and for each extension domain, and goes on with a warning after 15 s. A backend therefore starts only once its agent's replica takes writes, and a standby that takes over right after its agent started keeps what it writes (`test/leadership.test.mjs` stops the leader at once). On a single agent this costs nothing: its storage was the one that answered.
- **A leading owner is never idle in gst** ([ext/gst/engine/src/owner.rs](../ext/gst/engine/src/owner.rs)): the engine idles an owner's units on a `disabled` or `stopped` record only while no `lead/<owner>/*/*` token exists. Disabling an extension stops every instance, so its tokens go and its units idle as before; the `stopped` an agent writes when its standby stops no longer idles the leader's output.
- **One dmx engine per show** ([ext/dmx/engine/host/main.c](../ext/dmx/engine/host/main.c)): dmx-host holds `dmx/@engine/<zid>`, and one that finds it taken stays inert (no output, no keys, no queryables) until it is stopped, so a second agent with dmx enabled does not send the same universes twice. Its `ext/dmx/@shutdown` now names the process, `{ pid, agent }`, as gst's and the Node SDK's do: before, any agent stopping its own dmx-host stopped every dmx-host of the show (`ext/dmx/test/dmx-one-engine.test.mjs`). dmx has no node names yet, so a show runs one dmx engine.
- **One status record per agent:** an agent writes `ext/<id>/<agent>` ([core/src/ext.rs](../core/src/ext.rs) `status_key`) instead of `ext/<id>`, which every agent overwrote with what it alone saw. Readers merge them:
  - stations ([public/extensions.js](../public/extensions.js) `extensionStatus`) show the record of the agent they are connected to, whose actions the Extensions panel calls, else the most alive one (running, restarting, starting, crashed, stopped, disabled, remote), with every agent's in `agents`; the Extensions panel lists them in the status cell's tooltip;
  - gst ([ext/gst/engine/src/owner.rs](../ext/gst/engine/src/owner.rs)) idles an owner's units only while every agent that runs it says `disabled` or `stopped` and none of its instances leads; a `remote` record counts for nothing;
  - playout's backend waits for the engine while any agent's `ext/gst/<agent>` says it is on its way, and its panels show the most alive record;
  - rundown skips an extension's cues only when every agent says it is disabled.
  A record of an agent that is gone stays until that agent writes again; a crashed agent's `running` usually holds, since its surviving backends still run.
- **The rename to `studio-agent`.** The binary, its Cargo package, the service token (`svc/studio-agent/<zid>`, the name agents, engines and backends follow), the release archives (`studio-agent-<version>-<target>`), the macOS bundle's executable and identifier (`io.github.filiphanes.studio-agent`; the app is still `Studio Hub.app`), the log files (`studio-agent.log`), the cache folder, the Homebrew formula ([Formula/studio-agent.rb](../Formula/studio-agent.rb)) and the CI artifacts. The product keeps its name, Studio Hub, and the bus keeps its `hub/` root, `HUB_BIN` and `cargo hub`: those name the role, not the program. No alias is kept for the old name.

## Migration plan

Each phase leaves the system working and shippable.

0. **Spike.** Done on 2026-12-12, except for the items listed under "Not run"; see "Phase 0 results". It measured:
   - two hubs with `--connect` and `--kv-replicate`: kill one, record what stations, controllers and engines do;
   - two storages with different key expressions on the same routers: confirm they never align with each other;
   - initial alignment time for a 300 MB domain over wired and Wi-Fi links;
   - how deletions replicate, and what a replica restored with original timestamps does when it returns;
   - gossip scouting and router autoconnect on a managed switch with multicast filtered;
   - whether Zenoh 1.10's ACL can change at runtime;
   - Zenoh 1.10's `region_name` and `gateway.south` settings, which assign remotes to sub-regions by mode, interface, zid or region name: whether they can express the site boundary in routing itself.
1. **One writer per key.** Done on 2026-12-12; see "Phase 1 results". Add `set/**` to the SDK and `ctx.kv.write`. Move lyrics first, then every extension, then cue actions, then playout's writes to gst. Delete the write-correction code and compare-and-set. Writers stamp with their own session.
2. **Key space.** Done on 2026-12-13; see "Phase 2 results". Verbatim `@` rules in [public/keyexpr.js](../public/keyexpr.js) and [core/src/keyexpr.rs](../core/src/keyexpr.rs), tested against the router. Move services, commands and streams under `@`. Then drop `kv/`: the storage moves to the plain key space, still as one storage per core domain plus one per extension.
3. **Security baseline.** Authentication in the native client, users and ACL by role, REST off by default, the show lock.
4. **Persistence for replicas.** Done on 2026-12-13; see "Phase 4 results". Timestamps and tombstones in the state files (format 4), restore with original timestamps, the retention rule.
5. **Self-description.** Done on 2026-12-13; see "Phase 5 results". The SDK serves `@info`, `@manifest` and `@ui`; agents add the `/n/` gateway; the catalog domain and admission; `public/extensions.js` switches over. Then delete folder-based manifest serving.
6. **Agents and domains.** Done on 2026-12-13; see "Phase 6 results". Mesh discovery (multicast, gossip, seeds) with router autoconnect, replication on by default, placement from `config/domain/*`, every agent serves the UI, show file export and import.
7. **Clock election.** Done on 2026-12-13; see "Phase 7 results".
8. **Output nodes.** Started on 2026-12-13: gst addresses and service units; see "Phase 8 results". gst first: address in its keys, logical files with a mirror, fencing, operating-system service packaging. Then dmx, including moving its file work out and the zenoh-pico profile. Then displays.
9. **Controller leadership.** Done on 2026-12-13, for every Node controller at once; see "Phase 9 results".
10. **Remote operators.** Started on 2026-12-13: sites; see "Phase 10 results". Sites in placement and leader election; pending state and scheduled triggers in the panels; roles for remote people. Remote operators over a VPN work from phase 3 on; the edge agent comes last, and only if a VPN is not acceptable.
11. **Cleanup.** Started on 2026-12-13; see "Phase 11 results" and "After phase 11" (the rename is done). Remove `survivesHub` and pid adoption, rename to `studio-agent`, move the settled rules into [AGENTS.md](../AGENTS.md), shrink this document to what is still open.

## Open questions

- **Automatic or confirmed promotion.** Automatic is faster; operator-confirmed is safer during a split. Per show, per controller, or global?
- **Lease length and replication interval.** Shorter means faster failover and repair, and more traffic and false positives on a busy network. Start with Zenoh's defaults and measure.
- **Placement automation.** Is "volunteer in rank order" enough, or should placement weigh free disk, wired links and machine role? Start with explicit hosts plus volunteers.
- **Replication at tens of thousands of keys.** Alignment cost grows faster than the key count (see "Phase 0 results"). Profile Zenoh's storage manager before phase 6, and report upstream; until then, domains stay under about 10,000 keys.
- **Pending-node preview.** May stations load a pending node's UI to decide whether to admit it? The proposal says no.
- **Node runtime for JavaScript controllers.** Agents that launch Node controllers need Node 22+. Bundle it in the agent's payload, or require it?
- **Windows service packaging** for output nodes.
- **VPN or edge agent first** for remote operators. The VPN costs no code; the edge costs no installation on operator devices.
- **Which roles may be remote.** Graphics preparation and rundown following clearly can be; a timing-critical GO clearly cannot, unless it is scheduled. Lyrics NEXT is in between: a 100 ms delay may be acceptable to some shows and not to others.
- **Documents beyond layouts and keymaps.** Is there any shared record that needs an owner after all (timers, operator presence)? Each one found becomes an owned key or a document, deliberately.
