//! Whose work a release contains, and under which licences: THIRD_PARTY_NOTICES.txt, which goes beside the executable
//! and into the app it carries. It is put together from
//!
//!   REUSE.toml                  the parts that are in the repository (its head says how to add one)
//!   cargo metadata              the crates linked into studio-agent and into an engine written in Rust
//!   make -C <engine> notices    the C libraries linked into any other engine
//!   Node.js                     the LICENSE file of its archive, which covers all it contains
//!
//! A part whose licence is not in `ALLOWED` fails the build: Studio Hub is GPL-3.0-only, so everything it is
//! distributed with must be compatible with that.

use crate::node::Node;
use crate::{Engine, Os, Target, repo_files};
use anyhow::{Context, Result, anyhow, bail};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fmt::Write;
use std::fs;
use std::path::Path;
use std::process::Command;

/// The licences that may be part of a GPL-3.0 program. For `A OR B` the first of the two in this list is used.
const ALLOWED: &[&str] = &[
    "GPL-3.0-only",
    "MIT",
    "Apache-2.0",
    "Apache-2.0 WITH LLVM-exception",
    "BSD-3-Clause",
    "BSD-2-Clause",
    "ISC",
    "Zlib",
    "0BSD",
    "BSL-1.0",
    "MIT-0",
    "CC0-1.0",
    "Unlicense",
    "Unicode-3.0",
    "CDLA-Permissive-2.0",
    "MPL-2.0",
    "LGPL-2.1-or-later",
    "OFL-1.1",
];

/// The licences to comply with for an SPDX expression (the older `A/B` for `A OR B` too), or None when it leaves no
/// choice of allowed ones.
fn comply(expression: &str) -> Option<Vec<&'static str>> {
    let spaced = expression.replace('(', " ( ").replace(')', " ) ").replace('/', " OR ");
    let mut tokens = spaced.split_whitespace().peekable();
    let chosen = any_of(&mut tokens);
    if tokens.next().is_some() { None } else { chosen }
}

type Tokens<'a> = std::iter::Peekable<std::str::SplitWhitespace<'a>>;

fn any_of(tokens: &mut Tokens) -> Option<Vec<&'static str>> {
    let mut choices = vec![all_of(tokens)];
    while tokens.next_if_eq(&"OR").is_some() {
        choices.push(all_of(tokens));
    }
    let rank = |ids: &Vec<&str>| ids.iter().map(|id| ALLOWED.iter().position(|a| a == id)).max();
    choices.into_iter().flatten().min_by_key(rank)
}

fn all_of(tokens: &mut Tokens) -> Option<Vec<&'static str>> {
    let mut all = one(tokens);
    while tokens.next_if_eq(&"AND").is_some() {
        let next = one(tokens);
        all = all.zip(next).map(|(a, b)| [a, b].concat());
    }
    all
}

fn one(tokens: &mut Tokens) -> Option<Vec<&'static str>> {
    let id = tokens.next()?;
    if id == "(" {
        let inner = any_of(tokens);
        return tokens.next_if_eq(&")").and(inner);
    }
    let id = if tokens.next_if_eq(&"WITH").is_some() { format!("{id} WITH {}", tokens.next()?) } else { id.to_string() };
    ALLOWED.iter().find(|a| **a == id).map(|a| vec![*a])
}

// ── REUSE.toml ────────────────────────────────────────────────────────

#[derive(serde::Deserialize)]
struct Reuse {
    annotations: Vec<Annotation>,
}

#[derive(serde::Deserialize)]
#[serde(untagged)]
enum Strings {
    One(String),
    Many(Vec<String>),
}

impl Strings {
    fn all(&self) -> &[String] {
        match self {
            Strings::One(s) => std::slice::from_ref(s),
            Strings::Many(v) => v,
        }
    }
}

