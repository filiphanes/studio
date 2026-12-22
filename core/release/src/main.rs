//! The release tool: builds the single-executable releases of Studio Hub — the Rust core with the app (UI,
//! extensions, SDK runtimes, bundled files) embedded — one per target, packaged with a QUICKSTART and a .sha256
//! file. Run it from the project folder (`cargo rel` is the alias in .cargo/config.toml for
//! `cargo run --manifest-path core/Cargo.toml -p studio-release --release --`):
//!
//!   cargo rel                                        all targets → dist/release/
//!   cargo rel --targets host --smoke                 this machine only, then smoke-test it
//!   cargo rel --targets macos-arm64,macos-amd64     on a Mac also Studio Hub.app in a .dmg per target (--no-dmg: not)
//!   cargo rel --targets host --no-engines            without the native engines (no GStreamer, clang, cmake needed)
//!   cargo rel smoke dist/release/studio-agent-1.0.0-macos-arm64/studio-agent
//!   cargo rel pack release                           archive downloaded build folders (the release job)
//!   cargo rel formula release                        refresh the Homebrew formula from the archives
//!   cargo rel dist                                   the hub for this checkout → dist/studio-agent (`cargo dist`)
//!
//! The version is core/Cargo.toml's `[workspace.package] version`.
//!
//! Each target is a `cargo build --release --features payload --target <triple>` of core/. Cargo cross-compiles
//! between the macOS targets on a Mac; Linux and Windows build on their own runners (CI), Linux as a static musl
//! executable (needs musl-tools: `apt install musl-tools`).
//!
//! A macOS target's payload also carries the native engines (an extension with an engine/Makefile whose manifest names
//! a backend for the target: gst-host on Apple Silicon, dmx-host on both), each built by `make` with the target's name
//! for MIN_MACOS, so a show machine needs no toolchain; gst-host links Homebrew's GStreamer, the one thing the machine
//! must have (`brew install gstreamer`). Other targets carry none (built on the machine).

mod formula;
#[cfg(target_os = "macos")]
mod macos;
mod smoke;

use anyhow::{Context, Result, anyhow, bail};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Instant;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Os {
    Macos,
    Windows,
    Linux,
}

#[derive(Clone, Copy, Debug)]
pub struct Target {
    pub name: &'static str,
    pub os: Os,
    pub triple: &'static str,
    /// The platform an extension manifest's `backend.command` names (`<goos>-<goarch>`).
    pub platform: &'static str,
}

pub const ALL_TARGETS: &[Target] = &[
    Target { name: "macos-arm64", os: Os::Macos, triple: "aarch64-apple-darwin", platform: "darwin-arm64" },
    Target { name: "macos-amd64", os: Os::Macos, triple: "x86_64-apple-darwin", platform: "darwin-amd64" },
    Target { name: "windows-amd64", os: Os::Windows, triple: "x86_64-pc-windows-msvc", platform: "windows-amd64" },
    Target { name: "linux-amd64", os: Os::Linux, triple: "x86_64-unknown-linux-musl", platform: "linux-amd64" },
    Target { name: "linux-arm64", os: Os::Linux, triple: "aarch64-unknown-linux-musl", platform: "linux-arm64" },
];

/// The oldest macOS the release supports: the app's deployment target and the native engines'.
pub const MIN_MACOS: &str = "12.0";

pub fn host_target() -> &'static str {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => "macos-arm64",
        ("macos", "x86_64") => "macos-amd64",
        ("windows", "x86_64") => "windows-amd64",
        ("linux", "x86_64") => "linux-amd64",
        ("linux", "aarch64") => "linux-arm64",
        _ => "unsupported",
    }
}

fn names() -> String {
    ALL_TARGETS.iter().map(|t| t.name).collect::<Vec<_>>().join(", ")
}

pub fn die(msg: impl std::fmt::Display) -> ! {
    eprintln!("✖ {msg}");
    std::process::exit(1);
}

