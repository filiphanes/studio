//! `pagesrc`: a web page as a live source, with alpha and sound.
//!
//! ```text
//! pagesrc url="http://127.0.0.1:8080/…" width=1920 height=1080 framerate=50/1
//!   pad video   video/x-raw, BGRA, straight alpha
//!   pad audio   audio/x-raw, F32LE, stereo, 48 kHz; silence while the page plays nothing
//! ```
//!
//! The page runs in a process of its own, `gst-page` (ext/gst/engine/page, whose main.rs has the protocol): a browser that
//! crashes takes no output with it. Two threads belong to a running source:
//!
//! - **the keeper** starts the program, reads its pictures and sound, and starts it again a second after it ends.
//!   Meanwhile the last picture stays;
//! - **the pacer** runs on the pipeline's clock. For each frame it sends the last picture and the sound that goes with
//!   it, then asks the page for the next one. A program that answers nothing for 5 s hangs, and is ended.
//!
//! The source is live and never waits for the page: before its first picture, and without the network, it sends clear
//! ones. A picture that did not change is sent again by reference, not copied.

use std::collections::VecDeque;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use anyhow::Context;
use gst::glib;
use gst::prelude::*;
use gst::subclass::prelude::*;
use gstreamer as gst;
use gstreamer_app as gst_app;

const RESTART: Duration = Duration::from_secs(1);
/// A program that answers nothing for this long hangs. The first answer takes longer: Chromium starts from disk.
const HANGS: Duration = Duration::from_secs(5);
const HANGS_AT_START: Duration = Duration::from_secs(30);

const RATE: usize = 48_000;
/// Stereo samples (interleaved) in `ms` milliseconds.
const fn samples(ms: usize) -> usize {
    RATE / 1000 * ms * 2
}
/// The sound a page keeps in hand against uneven delivery, and the most of it: more would be heard as a delay.
const SOUND_READY: usize = samples(30);
const SOUND_MOST: usize = samples(120);

/// How much earlier than the next one a picture ends. The mixer drops a picture that is over for free only when it ended
/// before the frame being mixed; one that ends at that very time, as every second picture of a 60p page does in a 30p
/// Channel, costs a round of mixing that waits for the next picture of every layer (a camera then took 40 ms, not 10).
const PICTURE_GAP: gst::ClockTime = gst::ClockTime::from_useconds(1);

/// Registers the element. Once per process, after `gst::init`.
pub fn register() -> Result<(), glib::BoolError> {
    gst::Element::register(None, "pagesrc", gst::Rank::NONE, PageSrc::static_type())
}

/// The program, when it is installed: the one built here (ext/gst/engine/page/Makefile), `../page/<platform>/gst-page`
/// from the engine's own folder, or else that of the extension `gst-page`, when it is on and fits the hub
/// (`STUDIO_EXTENSION_DIRS`). `STUDIO_GST_PAGE` names another.
pub fn program() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("STUDIO_GST_PAGE") {
        return Some(PathBuf::from(path)).filter(|path| path.is_file());
    }
    let exe = std::env::current_exe().ok()?;
    // Past a link to the engine. Not on Windows, whose answer (`\\?\C:\…`) Chromium would take for its folder.
    #[cfg(unix)]
    let exe = exe.canonicalize().ok()?;
    let dirs = std::env::var("STUDIO_EXTENSION_DIRS").unwrap_or_default();
    candidates(&exe, &dirs)?.into_iter().find(|path| path.is_file())
}

fn candidates(exe: &Path, extension_dirs: &str) -> Option<Vec<PathBuf>> {
    let folder = exe.parent()?;
    let platform = folder.file_name()?;
    let name = format!("gst-page{}", std::env::consts::EXE_SUFFIX);
    let built = folder.parent()?.join("page").join(platform).join(&name);
    let dirs: serde_json::Value = serde_json::from_str(extension_dirs).unwrap_or_default();
    let installed = dirs["gst-page"].as_str().map(|dir| Path::new(dir).join("bin").join(platform).join(&name));
    Some([Some(built), installed].into_iter().flatten().collect())
}

glib::wrapper! {
    pub struct PageSrc(ObjectSubclass<imp::PageSrc>)
        @extends gst::Bin, gst::Element, gst::Object, @implements gst::ChildProxy;
}

