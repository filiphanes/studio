# Implementation tasks for weaker agents: event log and programming tools

## Context

The user asked which orthogonal tools are missing for *programming* live productions: tools that add power
to every extension, protocol and event, such as Logic, a timeline, a project manager, rundown groups or DAG
processing nodes. Protocol converters are out of scope, and OGraf already covers timers and a stage renderer.
The user approved the analysis and asked for implementation tasks that weaker agents can carry out.

Every design decision is made here, so an agent only executes. Each task has a goal, dependencies, files to
read first, steps, things not to do, and acceptance checks.

**When approved:** split this file mechanically. `## COMMON` and `## ORDER` become `tasks/README.md`, and every
`## TASK <ID>` section becomes `tasks/<ID>.md`. The task text is not changed.

---

## COMMON: rules for every task (read before starting)

1. **Read `AGENTS.md` fully**, then the README sections and files the task names. When the task and the code
   disagree, stop and report the conflict. Do not invent a design.
2. **No build step.** Outside `core/`, write plain ES2024 modules: no TypeScript, no npm dependencies, no
   bundler. Go code belongs only in `core/`, with no new Go modules. Browser imports use the import map
   (`public/importmap.json`). Code that Node runs (backends, `sdk/node`) imports `public/` files by relative
   path, for example `../../public/subject.js`.
3. **Text:** every user-visible string goes through `t()` / `ctx.t()` and exists in **both** `locales/en.json`
   and `locales/sk.json`. The Slovak must be a real translation. Declaration titles use their manifest path in
   the extension's own catalog: `panels.<id>`, `commands.<id>`, `contributes.<point>.<id>` (plus
   `.description`).
4. **Icons** come only from `public/icons.js`: panel clock bus kv health extensions displays web actions lyrics
   bible library faders media grid sources sliders compositor preview rundown cue list search settings maximize
   restore close more plus minus check edit follow play pause stop record refresh reset undo redo trash external
   star link unlink upload download copy expand collapse fit fullscreen folder crosshair warning info dot square
   tiles tabs loop volume crop frame labels circle lock unlock music image database monitor screen pulse book
   heart bolt gear layout. No emoji, no glyphs, no new icons.
5. **UI rules** (AGENTS.md "Conventions"):
   - Square controls, 1px gaps, no shadows or gradients.
   - Red means on air, green means next, blue means selection. Never use red for errors in lists: use the
     `--warn` / `--err-text` tokens with an icon.
   - Destructive buttons are press-and-hold (`hold: true` / `holdable()`).
   - Controls go in the pane header (`ctx.header.*`), in the documented order.
   - Panel names are one word.
6. **State rules:**
   - What the show depends on lives in KV under the owner's id. View preferences go in `ctx.state`.
   - Panels keep no module-level state.
   - Clean up with `ctx.addDisposer`; `ctx.bus` and `ctx.kv` are scoped and release themselves.
   - Record edits use a revision check: `ctx.kv.put(key, rec, { expect: revision })`.
   - Fast controls use `ctx.kv.write(key, v, { latest: true })`.
7. **No migrations or compatibility shims.** When a name changes, change it everywhere and delete the old one.
8. **Verify before reporting:**
   - Run `go vet ./... && go test ./...` (and `go test -race ./core/...` when Go changed).
   - Run `npm test`. It builds `dist/studio-hub` and runs `node --test test`.
   - Run `node --check <file>` on every JS file you touched.
   - Parse every JSON file you touched with `node -e "JSON.parse(require('fs').readFileSync('<f>','utf8'))"`.
9.  **Docs:** update `README.md` for behaviour, keys, subjects and APIs. Update `AGENTS.md` only for the
    repository map and architecture lines the task names. An extension's design detail goes in its own
    `ext/<id>/README.md`.
10. **Do not commit.** Change only the files your task lists. Do not reformat unrelated code.

## ORDER (dependencies; tasks in one chain touch the same files, so run each chain serially)

| Chain | Tasks (in order) | Needs first |
| --- | --- | --- |
| Event log | LOG-1 → LOG-3 → LOG-4, and LOG-2 before LOG-4 | none |
| Foundations | FND-1 → FND-2; FND-3; FND-4 | none |
| Projects | PRJ-1 → PRJ-2 → PRJ-3 | none |
| Variables | VAR-1 → VAR-2 → VAR-3 | none |
| Timeline | TL-1 → TL-2 → TL-3 → TL-4 → TL-5 | FND-2, FND-3 |
| Rundown | RD-1 → RD-2 → RD-3 → RD-4 → RD-5 | FND-2 |
| Node graph | G-1 → G-2 → G-3 → G-4 → G-5 → G-6 | FND-2, FND-3, FND-4 |
| Presets | PRE-1 → PRE-2 | FND-3, FND-4 |
| Deck | DK-1 → DK-2 | FND-2 |

Chains with no dependency on each other can run in parallel. The exceptions are chains that edit the same
file:
- RD and the Rundown file moves in FND-1/FND-2 must not overlap.
- VAR-1 and G-* both edit `ext/logic/backend.js` and its manifest, so run VAR-1 before G-1.
- LOG-1 and PRJ-2 both edit `core/hub/hub.go`, so run them one after the other.

---

## TASK LOG-1: JetStream history streams for events and backend output

**Goal:** the hub keeps the recent history of `event.>` and of backend output in two **memory** JetStream
streams, so any client can read the last messages (`nats stream view EVENTS`).
**Depends on:** none.
**Read first:** `core/hub/kv.go` (how `openKV` uses `jetstream.New` and `kvCtx`), `core/hub/hub.go:70-100`,
`core/hub/persist_test.go:89-116` (`startTestKV`, the test NATS helper).

**Steps**
1. Create `core/hub/history.go` with:
   ```go
   const (
       eventsStream = "EVENTS" // event.>  — recent events
       logsStream   = "LOGS"   // ext.*.log — recent backend stdout/stderr lines
   )
   func openHistory(nc *nats.Conn) error
   ```
   `openHistory` calls `jetstream.New(nc)`, then `js.CreateOrUpdateStream(ctx, cfg)` twice, using a `kvCtx()`
   timeout each time:
   - EVENTS: `Subjects: []string{"event.>"}`, `Storage: jetstream.MemoryStorage`, `MaxMsgs: 5000`,
     `MaxAge: 24 * time.Hour`, `MaxMsgSize: 64 << 10`, `Discard: jetstream.DiscardOld`, plus a Description.
   - LOGS: `Subjects: []string{"ext.*.log"}`, `Storage: jetstream.MemoryStorage`, `MaxMsgsPerSubject: 1000`,
     `MaxBytes: 16 << 20`, `MaxAge: 24 * time.Hour`, `MaxMsgSize: 8 << 10`, `Discard: jetstream.DiscardOld`,
     plus a Description.
   - Wrap errors as `fmt.Errorf("history stream %q: %w", name, err)`.
2. In `hub.go`, call `openHistory(h.nc)` right after `openKV` succeeds, and return its error the same way.
3. Create `core/hub/history_test.go`:
   - Use `startTestKV(t)` to get `nc`, then call `openHistory(nc)` **twice**. It must be idempotent.
   - Publish one `event.test.x` and one `ext.demo.log`, then flush.
   - With `jetstream.New(nc)`, check that `js.Stream(ctx, "EVENTS")` → `Info` has `State.Msgs == 1`,
     `Config.Storage == MemoryStorage` and `MaxMsgs == 5000`. Do the same for LOGS and check
     `MaxMsgsPerSubject == 1000`.
4. Docs:
   - `AGENTS.md` repository map: add the line
     `history.go  EVENTS (event.>) and LOGS (ext.*.log): memory streams with recent history, never on disk`.
   - `README.md` "Bus & KV": one bullet naming both streams, their limits and `nats stream view EVENTS`.

**Don't:** use file storage, or change the KV bucket.
**Done when:** `go vet ./... && go test -race ./core/...` pass, and the hub starts with `npm start` in a scratch
copy (COMMON 8) without errors.

---

## TASK LOG-2: publish backend output on `ext.<id>.log`

**Goal:** every stdout/stderr line of a backend is also published as a NATS message, so the LOGS stream keeps it.
**Depends on:** LOG-1 (same file `history.go`).
**Read first:** `core/hub/process.go:40-90` (`lineWriter` callbacks), `core/hub/events.go` (`Event`,
`mustJSON`), `core/hub/ext_test.go:12` (`newTestManager` has **no** NATS connection, so `m.nc` may be nil).

**Steps**
1. In `history.go`, add:
   ```go
   const maxLogLine = 4096
   // publishLog sends one backend output line as ext.<id>.log { level, message, time }. A nil nc is a no-op.
   func publishLog(nc *nats.Conn, id, level, line string)
   ```
   - Truncate `line` to at most `maxLogLine` bytes on a UTF-8 rune boundary, then append `…`.
   - Publish `mustJSON(Event{Level: level, Message: line, Time: time.Now().UnixMilli()})` on
     `"ext." + id + ".log"`.
2. In `process.go`, change the stdout callback to also call `publishLog(m.nc, ext.id, "info", l)`. Change the
   stderr callback to call `publishLog(m.nc, ext.id, "warn", l)` **before** `m.mu.Lock()`. Keep the existing
   logging and `stderrTail` as they are.
3. Test in `history_test.go`:
   - Subscribe to `ext.*.log`, call `publishLog(nc, "demo", "warn", <5000-byte string>)`, and decode the
     payload: level is `warn`, the message is at most 4096 bytes plus `…`, and time > 0.
   - `publishLog(nil, …)` must not panic.
4. Docs: in `README.md` and in the `AGENTS.md` "Backend process contract" sentence about stdout/stderr, add:
   "and are published as `ext.<id>.log` `{ level: info (stdout) | warn (stderr), message, time }`, kept in the
   LOGS stream."

**Done when:** the Go tests pass. A scratch hub running any backend (for example `lyrics`) shows its startup
lines with `nats sub 'ext.*.log' -s nats://127.0.0.1:<port>`, or with a bus client in a quick script.

---

## TASK LOG-3: `bus.history.follow`, a JetStream stream reader for browsers and Node

**Goal:** one client API reads the last N messages of a stream and then follows it live. It resumes by sequence
after a reconnect or a suspended (hidden) panel.
**Depends on:** LOG-1.
**Read first:**
- `public/kv.js` all of it, especially `attach`, `detach`, `watch` and `_startWatch` (lines 200-240), the pattern to copy
- `public/bus-client.js:60-80`, `:200-260` (where `kv.attach` and `kv.detach` are called), `:346-419` (`scope()`)
- `public/payload.js` (`decodeMsg`)
- the vendored `public/vendor/node_modules/@jsr/nats-io__jetstream/src/jsmstream_api.js` (`StreamsImpl.get`,
  `StreamImpl.info`) and `jsmsg.js`, to confirm the property names `seq` and `info.timestampNanos`

