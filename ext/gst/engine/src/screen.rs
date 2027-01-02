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
//! the monitors ordered left to right, then top to bottom.
//!
//! **A picture is never shown on another monitor than the chosen one.** `display` names a monitor by its `id`, which
//! stays when monitors are moved, added or unplugged (macOS: the display's UUID), or by its place in the list. One
//! that is not connected is an error, which the engine retries. macOS moves the windows of an unplugged monitor to
//! one that is left, so the engine looks at its windows at every change of the monitors ([`changes`], [`Window::stands`])
//! and takes down what has lost its monitor; the output opens again when the monitor is back.

use std::sync::LazyLock;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};
use tokio::sync::watch;

/// Counts the changes of the monitors (see [`changes`]).
static CHANGES: LazyLock<watch::Sender<u64>> = LazyLock::new(|| watch::Sender::new(0));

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

/// Which monitor a window is for.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(untagged)]
pub enum Display {
    /// Its place in [`screens`], whichever monitor that is now.
    Index(u32),
    /// The [`ScreenInfo::id`] of one monitor.
    Id(String),
}

impl Default for Display {
    fn default() -> Self {
        Self::Index(0)
    }
}

impl std::fmt::Display for Display {
    /// As an operator knows it: `monitor 2`, or `the monitor "EPSON PJ"`.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Index(index) => write!(f, "monitor {}", u64::from(*index) + 1),
            Self::Id(id) => write!(f, "the monitor {:?}", id.rsplit_once('#').map_or(id.as_str(), |(name, _)| name)),
        }
    }
}

/// Whether two ids are of one monitor. The name before the `#` is for people: macOS numbers the names of monitors of one
/// model by what is connected.
fn same_monitor(a: &str, b: &str) -> bool {
    let key = |id: &str| id.rsplit_once('#').map_or(id, |(_, key)| key).to_ascii_uppercase();
    key(a) == key(b)
}

/// The window part of a screen consumer spec: `{ mode, display, width, height, title }`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct WindowSpec {
    #[serde(default)]
    pub mode: Mode,
    /// The monitor. One that is not connected is an error: the picture waits for it.
    #[serde(default)]
    pub display: Display,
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
pub const MAX_ID: usize = 300;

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
        if let Display::Id(monitor) = &self.display {
            anyhow::ensure!(
                !monitor.is_empty() && monitor.chars().count() <= MAX_ID,
                "consumer {id:?}: a monitor's id has from 1 to {MAX_ID} characters"
            );
        }
        Ok(())
    }
}

/// One monitor of the hub machine, as `gst/status#display.screens` lists it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ScreenInfo {
    pub index: u32,
    /// The monitor itself, `<name>#<UUID>`, wherever it stands in the list. None where the platform names none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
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

/// The monitor `display` names, when it is connected.
pub fn pick<'a>(list: &'a [ScreenInfo], display: &Display) -> Option<&'a ScreenInfo> {
    match display {
        Display::Index(index) => list.get(*index as usize),
        Display::Id(id) => list.iter().find(|screen| screen.id.as_deref().is_some_and(|other| same_monitor(other, id))),
    }
}

/// Whether the monitor a window was opened on is still there, with the same place and size. A monitor without an id counts
/// by its name.
fn still_there(opened: &ScreenInfo, now: &[ScreenInfo]) -> bool {
    now.iter().any(|screen| {
        let same = match (&opened.id, &screen.id) {
            (Some(a), Some(b)) => same_monitor(a, b),
            _ => opened.name == screen.name,
        };
        same && (opened.x, opened.y, opened.width, opened.height) == (screen.x, screen.y, screen.width, screen.height)
    })
}

/// Called when the monitors have changed: one came or went, or they were arranged anew.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn changed() {
    CHANGES.send_modify(|count| *count += 1);
}

/// Has news at every change of the monitors. Only macOS tells.
pub fn changes() -> watch::Receiver<u64> {
    CHANGES.subscribe()
}

/// An open window. Dropping it closes the window (after the pipeline stopped drawing into it).
pub struct Window {
    /// The native view handle the sink draws into (`GstVideoOverlay::set_window_handle`), if the engine owns one.
    handle: Option<usize>,
    /// The monitor it was opened on, if the engine placed it.
    screen: Option<ScreenInfo>,
    #[cfg(target_os = "macos")]
    native: Option<macos::NativeWindow>,
}

impl Window {
    pub fn handle(&self) -> Option<usize> {
        self.handle
    }

    /// Whether its monitor is among `now` and has not moved. A window that the engine did not place always stands.
    pub fn stands(&self, now: &[ScreenInfo]) -> bool {
        self.screen.as_ref().is_none_or(|screen| still_there(screen, now))
    }