const USAGE: &str = "Usage: release [--targets all|host|<list>] [--version <v>] [--smoke] [--no-archives] [--no-dmg] [--no-engines] [--out <dir>]
       release dist
       release smoke <executable>
       release pack <dir>
       release formula [--version <v>] [--formula <file>] [<dir>]";

/// `--name value` / `--name=value` options and bare flags, then positional arguments.
struct Opts {
    values: Vec<(String, String)>,
    flags: Vec<String>,
    rest: Vec<String>,
}

impl Opts {
    fn parse(args: &[String], flags: &[&str]) -> Opts {
        let mut o = Opts { values: Vec::new(), flags: Vec::new(), rest: Vec::new() };
        let mut i = 0;
        while i < args.len() {
            let a = &args[i];
            if let Some(name) = a.strip_prefix("--") {
                if let Some((n, v)) = name.split_once('=') {
                    o.values.push((n.into(), v.into()));
                } else if flags.contains(&name) {
                    o.flags.push(name.into());
                } else if i + 1 < args.len() {
                    o.values.push((name.into(), args[i + 1].clone()));
                    i += 1;
                } else {
                    die(format!("--{name} needs a value\n{USAGE}"));
                }
            } else {
                o.rest.push(a.clone());
            }
            i += 1;
        }
        o
    }
    fn get(&self, name: &str) -> Option<&str> {
        self.values.iter().rev().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
    }
    fn has(&self, name: &str) -> bool {
        self.flags.iter().any(|f| f == name)
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!("{USAGE}\nTargets: {}", names());
        return;
    }
    match args.first().map(String::as_str) {
        Some("smoke") if args.len() > 1 => {
            if !smoke::smoke(Path::new(&args[1])) {
                std::process::exit(1);
            }
        }
        Some("pack") if args.len() > 1 => {
            if let Err(e) = pack_dir(Path::new(&args[1])) {
                die(format!("pack: {e:#}"));
            }
        }
        Some("dist") => {
            let root = project_root();
            if let Err(e) = dist(&root) {
                die(format!("dist: {e:#}"));
            }
        }
        Some("formula") => {
            let o = Opts::parse(&args[1..], &[]);
            let root = project_root();
            let version = o.get("version").map(String::from).or_else(|| workspace_version(&root)).unwrap_or_else(|| die("no version: set --version or core/Cargo.toml"));
            let formula = o.get("formula").map(PathBuf::from).unwrap_or_else(|| root.join("Formula").join("studio-agent.rb"));
            let dir = o.rest.first().map(PathBuf::from).unwrap_or_else(|| root.join("dist").join("release"));
            if let Err(e) = formula::update_formula(&formula, &dir, &version) {
                die(format!("formula: {e:#}"));
            }
        }
        _ => build(&args),
    }
}

/// The project folder: the working folder, which must hold core/Cargo.toml and public/index.html.
fn project_root() -> PathBuf {
    let root = std::env::current_dir().unwrap_or_else(|e| die(e));
    if !root.join("core").join("Cargo.toml").exists() || !root.join("public").join("index.html").exists() {
        die("run from the project folder (cargo rel)");
    }
    root
}

/// The `version` of core/Cargo.toml's `[workspace.package]` table.
pub fn workspace_version(root: &Path) -> Option<String> {
    parse_workspace_version(&fs::read_to_string(root.join("core").join("Cargo.toml")).ok()?)
}

fn parse_workspace_version(toml: &str) -> Option<String> {
    let mut in_table = false;
    for line in toml.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            in_table = line == "[workspace.package]";
            continue;
        }
        if in_table {
            if let Some(rest) = line.strip_prefix("version") {
                let value = rest.trim_start().strip_prefix('=')?.trim();
                return Some(value.trim_matches('"').to_string()).filter(|v| !v.is_empty());
            }
        }
    }
    None
}

