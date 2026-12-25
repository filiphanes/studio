//! The gst engine's browser source as an extension of its own (`gst-page`), for the user's extensions folder: Chromium
//! is several times the size of everything else, and only a show with web pages in its video needs it.
//!
//!   cargo rel page                  this machine's, → dist/release/gst-page-<version>-<target>.tar.xz (Windows: .zip)
//!
//! Its Makefile (ext/gst/engine/page) builds it into a folder of the package's own: the installed one may be on air.

use crate::licenses::{Part, crates, render, runtimes};
use crate::{ALL_TARGETS, LICENSE, MIN_MACOS, NOTICES, host_target, pack, rel};
use anyhow::{Context, Result, anyhow, bail};
use std::fs;
use std::path::{Path, PathBuf};

/// The extension's id, and the folder in the archive: it is unpacked into the extensions folder.
const ID: &str = "gst-page";

pub fn package(root: &Path, out_dir: &Path, version: &str) -> Result<PathBuf> {
    let t = ALL_TARGETS.iter().find(|t| t.name == host_target()).ok_or_else(|| anyhow!("no releases for this machine"))?;
    let source = root.join("ext/gst/engine/page");
    let stage = source.join(".target/package");
    let _ = fs::remove_dir_all(&stage);
    let bin = format!("bin/{}", t.platform);
    // Relative, as a drive letter's colon would end the name of a make target.
    let made = studio_dev::make(&source).arg(format!("DEST=.target/package/{bin}")).env("MACOSX_DEPLOYMENT_TARGET", MIN_MACOS).status().context("cannot run make")?;
    if !made.success() {
        bail!("the build of {ID} failed ({made})");
    }

    let mut manifest: serde_json::Value = serde_json::from_slice(&fs::read(source.join("manifest.json"))?).context("manifest.json")?;
    manifest["version"] = version.into();
    // The engine and the program speak a protocol without versions: only those of one release go together.
    manifest["hub"] = format!("={version}").into();
    fs::write(stage.join("manifest.json"), serde_json::to_string_pretty(&manifest)? + "\n")?;
    fs::copy(root.join("LICENSE"), stage.join(LICENSE))?;
    let linked = [runtimes(t), crates(&source.join("Cargo.toml"), ID, t.triple)?].concat();
    let groups = [(format!("Linked into {ID}"), linked), (format!("Beside {ID}, in {bin}"), vec![chromium(&source)?])];
    fs::write(stage.join(NOTICES), render(root, version, t.name, &groups)?)?;

    fs::create_dir_all(out_dir)?;
    let archive = pack(&stage, ID, &out_dir.join(format!("{ID}-{version}-{}", t.name)), t.os)?;
    println!("  → {} ({:.1} MB)", rel(root, &archive), fs::metadata(&archive)?.len() as f64 / 1e6);
    fs::remove_dir_all(&stage)?;
    Ok(archive)
}

/// CEF, whose licence is only at the top of its headers. Those of Chromium's parts are in the CREDITS.html beside it.
fn chromium(source: &Path) -> Result<Part> {
    let out = studio_dev::make(source).args(["-s", "--no-print-directory", "cef"]).output().context("cannot run make")?;
    let folder = String::from_utf8(out.stdout)?.trim().to_string();
    let header = source.join(&folder).join("include/cef_app.h");
    let text = licence_of(&fs::read_to_string(&header).with_context(|| format!("read {}", header.display()))?);
    if !text.contains("Redistribution") {
        bail!("no licence at the top of {}", header.display());
    }
    Ok(Part {
        name: format!("Chromium Embedded Framework {} with Chromium, whose parts are listed in CREDITS.html", folder.split('/').nth(1).unwrap_or_default()),
        license: "BSD-3-Clause".into(),
        source: "https://github.com/chromiumembedded/cef".into(),
        copyright: Vec::new(),
        texts: vec![text],
    })
}

/// The comment that a header begins with, up to the line of dashes under the licence.
fn licence_of(header: &str) -> String {
    header.lines().map_while(|l| l.strip_prefix("//")).take_while(|l| !l.starts_with(" ---")).map(|l| l.strip_prefix(' ').unwrap_or(l)).collect::<Vec<_>>().join("\n")
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_licence_of_a_header_ends_at_the_dashes() {
        assert_eq!(super::licence_of("// Copyright\r\n//\r\n//    * Redistribution\r\n// -----\r\n// More\r\n#ifndef X\r\n"), "Copyright\n\n   * Redistribution");
    }
}
