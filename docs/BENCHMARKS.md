# Benchmarks

Measured numbers for the bus, so a change can be compared without rebuilding old versions. The NATS baseline is
frozen: the NATS hub is gone, and it was measured once with the same benchmarks as the Zenoh hub.

Machine: Apple M5 Pro (15 cores, 48 GB), macOS 27.2, Node 26.14. 100 % CPU is one core. The NATS baseline and the
first Zenoh port are single runs; later sections are the median of three runs. Run to run, p50 varies by about
±0.2 ms and hub CPU by ±5 points (other apps on the machine take a core at times).

## Benchmarks

The UDP link and WebTransport were removed on 2026-12-12. Their rows below are kept as a record and cannot be re-run.

- **Fan-out** (`node test/fanout.bench.mjs`): one or two publishers and 20 (or 10) subscriber clients, each a
  `BusClient` over the hub's WebSocket listener (the browsers' path), spread over worker processes. Paced loads
  first, then a flood (publishers flat out). Latency is publish → delivery on the machine clock. `BENCH_LINK=tcp`
  puts every client on the Node SDK's native TCP session instead.
- **Logic end to end** (`node ext/logic/test/logic.hub.bench.mjs`): a station's KV write → the Logic backend's
  subscriber → the rule → its KV put → the station's watch, through a real hub (see the file's header for the
  columns). `floor` is one KV hop; `e2e`/`loaded` are ms p50/p95; `cpu` is µs per trigger. The backend's link
  follows `STUDIO_BUS_LINK`; `BENCH_LINK=tcp` puts the station on a native session too.
  Backend and hub CPU come from `ps` (10 ms resolution): over a 2 s load that is about ±65 µs per trigger, so the
  1–16 dep figures move in steps of 64–65 µs.
- **Logic engine** (`node ext/logic/test/logic.bench.mjs`): the engine alone (`createLogicEngine`) on an
  in-memory transport that delivers synchronously; latency is trigger → output written.

## NATS baseline (frozen)

The Go hub with embedded nats-server 2.15 (JetStream KV), commit `a274a25`, measured 2026-12-07 with the same two
benchmarks (the NATS versions of the scripts, same scenarios).

### Fan-out

| Scenario | Delivered/s | Delivered | p50 | p99 | Hub CPU |
| --- | --- | --- | --- | --- | --- |
| 3000 pub/s × 20 clients (60k/s) | 57 951 | 100 % | 0.87 ms | 2.19 ms | 10 % |
| 10000 pub/s × 20 clients (200k/s) | 193 135 | 100 % | 1.48 ms | 3.59 ms | 21 % |
| 20000 pub/s × 20 clients (400k/s) | 386 176 | 100 % | 1.18 ms | 3.37 ms | 59 % |
| flood, 2 publishers × 10 clients | 3 901 821 | 23.7 % | 2252 ms | 4462 ms | 681 % |

Flood: the publishers offered 1.71M msg/s (about 850k msg/s per nats.js client); the hub saturated about seven
cores and the subscribers fell seconds behind, so only a quarter of the offered deliveries arrived within the
window. A second run of the 60k/s scenario: p50 0.94 ms, p99 2.15 ms, 11 % CPU.

### Logic end to end

| Scenario | floor p50/p95 | e2e p50/p95 | loaded p50/p95 | runs/s | cpu backend / hub µs |
| --- | --- | --- | --- | --- | --- |
| 1 rule · 1 dep · 1 output | 0.809/1.17 | 1.726/2.279 | 1.509/2.06 | 77.7 | 1090 / 833 |
| 10 rules · shared dep | 0.564/0.887 | 1.858/2.449 | 1.721/2.334 | 776.5 | 1154 / 1026 |
| 100 rules · shared dep | 0.324/0.706 | 2.874/4.014 | 2.189/3.455 | 7743.8 | 2645 / 3226 |
| 1 rule · 16 deps | 0.705/0.944 | 1.575/1.989 | 1.267/1.918 | 77.3 | 1226 / 710 |
| 1 rule · 1 dep · 8 outputs | 0.736/0.912 | 1.709/2.256 | 1.661/2.202 | 77.7 | 1026 / 962 |
| 100 rules · own dep each (burst) | 0.792/1.036 | 3.734/4.723 | 3.059/3.793 | 7718.4 | 2968 / 5806 |

## Zenoh hub