/// The hub for this checkout (no payload: it runs the app from the checkout) → dist/studio-agent, the executable
/// the tests start by default.
fn dist(root: &Path) -> Result<()> {
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".into());
    let status = Command::new(&cargo)
        .args(["build", "--release", "-p", "studio-agent", "--manifest-path"])
        .arg(root.join("core").join("Cargo.toml"))
        .status()
        .with_context(|| format!("cannot run {cargo}"))?;
    if !status.success() {
        bail!("cargo build failed ({status})");
    }
    let exe = if cfg!(windows) { "studio-agent.exe" } else { "studio-agent" };
    let target_dir = std::env::var_os("CARGO_TARGET_DIR").map(PathBuf::from).unwrap_or_else(|| root.join("core").join("target"));
    let dst = root.join("dist").join(exe);
    fs::create_dir_all(root.join("dist"))?;
    // Replace rather than overwrite in place: a running hub keeps its (unlinked) executable.
    let _ = fs::remove_file(&dst);
    fs::copy(target_dir.join("release").join(exe), &dst)?;
    println!("▸ {}", rel(root, &dst));
    Ok(())
}

fn rel(root: &Path, p: &Path) -> String {
    p.strip_prefix(root).unwrap_or(p).display().to_string()
}

fn build(args: &[String]) {
    let o = Opts::parse(args, &["smoke", "no-archives", "no-dmg", "no-engines"]);
    if let Some(extra) = o.rest.first() {
        die(format!("unknown argument {extra:?}\n{USAGE}"));
    }
    let root = project_root();
    let version = o.get("version").map(String::from).or_else(|| workspace_version(&root)).unwrap_or_else(|| die("no version: set --version or core/Cargo.toml"));
    let github_ref = std::env::var("GITHUB_REF").unwrap_or_default();
    let ref_name = std::env::var("GITHUB_REF_NAME").unwrap_or_default();
    if github_ref.starts_with("refs/tags/v") && ref_name != format!("v{version}") {
        die(format!("tag {ref_name} does not match version {version}"));
    }

    let wanted = match o.get("targets").unwrap_or("all") {
        "all" => ALL_TARGETS.iter().map(|t| t.name.to_string()).collect::<Vec<_>>(),
        "host" => vec![host_target().to_string()],
        list => list.split(',').map(|s| s.trim().to_string()).collect(),
    };
    let targets: Vec<Target> = wanted
        .iter()
        .map(|n| *ALL_TARGETS.iter().find(|t| t.name == n).unwrap_or_else(|| die(format!("unknown target {n:?} ({})", names()))))
        .collect();

    let payload = root.join("core").join("payload").join("app.tar.gz");
    let out_dir = root.join(o.get("out").unwrap_or("dist/release"));
    let mut host_exe = None;
    #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
    let mut host_app: Option<PathBuf> = None; // the host target's Studio Hub.app (macOS), for the smoke test
    #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
    let mut app_folders: Vec<PathBuf> = Vec::new();
    for t in &targets {
        let name = format!("studio-agent-{version}-{}", t.name);
        let stage = out_dir.join(&name);
        let _ = fs::remove_dir_all(&stage);
        fs::create_dir_all(&stage).unwrap_or_else(|e| die(e));
        let exe = if t.os == Os::Windows { "studio-agent.exe" } else { "studio-agent" };
        let start = Instant::now();
        // Each target's payload: the app plus that target's native engines, built first.
        let engines = if o.has("no-engines") { Vec::new() } else { build_engines(&root, t).unwrap_or_else(|e| die(format!("engines {}: {e:#} (--no-engines leaves them out)", t.name))) };
        let (n, size) = write_payload(&root, &payload, &engines).unwrap_or_else(|e| die(format!("payload: {e:#}")));
        let names: Vec<&str> = engines.iter().map(|e| e.id.as_str()).collect();
        println!("▸ payload for {}: {n} files, {:.1} MB, engines: {}", t.name, size as f64 / 1e6, if names.is_empty() { "none".to_string() } else { names.join(", ") });
        let built = cargo_build(&root, t, &version).unwrap_or_else(|e| die(format!("build {}: {e:#}", t.name)));
        fs::copy(&built, stage.join(exe)).unwrap_or_else(|e| die(format!("copy {}: {e}", built.display())));
        let mb = fs::metadata(stage.join(exe)).map(|m| m.len() as f64 / 1e6).unwrap_or(0.0);
        println!("▸ {}: {} ({mb:.1} MB, {:.1}s)", t.name, rel(&root, &stage.join(exe)), start.elapsed().as_secs_f64());
        fs::write(stage.join("QUICKSTART.txt"), quickstart(&version, t, exe, &names)).unwrap_or_else(|e| die(e));
        if !o.has("no-archives") {
            let archive = pack(&out_dir, &name, t.os).unwrap_or_else(|e| die(format!("package {}: {e:#}", t.name)));
            println!("  → {}", rel(&root, &archive));
        }
        // The app and its disk image are made on a Mac only (swiftc, codesign, hdiutil); the release job runs
        // on Linux, so the build job ships the .dmg ready, beside the staged folder.
        #[cfg(target_os = "macos")]
        if t.os == Os::Macos && !o.has("no-dmg") {
            let (dmg, app) = macos::build(&root, &out_dir, &name, &stage.join(exe), &version, t).unwrap_or_else(|e| die(format!("dmg {}: {e:#}", t.name)));
            println!("  → {}", rel(&root, &dmg));
            if t.name == host_target() {
                host_app = Some(app.clone());
            }
            app_folders.push(app.parent().map(Path::to_path_buf).unwrap_or(app));
        }
        if t.name == host_target() {
            host_exe = Some(stage.join(exe));
        }
    }
    if o.has("smoke") {
        let Some(exe) = host_exe else { die(format!("--smoke needs the target for this machine ({})", host_target())) };
        if !smoke::smoke(&exe) {
            std::process::exit(1);
        }
        if let Some(app) = &host_app
            && !smoke::smoke_app(app)
        {
            std::process::exit(1);
        }
    }
    // Only the .dmg ships: the app's build folder goes (pack and the release job take every folder for a build).
    for folder in app_folders {
        let _ = fs::remove_dir_all(folder);
    }
}