/// One `[[annotations]]` table.
#[derive(serde::Deserialize)]
struct Annotation {
    path: Strings,
    #[serde(rename = "SPDX-FileCopyrightText")]
    copyright: Strings,
    #[serde(rename = "SPDX-License-Identifier")]
    license: String,
    #[serde(rename = "SPDX-PackageName")]
    name: Option<String>,
    #[serde(rename = "SPDX-PackageDownloadLocation")]
    source: Option<String>,
}

/// Whether a path matches a pattern of REUSE.toml: `*` is anything within a folder, `**` anything at all.
fn matches(pattern: &str, path: &str) -> bool {
    let Some(star) = pattern.find('*') else { return pattern == path };
    let Some(rest) = path.strip_prefix(&pattern[..star]) else { return false };
    let (tail, deep) = pattern[star..].strip_prefix("**").map_or((&pattern[star + 1..], false), |t| (t, true));
    let end = if deep { rest.len() } else { rest.find('/').unwrap_or(rest.len()) };
    (0..=end).filter(|i| rest.is_char_boundary(*i)).any(|i| matches(tail, &rest[i..]))
}

/// The licence map of the repository, checked against its files.
pub struct Map {
    annotations: Vec<Annotation>,
    /// Each file with the index of its annotation: the last one that matches it.
    files: Vec<(String, usize)>,
}

/// Paths of files that are hardly ever one's own work, so one that no entry of its own covers has been forgotten.
fn looks_foreign(path: &str) -> bool {
    let folder = ["/vendor/", "/third_party/", "/deps/"].iter().any(|d| path.contains(d));
    folder || [".min.js", ".min.css", ".woff", ".woff2", ".ttf", ".otf"].iter().any(|e| path.ends_with(e))
}

/// Whether the head of a file carries somebody's copyright notice.
fn names_an_owner(path: &Path) -> bool {
    let head = fs::read(path).map(|b| String::from_utf8_lossy(&b[..b.len().min(2000)]).to_lowercase()).unwrap_or_default();
    head.match_indices("copyright").any(|(i, _)| head[i + 9..].trim_start_matches([' ', ':']).starts_with(|c: char| c == '©' || c.is_ascii_digit()) || head[i + 9..].trim_start().starts_with("(c) "))
}

impl Map {
    pub fn read(root: &Path) -> Result<Map> {
        let text = fs::read_to_string(root.join("REUSE.toml")).context("REUSE.toml")?;
        let Reuse { annotations } = toml::from_str(&text).context("REUSE.toml")?;
        let files = repo_files(root, &[])?
            .into_iter()
            .map(|f| {
                let covered = annotations.iter().rposition(|a| a.path.all().iter().any(|p| matches(p, &f)));
                covered.map(|i| (f.clone(), i)).ok_or_else(|| anyhow!("REUSE.toml covers no {f}"))
            })
            .collect::<Result<_>>()?;
        Ok(Map { annotations, files })
    }

    fn files_of(&self, index: usize) -> impl Iterator<Item = &str> {
        self.files.iter().filter(move |(_, i)| *i == index).map(|(f, _)| f.as_str())
    }

    /// What is wrong with the map.
    pub fn problems(&self, root: &Path) -> Vec<String> {
        let mut found = Vec::new();
        for (i, a) in self.annotations.iter().enumerate() {
            let what = a.name.clone().unwrap_or_else(|| a.path.all().join(", "));
            if comply(&a.license).is_none() {
                found.push(format!("{what}: {} may not be part of a GPL-3.0 program", a.license));
            }
            for p in a.path.all().iter().filter(|p| !self.files.iter().any(|(f, _)| matches(p, f))) {
                found.push(format!("REUSE.toml: no file matches {p}"));
            }
            // The first entry covers what is Studio Hub's own. Licence texts and documents quote notices.
            if i == 0 {
                let own = self.files_of(0).filter(|f| !is_notice(f) && !f.starts_with("LICENSES/") && !f.ends_with(".md"));
                found.extend(own.filter(|f| looks_foreign(f) || names_an_owner(&root.join(f))).map(|f| format!("{f}: somebody else's file? Give it an entry in REUSE.toml")));
            }
        }
        found
    }
}