### First port (2026-12-07, before optimization)

The Rust hub with Zenoh 1.10.2 (remote-api WebSocket plugin, in-memory storage), browsers and Node backends on
zenoh-ts 1.10.2.

| Scenario | Delivered/s | Delivered | p50 | p99 | Hub CPU |
| --- | --- | --- | --- | --- | --- |
| 3000 pub/s × 20 clients (60k/s) | 57 942 | 100 % | 1.02 ms | 2.66 ms | 18 % |
| 10000 pub/s × 20 clients (200k/s) | 193 111 | 100 % | 0.98 ms | 3.29 ms | 64 % |
| 20000 pub/s × 20 clients (400k/s) | 386 295 | 100 % | 0.89 ms | 2.74 ms | 154 % |
| flood, 2 publishers × 10 clients | 1 662 044 | 93.2 % | 829 ms | 1606 ms | 479 % |

Flood: the publishers offered only 186k msg/s (about 93k msg/s per zenoh-ts client, a ninth of nats.js), so the
flood measured the publishing client, not the hub.

| Scenario | floor p50/p95 | e2e p50/p95 | loaded p50/p95 | runs/s | cpu backend / hub µs |
| --- | --- | --- | --- | --- | --- |
| 1 rule · 1 dep · 1 output | 0.707/0.983 | 1.988/2.647 | 1.865/2.365 | 77.4 | 1097 / 516 |
| 10 rules · shared dep | 0.617/0.802 | 2.209/2.701 | 2.112/2.652 | 773.1 | 1419 / 903 |
| 100 rules · shared dep | 0.275/0.364 | 3.531/4.862 | 3.262/3.897 | 7754.5 | 3397 / 3590 |
| 1 rule · 16 deps | 0.705/0.941 | 1.881/2.244 | 1.837/2.471 | 77 | 1623 / 455 |
| 1 rule · 1 dep · 8 outputs | 0.675/0.906 | 2.148/2.617 | 2.044/2.674 | 77.7 | 1282 / 897 |
| 100 rules · own dep each (burst) | 0.683/0.945 | 4.649/5.434 | 3.985/4.799 | 7718.6 | 3548 / 5419 |

Against NATS: the same deliveries and equal or lower latency under load, but 2–3× the hub CPU per delivery, about
nine times the client CPU per publish, and 0.3–0.9 ms more end to end through the Logic backend.

### Optimized (2026-12-07)

Two changes, found by profiling the hub (`sample`) and the clients (`--cpu-prof`):

- **Batched WebSocket writes in the hub** (`core/vendor/zenoh-plugin-remote-api`, see its README). Upstream
  flushed every connection's queue whenever it ran empty, which meant one `send` syscall per delivery, 36 % of the
  hub's busy time at 200k/s. Now the wake-ups that routing one publisher's buffered input causes are held and
  released together, so each subscriber gets one write per burst.
- **Client-stamped KV writes** (`public/kv.js`). `kv.put` asked the hub for a timestamp (`newTimestamp()`, a
  WebSocket round trip) before every write. Clients now stamp writes from a hybrid logical clock on the hub's
  clock, never older than their last write or the newest revision they have seen. That removes one round trip
  from every KV write, and so two from every Logic trigger.

| Scenario | Delivered/s | Delivered | p50 | p99 | Hub CPU |
| --- | --- | --- | --- | --- | --- |
| 3000 pub/s × 20 clients (60k/s) | 57 942 | 100 % | 0.97 ms | 2.60 ms | 16 % |
| 10000 pub/s × 20 clients (200k/s) | 193 133 | 100 % | 0.89 ms | 2.66 ms | 29 % |
| 20000 pub/s × 20 clients (400k/s) | 386 214 | 100 % | 0.88 ms | 2.41 ms | 60 % |
| flood, 2 publishers × 10 clients | 2 661 923 | 100 % | 518 ms | 824 ms | 323 % |

Flood: the publishers offered 266k msg/s (133k msg/s per zenoh-ts client, up from 93k, since the hub now reads
faster), and every offered delivery arrived.