#[derive(Debug, Clone)]
struct Settings {
    url: String,
    width: i32,
    height: i32,
    framerate: gst::Fraction,
}

impl Settings {
    fn picture_size(&self) -> usize {
        self.width as usize * self.height as usize * 4
    }

    /// When frame `n` is due, from running time 0.
    fn due(&self, n: u64) -> gst::ClockTime {
        let (num, den) = (self.framerate.numer() as u128, self.framerate.denom() as u128);
        gst::ClockTime::from_nseconds((n as u128 * 1_000_000_000 * den / num) as u64)
    }

    /// The first frame that is due at `time` or later.
    fn frame_at(&self, time: gst::ClockTime) -> u64 {
        let (num, den) = (self.framerate.numer() as u128, self.framerate.denom() as u128);
        (time.nseconds() as u128 * num).div_ceil(1_000_000_000 * den) as u64
    }

    /// The sound (stereo frames) before frame `n`.
    fn sound_before(&self, n: u64) -> u64 {
        let (num, den) = (self.framerate.numer() as u128, self.framerate.denom() as u128);
        (n as u128 * RATE as u128 * den / num) as u64
    }
}

/// What the keeper and the pacer share.
struct Page {
    settings: Settings,
    state: Mutex<State>,
    wake: Condvar,
}

struct State {
    /// The source is going away: the keeper ends.
    closed: bool,
    /// The pipeline plays: the pacer runs.
    playing: bool,
    /// The running program and the way to ask it for a frame.
    program: Option<(Child, ChildStdin)>,
    /// Since when the program owes an answer, and whether it has ever given one.
    asked: Option<Instant>,
    answered: bool,
    picture: gst::Buffer,
    sound: Sound,
}

/// The page's sound on its way to the pacer.
#[derive(Default)]
struct Sound {
    waiting: VecDeque<f32>,
    /// Enough has come to play without gaps.
    running: bool,
}

impl Sound {
    fn put(&mut self, bytes: &[u8]) {
        self.waiting
            .extend(bytes.as_chunks::<4>().0.iter().map(|sample| f32::from_le_bytes(*sample)));
        if self.waiting.len() > SOUND_MOST {
            self.waiting.drain(..self.waiting.len() - SOUND_READY);
        }
        self.running |= self.waiting.len() >= SOUND_READY;
    }

    /// The next `count` samples as bytes. Silence before there is enough, and to the end of a sound that ran out.
    fn take(&mut self, count: usize) -> Vec<u8> {
        let ready = if self.running { count.min(self.waiting.len()) } else { 0 };
        self.running = self.running && ready == count;
        let mut bytes: Vec<u8> = self.waiting.drain(..ready).flat_map(f32::to_le_bytes).collect();
        bytes.resize(count * 4, 0);
        bytes
    }
}

