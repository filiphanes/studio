//! The phase 0 spike of docs/MESH.md: real Zenoh routers (the storage manager linked statically, as in the hub), several
//! per process, on loopback; one scenario per question the design depends on. Results: docs/MESH.md "Phase 0 results".
//!
//!   cargo spike                          every scenario (the `large` and `returning` ones take minutes)
//!   cargo spike verbatim deletions       some of them: verbatim domains namespaces deletions gossip large returning
//!   SPIKE_N=10000 SPIKE_SIZE=100 cargo spike large     the key count and value size of `large` (and SPIKE_N of `returning`)
//!
//! Re-run it after a Zenoh upgrade: the Zenoh version here must match core/Cargo.toml.
use anyhow::{Result, anyhow};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::time::{Duration, Instant};
use zenoh::internal::plugins::PluginsManager;
use zenoh::internal::runtime::{Runtime, RuntimeBuilder};
use zenoh::query::{ConsolidationMode, QueryTarget};
use zenoh::time::Timestamp;

struct R {
    rt: Runtime,
    s: zenoh::Session,
    zid: String,
}

fn merge(base: &mut Value, over: Value) {
    match (base, over) {
        (Value::Object(b), Value::Object(o)) => {
            for (k, v) in o {
                match b.get_mut(&k) {
                    Some(slot) => merge(slot, v),
                    None => {
                        b.insert(k, v);
                    }
                }
            }
        }
        (b, o) => *b = o,
    }
}

fn repl() -> Value {
    // Short intervals so a spike run takes seconds; identical on every replica (part of the fingerprint).
    json!({ "interval": 1.0, "sub_intervals": 5, "hot": 6, "warm": 30, "propagation_delay": 50 })
}

fn storage(ke: &str, replicated: bool) -> Value {
    let mut s = json!({ "key_expr": ke, "volume": { "id": "memory" }, "complete": true });
    if replicated {
        s["replication"] = repl();
    }
    s
}

async fn router(port: u16, connect: &[u16], storages: Value, extra: Value) -> Result<R> {
    let mut cfg = json!({
        "mode": "router",
        "listen": { "endpoints": [format!("tcp/127.0.0.1:{port}")] },
        "connect": { "endpoints": connect.iter().map(|p| format!("tcp/127.0.0.1:{p}")).collect::<Vec<_>>() },
        "scouting": { "multicast": { "enabled": false }, "gossip": { "enabled": true } },
        "timestamping": { "enabled": { "router": true, "peer": true, "client": true }, "drop_future_timestamp": false },
        "adminspace": { "enabled": true, "permissions": { "read": true, "write": false } },
        "plugins": { "storage_manager": { "storages": storages } },
    });
    merge(&mut cfg, extra);
    let config = zenoh::Config::from_json5(&cfg.to_string()).map_err(|e| anyhow!("config: {e}"))?;
    let mut plugins = PluginsManager::static_plugins_only();
    plugins.declare_static_plugin::<zenoh_plugin_storage_manager::StoragesPlugin, &str>("storage_manager", true);
    let mut rt = RuntimeBuilder::new(config).plugins_manager(plugins).build().await.map_err(|e| anyhow!("build: {e}"))?;
    rt.start().await.map_err(|e| anyhow!("start: {e}"))?;
    let s = zenoh::session::init(rt.clone().into()).await.map_err(|e| anyhow!("session: {e}"))?;
    let zid = s.zid().to_string();
    Ok(R { rt, s, zid })
}

async fn close(r: R) {
    let _ = r.s.close().await;
    let _ = r.rt.close().await;
}

async fn sleep(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

/// What each storage holds under `ke`: replier zid → key → value. Asked from `from`, every storage answering.
async fn holdings(from: &zenoh::Session, ke: &str) -> BTreeMap<String, BTreeMap<String, String>> {
    let mut out: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    let Ok(replies) = from.get(ke).target(QueryTarget::All).consolidation(ConsolidationMode::None).timeout(Duration::from_secs(20)).await else {
        return out;
    };
    while let Ok(reply) = replies.recv_async().await {
        let who = reply.replier_id().map(|id| id.zid().to_string()).unwrap_or_else(|| "?".into());
        if let Ok(sample) = reply.result() {
            let v = String::from_utf8_lossy(&sample.payload().to_bytes()).to_string();
            out.entry(who).or_default().insert(sample.key_expr().to_string(), v);
        }
    }
    out
}

fn held<'a>(h: &'a BTreeMap<String, BTreeMap<String, String>>, zid: &str) -> BTreeMap<String, String> {
    h.get(zid).cloned().unwrap_or_default()
}

