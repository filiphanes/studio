//! How an extension backend is started. The manifest's "backend" is one of:
//!
//!   "backend.js"                       Node (.js .mjs .cjs) through sdk/node/host.js: the classic ctx API
//!   "bin/driver"                       any executable inside the extension folder
//!   { "command": "bin/driver" | "deno" | { "darwin-arm64": "bin/drv-mac", "windows": "bin/drv.exe", … },
//!     "args": ["--fast"], "entry": "main.ts" }
//!
//! A command with a path separator is relative to the extension folder; a bare name is looked up on PATH.
//! Platform keys: <os>-<arch> and <os> (os: darwin|macos, linux, windows; arch: arm64, amd64), then "*".
use crate::config::Config;
use anyhow::{Result, anyhow, bail};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[derive(Debug, Clone)]
pub struct LaunchSpec {
    pub runtime: &'static str,
    pub path: PathBuf,
    pub args: Vec<String>,
    /// The script or executable inside the extension (never served over HTTP).
    pub entry: PathBuf,
}

pub fn goos() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        o => o,
    }
}

pub fn goarch() -> &'static str {
    match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "amd64",
        a => a,
    }
}

fn platform_keys() -> Vec<String> {
    let (os, arch) = (goos(), goarch());
    let mut keys = vec![format!("{os}-{arch}")];
    if os == "darwin" {
        keys.push(format!("macos-{arch}"));
    }
    keys.push(os.to_string());
    if os == "darwin" {
        keys.push("macos".into());
    }
    keys.push("*".into());
    keys
}

/// rel resolved against dir; anything outside it is refused.
fn inside(dir: &Path, rel: &str) -> Result<PathBuf> {
    let mut out = dir.to_path_buf();
    for c in Path::new(&rel.replace('\\', "/")).components() {
        match c {
            std::path::Component::Normal(s) => out.push(s),
            std::path::Component::CurDir => {}
            _ => bail!("{rel:?} is outside the extension folder"),
        }
    }
    if out == dir {
        bail!("{rel:?} is outside the extension folder");
    }
    Ok(out)
}

pub fn resolve_backend(cfg: &Config, dir: &Path, backend: &Value) -> Result<LaunchSpec> {
    if let Some(entry) = backend.as_str() {
        if entry.is_empty() {
            bail!(r#""backend" is empty"#);
        }
        return script_spec(cfg, dir, entry, Vec::new());
    }
    let Some(obj) = backend.as_object() else { bail!(r#""backend" must be a file name or {{ "command", "args" }}"#) };
    let args: Vec<String> = obj.get("args").and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect()).unwrap_or_default();
    let entry = obj.get("entry").and_then(Value::as_str).unwrap_or("");
    let command = match obj.get("command") {
        None | Some(Value::Null) => {
            if entry.is_empty() {
                bail!(r#""backend" needs a "command" or an "entry""#);
            }
            return script_spec(cfg, dir, entry, args);
        }
        Some(Value::String(s)) => s.clone(),
        Some(Value::Object(by)) => platform_keys()
            .iter()
            .find_map(|k| by.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(String::from))
            .ok_or_else(|| anyhow!("no backend command for {}-{}", goos(), goarch()))?,
        _ => bail!(r#""backend.command" must be a string or a map of platforms"#),
    };
    let mut spec = LaunchSpec { runtime: "exec", path: PathBuf::new(), args, entry: PathBuf::new() };
    if command.contains('/') || command.contains('\\') {
        let mut abs = inside(dir, &command)?;
        if cfg!(windows) && abs.extension().is_none() && abs.with_extension("exe").exists() {
            abs = abs.with_extension("exe");
        }
        if !abs.exists() {
            bail!("backend not found: {command}");
        }
        spec.path = abs.clone();
        spec.entry = abs;
    } else {
        spec.path = which(&command).ok_or_else(|| anyhow!("{command:?} not found on PATH"))?;
    }
    if !entry.is_empty() {
        let abs = inside(dir, entry)?;
        spec.args.insert(0, abs.to_string_lossy().into_owned());
        spec.entry = abs;
    }
    Ok(spec)
}

fn script_spec(cfg: &Config, dir: &Path, entry: &str, args: Vec<String>) -> Result<LaunchSpec> {
    let abs = inside(dir, entry)?;
    if !abs.is_file() {
        bail!("backend not found: {entry}");
    }
    let ext = abs.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    if matches!(ext.as_str(), "js" | "mjs" | "cjs") {
        let node = find_node(cfg.node_bin.as_deref())?;
        let host = cfg.root.join("sdk").join("node").join("host.js");
        // zenoh-ts imports its key-expression WebAssembly as an ES module: unflagged since Node 24, behind a flag
        // before; the experimental warning it prints is noise in the backend's log.
        let mut a = vec!["--disable-warning=ExperimentalWarning".to_string()];
        if node_major(&node) < 24 {
            a.push("--experimental-wasm-modules".into());
        }
        a.push(host.to_string_lossy().into_owned());
        a.extend(args);
        return Ok(LaunchSpec { runtime: "node", path: node, args: a, entry: abs });
    }
    Ok(LaunchSpec { runtime: "exec", path: abs.clone(), args, entry: abs })
}

fn which(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        let p = dir.join(name);
        if p.is_file() {
            return Some(p);
        }
        if cfg!(windows) {
            let exe = p.with_extension("exe");
            if exe.is_file() {
                return Some(exe);
            }
        }
    }
    None
}

/// The configured node (STUDIO_NODE), one next to the hub executable, or node on PATH.
pub fn find_node(configured: Option<&str>) -> Result<PathBuf> {
    if let Some(c) = configured.filter(|c| !c.is_empty()) {
        return Ok(PathBuf::from(c));
    }
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    if let Ok(exe) = std::env::current_exe() {
        if let Some(d) = exe.parent() {
            for p in [d.join(name), d.join("node").join("bin").join(name), d.join("node").join(name)] {
                if p.is_file() {
                    return Ok(p);
                }
            }
        }
    }
    which("node").ok_or_else(|| anyhow!("Node.js is needed for JavaScript extensions: install Node 22+ or set STUDIO_NODE"))
}

fn node_major(node: &Path) -> u32 {
    static MAJOR: OnceLock<u32> = OnceLock::new();
    *MAJOR.get_or_init(|| {
        std::process::Command::new(node)
            .arg("--version")
            .output()
            .ok()
            .and_then(|o| String::from_utf8(o.stdout).ok())
            .and_then(|v| v.trim().trim_start_matches('v').split('.').next().and_then(|m| m.parse().ok()))
            .unwrap_or(24)
    })
}