impl Page {
    fn new(settings: Settings) -> Arc<Self> {
        let clear = gst::Buffer::from_mut_slice(vec![0u8; settings.picture_size()]);
        Arc::new(Self {
            settings,
            state: Mutex::new(State {
                closed: false,
                playing: false,
                program: None,
                asked: None,
                answered: false,
                picture: clear,
                sound: Sound::default(),
            }),
            wake: Condvar::new(),
        })
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Waits until `done`, at most for `time`. True when it is done.
    fn wait(&self, time: Duration, done: impl Fn(&State) -> bool) -> bool {
        let waited = self.wake.wait_timeout_while(self.state(), time, |state| !done(state));
        let (state, _) = waited.unwrap_or_else(|poisoned| poisoned.into_inner());
        done(&state)
    }

    /// The keeper: runs the program until the source is closed.
    fn keep(&self, program: &std::path::Path) {
        while !self.state().closed {
            let profile = profile_folder();
            match self.run(program, &profile) {
                Ok(()) => tracing::warn!(url = self.settings.url, "the page's browser ended"),
                Err(err) => tracing::warn!(url = self.settings.url, "the page's browser: {err:#}"),
            }
            remove_folder(&profile);
            self.wait(RESTART, |state| state.closed);
        }
    }

    /// One run of the program, to its end.
    fn run(&self, program: &std::path::Path, profile: &std::path::Path) -> anyhow::Result<()> {
        let Settings { url, width, height, framerate } = &self.settings;
        let fps = (framerate.numer() as f64 / framerate.denom() as f64).ceil();
        let mut child = Command::new(program)
            .args([width.to_string(), height.to_string(), fps.to_string()])
            .arg(profile)
            .arg(url)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .with_context(|| format!("cannot start {}", program.display()))?;
        let (ticks, messages) = child.stdin.take().zip(child.stdout.take()).context("no pipes")?;
        {
            let mut state = self.state();
            state.program = Some((child, ticks));
            (state.asked, state.answered) = (None, false);
            if state.closed {
                state.end_program();
            }
        }
        let read = self.read(messages);
        let program = self.state().program.take();
        if let Some((mut child, _)) = program {
            let _ = child.kill();
            let _ = child.wait();
        }
        read
    }

    /// Reads the program's messages until it ends.
    fn read(&self, mut messages: ChildStdout) -> anyhow::Result<()> {
        loop {
            let mut header = [0; 5];
            if messages.read_exact(&mut header).is_err() {
                return Ok(());
            }
            let length = u32::from_le_bytes([header[1], header[2], header[3], header[4]]) as usize;
            match header[0] {
                b'v' if length == self.settings.picture_size() => {
                    let mut picture = gst::Buffer::with_size(length)?;
                    {
                        let picture = picture.get_mut().context("a new buffer")?;
                        messages.read_exact(&mut picture.map_writable()?)?;
                    }
                    self.state().picture = picture;
                }
                b'a' if length <= samples(1000) * 4 => {
                    let mut sound = vec![0; length];
                    messages.read_exact(&mut sound)?;
                    self.state().sound.put(&sound);
                }
                b't' if length == 0 => {
                    let mut state = self.state();
                    (state.asked, state.answered) = (None, true);
                }
                kind => anyhow::bail!("an unknown message ({kind}, {length} bytes)"),
            }
        }
    }

    /// The pacer: one picture and its sound per frame, while the pipeline plays.
    fn pace(&self, clock: &gst::Clock, base: gst::ClockTime, video: &gst_app::AppSrc, audio: &gst_app::AppSrc) {
        let running = || clock.time().saturating_sub(base);
        let settings = &self.settings;
        let mut n = settings.frame_at(running());
        loop {
            let due = settings.due(n);
            if self.wait(due.saturating_sub(running()).into(), |state| !state.playing) {
                return;
            }
            let duration = settings.due(n + 1) - due;
            let count = (settings.sound_before(n + 1) - settings.sound_before(n)) as usize * 2;
            let (picture, sound) = {
                let mut state = self.state();
                let now = (state.picture.copy(), state.sound.take(count));
                state.ask();
                now
            };
            // A refusal means that the pipeline is stopping; the next wait ends the loop.
            let _ = video.push_buffer(stamped(picture, due, duration - PICTURE_GAP));
            let _ = audio.push_buffer(stamped(gst::Buffer::from_mut_slice(sound), due, duration));
            // A machine that stood still goes on with the present frame, not with all it missed.
            n = (n + 1).max(settings.frame_at(running()).saturating_sub(1));
        }
    }

    fn set_playing(&self, playing: bool) {
        self.state().playing = playing;
        self.wake.notify_all();
    }

    fn close(&self) {
        let mut state = self.state();
        state.closed = true;
        state.end_program();
        drop(state);
        self.wake.notify_all();
    }
}

impl State {
    /// Asks the page for its next picture, and ends a program that stopped answering (the keeper starts another).
    fn ask(&mut self) {
        let limit = if self.answered { HANGS } else { HANGS_AT_START };
        if self.asked.is_some_and(|since| since.elapsed() > limit) {
            tracing::warn!("the page's browser does not answer");
            self.end_program();
        } else if let Some((_, ticks)) = &mut self.program {
            // The pipe holds the asks of minutes, so this never waits. An error is the program's end, which the keeper sees.
            let _ = ticks.write_all(b".");
            self.asked.get_or_insert_with(Instant::now);
        }
    }

    fn end_program(&mut self) {
        self.asked = None;
        if let Some((child, _)) = &mut self.program {
            let _ = child.kill();
        }
    }
}

fn stamped(mut buffer: gst::Buffer, time: gst::ClockTime, duration: gst::ClockTime) -> gst::Buffer {
    let stamp = buffer.make_mut();
    stamp.set_pts(time);
    stamp.set_duration(duration);
    buffer
}

/// A browser profile for one run: two browsers cannot share one, and nothing in it is kept.
fn profile_folder() -> PathBuf {
    static RUNS: AtomicU64 = AtomicU64::new(0);
    let run = RUNS.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!("gst-page-{}-{run}", std::process::id()))
}

