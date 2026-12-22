//! gst-page: one web page, drawn off screen by Chromium (CEF), as a stream of pictures and sound for the engine's
//! `pagesrc` (ext/gst/engine/src/page.rs), which starts one of these per page and starts it again if it ends.
//!
//! ```text
//! gst-page <width> <height> <fps> <profile folder> <url>
//!
//! stdin    one byte per frame of the show: "draw what the page looks like now". Its end is the end of this process,
//!          so an engine that crashes leaves no browser behind.
//! stdout   messages: kind (u8), length (u32 LE), payload
//!            v  a picture, BGRA with straight alpha, width × height × 4 bytes; only when the page changed
//!            a  sound, interleaved stereo f32 LE at 48 kHz; only while the page plays any
//!            t  a frame was asked for: the browser is alive (no payload)
//! stderr   the log
//! ```
//!
//! **The engine's clock draws the page** (`send_external_begin_frame`), so an animation moves by one frame per frame of
//! the show. Chromium's own timer would run beside that clock and repeat or skip a frame now and then.
//!
//! **Pipes, not shared memory:** a 1080p picture takes 1.2 ms through a pipe, the same code runs on three systems, and
//! nothing is left behind when either side dies.
//!
//! **Only a page that loaded is shown.** A failed load, or a 5xx answer (a hub that is still starting), sends no
//! picture and is tried again every second, so the engine keeps showing the last good one. An empty picture right after
//! a load is held back for a second: Chromium may draw one before the content, and a graphics page is empty until it
//! has reached its hub. When the renderer process dies this process ends too: starting again is the engine's one way to
//! recover.
//!
//! The process ends without Chromium's shutdown: the profile is a temporary folder that the engine deletes.
#![cfg_attr(windows, windows_subsystem = "windows")]

use std::cell::RefCell;
use std::ffi::c_int;
use std::fs::File;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::{Arc, Mutex};

use cef::args::Args;
use cef::rc::Rc as _;
use cef::*;

mod os;
mod pixels;

const RETRY_MS: i64 = 1000;
/// A page whose load never ends (a camera's MJPEG picture) is shown after this.
const SHOW_ANYWAY_MS: i64 = 3000;
/// How long after a load an empty picture is held back.
const EMPTY_MS: i64 = 1000;
const SAMPLE_RATE: i32 = 48_000;

struct Page {
    url: String,
    width: i32,
    height: i32,
    out: Mutex<Output>,
    /// The page has loaded: its pictures are sent.
    shown: AtomicBool,
    /// The main frame is loading.
    loading: AtomicBool,
    /// Nothing is drawn yet since the load: empty pictures are held back.
    empty: AtomicBool,
    /// A frame is asked for and not begun, so more ticks add nothing.
    ticked: AtomicBool,
}

struct Output {
    pipe: File,
    buffer: Vec<u8>,
}

impl Output {
    /// Sends one message; the engine being gone ends the process.
    fn send(&mut self, kind: u8, payload: &[&[u8]]) {
        let length: usize = payload.iter().map(|part| part.len()).sum();
        let mut header = [kind, 0, 0, 0, 0];
        header[1..].copy_from_slice(&(length as u32).to_le_bytes());
        for part in std::iter::once(&header[..]).chain(payload.iter().copied()) {
            if self.pipe.write_all(part).is_err() {
                os::exit(0);
            }
        }
    }
}

impl Page {
    fn send(&self, kind: u8, payload: &[&[u8]]) {
        self.output().send(kind, payload);
    }

    fn output(&self) -> std::sync::MutexGuard<'_, Output> {
        self.out.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Shows the page from now on. What it drew while hidden was dropped, so all of it is drawn again.
    fn show(self: &Arc<Self>) {
        self.shown.store(true, Relaxed);
        self.later(EMPTY_MS, |page| {
            if page.empty.swap(false, Relaxed) {
                page.draw_again();
            }
        });
        self.draw_again();
    }

    fn draw_again(&self) {
        with_browser(|host, _| host.invalidate(PaintElementType::VIEW));
    }