| Scenario | floor p50/p95 | e2e p50/p95 | loaded p50/p95 | runs/s | cpu backend / hub µs |
| --- | --- | --- | --- | --- | --- |
| 1 rule · 1 dep · 1 output | 0.356/0.694 | 1.354/2.021 | 0.718/1.127 | 77.7 | 710 / 258 |
| 10 rules · shared dep | 0.187/0.368 | 1.196/1.496 | 1.037/1.383 | 782.1 | 828 / 637 |
| 100 rules · shared dep | 0.192/0.401 | 3.089/4.187 | 3.271/4.136 | 7737 | 2968 / 2903 |
| 1 rule · 16 deps | 0.183/0.311 | 0.730/1.551 | 0.803/1.179 | 77.4 | 774 / 323 |
| 1 rule · 1 dep · 8 outputs | 0.240/0.476 | 1.080/1.539 | 1.013/1.486 | 77.4 | 774 / 577 |
| 100 rules · own dep each (burst) | 0.211/0.427 | 4.196/5.625 | 3.379/4.721 | 7695.6 | 3654 / 4581 |

Against NATS:

- **Fan-out:** the same deliveries and about the same latency at 60k/s (p50 0.97 vs 0.87 ms). Lower latency at
  200k/s and 400k/s (p50 0.89/0.88 vs 1.48/1.18 ms; p99 2.66/2.41 vs 3.59/3.37 ms). Hub CPU about the same at
  400k/s (60 vs 59 %) and somewhat higher at lower rates (29 vs 21 %, 16 vs 10 %).
- **Flood:** every offered delivery arrives, at half the hub CPU. NATS dropped three quarters, though its clients
  offered six times as much.
- **Logic:** one KV hop takes half the time (floor p50 0.18–0.36 vs 0.32–0.81 ms). End to end, Zenoh is faster in
  the 1–10 rule scenarios (e.g. 1.20 vs 1.86 ms for 10 rules) and slower in the 100-rule ones (3.09 vs 2.87 and
  4.20 vs 3.73 ms).

**What is left.** The 100-rule scenarios are bound by the Logic backend's CPU, and about a quarter of it goes to
undici writing one WebSocket frame per put. zenoh-ts sends one remote-api message per frame. Publishing remains
about 6× the client CPU of nats.js, for the same reason. The native client below removes that cost for Node.

### Native Node client (2026-12-07)

Node backends on the SDK's own Zenoh client (`sdk/node/zenoh`): the Zenoh 1.10 wire protocol over the router's TCP
or UDP listener, with zenoh-ts' session API under the same `BusClient`. Messages queued in one event-loop turn go
out as one batch in one write; received batches are decoded in place. Browsers stay on zenoh-ts. All numbers are
medians of three runs from one session, with a fresh zenoh-ts baseline for Logic measured alongside.

**Fan-out**, every client native:

| Scenario | Link | Delivered/s | Delivered | p50 | p99 | Hub CPU |
| --- | --- | --- | --- | --- | --- | --- |
| 3000 pub/s × 20 clients (60k/s) | TCP | 57 941 | 100 % | 0.62 ms | 2.87 ms | 7 % |
| | UDP | 57 939 | 100 % | 0.73 ms | 2.06 ms | 8 % |
| 10000 pub/s × 20 clients (200k/s) | TCP | 193 162 | 100 % | 1.06 ms | 3.68 ms | 14 % |
| | UDP | 193 141 | 100 % | 1.39 ms | 3.33 ms | 16 % |
| 20000 pub/s × 20 clients (400k/s) | TCP | 386 244 | 100 % | 1.32 ms | 4.26 ms | 48 % |
| | UDP | 386 296 | 100 % | 1.58 ms | 3.96 ms | 46 % |
| flood, 2 publishers × 10 clients | TCP | 3 618 379 | 8.1 % | 532 ms | 688 ms | 233 % |
| | UDP | 2 939 325 | 9.9 % | 50 ms | 62 ms | 220 % |

Flood: the native publishers offered 4.45M msg/s over TCP and 2.94M over UDP (2.2M and 1.5M per client, against
133k for zenoh-ts). Far more than ten subscribers can take, so the router drops most of it (drop congestion
control); what arrived is 36 % (TCP) and 10 % (UDP) more than with zenoh-ts (2.66M/s), at about 70 % of its hub CPU.
On UDP the subscribers stayed 50 ms behind instead of half a second.