**Steps**
1. Create `public/history.js` exporting `class History`. It mirrors `Kv`'s connection handling:
   `constructor({ whenOnline })`, `attach(js)` (restarts every follow), `detach()` (stops consumers, keeps
   follows).
   ```js
   /** follow(stream, filter, fn, { last = 200, active } = {}) → off;  off.refresh() resumes after the last delivered seq.
    *  fn(data, { subject, seq, time })  data: decodeMsg(m); time: the message's JetStream timestamp in ms. */
   ```
   Each follow keeps `{ stream, filter, fn, last, active, lastSeq: 0, gen, msgs }`. `_start(f)` does:
   - Stop the old consumer and do `gen++`.
   - Pick the start sequence: `f.lastSeq ? f.lastSeq + 1 : Math.max(1, info.state.last_seq - last + 1)`, where
     `info = await (await js.streams.get(stream)).info()`.
   - Create `js.consumers.getPushConsumer(stream, { filter_subjects: [filter], deliver_policy: 'by_start_sequence', opt_start_seq: start })`, then `consume({ callback })`.
   - The callback, in order:
     1. ignore the message if the generation changed;
     2. if `active && !active()`, return **without** advancing `lastSeq`;
     3. ignore it if `m.seq <= f.lastSeq`;
     4. otherwise set `f.lastSeq = m.seq` and call `fn`.
   - On error, `console.warn` once and retry after 2000 ms, as `kv.js` does.
2. In `public/bus-client.js`:
   - Create `this.history = new History({ whenOnline: () => this._whenOnline() })` next to `this.kv`.
   - Attach and detach it wherever `this.kv` is attached and detached.
   - Add `bus.history.follow(...)` to the header comment list.
   - In `scope()`, add `history: { follow(stream, filter, fn, o) }`. It wraps `fn` with `guard` and passes
     `active: () => !suspended`. Each follow's `off.refresh` goes into a `follows` set, the same way `watches`
     work. `setSuspended(false)` calls every `refresh`, `dispose()` clears the set, and the result is tracked
     with `track()`.
3. Create `test/history.test.mjs`, starting a hub as in `test/kv-resync.test.mjs`:
   - Publish 5 `event.t.<n>` and then follow `EVENTS`/`event.t.>` with `last: 3`. You get exactly the last 3,
     in order. Publish one more and it arrives live.
   - Use a follow with a toggled `active`. Publish 2 messages while it is inactive, then reactivate and call
     `off.refresh()`. Each message arrives exactly once.
   - `ext.demo.log` arrives through `LOGS`/`ext.*.log`.
4. Docs:
   - `AGENTS.md` repository map: add the line
     `history.js  follows a JetStream stream (EVENTS, LOGS): the last N, then live; resumes by sequence`.
   - `README.md` "Bus & KV": document `bus.history.follow`.

**Don't:** subscribe with plain core NATS as a fallback, or keep a page-level cache of messages.
**Done when:** the new test and `npm test` pass, and `node --check` passes on both files.

---

## TASK LOG-4: the Log panel

**Goal:** a shell panel that lists recent events and backend output, with filters, so an operator can see what
failed after the toast has gone.
**Depends on:** LOG-2, LOG-3.
**Read first:**
- `ext/shell/panels/bus-monitor.js`, the model to follow: table, throttled flush, header controls, `ctx.state`, saved column setup
- `ext/shell/common.js` (`pad`, `useStyle`) and `ext/shell/style.js`
- `public/events.js` (`parseEvent`)
- `public/table.js` (README "Data tables")
- the `ctx.header` API in `public/layout-engine.js`
- `core/hub/default-layouts.json` (the `td-desk` layout)

**Steps**
1. Export `parseEvent` from `public/events.js` without changing its behaviour.
2. Create `ext/shell/panels/log.js` with `export const icon = 'list'` and `mount(el, ctx)`.
   - **Sources:** `ctx.bus.history.follow('EVENTS', origin ? `event.${origin}.>` : 'event.>', …, { last: 500 })` and
     `ctx.bus.history.follow('LOGS', origin ? `ext.${origin}.log` : 'ext.*.log', …, { last: 500 })`, depending
     on the source select. When the source or origin changes, release the old follows, clear the rows and
     start again.
   - **Rows:**
     - An event row comes from `parseEvent(subject, data)`: `{ id: 'e' + seq, time: event.time, level, origin, name, message, code, address, data }`.
     - A log row is `{ id: 'l' + seq, time, level, origin: <token 2 of the subject>, name: 'output', message }`.
   - Keep `rows` newest first, at most 1000. Buffer incoming rows and flush with `rafThrottle` (ui-kit):
     insert by `time`, trim, then `table.setRows(visible())`.
   - `visible()` applies the level filter (all / warn+error / error), the search text (case-insensitive, over
     message, name, code and address) and `clearedAt`.
   - **Table:** `createTable({ rowKey: r => r.id, rowVersion: r => r.id, limit: 1000, … })` with these columns:
     - time: `HH:MM:SS.mmm` from hub ms, mono
     - level: `ctx.ui.iconEl('warning')` with class `log-warn` or `log-error` for warn/error; a dim
       `iconEl('info')` for info
     - origin
     - name
     - message
     - code, hidden by default
     - address, hidden by default
     
     The expanded row shows `JSON.stringify(row, null, 2)`. Use `state: ctx.state, store: 'logCols'`.
   - **Header, in this order:**
     - a source select: events / output / all (default all)
     - an origin select: all, plus the ids from `extensionList()`, updated by `onExtensionsChange`
     - a level select
     - a search input
     - a follow toggle (default on): after each flush, scroll the table to the top
     - a "clear view" button with icon `reset`, not held: it sets `clearedAt = ctx.bus.now()`
   - Store every control's value in `ctx.state`: `source`, `origin`, `level`, `search`, `follow`, `clearedAt`.
3. In `ext/shell/style.js`, add `.log-warn { color: var(--warn) }` and `.log-error { color: var(--err-text) }`.
   Follow the existing selector naming in that file.
4. In `ext/shell/locales/en.json` and `sk.json`, add `panels.log` ("Log" / "Záznam") and the `log.*` strings
   for every label, option, title and the empty text. Add "log" to the shell manifest description in both
   languages.
5. In `core/hub/default-layouts.json`, add `{ "id": "<new unique 6-char id>", "panel": "shell/log" }` to the
   `td-desk` tabs that hold `shell/bus-monitor`.
6. Create `test/log-panel.test.mjs`, modelled on `ext/rundown/test/rundown-panels.test.mjs`:
   - Seed a layout with `shell/log` and publish a warn event `event.test.demo`.
   - Check that the row text appears.
   - Reload the page and check that the row is still there.
   - Check that there are zero console errors.
7. Docs: add a `README.md` Shell bullet for the Log panel, and add Log to the shell panel list in the `AGENTS.md`
   repo map.

**Done when:** the new test and `npm test` pass. Manually: hide the Log tab, publish 3 events, show the tab
again, and each event appears once.

---

## TASK FND-1: share the address grammar from `public/address.js`

**Goal:** the cue-action address grammar (a plain key, `$command.<ext>.<id>`, `$bus.<subject>`) is one shared
module that every tool imports.
**Depends on:** none.
**Read first:** `ext/rundown/address.js`, `ext/rundown/common.js:10-20`, `ext/rundown/backend.js:27-30`,
`public/subject.js`.

**Steps**
1. Move `ext/rundown/address.js` to `public/address.js`.
   - Keep `addressKind`, `targetOf` and `makeAddressCheck`.
   - Add `export const isValidAddress = makeAddressCheck(isValidSubject)`, importing `isValidSubject` from
     `./subject.js`.
   - It must stay free of browser-only and Node-only APIs.
2. Add `"@studio/address": "/address.js"` to `public/importmap.json`.
3. Update the imports:
   - `ext/rundown/backend.js` (Node) uses `../../public/address.js` and the new `isValidAddress`; remove its
     local `makeAddressCheck` call.
   - `ext/rundown/common.js` (browser) uses `@studio/address`; keep its re-exports for the rundown panels.
   - Delete `ext/rundown/address.js`.
   - Grep the whole repo for `address.js` to find any other importer.
4. Create `test/address.test.mjs` with unit tests:
   - kinds: `''` gives note; `lyrics.index` gives param; `$command.lyrics.next` gives command; `$bus.x.y`
     gives bus
   - `targetOf` for each kind
   - `isValidAddress` rejects `$command.x`, `a..b` and `a b`
5. Docs: in `AGENTS.md`, replace every mention of `ext/rundown/address.js` with `public/address.js`, and add a
   repo-map line `address.js  the cue-action address grammar shared by every tool`. Update `README.md` if it
   mentions the path.

**Done when:** `npm test` passes, including the rundown tests.

---

## TASK FND-2: shared action runner `public/actions.js`

**Goal:** every tool runs an action list exactly as a rundown cue does.
**Depends on:** FND-1.
**Read first:** `ext/rundown/backend.js:87-111` (`fire`, `report`), `public/address.js`.

**Steps**
1. Create `public/actions.js`:
   ```js
   /**
    * runActions(actions, { bus, kv, timeout = 4000, noWait = () => false, onError = () => {} }) → Promise<{ ran, failed }>
    * actions: [{ address, value? }]. In order, each awaited: a param → await kv.put(target, value ?? null);
    * $command → await bus.request(target, value ?? null, { timeout }) unless noWait(target) (then fire-and-forget,
    * errors to onError); $bus → bus.publish(target, value) (false = error). Note (empty address) is skipped.
    * An invalid address or a failure calls onError(err, action, index) and the next action still runs.
    */
   export async function runActions(actions, opts)
   ```
   Trim addresses and use `isValidAddress`, `addressKind` and `targetOf` from `./address.js`. Count `ran` and
   `failed`.
2. In `ext/rundown/backend.js`, make `fire(list, item)` call:
   ```js
   runActions(item?.actions ?? [], {
     bus, kv, timeout: COMMAND_TIMEOUT,
     noWait: (target) => target.startsWith(`command.${extension.id}.`),
     onError: (err, action) => report(item, list, action?.address ?? '', err),
   })
   ```
   Remove the code that is now unused.
3. Create `test/actions.test.mjs` with a fake `bus` and `kv` that record calls:
   - the order is kept
   - a command that rejects does not stop the next action
   - `noWait` targets are not awaited (use a request that never resolves)
   - notes are skipped
   - an invalid address calls `onError`
   - the return counts are right
4. Docs: add an `AGENTS.md` repo-map line for `actions.js`, and a `README.md` "Writing an extension" paragraph
   for `runActions`.

