//! The developer's commands, aliases in .cargo/config.toml, run from the project folder:
//!
//!   cargo doctor              what this machine has and lacks for working on Studio Hub, each with what to do
//!   cargo engines [<id>…]     builds and installs the native engines (all, or those named: dmx, gst, gst/page)
//!   cargo ci                  the checks CI runs: the hub's build, the Rust tests, the generated docs, the Node tests

use std::fs;
use std::net::{SocketAddr, TcpStream};
use std::path::Path;
use std::process::{Command, Output, Stdio, exit};
use std::time::{Duration, Instant};
use studio_dev::{die, engine_build, engines, make, node_version, parse_version, platform, project_root};

const USAGE: &str = "Usage: cargo doctor
       cargo engines [<id>…]      all native engines, or those named: dmx, gst, gst/page
       cargo ci";

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let ok = match args.first().map(String::as_str) {
        Some("doctor") if args.len() == 1 => doctor(&project_root()),
        Some("engines") if !args.iter().any(|a| a.starts_with('-')) => build_engines(&project_root(), &args[1..]),
        Some("ci") if args.len() == 1 => ci(&project_root()),
        _ => die(USAGE),
    };
    if !ok {
        exit(1);
    }
}

// ── cargo doctor ──────────────────────────────────────────────────────

/// What doctor found: `Missing` stops the hub or its extensions, `Partly` leaves a part out, `Note` is optional.
enum Found {
    Good,
    Partly,
    Missing,
    Note,
}

struct Report {
    ok: bool,
}

impl Report {
    fn line(&mut self, found: Found, what: &str, detail: &str) {
        let mark = match found {
            Found::Good => "✔",
            Found::Partly => "⚠",
            Found::Note => "–",
            Found::Missing => {
                self.ok = false;
                "✖"
            }
        };
        println!("  {mark} {what}{}", if detail.is_empty() { String::new() } else { format!(": {detail}") });
    }
}

/// What a command printed (standard output, or else the error output), when it succeeded.
fn output(cmd: &mut Command) -> Result<String, String> {
    let out = cmd.stdin(Stdio::null()).output().map_err(|e| e.to_string())?;
    let text = |b: &[u8]| String::from_utf8_lossy(b).trim().to_string();
    let (stdout, stderr) = (text(&out.stdout), text(&out.stderr));
    if out.status.success() { Ok(if stdout.is_empty() { stderr } else { stdout }) } else { Err(if stderr.is_empty() { stdout } else { stderr }) }
}

fn dotted(v: [u32; 3]) -> String {
    v.map(|n| n.to_string()).join(".")
}

/// The version after `key` in a file of the project, such as `rust-version = "` in core/Cargo.toml.
fn version_in(file: &Path, key: &str) -> [u32; 3] {
    fs::read_to_string(file).ok().and_then(|text| parse_version(text.split(key).nth(1)?)).unwrap_or_default()
}

fn doctor(root: &Path) -> bool {
    let mut r = Report { ok: true };

    let oldest = version_in(&root.join("core/Cargo.toml"), "rust-version = \"");
    match output(Command::new("rustc").arg("--version")).ok().and_then(|v| parse_version(&v)) {
        Some(v) if v >= oldest => r.line(Found::Good, &format!("Rust {}", dotted(v)), ""),
        Some(v) => r.line(Found::Missing, &format!("Rust {}", dotted(v)), &format!("the core needs {} or newer: rustup update", dotted(oldest))),
        None => r.line(Found::Missing, "Rust", "rustc does not run: https://rustup.rs"),
    }

    let oldest = version_in(&root.join("package.json"), "\"node\": \"");
    let pinned = node_version(root).unwrap_or_default();
    let named = std::env::var("STUDIO_NODE").ok().filter(|v| !v.is_empty());
    let node = named.clone().unwrap_or_else(|| "node".into());
    let node_runs = match output(Command::new(&node).arg("--version")).ok().and_then(|v| parse_version(&v)) {
        Some(v) if v >= oldest => {
            r.line(Found::Good, &format!("Node.js {}", dotted(v)), &if dotted(v) == pinned { String::new() } else { format!("the releases carry {pinned}") });
            true
        }
        Some(v) => {
            r.line(Found::Missing, &format!("Node.js {}", dotted(v)), &format!("the extensions need {} or newer (.node-version has {pinned})", oldest[0]));
            false
        }
        None => {
            let which = named.map_or_else(|| "not on PATH".to_string(), |n| format!("STUDIO_NODE={n} does not run"));
            r.line(Found::Missing, "Node.js", &format!("{which}: nodejs.org, or a version manager that reads .node-version ({pinned})"));
            false
        }
    };

    for id in engines(root) {
        let engine = root.join("ext").join(&id).join("engine");
        let built = fs::read_dir(root.join("ext").join(&id).join("bin").join(platform())).is_ok_and(|mut d| d.next().is_some());
        match (built, output(make(&engine).args(["-s", "check"]))) {
            (true, Ok(_)) => r.line(Found::Good, &format!("{id} engine"), "built"),
            (true, Err(e)) => r.line(Found::Note, &format!("{id} engine"), &format!("built, but not buildable here now\n{}", indented(&e))),
            (false, Ok(_)) => r.line(Found::Partly, &format!("{id} engine"), &format!("not built, so the extension {id} does not start: cargo engines {id}")),
            (false, Err(e)) => r.line(Found::Partly, &format!("{id} engine"), &format!("not built, so the extension {id} does not start, and something it needs is missing\n{}", indented(&e))),
        }
    }

    if node_runs {
        // The tests' own answer (test/helpers/browser-harness.mjs), so there is one list of browsers.
        let ask = "import { CHROME } from './test/helpers/browser-harness.mjs'; console.log(CHROME ?? '')";
        match output(Command::new(&node).args(["--input-type=module", "-e", ask]).current_dir(root)) {
            Ok(path) if !path.is_empty() => r.line(Found::Good, "a browser for the UI tests", &path),
            _ => r.line(Found::Note, "a browser for the UI tests", "none, so they are skipped: install Brave or Chrome, or set CHROME_BIN"),
        }
    }

    let taken: Vec<String> = [8080, 7447, 10000, 8000].into_iter().filter(|port| listens(*port)).map(|port| port.to_string()).collect();
    if !taken.is_empty() {
        r.line(Found::Note, &format!("ports in use: {}", taken.join(", ")), "a hub runs already, or another program has them. For a second hub: cargo hub --port 8090 --zenoh-port 0 --ws-port 0 --rest-port 0");
    }

    println!("\n{}", if r.ok { "Start the hub with: cargo hub" } else { "Put right what is marked ✖, then: cargo hub" });
    r.ok
}