// ── the parts of a release ────────────────────────────────────────────

#[derive(Clone)]
pub struct Part {
    pub name: String,
    /// As its author states it.
    pub license: String,
    pub source: String,
    pub copyright: Vec<String>,
    /// Its own licence and notice files. Empty: the standard texts of the licences complied with.
    pub texts: Vec<String>,
}

fn is_notice(file: &str) -> bool {
    let name = file.rsplit('/').next().unwrap_or(file).to_uppercase();
    ["LICENSE", "LICENCE", "NOTICE", "COPYING", "COPYRIGHT", "UNLICENSE"].iter().any(|w| name.contains(w)) && ![".RS", ".JS", ".MJS", ".HTML"].iter().any(|e| name.ends_with(e))
}

/// The licence and notice files of a folder.
fn notices_in(dir: &Path) -> Vec<String> {
    let mut files: Vec<_> = fs::read_dir(dir).map(|d| d.flatten().map(|e| e.path()).filter(|p| p.is_file() && is_notice(&p.to_string_lossy())).collect()).unwrap_or_default();
    files.sort();
    files.iter().filter_map(|p| fs::read(p).ok()).map(|b| String::from_utf8_lossy(&b).into_owned()).collect()
}

/// The parts by others among the files of the repository that `shipped` picks.
pub fn repository_parts(root: &Path, map: &Map, shipped: impl Fn(&str) -> bool) -> Vec<Part> {
    let mut parts = Vec::new();
    for (i, a) in map.annotations.iter().enumerate() {
        let Some(name) = &a.name else { continue };
        if !map.files_of(i).any(&shipped) {
            continue;
        }
        let texts = map.files_of(i).filter(|f| is_notice(f)).filter_map(|f| fs::read_to_string(root.join(f)).ok()).collect();
        parts.push(Part { name: name.clone(), license: a.license.clone(), source: a.source.clone().unwrap_or_default(), copyright: a.copyright.all().to_vec(), texts });
    }
    parts
}

/// The crates that a package links in, for one target.
pub fn crates(manifest: &Path, package: &str, triple: &str) -> Result<Vec<Part>> {
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".into());
    let out = Command::new(cargo).args(["metadata", "--locked", "--format-version", "1", "--filter-platform", triple, "--manifest-path"]).arg(manifest).output().context("cargo metadata")?;
    if !out.status.success() {
        bail!("cargo metadata of {}: {}", manifest.display(), String::from_utf8_lossy(&out.stderr).trim());
    }
    let meta: Value = serde_json::from_slice(&out.stdout)?;
    let list = |v: &Value| v.as_array().cloned().unwrap_or_default();
    let packages: BTreeMap<String, Value> = list(&meta["packages"]).into_iter().map(|p| (p["id"].as_str().unwrap_or_default().to_string(), p)).collect();
    let nodes: BTreeMap<String, Value> = list(&meta["resolve"]["nodes"]).into_iter().map(|n| (n["id"].as_str().unwrap_or_default().to_string(), n)).collect();
    let mut queue: Vec<String> = packages.iter().filter(|(_, p)| p["name"] == package && p["source"].is_null()).map(|(id, _)| id.clone()).collect();
    if queue.is_empty() {
        bail!("{} has no package {package}", manifest.display());
    }
    let mut seen = BTreeSet::new();
    let mut parts = Vec::new();
    while let Some(id) = queue.pop() {
        if !seen.insert(id.clone()) {
            continue;
        }
        // `kind` null is an ordinary dependency; "build" and "dev" ones are not in the program.
        let deps = nodes.get(&id).map(|n| list(&n["deps"])).unwrap_or_default();
        queue.extend(deps.iter().filter(|d| list(&d["dep_kinds"]).iter().any(|k| k["kind"].is_null())).filter_map(|d| d["pkg"].as_str().map(String::from)));
        let p = &packages[&id];
        // No source: a crate of this repository.
        let Some(source) = p["source"].as_str() else { continue };
        let text = |field: &str| p[field].as_str().unwrap_or_default().trim().to_string();
        let (name, version) = (text("name"), text("version"));
        let mut dir = Path::new(p["manifest_path"].as_str().unwrap_or_default()).parent().unwrap_or(Path::new("")).to_path_buf();
        let mut texts = notices_in(&dir);
        // A crate out of a git repository may leave its licence at the top of that.
        while texts.is_empty() && source.starts_with("git+") && !dir.join(".git").exists() && dir.pop() {
            texts = notices_in(&dir);
        }
        parts.push(Part {
            source: source.strip_prefix("git+").map_or_else(|| format!("https://crates.io/crates/{name}/{version}"), String::from),
            name: format!("{name} {version}"),
            license: text("license"),
            copyright: list(&p["authors"]).iter().filter_map(|a| a.as_str().map(String::from)).collect(),
            texts,
        });
    }
    parts.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(parts)
}