**Done when:** `npm test` passes, including the unchanged `ext/rundown/test/rundown-workflow.test.mjs`.

---

## TASK FND-3: `public/motion.js` (easing, interpolation, hub-clock playhead, ticker)

**Goal:** one implementation of time-based values for the timeline, fades and the graph LFOs.
**Depends on:** none.
**Read first:** `public/media-channel.js:60-130` (`mediaElapsed`, the model for the playhead), `public/bus-client.js` `now()`.

**Steps**
1. Create `public/motion.js` (pure, works in Node and browsers) exporting:
   - `EASINGS`:
     - `linear: t => t`
     - `step: t => (t >= 1 ? 1 : 0)`
     - `easeIn` (cubic `t³`)
     - `easeOut` (`1-(1-t)³`)
     - `easeInOut` (cubic in-out)
   - `ease(name, t)`: clamps `t` to 0–1. An unknown name is linear.
   - `interpolate(a, b, t)`:
     - two numbers: linear interpolation
     - two colours `#rrggbb` or `#rrggbbaa` (any case): interpolate each channel and return a lowercase
       colour with the longer form
     - two plain flat objects: interpolate per key where both values are interpolable; other keys step
     - anything else steps: `t < 1 ? a : b`
   - `valueAt(keys, time)`:
     - `keys` is `[{ t, value, ease? }]` (sort a copy by `t`).
     - Before the first key, return the first value. After the last, return the last value.
     - Between two keys, use `interpolate(k0.value, k1.value, ease(k1.ease ?? 'linear', (time-k0.t)/(k1.t-k0.t)))`.
     - Return `undefined` when there are no keys.
   - `playheadPosition(live, now)`:
     - `live` is `{ position = 0, startedAt = 0, paused = false, speed = 1, loop = false, duration = 0 }`.
     - The result is in seconds. When paused or `!startedAt`, return `position`. Otherwise return
       `position + (now - startedAt) / 1000 * speed`.
     - When `duration > 0`, wrap modulo `duration` if `loop` is set, otherwise clamp to `[0, duration]`.
   - `createTicker({ now, hz = 30, tick })` returns `{ start(), stop(), running }`:
     - It uses `setTimeout` aligned to the next frame boundary of `now()` (hub ms) and calls `tick(nowMs)`.
     - A tick that throws is caught and `console.warn`ed, and the ticker keeps running.
2. Add `"@studio/motion": "/motion.js"` to `public/importmap.json`.
3. Create `test/motion.test.mjs` covering every function, including colour interpolation, loop wrap, clamping,
   `valueAt` before, between and after the keys, and a ticker that runs 3 ticks with a fake `now`.
4. Docs: add an `AGENTS.md` repo-map line for `motion.js`. Note in its header comment that media keeps its own
   trim-aware `mediaElapsed`.

**Don't:** change `public/media-channel.js`.
**Done when:** the tests pass.

---

## TASK FND-4: `sdk/node/manifests.js`, the catalog of other extensions' manifests in backends

