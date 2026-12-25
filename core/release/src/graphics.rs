//! The graphics pack (ograf/), as a download of its own that is unpacked into the show's files/: the app runs without it,
//! and a show may have only its own graphics.
//!
//!   cargo rel graphics              for every platform, → dist/release/graphics-<version>.zip

use crate::licenses::{Map, render, repository_parts};
use crate::{LICENSE, NOTICES, Os, pack, rel, repo_files};
use anyhow::{Context, Result};
use std::fs;
use std::path::{Path, PathBuf};

/// Its folder in the repository, and in the archive: files/ograf of a show.
const TOP: &str = "ograf";
pub const FOLDER: &str = "ograf/";

pub fn package(root: &Path, out_dir: &Path, version: &str) -> Result<PathBuf> {
    fs::create_dir_all(out_dir)?;
    let stage = out_dir.join(".graphics");
    let _ = fs::remove_dir_all(&stage);
    for file in repo_files(root, &[FOLDER])? {
        let to = stage.join(&file[FOLDER.len()..]);
        fs::create_dir_all(to.parent().unwrap_or(&stage))?;
        fs::copy(root.join(&file), &to).with_context(|| file.clone())?;
    }
    // Beside the graphics: files/ograf is the show's, and has its media too.
    let graphics = stage.join("graphics");
    fs::copy(root.join("LICENSE"), graphics.join(LICENSE))?;
    let parts = repository_parts(root, &Map::read(root)?, |file| file.starts_with(FOLDER));
    fs::write(graphics.join(NOTICES), render(root, version, "the graphics pack", &[("In the graphics pack".into(), parts)])?)?;

    // A .zip opens on every system.
    let archive = pack(&stage, TOP, &out_dir.join(format!("graphics-{version}")), Os::Windows)?;
    println!("  → {} ({:.1} MB)", rel(root, &archive), fs::metadata(&archive)?.len() as f64 / 1e6);
    fs::remove_dir_all(&stage)?;
    Ok(archive)
}