/// The libraries an engine is linked with.
fn engine_parts(root: &Path, engine: &Engine, t: &Target) -> Result<Vec<Part>> {
    let dir = root.join("ext").join(&engine.id).join("engine");
    let manifest = dir.join("Cargo.toml");
    if manifest.is_file() {
        let text = fs::read_to_string(&manifest)?;
        let package = text.lines().find_map(|l| l.strip_prefix("name = \"")).map(|n| n.trim_end_matches('"')).ok_or_else(|| anyhow!("no name in {}", manifest.display()))?;
        return crates(&manifest, package, t.triple);
    }
    // One line for each library: its name, licence, source and notice files, with tabs between them.
    let out = studio_dev::make(&dir).args(["-s", "--no-print-directory", "notices"]).output().context("cannot run make")?;
    if !out.status.success() {
        bail!("make -C {} notices: {}", dir.display(), String::from_utf8_lossy(&out.stderr).trim());
    }
    let mut parts = Vec::new();
    for line in String::from_utf8(out.stdout)?.lines() {
        let fields: Vec<&str> = line.split('\t').collect();
        let [name, license, source, files] = fields[..] else { bail!("make -C {} notices: {line:?}", dir.display()) };
        let texts = files.split(' ').map(|f| fs::read_to_string(dir.join(f)).with_context(|| f.to_string())).collect::<Result<_>>()?;
        parts.push(Part { name: name.into(), license: license.into(), source: source.into(), copyright: Vec::new(), texts });
    }
    Ok(parts)
}

/// The C and Rust runtimes that every executable is linked with.
pub fn runtimes(t: &Target) -> Vec<Part> {
    let part = |name: &str, license: &str, source: &str, owner: &str| Part { name: name.into(), license: license.into(), source: source.into(), copyright: vec![owner.into()], texts: Vec::new() };
    let mut parts = vec![part("The Rust standard library", "MIT OR Apache-2.0", "https://github.com/rust-lang/rust", "The Rust Project contributors")];
    if t.os == Os::Linux {
        parts.push(part("musl", "MIT", "https://musl.libc.org", "2005-2020 Rich Felker, et al."));
    }
    parts
}

/// The standard text of a licence, with the owners in the place it has for them.
fn standard_text(root: &Path, id: &str, copyright: &[String]) -> Result<String> {
    let file = root.join("LICENSES").join(format!("{id}.txt"));
    let text = fs::read_to_string(&file).with_context(|| format!("no licence text: it has to come with the part, or be in {}", file.display()))?;
    let owners = copyright.iter().filter(|c| *c != "Studio Hub contributors").map(|c| format!("Copyright (c) {c}")).collect::<Vec<_>>().join("\n");
    Ok(text.replace("Copyright (c) <year> <copyright holders>", &owners))
}

