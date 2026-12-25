//! The Node.js a release carries beside studio-agent, so that a show machine needs nothing else for the bundled
//! extensions: the official build for the target, never committed. `.node-version` names the version (CI tests with the
//! same one) and core/release/node.sha256 pins the archives; `cargo rel node <version>` changes both. Downloads are
//! kept in core/release/.deps/ and checked against the pin at every build.

use crate::Target;
use anyhow::{Context, Result, anyhow, bail};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;

/// The program, and the licence texts of Node.js and all it contains.
pub struct Node {
    pub version: String,
    pub exe: Vec<u8>,
    pub license: String,
}

/// The folder and archive names of a target's build on nodejs.org.
fn names(version: &str, t: &Target) -> (String, String) {
    let folder = format!("node-v{version}-{}", t.node);
    let archive = format!("{folder}.{}", if t.exe().ends_with(".exe") { "zip" } else { "tar.gz" });
    (folder, archive)
}

fn pins(root: &Path) -> PathBuf {
    root.join("core").join("release").join("node.sha256")
}

/// The sha256 of a file in the format of sha256sum (nodejs.org's SHASUMS256.txt, node.sha256).
fn sum_of<'a>(sums: &'a str, file: &str) -> Option<&'a str> {
    sums.lines().find_map(|l| l.split_once("  ").filter(|(_, name)| *name == file).map(|(sum, _)| sum))
}

fn version(root: &Path) -> Result<String> {
    studio_dev::node_version(root).ok_or_else(|| anyhow!("no version in .node-version"))
}

/// The target's Node.js, downloaded unless it is there already.
pub fn fetch(root: &Path, t: &Target) -> Result<Node> {
    let version = version(root)?;
    let (folder, file) = names(&version, t);
    let sums = fs::read_to_string(pins(root)).context("core/release/node.sha256")?;
    let sum = sum_of(&sums, &file).ok_or_else(|| anyhow!("core/release/node.sha256 has no {file}: cargo rel node {version}"))?;
    let deps = root.join("core").join("release").join(".deps");
    fs::create_dir_all(&deps)?;
    fs::write(deps.join("CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n# Node.js for the releases (core/release/src/node.rs)\n")?;
    let archive = deps.join(&file);
    let matches = |bytes: &[u8]| hex::encode(Sha256::digest(bytes)) == sum;
    let bytes = match fs::read(&archive) {
        Ok(bytes) if matches(&bytes) => bytes,
        _ => {
            let part = deps.join(format!("{file}.part"));
            println!("▸ downloading {file}");
            download(&format!("https://nodejs.org/dist/v{version}/{file}"), &part)?;
            let bytes = fs::read(&part)?;
            if !matches(&bytes) {
                let _ = fs::remove_file(&part);
                bail!("{file} is not the one core/release/node.sha256 pins");
            }
            fs::rename(&part, &archive)?;
            bytes
        }
    };
    let (exe, license) = if file.ends_with(".zip") { from_zip(&bytes, &folder) } else { from_tar(&bytes, &folder) }.with_context(|| format!("unpack {file}"))?;
    Ok(Node { version, exe, license })
}

/// Downloads to a file, going on where an earlier try stopped, and starting over a connection that has stalled.
fn download(url: &str, to: &Path) -> Result<()> {
    let status = Command::new("curl")
        .args(["-fL", "--progress-bar", "--connect-timeout", "20", "--speed-limit", "1000", "--speed-time", "30"])
        .args(["--retry", "8", "--retry-all-errors", "--retry-delay", "2", "-C", "-", "-o"])
        .arg(to)
        .arg(url)
        .status()
        .context("cannot run curl")?;
    if !status.success() {
        bail!("{url} was not downloaded ({status}); the next build goes on with what there is");
    }
    Ok(())
}

fn from_tar(bytes: &[u8], folder: &str) -> Result<(Vec<u8>, String)> {
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(bytes));
    let (exe, license) = (format!("{folder}/bin/node"), format!("{folder}/LICENSE"));
    let (mut found_exe, mut found_license) = (None, None);
    for entry in archive.entries()? {
        let mut entry = entry?;
        let path = entry.path()?.to_string_lossy().into_owned();
        if path == exe {
            let mut out = Vec::with_capacity(entry.size() as usize);
            entry.read_to_end(&mut out)?;
            found_exe = Some(out);
        } else if path == license {
            let mut out = String::new();
            entry.read_to_string(&mut out)?;
            found_license = Some(out);
        }
        if found_exe.is_some() && found_license.is_some() {
            break;
        }
    }
    Ok((found_exe.ok_or_else(|| anyhow!("no {exe}"))?, found_license.ok_or_else(|| anyhow!("no {license}"))?))
}