// ── 1. verbatim @ chunks ─────────────────────────────────────────────────────────────────────────────────────

async fn verbatim() -> Result<()> {
    println!("\n## verbatim: does `a/**` (storage, subscriber, get) leave out keys with an @ chunk?");
    let r = router(27401, &[], json!({ "a": storage("a/**", false) }), json!({})).await?;
    sleep(300).await;
    let got = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let g = got.clone();
    let _sub = r.s.declare_subscriber("a/**").callback(move |s| g.lock().unwrap().push(s.key_expr().to_string())).await.map_err(|e| anyhow!("{e}"))?;
    let got2 = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let g2 = got2.clone();
    let _sub2 = r.s.declare_subscriber("a/*/@m").callback(move |s| g2.lock().unwrap().push(s.key_expr().to_string())).await.map_err(|e| anyhow!("{e}"))?;
    let _q = r.s.declare_queryable("a/@q").callback(|q| {
        let ke = q.key_expr().clone();
        tokio::spawn(async move {
            let _ = q.reply(ke, "from-queryable").await;
        });
    }).await.map_err(|e| anyhow!("{e}"))?;
    sleep(200).await;
    for (k, v) in [("a/x", "state"), ("a/@s", "service-ish"), ("a/b/@m", "stream")] {
        r.s.put(k, v).await.map_err(|e| anyhow!("{e}"))?;
    }
    sleep(500).await;
    let h = holdings(&r.s, "a/**").await;
    let mut all: Vec<String> = h.values().flat_map(|m| m.keys().cloned()).collect();
    all.sort();
    all.dedup();
    println!("- get a/** (storage + queryable a/@q) returned keys: {all:?}");
    println!("- subscriber a/** received: {:?}", got.lock().unwrap());
    println!("- subscriber a/*/@m received: {:?}", got2.lock().unwrap());
    let direct = holdings(&r.s, "a/@q").await;
    println!("- get a/@q reached: {:?}", direct.values().flat_map(|m| m.keys().cloned()).collect::<Vec<_>>());
    let stored_s = holdings(&r.s, "a/@s").await;
    println!("- get a/@s (was it stored?): {:?}", stored_s.values().flat_map(|m| m.iter().map(|(k, v)| format!("{k}={v}"))).collect::<Vec<_>>());
    match zenoh::key_expr::KeyExpr::try_from("a/**/@m") {
        Ok(_) => println!("- `a/**/@m` is a valid key expression"),
        Err(e) => println!("- `a/**/@m` is not valid: {e}"),
    }
    close(r).await;
    Ok(())
}

// ── 2. replication domains ───────────────────────────────────────────────────────────────────────────────────

async fn domains() -> Result<()> {
    println!("\n## domains: R1 hosts lyrics/**, R2 hosts lyrics/** and dmx/**, R3 hosts dmx/**; chain R1–R2–R3");
    let r1 = router(27411, &[], json!({ "lyrics": storage("lyrics/**", true) }), json!({})).await?;
    let r2 = router(27412, &[27411], json!({ "lyrics": storage("lyrics/**", true), "dmx": storage("dmx/**", true) }), json!({})).await?;
    let r3 = router(27413, &[27412], json!({ "dmx": storage("dmx/**", true) }), json!({})).await?;
    sleep(1500).await;
    r1.s.put("lyrics/index", "3").await.map_err(|e| anyhow!("{e}"))?;
    r3.s.put("dmx/x", "1").await.map_err(|e| anyhow!("{e}"))?;
    sleep(2500).await;
    for (name, r) in [("R1", &r1), ("R2", &r2), ("R3", &r3)] {
        let l = held(&holdings(&r1.s, "lyrics/**").await, &r.zid);
        let d = held(&holdings(&r1.s, "dmx/**").await, &r.zid);
        println!("- {name} holds lyrics: {:?}, dmx: {:?}", l.keys().collect::<Vec<_>>(), d.keys().collect::<Vec<_>>());
    }
    // A default get (BestMatching) from a router that hosts no dmx storage.
    let replies = r1.s.get("dmx/x").await.map_err(|e| anyhow!("{e}"))?;
    while let Ok(reply) = replies.recv_async().await {
        let who = reply.replier_id().map(|id| id.zid().to_string()).unwrap_or_default();
        let name = if who == r2.zid { "R2 (1 hop)" } else if who == r3.zid { "R3 (2 hops)" } else { "?" };
        println!("- default get dmx/x from R1 answered by {name}");
    }
    for r in [r3, r2, r1] {
        close(r).await;
    }
    Ok(())
}