/// THIRD_PARTY_NOTICES.txt of a target's release. Fails on a part whose licence is not allowed.
pub fn notices(root: &Path, map: &Map, version: &str, t: &Target, engines: &[Engine], node: &Node) -> Result<String> {
    let mut groups = vec![("In the app".to_string(), repository_parts(root, map, |file| !file.starts_with(crate::graphics::FOLDER)))];
    groups.push(("Linked into studio-agent".into(), [runtimes(t), crates(&root.join("core").join("Cargo.toml"), "studio-agent", t.triple)?].concat()));
    for e in engines {
        groups.push((format!("Linked into the {} engine", e.id), engine_parts(root, e, t).with_context(|| format!("the {} engine", e.id))?));
    }
    groups.push((
        "Beside studio-agent".into(),
        vec![Part { name: format!("Node.js {}", node.version), license: "MIT".into(), source: "https://github.com/nodejs/node".into(), copyright: Vec::new(), texts: vec![node.license.clone()] }],
    ));
    render(root, version, t.name, &groups)
}

pub fn render(root: &Path, version: &str, what: &str, groups: &[(String, Vec<Part>)]) -> Result<String> {
    let own = fs::read_to_string(root.join("LICENSE"))?;
    let same = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut known: BTreeMap<String, usize> = BTreeMap::new();
    let mut texts: Vec<String> = Vec::new();
    let mut index = String::new();
    let mut refused = Vec::new();
    for (title, parts) in groups {
        writeln!(index, "\n{title}\n")?;
        let mut listed = HashSet::new();
        for p in parts.iter().filter(|p| listed.insert(p.name.as_str())) {
            let Some(ids) = comply(&p.license) else {
                refused.push(format!("{}: {}", p.name, if p.license.is_empty() { "no licence" } else { &p.license }));
                continue;
            };
            let mut of_part = p.texts.clone();
            if of_part.is_empty() {
                for id in ids.iter().filter(|id| **id != "GPL-3.0-only") {
                    of_part.push(standard_text(root, id, &p.copyright).with_context(|| p.name.clone())?);
                }
            }
            let mut numbers = Vec::new();
            for text in of_part {
                let key = same(&text);
                if key == same(&own) {
                    numbers.push("LICENSE.txt".to_string());
                    continue;
                }
                let n = *known.entry(key).or_insert_with(|| {
                    texts.push(text.trim_matches(['\n', '\r']).replace("\r\n", "\n"));
                    texts.len()
                });
                numbers.push(format!("[{n}]"));
            }
            let used = ids.join(" AND ");
            let choice = if p.license.contains(" OR ") || p.license.contains('/') { format!("{} (used under {used})", p.license) } else { p.license.clone() };
            writeln!(index, "  {}\n    {choice}, {} {}", p.name, p.source, numbers.join(" "))?;
        }
    }
    if !refused.is_empty() {
        bail!("not a licence that a GPL-3.0 program may contain (core/release/src/licenses.rs):\n  {}", refused.join("\n  "));
    }
    let mut out = format!(
        "Studio Hub {version} ({}) is free software under the GNU General Public License, version 3: LICENSE.txt.\n\
         Its source is at https://github.com/filiphanes/studio, in the tag v{version}.\n\n\
         It contains the work of others, listed here with the licence and the source of each. The numbers are those of the\n\
         texts further down.\n",
        what
    );
    out += &index;
    let line = "=".repeat(100);
    for (i, text) in texts.iter().enumerate() {
        writeln!(out, "\n{line}\n[{}]\n{line}\n\n{text}", i + 1)?;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ALL_TARGETS;

    fn root() -> &'static Path {
        Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(2).unwrap()
    }

    #[test]
    fn an_expression_is_met_by_licences_that_gpl_3_can_contain() {
        assert_eq!(comply("MIT OR Apache-2.0"), Some(vec!["MIT"]));
        assert_eq!(comply(" EPL-2.0 OR Apache-2.0"), Some(vec!["Apache-2.0"]));
        assert_eq!(comply("Unlicense/MIT"), Some(vec!["MIT"]));
        assert_eq!(comply("(MIT OR Apache-2.0) AND Unicode-3.0"), Some(vec!["MIT", "Unicode-3.0"]));
        assert_eq!(comply("Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT"), Some(vec!["MIT"]));
        for refused in ["EPL-2.0", "MIT AND EPL-2.0", "GPL-2.0-only", "LicenseRef-Unknown", "", "MIT Apache-2.0", "(MIT"] {
            assert_eq!(comply(refused), None, "{refused}");
        }
    }

    #[test]
    fn patterns_match_as_reuse_says() {
        assert!(matches("**", "a") && matches("**", "a/b.c"));
        assert!(matches("a/*.js", "a/b.js") && !matches("a/*.js", "a/b/c.js"));
        assert!(matches("a/three-*/**", "a/three-1.0/x/y.js") && !matches("a/three-*/**", "a/three.js"));
        assert!(matches("a/b.*", "a/b.ograf.json") && !matches("a/b.*", "a/bc.json"));
    }

    #[test]
    fn a_file_with_an_owner_is_recognised() {
        let file = std::env::temp_dir().join(format!("studio-owner-test-{}", std::process::id()));
        for (text, owned) in [("/*! Copyright (c) 2020 A */", true), ("@license Copyright 2008-2024, A", true), ("Copyright © 2020 A", true), ("the copyright line of a file", false), ("", false)] {
            fs::write(&file, text).unwrap();
            assert_eq!(names_an_owner(&file), owned, "{text}");
        }
        fs::remove_file(&file).unwrap();
        assert!(looks_foreign("public/vendor/x.js") && looks_foreign("public/a.woff2") && !looks_foreign("public/shell.js"));
    }

    /// The repository's own map: a new file of somebody else's needs an entry in REUSE.toml.
    #[test]
    fn every_file_of_the_repository_has_a_licence_that_fits() {
        let map = Map::read(root()).unwrap();
        assert_eq!(map.problems(root()), Vec::<String>::new());
        assert_eq!(fs::read(root().join("LICENSE")).unwrap(), fs::read(root().join("LICENSES/GPL-3.0-only.txt")).unwrap());
    }

    /// Every crate of the hub on every platform, since a new dependency can bring any licence.
    #[test]
    fn the_notices_name_every_part_and_carry_its_licence() {
        let map = Map::read(root()).unwrap();
        let node = Node { version: "1.2.3".into(), exe: Vec::new(), license: "the licences in Node.js".into() };
        let t = ALL_TARGETS.iter().find(|t| t.name == crate::host_target()).unwrap();
        let text = notices(root(), &map, "9.9.9", t, &[], &node).unwrap();
        for part in ["VanJS 1.6.1", "three.js", "zenoh 1.10.2", "option-ext", "The Rust standard library", "Node.js 1.2.3", "the licences in Node.js", "Mozilla Public License"] {
            assert!(text.contains(part), "{part}");
        }
        // What only the graphics pack carries is in the notices of that.
        let pack = render(root(), "9.9.9", "the graphics pack", &[("In it".into(), repository_parts(root(), &map, |f| f.starts_with(crate::graphics::FOLDER)))]).unwrap();
        for part in ["Copyright (c) Giana", "Copyright (c) TajShireen"] {
            assert!(pack.contains(part) && !text.contains(part), "{part}");
        }
        assert!(!pack.contains("VanJS"));
        assert!(!text.contains("<copyright holders>"));
    }

    #[test]
    fn a_part_with_another_licence_stops_the_build() {
        let part = Part { name: "x 1.0".into(), license: "EPL-2.0".into(), source: String::new(), copyright: Vec::new(), texts: vec!["EPL".into()] };
        let error = render(root(), "1", "a test", &[("Test".into(), vec![part])]).unwrap_err().to_string();
        assert!(error.contains("x 1.0: EPL-2.0"), "{error}");
    }
}
