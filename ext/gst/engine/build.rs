//! The engine's self-description (src/describe.rs): the extension folder (`..`) as `sdk/node/describe-bundle.mjs`
//! renders it, which takes Node. Without Node the engine builds anyway, without a description, and says so.
use std::path::{Path, PathBuf};
use std::process::Command;

/// Top-level folders that are not part of what a station loads (sdk/node/describe.js `NOT_UI`).
const NOT_UI: [&str; 5] = ["engine", "bin", "test", "third_party", "target"];

fn main() {
    let ext = Path::new(env!("CARGO_MANIFEST_DIR")).parent().expect("ext/gst").to_path_buf();
    let sdk = ext.join("../../sdk/node");
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("description.json");
    for f in ["describe-bundle.mjs", "describe.js"] {
        println!("cargo:rerun-if-changed={}", sdk.join(f).display());
    }
    if let Ok(entries) = std::fs::read_dir(&ext) {
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if !name.starts_with('.') && !NOT_UI.contains(&name.as_str()) {
                println!("cargo:rerun-if-changed={}", e.path().display());
            }
        }
    }
    let made = Command::new("node").arg(sdk.join("describe-bundle.mjs")).arg(&ext).arg("--json").arg(&out).status();
    if !made.is_ok_and(|s| s.success()) {
        println!("cargo:warning=node could not render the extension's description: the engine will not describe itself");
        std::fs::write(&out, "{}").unwrap();
    }
}