**Goal:** a backend can read every enabled extension's resolved manifest: its contributions and its property
schemas. Today only browsers can (`public/extensions.js`).
**Depends on:** none.
**Read first:** `public/extensions.js` (whole file: how it watches `ext.*`, fetches
`/ext/<id>/manifest.json` per `rev`, and `contributions(point)`'s output shape), `public/schema-registry.js`
exports (pattern matching of property keys), `sdk/node/host.js` (how `ctx` is built, `env`, shutdown).

**Steps**
1. Create `sdk/node/manifests.js` exporting `createManifestCatalog({ kv, httpUrl, warn })`, which returns:
   - `ready`: resolves after the initial `ext.*` replay and its fetches
   - `manifest(id)`
   - `contributions(point)`: the same entry shape as `public/extensions.js`
   - `propertySchema(key)`: the matching manifest property schema of the key's owner (its first token), or null
   - `isReadOnly(key)`
   - `onChange(fn) → off`
   - `close()`

   Implementation:
   - Watch `ext.*` with `kv.watch`.
   - For each status where `enabled !== false`, fetch `${httpUrl}/ext/${id}/manifest.json` with the Node 22
     global `fetch` whenever `rev` changes.
   - Drop the entry on delete or disable.
   - Use the schema-registry matching, imported by relative path from `../../public/`.
2. In `sdk/node/host.js`, add `ctx.manifests` as a lazy getter. It creates one catalog on first access with
   `httpUrl: env STUDIO_HTTP_URL` and closes it on shutdown.
3. Create `test/manifests.test.mjs`. Start a hub whose scratch root is a copy of `ext/` and `public/`. A
   minimal test backend, or a direct `createManifestCatalog` with a `BusClient`'s `kv`, must see
   `contributions('rundown.cue')` include lyrics' `song`, and `isReadOnly('lyrics.live') === true`.
4. Docs: add `ctx.manifests` to the JS backend `ctx` list in `AGENTS.md` and to the `README.md` "Writing an
   extension" section.

**Done when:** the test and `npm test` pass.

---

## TASK PRJ-1: Persist can export and replace the show content

**Goal:** split persisted state into **site setup** (kept across shows) and **show content** (switched by
projects), and add the low-level operations for it.
**Depends on:** none.
**Read first:** `core/hub/persist.go` (whole file), `core/hub/kv.go` (check that `Keys`, `Put`, `Delete` exist,
and add `Delete` mirroring `Put` if it does not), `core/hub/persist_test.go`.

**Steps**
1. In `persist.go`, add:
   ```go
   // Site setup stays when a show is opened; everything else persisted is show content.
   var siteKeyPrefixes = []string{"layout.", "keymap.", "config.", "channel.displays.", "displays."}
   func isShowKey(key string) bool { return !hasPrefix(key, siteKeyPrefixes) }

   type projectMeta struct {
       ID      string `json:"id"`
       Name    string `json:"name"`
       SavedAt string `json:"savedAt,omitempty"`
   }
   ```
2. Add a `project projectMeta` field to `Persist`.
   - `Load` reads a top-level `"project"` field from state.json. When it is missing, the default is
     `{ID: "untitled", Name: "Untitled"}`.
   - `Save` writes it next to `savedAt` and `kv`.
   - Add the methods `Project() projectMeta` and `SetProject(m projectMeta)`; `SetProject` calls `Save()`.
3. Add `ShowState() map[string]json.RawMessage`. It calls `Flush()` and then returns `asJSON` copies of every
   `p.stored` entry whose key passes `isShowKey`. This includes keys of disabled or unknown extensions.
4. Add `ReplaceShow(show map[string]json.RawMessage) error`. Take a copy of `p.exts` under the lock first.
   1. `current` = the keys from `p.kv.Keys(">")` where `persisted(key, exts) && isShowKey(key)`.
   2. **Put first, then delete:**
      - For each `key, value` in `show` with `isValidKVKey(key) && isShowKey(key)`: if
        `persisted(key, exts)`, call `p.kv.Put(key, asJSON(value))`.
      - Then call `p.kv.Delete(key)` for every key in `current` that is not in `show`.
      - This order avoids a race: the KV watcher would otherwise delete stored values the new show still needs.
   3. Under the lock, delete every `isShowKey` key from `p.stored` that is not in `show`. Then set
      `p.stored[key] = value` for every valid show key, including keys of unknown extensions: the file keeps
      them.
   4. Call `Save()`.
5. Tests in `persist_test.go`, using `startTestKV`:
   - `ReplaceShow` puts new keys, deletes absent show keys, and leaves `layout.a`, `config.b` and
     `channel.displays.c` untouched in KV and in `stored`.
   - `ShowState` excludes site keys.
   - `project` survives a `Save`/`Load` round trip.

**Done when:** `go test -race ./core/...` passes.

---

## TASK PRJ-2: project service `hub.project.*`

**Goal:** save, open, create, list and delete named shows over NATS. Opening a show stops the backends, swaps
the show content and starts them again, so every restored value arrives as an `initial` replay.
**Depends on:** PRJ-1.
**Read first:**
- `core/hub/control.go` (the endpoint pattern, `respond`, the `hub.time` queue group)
- `core/hub/ext.go:278-304` (`apply`), `:589-610` (`Shutdown`, the parallel stop)
- `core/hub/process.go` (`m.stop` and `m.start` semantics)
- `core/hub/hub.go` (startup order)
- `core/hub/config.go` (`DataDir`)
- `core/hub/events.go` (`publishEvent`)

**Steps**
1. Create `core/hub/project.go` containing:
   - `type projectFile struct { Format string "studio-project"; Version int (1); ID, Name, SavedAt string; KV map[string]json.RawMessage }`
     (JSON names `format`, `version`, `id`, `name`, `savedAt`, `kv`).
   - `var projectIDRe = regexp.MustCompile("^[a-z0-9][a-z0-9-]{0,63}$")`.
   - Files go in `filepath.Join(cfg.DataDir, "projects", id+".json")` and autosaves in `projects/autosave/`.
   - Add `projectMu sync.Mutex` to `Manager`. Every operation below holds it.

   Manager methods:
   - `ProjectList() ([]projectMeta, error)`: every `*.json` file directly in `projects/` (not `autosave/`),
     reading only id, name and savedAt, sorted by name.
   - `ProjectSave(id, name string) (projectMeta, error)`:
     - An empty `id` means the current project; an empty `name` keeps the current name.
     - Write the file with `writeFileAtomic` and `KV: m.pers.ShowState()`, then `SetProject` and
       `publishProject()`.
     - A new id is "save as".
   - `ProjectOpen(id string) (projectMeta, error)`:
     1. Validate the id, read the file, and check that `format` and `version` match.
     2. Autosave the current show to `autosave/<YYYYMMDD-HHMMSS>-<currentId>.json` and keep only the newest 20
        autosaves.
     3. Stop every backend in parallel, as `Shutdown` does, but without setting `shuttingDown` and without
        stopping the watcher.
     4. Call `m.pers.ReplaceShow(file.KV)` and `m.pers.SetProject(meta)`.
     5. Call `m.apply(ext, false)` for every extension (on a snapshot of `m.exts`); this starts the enabled
        backends.
     6. Call `publishProject()` and `publishEvent(m.nc, "hub", "project", Event{Level: "info", Message: "opened " + name, Data: meta})`.
   - `ProjectNew(name string) (projectMeta, error)`: the id is a slug of the name (lowercase, `[a-z0-9-]`, with
     `-2`, `-3`… when taken). It runs the same flow as Open with an empty KV map, then saves the new empty file.
   - `ProjectDelete(id string) error`: refuses the current project (error text "the open project cannot be
     deleted") and otherwise removes the file.
   - `publishProject()`: `m.kv.PutValue("studio.project", m.pers.Project())`. `studio.` is reserved and is not
     persisted.
2. Startup: call `h.ext.publishProject()` in `hub.go` after `ext.Init()`.
3. In `control.go`, add the endpoints `list`, `save`, `open`, `new` and `delete` on subjects `hub.project.<op>`.
   - Each uses `micro.WithEndpointQueueGroup("hub")`, so only one hub answers.
   - The payload is JSON `{ id?, name? }` (`payloadJSON`).
   - Replies are JSON: list gives an array of meta; save, open and new give a meta; delete gives `{ok:true}`.
   - Errors: 400 for an invalid id or payload, 404 for a missing file, 409 for deleting the current project,
     500 otherwise.
4. Create `core/hub/project_test.go`, using a temp `DataDir`, `startTestKV`, `newPersist` and a `Manager` from
   `newManager` with no extensions:
   - save gives a file with the show keys and no `layout.` keys
   - open replaces the show keys
   - new empties the show
   - delete of the current project gives an error
   - list is sorted
5. Docs:
   - `README.md`: a new "Projects" section with the site/show split, the endpoints, `studio.project`, the files
     and the autosaves.
   - `AGENTS.md`: under Persistence, one bullet on projects and the site/show split; add `hub.project.*` to the
     Control line; add `project.go` to the repo map.

**Done when:** `go vet ./... && go test -race ./core/...` pass. In a scratch hub,
`nats req hub.project.save '{"name":"Test"}'` writes `data/projects/test.json`.

---

## TASK PRJ-3: the Projects panel

**Goal:** operators save and switch shows from the UI.
**Depends on:** PRJ-2.
**Read first:** `ext/shell/panels/extensions.js` (a table with row actions and requests to `hub.*`),
`ext/shell/common.js`, `public/table.js`, README "Projects".

**Steps**
1. Create `ext/shell/panels/projects.js` with `export const icon = 'folder'`.
   - Watch `studio.project` and show the current project's name with `ctx.header.addText`.
   - The table comes from `ctx.bus.request('hub.project.list')`. Columns: name, saved at (local date and time).
     The current project's row has the blue selection bar.
   - Refresh the list after every operation and on `event.hub.project`, using `onEvents` from `@studio/events`.
   - Row actions:
     - **Open** (icon `play`, `hold: true`, because it replaces the show for every station)
     - **Delete** (icon `trash`, `hold: true`, disabled on the current row)
   - Header:
     - **Save** (icon `download`)
     - a name input plus **Save as** (icon `plus`)
     - **New** (icon `folder`, `hold: true`)
     - **Refresh** (icon `refresh`)
   - On success, toast with `ctx.toast` ("Saved", "Opened <name>"). On failure, toast the request error.
2. Locales en/sk: `panels.projects` ("Projects" / "Projekty") and every `projects.*` string.
3. Docs: add a `README.md` Shell bullet, and add Projects to the shell list in the `AGENTS.md` repo map.
4. Test `test/projects-panel.test.mjs` (CDP, as in `ext/rundown/test/rundown-panels.test.mjs`):
   1. Save as "A".
   2. Write a show key (`lyrics.index`).
   3. Save as "B".
   4. Open "A" with the hold.
   5. Check that the value from A is back and the panel shows "A".

**Done when:** the test and `npm test` pass, with zero console errors.

---

## TASK VAR-1: user variables in the Logic backend

**Goal:** typed parameters declared at runtime, `logic.var.<name>`. They are persisted, validated and given a
form schema, and act as the glue between cues, graphs and graphics.
**Depends on:** none (run it before G-1).
**Read first:**
- `ext/logic/backend.js` (`activate` signature, how `params` and `bus.serve` are used)
- `ext/logic/manifest.json`, `ext/logic/locales/*.json`
- `sdk/node/params.js` (a handler that throws gets its value restored with an event; `meta.initial`/`own`/`deleted`)
- `ext/rundown/panels/cue.js:173-200` (how `<ext>.schema` is requested and what the reply must look like:
  `{ schema, dependsOn? }`)
- `public/schema-form.js:30-45` (supported `format`s, for example `color`)

**Steps**
1. In `ext/logic/manifest.json` properties, add:
   - `"logic.vardef.*"`: an object with `type` (enum `number`, `integer`, `string`, `boolean`, `color`, `enum`,
     `json`; required), `title` (string), `min`, `max`, `step` (numbers), `options` (array of strings) and
     `default` (any), with `titleKey: "props.vardef"`.
   - `"logic.var.*"`: `{ "titleKey": "props.var", "x-ui": { "remote": true, "suggestKeys": true } }` with no
     type.
2. Create `ext/logic/vars.js` exporting `createVars({ params, kv, bus, events })`, called from `activate`.
   - It keeps `defs: Map<name, def>`, filled by `params.on('logic.vardef.*', …)`.
     - When a def is deleted, delete the `logic.var.<name>` key.
     - When the var key has no value (`params.get` is `undefined`), set it with
       `params.set('logic.var.<name>', def.default ?? zeroOf(def.type))`.
   - `params.on('logic.var.*', (value, meta) => …)` does:
     - Return if `meta.initial || meta.own || meta.deleted`.
     - If there is no def, throw `variable "<name>" is not declared`.
     - Otherwise apply `coerce(def, value)`:
       - **number:** must be finite after `Number()`, then clamped to min/max.
       - **integer:** `Math.round`, then clamped.
       - **string:** `String()`.
       - **boolean:** `true` / `'true'` / `1` are true, `false` / `'false'` / `0` are false, anything else is
         invalid.
       - **color:** must match `/^#[0-9a-f]{6}([0-9a-f]{2})?$/i`; returned in lowercase.
       - **enum:** must be in `options`.
       - **json:** any value.
     - Invalid values throw. When the coerced value differs from the written one, call
       `params.set(key, coerced)`.
   - `bus.serve('logic.schema', ({ address } = {}) => …)` returns `{ schema, dependsOn: [] }` for
     `logic.var.<name>`. It maps the def to JSON Schema:
     - number/integer: `type`, `minimum`, `maximum`, and `x-ui.step` from `step`
     - string: `type: 'string'`
     - boolean: `type: 'boolean'`
     - color: `{ type: 'string', format: 'color' }`
     - enum: `{ type: 'string', enum: options }`
     - json: `{}`
     - `title: def.title || name` in every case

     Any other address gets `{ schema: null }`.
3. Locales en/sk: `props.vardef` and `props.var`.
4. Tests: extend `ext/logic/test/logic.test.mjs` (or add `ext/logic/test/logic-vars.test.mjs` in the same style):
   - Declare a number variable with min 0, max 10 and default 5: the var becomes 5.
   - Write 15: it becomes 10.
   - Write `"abc"`: the value is restored and `event.logic.error` arrives.
   - Write an enum value that is not in the options: restored.
   - Delete the def: the var is deleted.
   - `logic.schema` returns the number schema.
5. Docs: a "Variables" section in `ext/logic/README.md`, and a bullet in the `README.md` Logic section.

**Done when:** the tests and `npm test` pass.

---

## TASK VAR-2: the Variables panel

**Goal:** declare, edit and delete variables, and change their values live.
**Depends on:** VAR-1.
**Read first:**
- `ext/logic/panels/rules.js` (a Logic panel's structure, header, style)
- `ext/shell/panels/kv-browser.js` (how a value is edited with a schema form)
- `public/schema-form.js` exports
- `public/schemas.js`

**Steps**
1. Create `ext/logic/panels/variables.js` with `export const icon = 'database'`.
   - Watch `logic.vardef.*` and `logic.var.*` with `ctx.kv.watch`.
   - The table has one row per def, with these columns:
     - name
     - type
     - value: an inline one-field form from `schema-form` built from the same schema mapping as VAR-1. Copy
       the mapping into `ext/logic/common.js` as `varSchema(def)` and use that in both places. It writes with
       `ctx.kv.write('logic.var.<name>', v)`.
     - default, hidden by default
   - The expanded row is the def record form (`recordForm` with the `logic.vardef.*` manifest schema, resolved
     through `@studio/schemas`), written with `ctx.kv.put(key, rec, { expect })`.
   - Row action: delete (icon `trash`, `hold: true`) deletes the def key; the backend deletes the value.
   - Header:
     - a name input (validated by `/^[a-z][a-zA-Z0-9_-]{0,63}$/`; invalid names disable Add)
     - a type select
     - Add (icon `plus`), which writes `logic.vardef.<name>` = `{ type }`
     - a filter input
2. Locales en/sk: `panels.variables` ("Variables" / "Premenné") and the `vars.*` strings.
3. Docs: the README Logic section and the Logic README panels list.
4. Test (CDP): add a number variable, set its value through the field, and check KV. Zero console errors.

**Done when:** the test and `npm test` pass.

---

## TASK VAR-3: suggest existing keys of wildcard parameters (`x-ui.suggestKeys`)

**Goal:** the Cue panel's Address autocomplete offers existing keys of declared wildcard parameters that opt in.
This is generic: any extension can opt in. Logic variables are the first user.
**Depends on:** VAR-1.
**Read first:** `ext/rundown/panels/cue.js:205-230` (`fieldOptions`), `public/schemas.js` (`schemaList`), `public/kv.js`
(`entries()` reads only the cache of **watched** patterns).

**Steps**
1. In `cue.js`, collect the patterns of every entry where `e.kind === 'kv'`, the pattern has a wildcard, it is
   not read-only, and `e.schema?.['x-ui']?.suggestKeys === true`.
   - Watch each such pattern once with `ctx.kv.watch(pattern, () => {})`. Recompute the set when extensions
     change, and release watches for patterns that are gone.
   - In `fieldOptions`, add `ctx.kv.entries(pattern)` keys as options with `icon: KIND_ICON.param` and
     `hint: t('cue.kindParam')`.
2. Docs: document `x-ui.suggestKeys` next to `x-ui.remote` in `README.md` "Writing an extension" (value schemas)
   and in the `AGENTS.md` "Value schemas" bullet.
3. Test: extend `ext/rundown/test/rundown-panels.test.mjs`. With `logic.vardef.speaker` declared, typing `logic.var` in the
   Address field offers `logic.var.speaker`.

**Done when:** the tests pass.

---

## TASK TL-1: Timeline extension: channels, transport and the live playhead

**Goal:** a `timeline` extension whose timelines are channels, with a hub-clock playhead that every client
computes the same way.
**Depends on:** FND-3.
**Read first:**
- `ext/media/manifest.json`, `ext/media/backend.js` (channels with `ctx.channels`, parameters, the live
  record, commands with `{ channel }` input; the model to copy)
- `public/motion.js` (`playheadPosition`)
- `sdk/node/params.js`
- `ext/media/test/media-workflow.test.mjs` (test model)

**Steps**
1. Create `ext/timeline/manifest.json`:
   - id `timeline`, name, version `1.0.0`, description, and an sk i18n block
   - `"backend": "backend.js"`
   - `config { "fps": 30 }`
   - properties:
     - `channel.timeline.*`: `{ name: string, order: number, duration: number (seconds, minimum 0.1, default 60), loop: boolean (default false), chase: string (default "", a KV key of a media-style live record) }`
     - `timeline.*.play`: boolean, `persist: false`
     - `timeline.*.position`: number ≥ 0 (seconds), `persist: false`
     - `timeline.*.speed`: number 0.1–4, default 1
     - `timeline.*.track.*`: a track record, `$defs.track`:
       `{ address (string, required), kind (enum number|color|step|actions, required), enabled (boolean, default true), order (number), keys: [{ t (number ≥ 0, required), value, ease (enum linear|step|easeIn|easeOut|easeInOut), actions: [{ address, value }] }] }`
     - `timeline.*.live`: `readOnly: true`, `{ position, startedAt, paused, speed, loop, duration, chase }`
   - commands `playPause`, `stop`, `restart`, with the same input schema as media's commands
   - `titleKey`s for everything
2. Create `ext/timeline/backend.js` (the transport only; TL-2 adds the tracks):
   - Bring timelines up and down with `ctx.channels`. Keep the live record per channel; a new one is
     `{ position: 0, startedAt: 0, paused: true, speed, loop, duration, chase: '' }`.
   - Parameter handlers (skip `initial`), with `t = bus.now()` and `cur = playheadPosition(live, t)`:
     - `play` true: `{ position: cur, startedAt: t, paused: false }`.
     - `play` false: `{ position: cur, startedAt: 0, paused: true }`.
     - `position` p: `{ position: clamp(p), startedAt: paused ? 0 : t }`.
     - `speed`: commit `position: cur`, `startedAt: paused ? 0 : t`, and the new speed.
     - A channel record change updates `loop` and `duration` (commit the position first).
   - Write the live record with `params.set('timeline.<id>.live', …)`.
   - End of play: a `createTicker` at `config.fps`. For each playing timeline with `!loop` whose
     `playheadPosition ≥ duration`, commit `{ position: duration, paused: true, startedAt: 0 }` and call
     `params.set('timeline.<id>.play', false)`.
   - Commands:
     - `playPause` toggles the `play` parameter
     - `stop` sets `play` false and `position` 0
     - `restart` sets `position` 0 and `play` true
3. Locales en/sk: name, `commands.*`, and every `titleKey`.
4. Test `ext/timeline/test/timeline-workflow.test.mjs`:
   - Create `channel.timeline.t1` with a duration of 2.
   - Play: the live record has `paused: false` and `startedAt > 0`.
   - After 300 ms, pause: the position is about 0.3 (±0.1).
   - Stop: the position is 0.
   - With loop off, play runs to the end and `timeline.t1.play` becomes false.
5. Docs: `ext/timeline/README.md` (the key layout and transport), a "Timeline" section in `README.md`, and
   `timeline` in the `AGENTS.md` repo-map ext list.

**Done when:** the test and `npm test` pass.

---

## TASK TL-2: Timeline engine: tracks and chase

**Goal:** tracks write values to any address as the playhead moves. A timeline can chase a media channel.
**Depends on:** TL-1, FND-2.
**Read first:** `ext/timeline/backend.js`, `public/motion.js`, `public/actions.js`, `public/media-channel.js`
(`mediaElapsed`).

**Steps**
1. Load the tracks with `params.on('timeline.*.track.*')`. Keep each track's keys sorted by `t` (a sorted
   copy). Delete a track's state when its key is deleted.
2. On every ticker tick, for each timeline that is playing or chasing:
   - Compute `pos`, and a `jump` flag: `Math.abs(pos - expected) > 0.25`, where
     `expected = prevPos + dt * speed`.
   - **number / color tracks:** `v = valueAt(keys, pos)`. Write `kv.set(address, v)` only when `v` differs
     from the last written value (by more than 1e-4 for numbers).
   - **step tracks:** the active key is the last one with `t ≤ pos`. When its index changes, or on a jump,
     write `kv.put(address, key.value)`; this is a take.
   - **actions tracks:** if not a jump, run `runActions(key.actions, { bus, kv, onError })` for every key with
     `prevPos < t ≤ pos`. On a loop wrap (`pos < prevPos` while looping), use `(prevPos, duration]` and then
     `[0, pos]`. On a jump, fire nothing. `onError` sends
     `events.error('error', msg, { address: action.address, data: { timeline, track } })`.
   - Store `prevPos`.
   - When a timeline is paused, do no writes. When the position parameter changes, apply the step tracks once
     for the new position.
3. **Chase:**
   - When `channel.timeline.<id>.chase` is a non-empty key, watch it with `kv.watch`. On each change, re-anchor
     the live record:
     `{ position: mediaElapsed(chased, t), startedAt: chased.paused || chased.blank ? 0 : t, paused: !!(chased.paused || chased.blank), speed: chased.speed ?? 1 }`.
   - While chasing, the `play`, `position` and `speed` parameters are ignored; log one warning when they are
     written.
4. Tests: extend `ext/timeline/test/timeline-workflow.test.mjs`:
   - A number track from 0 to 1 over 1 s increases and ends at exactly 1.
   - A step track writes its value once per key.
   - An actions track with `$bus.test.hit` publishes once per pass.
   - A position seek past an action key does not publish.
   - Chase follows a written `media`-shaped live record.
5. Docs: the track semantics in `ext/timeline/README.md` and `README.md`.

**Done when:** the tests pass.

---

## TASK TL-3: Timeline panel: view and transport

**Goal:** see the tracks and keys, run the transport and seek.
**Depends on:** TL-2.
**Read first:**
- `ext/media/panels/media.js` (channel picker, add/rename/remove channel in the header, transport buttons)
- `ext/media/timeline.js` (the rail drawing model)
- `public/ui-kit.js` `channelPicker`
- `public/motion.js`

**Steps**
1. Create `ext/timeline/panels/timeline.js` with `export const icon = 'frame'`.
   - **Header:**
     - the channel picker for `timeline`, with add/rename/remove as in the media panel (the channel id lives in
       `ctx.state`)
     - transport: play/pause (`$command.timeline.playPause` via `ctx.commands.run('timeline.playPause', { channel })`), stop, restart
     - a position readout `m:ss.ff`
     - a loop toggle, writing the channel record with `expect`
     - a duration number input
   - **Body:**
     - A ruler with second ticks.
     - One row per track, ordered by `order` then address. A left label column uses `--field-label` width,
       showing the address and a kind icon (number `sliders`, color `circle`, step `square`, actions
       `actions`). The lane on the right has the keys as small squares at `left = t / duration`.
     - A playhead line, positioned on each `requestAnimationFrame` from
       `playheadPosition(live, ctx.bus.now())`. Stop the rAF loop while `ctx.suspended`, using
       `ctx.onSuspend`. The playhead is red while playing.
   - **Seek:** pointer down or drag on the ruler writes `ctx.kv.write('timeline.<id>.position', s, { latest: true })`
     while dragging, then a final `ctx.kv.write` (put) on release.
2. Locales en/sk: `panels.timeline` and the `timeline.*` strings.
3. Test (CDP): seed a timeline with one track and two keys. The two key elements render, clicking play changes
   `timeline.<id>.live.paused` to false, and clicking the ruler writes a position.

**Done when:** the test passes with zero console errors.

---

## TASK TL-4: Timeline panel: editing tracks and keys

**Goal:** build timelines in the UI.
**Depends on:** TL-3.
**Read first:** `ext/timeline/panels/timeline.js`, `ext/rundown/panels/cue.js:205-230` (address autocomplete
options from `schemaList()`), `public/ui-kit.js` `autocomplete`, `public/schema-form.js`, `public/schemas.js`.

**Steps**
1. **Add track:** a header button (icon `plus`) opens an address input with `autocomplete`, built from the
   same options as `cue.js` (declared, non-read-only parameters).
   - The kind defaults from the address schema: number → `number`; string with `format: color` → `color`;
     anything else → `step`.
   - A kind select lets the user change it.
   - It writes `timeline.<id>.track.<random 6-char id>` =
     `{ address, kind, enabled: true, order: <max+1>, keys: [] }`.
2. **Track row menu** (`ctx.ui` menu, or the existing row menu pattern in `rundown.js`):
   - record key at playhead: the value comes from `ctx.kv.get(address)`; actions tracks use `actions: []`
   - enable/disable
   - delete (`hold`)
3. **Keys:**
   - Click selects (blue).
   - Drag moves the key horizontally. The new `t` is snapped to 1/fps and written with `expect` on drop.
   - Delete or Backspace removes the selected key.
   - ←/→ move the selected key by 1/fps, Shift by 1 s.
   - Double-click opens a popover with the value field (the schema-form field of the address's schema; actions
     tracks get a JSON textarea of `[{address, value}]`) and an ease select.
4. Use a revision check (`expect`) on every write. On a conflict, toast and reload the record.
5. Locales en/sk for every new string.
6. Test (CDP):
   - Add a track for `dmx.main.ch.1`.
   - Record a key at 0 and at 1 s with different values.
   - Play: the DMX parameter changes in KV.

**Done when:** the tests pass with zero console errors.

---

## TASK TL-5: Timeline: import a recorder take and the rundown cue item

**Goal:** turn a recorded take into tracks, and start a timeline from a cue.
**Depends on:** TL-4.
**Read first:**
- `ext/recorder/backend.js:280-301` (the saved take format: `{ format: 'studio-recorder-take', version: 1, duration, events: [{ at, key, value, op, initial }] }`)
- `public/files.js` (listing a `/files/<ns>/` folder)
- `ext/media/manifest.json` `contributes`

**Steps**
1. Add a command `importTake` with input `{ channel: string, file: string }`, where `file` is a
   `/files/recorder/recordings/<name>.json` path. In the backend:
   - Fetch `${env.STUDIO_HTTP_URL}${file}` and check `format` and `version`.
   - Group the `put` events by key, skipping `timeline.` keys and deletions.
   - Numeric values become a `number` track with linear keys, simplified with 1-D Ramer–Douglas–Peucker
     (epsilon = 0.002 × (max − min), with a minimum of 1e-6).
   - Colour strings become a `color` track.
   - Anything else becomes a `step` track.
   - `t = at / 1000`.
   - Set the channel's `duration` to at least `take.duration / 1000`.
   - Write one track record per key and reply `{ tracks: n }`.
2. Panel: a header menu "Import take" (icon `download`) lists the files in `/files/recorder/recordings/` through
   the files client and runs `ctx.commands.run('timeline.importTake', { channel, file })`.
3. In the manifest, add
   `"contributes": { "rundown.cue": { "play": { "icon": "play", "actions": [ { "address": "timeline.{channel}.position", "value": 0 }, { "address": "timeline.{channel}.play", "value": true } ] } } }`
   and the locale `contributes.rundown.cue.play` (en/sk).
4. Test: save a small take JSON into the scratch root's `files/recorder/recordings/` and import it: the number
   track is simplified (fewer keys than events) and the step track's values match.
5. Docs: `ext/timeline/README.md` and `README.md`. The `ext/recorder/README.md` "Next step" now points to it.

**Done when:** the tests pass.

---

## TASK RD-1: Rundown pre-wait

**Goal:** a cue can wait before its actions run.
**Depends on:** FND-2.
**Read first:**
- `ext/rundown/backend.js` (whole file)
- `ext/rundown/manifest.json` (`$defs.cue`, `rundown.live`)
- `ext/rundown/panels/rundown.js` (the follow countdown sweep)
- `ext/rundown/panels/cue.js` (where `postWait` is edited)
- `ext/rundown/test/rundown-workflow.test.mjs`

**Steps**
1. Schema: add `$defs.cue.preWait` (integer ≥ 0, milliseconds, default 0). Add `preAt` and `preDuration`
   (numbers, 0 when none) to the `rundown.live` schema, the presenter `idle` record, and every
   `p.update({...})` that resets follow fields.
2. Engine:
   - Add `let pending = null` (`{ listId, item, index }`).
   - Replace each `await fire(list, item); land(listId, item, index)` in `goOnce`, `takeCue` and `chainStep`
     with `await startCue(list, item, index)`:
     - If `preWait > 0`: call `cancelChain()`, then
       `p.update({ list: listId, cue: item.id, index, preAt: now + pre, preDuration: pre, followAt: 0, followDuration: 0 })`.
       Set `pending` and `chain = setTimeout(() => { chain = null; const job = pending; pending = null; serialized(() => fireAndLand(job)) }, pre)`.
     - Otherwise call `fireAndLand`.
     - `fireAndLand` = `await fire(...)` followed by `land(...)`. `land` also sets `preAt: 0, preDuration: 0`.
   - **GO during a pre-wait** (`pending` is set): cancel the timer and fire the pending cue **now** with
     `fireAndLand(pending)`. Do not advance further.
   - `back`, `reset` and a take of another cue cancel the pending cue **without** firing it (clear `pending`
     inside `cancelChain`).
3. Panels:
   - `cue.js`: a "Pre-wait" field (ms) next to post-wait.
   - `rundown.js`: rows with `preWait > 0` show `clock` plus the seconds. During a pre-wait, the cue row shows
     the same countdown sweep driven by `preAt`/`preDuration` (reuse the follow sweep code).
4. Locales en/sk.
5. Tests in `rundown-workflow.test.mjs`:
   - pre-wait delays the action write by at least `preWait`
   - GO during a pre-wait fires at once
   - reset during a pre-wait means the action is never written
6. Docs: the `README.md` Rundown table and bullets.

**Done when:** the tests and `npm test` pass.

---

## TASK RD-2: fire a cue of any list (`command.rundown.fire`)

**Goal:** a cue, a button or a graph can fire a cue from another list without moving the show's playhead.
**Depends on:** RD-1.
**Read first:** `ext/rundown/backend.js`, `ext/rundown/manifest.json` (`commands`, `contributes`).

**Steps**
1. In the manifest, add `commands.fire` with input
   `{ "type": "object", "properties": { "list": { "type": "string" }, "cue": { "type": "string" } }, "required": ["list", "cue"] }`.
2. Backend `fire` command:
   - If `list` is the active list, run `serialized(() => takeCue(cue))`.
   - Otherwise read the list; an unknown list or cue throws an error with code 404. Then `await fire(listRec, item)`
     **outside** the serialized queue, with no playhead or chain change.
   - Re-entry guard: keep a `Set` of `list/cue` currently firing. A fire of an id already in it throws
     `cue "<id>" is already firing` (code 409).
3. Cue item: in the manifest, add
   `contributes.rundown.cue.fire = { "icon": "play", "address": "$command.rundown.fire", "value": { "list": "", "cue": "" } }`,
   plus locales (en/sk) `commands.fire` and `contributes.rundown.cue.fire`.
4. Tests:
   - Firing another list's cue writes its action and leaves `rundown.live` unchanged.
   - Firing the active list's cue moves the playhead.
   - A cue that fires itself gets 409 the second time.
5. Docs: README Rundown.

**Done when:** the tests pass.

---

## TASK RD-3: group cues (engine and schema)

**Goal:** one rundown row can fire several children at once, each after its own pre-wait offset.
**Depends on:** RD-2.
**Read first:** `ext/rundown/backend.js`, `ext/rundown/manifest.json` `$defs`.

**Steps**
1. Schema: add `$defs.child` = `{ id (required), title, enabled (default true), preWait (integer ≥ 0, default 0), actions }`
   and `$defs.cue.children` (an array of `child`, optional). Children cannot have children.
2. Engine `fire(list, item)`:
   1. Run `item.actions` first (awaited, as now).
   2. Then, for each child with `enabled !== false`:
      - `preWait` 0: start the child with `runActions(child.actions, …)`. All of these run concurrently, and
        `fire` awaits `Promise.all` of them.
      - `preWait` > 0: schedule the child with `setTimeout`, **not** awaited. Store the timer in a `groupTimers`
        Set.
   - `reset` and `back` clear `groupTimers`. GO and take do **not**: running groups keep going.
   - `onError` reports with `data: { list, cue, child }`.
3. GO, seek and the playhead still treat a group as one item, because `items` stays flat.
4. Tests:
   - A group with children at 0 and 300 ms writes both, the second after at least 300 ms.
   - Reset at 100 ms cancels the second.
   - A disabled child never runs.
5. Docs: README Rundown (record shape and semantics).

**Done when:** the tests pass.

---

## TASK RD-4: group cues in the Rundown and Cue panels

**Goal:** see and edit group children.
**Depends on:** RD-3.
**Read first:**
- `ext/rundown/panels/rundown.js` (row rendering, the selection shared with the Cue panel, quick-edit menu)
- `ext/rundown/panels/cue.js` (the action editor of a cue)
- `ext/rundown/common.js` (the selection store and `mutate`)

**Steps**
1. Selection: extend the shared selection with an optional `child` id. Selecting a cue clears `child`.
2. Rundown rows:
   - A cue with `children` shows an expand caret; the expanded state is in `ctx.state`.
   - Children render as indented sub-rows with the same row grammar: number `<n>.<m>`, title or derived name,
     and pre-wait.
   - Clicking a child selects it.
   - Children are not GO targets.
   - Add "Make group" and "Add child" to the ⋯ quick-edit menu.
3. Cue panel:
   - When a child is selected, edit that child's title, enabled, pre-wait and actions with the same editors as
     a cue.
   - When a group cue is selected, show a "Children" section listing them, with:
     - add (`plus`)
     - remove (`trash`, hold)
     - reorder with Alt+↑/↓, announced like existing list reorders
4. Every write goes through `mutate` in `common.js`. Add `expect` revision checks to `mutate` while you are there,
   and toast on a conflict.
5. Locales en/sk.
6. Test (CDP, `ext/rundown/test/rundown-panels.test.mjs`): make a group, add 2 children, and check the KV record shape and
   that GO fires both children's actions.

**Done when:** the tests pass with zero console errors.

---

## TASK RD-5: sections and over/under timing

**Goal:** a service is divided into sections with planned durations, and the operator sees how far ahead or
behind the show is.
**Depends on:** RD-4.
**Read first:** `ext/rundown/backend.js` (`land`, `resetOnce`), `ext/rundown/manifest.json`, `ext/rundown/panels/rundown.js`.

**Steps**
1. Schema:
   - `$defs.cue.section` (boolean): the cue is a header row. It has no actions, is never fired, and GO, seek and
     chains skip it the way they skip disabled cues.
   - `$defs.cue.planned` (integer ≥ 0, ms): the expected time from this cue to the next.
   - A new read-only property `rundown.timing`:
     `{ list: string, startedAt: number, fired: { <cueId>: number } }`.
2. Engine:
   - In `land()`: if `timing.list !== listId` or `timing.startedAt === 0`, set `startedAt = now` and
     `fired = {}`. Then set `fired[item.id] = now` and write the record with `params.set`.
   - `reset` writes `{ list, startedAt: 0, fired: {} }`.
3. Rundown panel header readout (mono; the warn colour when over by 60 s or more, never red):
   ```
   plannedBefore(c) = Σ planned of non-section cues before c in list order
   overUnder = (fired[live] − startedAt) − plannedBefore(live) + max(0, (now − fired[live]) − (planned(live) ?? 0))
   ```
   Show it as `+m:ss` or `−m:ss`. Hide it when `startedAt` is 0.
4. Section rows:
   - A section row is a header: the title in the row grammar, without a number.
   - On the right it shows the planned total of its cues up to the next section, and, once its first cue has
     fired, the actual elapsed time.
   - Cue panel: a "Section" toggle (hides the actions editor) and a "Planned" duration field (m:ss input stored
     as ms).
5. Locales en/sk.
6. Tests:
   - GO skips a section row.
   - `rundown.timing` records the fire times.
   - Reset clears them.
   - Unit-test the `overUnder` function: put it in `ext/rundown/common.js` and import it in the test.
7. Docs: README Rundown.

**Done when:** the tests pass.

---

## TASK G-1: refactor the Logic engine into a module (no behaviour change)

**Goal:** the sandbox, the shared watches and the loop protection become reusable by the node graph.
**Depends on:** VAR-1 (same files).
**Read first:**
- `ext/logic/backend.js` in full:
  - sandbox: `:59-70`, `:171-175`, `:375-381`
  - watches: `:104-131`, `:183-200`, `:254-302`
  - loop guard: `:320-355`
- `ext/logic/test/logic.test.mjs`

**Steps**
1. Create `ext/logic/engine.js` exporting:
   - `createSandbox({ timeoutMs })` → `{ compile(code, paramNames) → handle, run(handle, args) → result }`.
     This is the current vm context, the compile and the timed run, moved here unchanged.
   - `createWatchRegistry({ kv, bus })` → `{ key(address, listener) → off, bus(subject, listener) → off }`.
     This is the current shared entries `{ listeners, value, has, off }`, released when the last listener
     leaves. A listener receives `(value, { initial })`.
   - `createLoopGuard({ maxPerSecond = 100, echoMs = 250 })` → `{ allow(automatic, now), tripped, reset(), recordWrite(kind, address, value, now), isEcho(kind, address, value, now) }`.
2. Make `backend.js` use them. Keep every behaviour, message and status field identical.
3. `ext/logic/test/logic.test.mjs` must pass **unchanged**.

**Don't:** rename record fields, or change `logic.status`.
**Done when:** `npm test` passes and the diff of `backend.js` is only moved or replaced code.

---

## TASK G-2: node graph engine (records, validation, sources and sinks)

**Goal:** Logic runs `logic.graph.<id>` records: nodes wired by edges. Values flow in memory, and only sink
nodes write.
**Depends on:** G-1, FND-2.
**Read first:** `ext/logic/backend.js`, `ext/logic/engine.js`, `ext/logic/manifest.json`, `public/actions.js`,
`ext/logic/README.md`.

**Steps**
1. Manifest property `logic.graph.*`:
   `{ name: string, enabled: boolean (default true), nodes: [{ id (string, required), type (string, required), params (object), x (number), y (number) }], edges: [{ from: { node, port }, to: { node, port } }] }`.
   Config `maxGraphNodes: 200`.
2. Create `ext/logic/nodes/catalog.js`. It is **pure data**, imported by both the backend and the panels:
   `export const NODE_TYPES = { '<type>': { category: 'source'|'operator'|'sink', icon, inputs: [{ port }], outputs: [{ port }], params: <JSON Schema object> } }`.
   G-2 adds these types:
   - `kv.in`: params `{ address }`, output `value`
   - `bus.in`: `{ subject }`, output `value`
   - `event.in`: `{ pattern }` (default `event.*.error`), output `event`
   - `value.const`: `{ value }`, output `value`
   - `kv.set`: `{ address }`, input `value`
   - `kv.put`: `{ address }`, input `value`
   - `bus.out`: `{ subject }`, input `value`
   - `actions`: `{ actions: [{ address, value }] }`, input `trigger`
3. Create `ext/logic/nodes/validate.js` (pure; the panels use it too) exporting:
   - `findCycle(nodes, edges)`: an array of node ids forming a cycle, or null
   - `validateGraph(rec, types)`: a list of `{ node?, message }` covering unknown types, missing or
     invalid ports, an input with more than one edge, cycles, and more than `maxGraphNodes` nodes
4. Create `ext/logic/nodes/run.js` (backend only):
   `export const IMPL = { '<type>': (params, api) => ({ start?(), stop?(), input?(port, value, cause) }) }`.
   - The `api` is: `emit(port, value, cause)`, `now()`, `watchKey(address, fn(value, initial))`,
     `watchBus(subject, fn(value))`, `kvSet`, `kvPut`, `busPublish`, `runActions(actions)`,
     `setTimer(ms, fn) → cancel`, `every(ms, fn) → cancel`, `log`, `error(err)`. Watches and timers are
     released automatically on `stop`.
   - `cause` is `'initial'` or `'live'`.
   - Sources:
     - `kv.in` emits the replayed value with `'initial'` and later changes with `'live'`.
     - `value.const` emits `'initial'` on start.
   - Sinks act **only** on `'live'`:
     - `actions` runs when the value is truthy.
5. Create `ext/logic/graph.js` with `createGraph(id, rec, deps)`. It validates (on failure: an error status
   plus `event.logic.error` with code `invalid` or `cycle`, and the graph does not run), instantiates the nodes
   and wires `emit` → the target `input` synchronously (depth-first push), and tracks probes
   `{ <nodeId>: { out: { <port>: lastValue }, error } }`.
   - Rate guard: more than 200 sink writes per second trips the graph. It reports code `loop`, stops the
     sinks, and resets when the record changes.
6. `backend.js`: `params.on('logic.graph.*')` rebuilds a graph when the JSON of its record changes, and stops it
   on delete or `enabled: false`. `logic.status` adds
   `graphs: { <id>: { running, error, tripped, nodes: probes } }`.
7. Tests in `ext/logic/test/logic-graph.test.mjs`:
   - `kv.in` → `kv.set` copies a live change and does not copy the initial replay.
   - A cycle is rejected with an event.
   - `actions` fires a `$bus` publish.
   - The probes show the last value.
   - The rate trip happens.
8. Docs: a "Graphs" section in `ext/logic/README.md`, the README Logic section, and the new files in the
   `AGENTS.md` repo map.

**Done when:** the tests and `npm test` pass.

---

## TASK G-3: the operator node library

**Goal:** the processing nodes that make graphs useful.
**Depends on:** G-2.
**Read first:** `ext/logic/nodes/catalog.js`, `ext/logic/nodes/run.js`, `ext/logic/engine.js` (the sandbox for
`math.expr`), `public/motion.js`.

**Steps:** add a catalog entry and an implementation for each node below. Every value is emitted with the
`cause` of the input that caused it. Timer-driven outputs (lfo, slew, envelope, delay, schedule) are `'live'`.

| Type | Params | In → Out | Semantics |
| --- | --- | --- | --- |
| `math.scale` | inMin, inMax, outMin, outMax, clamp | value → value | linear map |
| `math.clamp` | min, max | value → value | clamp |
| `math.expr` | code (body using `a,b,c`) | a,b,c → value | compiled once with the sandbox; it reruns on any input with the latest a/b/c |
| `logic.compare` | op (`eq ne gt gte lt lte`), value | value → result | boolean |
| `logic.and` / `logic.or` | | a,b → result | boolean of the latest values |
| `logic.not` | | value → result | |
| `logic.toggle` | | trigger → state | flips on each truthy live input |
| `logic.latch` | | set,reset → state | |
| `logic.gate` | | value,open → value | passes `value` while `open` is truthy |
| `logic.counter` | step (1), min, max, wrap | inc,dec,reset → count | |
| `time.debounce` | ms | value → value | emits after `ms` of quiet |
| `time.throttle` | ms | value → value | at most once per `ms`; the trailing value is emitted |
| `time.delay` | ms | value → value | |
| `time.lfo` | shape (`sine square saw triangle`), hz, min, max, fps (30) | (none) → value | uses `api.every`, phase from `api.now()` |
| `time.slew` | perSecond | value → value | moves towards the target at ≤ perSecond, at 30 fps |
| `time.envelope` | attack, hold, release (ms), peak (1) | trigger → value | |
| `time.schedule` | time (`HH:MM`), days (array 0–6) | (none) → trigger | emits `true` once at that hub-clock local time |
| `data.pick` | path (`a.b.0`) | value → value | |
| `data.combine` | keys (`["a","b"]`) | a,b,c,d → value | object of the latest values |
| `data.select` | | index,a,b,c,d → value | |
| `text.format` | template (`{a} – {b}`) | a,b,c → text | |

Write unit tests for every node in `ext/logic/test/logic-nodes.test.mjs`. Call the implementations directly with a fake
`api` and a fake clock. Add the titles `nodes.<type>` and `ports.<port>` in en/sk. Docs: a node list table in
`ext/logic/README.md`.

**Done when:** the tests pass.

---

## TASK G-4: node types contributed by extensions (`logic.node`)

**Goal:** an extension adds graph nodes declaratively. They are sinks that write its own parameters.
**Depends on:** G-3, FND-4.
**Read first:** `sdk/node/manifests.js` (`ctx.manifests`), `ext/logic/graph.js`, `ext/logic/nodes/*`,
`ext/dmx/manifest.json`, README "Writing an extension" (contribution points).

**Steps**
1. The contribution shape is
   `"contributes": { "logic.node": { "<id>": { "icon"?, "inputs": [{ "port" }], "params": <JSON Schema object>, "actions": [{ "address", "value" }], "take"?: false } } }`.
   - The type id is `<extId>.<id>`.
   - Placeholders:
     - In an address, `{param.<name>}` is replaced by the param value.
     - A value string that is exactly `{in.<port>}` becomes the raw latest input value.
     - Other strings substitute `{in.<port>}` and `{param.<name>}` as text.
   - On any `'live'` input, resolve the actions. Parameter actions use `kv.set` (or `kv.put` when
     `take: true`). `$command`/`$bus` actions go through `runActions`.
2. Logic backend:
   - Read `ctx.manifests.contributions('logic.node')` after `ready` and on `onChange`.
   - Merge them into the type table that `validateGraph` and the graph builder use.
   - Rebuild the graphs that use a contributed type when it changes. A graph that uses a missing contributed
     type gets an error status.
3. Example in `ext/dmx/manifest.json`:
   `"rgb": { "icon": "faders", "inputs": [{ "port": "r" }, { "port": "g" }, { "port": "b" }], "params": { "type": "object", "properties": { "universe": { "type": "string", "default": "main" }, "r": { "type": "integer", "minimum": 1 }, "g": { "type": "integer", "minimum": 1 }, "b": { "type": "integer", "minimum": 1 } }, "required": ["r","g","b"] }, "actions": [ { "address": "dmx.{param.universe}.ch.{param.r}", "value": "{in.r}" }, { "address": "dmx.{param.universe}.ch.{param.g}", "value": "{in.g}" }, { "address": "dmx.{param.universe}.ch.{param.b}", "value": "{in.b}" } ] }`,
   with `contributes.logic.node.rgb` in the dmx locales (en/sk).
4. Test: build a graph of three `kv.in` nodes (addresses `test.r`, `test.g`, `test.b`: plain keys no extension owns) wired to
   one `dmx.rgb` node (params `r: 1, g: 2, b: 3`). Writing the three input keys changes `dmx.main.ch.1`, `.2`
   and `.3` to the same values.
5. Docs: README "Writing an extension" (the `logic.node` point), and the AGENTS "Contribution points" sentence.

**Done when:** the tests pass.

---

## TASK G-5: Graph panel: view, select, move

**Goal:** see a graph live: nodes, wires and probe values.
**Depends on:** G-4.
**Read first:**
- `ext/logic/panels/rules.js` and `function.js` (the `logic.status` polling and the shared `selection` store
  in `ext/logic/common.js`)
- `ext/logic/nodes/catalog.js`
- `public/extensions.js` `contributions`

**Steps**
1. In `ext/logic/common.js`, add `graphSelection = createStore({ graphId: null, nodeId: null })`. Per-page
   sharing is allowed here, the same way as `selection`.
2. Create `ext/logic/panels/graph.js` with `export const icon = 'pulse'`.
   - **Header:** a graph select (all `logic.graph.*`), New (`plus`, with a name input), Rename, Delete
     (`trash`, `hold`) and an enable toggle.
   - **SVG canvas:**
     - Each node is a rect with its title (`ctx.t('nodes.<type>')`, or for a contributed node its own catalog
       title) and an icon. Input ports are circles on the left and output ports circles on the right, each
       labelled.
     - Edges are cubic Béziers.
     - Each output port shows its probe value (short text, at most 24 characters), from `logic.status` polled
       once a second while not suspended.
     - A node in error gets the `warning` icon. The selected node has a blue outline.
     - Pan by dragging the background, zoom with the wheel. The view `{ x, y, k }` is stored in `ctx.state`
       per graph.
     - Dragging a node moves it locally. On release, write the record with the new `x`/`y` using `expect`.
   - Clicking a node sets `graphSelection.nodeId`.
3. Locales en/sk: `panels.graph` ("Graph" / "Graf") and the `graph.*` strings.
4. Test (CDP): seed a graph with 2 nodes and 1 edge. 2 node groups and 1 path render, and dragging a node
   changes its `x` in KV.

**Done when:** the test passes with zero console errors.

---

## TASK G-6: Graph editing and the Node inspector panel

**Goal:** build graphs in the UI.
**Depends on:** G-5.
**Read first:** `ext/logic/panels/graph.js`, `ext/logic/nodes/validate.js`, `public/schema-form.js`
(`recordForm`), `ext/logic/panels/function.js` (a panel that follows the selection).

**Steps**
1. Graph panel editing:
   - **Add node:** a header menu (`addMenu`) grouped by category. It lists the built-in catalog plus
     `contributions('logic.node')`, and places the new node at the canvas centre with the param defaults.
   - **Wiring:**
     - Drag from an output port to an input port, with a preview path.
     - On drop, reject the wire (toast) if `findCycle` finds a cycle.
     - A new wire to an input replaces the input's old edge.
     - Click a wire to select it.
   - **Delete:** the Delete key removes the selected node (with its edges) or the selected wire. A header button
     does the same (icon `trash`, `hold`).
   - Arrow keys nudge the selected node by 10 units.
   - Every write uses `expect`.
2. Create `ext/logic/panels/node.js` with `export const icon = 'settings'`. It follows `graphSelection` and
   shows:
   - the node title and type
   - `recordForm(paramsSchema, node.params)`, which writes the graph record with `expect`. Schema titles
     resolve in the contributor's catalog for contributed nodes.
   - a read-only list of the input and output ports with their live probe values
   - the validation messages for this node
3. Locales en/sk.
4. Test (CDP):
   - Add `kv.in` and `kv.set`, set their addresses in the Node panel, and wire them.
   - Writing the input key changes the output key.
   - An attempt to make a cycle is refused.

**Done when:** the tests pass with zero console errors.

---

## TASK PRE-1: Preset extension backend (capture and recall with fades)

**Goal:** capture the current values under chosen patterns as a named preset, and recall it instantly or with
a fade.
**Depends on:** FND-3, FND-4, FND-2.
**Read first:**
- `public/motion.js`
- `sdk/node/manifests.js` (`isReadOnly`)
- `public/kv.js` (`keys(pattern)`, `fetch(key)`)
- `ext/media/manifest.json` (a manifest with commands and `contributes`)
- `ext/media/test/media-workflow.test.mjs`

**Steps**
1. Create `ext/preset/manifest.json`:
   - id `preset`, `"backend": "backend.js"`, `config { "fps": 40 }`
   - property `preset.*`:
     `{ name: string, patterns: string[] (NATS patterns), values: object (key → value), capturedAt: number }`
   - command `capture` with input `{ id?: string, name?: string, patterns?: string[] }`
   - command `recall` with input `{ id: string (required), fade?: integer ms ≥ 0, ease?: enum linear|easeIn|easeOut|easeInOut }`
   - `"contributes": { "rundown.cue": { "recall": { "icon": "star", "address": "$command.preset.recall", "value": { "id": "", "fade": 0 } } } }`
2. Create `ext/preset/backend.js`:
   - `capture`:
     - The id is `id`, or a slug of `name`.
     - The patterns are the argument's patterns, or the existing record's.
     - For each pattern, read `kv.keys(pattern)` and then `kv.fetch(key)`.
     - Skip keys that start with `preset.`, `ext.`, `presence.`, `studio.`, `layout.`, `keymap.` or `config.`,
       and keys where `ctx.manifests.isReadOnly(key)` is true.
     - Write the record and reply `{ id, count }`.
   - `recall`:
     - Read the record; a missing one is a 404.
     - With `fade` 0, `kv.put` every value.
     - With a fade:
       - Every key whose current value and target are both interpolable (number, colour, flat number
         object) gets a fade entry `{ from: current, to: target, start: now, ms, ease }`.
       - Other keys are `kv.put` immediately.
       - A `createTicker` writes `kv.set(key, interpolate(from, to, ease(e, (now-start)/ms)))`.
       - At the end, `kv.put(key, to)`, so owners apply the exact final value.
       - A new recall cancels running fades on the same keys.
     - Reply `{ count, faded }`.
3. Locales en/sk: the name, `commands.*`, `contributes.rundown.cue.recall` and the property titles.
4. Test `ext/preset/test/preset-workflow.test.mjs`:
   - Capture `dmx.main.ch.1` and `.2`, change them, then recall with fade 0: the values are restored.
   - Recall with fade 400: an intermediate value is observed, and the final value is exact.
   - Read-only `lyrics.live` is never captured.
5. Docs: `ext/preset/README.md`, a `README.md` "Presets" section, and the `AGENTS.md` repo-map ext list.

**Done when:** the tests and `npm test` pass.

---

## TASK PRE-2: the Presets panel

**Goal:** capture, recall and manage presets.
**Depends on:** PRE-1.
**Read first:** `ext/shell/panels/extensions.js` (table with row actions), `public/table.js`, `ext/preset/manifest.json`.

**Steps**
1. Create `ext/preset/panels/presets.js` with `export const icon = 'star'`.
   - Watch `preset.*`.
   - Table columns: name, the number of patterns, the number of values, and captured at.
   - The expanded row shows the values as pretty JSON and the patterns as an editable comma list, written with
     `expect`.
   - Row actions:
     - recall (icon `play`, using the header's fade)
     - re-capture (icon `record`, `hold`)
     - delete (`trash`, `hold`): deletes the key
   - Header:
     - a name input and a patterns input (the default patterns are kept in `ctx.state`)
     - Capture (`record`)
     - a fade (ms) number input (`ctx.state`)
     - a filter
2. Recall and capture go through `ctx.commands.run('preset.recall', { id, fade })` and
   `ctx.commands.run('preset.capture', …)`.
3. Locales en/sk: `panels.presets` ("Presets" / "Predvoľby").
4. Test (CDP): capture, change a value, recall, and assert the KV value.

**Done when:** the test passes with zero console errors.

---

## TASK DK-1: Deck extension: custom control panels (run mode)

**Goal:** a grid of user-defined widgets bound to any address. The extension has no backend.
**Depends on:** FND-2.
**Read first:**
- `public/ui-kit.js` (`<sc-fader>`, `<sc-toggle>`, `<sc-led>`, `Btn`)
- `public/actions.js`
- `public/schemas.js` (to read an address's numeric range)
- `public/panel-ctx.js:95-105` (`ctx.kv.write`)
- an existing ui-only extension's manifest, for example `ext/shell/manifest.json`

**Steps**
1. Create `ext/deck/manifest.json`: id `deck`, no backend. Property `deck.*`:
   `{ name, cols (1–16, default 4), rows (1–16, default 3), widgets: [$defs.widget] }`, where `$defs.widget` is:
   `{ id (required), kind (enum button|toggle|fader|readout|led, required), col, row (0-based ints), w, h (default 1), label, icon (an icons.js name), address, actions: [{address, value}], onValue (default true), offValue (default false), min, max, feedback: { address, op (enum eq|ne|gt|lt|truthy), value, state (enum live|next|selected|warn) } }`.
2. Create `ext/deck/panels/deck.js` with `export const icon = 'tiles'`.
   - A deck select in the header, stored in `ctx.state`.
   - A CSS grid with `cols` × `rows` and a 1px gap. Each widget is placed with grid-column/row spans.
   - Widgets:
     - **button:** a real `<button>` that runs `runActions(actions, { bus: ctx.bus, kv: ctx.kv, onError: (e) => ctx.toast(e.message, 'error') })`
     - **toggle:** shows `value === onValue`; a click writes `offValue` or `onValue` with `ctx.kv.write`
     - **fader:** `<sc-fader>` with the range from `min`/`max`, or else the address schema's
       `minimum`/`maximum`, or else 0–1. Input writes with `ctx.kv.write(address, v, { latest: true })`.
     - **readout:** the formatted value of `address`
     - **led:** `<sc-led>` driven by the feedback only
   - Feedback: watch each unique feedback address. When the condition is true, add the state class:
     live → red, next → green, selected → blue, warn → the warn token.
   - Every widget is focusable and works with Enter/Space; faders work with the arrow keys.
3. Locales en/sk: name, `panels.deck` ("Deck" / "Panel"), and the strings.
4. Test (CDP): seed a deck with a button (`$bus.test.hit`), a toggle and a fader bound to `dmx.main.ch.1`.
   - Clicking the button publishes.
   - The toggle writes.
   - Pressing ArrowUp on the fader changes KV.
   - The feedback class appears when the condition holds.
5. Docs: `ext/deck/README.md`, a `README.md` "Deck" section, and the `AGENTS.md` repo-map ext list.

**Done when:** the test passes with zero console errors.

---

## TASK DK-2: Deck edit mode

**Goal:** build decks in the UI.
**Depends on:** DK-1.
**Read first:** `ext/deck/panels/deck.js`, `public/schema-form.js` (`recordForm`), `ext/deck/manifest.json`.

**Steps**
1. Add a header toggle "Edit" (icon `edit`), stored in `ctx.state`. Add deck management to the header:
   New (`plus` with a name), Rename, Delete (`trash`, `hold`), and cols/rows number inputs while editing.
2. In edit mode, widgets do not act:
   - Clicking an empty cell opens a kind menu and adds a widget there.
   - Clicking a widget selects it (blue outline).
   - Dragging moves the selected widget to a free cell; a handle resizes it.
   - Delete removes the selected widget.
3. An inspector below the grid shows `recordForm($defs.widget, widget)` for the selected widget, resolved from
   the manifest through `@studio/schemas`. Every change writes the deck record with `expect`; on a conflict,
   toast and reload.
4. Locales en/sk.
5. Test (CDP): enter edit mode, add a button, set its label and actions in the inspector, leave edit mode, click
   it, and check that it publishes.

**Done when:** the test passes with zero console errors.

---

## Verification of the task set itself (before handing it out)

- Every path named in a "Read first" list exists. I checked: `persist.go`, `control.go`, `ext.go`,
  `process.go`, `rundown/backend.js`, `logic/backend.js`, `recorder/backend.js`, `media-channel.js`, `kv.js`,
  `bus-client.js`, `panel-ctx.js` and the test models.
- After approval: split this file into `tasks/README.md` (COMMON + ORDER) and `tasks/<ID>.md` (one per TASK
  section) with a short node script. Check that there are 34 task files and that each one begins with its
  `## TASK` heading.
