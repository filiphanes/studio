//! What the developer's commands (main.rs) and the release tool (core/release) both need to know about a checkout:
//! where it is, which Node.js it is made for, and how its native engines are built.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

pub fn die(msg: impl std::fmt::Display) -> ! {
    eprintln!("✖ {msg}");
    std::process::exit(1);
}

/// The project folder: the working folder, which must hold core/Cargo.toml and public/index.html.
pub fn project_root() -> PathBuf {
    let root = std::env::current_dir().unwrap_or_else(|e| die(e));
    if !root.join("core").join("Cargo.toml").exists() || !root.join("public").join("index.html").exists() {
        die("run this from the project folder");
    }
    root
}

/// The Node.js that CI tests with and the releases carry (.node-version, which version managers read too).
pub fn node_version(root: &Path) -> Option<String> {
    Some(fs::read_to_string(root.join(".node-version")).ok()?.trim().trim_start_matches('v').to_string()).filter(|v| !v.is_empty())
}

/// This machine as an extension's manifest names it: `<os>-<arch>`, for example darwin-arm64.
pub fn platform() -> String {
    let os = if cfg!(target_os = "macos") { "darwin" } else { std::env::consts::OS };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "amd64",
        a => a,
    };
    format!("{os}-{arch}")
}

/// Whether an extension folder has a native engine: an engine/Makefile builds it.
pub fn has_engine(ext: &Path) -> bool {
    ext.join("engine").join("Makefile").is_file()
}

/// The ids of the extensions with a native engine.
pub fn engines(root: &Path) -> Vec<String> {
    let mut ids: Vec<String> = fs::read_dir(root.join("ext"))
        .map(|dir| dir.flatten().filter(|e| has_engine(&e.path())).map(|e| e.file_name().to_string_lossy().into_owned()).collect())
        .unwrap_or_default();
    ids.sort();
    ids
}

/// `make` in the folder of an engine's Makefile. Its default goal builds the engine and installs it into
/// bin/<platform>/; `check` only looks for what the build needs.
pub fn make(dir: &Path) -> Command {
    let mut c = Command::new("make");
    c.arg("-C").arg(dir);
    c
}

/// The command that builds an extension's engine for a platform.
pub fn engine_build(ext: &Path, platform: &str) -> Command {
    let jobs = std::thread::available_parallelism().map_or(4, |n| n.get());
    let mut c = make(&ext.join("engine"));
    c.arg(format!("-j{jobs}")).arg(format!("TARGET={platform}"));
    c
}

/// The `major.minor.patch` in a program's version output ("v26.15.1", "rustc 1.92.0 (…)"), missing parts as 0.
pub fn parse_version(text: &str) -> Option<[u32; 3]> {
    let start = text.find(|c: char| c.is_ascii_digit())?;
    let number: String = text[start..].chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
    let mut parts = number.split('.').map(|p| p.parse::<u32>().unwrap_or(0));
    Some([parts.next()?, parts.next().unwrap_or(0), parts.next().unwrap_or(0)])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(2).unwrap().to_path_buf()
    }

    #[test]
    fn versions_are_read_from_what_programs_print() {
        assert_eq!(parse_version("v26.15.1\n"), Some([26, 15, 1]));
        assert_eq!(parse_version("rustc 1.92.0 (ded5c06cf 2026-01-01)"), Some([1, 92, 0]));
        assert_eq!(parse_version("1.85"), Some([1, 85, 0]));
        assert_eq!(parse_version("none"), None);
    }

    #[test]
    fn the_engines_are_the_extensions_with_a_makefile() {
        assert_eq!(engines(&root()), ["dmx", "gst"]);
        let command = format!("{:?}", engine_build(&root().join("ext/gst"), "darwin-arm64"));
        assert!(command.starts_with("\"make\"") && command.ends_with("\"TARGET=darwin-arm64\""), "{command}");
    }

    #[test]
    fn the_pinned_node_is_one_the_extensions_run_on() {
        let pinned = node_version(&root()).and_then(|v| parse_version(&v)).expect(".node-version");
        let engines = fs::read_to_string(root().join("package.json")).unwrap();
        let oldest = engines.split("\"node\": \">=").nth(1).and_then(parse_version).expect("engines.node in package.json");
        assert!(pinned >= oldest, "{pinned:?} is older than {oldest:?}");
    }
}
