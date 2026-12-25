//! The payload a release executable carries.
use std::path::{Path, PathBuf};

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