    /// Takes the window off the screen at once; the pipeline may go on drawing into it.
    pub fn hide(&self) {
        #[cfg(target_os = "macos")]
        if let Some(native) = &self.native {
            macos::hide(native);
        }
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
        let (native, screen) = macos::open(spec, id)?;
        Ok(Window {
            handle: Some(native.view),
            screen: Some(screen),
            native: Some(native),
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = spec;
        Ok(Window { handle: None, screen: None })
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
    use objc2_core_foundation::{CFRetained, CFString, CFUUID};
    use objc2_foundation::{NSNumber, NSPoint, NSRect, NSSize, NSString};

    use super::{Mode, ScreenInfo, WindowSpec, ordered, pick};

    #[link(name = "ColorSync", kind = "framework")]
    unsafe extern "C" {
        fn CGDisplayCreateUUIDFromDisplayID(display: u32) -> Option<std::ptr::NonNull<CFUUID>>;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFUUIDCreateString(allocator: *const std::ffi::c_void, uuid: &CFUUID) -> Option<std::ptr::NonNull<CFString>>;
    }

    /// The UUID macOS gives the display behind `screen`. It stays with the display across restarts, other ports and other
    /// arrangements, as far as displays can be told apart.
    fn uuid(screen: &NSScreen) -> Option<String> {
        let number = screen.deviceDescription().objectForKey(&NSString::from_str("NSScreenNumber"))?;
        let display = number.downcast::<NSNumber>().ok()?.unsignedIntValue();
        // SAFETY: both are plain C functions that return NULL or an object the caller owns (the Create rule), which the
        // CFRetained releases; the null allocator is the default one.
        unsafe {
            let uuid = CFRetained::from_raw(CGDisplayCreateUUIDFromDisplayID(display)?);
            let text = CFRetained::from_raw(CFUUIDCreateString(std::ptr::null(), &uuid)?);
            Some(text.to_string())
        }
    }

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
            let name = screen.localizedName().to_string();
            out.push((
                ScreenInfo {
                    index: 0,
                    id: uuid(&screen).map(|uuid| format!("{name}#{uuid}")),
                    name,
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

    /// Opens the window; also returns the monitor it is on.
    pub fn open(spec: &WindowSpec, id: &str) -> anyhow::Result<(NativeWindow, ScreenInfo)> {
        let spec = spec.clone();
        let id = id.to_string();
        run_on_main(move |mtm| {
            let found = read(mtm);
            let infos = ordered(found.iter().map(|(info, _)| info.clone()).collect());
            let chosen = pick(&infos, &spec.display)
                .ok_or_else(|| anyhow::anyhow!("{} is not connected", spec.display))?;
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
            let native = NativeWindow {
                window: MainThreadBound::new(window, mtm),
                view,
            };
            Ok((native, chosen.clone()))
        })
    }

    pub fn hide(native: &NativeWindow) {
        run_on_main(|mtm| native.window.get(mtm).orderOut(None));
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
            id: Some(format!("{name}#{}-UUID", name.to_uppercase())),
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
        assert_eq!(spec.display, Display::Index(0));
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
    fn a_monitor_is_found_by_its_id_wherever_it_stands() {
        let desk = screen("desk", 0.0, 0.0, true);
        let wall = screen("wall", -1920.0, 0.0, false);
        let id = Display::Id(wall.id.clone().unwrap());
        let both = ordered(vec![desk.clone(), wall.clone()]);
        assert_eq!(pick(&both, &id).unwrap().index, 0);
        let mut moved = wall.clone();
        moved.x = 1920.0;
        assert_eq!(pick(&ordered(vec![desk.clone(), moved]), &id).unwrap().index, 1);
        // macOS numbers the names of two monitors of one model.
        let renamed = Display::Id("wall (2)#wall-uuid".into());
        assert_eq!(pick(&both, &renamed).unwrap().name, "wall");
        assert!(pick(&[desk], &id).is_none(), "it never opens on another monitor");
    }

    #[test]
    fn a_place_in_the_list_without_a_monitor_is_none() {
        let list = ordered(vec![
            screen("left", -1920.0, 0.0, false),
            screen("main", 0.0, 0.0, true),
        ]);
        assert_eq!(pick(&list, &Display::Index(0)).unwrap().name, "left");
        assert_eq!(pick(&list, &Display::Index(1)).unwrap().name, "main");
        assert!(pick(&list, &Display::Index(2)).is_none());
        assert!(pick(&[], &Display::Index(0)).is_none());
    }

    #[test]
    fn a_window_stands_while_its_monitor_is_where_it_was() {
        let wall = screen("wall", 1920.0, 0.0, false);
        let desk = screen("desk", 0.0, 0.0, true);
        let window = |screen| Window {
            handle: None,
            screen,
            #[cfg(target_os = "macos")]
            native: None,
        };
        let open = window(Some(wall.clone()));
        assert!(open.stands(&[desk.clone(), wall.clone()]));
        assert!(!open.stands(std::slice::from_ref(&desk)), "unplugged");
        let mut moved = wall.clone();
        moved.x = -1920.0;
        assert!(!open.stands(&[desk.clone(), moved]), "arranged anew");
        assert!(window(None).stands(&[desk]), "the sink's own window");
    }

    #[test]
    fn a_monitor_is_named_as_an_operator_knows_it() {
        assert_eq!(Display::Index(1).to_string(), "monitor 2");
        assert_eq!(Display::Id("EPSON PJ#37D8832A".into()).to_string(), "the monitor \"EPSON PJ\"");
        let spec: WindowSpec = serde_json::from_value(serde_json::json!({ "display": "EPSON PJ#37D8832A" })).unwrap();
        assert_eq!(spec.display, Display::Id("EPSON PJ#37D8832A".into()));
        spec.validate("out").unwrap();
        let empty: WindowSpec = serde_json::from_value(serde_json::json!({ "display": "" })).unwrap();
        assert!(empty.validate("out").is_err());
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
