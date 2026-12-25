//! The macOS app and disk image: `Studio Hub.app` wraps a target's studio-agent executable, and the Node.js beside it,
//! with a menu bar launcher (core/release/macos/Launcher.swift, compiled here with swiftc), the icon and an Info.plist,
//! ad-hoc signed; the .dmg holds the app, a link to /Applications and a short read-me. Needs a Mac (swiftc from Xcode or
//! the Command Line Tools, codesign, hdiutil).

use crate::{LICENSE, NOTICES, Target};
use anyhow::{Context, Result, bail};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::MIN_MACOS;

pub const APP: &str = "Studio Hub.app";
const LAUNCHER: &str = "Studio Hub";
const BUNDLE_ID: &str = "io.github.filiphanes.studio-agent";

fn run(cmd: &mut Command) -> Result<()> {
    let shown = format!("{cmd:?}");
    let out = cmd.output().with_context(|| format!("cannot run {shown}"))?;
    if !out.status.success() {
        bail!("{shown} failed ({}): {}{}", out.status, String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    }
    Ok(())
}

/// swiftc's name for the target's architecture.
fn arch(t: &Target) -> &'static str {
    if t.triple.starts_with("aarch64") { "arm64" } else { "x86_64" }
}

fn info_plist(version: &str) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleDisplayName</key><string>Studio Hub</string>
  <key>CFBundleExecutable</key><string>{LAUNCHER}</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleIdentifier</key><string>{BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>Studio Hub</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>{version}</string>
  <key>CFBundleVersion</key><string>{version}</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.utilities</string>
  <key>LSMinimumSystemVersion</key><string>{MIN_MACOS}</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSLocalNetworkUsageDescription</key><string>Studio Hub serves its app to the other computers of your network and links to other hubs and devices there.</string>
</dict>
</plist>
"#
    )
}

const READ_ME: &str = "Studio Hub
==========

Install: drag Studio Hub to Applications, then open it. It runs in the menu bar (the ring and dot) and opens
http://localhost:8080 in your browser; other computers reach it at http://<this-Mac>:8080. Quit it from the menu bar.

First start: the app is not notarized by Apple. If macOS says it cannot be opened or verified, open
System Settings → Privacy & Security, scroll down and click \"Open Anyway\" (or run once in Terminal:
  xattr -dr com.apple.quarantine \"/Applications/Studio Hub.app\").

Nothing else has to be installed: Node.js, which the bundled extensions run on, is in the app. Only the video engine
(Extensions → gst, on Apple Silicon) needs GStreamer: brew install gstreamer

Your data: layouts, settings and uploads are in ~/Library/Application Support/Studio Hub (menu bar → Show Working
Folder); the log is in ~/Library/Logs/Studio Hub.

From a terminal, with every option (studio-agent --help):
  \"/Applications/Studio Hub.app/Contents/MacOS/studio-agent\" --port 8090

Licence: Studio Hub is free software under the GNU GPL, version 3. The licence and those of the parts it contains are in
the app, under Contents/Resources (LICENSE.txt, THIRD_PARTY_NOTICES.txt).
";

/// Builds `<out_dir>/<name>.dmg` (and its .sha256) from the target's staged files; returns the dmg path. The app is
/// left in `<out_dir>/<name>-app/` for the smoke test (the caller removes it).
pub fn build(root: &Path, out_dir: &Path, name: &str, stage: &Path, version: &str, t: &Target) -> Result<(PathBuf, PathBuf)> {
    let src = root.join("core").join("release").join("macos");
    let folder = out_dir.join(format!("{name}-app"));
    let _ = fs::remove_dir_all(&folder);
    let app = folder.join(APP);
    let macos = app.join("Contents").join("MacOS");
    let resources = app.join("Contents").join("Resources");
    fs::create_dir_all(&macos)?;
    fs::create_dir_all(&resources)?;
    fs::write(app.join("Contents").join("Info.plist"), info_plist(version))?;
    fs::write(app.join("Contents").join("PkgInfo"), "APPL????")?;
    fs::copy(src.join("AppIcon.icns"), resources.join("AppIcon.icns")).context("AppIcon.icns")?;
    for (file, folder) in [(t.exe(), &macos), (t.node_exe(), &macos), (LICENSE, &resources), (NOTICES, &resources)] {
        fs::copy(stage.join(file), folder.join(file)).with_context(|| format!("copy {file}"))?;
    }
    run(Command::new("xcrun")
        .args(["--sdk", "macosx", "swiftc", "-swift-version", "5", "-O", "-target"])
        .arg(format!("{}-apple-macos{MIN_MACOS}", arch(t)))
        .arg("-o")
        .arg(macos.join(LAUNCHER))
        .arg(src.join("Launcher.swift")))
    .context("compile the launcher (needs Xcode or the Command Line Tools)")?;

    // Ad-hoc signatures: the inner executable first, then the bundle (which seals Info.plist and the resources). Node.js
    // keeps the signature of its own project, with the entitlements that V8 needs.
    run(Command::new("codesign").args(["--force", "--sign", "-"]).arg(macos.join("studio-agent")))?;
    run(Command::new("codesign").args(["--force", "--sign", "-"]).arg(&app))?;
    run(Command::new("codesign").args(["--verify", "--strict", "--deep"]).arg(&app)).context("the signed app does not verify")?;

    // The disk image's contents: the app, a link to drag it onto, the read-me.
    let content = out_dir.join(format!("{name}-dmg"));
    let _ = fs::remove_dir_all(&content);
    fs::create_dir_all(&content)?;
    run(Command::new("ditto").arg(&app).arg(content.join(APP)))?;
    std::os::unix::fs::symlink("/Applications", content.join("Applications"))?;
    fs::write(content.join("Read Me.txt"), READ_ME)?;
    let dmg = out_dir.join(format!("{name}.dmg"));
    let _ = fs::remove_file(&dmg);
    // hdiutil now and then fails with "Resource busy" on CI runners: try again.
    let mut tries = 0;
    loop {
        tries += 1;
        let made = run(Command::new("hdiutil")
            .args(["create", "-quiet", "-ov", "-fs", "HFS+", "-format", "ULMO", "-volname"])
            .arg(format!("Studio Hub {version}"))
            .arg("-srcfolder")
            .arg(&content)
            .arg(&dmg));
        match made {
            Ok(()) => break,
            Err(e) if tries < 4 => {
                eprintln!("  hdiutil (try {tries}): {e:#}");
                std::thread::sleep(std::time::Duration::from_secs(3 * tries));
            }
            Err(e) => return Err(e),
        }
    }
    fs::remove_dir_all(&content)?;
    run(Command::new("hdiutil").args(["verify", "-quiet"]).arg(&dmg)).context("the disk image does not verify")?;

    let bytes = fs::read(&dmg)?;
    let base = dmg.file_name().unwrap().to_string_lossy().to_string();
    fs::write(out_dir.join(format!("{base}.sha256")), format!("{}  {base}\n", hex::encode(Sha256::digest(&bytes))))?;
    Ok((dmg, app))
}