/// The browser's other processes end just after it and may still write.
fn remove_folder(folder: &std::path::Path) {
    for _ in 0..10 {
        match std::fs::remove_dir_all(folder) {
            Err(err) if err.kind() != std::io::ErrorKind::NotFound => std::thread::sleep(Duration::from_millis(50)),
            _ => return,
        }
    }
}

mod imp {
    use super::*;

    pub struct PageSrc {
        settings: Mutex<Settings>,
        video: gst_app::AppSrc,
        audio: gst_app::AppSrc,
        /// From READY on: the page and its keeper.
        page: Mutex<Option<(Arc<Page>, JoinHandle<()>)>>,
        pacer: Mutex<Option<JoinHandle<()>>>,
    }

    /// A live source that the pacer fills. Two buffers at most wait in it: older ones go, so nothing falls behind.
    fn source(name: &str) -> gst_app::AppSrc {
        gst_app::AppSrc::builder()
            .name(name)
            .is_live(true)
            .format(gst::Format::Time)
            .max_buffers(2)
            .max_bytes(0)
            .leaky_type(gst_app::AppLeakyType::Downstream)
            .build()
    }

    fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
        mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    #[glib::object_subclass]
    impl ObjectSubclass for PageSrc {
        const NAME: &'static str = "StudioPageSrc";
        type Type = super::PageSrc;
        type ParentType = gst::Bin;

        fn new() -> Self {
            Self {
                settings: Mutex::new(Settings {
                    url: String::new(),
                    width: 1920,
                    height: 1080,
                    framerate: gst::Fraction::new(50, 1),
                }),
                video: source("picture"),
                audio: source("sound"),
                page: Mutex::new(None),
                pacer: Mutex::new(None),
            }
        }
    }

    impl ObjectImpl for PageSrc {
        fn properties() -> &'static [glib::ParamSpec] {
            static PROPERTIES: LazyLock<Vec<glib::ParamSpec>> = LazyLock::new(|| {
                let size = |name, nick, default| {
                    glib::ParamSpecInt::builder(name)
                        .nick(nick)
                        .minimum(16)
                        .maximum(7680)
                        .default_value(default)
                        .mutable_ready()
                        .build()
                };
                vec![
                    glib::ParamSpecString::builder("url").nick("The page").mutable_ready().build(),
                    size("width", "Page width", 1920),
                    size("height", "Page height", 1080),
                    gst::ParamSpecFraction::builder("framerate")
                        .nick("Pictures per second")
                        .minimum(gst::Fraction::new(1, 1))
                        .maximum(gst::Fraction::new(240, 1))
                        .default_value(gst::Fraction::new(50, 1))
                        .mutable_ready()
                        .build(),
                ]
            });
            &PROPERTIES
        }

        fn set_property(&self, _id: usize, value: &glib::Value, spec: &glib::ParamSpec) {
            let mut settings = lock(&self.settings);
            match spec.name() {
                "url" => settings.url = value.get::<Option<String>>().ok().flatten().unwrap_or_default(),
                "width" => settings.width = value.get().expect("checked by GObject"),
                "height" => settings.height = value.get().expect("checked by GObject"),
                "framerate" => settings.framerate = value.get().expect("checked by GObject"),
                _ => unreachable!(),
            }
        }

        fn property(&self, _id: usize, spec: &glib::ParamSpec) -> glib::Value {
            let settings = lock(&self.settings);
            match spec.name() {
                "url" => settings.url.to_value(),
                "width" => settings.width.to_value(),
                "height" => settings.height.to_value(),
                "framerate" => settings.framerate.to_value(),
                _ => unreachable!(),
            }
        }