/// `cargo build --release --features payload --target <triple>` of the core; returns the executable it made.
fn cargo_build(root: &Path, t: &Target, version: &str) -> Result<PathBuf> {
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".into());
    // A cross target's standard library may be missing: rustup adds it (ignored without rustup).
    let _ = Command::new("rustup").args(["target", "add", t.triple]).output();
    let manifest = root.join("core").join("Cargo.toml");
    let status = Command::new(&cargo)
        .args(["build", "--release", "--locked", "-p", "studio-agent", "--features", "payload", "--target", t.triple, "--manifest-path"])
        .arg(&manifest)
        .env("STUDIO_VERSION", version)
        .status()
        .with_context(|| format!("cannot run {cargo}"))?;
    if !status.success() {
        bail!("cargo build failed ({status})");
    }
    let exe = if t.os == Os::Windows { "studio-agent.exe" } else { "studio-agent" };
    let target_dir = std::env::var_os("CARGO_TARGET_DIR").map(PathBuf::from).unwrap_or_else(|| root.join("core").join("target"));
    let built = target_dir.join(t.triple).join("release").join(exe);
    if !built.exists() {
        bail!("{} was not built", built.display());
    }
    Ok(built)
}

/// A native engine built for one target: its extension and its bin/<platform> folder.
pub struct Engine {
    pub id: String,
    pub bin: PathBuf,
}

/// Whether an extension folder has a native engine: an engine/Makefile builds it.
fn has_engine(ext: &Path) -> bool {
    ext.join("engine/Makefile").is_file()
}

/// The command that builds an extension's engine for a platform into its bin/<platform>/.
fn engine_build(ext: &Path, platform: &str) -> Command {
    let jobs = std::thread::available_parallelism().map_or(4, |n| n.get());
    let mut c = Command::new("make");
    c.arg("-C").arg(ext.join("engine")).arg(format!("-j{jobs}")).arg(format!("TARGET={platform}"));
    c
}