    /// The page did not load: hides it and loads it again soon.
    fn retry(self: &Arc<Self>, why: &str) {
        eprintln!("gst-page: {}: {why}; trying again", self.url);
        self.shown.store(false, Relaxed);
        self.loading.store(false, Relaxed);
        self.later(RETRY_MS, |page| {
            with_browser(|_, frame| frame.load_url(Some(&page.url.as_str().into())))
        });
    }

    /// Runs `work` on the browser's thread, `delay` ms from now.
    fn later(self: &Arc<Self>, delay: i64, work: fn(&Arc<Page>)) {
        post_delayed_task(ThreadId::UI, Some(&mut Work::new(self.clone(), work)), delay);
    }
}

thread_local! {
    /// The browser, on its thread (the main one).
    static BROWSER: RefCell<Option<Browser>> = const { RefCell::new(None) };
}

fn with_browser(run: impl FnOnce(BrowserHost, Frame)) {
    let browser = BROWSER.with_borrow(|browser| browser.clone());
    if let Some((host, frame)) = browser.and_then(|browser| Some((browser.host()?, browser.main_frame()?))) {
        run(host, frame);
    }
}

fn is_main(frame: Option<&mut Frame>) -> bool {
    frame.is_some_and(|frame| frame.is_main() == 1)
}

wrap_task! {
    struct Work {
        page: Arc<Page>,
        work: fn(&Arc<Page>),
    }

    impl Task {
        fn execute(&self) {
            (self.work)(&self.page);
        }
    }
}

wrap_app! {
    struct Program;

    impl App {
        fn on_before_command_line_processing(&self, process: Option<&CefString>, line: Option<&mut CommandLine>) {
            // Only the browser process: it hands its switches on to the others.
            let Some(line) = line.filter(|_| process.is_none_or(|process| process.to_string().is_empty())) else { return };
            for switch in [
                "autoplay-policy=no-user-gesture-required",
                "disable-background-timer-throttling",
                "disable-renderer-backgrounding",
                "disable-component-update",
                "noerrdialogs",
                // No question for a password on the show machine's screen.
                "use-mock-keychain",
                "password-store=basic",
            ] {
                match switch.split_once('=') {
                    Some((name, value)) => line.append_switch_with_value(Some(&name.into()), Some(&value.into())),
                    None => line.append_switch(Some(&switch.into())),
                }
            }
            // A Linux machine without a desktop: nothing here opens a window.
            #[cfg(target_os = "linux")]
            if ["DISPLAY", "WAYLAND_DISPLAY"].iter().all(|name| std::env::var_os(name).is_none_or(|value| value.is_empty())) {
                line.append_switch_with_value(Some(&"ozone-platform".into()), Some(&"headless".into()));
            }
        }
    }
}

wrap_client! {
    struct PageClient {
        page: Arc<Page>,
    }

    impl Client {
        fn render_handler(&self) -> Option<RenderHandler> {
            Some(Pictures::new(self.page.clone()))
        }

        fn audio_handler(&self) -> Option<AudioHandler> {
            Some(Sound::new(self.page.clone()))
        }

        fn load_handler(&self) -> Option<LoadHandler> {
            Some(Loading::new(self.page.clone()))
        }

        fn request_handler(&self) -> Option<RequestHandler> {
            Some(Requests::new())
        }

        fn life_span_handler(&self) -> Option<LifeSpanHandler> {
            Some(LifeSpan::new())
        }

        fn jsdialog_handler(&self) -> Option<JsdialogHandler> {
            Some(Dialogs::new())
        }
    }
}

