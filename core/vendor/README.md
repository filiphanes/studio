# Patched third-party crates

`core/Cargo.toml` replaces these crates.io crates with the copies here (`[patch.crates-io]`). They are not
workspace members (`exclude = ["vendor"]`), so `cargo test --workspace` does not run their tests.

## zenoh-plugin-remote-api 1.10.2

The WebSocket plugin that browsers and Node backends (zenoh-ts) connect through. It is upstream 1.10.2 plus one
change, `zenoh-plugin-remote-api.patch`, which leaves the protocol untouched and only changes when the plugin
flushes its writes:

- `src/ws_batch.rs` (new): each connection's writer sleeps on a `Notify`. Once woken, it writes everything queued
  and flushes once. While a connection's incoming loop handles messages it already has buffered, the wake-ups they
  cause are held: zenoh routes a put to the other connections' in-process sessions synchronously, on the same
  thread. The held wake-ups are released when that input runs dry, when the handler suspends, or after 200 µs.
  This is the NATS server's scheme: one flush per subscriber per read of the publisher's socket.
- `src/lib.rs`: this writer replaces `forward()`, and the incoming loop holds wake-ups.
- `src/remote_state.rs`: sends go through `WsTx`, which signals the writer.

Upstream flushed whenever a connection's queue was empty, which in a fan-out meant one `send` syscall per delivery.
That was most of the hub's CPU. With the patch, the hub at 200k deliveries/s went from 64 % to 33 % CPU, and p50
at 60k/s went from 1.02 to 0.49 ms (see docs/BENCHMARKS.md).

### Updating

Copy the new release from the cargo registry over this folder, then re-apply the patch and pin the new version
in `core/Cargo.toml`:

```sh
V=1.11.0   # the new version
cp -R ~/.cargo/registry/src/index.crates.io-*/zenoh-plugin-remote-api-$V/. core/vendor/zenoh-plugin-remote-api/
rm -f core/vendor/zenoh-plugin-remote-api/{Cargo.lock,.cargo-ok,.cargo_vcs_info.json}
patch -d core/vendor/zenoh-plugin-remote-api -p1 < core/vendor/zenoh-plugin-remote-api.patch
```

If upstream batches writes itself, drop the patch and the `[patch.crates-io]` entry. After an update, re-run
`node test/fanout.bench.mjs`.
