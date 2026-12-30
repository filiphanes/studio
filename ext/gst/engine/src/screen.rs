//! Screen outputs: a Consumer of kind `screen` shows the channel on one of the hub machine's monitors.
//!
//! GStreamer draws the picture: the consumer's chain ends in `glimagesink` (consumer.rs). This module only owns
//! the native window the sink draws into, so a screen output lands on the monitor the operator picked, full
//! screen or as a window, instead of wherever the sink's own window would open.
//!
//! - **macOS.** AppKit windows live on the main thread, and so does the `glimagesink` Cocoa view, so `main` runs
//!   the NSApplication event loop there and the engine on a thread beside it (main.rs). [`open`] creates an
//!   NSWindow on the main thread (a borderless window above the menu bar covering the whole monitor, or a titled
//!   window of `width`×`height` centred on it) and hands its content view to the sink (`GstVideoOverlay`).
//!   Closing a titled window only hides it: the consumer keeps playing; the operator stops the output in playout.
//! - **Elsewhere.** The sink opens its own window (X11, Wayland or Win32 through `glimagesink`); `display` and
//!   `mode` are not applied there yet, and the record says so in the engine status (`display.placement`).
//!
//! `gst/status#display` reports `{ available, placement, screens }`: whether a screen output can open at all, and
//! the monitors ordered left to right, then top to bottom (the index a screen output's `display` names).

use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};

/// Whether windows can open: set by `main` once the macOS event loop is about to run (see [`set_event_loop`]).
static EVENT_LOOP: AtomicBool = AtomicBool::new(false);

/// How a screen output shows its window.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    /// A borderless window covering the whole monitor, above the menu bar.
    #[default]
    Fullscreen,
    /// A titled, movable window of `width`×`height`, centred on the monitor.
    Window,
}

/// The window part of a screen consumer spec: `{ mode, display, width, height, title }`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct WindowSpec {
    #[serde(default)]
    pub mode: Mode,
    /// The monitor: an index into [`screens`]. One that is not connected opens on the primary monitor.
    #[serde(default)]
    pub display: u32,
    #[serde(default = "default_width")]
    pub width: u32,
    #[serde(default = "default_height")]
    pub height: u32,
    #[serde(default)]
    pub title: String,
}

fn default_width() -> u32 {
    1280
}

fn default_height() -> u32 {
    720
}

pub const MIN_SIZE: u32 = 16;
pub const MAX_SIZE: u32 = 7680;
pub const MAX_TITLE: usize = 200;

impl WindowSpec {
    pub fn validate(&self, id: &str) -> anyhow::Result<()> {
        for (field, value) in [("width", self.width), ("height", self.height)] {
            anyhow::ensure!(
                (MIN_SIZE..=MAX_SIZE).contains(&value),
                "consumer {id:?}: {field} {value} is not from {MIN_SIZE} to {MAX_SIZE}"
            );
        }
        anyhow::ensure!(
            self.title.chars().count() <= MAX_TITLE,
            "consumer {id:?}: the title is longer than {MAX_TITLE} characters"
        );
        Ok(())
    }
}

/// One monitor of the hub machine, as `gst/status#display.screens` lists it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ScreenInfo {
    pub index: u32,
    pub name: String,
    /// The monitor's frame in points, origin at the top-left of the primary monitor, y down.
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    /// Device pixels per point (2 on a Retina display).
    pub scale: f64,
    pub primary: bool,
    /// The platform's own monitor index, where it differs from the ordered `index` (macOS: the NSScreen index
    /// avfvideosrc's device-index counts, before ordering).
    #[serde(rename = "captureIndex", skip_serializing_if = "Option::is_none")]
    pub capture_index: Option<u32>,
}

/// Called by `main` on macOS just before it runs the event loop: from then on windows can be created.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn set_event_loop(running: bool) {
    EVENT_LOOP.store(running, Ordering::SeqCst);
}

/// Whether a screen output can open a window on this machine now.
pub fn available() -> bool {
    #[cfg(target_os = "macos")]
    {
        EVENT_LOOP.load(Ordering::SeqCst)
    }
    #[cfg(target_os = "windows")]
    {
        true
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        std::env::var_os("DISPLAY").is_some() || std::env::var_os("WAYLAND_DISPLAY").is_some()
    }
}

/// Whether the engine places its windows itself (`display` and `mode` apply), or the sink opens its own.
pub fn placement() -> &'static str {
    if cfg!(target_os = "macos") {
        "native"
    } else {
        "sink"
    }
}

/// The monitors, left to right, then top to bottom. Empty when windows cannot open.
pub fn screens() -> Vec<ScreenInfo> {
    if !available() {
        return Vec::new();
    }
    #[cfg(target_os = "macos")]
    {
        macos::screens()
    }
    #[cfg(not(target_os = "macos"))]
    {
        Vec::new()
    }
}

