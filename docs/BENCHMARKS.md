# Benchmarks

Measured numbers for the bus, so a change can be compared without rebuilding old versions. The NATS baseline is
frozen: the NATS hub is gone, and it was measured once with the same benchmarks as the Zenoh hub.

Machine: Apple M5 Pro (15 cores, 48 GB), macOS 27.2, Node 26.14. Single runs; expect a few percent of noise.
100 % CPU is one core.

## Benchmarks

- **Fan-out** (`node test/fanout.bench.mjs`): one or two publishers and 20 (or 10) subscriber clients, each a
  `BusClient` over the hub's WebSocket listener (the browsers' path), spread over worker processes. Paced loads
  first, then a flood (publishers flat out). Latency is publish → delivery on the machine clock.
- **Logic end to end** (`node ext/logic/test/logic.hub.bench.mjs`): a station's KV write → the Logic backend's
  watch → the sandboxed rule → its KV write → the station's watch, through a real hub (see the file's header for
  the columns). `floor` is one KV hop; `e2e`/`loaded` are ms p50/p95; `cpu` is µs per trigger.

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