Against zenoh-ts (the Optimized section): hub CPU at the paced loads is about half (7–8 vs 16 %, 14–16 vs 29 %,
46–48 vs 60 %). Latency is lower at 60k/s (p50 0.62 vs 0.97 ms) and somewhat higher at 200k/s and 400k/s (p50
1.06–1.58 vs 0.88–0.89 ms). There the publisher's 10 ms pacing makes bursts of 100–200 messages, which a native
subscriber takes as one batch and decodes in sequence. Sending every message on its own instead (Zenoh's express
flag) was tried and is much worse: p50 3.3 ms at 85 % hub CPU at 200k/s.

**Logic end to end**, station on zenoh-ts (like a browser), backend on each link; and everything native over UDP:

| Scenario | Backend link | floor p50/p95 | e2e p50/p95 | loaded p50/p95 | runs/s | cpu backend / hub µs |
| --- | --- | --- | --- | --- | --- | --- |
| 1 rule · 1 dep · 1 output | WebSocket | 0.324/0.707 | 1.093/1.744 | 1.033/1.729 | 77.4 | 838 / 323 |
| | TCP | 0.366/0.584 | 0.988/1.659 | 1.030/1.818 | 77.7 | 833 / 385 |
| | UDP | 0.296/0.744 | 0.796/1.270 | 0.752/1.289 | 77.2 | 516 / 323 |
| | UDP, station too | 0.414/0.677 | 0.857/1.292 | 0.852/1.379 | 77.1 | 581 / 323 |
| 10 rules · shared dep | WebSocket | 0.244/0.551 | 1.153/1.853 | 1.202/1.864 | 775 | 997 / 675 |
| | TCP | 0.259/0.582 | 1.217/1.917 | 1.047/2.135 | 774.5 | 839 / 774 |
| | UDP | 0.193/0.412 | 0.993/1.524 | 1.084/1.665 | 774 | 710 / 710 |
| | UDP, station too | 0.269/0.478 | 1.113/3.245 | 1.082/2.313 | 775.9 | 769 / 705 |
| 100 rules · shared dep | WebSocket | 0.203/0.426 | 3.696/4.415 | 3.009/3.996 | 7772.9 | 2916 / 2692 |
| | TCP | 0.198/0.495 | 3.376/4.358 | 2.938/4.049 | 7742.6 | 2000 / 3484 |
| | UDP | 0.199/0.385 | 2.940/3.740 | 3.145/4.148 | 7747.9 | 1987 / 3205 |
| | UDP, station too | 0.259/0.480 | 3.700/5.815 | 3.819/5.544 | 7787.3 | 2051 / 2756 |
| 1 rule · 16 deps | WebSocket | 0.310/0.615 | 1.033/1.505 | 0.912/1.538 | 77.6 | 836 / 322 |
| | TCP | 0.234/0.465 | 0.788/1.424 | 0.934/1.477 | 77.3 | 710 / 387 |
| | UDP | 0.368/0.695 | 1.047/1.673 | 0.997/1.463 | 77.8 | 641 / 385 |
| | UDP, station too | 0.279/0.702 | 1.267/1.821 | 0.909/1.769 | 77 | 710 / 452 |
| 1 rule · 1 dep · 8 outputs | WebSocket | 0.226/0.483 | 0.967/1.546 | 0.950/1.630 | 77.9 | 639 / 544 |
| | TCP | 0.336/0.603 | 0.987/1.661 | 1.220/1.775 | 77.8 | 705 / 641 |
| | UDP | 0.296/0.498 | 1.154/1.651 | 1.174/2.001 | 77.4 | 645 / 710 |
| | UDP, station too | 0.270/0.432 | 0.845/2.016 | 0.819/2.987 | 77.8 | 449 / 577 |
| 100 rules · own dep each (burst) | WebSocket | 0.237/0.405 | 3.721/5.216 | 3.671/4.866 | 7714.2 | 3548 / 4387 |
| | TCP | 0.303/0.603 | 4.520/6.370 | 3.936/5.328 | 7703 | 2774 / 5355 |
| | UDP | 0.446/0.693 | 4.631/6.355 | 4.205/5.979 | 7727 | 2968 / 5419 |
| | UDP, station too | 0.526/0.801 | 5.366/7.736 | 4.912/6.929 | 7752.7 | 2436 / 3590 |

- **Backend CPU** per trigger falls by up to a third (100 shared rules: 2000 vs 2916 µs), the cost of undici's
  per-put WebSocket frames.
