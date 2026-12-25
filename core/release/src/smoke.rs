//! The smoke test: starts a built executable in an empty folder and checks what a fresh install must do — serve
//! the UI, run the bundled extension backends, answer the OGraf API, carry bus,
//! queryable and KV traffic through its Zenoh router, accept the WebSocket browsers use, and stop cleanly. A release has
//! its Node.js beside the executable; this machine's own is then hidden from the hub, since a show machine may have none.

use serde_json::Value;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};


fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").and_then(|l| l.local_addr()).map(|a| a.port()).unwrap_or(18080)
}

/// A plain HTTP/1.1 GET (Connection: close): the status and the body (chunked bodies are joined).
fn http_get(port: u16, path: &str) -> std::io::Result<(u16, Vec<u8>)> {
    let mut s = TcpStream::connect(("127.0.0.1", port))?;
    s.set_read_timeout(Some(Duration::from_secs(10)))?;
    write!(s, "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n")?;
    let mut raw = Vec::new();
    s.read_to_end(&mut raw)?;
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n").ok_or_else(|| std::io::Error::other("no header end"))?;
    let head = String::from_utf8_lossy(&raw[..split]).to_string();
    let mut body = raw[split + 4..].to_vec();
    let status = head.split_whitespace().nth(1).and_then(|c| c.parse().ok()).unwrap_or(0);
    if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
        let mut out = Vec::new();
        let mut rest = body.as_slice();
        while let Some(eol) = rest.windows(2).position(|w| w == b"\r\n") {
            let size = usize::from_str_radix(String::from_utf8_lossy(&rest[..eol]).split(';').next().unwrap_or("0").trim(), 16).unwrap_or(0);
            rest = &rest[eol + 2..];
            if size == 0 || rest.len() < size {
                break;
            }
            out.extend_from_slice(&rest[..size]);
            rest = &rest[(size + 2).min(rest.len())..];
        }
        body = out;
    }
    Ok((status, body))
}

fn get_json(port: u16, path: &str) -> Option<Value> {
    let (status, body) = http_get(port, path).ok()?;
    if status != 200 {
        return None;
    }
    serde_json::from_slice(&body).ok()
}

/// Whether a WebSocket upgrade on the port is answered with 101 Switching Protocols.
fn websocket_upgrade(port: u16) -> bool {
    let Ok(mut s) = TcpStream::connect(("127.0.0.1", port)) else { return false };
    let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
    let req = format!(
        "GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
    );
    if s.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 256];
    let n = s.read(&mut buf).unwrap_or(0);
    String::from_utf8_lossy(&buf[..n]).starts_with("HTTP/1.1 101")
}

struct Report {
    ok: bool,
}

impl Report {
    fn check(&mut self, name: &str, pass: bool, detail: impl AsRef<str>) {
        let detail = detail.as_ref();
        if !pass {
            self.ok = false;
        }
        println!("  {} {name}{}", if pass { "✔" } else { "✖" }, if detail.is_empty() { String::new() } else { format!(": {detail}") });
    }
}

fn stop(child: &mut Child) {
    #[cfg(unix)]
    unsafe {
        libc::kill(child.id() as libc::pid_t, libc::SIGINT);
    }
    #[cfg(not(unix))]
    let _ = child.kill();
}

fn dump_log(home: &Path) {
    println!("---- hub log ----");
    print!("{}", std::fs::read_to_string(home.join("hub.log")).unwrap_or_default());
}

pub fn smoke(exe: &Path) -> bool {
    let exe = std::path::absolute(exe).unwrap_or_else(|_| exe.to_path_buf());
    let home = std::env::temp_dir().join(format!("studio-smoke-{}-{}", std::process::id(), Instant::now().elapsed().as_nanos()));
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(&home).ok();
    let ok = run(&exe, &home);
    let _ = std::fs::remove_dir_all(&home);
    ok
}