/// Orders monitors left to right, then top to bottom, and numbers them.
pub fn ordered(mut list: Vec<ScreenInfo>) -> Vec<ScreenInfo> {
    list.sort_by(|a, b| a.x.total_cmp(&b.x).then(a.y.total_cmp(&b.y)));
    for (i, screen) in list.iter_mut().enumerate() {
        screen.index = i as u32;
    }
    list
}

/// The `display` index of `spec` resolved against `list`: that monitor, else the primary, else the first.
pub fn pick(list: &[ScreenInfo], display: u32) -> Option<&ScreenInfo> {
    list.get(display as usize)
        .or_else(|| list.iter().find(|s| s.primary))
        .or_else(|| list.first())
}

/// An open window. Dropping it closes the window (after the pipeline stopped drawing into it).
pub struct Window {
    /// The native view handle the sink draws into (`GstVideoOverlay::set_window_handle`), if the engine owns one.
    handle: Option<usize>,
    #[cfg(target_os = "macos")]
    native: Option<macos::NativeWindow>,
}

impl Window {
    pub fn handle(&self) -> Option<usize> {
        self.handle
    }
}

impl Drop for Window {
    fn drop(&mut self) {
        #[cfg(target_os = "macos")]
        if let Some(native) = self.native.take() {
            macos::close(native);
        }
    }
}