- **Latency** for 1–10 rules is within run-to-run noise (±0.2 ms) of zenoh-ts; the UDP backend is ahead in the
  single-rule and 10-rule cases (0.80 vs 1.09, 0.99 vs 1.15 ms).
- **100 rules with their own inputs (burst)** is slower: 4.5–4.6 vs 3.7 ms p50 with the native backend, 5.4 ms with
  the station native too, with more hub CPU. The same burst pattern as the fan-out above; not resolved.

### Logic engine on the session (2026-12-08)

The Logic backend was rewritten: rules declare their inputs and outputs (`{ in, out, code }`), the engine
(`createLogicEngine`) compiles each rule into a specialised step function and batches due rules per event-loop
turn, and it runs straight on the backend's Zenoh session (`ext/logic/transport.js`) instead of through
`BusClient`'s KV layer and a `vm` sandbox. "WebSocket" is now the engine on a zenoh-ts session, not on
`BusClient`. Medians of three runs per link, interleaved, from one session.

**Logic end to end**, station on zenoh-ts (like a browser) unless noted:

| Scenario | Backend link | floor p50/p95 | e2e p50/p95 | loaded p50/p95 | runs/s | cpu backend / hub µs |
| --- | --- | --- | --- | --- | --- | --- |
| 1 rule · 1 dep · 1 output | WebSocket | 0.226/0.551 | 0.450/0.892 | 0.415/0.880 | 76.9 | 325 / 260 |
| | TCP | 0.227/0.324 | 0.437/0.699 | 0.401/0.658 | 77.3 | 387 / 258 |
| | UDP | 0.234/0.483 | 0.504/0.929 | 0.462/0.801 | 77.3 | 387 / 342 |
| | UDP, station too | 0.296/0.455 | 0.508/0.771 | 0.468/0.762 | 76.9 | 325 / 345 |
| 10 rules · shared dep | WebSocket | 0.158/0.328 | 0.604/0.806 | 0.601/0.952 | 774.8 | 342 / 616 |
| | TCP | 0.152/0.241 | 0.520/0.800 | 0.544/0.778 | 773.1 | 128 / 645 |
| | UDP | 0.159/0.368 | 0.594/0.989 | 0.583/0.912 | 773.8 | 129 / 705 |
| | UDP, station too | 0.250/0.468 | 0.588/2.828 | 0.566/2.023 | 772.6 | 129 / 625 |
| 100 rules · shared dep | WebSocket | 0.164/0.405 | 2.519/3.060 | 2.484/3.037 | 7753.8 | 1301 / 3699 |
| | TCP | 0.156/0.387 | 1.984/2.217 | 2.006/2.244 | 7739.8 | 258 / 4258 |
| | UDP | 0.158/0.404 | 2.078/2.433 | 2.063/2.364 | 7749.5 | 256 / 4231 |
| | UDP, station too | 0.256/0.528 | 2.800/4.330 | 2.645/4.358 | 7281 | 258 / 3419 |
| 1 rule · 16 deps | WebSocket | 0.158/0.389 | 0.324/0.654 | 0.362/0.745 | 77.5 | 128 / 321 |
| | TCP | 0.152/0.242 | 0.333/0.486 | 0.368/0.647 | 77 | 129 / 323 |
| | UDP | 0.169/0.335 | 0.388/0.650 | 0.422/0.692 | 77.4 | 129 / 323 |
| | UDP, station too | 0.244/0.449 | 0.419/0.681 | 0.439/0.723 | 72.4 | 345 / 345 |
| 1 rule · 1 dep · 8 outputs | WebSocket | 0.165/0.380 | 0.563/0.818 | 0.548/0.889 | 77.1 | 258 / 516 |
| | TCP | 0.167/0.285 | 0.524/0.776 | 0.541/0.842 | 77.3 | 135 / 516 |
| | UDP | 0.176/0.377 | 0.572/0.919 | 0.568/0.948 | 77.1 | 194 / 556 |
| | UDP, station too | 0.249/0.365 | 0.567/2.366 | 0.541/1.812 | 72.2 | 129 / 621 |
| 100 rules · own dep each (burst) | WebSocket | 0.158/0.434 | 2.803/3.673 | 2.876/3.624 | 7711.7 | 1806 / 5032 |
| | TCP | 0.170/0.399 | 3.084/4.984 | 2.817/4.741 | 7705.5 | 959 / 5548 |
| | UDP | 0.163/0.295 | 3.248/4.974 | 3.050/4.792 | 7680.5 | 1032 / 6234 |
| | UDP, station too | 0.232/0.358 | 4.394/6.992 | 4.126/6.447 | 7316.5 | 816 / 4490 |