        fn constructed(&self) {
            self.parent_constructed();
            let bin = self.obj();
            for (name, source) in [("video", &self.video), ("audio", &self.audio)] {
                bin.add(source).expect("a new bin takes a source");
                let template = bin.pad_template(name).expect("declared below");
                let pad = gst::GhostPad::builder_from_template_with_target(&template, &source.static_pad("src").expect("a source has a pad"))
                    .expect("a free pad")
                    .name(name)
                    .build();
                bin.add_pad(&pad).expect("a new name");
            }
        }
    }

    impl GstObjectImpl for PageSrc {}

    impl ElementImpl for PageSrc {
        fn metadata() -> Option<&'static gst::subclass::ElementMetadata> {
            static METADATA: LazyLock<gst::subclass::ElementMetadata> = LazyLock::new(|| {
                gst::subclass::ElementMetadata::new("Web page", "Source/Audio/Video", "A web page with alpha and sound, drawn in a process of its own", "Studio Hub")
            });
            Some(&METADATA)
        }

        fn pad_templates() -> &'static [gst::PadTemplate] {
            static TEMPLATES: LazyLock<Vec<gst::PadTemplate>> = LazyLock::new(|| {
                [("video", "video/x-raw"), ("audio", "audio/x-raw")]
                    .into_iter()
                    .map(|(name, media)| {
                        gst::PadTemplate::new(name, gst::PadDirection::Src, gst::PadPresence::Always, &gst::Caps::new_empty_simple(media))
                            .expect("a valid template")
                    })
                    .collect()
            });
            &TEMPLATES
        }

        fn change_state(&self, change: gst::StateChange) -> Result<gst::StateChangeSuccess, gst::StateChangeError> {
            match change {
                gst::StateChange::NullToReady => self.open()?,
                gst::StateChange::PlayingToPaused => self.pause(),
                _ => {}
            }
            let done = self.parent_change_state(change)?;
            match change {
                gst::StateChange::PausedToPlaying => self.play()?,
                gst::StateChange::ReadyToNull => self.close(),
                _ => {}
            }
            Ok(done)
        }
    }

    impl BinImpl for PageSrc {}

    impl PageSrc {
        fn open(&self) -> Result<(), gst::StateChangeError> {
            let Some(program) = program() else {
                gst::element_imp_error!(self, gst::ResourceError::NotFound, ["The browser source is not installed (ext/gst/README.md \"Web pages\")"]);
                return Err(gst::StateChangeError);
            };
            let settings = lock(&self.settings).clone();
            if settings.url.is_empty() {
                gst::element_imp_error!(self, gst::ResourceError::Settings, ["A page source needs a url"]);
                return Err(gst::StateChangeError);
            }
            self.video.set_caps(Some(
                &gst::Caps::builder("video/x-raw")
                    .field("format", "BGRA")
                    .field("width", settings.width)
                    .field("height", settings.height)
                    .field("framerate", settings.framerate)
                    .field("pixel-aspect-ratio", gst::Fraction::new(1, 1))
                    .build(),
            ));
            self.audio.set_caps(Some(
                &gst::Caps::builder("audio/x-raw")
                    .field("format", "F32LE")
                    .field("layout", "interleaved")
                    .field("rate", RATE as i32)
                    .field("channels", 2)
                    .build(),
            ));
            let page = Page::new(settings);
            let keeper = std::thread::spawn({
                let page = page.clone();
                move || page.keep(&program)
            });
            *lock(&self.page) = Some((page, keeper));
            Ok(())
        }

        fn play(&self) -> Result<(), gst::StateChangeError> {
            let bin = self.obj();
            let (Some(clock), Some(base)) = (bin.clock(), bin.base_time()) else {
                return Err(gst::StateChangeError);
            };
            let Some(page) = lock(&self.page).as_ref().map(|(page, _)| page.clone()) else {
                return Err(gst::StateChangeError);
            };
            page.set_playing(true);
            let (video, audio) = (self.video.clone(), self.audio.clone());
            *lock(&self.pacer) = Some(std::thread::spawn(move || page.pace(&clock, base, &video, &audio)));
            Ok(())
        }

        fn pause(&self) {
            if let Some((page, _)) = &*lock(&self.page) {
                page.set_playing(false);
            }
            if let Some(pacer) = lock(&self.pacer).take() {
                let _ = pacer.join();
            }
        }

        fn close(&self) {
            if let Some((page, keeper)) = lock(&self.page).take() {
                page.close();
                let _ = keeper.join();
            }
        }
    }
}

#[cfg(test)]
#[path = "tests/page.rs"]
mod tests;
