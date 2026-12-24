# Benchmarks

Measured numbers for the bus and for Logic, so a change can be compared without rebuilding old versions. 100 % CPU is
one core.

Machine: Apple M5 Pro (15 cores, 48 GB), macOS 27.3, Node 26.15.1, measured 2026-12-24 as the median of three runs, with
a production hub and its video engine running beside them. Run to run, p50 varies by about ±0.2 ms and hub CPU by ±5
points.

## The benchmarks

- **Fan-out** (`node test/fanout.bench.mjs`): one or two publishers and 20 (or 10) subscriber clients, each a
  `BusClient` over the hub's WebSocket listener (the browsers' path), spread over worker processes. Paced loads
  first, then a flood (publishers flat out). Latency is publish → delivery on the machine clock. `BENCH_LINK=tcp`
  puts every client on TCP, the link of the Node backends.
- **Logic end to end** (`node ext/logic/test/logic.hub.bench.mjs`): a station changes a value, the Logic backend runs
  its rules and asks the owner of each target, the owner writes it and the station sees it: three passes through a real
  hub (the station's process also owns the keys). `floor` is one pass: a change seen by the station itself. `e2e` is one
  trigger at a time, `loaded` one every 12 ms. All are ms p50/p95; `cpu` is µs per trigger, read from `ps` (10 ms
  resolution): over a 2 s load that is about ±65 µs.
- **Logic engine** (`node ext/logic/test/logic.bench.mjs`): the engine alone (`createLogicEngine`) on an in-memory
  transport that delivers synchronously, triggered every 12 ms; latency is trigger → output written.

**To compare two versions, run them at the same time,** each on its own hub and triggered in turn. The processor's clock
follows whatever else the machine does, and the same version measured twice, a minute apart, can differ by half.

## Today

### Fan-out

| Scenario | Link | Delivered/s | Delivered | p50 | p99 | Hub CPU |
| --- | --- | --- | --- | --- | --- | --- |
| 3000 pub/s × 20 clients (60k/s) | WebSocket | 57 931 | 100 % | 0.86 ms | 2.39 ms | 8 % |
| | TCP | 57 931 | 100 % | 0.70 ms | 2.17 ms | 7 % |
| 10000 pub/s × 20 clients (200k/s) | WebSocket | 193 103 | 100 % | 1.36 ms | 3.39 ms | 14 % |
| | TCP | 193 133 | 100 % | 1.22 ms | 3.25 ms | 15 % |
| 20000 pub/s × 20 clients (400k/s) | WebSocket | 386 239 | 100 % | 1.09 ms | 3.45 ms | 34 % |
| | TCP | 386 160 | 100 % | 1.19 ms | 3.90 ms | 36 % |
| flood, 2 publishers × 10 clients | WebSocket | 2 785 776 | 4.7 % | 837 ms | 1135 ms | 273 % |
| | TCP | 2 865 304 | 4.8 % | 820 ms | 1103 ms | 270 % |

Flood: the publishers offered 6.0M msg/s (3.0M per client), far more than ten subscribers can take, so the router drops
most of it (drop congestion control).

### Logic end to end

| Scenario | floor p50/p95 | e2e p50/p95 | loaded p50/p95 | runs/s | cpu backend / hub µs |
| --- | --- | --- | --- | --- | --- |
| 1 rule · 1 dep · 1 output | 0.486/0.914 | 0.928/1.487 | 0.770/1.470 | 73.9 | 338 / 743 |
| 10 rules · shared dep | 0.332/0.718 | 1.109/2.104 | 0.956/1.856 | 740.1 | 268 / 1141 |
| 100 rules · shared dep | 0.399/0.806 | 2.493/4.224 | 2.365/3.841 | 7413.8 | 795 / 2550 |
| 1 rule · 16 deps | 0.422/0.778 | 0.803/1.276 | 0.900/1.463 | 73.8 | 405 / 878 |
| 1 rule · 1 dep · 8 outputs | 0.375/0.760 | 0.998/2.097 | 0.963/2.051 | 74.3 | 333 / 1067 |
| 100 rules · own dep each (burst) | 0.366/0.799 | 3.830/5.977 | 3.325/5.645 | 7458.1 | 1333 / 3933 |

### Logic engine alone

| Scenario | trigger → output p50/p95 ms |
| --- | --- |
| 1 rule · 1 dep · 1 output | 0.028/0.065 |
| 10 rules · shared dep | 0.038/0.075 |
| 50 rules · shared dep | 0.092/0.165 |
| 100 rules · shared dep | 0.115/0.283 |
| 1 rule · 16 deps | 0.025/0.067 |
| 1 rule · 1 dep · 8 outputs | 0.035/0.086 |

The engine settles 100 rules in about 0.1 ms, so end to end is the passes through the hub and its storage, not the rules.

### Against NATS

- **Fan-out:** the same deliveries, at about the same latency (p50 0.86, 1.36 and 1.09 ms against 0.87, 1.48 and 1.18) and
  for less hub CPU (8, 14 and 34 % against 10, 21 and 59 %).
- **Flood:** 71 % of the deliveries at 40 % of the CPU, and the subscribers fall 0.8 s behind instead of 2.3 s.
- **Logic:** 1 to 10 rules take 51 to 60 % of the time end to end, with one pass through the hub more, and the backend a
  quarter to a third of the CPU. 100 rules on one source take 2.5 instead of 2.9 ms; 100 with a source each take the same
  time for 45 % of the CPU.

## NATS baseline (frozen)

The hub before Zenoh: Go with embedded nats-server 2.15 (JetStream KV), commit `a274a25`, measured once on 2026-12-07
with the same benchmarks. There a rule wrote its targets itself instead of asking their owners: two passes through the
hub instead of three.

| Scenario | Delivered/s | Delivered | p50 | p99 | Hub CPU |
| --- | --- | --- | --- | --- | --- |
| 3000 pub/s × 20 clients (60k/s) | 57 951 | 100 % | 0.87 ms | 2.19 ms | 10 % |
| 10000 pub/s × 20 clients (200k/s) | 193 135 | 100 % | 1.48 ms | 3.59 ms | 21 % |
| 20000 pub/s × 20 clients (400k/s) | 386 176 | 100 % | 1.18 ms | 3.37 ms | 59 % |
| flood, 2 publishers × 10 clients | 3 901 821 | 23.7 % | 2252 ms | 4462 ms | 681 % |

Flood: the publishers offered 1.71M msg/s (about 850k msg/s per nats.js client); the hub saturated about seven
cores and the subscribers fell seconds behind, so only a quarter of the offered deliveries arrived within the
window.

| Scenario | floor p50/p95 | e2e p50/p95 | loaded p50/p95 | runs/s | cpu backend / hub µs |
| --- | --- | --- | --- | --- | --- |
| 1 rule · 1 dep · 1 output | 0.809/1.17 | 1.726/2.279 | 1.509/2.06 | 77.7 | 1090 / 833 |
| 10 rules · shared dep | 0.564/0.887 | 1.858/2.449 | 1.721/2.334 | 776.5 | 1154 / 1026 |
| 100 rules · shared dep | 0.324/0.706 | 2.874/4.014 | 2.189/3.455 | 7743.8 | 2645 / 3226 |
| 1 rule · 16 deps | 0.705/0.944 | 1.575/1.989 | 1.267/1.918 | 77.3 | 1226 / 710 |
| 1 rule · 1 dep · 8 outputs | 0.736/0.912 | 1.709/2.256 | 1.661/2.202 | 77.7 | 1026 / 962 |
| 100 rules · own dep each (burst) | 0.792/1.036 | 3.734/4.723 | 3.059/3.793 | 7718.4 | 2968 / 5806 |

## How it got here

Each row was measured when that step was made, so a small difference between two rows says nothing. Fan-out over the
browsers' connection, p50 and hub CPU (flood: deliveries per second):

| Step | 60k/s | 200k/s | 400k/s | flood |
| --- | --- | --- | --- | --- |
| Zenoh, first port (zenoh-ts, remote-api plugin; 12-07) | 1.02 ms, 18 % | 0.98 ms, 64 % | 0.89 ms, 154 % | 1.66M |
| Batched WebSocket writes in the hub (12-07) | 0.97 ms, 16 % | 0.89 ms, 29 % | 0.88 ms, 60 % | 2.66M |
| The native client in browsers (12-09) | 1.02 ms, 8 % | 1.22 ms, 13 % | 1.26 ms, 44 % | 3.18M |
| Today | 0.86 ms, 8 % | 1.36 ms, 14 % | 1.09 ms, 34 % | 2.79M |

Logic end to end, e2e p50/p95 in ms, and the backend's CPU for 100 rules on one source:

| Step | 1 rule | 10 rules · shared dep | 100 rules · shared dep | 100 rules · own dep each | CPU |
| --- | --- | --- | --- | --- | --- |
| Zenoh, first port (12-07) | 1.988/2.647 | 2.209/2.701 | 3.531/4.862 | 4.649/5.434 | 3397 µs |
| Writes stamped by the client (12-07) | 1.354/2.021 | 1.196/1.496 | 3.089/4.187 | 4.196/5.625 | 2968 µs |
| The backend on the native client (12-07) | 0.988/1.659 | 1.217/1.917 | 3.376/4.358 | 4.520/6.370 | 2000 µs |
| Rules run on the session itself (12-08) | 0.437/0.699 | 0.520/0.800 | 1.984/2.217 | 3.084/4.984 | 258 µs |
| One writer per key, so a rule asks each target's owner: a third pass (12-13, measured 12-24) | 1.196/1.863 | 1.365/3.008 | 4.382/6.029 | 6.015/8.557 | 1401 µs |
| Today | 0.928/1.487 | 1.109/2.104 | 2.493/4.224 | 3.830/5.977 | 795 µs |

What made the difference, and what did not:

- **One write per burst.** The WebSocket plugin of the first port flushed after every delivery, which was 36 % of the
  hub's busy time at 200k/s.
- **No round trip for a timestamp.** Clients stamp their writes from a hybrid logical clock on the hub's clock, never
  older than their last write or the newest revision they have seen (`public/kv.js`).
- **The native client** (`public/zenoh-native`) costs the hub about half of what zenoh-ts did, and a Node backend
  neither a WebSocket frame nor a write per message: what is queued in one event-loop turn goes out as one batch. A
  subscriber takes a burst of 100 to 200 messages as one batch too and decodes it in sequence, which is why its p50 at
  200k/s and 400k/s is no better than before.
- **Every message on its own** (Zenoh's express flag) is much worse: p50 3.3 ms at 85 % hub CPU at 200k/s.
- **No waiting for a fuller batch.** By default Zenoh holds a batch it finds in progress for up to 1 ms, which its timer
  makes 1 to 2 ms, and a burst met that wait at each pass through the hub. The hub sets the limit to 0
  (`core/src/router.rs`), which alone halved the time of 100 rules on one source. Batches still form while a write is
  under way, so the paced fan-out costs the same; only the flood pays, with 2.8M instead of 3.7M deliveries a second.
- **Less to do at a fader's rate.** Between two changes 12 ms apart the processor sleeps, and each step costs 4 to 50
  times what it does in a busy loop. So the engine keeps every rule's source values and compares only what a change
  touches, a batch goes out in the event-loop turn it came in, and all requests share one timer.