wrap_render_handler! {
    struct Pictures {
        page: Arc<Page>,
    }

    impl RenderHandler {
        fn view_rect(&self, _browser: Option<&mut Browser>, rect: Option<&mut Rect>) {
            if let Some(rect) = rect {
                *rect = Rect { x: 0, y: 0, width: self.page.width, height: self.page.height };
            }
        }

        fn on_paint(&self, _browser: Option<&mut Browser>, kind: PaintElementType, _dirty: Option<&[Rect]>, buffer: *const u8, width: c_int, height: c_int) {
            let page = &self.page;
            if kind != PaintElementType::VIEW || (width, height) != (page.width, page.height) || !page.shown.load(Relaxed) {
                return;
            }
            // SAFETY: CEF passes width × height BGRA pixels that stay valid during this call.
            let picture = unsafe { std::slice::from_raw_parts(buffer, width as usize * height as usize * 4) };
            if page.empty.load(Relaxed) {
                if picture.iter().all(|byte| *byte == 0) {
                    return;
                }
                page.empty.store(false, Relaxed);
            }
            let mut out = page.output();
            let mut buffer = std::mem::take(&mut out.buffer);
            pixels::straighten(picture, &mut buffer);
            out.send(b'v', &[&buffer]);
            out.buffer = buffer;
        }
    }
}

// With a handler the sound comes here instead of going to the machine's speakers.
wrap_audio_handler! {
    struct Sound {
        page: Arc<Page>,
    }

    impl AudioHandler {
        fn audio_parameters(&self, _browser: Option<&mut Browser>, params: Option<&mut AudioParameters>) -> c_int {
            if let Some(params) = params {
                params.channel_layout = ChannelLayout::LAYOUT_STEREO;
                params.sample_rate = SAMPLE_RATE;
                params.frames_per_buffer = SAMPLE_RATE / 100;
            }
            1
        }

        fn on_audio_stream_packet(&self, _browser: Option<&mut Browser>, data: *mut *const f32, frames: c_int, _pts: i64) {
            // SAFETY: CEF passes one pointer per channel (stereo, as asked for), each to `frames` samples.
            let [left, right] = unsafe { [*data, *data.add(1)].map(|channel| std::slice::from_raw_parts(channel, frames as usize)) };
            let bytes: Vec<u8> = left.iter().zip(right).flat_map(|(l, r)| [l.to_le_bytes(), r.to_le_bytes()]).flatten().collect();
            self.page.send(b'a', &[&bytes]);
        }
    }
}

wrap_load_handler! {
    struct Loading {
        page: Arc<Page>,
    }

    impl LoadHandler {
        fn on_load_start(&self, _browser: Option<&mut Browser>, frame: Option<&mut Frame>, _transition: TransitionType) {
            if is_main(frame) {
                self.page.loading.store(true, Relaxed);
                self.page.empty.store(true, Relaxed);
                self.page.later(SHOW_ANYWAY_MS, |page| {
                    if page.loading.load(Relaxed) {
                        page.show();
                    }
                });
            }
        }

        fn on_load_end(&self, _browser: Option<&mut Browser>, frame: Option<&mut Frame>, status: c_int) {
            // A failed load ends here too, after `on_load_error`.
            if is_main(frame) && self.page.loading.swap(false, Relaxed) {
                match status {
                    500.. => self.page.retry(&format!("HTTP {status}")),
                    _ => self.page.show(),
                }
            }
        }

        fn on_load_error(&self, _browser: Option<&mut Browser>, frame: Option<&mut Frame>, code: Errorcode, text: Option<&CefString>, _url: Option<&CefString>) {
            // An aborted load is one that another load replaced.
            if is_main(frame) && code != Errorcode::ABORTED {
                self.page.retry(&text.map(|text| text.to_string()).unwrap_or_default());
            }
        }
    }
}

wrap_request_handler! {
    struct Requests;

    impl RequestHandler {
        fn on_render_process_terminated(&self, _browser: Option<&mut Browser>, _status: TerminationStatus, code: c_int, text: Option<&CefString>) {
            eprintln!("gst-page: the page's process ended ({code} {})", text.map(|text| text.to_string()).unwrap_or_default());
            os::exit(1);
        }
    }
}