// ── 3. namespace isolation ───────────────────────────────────────────────────────────────────────────────────

async fn namespaces() -> Result<()> {
    println!("\n## namespaces: show1 (R4, R6) and show2 (R5) linked, all hosting x/** with identical replication");
    let r4 = router(27421, &[], json!({ "x": storage("x/**", true) }), json!({ "namespace": "show1" })).await?;
    let r5 = router(27422, &[27421], json!({ "x": storage("x/**", true) }), json!({ "namespace": "show2" })).await?;
    sleep(1000).await;
    r4.s.put("x/a", "show1-value").await.map_err(|e| anyhow!("{e}"))?;
    r5.s.put("x/b", "show2-value").await.map_err(|e| anyhow!("{e}"))?;
    sleep(1500).await;
    let r6 = router(27423, &[27421], json!({ "x": storage("x/**", true) }), json!({ "namespace": "show1" })).await?;
    sleep(3500).await;
    let in4 = held(&holdings(&r4.s, "x/**").await, &r4.zid);
    let in5 = held(&holdings(&r5.s, "x/**").await, &r5.zid);
    let in6 = held(&holdings(&r6.s, "x/**").await, &r6.zid);
    println!("- R4 (show1) holds {in4:?}");
    println!("- R5 (show2) holds {in5:?}");
    println!("- R6 (show1, joined later, empty) holds {in6:?}");
    for r in [r6, r5, r4] {
        close(r).await;
    }
    Ok(())
}

// ── 4. initial alignment of a large domain ───────────────────────────────────────────────────────────────────

async fn large() -> Result<()> {
    let n: usize = std::env::var("SPIKE_N").ok().and_then(|v| v.parse().ok()).unwrap_or(30_000);
    let size: usize = std::env::var("SPIKE_SIZE").ok().and_then(|v| v.parse().ok()).unwrap_or(10_000);
    println!("\n## large: {n} keys × {size} B = {} MB in dmx/**, then an empty replica joins (loopback)", n * size / 1_000_000);
    let r7 = router(27431, &[], json!({ "dmx": storage("dmx/**", true) }), json!({})).await?;
    sleep(300).await;
    let body = vec![b'x'; size];
    let t = Instant::now();
    for i in 0..n {
        r7.s.put(format!("dmx/k{i}"), body.clone()).await.map_err(|e| anyhow!("{e}"))?;
    }
    println!("- writing took {:.1} s", t.elapsed().as_secs_f64());
    sleep(2000).await;
    let t = Instant::now();
    let r8 = router(27432, &[27431], json!({ "dmx": storage("dmx/**", true) }), json!({})).await?;
    // Poll 100 sample keys spread over the range (a full get would move the whole domain twice per poll).
    let samples: Vec<String> = (0..100).map(|i| format!("dmx/k{}", i * n / 100 + (n / 100).saturating_sub(1))).collect();
    let mut seen_all = None;
    while t.elapsed() < Duration::from_secs(600) {
        sleep(250).await;
        let mut have = 0;
        for k in &samples {
            if held(&holdings(&r8.s, k).await, &r8.zid).contains_key(k) {
                have += 1;
            }
        }
        if have == samples.len() {
            seen_all = Some(t.elapsed());
            break;
        }
    }
    let count = held(&holdings(&r8.s, "dmx/**").await, &r8.zid).len();
    match seen_all {
        Some(d) => println!("- the new replica held all 100 sample keys after {:.1} s (includes the 500 ms scouting delay); full count afterwards: {count}/{n}", d.as_secs_f64()),
        None => println!("- the new replica did not hold all sample keys within 600 s; full count: {count}/{n}"),
    }
    close(r8).await;
    close(r7).await;
    Ok(())
}