fn from_zip(bytes: &[u8], folder: &str) -> Result<(Vec<u8>, String)> {
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes))?;
    let mut exe = Vec::new();
    archive.by_name(&format!("{folder}/node.exe"))?.read_to_end(&mut exe)?;
    let mut license = String::new();
    archive.by_name(&format!("{folder}/LICENSE"))?.read_to_string(&mut license)?;
    Ok((exe, license))
}

/// `cargo rel node <version>`: makes that the pinned version, with the checksums nodejs.org publishes for it.
pub fn pin(root: &Path, version: &str, targets: &[Target]) -> Result<()> {
    let version = version.trim_start_matches('v');
    let url = format!("https://nodejs.org/dist/v{version}/SHASUMS256.txt");
    let out = Command::new("curl").args(["-fsSL", "--retry", "3", &url]).output().context("cannot run curl")?;
    if !out.status.success() {
        bail!("{url}: {}", String::from_utf8_lossy(&out.stderr).trim());
    }
    let sums = String::from_utf8(out.stdout)?;
    let mut lines = targets
        .iter()
        .map(|t| {
            let (_, file) = names(version, t);
            sum_of(&sums, &file).map(|sum| format!("{sum}  {file}")).ok_or_else(|| anyhow!("Node.js {version} has no {file}"))
        })
        .collect::<Result<Vec<_>>>()?;
    lines.sort_by(|a, b| a[64..].cmp(&b[64..]));
    fs::write(pins(root), lines.join("\n") + "\n")?;
    fs::write(root.join(".node-version"), format!("{version}\n"))?;
    println!("▸ Node.js {version}: .node-version, core/release/node.sha256");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ALL_TARGETS;

    #[test]
    fn every_target_has_a_pinned_node_of_the_pinned_version() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(2).unwrap();
        let version = version(root).unwrap();
        let sums = fs::read_to_string(pins(root)).unwrap();
        for t in ALL_TARGETS {
            let (_, file) = names(&version, t);
            assert_eq!(sum_of(&sums, &file).map(str::len), Some(64), "{file}");
        }
        assert_eq!(sums.lines().count(), ALL_TARGETS.len(), "no other version is left in it");
    }

    #[test]
    fn the_program_and_the_licences_come_out_of_both_kinds_of_archive() {
        let files: [(&str, &[u8]); 3] = [("node-v1/README.md", b"no"), ("node-v1/bin/node", b"\x7fELF"), ("node-v1/LICENSE", b"MIT")];
        let mut tw = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
        for (name, data) in files {
            let mut h = tar::Header::new_gnu();
            h.set_size(data.len() as u64);
            h.set_mode(0o755);
            tw.append_data(&mut h, name, data).unwrap();
        }
        let tar = tw.into_inner().unwrap().finish().unwrap();
        assert_eq!(from_tar(&tar, "node-v1").unwrap(), (b"\x7fELF".to_vec(), "MIT".to_string()));
        assert!(from_tar(&tar, "node-v2").is_err());

        let mut zw = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (name, data) in [("node-v1/node.exe", b"MZ".as_slice()), ("node-v1/LICENSE", b"MIT")] {
            zw.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
            std::io::Write::write_all(&mut zw, data).unwrap();
        }
        assert_eq!(from_zip(&zw.finish().unwrap().into_inner(), "node-v1").unwrap(), (b"MZ".to_vec(), "MIT".to_string()));
    }
}