// Nothing a page does may open a window on the show machine's screen.
wrap_life_span_handler! {
    struct LifeSpan;

    impl LifeSpanHandler {
        fn on_before_popup(
            &self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>, _id: c_int, _url: Option<&CefString>, _name: Option<&CefString>,
            _disposition: WindowOpenDisposition, _gesture: c_int, _features: Option<&PopupFeatures>, _info: Option<&mut WindowInfo>,
            _client: Option<&mut Option<Client>>, _settings: Option<&mut BrowserSettings>, _extra: Option<&mut Option<DictionaryValue>>,
            _no_access: Option<&mut c_int>,
        ) -> c_int {
            1
        }
    }
}

wrap_jsdialog_handler! {
    struct Dialogs;

    impl JsdialogHandler {
        fn on_jsdialog(
            &self, _browser: Option<&mut Browser>, _origin: Option<&CefString>, _kind: JsdialogType, _text: Option<&CefString>,
            _default: Option<&CefString>, _callback: Option<&mut JsdialogCallback>, suppress: Option<&mut c_int>,
        ) -> c_int {
            if let Some(suppress) = suppress {
                *suppress = 1;
            }
            0
        }
    }
}

/// Reads the ticks: each asks the page for a frame, and their end is the engine's.
fn follow_ticks(page: Arc<Page>) {
    let mut ticks = [0; 64];
    while let Ok(1..) = std::io::stdin().read(&mut ticks) {
        if !page.ticked.swap(true, Relaxed) {
            page.later(0, |page| {
                page.ticked.store(false, Relaxed);
                with_browser(|host, _| host.send_external_begin_frame());
                page.send(b't', &[]);
            });
        }
    }
    os::exit(0);
}

fn main() {
    os::load();
    api_hash(sys::CEF_API_VERSION_LAST, 0);
    let args = Args::new();
    let mut program = Program::new();
    // Chromium starts this executable again for its other processes (`--type=…`), which end here.
    let code = execute_process(Some(args.as_main_args()), Some(&mut program), std::ptr::null_mut());
    if code >= 0 {
        std::process::exit(code);
    }

    let words: Vec<String> = std::env::args().skip(1).collect();
    let [width, height, fps, profile, url] = &words[..] else {
        eprintln!("usage: gst-page <width> <height> <fps> <profile folder> <url>");
        std::process::exit(2);
    };
    let number = |text: &str| text.parse::<i32>().ok().filter(|number| *number > 0);
    let (Some(width), Some(height), Some(fps)) = (number(width), number(height), number(fps)) else {
        eprintln!("gst-page: the size and the frame rate are whole numbers above 0");
        std::process::exit(2);
    };
    let page = Arc::new(Page {
        url: url.clone(),
        width,
        height,
        out: Mutex::new(Output { pipe: os::take_stdout(), buffer: Vec::new() }),
        shown: AtomicBool::new(false),
        loading: AtomicBool::new(false),
        empty: AtomicBool::new(true),
        ticked: AtomicBool::new(false),
    });

    let folder = std::env::current_exe().ok().and_then(|exe| exe.parent().map(PathBuf::from)).unwrap_or_default();
    os::prepare();
    let mut settings = Settings {
        no_sandbox: 1,
        windowless_rendering_enabled: 1,
        command_line_args_disabled: 1,
        root_cache_path: profile.as_str().into(),
        log_severity: LogSeverity::ERROR,
        ..Default::default()
    };
    os::locate(&folder, &mut settings);
    if initialize(Some(args.as_main_args()), Some(&settings), Some(&mut program), std::ptr::null_mut()) != 1 {
        eprintln!("gst-page: Chromium did not start");
        os::exit(3);
    }
    let window = WindowInfo { windowless_rendering_enabled: 1, external_begin_frame_enabled: 1, ..Default::default() };
    let look = BrowserSettings { windowless_frame_rate: fps, background_color: 0, ..Default::default() };
    let browser = browser_host_create_browser_sync(Some(&window), Some(&mut PageClient::new(page.clone())), Some(&url.as_str().into()), Some(&look), None, None);
    if browser.is_none() {
        eprintln!("gst-page: Chromium made no page");
        os::exit(3);
    }
    BROWSER.set(browser);
    std::thread::spawn(move || follow_ticks(page));
    run_message_loop();
    os::exit(0);
}