/// The way an agent returns: R7 stayed up and holds the 100 changes R8 missed; R8 starts linked to R7, waits for its
/// storage (as the hub does), and restores its stale saved copy with original timestamps and Block congestion (as
/// the hub's KV writes do). The changes can only reach R8 through Zenoh's alignment (initial or digest).
async fn returning() -> Result<()> {
    use zenoh::qos::CongestionControl::Block;
    let n: usize = std::env::var("SPIKE_N").ok().and_then(|v| v.parse().ok()).unwrap_or(30_000);
    let changed = 100usize;
    println!("\n## returning: {n} keys; R8 was off while R7 changed {changed}; R8 restarts linked to R7 and restores its saved copy");
    let st = json!({ "dmx": storage("dmx/**", true) });
    let w = router(27481, &[], json!({}), json!({})).await?;
    let mut saved8: Vec<(String, String, Timestamp)> = Vec::with_capacity(n);
    for i in 0..n {
        saved8.push((format!("dmx/k{i}"), "v1".into(), w.s.new_timestamp()));
    }
    let mut saved7 = saved8.clone();
    for e in saved7.iter_mut().step_by(n / changed).take(changed) {
        e.1 = "v2".into();
        e.2 = w.s.new_timestamp();
    }
    close(w).await;
    let r7 = router(27482, &[], st.clone(), json!({})).await?;
    sleep(1500).await;
    for (k, v, ts) in &saved7 {
        r7.s.put(k.as_str(), v.as_str()).timestamp(*ts).congestion_control(Block).await.map_err(|e| anyhow!("{e}"))?;
    }
    sleep(2000).await;
    let t = Instant::now();
    let r8 = router(27483, &[27482], st.clone(), json!({})).await?;
    sleep(1500).await;
    for (k, v, ts) in &saved8 {
        r8.s.put(k.as_str(), v.as_str()).timestamp(*ts).congestion_control(Block).await.map_err(|e| anyhow!("{e}"))?;
    }
    let restored = t.elapsed();
    let targets: Vec<&String> = saved7.iter().filter(|e| e.1 == "v2").map(|e| &e.0).collect();
    let mut done = None;
    while t.elapsed() < Duration::from_secs(600) {
        let mut have = 0;
        for k in targets.iter().step_by(10) {
            if held(&holdings(&r8.s, k).await, &r8.zid).get(*k).map(String::as_str) == Some("v2") {
                have += 1;
            }
        }
        if have == targets.len().div_ceil(10) {
            done = Some(t.elapsed());
            break;
        }
        sleep(250).await;
    }
    let h = held(&holdings(&r8.s, "dmx/**").await, &r8.zid);
    let v2 = h.values().filter(|v| *v == "v2").count();
    match done {
        Some(d) => println!("- R8 started, restored its copy by {:.1} s, and held the sampled changes at {:.1} s; full check: {v2}/{changed} changed, {} keys", restored.as_secs_f64(), d.as_secs_f64(), h.len()),
        None => println!("- R8 restored by {:.1} s but did not get the changes within 600 s; full check: {v2}/{changed} changed, {} keys", restored.as_secs_f64(), h.len()),
    }
    close(r8).await;
    close(r7).await;
    Ok(())
}

// ── 5. deletions, restarts and restored timestamps ───────────────────────────────────────────────────────────

#[derive(Clone, Copy, PartialEq)]
enum Restore {
    /// Today: restored values are put with fresh timestamps; no tombstones.
    Fresh,
    /// State format 4: original timestamps; no tombstones.
    Original,
    /// Original timestamps and tombstones (a delete with its original timestamp).
    OriginalWithTombstones,
}

async fn restore(r: &R, entries: &[(&str, Option<&str>, Timestamp)], mode: Restore) -> Result<()> {
    for (k, v, ts) in entries {
        match (v, mode) {
            (Some(v), Restore::Fresh) => r.s.put(*k, *v).await.map_err(|e| anyhow!("{e}"))?,
            (Some(v), _) => r.s.put(*k, *v).timestamp(*ts).await.map_err(|e| anyhow!("{e}"))?,
            (None, Restore::OriginalWithTombstones) => r.s.delete(*k).timestamp(*ts).await.map_err(|e| anyhow!("{e}"))?,
            (None, _) => {}
        }
    }
    Ok(())
}