/// Extensions with a native engine whose manifest names a backend command for the platform.
fn engines_for(root: &Path, platform: &str) -> Vec<String> {
    let mut ids: Vec<String> = fs::read_dir(root.join("ext"))
        .map(|dir| dir.flatten().map(|e| e.path()).collect::<Vec<_>>())
        .unwrap_or_default()
        .into_iter()
        .filter(|p| has_engine(p))
        .filter(|p| {
            fs::read(p.join("manifest.json"))
                .ok()
                .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
                .is_some_and(|m| m.pointer(&format!("/backend/command/{platform}")).is_some_and(|c| c.is_string()))
        })
        .filter_map(|p| p.file_name().map(|n| n.to_string_lossy().to_string()))
        .collect();
    ids.sort();
    ids
}

/// Builds a macOS target's native engines (`engine_build`, for MIN_MACOS); other targets carry none. Needs Node.js,
/// and what each build checks for (gst: Rust and Homebrew's GStreamer; dmx: clang,
/// make, cmake).
fn build_engines(root: &Path, t: &Target) -> Result<Vec<Engine>> {
    if t.os != Os::Macos {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for id in engines_for(root, t.platform) {
        let ext = root.join("ext").join(&id);
        println!("▸ {id} for {}", t.platform);
        let mut build = engine_build(&ext, t.platform);
        let status = build.env("MACOSX_DEPLOYMENT_TARGET", MIN_MACOS).status().with_context(|| format!("cannot run {build:?}"))?;
        if !status.success() {
            bail!("the build of {id} failed ({status})");
        }
        let bin = ext.join("bin").join(t.platform);
        if fs::read_dir(&bin).map(|mut d| d.next().is_none()).unwrap_or(true) {
            bail!("the build of {id} left {} empty", rel(root, &bin));
        }
        out.push(Engine { id, bin });
    }
    Ok(out)
}

/// What a release needs at run time, as app.tar.gz, with the target's native engines. Reproducible: sorted, fixed
/// times and owners.
pub fn write_payload(root: &Path, dst: &Path, engines: &[Engine]) -> Result<(usize, usize)> {
    // A native engine's bin/ (`has_engine`: gst, dmx) is gitignored and may hold binaries for
    // other platforms or left from earlier builds: only the folders built for this target (`engines`) go in.
    let local_bins: Vec<PathBuf> = fs::read_dir(root.join("ext"))
        .map(|dir| dir.flatten().map(|e| e.path()).filter(|p| has_engine(p)).map(|p| p.join("bin")).collect())
        .unwrap_or_default();
    let mut list: Vec<(PathBuf, String)> = Vec::new();
    fn walk(dir: &Path, as_: &str, local_bins: &[PathBuf], list: &mut Vec<(PathBuf, String)>) -> Result<()> {
        for entry in fs::read_dir(dir).with_context(|| format!("read {}", dir.display()))? {
            let entry = entry?;
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            let kind = entry.file_type()?;
            // node_modules and build folders (cargo marks its target folders with CACHEDIR.TAG) never ship.
            let skip = name == "node_modules"
                || local_bins.contains(&path)
                || name.starts_with('.')
                || name == "__pycache__"
                || (kind.is_dir() && path.join("CACHEDIR.TAG").exists());
            if skip {
                continue;
            }
            let as_name = format!("{as_}/{name}");
            if kind.is_dir() {
                walk(&path, &as_name, local_bins, list)?;
            } else if kind.is_file() {
                list.push((path, as_name));
            } else if kind.is_symlink() && fs::metadata(&path).map(|m| m.is_file()).unwrap_or(false) {
                list.push((path, as_name));
            }
        }
        Ok(())
    }
    for (dir, as_) in [
        ("public", "public"),
        ("ext", "ext"),
        ("sdk/node", "sdk/node"),
        ("files/ograf/graphics", "files/ograf/graphics"), // seeded into the working folder's files/ on first start
        ("files/ograf/paper-shaders", "files/ograf/paper-shaders"), // the Paper Shaders graphics collection
    ] {
        walk(&root.join(dir), as_, &local_bins, &mut list)?;
    }
    for e in engines {
        let platform = e.bin.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        walk(&e.bin, &format!("ext/{}/bin/{platform}", e.id), &[], &mut list)?;
    }
    // `"type": "module"` for every JS file of the app, as in a checkout.
    list.push((root.join("package.json"), "package.json".into()));
    list.sort_by(|a, b| a.1.cmp(&b.1));

    let gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
    let mut tw = tar::Builder::new(gz);
    for (src, name) in &list {
        let data = fs::read(src).with_context(|| format!("read {}", src.display()))?;
        let mut h = tar::Header::new_gnu();
        h.set_size(data.len() as u64);
        h.set_mode(if is_executable(src) { 0o755 } else { 0o644 });
        h.set_mtime(0);
        h.set_uid(0);
        h.set_gid(0);
        h.set_entry_type(tar::EntryType::Regular);
        tw.append_data(&mut h, name, data.as_slice())?;
    }
    let bytes = tw.into_inner()?.finish()?;
    if let Some(dir) = dst.parent() {
        fs::create_dir_all(dir)?;
    }
    fs::write(dst, &bytes)?;
    Ok((list.len(), bytes.len()))
}

#[cfg(unix)]
fn is_executable(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    fs::metadata(p).map(|m| m.permissions().mode() & 0o111 != 0).unwrap_or(false)
}

#[cfg(not(unix))]
fn is_executable(p: &Path) -> bool {
    // No executable bit on Windows: scripts with a shebang keep theirs in the archive.
    fs::read(p).map(|b| b.starts_with(b"#!")).unwrap_or(false)
}

fn file_mode(p: &Path) -> u32 {
    if is_executable(p) { 0o755 } else { 0o644 }
}

/// Makes <name>.zip (macOS, Windows) or <name>.tar.gz (Linux: keeps the executable bit) and its .sha256.
pub fn pack(out_dir: &Path, name: &str, os: Os) -> Result<PathBuf> {
    let stage = out_dir.join(name);
    let mut entries: Vec<PathBuf> = fs::read_dir(&stage)?.filter_map(|e| e.ok().map(|e| e.path())).filter(|p| p.is_file()).collect();
    entries.sort();
    let (archive, bytes) = if os == Os::Linux {
        let gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        let mut tw = tar::Builder::new(gz);
        for p in &entries {
            let data = fs::read(p)?;
            let mut h = tar::Header::new_gnu();
            h.set_size(data.len() as u64);
            h.set_mode(file_mode(p));
            h.set_mtime(fs::metadata(p)?.modified()?.duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0));
            h.set_entry_type(tar::EntryType::Regular);
            tw.append_data(&mut h, format!("{name}/{}", p.file_name().unwrap().to_string_lossy()), data.as_slice())?;
        }
        (out_dir.join(format!("{name}.tar.gz")), tw.into_inner()?.finish()?)
    } else {
        let mut zw = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for p in &entries {
            let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated).unix_permissions(file_mode(p));
            zw.start_file(format!("{name}/{}", p.file_name().unwrap().to_string_lossy()), opts)?;
            zw.write_all(&fs::read(p)?)?;
        }
        (out_dir.join(format!("{name}.zip")), zw.finish()?.into_inner())
    };
    fs::write(&archive, &bytes)?;
    let sum = hex::encode(Sha256::digest(&bytes));
    let base = archive.file_name().unwrap().to_string_lossy().to_string();
    fs::write(archive.with_file_name(format!("{base}.sha256")), format!("{sum}  {base}\n"))?;
    Ok(archive)
}