/// Opens the window of a screen consumer, or says why it cannot.
pub fn open(spec: &WindowSpec, id: &str) -> anyhow::Result<Window> {
    anyhow::ensure!(
        available(),
        "consumer {id:?}: no window server; a screen output needs the engine in a desktop session on the hub machine"
    );
    #[cfg(target_os = "macos")]
    {
        let native = macos::open(spec, id)?;
        Ok(Window {
            handle: Some(native.view),
            native: Some(native),
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = spec;
        Ok(Window { handle: None })
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use dispatch2::{MainThreadBound, run_on_main};
    use objc2::rc::Retained;
    use objc2::{MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{
        NSBackingStoreType, NSColor, NSMainMenuWindowLevel, NSScreen, NSWindow,
        NSWindowCollectionBehavior, NSWindowStyleMask,
    };
    use objc2_foundation::{NSPoint, NSRect, NSSize, NSString};

    use super::{Mode, ScreenInfo, WindowSpec, ordered, pick};

    pub struct NativeWindow {
        window: MainThreadBound<Retained<NSWindow>>,
        /// The content view's address, the handle `glimagesink` attaches its GL view to.
        pub view: usize,
    }

    /// The monitors in AppKit's coordinates (origin at the primary monitor's bottom-left, y up), turned to
    /// top-left/y-down so a list reads like the operator's arrangement.
    fn read(mtm: MainThreadMarker) -> Vec<(ScreenInfo, Retained<NSScreen>)> {
        let all = NSScreen::screens(mtm);
        let primary_height = all
            .firstObject()
            .map(|s| s.frame().size.height)
            .unwrap_or(0.0);
        let mut out = Vec::new();
        for (i, screen) in all.iter().enumerate() {
            let frame = screen.frame();
            out.push((
                ScreenInfo {
                    index: 0,
                    name: screen.localizedName().to_string(),
                    x: frame.origin.x,
                    y: primary_height - (frame.origin.y + frame.size.height),
                    width: frame.size.width,
                    height: frame.size.height,
                    scale: screen.backingScaleFactor(),
                    // AppKit's first screen is the one with the menu bar.
                    primary: i == 0,
                    capture_index: Some(i as u32),
                },
                screen,
            ));
        }
        out
    }

    pub fn screens() -> Vec<ScreenInfo> {
        run_on_main(|mtm| ordered(read(mtm).into_iter().map(|(info, _)| info).collect()))
    }

    pub fn open(spec: &WindowSpec, id: &str) -> anyhow::Result<NativeWindow> {
        let spec = spec.clone();
        let id = id.to_string();
        run_on_main(move |mtm| {
            let found = read(mtm);
            let infos = ordered(found.iter().map(|(info, _)| info.clone()).collect());
            let chosen = pick(&infos, spec.display).ok_or_else(|| {
                anyhow::anyhow!("consumer {id:?}: the machine reports no monitor")
            })?;
            // `ordered` renumbered a copy: find the NSScreen with the same frame.
            let screen = found
                .iter()
                .find(|(info, _)| {
                    info.x == chosen.x && info.y == chosen.y && info.name == chosen.name
                })
                .map(|(_, s)| s.clone())
                .ok_or_else(|| anyhow::anyhow!("consumer {id:?}: the monitor went away"))?;
            let frame = screen.frame();
            let (rect, style) = match spec.mode {
                Mode::Fullscreen => (frame, NSWindowStyleMask::Borderless),
                Mode::Window => {
                    let size = NSSize::new(
                        f64::from(spec.width).min(frame.size.width),
                        f64::from(spec.height).min(frame.size.height),
                    );
                    let origin = NSPoint::new(
                        frame.origin.x + (frame.size.width - size.width) / 2.0,
                        frame.origin.y + (frame.size.height - size.height) / 2.0,
                    );
                    (
                        NSRect::new(origin, size),
                        NSWindowStyleMask::Titled
                            | NSWindowStyleMask::Closable
                            | NSWindowStyleMask::Miniaturizable
                            | NSWindowStyleMask::Resizable,
                    )
                }
            };
            // SAFETY: a fresh window allocated on the main thread; `releasedWhenClosed` is turned off at once so
            // the Retained owns it (closing only hides it).
            let window = unsafe {
                let window = NSWindow::initWithContentRect_styleMask_backing_defer(
                    NSWindow::alloc(mtm),
                    rect,
                    style,
                    NSBackingStoreType::Buffered,
                    false,
                );
                window.setReleasedWhenClosed(false);
                window
            };
            window.setBackgroundColor(Some(&NSColor::blackColor()));
            if !spec.title.is_empty() {
                window.setTitle(&NSString::from_str(&spec.title));
            }
            if spec.mode == Mode::Fullscreen {
                // Above the menu bar and the Dock, on every Space, and kept when another app is active.
                window.setLevel(NSMainMenuWindowLevel + 1);
                window.setCollectionBehavior(
                    NSWindowCollectionBehavior::CanJoinAllSpaces
                        | NSWindowCollectionBehavior::FullScreenAuxiliary
                        | NSWindowCollectionBehavior::Stationary,
                );
                window.setFrame_display(frame, true);
            } else {
                // On every Space, beside a full-screen app too: the engine is a background (accessory) app, so a
                // window bound to one Space opens off screen whenever the operator is on another.
                window.setCollectionBehavior(
                    NSWindowCollectionBehavior::CanJoinAllSpaces
                        | NSWindowCollectionBehavior::FullScreenAuxiliary,
                );
            }
            window.setHidesOnDeactivate(false);
            let view = window.contentView().ok_or_else(|| {
                anyhow::anyhow!("consumer {id:?}: the window has no content view")
            })?;
            let view = Retained::as_ptr(&view) as usize;
            window.orderFrontRegardless();
            Ok(NativeWindow {
                window: MainThreadBound::new(window, mtm),
                view,
            })
        })
    }

    pub fn close(native: NativeWindow) {
        let NativeWindow { window, .. } = native;
        run_on_main(move |mtm| {
            let window = window.into_inner(mtm);
            window.orderOut(None);
            window.close();
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn screen(name: &str, x: f64, y: f64, primary: bool) -> ScreenInfo {
        ScreenInfo {
            index: 99,
            name: name.into(),
            x,
            y,
            width: 1920.0,
            height: 1080.0,
            scale: 1.0,
            primary,
            capture_index: None,
        }
    }

    #[test]
    fn a_spec_defaults_to_full_screen_on_the_first_monitor() {
        let spec: WindowSpec = serde_json::from_value(serde_json::json!({})).unwrap();
        assert_eq!(spec.mode, Mode::Fullscreen);
        assert_eq!(spec.display, 0);
        assert_eq!((spec.width, spec.height), (1280, 720));
        spec.validate("out").unwrap();
    }

    #[test]
    fn a_size_or_title_the_window_cannot_use_is_refused() {
        let bad = |v: serde_json::Value| {
            serde_json::from_value::<WindowSpec>(v)
                .unwrap()
                .validate("out")
                .is_err()
        };
        assert!(bad(serde_json::json!({ "mode": "window", "width": 8 })));
        assert!(bad(serde_json::json!({ "mode": "window", "height": 9000 })));
        assert!(bad(
            serde_json::json!({ "title": "x".repeat(MAX_TITLE + 1) })
        ));
        assert!(
            serde_json::from_value::<WindowSpec>(serde_json::json!({ "mode": "kiosk" })).is_err()
        );
    }

    #[test]
    fn monitors_are_numbered_left_to_right_then_top_to_bottom() {
        let list = ordered(vec![
            screen("right", 1920.0, 0.0, false),
            screen("main", 0.0, 0.0, true),
            screen("below", 1920.0, 1080.0, false),
        ]);
        let names: Vec<_> = list.iter().map(|s| (s.index, s.name.as_str())).collect();
        assert_eq!(names, [(0, "main"), (1, "right"), (2, "below")]);
    }

    #[test]
    fn a_monitor_that_is_not_connected_falls_back_to_the_primary() {
        let list = ordered(vec![
            screen("left", -1920.0, 0.0, false),
            screen("main", 0.0, 0.0, true),
        ]);
        assert_eq!(pick(&list, 0).unwrap().name, "left");
        assert_eq!(pick(&list, 1).unwrap().name, "main");
        assert_eq!(pick(&list, 7).unwrap().name, "main");
        assert!(pick(&[], 0).is_none());
    }

    #[test]
    fn without_the_event_loop_no_window_opens() {
        // Tests never run the macOS event loop (and CI has no window server elsewhere).
        if available() {
            return;
        }
        let err = open(
            &serde_json::from_value(serde_json::json!({})).unwrap(),
            "out",
        )
        .err()
        .expect("no window server");
        assert!(format!("{err:#}").contains("window server"), "{err:#}");
        assert!(screens().is_empty());
    }
}
