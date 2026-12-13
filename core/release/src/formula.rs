//! The Homebrew formula (Formula/studio-agent.rb) installs the release executable of each platform. Its version and
//! the sha256 of every archive are refreshed from the built archives:
//!
//!   cargo rel formula               dist/release → Formula/studio-agent.rb
//!   cargo rel formula release       the archives the release job packed
//!
//! The release workflow runs it after publishing a release and commits the result, so the checked-in formula
//! always describes the latest release.

use crate::{ALL_TARGETS, Os, Target};
use anyhow::{Result, bail};
use sha2::{Digest, Sha256};
use std::path::Path;

/// The release archive of one target, as `pack` makes it.
pub fn archive_name(version: &str, t: &Target) -> String {
    if t.os == Os::Linux { format!("studio-agent-{version}-{}.tar.gz", t.name) } else { format!("studio-agent-{version}-{}.zip", t.name) }
}

/// Identifies a target's archive in the formula, whatever its version.
fn archive_suffix(t: &Target) -> String {
    if t.os == Os::Linux { format!("-{}.tar.gz", t.name) } else { format!("-{}.zip", t.name) }
}

fn target_of_archive(name: &str) -> Option<&'static Target> {
    ALL_TARGETS.iter().find(|t| t.os != Os::Windows && name.ends_with(&archive_suffix(t)))
}

/// Rewrites the version line and, for every archive present in `dir`, the url and sha256 of its platform block.
/// A target with no archive keeps its lines (a host-only build).
pub fn update_formula(formula: &Path, dir: &Path, version: &str) -> Result<()> {
    let src = std::fs::read_to_string(formula)?;
    let mut lines: Vec<String> = src.split('\n').map(String::from).collect();
    let mut updated = 0;
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i].clone();
        let trimmed = line.trim();
        let indent = &line[..line.len() - line.trim_start().len()];
        if trimmed.starts_with("version \"") {
            lines[i] = format!("{indent}version \"{version}\"");
            i += 1;
            continue;
        }
        if !trimmed.starts_with("url \"https://github.com/") {
            i += 1;
            continue;
        }
        let url = trimmed.trim_start_matches("url \"").trim_end_matches('"');
        let Some(t) = target_of_archive(url.rsplit('/').next().unwrap_or("")) else {
            i += 1;
            continue;
        };
        let archive = archive_name(version, t);
        let bytes = match std::fs::read(dir.join(&archive)) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                println!("▸ formula: no {archive}, leaving {} as it is", t.name);
                i += 1;
                continue;
            }
            Err(e) => return Err(e.into()),
        };
        let sha = hex::encode(Sha256::digest(&bytes));
        // Keep the URL's shape but name this version: .../download/v<version>/<archive>.
        let base = match url.find("/download/") {
            Some(at) => format!("{}v{version}/", &url[..at + "/download/".len()]),
            None => url[..url.rfind('/').map_or(0, |p| p + 1)].to_string(),
        };
        lines[i] = format!("{indent}url \"{base}{archive}\"");
        let sha_line = format!("{indent}sha256 \"{sha}\"");
        if i + 1 < lines.len() && lines[i + 1].trim().starts_with("sha256 \"") {
            lines[i + 1] = sha_line;
        } else {
            lines.insert(i + 1, sha_line);
        }
        i += 2;
        updated += 1;
    }
    if updated == 0 {
        bail!("no studio-agent-{version} archive in {}", dir.display());
    }
    std::fs::write(formula, lines.join("\n"))?;
    println!("▸ formula: {updated} archives → {}", formula.display());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_formula_names_the_new_version_and_its_checksums() {
        let dir = std::env::temp_dir().join(format!("studio-formula-test-{}", std::process::id()));
        let archives = dir.join("archives");
        std::fs::create_dir_all(&archives).unwrap();
        std::fs::write(archives.join("studio-agent-2.0.0-macos-arm64.zip"), b"payload").unwrap();
        let sha = hex::encode(Sha256::digest(b"payload"));
        let formula = dir.join("studio-agent.rb");
        std::fs::write(
            &formula,
            r#"class StudioAgent < Formula
  version "1.0.0"

  on_macos do
    on_arm do
      url "https://github.com/filiphanes/studio/releases/download/v1.0.0/studio-agent-1.0.0-macos-arm64.zip"
    end
    on_intel do
      url "https://github.com/filiphanes/studio/releases/download/v1.0.0/studio-agent-1.0.0-macos-amd64.zip"
    end
  end
end
"#,
        )
        .unwrap();

        update_formula(&formula, &archives, "2.0.0").unwrap();
        let got = std::fs::read_to_string(&formula).unwrap();
        for want in [
            r#"version "2.0.0""#.to_string(),
            r#"url "https://github.com/filiphanes/studio/releases/download/v2.0.0/studio-agent-2.0.0-macos-arm64.zip""#.to_string(),
            format!(r#"sha256 "{sha}""#),
            // A target with no archive keeps its lines.
            "studio-agent-1.0.0-macos-amd64.zip".to_string(),
        ] {
            assert!(got.contains(&want), "formula does not contain {want:?}:\n{got}");
        }

        // Running it again changes nothing (the url and sha256 lines are replaced in place).
        update_formula(&formula, &archives, "2.0.0").unwrap();
        assert_eq!(std::fs::read_to_string(&formula).unwrap(), got, "a second run changed the formula");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