/// Archives the staged build folders downloaded from CI artifacts, leaving only the release archives (and their
/// checksums) behind for the release job to publish.
fn pack_dir(dir: &Path) -> Result<()> {
    let mut found = 0;
    let mut names: Vec<String> = fs::read_dir(dir)?
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.starts_with("studio-agent-"))
        .collect();
    names.sort();
    for name in names {
        let Some(t) = ALL_TARGETS.iter().find(|t| name.ends_with(&format!("-{}", t.name))) else { continue };
        let archive = pack(dir, &name, t.os)?;
        println!("▸ {}", archive.file_name().unwrap().to_string_lossy());
        fs::remove_dir_all(dir.join(&name))?;
        found += 1;
    }
    if found == 0 {
        return Err(anyhow!("no staged builds found in {}", dir.display()));
    }
    Ok(())
}

fn quickstart(version: &str, t: &Target, exe: &str, engines: &[&str]) -> String {
    let run = if t.os == Os::Windows { exe.to_string() } else { format!("./{exe}") };
    let notes = match t.os {
        Os::Macos => "First start on macOS
  The app is ad-hoc signed, not notarized. If macOS refuses to open it after downloading, run once:
    xattr -d com.apple.quarantine ./studio-agent
  Prefer an app? The .dmg of the same release holds Studio Hub.app: it runs in the menu bar and opens the browser.",
        Os::Windows => "First start on Windows
  The app is not code-signed. If SmartScreen warns, choose \"More info\" → \"Run anyway\".
  Allow it through the firewall so other computers (and Zenoh clients) can reach it.",
        Os::Linux => "Linux\n  A static executable (musl): no glibc version requirements.",
    };
    let engines = match (t.os, engines.is_empty()) {
        (Os::Macos, false) => {
            let gst = if engines.contains(&"gst") { "\n  The video engine links Homebrew's GStreamer: install it once with  brew install gstreamer" } else { "" };
            format!("\nNative engines\n  Built in: {} (turn them on in Extensions). No compilers or developer tools are needed.{gst}\n", engines.join(", "))
        }
        _ => String::new(),
    };
    let line = |cmd: String, what: &str| format!("  {cmd:<34} {what}\n");
    let mut options = String::new();
    options += &line(run.clone(), "start on http://localhost:8080, Zenoh on port 7447 (WebSocket 10000, REST 8000)");
    options += &line(format!("{run} --port 8090"), "another port");
    options += &line(format!("{run} --data ./data"), "where layouts and settings are saved (default ./data)");
    options += &line(format!("{run} --files ./files"), "uploads and the bundled OGraf graphics (default ./files)");
    options += &line(format!("{run} --connect tcp/host:7447"), "link to another hub's router");
    options += &line(format!("{run} --zenoh-config zenoh.json5"), "tune Zenoh: compression, timeouts, access control");
    options += &line(format!("{run} --help"), "all options");
    format!(
        "Studio Hub {version} ({name})
One executable: the hub core, its Zenoh router (pub/sub, queryables, in-memory storage) and the app are all inside.

{options}
Then open http://localhost:8080 (or http://<this-computer>:8080 from other machines).

Extensions
  JavaScript extensions (the bundled ones) need Node.js 22 or newer: install it from nodejs.org, or put a
  node executable next to studio-agent, or set STUDIO_NODE. Compiled extensions need nothing.
{export}{engines}
Folders created next to where you start it
  data/   layouts, settings, extension state     files/  uploads and the bundled OGraf graphics (copied on first start)

{notes}
",
        name = t.name,
        export = line(format!("{run} --export-ext ./ext"), "copy the bundled extensions to customise them"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_target_has_a_unique_name_and_the_host_is_known() {
        let mut names: Vec<_> = ALL_TARGETS.iter().map(|t| t.name).collect();
        names.sort();
        names.dedup();
        assert_eq!(names.len(), ALL_TARGETS.len());
        assert!(ALL_TARGETS.iter().any(|t| t.name == host_target()), "host {} is a release target", host_target());
    }

    #[test]
    fn the_version_is_the_workspace_package_version() {
        let toml = "[workspace]\nmembers = [\".\"]\n\n[workspace.package]\nversion = \"2.3.4\"\n\n[package]\nversion = \"9.9.9\"\n";
        assert_eq!(parse_workspace_version(toml).as_deref(), Some("2.3.4"));
        assert_eq!(parse_workspace_version("[package]\nversion = \"1.0.0\"\n"), None);
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().parent().unwrap();
        assert_eq!(workspace_version(root).as_deref(), Some(env!("CARGO_PKG_VERSION")));
    }

    #[test]
    fn quickstart_names_the_zenoh_ports_and_no_nats() {
        let t = ALL_TARGETS[0];
        let q = quickstart("9.9.9", &t, "studio-agent", &["dmx", "gst"]);
        assert!(q.contains("Studio Hub 9.9.9 (macos-arm64)"));
        assert!(q.contains("7447") && q.contains("--connect tcp/host:7447"));
        assert!(!q.to_lowercase().contains("nats"));
        assert!(q.contains("Built in: dmx, gst") && q.contains("brew install gstreamer"));
        assert!(!quickstart("9.9.9", &ALL_TARGETS[1], "studio-agent", &["dmx"]).contains("brew install gstreamer"), "no GStreamer note without the video engine");
    }

    #[test]
    fn engines_are_the_extensions_that_build_a_backend_for_the_platform() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().parent().unwrap();
        assert_eq!(engines_for(root, "darwin-arm64"), ["dmx", "gst"]);
        assert_eq!(engines_for(root, "darwin-amd64"), ["dmx"]);
        let command = format!("{:?}", engine_build(&root.join("ext/gst"), "darwin-arm64"));
        assert!(command.starts_with("\"make\"") && command.ends_with("\"TARGET=darwin-arm64\""), "{command}");
    }

    #[test]
    fn the_payload_carries_only_the_engines_built_for_the_target() {
        let dir = std::env::temp_dir().join(format!("studio-payload-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let root = dir.join("root");
        for d in ["public", "sdk/node", "files/ograf/graphics", "files/ograf/paper-shaders", "ext/eng/bin/darwin-arm64", "ext/eng/bin/darwin-amd64"] {
            fs::create_dir_all(root.join(d)).unwrap();
        }
        fs::write(root.join("package.json"), b"{}").unwrap();
        fs::create_dir_all(root.join("ext/eng/engine")).unwrap();
        fs::write(root.join("ext/eng/engine/Makefile"), b"").unwrap();
        fs::write(root.join("ext/eng/bin/darwin-arm64/eng-host"), b"arm").unwrap();
        fs::write(root.join("ext/eng/bin/darwin-amd64/eng-host"), b"intel").unwrap();
        let names = |engines: &[Engine]| {
            let dst = dir.join("app.tar.gz");
            write_payload(&root, &dst, engines).unwrap();
            let mut ar = tar::Archive::new(flate2::read::GzDecoder::new(fs::File::open(&dst).unwrap()));
            ar.entries().unwrap().map(|e| e.unwrap().path().unwrap().display().to_string()).filter(|n| n.contains("/bin/")).collect::<Vec<_>>()
        };
        assert!(names(&[]).is_empty(), "no engine built: no bin/ at all");
        assert_eq!(names(&[Engine { id: "eng".into(), bin: root.join("ext/eng/bin/darwin-arm64") }]), ["ext/eng/bin/darwin-arm64/eng-host"]);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn pack_writes_the_archive_and_its_checksum() {
        let dir = std::env::temp_dir().join(format!("studio-release-test-{}", std::process::id()));
        let stage = dir.join("studio-agent-1.0.0-linux-amd64");
        fs::create_dir_all(&stage).unwrap();
        fs::write(stage.join("studio-agent"), b"exe").unwrap();
        fs::write(stage.join("QUICKSTART.txt"), b"hi").unwrap();
        pack_dir(&dir).unwrap();
        let archive = dir.join("studio-agent-1.0.0-linux-amd64.tar.gz");
        let sum = fs::read_to_string(dir.join("studio-agent-1.0.0-linux-amd64.tar.gz.sha256")).unwrap();
        assert_eq!(sum, format!("{}  studio-agent-1.0.0-linux-amd64.tar.gz\n", hex::encode(Sha256::digest(fs::read(&archive).unwrap()))));
        assert!(!stage.exists(), "the staged folder is removed");
        let mut ar = tar::Archive::new(flate2::read::GzDecoder::new(fs::File::open(&archive).unwrap()));
        let mut names: Vec<String> = ar.entries().unwrap().map(|e| e.unwrap().path().unwrap().display().to_string()).collect();
        names.sort();
        assert_eq!(names, ["studio-agent-1.0.0-linux-amd64/QUICKSTART.txt", "studio-agent-1.0.0-linux-amd64/studio-agent"]);
        fs::remove_dir_all(&dir).unwrap();
    }
}
