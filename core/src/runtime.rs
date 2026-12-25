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

#[derive(Debug, Clone)]
pub struct LaunchSpec {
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
    let mut spec = LaunchSpec { path: PathBuf::new(), args, entry: PathBuf::new() };
    if command.contains('/') || command.contains('\\') {
        let mut abs = inside(dir, &command)?;
        if cfg!(windows) && abs.extension().is_none() && abs.with_extension("exe").exists() {
            abs = abs.with_extension("exe");
        }
        if !abs.exists() {
            bail!("backend not found: {command}{}", how_to_build(cfg, dir));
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
        let mut a = vec![host.to_string_lossy().into_owned()];
        a.extend(args);
        return Ok(LaunchSpec { path: node, args: a, entry: abs });
    }
    Ok(LaunchSpec { path: abs.clone(), args, entry: abs })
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

/// What to do about a native backend that is not there: an engine/Makefile builds it, in a checkout. A release carries
/// the engines there are for its platform.
fn how_to_build(cfg: &Config, dir: &Path) -> String {
    let id = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    if !dir.join("engine").join("Makefile").is_file() {
        String::new()
    } else if cfg.root.join("core").join("Cargo.toml").is_file() {
        format!(". Build it with: cargo engines {id}")
    } else {
        format!(". This release carries no {id} engine for {}-{}; a checkout of the source can build it", goos(), goarch())
    }
}

/// The oldest Node.js the extensions run on (`engines` in package.json): the first with `registerHooks`, which gives
/// backends the hub's modules by name (sdk/node/names.js).
const MIN_NODE: (u32, u32) = (22, 15);

/// The node for the JavaScript extensions: the configured one (STUDIO_NODE), or else the first that works of the one
/// beside the hub executable, which a release carries, and the one on PATH. The one beside it may not run here (the
/// Linux build needs glibc), so each is asked for its version, once in the life of the hub.
pub fn find_node(configured: Option<&str>) -> Result<PathBuf> {
    static FOUND: std::sync::Mutex<Option<(Option<String>, PathBuf)>> = std::sync::Mutex::new(None);
    let configured = configured.filter(|c| !c.is_empty());
    let mut found = FOUND.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((for_, node)) = found.as_ref()
        && for_.as_deref() == configured
        && (node.is_file() || configured.is_some())
    {
        return Ok(node.clone());
    }
    let beside = std::env::current_exe().ok().and_then(|exe| Some(exe.parent()?.join(if cfg!(windows) { "node.exe" } else { "node" }))).filter(|p| p.is_file());
    let candidates = match configured {
        Some(c) => vec![PathBuf::from(c)],
        None => [beside, which("node")].into_iter().flatten().collect(),
    };
    let node = first_usable(&candidates)?;
    *found = Some((configured.map(String::from), node.clone()));
    Ok(node)
}

fn first_usable(candidates: &[PathBuf]) -> Result<PathBuf> {
    let mut unusable = Vec::new();
    for node in candidates {
        let version = std::process::Command::new(node).arg("--version").stdin(std::process::Stdio::null()).output();
        let text = version.map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default();
        let version = text.strip_prefix('v').and_then(|v| {
            let mut parts = v.split('.').map(|p| p.parse::<u32>().ok());
            Some((parts.next()??, parts.next()??))
        });
        match version {
            Some(version) if version >= MIN_NODE => return Ok(node.clone()),
            Some(_) => unusable.push(format!("{} is {text}", node.display())),
            None => unusable.push(format!("{} does not run", node.display())),
        }
    }
    let found = if unusable.is_empty() { "none was found".to_string() } else { unusable.join(", ") };
    bail!("JavaScript extensions need Node.js {}.{} or newer, and {found}: install one (nodejs.org), or name it in STUDIO_NODE", MIN_NODE.0, MIN_NODE.1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_oldest_node_is_the_one_package_json_names() {
        let package: Value = serde_json::from_str(include_str!("../../package.json")).unwrap();
        assert_eq!(package["engines"]["node"], format!(">={}.{}", MIN_NODE.0, MIN_NODE.1));
    }

    #[cfg(unix)]
    #[test]
    fn a_node_that_is_too_old_or_does_not_run_is_passed_over() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("studio-node-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let node = |name: &str, script: &str| {
            let path = dir.join(name);
            std::fs::write(&path, format!("#!/bin/sh\n{script}\n")).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            path
        };
        let (old, broken, good) = (node("old", "echo v22.14.0"), node("broken", "exit 127"), node("good", "echo v22.15.0"));
        assert_eq!(first_usable(&[broken.clone(), old.clone(), good.clone()]).unwrap(), good);
        let error = first_usable(&[broken, old]).unwrap_err().to_string();
        assert!(error.contains("broken does not run") && error.contains("old is v22.14.0") && error.contains("STUDIO_NODE"), "{error}");
        assert!(first_usable(&[]).unwrap_err().to_string().contains("none was found"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
