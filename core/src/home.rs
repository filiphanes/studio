//! Files shipped with the app, and the payload a release executable carries.
use std::path::{Path, PathBuf};

/// The folders of files/ that ship with the app (core/release packs the same ones). Everything else there is the show's:
/// its songs, Bibles and media stay where they are.
const BUNDLED: [&str; 2] = ["ograf/graphics", "ograf/paper-shaders"];

/// Copies the files shipped with the app from src into the files folder dst without overwriting, once per build (a
/// hidden marker records which). A no-op when src is dst (running from a checkout).
pub fn seed_files(src: &Path, dst: &Path, id: &str) -> std::io::Result<usize> {
    let (a, b) = (std::path::absolute(src)?, std::path::absolute(dst)?);
    if a == b || !src.exists() {
        return Ok(0);
    }
    let marker = dst.join(".seeded");
    if std::fs::read_to_string(&marker).is_ok_and(|s| s.trim() == id) {
        return Ok(0);
    }
    fn walk(from: &Path, to: &Path, n: &mut usize) -> std::io::Result<()> {
        for e in std::fs::read_dir(from)?.flatten() {
            let name = e.file_name();
            if name.to_string_lossy().starts_with('.') {
                continue;
            }
            let (s, d) = (e.path(), to.join(&name));
            let ft = e.file_type()?;
            if ft.is_dir() {
                walk(&s, &d, n)?;
            } else if ft.is_file() && !d.exists() {
                std::fs::create_dir_all(to)?;
                std::fs::copy(&s, &d)?;
                *n += 1;
            }
        }
        Ok(())
    }
    let mut n = 0;
    for dir in BUNDLED.iter().filter(|dir| src.join(dir).is_dir()) {
        walk(&src.join(dir), &dst.join(dir), &mut n)?;
    }
    std::fs::create_dir_all(dst)?;
    std::fs::write(marker, format!("{id}\n"))?;
    Ok(n)
}

/// The embedded app.tar.gz (`--features payload`), or None when running from a checkout.
#[cfg(feature = "payload")]
pub static ARCHIVE: Option<&[u8]> = Some(include_bytes!("../payload/app.tar.gz"));
#[cfg(not(feature = "payload"))]
pub static ARCHIVE: Option<&[u8]> = None;

/// Extracts the archive into <cache_base>/<version>-<hash> once and returns that folder.
pub fn unpack(cache_base: &Path, version: &str) -> anyhow::Result<PathBuf> {
    use sha2::{Digest, Sha256};
    let archive = ARCHIVE.ok_or_else(|| anyhow::anyhow!("no embedded app"))?;
    let sum = hex::encode(&Sha256::digest(archive)[..6]);
    let root = cache_base.join(format!("{version}-{sum}"));
    if root.join(".complete").exists() {
        return Ok(root);
    }
    let tmp = PathBuf::from(format!("{}.tmp-{}", root.display(), std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    let result = (|| -> anyhow::Result<()> {
        // unpack_in creates an entry's folders below the destination, not the destination itself.
        std::fs::create_dir_all(&tmp)?;
        let mut ar = tar::Archive::new(flate2::read::GzDecoder::new(archive));
        for entry in ar.entries()? {
            let mut entry = entry?;
            let path = entry.path()?.into_owned();
            if path.is_absolute() || path.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
                anyhow::bail!("bad path in payload: {}", path.display());
            }
            entry.unpack_in(&tmp)?;
        }
        std::fs::write(tmp.join(".complete"), crate::persist::now_iso())?;
        Ok(())
    })();
    if let Err(e) = result {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(e);
    }
    if std::fs::rename(&tmp, &root).is_err() {
        let _ = std::fs::remove_dir_all(&tmp); // another process won the race
        if !root.join(".complete").exists() {
            anyhow::bail!("could not unpack the app into {}", root.display());
        }
    }
    Ok(root)
}

/// Copies a tree without overwriting (--export-ext).
pub fn copy_tree(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for e in std::fs::read_dir(src)?.flatten() {
        let (s, d) = (e.path(), dst.join(e.file_name()));
        if e.file_type()?.is_dir() {
            copy_tree(&s, &d)?;
        } else if !d.exists() {
            std::fs::copy(&s, &d)?;
        }
    }
    Ok(())
}