/// The lines a failed check printed, without make's own.
fn indented(text: &str) -> String {
    text.lines().filter(|l| !l.starts_with("make")).map(|l| format!("      {l}")).collect::<Vec<_>>().join("\n")
}

fn listens(port: u16) -> bool {
    TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_millis(300)).is_ok()
}

// ── cargo engines ─────────────────────────────────────────────────────

/// Builds each engine, going on after one that fails. `<id>/<program>` names a program with a Makefile of its own
/// under an engine (gst/page, which downloads Chromium), built only when it is named.
fn build_engines(root: &Path, named: &[String]) -> bool {
    let all = engines(root);
    let wanted = if named.is_empty() { &all } else { named };
    let mut failed = Vec::new();
    for name in wanted {
        let (id, program) = name.split_once('/').map_or((name.as_str(), None), |(id, p)| (id, Some(p)));
        let dir = program.map(|p| root.join("ext").join(id).join("engine").join(p));
        if !all.iter().any(|e| e == id) || dir.as_ref().is_some_and(|d| !d.join("Makefile").is_file()) {
            die(format!("no engine {name:?}: {}", all.join(", ")));
        }
        println!("▸ {name}");
        let mut build = dir.map_or_else(|| engine_build(&root.join("ext").join(id), &platform()), |d| make(&d));
        match build.status() {
            Ok(status) if status.success() => {}
            Ok(_) => failed.push(name.as_str()),
            Err(e) => die(format!("cannot run make: {e}")),
        }
    }
    if !failed.is_empty() {
        eprintln!("✖ not built: {}. The other extensions run without it; cargo doctor says what is missing.", failed.join(", "));
    }
    failed.is_empty()
}

// ── cargo ci ──────────────────────────────────────────────────────────

struct Step<'a> {
    name: &'a str,
    command: Command,
}

fn step<'a>(name: &'a str, program: &str, args: &[&str]) -> Step<'a> {
    let mut command = Command::new(program);
    command.args(args);
    Step { name, command }
}

/// Runs steps side by side; each one's output is shown when it fails. True when all of them passed.
fn together(steps: Vec<Step>) -> bool {
    let run = |mut s: Step| -> bool {
        let start = Instant::now();
        let out: std::io::Result<Output> = s.command.stdin(Stdio::null()).output();
        let seconds = start.elapsed().as_secs_f64();
        match out {
            Ok(out) if out.status.success() => {
                println!("  ✔ {} ({seconds:.1}s)", s.name);
                true
            }
            Ok(out) => {
                println!("  ✖ {} ({seconds:.1}s)\n{}{}", s.name, String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
                false
            }
            Err(e) => {
                println!("  ✖ {}: {e}", s.name);
                false
            }
        }
    };
    std::thread::scope(|scope| {
        let running: Vec<_> = steps.into_iter().map(|s| scope.spawn(|| run(s))).collect();
        let passed: Vec<bool> = running.into_iter().map(|t| t.join().unwrap_or(false)).collect();
        passed.iter().all(|ok| *ok)
    })
}

/// Everything is compiled before a test runs: the Node tests start real hubs and wait for them, and a compiler beside
/// them makes them time out.
fn ci(root: &Path) -> bool {
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".into());
    let workspace = ["test", "--release", "--locked", "--workspace", "--manifest-path", "core/Cargo.toml"];
    let no_run = [&workspace[..], &["--no-run"]].concat();
    println!("▸ build");
    let built = together(vec![step("the hub → dist/", &cargo, &["dist"])]) && together(vec![step("the Rust tests", &cargo, &no_run)]);
    if !built {
        return false;
    }
    println!("▸ check");
    let quick = together(vec![step("Rust tests", &cargo, &workspace), step("docs/reference is up to date", "node", &["docs/reference.mjs", "--check"])]);
    // Several minutes, so it shows its progress: a dot for each test, and the failures at the end.
    let start = Instant::now();
    let passed = Command::new("node").args(["test/run.mjs", "--test-reporter=dot"]).current_dir(root).stdin(Stdio::null()).status().is_ok_and(|status| status.success());
    println!("\n  {} Node tests ({:.0}s)", if passed { "✔" } else { "✖" }, start.elapsed().as_secs_f64());
    passed && quick
}