/// R9 and R10 replicate p/**. R10 writes a=v1, b=v1 and goes away; R9 writes a=v2 and deletes b. Then R10 comes
/// back (and, when `both`, R9 restarts too), each restoring its saved state with `mode`.
async fn deletions_case(base: u16, both: bool, mode: Restore) -> Result<String> {
    let st = json!({ "p": storage("p/**", true) });
    let r9 = router(base, &[], st.clone(), json!({})).await?;
    let r10 = router(base + 1, &[base], st.clone(), json!({})).await?;
    sleep(1000).await;
    let ta1 = r10.s.new_timestamp();
    r10.s.put("p/a", "v1").timestamp(ta1).await.map_err(|e| anyhow!("{e}"))?;
    let tb1 = r10.s.new_timestamp();
    r10.s.put("p/b", "v1").timestamp(tb1).await.map_err(|e| anyhow!("{e}"))?;
    sleep(1500).await;
    close(r10).await;
    sleep(500).await;
    let ta2 = r9.s.new_timestamp();
    r9.s.put("p/a", "v2").timestamp(ta2).await.map_err(|e| anyhow!("{e}"))?;
    let tbd = r9.s.new_timestamp();
    r9.s.delete("p/b").timestamp(tbd).await.map_err(|e| anyhow!("{e}"))?;
    sleep(500).await;
    // What each machine saved to disk.
    let saved9: Vec<(&str, Option<&str>, Timestamp)> = vec![("p/a", Some("v2"), ta2), ("p/b", None, tbd)];
    let saved10: Vec<(&str, Option<&str>, Timestamp)> = vec![("p/a", Some("v1"), ta1), ("p/b", Some("v1"), tb1)];
    let r9 = if both {
        close(r9).await;
        sleep(500).await;
        let r = router(base, &[], st.clone(), json!({})).await?;
        sleep(1500).await; // the hub waits for its storage before restoring (wait_for_storage)
        restore(&r, &saved9, mode).await?;
        r
    } else {
        r9
    };
    let r10 = router(base + 1, &[base], st.clone(), json!({})).await?;
    sleep(1500).await;
    restore(&r10, &saved10, mode).await?;
    sleep(4000).await;
    let h = holdings(&r9.s, "p/**").await;
    let (a, b) = (held(&h, &r9.zid), held(&h, &r10.zid));
    let out = format!("R9 {a:?} · R10 {b:?}");
    close(r10).await;
    close(r9).await;
    Ok(out)
}

async fn deletions() -> Result<()> {
    println!("\n## deletions: R10 wrote a=v1, b=v1 and went off; R9 wrote a=v2 and deleted b. Correct result: a=v2, no b");
    for (i, (both, mode, label)) in [
        (false, Restore::Fresh, "R10 returns, restores with fresh timestamps (today)"),
        (false, Restore::Original, "R10 returns, restores with original timestamps"),
        (true, Restore::Original, "both restart, original timestamps, no tombstones"),
        (true, Restore::OriginalWithTombstones, "both restart, original timestamps and tombstones"),
    ]
    .into_iter()
    .enumerate()
    {
        for run in 0..3u16 {
            let r = deletions_case(27500 + (i as u16) * 20 + run * 2, both, mode).await?;
            println!("- {label} (run {}): {r}", run + 1);
        }
    }
    Ok(())
}

// ── 6. discovery: gossip and router autoconnect ──────────────────────────────────────────────────────────────

async fn gossip_case(base: u16, autoconnect: bool) -> Result<()> {
    let extra = if autoconnect {
        json!({ "scouting": { "gossip": { "autoconnect": { "router": ["router"] } } } })
    } else {
        json!({})
    };
    let a = router(base, &[base + 1], json!({}), extra.clone()).await?;
    let b = router(base + 1, &[], json!({}), extra.clone()).await?;
    let c = router(base + 2, &[base + 1], json!({}), extra.clone()).await?;
    sleep(4000).await;
    let links: Vec<String> = a.s.info().routers_zid().await.map(|z| z.to_string()).collect();
    let direct = links.contains(&c.zid);
    let got = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let g = got.clone();
    let _sub = c.s.declare_subscriber("g/x").callback(move |_| {
        g.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }).await.map_err(|e| anyhow!("{e}"))?;
    sleep(500).await;
    close(b).await;
    sleep(3000).await;
    a.s.put("g/x", "after B died").await.map_err(|e| anyhow!("{e}"))?;
    sleep(1000).await;
    println!(
        "- autoconnect {}: A linked directly to C: {direct}; after B died, A→C delivered: {}",
        if autoconnect { "router→router on" } else { "off (Zenoh's and today's hub default)" },
        got.load(std::sync::atomic::Ordering::SeqCst) > 0
    );
    close(c).await;
    close(a).await;
    Ok(())
}

async fn gossip() -> Result<()> {
    println!("\n## gossip: A–B–C (A and C each connect only to B), multicast off; then B dies");
    gossip_case(27461, false).await?;
    gossip_case(27471, true).await?;
    Ok(())
}

#[tokio::main(flavor = "multi_thread", worker_threads = 8)]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let all = ["verbatim", "domains", "namespaces", "deletions", "gossip", "large", "returning"];
    let run: Vec<&str> = if args.is_empty() { all.to_vec() } else { args.iter().map(String::as_str).collect() };
    for name in run {
        match name {
            "verbatim" => verbatim().await?,
            "domains" => domains().await?,
            "namespaces" => namespaces().await?,
            "deletions" => deletions().await?,
            "gossip" => gossip().await?,
            "large" => large().await?,
            "returning" => returning().await?,
            other => return Err(anyhow!("unknown scenario {other}")),
        }
    }
    Ok(())
}