fn run(exe: &Path, home: &PathBuf) -> bool {
    let port = free_port();
    println!("▸ smoke test: {} --port {port} (in {})", exe.file_name().unwrap_or_default().to_string_lossy(), home.display());
    let log = match std::fs::File::create(home.join("hub.log")) {
        Ok(f) => f,
        Err(e) => {
            println!("  ✖ log: {e}");
            return false;
        }
    };
    let bundled = exe.with_file_name(NODE).is_file();
    let mut command = Command::new(exe);
    if bundled {
        hide_node(&mut command);
    }
    let mut child = match command
        .args(["--port", &port.to_string(), "--zenoh-port", "0", "--ws-port", "0", "--rest-port", "0", "--no-scouting", "--no-mdns"])
        .current_dir(home)
        .env("STUDIO_MDNS", "0")
        .env("STUDIO_CACHE", home.join("cache"))
        .stdout(Stdio::from(log.try_clone().expect("log handle")))
        .stderr(Stdio::from(log))
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            println!("  ✖ start: {e}");
            return false;
        }
    };
    let mut r = Report { ok: true };

    let mut info = None;
    let started = Instant::now();
    while started.elapsed() < Duration::from_secs(60) {
        if let Ok(Some(status)) = child.try_wait() {
            r.check("startup", false, format!("exited early: {status}"));
            dump_log(home);
            return false;
        }
        if let Some(v) = get_json(port, "/api/info") {
            info = Some(v);
            break;
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    let info = info.unwrap_or(Value::Null);
    let zenoh_port = info["zenoh"]["port"].as_u64().unwrap_or(0) as u16;
    let ws_port = info["zenoh"]["websocketPort"].as_u64().unwrap_or(0) as u16;
    r.check("hub answers /api/info", zenoh_port > 0, format!("v{}", info["version"].as_str().unwrap_or("?")));
    r.check("runs from the embedded app", info["packaged"] == true, "");
    for p in ["/", "/worship", "/shell.js", "/vendor/van-1.6.1.js"] {
        let status = http_get(port, p).map(|(s, _)| s).unwrap_or(0);
        r.check(&format!("GET {p}"), status == 200, if status == 200 { String::new() } else { format!("status {status}") });
    }
    r.check("the WebSocket listener browsers use accepts an upgrade", ws_port > 0 && websocket_upgrade(ws_port), format!("ws://127.0.0.1:{ws_port}"));

    let node = bundled || path_folders().iter().any(|d| d.join(NODE).is_file()) || std::env::var_os("STUDIO_NODE").is_some();
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().expect("tokio runtime");
    if zenoh_port > 0 {
        rt.block_on(bus_checks(&mut r, zenoh_port, node, port));
    } else {
        r.check("Zenoh router", false, "no port in /api/info");
    }

    stop(&mut child);
    let stopped = Instant::now();
    let mut exited = false;
    while stopped.elapsed() < Duration::from_secs(10) {
        if let Ok(Some(_)) = child.try_wait() {
            exited = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    if !exited {
        let _ = child.kill();
        let _ = child.wait();
    }
    r.check("stops on request", exited, if exited { "" } else { "still running after 10 s" });
    if !r.ok {
        dump_log(home);
    }
    r.ok
}

const NODE: &str = if cfg!(windows) { "node.exe" } else { "node" };

fn path_folders() -> Vec<PathBuf> {
    std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default()
}

/// Starts a command as on a machine without Node.js.
fn hide_node(command: &mut Command) {
    let without = path_folders().into_iter().filter(|d| !d.join(NODE).is_file());
    command.env_remove("STUDIO_NODE").env("PATH", std::env::join_paths(without).unwrap_or_default());
}

/// The first reply of a get, decoded as JSON (None on no reply or an error reply).
async fn get_value(session: &zenoh::Session, key: &str) -> Option<Value> {
    let replies = session.get(key).timeout(Duration::from_secs(3)).await.ok()?;
    let reply = replies.recv_async().await.ok()?;
    let sample = reply.result().ok()?;
    serde_json::from_slice(&sample.payload().to_bytes()).ok()
}

async fn bus_checks(r: &mut Report, zenoh_port: u16, node: bool, http_port: u16) {
    let mut config = zenoh::Config::default();
    let endpoint = format!("[\"tcp/127.0.0.1:{zenoh_port}\"]");
    let configured = config.insert_json5("mode", "\"client\"").and_then(|_| config.insert_json5("connect/endpoints", &endpoint)).and_then(|_| config.insert_json5("scouting/multicast/enabled", "false"));
    if let Err(e) = configured {
        r.check("Zenoh client config", false, e.to_string());
        return;
    }
    let session = match zenoh::open(config).await {
        Ok(s) => s,
        Err(e) => {
            r.check(&format!("Zenoh client connects (tcp/127.0.0.1:{zenoh_port})"), false, e.to_string());
            return;
        }
    };
    r.check("Zenoh client connects", true, format!("tcp/127.0.0.1:{zenoh_port}"));

    if !node {
        println!("  – node not found: skipping the extension backend checks");
    } else {
        // Extension status records are KV entries (ext/<id>/<agent>, the ext domain; the smoke runs one agent): read the
        // storage like any Zenoh client.
        let status = |v: Option<Value>| v.and_then(|v| v["status"].as_str().map(String::from)).unwrap_or_else(|| "?".into());
        let (mut rundown, mut ograf) = (String::new(), String::new());
        let started = Instant::now();
        while started.elapsed() < Duration::from_secs(20) {
            rundown = status(get_value(&session, "ext/rundown/*").await);
            ograf = status(get_value(&session, "ext/ograf/*").await);
            if rundown == "running" && ograf == "running" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        r.check("extension backends running (Node)", rundown == "running" && ograf == "running", format!("rundown={rundown} ograf={ograf}"));
        // Graphics are a download of their own (graphics.rs), so the list is there and empty.
        let answered = get_json(http_port, "/ograf/v1/graphics").is_some_and(|v| v["graphics"].is_array());
        r.check("OGraf Server API", answered, "");
    }

    // pub/sub
    let pubsub = async {
        let sub = session.declare_subscriber("smoke/**").await.ok()?;
        session.put("smoke/ping", r#"{"n":1}"#).await.ok()?;
        let sample = tokio::time::timeout(Duration::from_secs(3), sub.recv_async()).await.ok()?.ok()?;
        Some(sample.payload().to_bytes().to_vec() == br#"{"n":1}"#)
    };
    r.check("Zenoh pub/sub", pubsub.await == Some(true), "");

    // a hub queryable
    let time = get_value(&session, "clock/time").await.and_then(|v| v.get("t").and_then(|t| t.as_f64()));
    r.check("clock/time queryable answers", time.is_some_and(|t| t > 0.0), "");

    // the KV storages: a timestamped put in a core domain (config) is stored
    let stored = async {
        let ts = session.new_timestamp();
        session.put("config/smoke/k", r#""v""#).timestamp(Some(ts)).await.ok()?;
        for _ in 0..20 {
            if get_value(&session, "config/smoke/k").await == Some(Value::from("v")) {
                return Some(true);
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        Some(false)
    };
    r.check("KV storage: put, read back", stored.await == Some(true), "");

    // The factory layouts: the hub does not write layout/<id>, the first browser does (seedLayouts in public/shell.js),
    // from the ids the catalog lists and the files the gateway serves. Both must be there for it.
    let listed = get_value(&session, "catalog/lyrics").await.is_some_and(|v| v["manifest"]["layouts"].as_array().is_some_and(|l| l.iter().any(|id| id == "worship")));
    let served = get_json(http_port, "/n/lyrics/layouts/worship.json").is_some_and(|v| v["tree"].is_object());
    r.check("factory layouts for the shell to seed", listed && served, format!("worship: listed={listed} served={served}"));
    let _ = session.close().await;
}

/// The macOS app: its launcher (Contents/MacOS/Studio Hub) starts the bundled hub in its working folder and serves
/// the app, and SIGTERM to the launcher (as at logout) stops the hub with it. Headless: no browser, no dialogs.
pub fn smoke_app(app: &Path) -> bool {
    let home = std::env::temp_dir().join(format!("studio-smoke-app-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(&home).ok();
    let port = free_port();
    let launcher = app.join("Contents").join("MacOS").join("Studio Hub");
    println!("▸ smoke test: {} on port {port} (in {})", app.file_name().unwrap_or_default().to_string_lossy(), home.display());
    let mut r = Report { ok: true };
    let mut command = Command::new(&launcher);
    hide_node(&mut command);
    let mut child = match command
        .env("PORT", port.to_string())
        .env("STUDIO_APP_HOME", &home)
        .env("STUDIO_APP_HEADLESS", "1")
        .env("ZENOH_PORT", "0")
        .env("ZENOH_WS_PORT", "0")
        .env("ZENOH_REST_PORT", "0")
        .env("ZENOH_SCOUTING", "0")
        .env("STUDIO_MDNS", "0")
        .env("STUDIO_CACHE", home.join("cache"))
        .stdin(Stdio::null())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            println!("  ✖ start {}: {e}", launcher.display());
            return false;
        }
    };
    let mut info = None;
    let started = Instant::now();
    while started.elapsed() < Duration::from_secs(60) {
        if let Ok(Some(status)) = child.try_wait() {
            r.check("the launcher starts the hub", false, format!("exited early: {status}"));
            break;
        }
        if let Some(v) = get_json(port, "/api/info") {
            info = Some(v);
            break;
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    if let Some(info) = &info {
        r.check("the launcher starts the hub", true, format!("{:.1}s", started.elapsed().as_secs_f64()));
        r.check("the hub runs from the embedded app", info["packaged"] == true, "");
        r.check("the working folder holds data/ and files/", home.join("data").is_dir() && home.join("files").is_dir(), home.display().to_string());
        let asked = Instant::now();
        let mut answered = false;
        while !answered && asked.elapsed() < Duration::from_secs(20) {
            answered = get_json(port, "/ograf/v1/graphics").is_some_and(|v| v["graphics"].is_array());
            std::thread::sleep(Duration::from_millis(200));
        }
        r.check("the extensions run on the app's own Node.js", answered, "");
        r.check("the log is written", std::fs::metadata(home.join("studio-agent.log")).is_ok(), "");
        #[cfg(unix)]
        unsafe {
            libc::kill(child.id() as libc::pid_t, libc::SIGTERM);
        }
        let stopping = Instant::now();
        let mut exited = None;
        while stopping.elapsed() < Duration::from_secs(20) {
            if let Ok(Some(status)) = child.try_wait() {
                exited = Some(status);
                break;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        r.check("SIGTERM quits the app", exited.is_some_and(|s| s.success()), format!("{exited:?} after {:.1}s", stopping.elapsed().as_secs_f64()));
        r.check("the hub stops with it", http_get(port, "/api/info").is_err(), "");
    } else if r.ok {
        r.check("the launcher starts the hub", false, "no answer on /api/info in 60 s");
    }
    if child.try_wait().ok().flatten().is_none() {
        let _ = child.kill();
        let _ = child.wait();
    }
    if !r.ok {
        println!("---- app log ----");
        print!("{}", std::fs::read_to_string(home.join("studio-agent.log")).unwrap_or_default());
    }
    let _ = std::fs::remove_dir_all(&home);
    r.ok
}