Against the previous engine on the native client (the section above):

- **End to end is about twice as fast for 1–16 deps:** e2e p50 0.44–0.60 ms against 0.79–1.22 ms, now within
  0.2–0.4 ms of one KV hop (the floor). With one rule a trigger costs a floor plus a few tenths of a millisecond.
- **100 rules on a shared input:** 1.98 ms (TCP) against 3.38 ms, and p95 tightened from 4.4 to 2.2 ms.
- **Backend CPU** falls by a factor of 3–8: 100 shared rules take 258 µs per trigger on TCP against 2000 µs, and
  the burst 959 against 2774 µs. What is left is mostly the hub, which routes and stores 100 puts per trigger.
- **The burst** (100 rules, each with its own input) improves too (3.08 against 4.52 ms on TCP) but is still the
  slowest case, bound by the hub's routing of 100 separate writes (5.0–6.2 ms of hub CPU per trigger), and slower
  still with the station native too (4.39 ms).
- **A native UDP station** saw 6 % fewer outputs in the 16-dep, 8-output and 100-rule scenarios (72 against 77
  runs/s; 7281 against 7740): the station's watch drops a value older than one it has, and KV coalesces a key
  written faster than it is read, so this is what the station saw, not what the engine ran.

**Logic engine alone** (`logic.bench.mjs`, triggers every 12 ms, medians of three runs):

| Scenario | trigger → output p50/p95 ms |
| --- | --- |
| 1 rule · 1 dep · 1 output | 0.030/0.061 |
| 10 rules · shared dep | 0.036/0.068 |
| 50 rules · shared dep | 0.070/0.188 |
| 100 rules · shared dep | 0.094/0.228 |
| 1 rule · 16 deps | 0.024/0.045 |
| 1 rule · 1 dep · 8 outputs | 0.024/0.047 |

The engine settles 100 rules in under 0.1 ms, so end to end is the two Zenoh hops and the hub's storage, not the
rules. Its CPU per trigger is not reported: at this rate it is below what the 12 ms timer itself costs, and run to
run it varied tenfold.

### Native WebSocket for browsers (2026-12-09)

The remote-api plugin and zenoh-ts are gone: the router listens on `ws/` itself (zenoh-link-ws, one native batch
per binary message), and browsers without WebTransport run the native client over it (`public/zenoh-native/
websocket.js`). Fan-out, one run each on the same machine and session; "zenoh-ts" is the previous commit's hub and
client (patched remote-api with batched writes).

| Scenario | Link | p50 | p99 | Hub CPU |
| --- | --- | --- | --- | --- |
| 3000 pub/s × 20 clients (60k/s) | zenoh-ts WS | 1.05 ms | 2.32 ms | 17 % |
| | native WS | 1.02 ms | 3.38 ms | 8 % |
| | native TCP | 0.88 ms | 2.90 ms | 7 % |
| | native UDP | 0.82 ms | 2.48 ms | 8 % |
| 10000 pub/s × 20 clients (200k/s) | zenoh-ts WS | 1.12 ms | 3.08 ms | 27 % |
| | native WS | 1.22 ms | 3.65 ms | 13 % |
| | native TCP | 1.21 ms | 3.63 ms | 13 % |
| | native UDP | 1.51 ms | 3.35 ms | 16 % |
| 20000 pub/s × 20 clients (400k/s) | zenoh-ts WS | 0.91 ms | 2.62 ms | 62 % |
| | native WS | 1.26 ms | 4.53 ms | 44 % |
| | native TCP | 1.26 ms | 4.62 ms | 45 % |
| | native UDP | 1.88 ms | 4.13 ms | 49 % |

Every paced delivery arrived on every link. Flood: native WS publishers offered 4.45M msg/s (zenoh-ts: 264k) and
3.18M/s arrived (zenoh-ts: 2.64M/s) at 232 % hub CPU (zenoh-ts: 322 %). Native WebSocket costs the hub what native
TCP does, about half of zenoh-ts at the paced loads; latency is the native client's (batches decoded in sequence,
see the Native Node client section). WebTransport (browsers only, secure contexts) was not benchmarked here.
