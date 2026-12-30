//! Captures: one audio device, its waveform, and a file per track while it records.
//!
//! ```text
//! <source> ─ capsfilter ─ audioconvert ─ appsink        the device's pipeline, on the device's own clock
//!                                          │ blocks of 200 ms
//!                       ┌──────────────────┴─────────────────┐
//!               the loudest of every 100 ms          appsrc ─ <encode> ─ filesink   one chain per track,
//!               and channel: a byte each             appsrc ─ <encode> ─ filesink   all in one pipeline
//! ```
//!
//! **Two pipelines**, so a recording starts and ends without touching the device: with the waveform on show, pressing
//! record loses nothing, and the files are closed properly (EOS) while the next recording may already run.
//!
//! **The device's clock.** The other units share the engine's clock, and a sound card would then be held to it by
//! leaving out or repeating samples. A recording must have every sample as it came, so a capture runs on the clock of
//! its device. When the device lost some (`lost`), silence of the same length takes their place: the tracks stay in
//! step with each other and with the time.
//!
//! **Cost.** One thread takes the sound, one looks after it (`keep`), and each track has the thread of its appsrc,
//! woken five times a second. The samples are gone through once for the waveform and copied once for the encoder. The
//! waveform is kept from when the device was opened: a byte per channel and 100 ms, 1.7 MB an hour for 48 channels.
//!
//! **Never over a file.** A recording makes a folder of its own; when that exists (the engine or the device was
//! restarted while it recorded) the next one is `<folder> (2)`. `recording.json` in it says when it began in show time,
//! which is what lines it up with the recorder's journal.
//!
//! **Staged, then uploaded through the hub.** The files are written to a local staging folder outside the files folder;
//! once they are closed (and `recording.json` has its end), each track is put through the hub's files API (`PUT
//! /files/<folder>/<file>`) and `recording.json` last. The hub announces them as `event/<ns>/file`, so libraries,
//! Media and other agents see them exactly as any other upload; nothing here writes past the hub into its files folder.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, mpsc};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use anyhow::{Context, anyhow, ensure};
use gst::prelude::*;
use gstreamer as gst;
use gstreamer_app as gst_app;
use serde::Deserialize;
use serde_json::{Value as Json, json};
use tokio::sync::watch;

use crate::clock::{ClockSample, local_ms};
use crate::kv::{Publish, Streams, send_stream};
use crate::files;

/// Columns of the waveform per second, and how many are sent (and handed to the encoders) at once.
pub const COLUMNS_PER_SECOND: u32 = 10;
const COLUMNS_PER_BLOCK: usize = 2;
/// The columns kept at most: more than a day. Then the older half goes.
const COLUMNS_KEPT: usize = 24 * 3600 * COLUMNS_PER_SECOND as usize;
/// The most bars one answer has (`History`).
const BARS_MAX: u32 = 4096;
/// A source of so many channels is not a sound card.
const CHANNELS_MAX: u32 = 256;

/// How often the keeper looks at the device, the files and the disk, and how often while a recording waits to begin.
const TICK: Duration = Duration::from_millis(500);
const TICK_WAITING: Duration = Duration::from_millis(20);
/// A device that was heard and is silent this long is gone: macOS does not say so. One just opened may take longer (the
/// first time, macOS asks somebody for the permission).
const STALLED: Duration = Duration::from_secs(3);
const STALLED_AT_START: Duration = Duration::from_secs(20);
/// What a card holds for us while this machine is busy, and how much it hands over at once (µs).
const DEVICE_BUFFER_US: i64 = 1_000_000;
const DEVICE_LATENCY_US: i64 = 50_000;
/// The longest gap filled with silence: a longer one is no gap but another count of the samples.
const GAP_MAX_S: u64 = 60;
/// A disk that does not keep up: so much of a track waits in memory, then silence takes the place of the rest.
const WAITING_MAX_S: u64 = 20;
/// How long the files have to be closed; one that failed never says that it is.
const CLOSE_WAIT: gst::ClockTime = gst::ClockTime::from_seconds(10);
const CLOSE_WAIT_FAILED: gst::ClockTime = gst::ClockTime::from_seconds(1);

/// One capture, as `gst/capture/<id>` holds it.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct CaptureSpec {
    pub id: String,
    /// A `gst-launch` description with one free pad of raw audio (`osxaudiosrc unique-id=…`).
    pub source: String,
    /// How many channels the device is opened with; without it, as many as it offers first.
    #[serde(default)]
    pub channels: Option<u32>,
    /// The bus key the waveform goes out on (`Wave::frame`).
    #[serde(default)]
    pub waveform: Option<String>,
    /// What is written to files; null while the device is only looked at.
    #[serde(default)]
    pub recording: Option<RecordingSpec>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct RecordingSpec {
    /// Under the files folder: `audio/2026-12-24 10-00-00`.
    pub folder: String,
    pub tracks: Vec<TrackSpec>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct TrackSpec {
    /// The device's channels in this file, from 1: one, or left and right.
    pub channels: Vec<u32>,
    /// The file's name in the folder.
    pub file: String,
    /// What makes that file of raw audio, between an `appsrc` and a `filesink`: `audioconvert ! flacenc`.
    pub encode: String,
    #[serde(default)]
    pub name: String,
}

impl CaptureSpec {
    pub fn validate(&self) -> anyhow::Result<()> {
        ensure!(!self.id.is_empty(), "a capture has no id");
        ensure!(!self.source.trim().is_empty(), "capture {:?} has no source", self.id);
        ensure!(
            self.channels.is_none_or(|n| (1..=CHANNELS_MAX).contains(&n)),
            "capture {:?}: channels is not 1 to {CHANNELS_MAX}",
            self.id
        );
        let Some(recording) = &self.recording else {
            return Ok(());
        };
        files::check_rel(&recording.folder).map_err(|err| anyhow!("capture {:?}: {err}", self.id))?;
        ensure!(!recording.tracks.is_empty(), "capture {:?}: a recording needs a track", self.id);
        let mut files = std::collections::BTreeSet::new();
        for track in &recording.tracks {
            ensure!(
                matches!(track.channels.len(), 1 | 2) && track.channels.iter().all(|c| (1..=CHANNELS_MAX).contains(c)),
                "capture {:?}: a track has one or two channels, counted from 1",
                self.id
            );
            ensure!(!track.encode.trim().is_empty(), "capture {:?}: {:?} has no encoder", self.id, track.file);
            ensure!(!track.file.contains('/'), "capture {:?}: {:?} is not a file name", self.id, track.file);
            files::check_rel(&track.file).map_err(|err| anyhow!("capture {:?}: {err}", self.id))?;
            ensure!(files.insert(track.file.to_lowercase()), "capture {:?}: two tracks are called {:?}", self.id, track.file);
        }
        Ok(())
    }

    /// Whether `other` differs in nothing but what it records: that changes while the device runs on.
    fn same_device(&self, other: &Self) -> bool {
        (&self.source, self.channels, &self.waveform) == (&other.source, other.channels, &other.waveform)
    }
}

/// A test's replacement for the hub's files API: writes the staged file to its place under the files folder.
pub type Deliver = Arc<dyn Fn(&str, &Path) -> anyhow::Result<()> + Send + Sync>;

/// What a capture needs of the engine.
#[derive(Clone)]
pub struct Host {
    /// The files folder (where a recording's destination folder is checked, never written directly).
    pub root: PathBuf,
    /// The local staging root, outside `root`: recordings are written here until they are uploaded.
    pub staging: PathBuf,
    /// The hub's HTTP address (`STUDIO_HTTP_URL`) for `PUT /files/<folder>/<file>`.
    pub http: Option<String>,
    /// Test sink; production leaves it None and uploads over HTTP.
    pub deliver: Option<Deliver>,
    /// Bytes the disk keeps free.
    pub reserve: u64,
    pub streams: Streams,
    pub clock: watch::Receiver<Option<ClockSample>>,
}

impl Host {
    /// Now, in show time (ms); this machine's own time before the first sample of the show clock.
    fn now(&self) -> f64 {
        match *self.clock.borrow() {
            Some(sample) => local_ms() + sample.offset_ms,
            None => crate::domain::wall_ms(),
        }
    }

    /// Puts a staged file at `<rel>` through the hub's files API (or the test sink).
    fn upload(&self, rel: &str, path: &Path) -> anyhow::Result<()> {
        if let Some(deliver) = &self.deliver {
            return deliver(rel, path);
        }
        let http = self.http.as_deref().ok_or_else(|| anyhow!("the hub URL is not known, so {rel} cannot be uploaded"))?;
        files::put_file(http, rel, path).map_err(|err| anyhow!(err))
    }
}

// ---- the waveform ----------------------------------------------------------------------------------------

/// A level as a byte: how far below full scale, in half dB. 0 is full scale (it clips), 255 silence. The same as the
/// frames of a desk's spectrum (ext/audio/lib/model.js).
fn level_byte(peak: f32) -> u8 {
    if peak <= 0.0 {
        return u8::MAX;
    }
    (-40.0 * peak.log10()).round().clamp(0.0, 255.0) as u8
}

/// The waveform since the device was opened: a byte per channel for every column.
struct Wave {
    /// Tells one opening of the device from the next: the columns count from 0 again.
    epoch: u32,
    channels: usize,
    /// The number of the first column in `data`.
    first: u32,
    data: Vec<u8>,
}

impl Wave {
    fn end(&self) -> u32 {
        self.first + (self.data.len() / self.channels.max(1)) as u32
    }

    fn push(&mut self, columns: &[u8]) {
        if self.data.len() / self.channels >= COLUMNS_KEPT {
            let half = COLUMNS_KEPT / 2;
            self.data.drain(..half * self.channels);
            self.first += half as u32;
        }
        self.data.extend_from_slice(columns);
    }

    /// `epoch`, `first` and `step` (u32), channels and bars (u16), all little-endian, then a byte per channel for each
    /// bar. A bar is the loudest of `step` columns; the first one begins at column `first`.
    fn frame(&self, first: u32, step: u32, bars: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(16 + bars.len());
        for n in [self.epoch, first, step] {
            out.extend_from_slice(&n.to_le_bytes());
        }
        out.extend_from_slice(&(self.channels as u16).to_le_bytes());
        out.extend_from_slice(&((bars.len() / self.channels.max(1)) as u16).to_le_bytes());
        out.extend_from_slice(bars);
        out
    }

    /// The columns from `origin` on, `step` to a bar; the last bar may still be growing.
    fn bars(&self, origin: u32, step: u32) -> Vec<u8> {
        let from = (origin.max(self.first) - self.first) as usize * self.channels;
        let data = self.data.get(from..).unwrap_or_default();
        if step == 1 {
            return data.to_vec();
        }
        let mut out = Vec::with_capacity(data.len() / step as usize + self.channels);
        for bar in data.chunks(self.channels * step as usize) {
            let at = out.len();
            out.resize(at + self.channels, u8::MAX);
            for column in bar.chunks_exact(self.channels) {
                for (loudest, byte) in out[at..].iter_mut().zip(column) {
                    *loudest = (*loudest).min(*byte);
                }
            }
        }
        out
    }
}

/// What a panel that has just opened asks for: the last `span` columns in at most `bars` bars; without a span,
/// everything since the recording began, or since the device was opened.
#[derive(Debug, Clone, Deserialize)]
pub struct History {
    pub id: String,
    #[serde(default)]
    pub span: Option<u32>,
    pub bars: u32,
}

impl State {
    fn history(&self, ask: &History) -> Option<Vec<u8>> {
        let wave = self.wave.as_ref()?;
        let bars = ask.bars.clamp(1, BARS_MAX);
        let end = wave.end();
        let (origin, step) = match ask.span {
            Some(span) => {
                let step = span.div_ceil(bars).max(1);
                // On a multiple of the step, so every panel cuts the same columns into the same bars.
                (end.saturating_sub(step * bars).next_multiple_of(step), step)
            }
            None => {
                let origin = self.made.as_ref().map_or(0, |made| made.from);
                // Doubled as it grows: a panel does the same with the bars it holds.
                let mut step = 1;
                while end.saturating_sub(origin).div_ceil(step) > bars {
                    step *= 2;
                }
                (origin, step)
            }
        };
        let origin = if origin >= wave.first { origin } else { origin + (wave.first - origin).div_ceil(step) * step };
        Some(wave.frame(origin, step, &wave.bars(origin, step)))
    }
}

/// The captures that run, for the panels' questions (`serve`).
#[derive(Default)]
pub struct Registry(Mutex<BTreeMap<String, Arc<Shared>>>);

impl Registry {
    fn history(&self, ask: &History) -> Option<Vec<u8>> {
        let shared = lock(&self.0).get(&ask.id)?.clone();
        let state = shared.lock();
        state.history(ask)
    }
}

pub const WAVEFORM_KEY: &str = "gst/@waveform";

/// Answers `gst/<node>/@waveform` with a frame (`Wave::frame`) for a `History`, for as long as the result is held.
pub async fn serve(bus: &crate::kv::Bus, captures: Arc<Registry>) -> anyhow::Result<zenoh::query::Queryable<()>> {
    use zenoh::Wait;
    use zenoh::bytes::Encoding;
    let key = bus.wire(WAVEFORM_KEY);
    bus.session
        .declare_queryable(&key)
        .callback(move |query| {
            let ask = query.payload().and_then(|p| serde_json::from_slice::<History>(&p.to_bytes()).ok());
            let refuse = |code: &str, message: &str| json!({ "message": message, "code": code }).to_string();
            let sent = match ask.as_ref().map(|ask| captures.history(ask)) {
                None => query.reply_err(refuse("invalid", "expects { id, bars, span? }")).encoding(Encoding::APPLICATION_JSON).wait(),
                Some(None) => query.reply_err(refuse("not-found", "nothing is heard there")).encoding(Encoding::APPLICATION_JSON).wait(),
                Some(Some(frame)) => query.reply(query.key_expr().clone(), frame).encoding(Encoding::APPLICATION_OCTET_STREAM).wait(),
            };
            if let Err(err) = sent {
                tracing::warn!(%err, "cannot answer a question for a waveform");
            }
        })
        .await
        .map_err(|err| anyhow!("cannot declare {key}: {err}"))
}

// ---- what the sound's thread and the keeper share ----------------------------------------------------------

struct Shared {
    state: Mutex<State>,
    waveform: Option<String>,
    streams: Streams,
}

struct State {
    rate: u32,
    wave: Option<Wave>,
    /// The samples that wait for a whole block, channel by channel in each frame.
    block: Vec<f32>,
    /// The number of the device's next sample, where it counts them.
    next: Option<u64>,
    /// Samples the device or the disk lost, replaced by silence.
    lost: u64,
    heard: Instant,
    writing: Option<Writing>,
    /// The recording that runs, or the last one.
    made: Option<Made>,
}

/// What is said of a recording (`gst/capture/<id>/status`).
#[derive(Clone)]
struct Made {
    folder: String,
    started_at: f64,
    /// Its columns in the waveform.
    from: u32,
    to: Option<u32>,
    error: Option<String>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        lock(&self.state)
    }

    /// Takes one buffer of the device's sound.
    fn take(&self, sample: &gst::Sample) -> Result<(), String> {
        let caps = sample.caps().and_then(|caps| caps.structure(0)).ok_or("sound without a format")?;
        let (Ok(rate), Ok(channels)) = (caps.get::<i32>("rate"), caps.get::<i32>("channels")) else {
            return Err("sound without a rate".into());
        };
        let (rate, channels) = (rate as u32, channels as usize);
        let buffer = sample.buffer().ok_or("sound without samples")?;
        let map = buffer.map_readable().map_err(|err| err.to_string())?;
        // SAFETY: every bit pattern is an f32, and the caps say F32LE; all targets of the engine are little-endian.
        let (head, samples, tail) = unsafe { map.align_to::<f32>() };
        if !head.is_empty() || !tail.is_empty() {
            return Err("sound that is not aligned".into());
        }
        let mut state = self.lock();
        if state.wave.is_none() {
            state.open(rate, channels);
        }
        if state.rate != rate || state.wave.as_ref().is_some_and(|wave| wave.channels != channels) {
            return Err(format!("the device changed to {channels} channels at {rate} Hz"));
        }
        state.heard = Instant::now();
        if buffer.offset() != u64::MAX {
            let gap = state.next.map_or(0, |next| buffer.offset().saturating_sub(next));
            if gap > 0 && gap <= GAP_MAX_S * u64::from(rate) {
                state.lost += gap;
                let silence = vec![0.0; rate as usize * channels / 10];
                let mut left = gap as usize * channels;
                while left > 0 {
                    let part = left.min(silence.len());
                    self.fill(&mut state, &silence[..part]);
                    left -= part;
                }
            }
            state.next = Some(buffer.offset() + (samples.len() / channels) as u64);
        }
        self.fill(&mut state, samples);
        Ok(())
    }

    fn fill(&self, state: &mut State, mut samples: &[f32]) {
        let whole = state.block_len();
        while !samples.is_empty() {
            let part = samples.len().min(whole - state.block.len());
            state.block.extend_from_slice(&samples[..part]);
            samples = &samples[part..];
            if state.block.len() == whole {
                let frame = state.block_done();
                if let Some(subject) = &self.waveform {
                    send_stream(&self.streams, Publish::bytes(subject.clone(), frame));
                }
            }
        }
    }
}

impl State {
    fn new() -> Self {
        Self { rate: 0, wave: None, block: Vec::new(), next: None, lost: 0, heard: Instant::now(), writing: None, made: None }
    }

    fn open(&mut self, rate: u32, channels: usize) {
        /// Larger than any before it, also than those of an engine that ran before this one.
        static EPOCH: AtomicU32 = AtomicU32::new(0);
        let now = (crate::domain::wall_ms() / 1000.0) as u32;
        let epoch = EPOCH.fetch_max(now, Ordering::SeqCst).max(now);
        EPOCH.fetch_add(1, Ordering::SeqCst);
        self.rate = rate;
        self.wave = Some(Wave { epoch, channels, first: 0, data: Vec::new() });
        self.block = Vec::with_capacity(self.block_len());
    }

    fn channels(&self) -> usize {
        self.wave.as_ref().map_or(1, |wave| wave.channels)
    }

    fn column_len(&self) -> usize {
        (self.rate / COLUMNS_PER_SECOND).max(1) as usize * self.channels()
    }

    fn block_len(&self) -> usize {
        self.column_len() * COLUMNS_PER_BLOCK
    }

    /// A whole block: into the files, and into the waveform. Returns the frame that shows it.
    fn block_done(&mut self) -> Vec<u8> {
        let (channels, column) = (self.channels(), self.column_len());
        if let Some(writing) = &mut self.writing {
            self.lost += writing.push(&self.block, channels);
        }
        let mut peaks = vec![0f32; channels];
        let mut columns = Vec::with_capacity(channels * COLUMNS_PER_BLOCK);
        for part in self.block.chunks(column) {
            peaks.fill(0.0);
            for frame in part.chunks_exact(channels) {
                for (peak, sample) in peaks.iter_mut().zip(frame) {
                    let level = sample.abs();
                    // Not f32::max: this compiles to one instruction for several channels.
                    *peak = if level > *peak { level } else { *peak };
                }
            }
            columns.extend(peaks.iter().map(|peak| level_byte(*peak)));
        }
        self.block.clear();
        let wave = self.wave.as_mut().expect("an open device has a waveform");
        let first = wave.end();
        wave.push(&columns);
        wave.frame(first, 1, &columns)
    }
}

// ---- the files ---------------------------------------------------------------------------------------------

/// The running half of a recording: its pipeline and one source per track.
struct Writing {
    pipeline: gst::Pipeline,
    tracks: Vec<Track>,
    rate: u32,
}

/// What the keeper has of a recording: its local staging folder, its destination folder and what `recording.json`
/// says of it.
struct Sheet {
    pipeline: gst::Pipeline,
    staging: PathBuf,
    folder: String,
    about: Json,
}

struct Track {
    src: gst_app::AppSrc,
    /// From 0.
    channels: Vec<usize>,
    /// Frames handed over.
    frames: u64,
    /// Frames that found no room, to be made up for with silence.
    owed: u64,
}

impl Writing {
    /// Makes the folder and starts the encoders. Returns the folder's name under the files folder too.
    fn start(spec: &RecordingSpec, rate: u32, channels: usize, host: &Host) -> anyhow::Result<(Self, Sheet, String)> {
        for track in &spec.tracks {
            if let Some(over) = track.channels.iter().find(|c| **c as usize > channels) {
                return Err(anyhow!("the device has {channels} channels, not {over}"));
            }
        }
        let launch = spec
            .tracks
            .iter()
            .enumerate()
            .map(|(i, track)| format!("appsrc name=in{i} ! {} ! filesink name=out{i}", track.encode))
            .collect::<Vec<_>>()
            .join("  ");
        let pipeline = gst::parse::launch(&launch)
            .context("the encoder cannot be made")?
            .downcast::<gst::Pipeline>()
            .map_err(|_| anyhow!("the encoder is no pipeline"))?;
        let (folder, rel) = new_folder(host, &spec.folder)?;
        let free = files::free_space(&folder).unwrap_or(u64::MAX);
        if free < host.reserve {
            let _ = std::fs::remove_dir(&folder);
            return Err(anyhow!("{}", disk_full(free)));
        }
        let mut tracks = Vec::new();
        for (i, track) in spec.tracks.iter().enumerate() {
            let src = pipeline
                .by_name(&format!("in{i}"))
                .and_then(|e| e.downcast::<gst_app::AppSrc>().ok())
                .ok_or_else(|| anyhow!("the encoder has elements called in0, in1 …"))?;
            let mut caps = gst::Caps::builder("audio/x-raw")
                .field("format", "F32LE")
                .field("layout", "interleaved")
                .field("rate", rate as i32)
                .field("channels", track.channels.len() as i32);
            if track.channels.len() == 2 {
                caps = caps.field("channel-mask", gst::Bitmask::new(0b11));
            }
            src.set_caps(Some(&caps.build()));
            src.set_format(gst::Format::Time);
            src.set_max_bytes(0); // counted here (`push`)
            let out = pipeline.by_name(&format!("out{i}")).ok_or_else(|| anyhow!("the encoder has elements called out0, out1 …"))?;
            out.set_property("location", folder.join(&track.file).to_string_lossy().as_ref());
            out.set_property("async", false);
            out.set_property("sync", false);
            tracks.push(Track { src, channels: track.channels.iter().map(|c| *c as usize - 1).collect(), frames: 0, owed: 0 });
        }
        if pipeline.set_state(gst::State::Playing).is_err() {
            let why = bus_error(&pipeline).unwrap_or_else(|| "the files cannot be written".into());
            let _ = pipeline.set_state(gst::State::Null);
            return Err(anyhow!(why));
        }
        let about = json!({
            "format": "studio-tracks",
            "version": 1,
            "rate": rate,
            "tracks": spec.tracks.iter().map(|t| json!({ "file": t.file, "name": t.name, "channels": t.channels })).collect::<Vec<_>>(),
        });
        let sheet = Sheet { pipeline: pipeline.clone(), staging: folder, folder: rel.clone(), about };
        Ok((Self { pipeline, tracks, rate }, sheet, rel))
    }

    /// Hands `block` to every track; returns how many frames found no room.
    fn push(&mut self, block: &[f32], channels: usize) -> u64 {
        let frames = (block.len() / channels) as u64;
        let mut lost = 0;
        for track in &mut self.tracks {
            let frame_bytes = 4 * track.channels.len() as u64;
            if track.src.current_level_bytes() > WAITING_MAX_S * u64::from(self.rate) * frame_bytes {
                track.owed += frames;
                lost = frames;
                continue;
            }
            while track.owed > 0 {
                let part = track.owed.min(u64::from(self.rate));
                track.send(gst::Buffer::from_slice(vec![0u8; (part * frame_bytes) as usize]), part, self.rate);
                track.owed -= part;
            }
            let mut buffer = gst::Buffer::with_size((frames * frame_bytes) as usize).expect("memory for a block of sound");
            {
                let mut map = buffer.get_mut().expect("a new buffer").map_writable().expect("a new buffer");
                for (at, channel) in track.channels.iter().enumerate() {
                    let places = map[at * 4..].chunks_mut(frame_bytes as usize);
                    for (place, frame) in places.zip(block.chunks_exact(channels)) {
                        place[..4].copy_from_slice(&frame[*channel].to_le_bytes());
                    }
                }
            }
            track.send(buffer, frames, self.rate);
        }
        lost
    }

    /// Ends every file properly. Blocks until they are closed.
    fn close(self, wait: gst::ClockTime) -> Option<String> {
        for track in &self.tracks {
            let _ = track.src.end_of_stream();
        }
        let ended = self.pipeline.bus().and_then(|bus| bus.timed_pop_filtered(wait, &[gst::MessageType::Eos, gst::MessageType::Error]));
        let error = match ended.as_ref().map(|message| message.view()) {
            Some(gst::MessageView::Error(err)) => Some(err.error().message().to_string()),
            Some(_) => None,
            None => Some("the files were not closed in time".into()),
        };
        let _ = self.pipeline.set_state(gst::State::Null);
        error
    }
}

impl Sheet {
    /// Gives the files their final form, now that they are closed.
    fn settle(&self) {
        for file in self.about["tracks"].as_array().into_iter().flatten().filter_map(|track| track["file"].as_str()) {
            if let Err(err) = plain_wav(&self.staging.join(file)) {
                tracing::warn!(%err, file, "stays an RF64");
            }
        }
    }

    /// Writes `recording.json`: what the files are and when they began, and once they ended, `more`.
    fn write(&self, made: &Made, more: &[(&str, Json)]) {
        let mut about = self.about.clone();
        about["startedAt"] = json!(made.started_at.round());
        for (name, value) in more {
            about[*name] = value.clone();
        }
        let text = serde_json::to_string_pretty(&about).unwrap_or_default();
        if let Err(err) = std::fs::write(self.staging.join("recording.json"), text) {
            tracing::warn!(%err, folder = %self.staging.display(), "cannot write recording.json");
        }
    }

    /// Uploads the files through the hub's files API: every track, then `recording.json` last.
    fn upload(&self, host: &Host) -> anyhow::Result<()> {
        for file in self.about["tracks"].as_array().into_iter().flatten().filter_map(|track| track["file"].as_str()) {
            let path = self.staging.join(file);
            if !path.is_file() {
                tracing::warn!(file, folder = %self.folder, "the track file is missing; not uploaded");
                continue;
            }
            host.upload(&format!("{}/{file}", self.folder), &path).with_context(|| format!("uploading {file} to {}", self.folder))?;
        }
        let about = self.staging.join("recording.json");
        host.upload(&format!("{}/recording.json", self.folder), &about).with_context(|| format!("uploading recording.json to {}", self.folder))?;
        Ok(())
    }
}

/// Makes a plain WAV of an RF64 whose sizes fit in one, and leaves every other file alone.
///
/// A WAV holds 4 GB: 8 hours of a channel in 24 bits at 48 kHz, 2 hours of a pair at 96. Past that `wavenc` writes the size modulo
/// 4 GB and most of the sound is gone for a reader, so tracks are written as RF64 (EBU Tech 3306), which has 64-bit
/// sizes in a chunk of its own, `ds64`, right after the first 12 bytes. Not every program knows it, and hardly a file needs it: below
/// 4 GB the sizes go where a WAV has them, and the chunk becomes `JUNK`, which every reader skips.
fn plain_wav(path: &Path) -> std::io::Result<()> {
    use std::io::{Read, Seek, SeekFrom, Write};
    let mut file = std::fs::File::options().read(true).write(true).open(path)?;
    let mut head = Vec::new();
    (&file).take(4096).read_to_end(&mut head)?;
    if head.len() < 36 || &head[..4] != b"RF64" || &head[12..16] != b"ds64" {
        return Ok(());
    }
    let long = |at: usize| u64::from_le_bytes(head[at..at + 8].try_into().expect("8 bytes"));
    let word = |at: usize| u32::from_le_bytes(head[at..at + 4].try_into().expect("4 bytes"));
    let (Ok(riff), Ok(data)) = (u32::try_from(long(20)), u32::try_from(long(28))) else {
        return Ok(());
    };
    let mut at = 12;
    while at + 8 <= head.len() && &head[at..at + 4] != b"data" {
        at += 8 + word(at + 4) as usize;
    }
    if at + 8 > head.len() {
        return Ok(());
    }
    // `RIFF` last: until then the file is an RF64 whose reader takes the sizes from `ds64`.
    for (at, bytes) in [(at as u64 + 4, data.to_le_bytes()), (4, riff.to_le_bytes()), (12, *b"JUNK"), (0, *b"RIFF")] {
        file.seek(SeekFrom::Start(at))?;
        file.write_all(&bytes)?;
    }
    Ok(())
}

impl Track {
    fn send(&mut self, mut buffer: gst::Buffer, frames: u64, rate: u32) {
        let at = |frames: u64| gst::ClockTime::from_nseconds((u128::from(frames) * 1_000_000_000 / u128::from(rate)) as u64);
        if let Some(buffer) = buffer.get_mut() {
            buffer.set_pts(at(self.frames));
            buffer.set_duration(at(self.frames + frames) - at(self.frames));
        }
        self.frames += frames;
        let _ = self.src.push_buffer(buffer); // refused only once the pipeline failed, which its bus says
    }
}

/// Stages a new recording folder: `<staging>/<rel>`, or `rel (2)`, `rel (3)` … when that folder already exists in the
/// files folder (or the staging one), returning the staging path and the destination `rel` under the files folder.
fn new_folder(host: &Host, rel: &str) -> anyhow::Result<(PathBuf, String)> {
    for n in 1..1000 {
        let rel = if n == 1 { rel.to_string() } else { format!("{rel} ({n})") };
        if files::local_path(&host.root, &rel).exists() {
            continue; // never over a file of an earlier recording
        }
        let path = files::local_path(&host.staging, &rel);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).with_context(|| format!("cannot make {}", parent.display()))?;
        }
        match std::fs::create_dir(&path) {
            Ok(()) => return Ok((path, rel)),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(err) => return Err(anyhow!("cannot make {}: {err}", path.display())),
        }
    }
    Err(anyhow!("{rel} exists a thousand times"))
}

fn disk_full(free: u64) -> String {
    format!("not enough disk space: {} MB free", free / 1024 / 1024)
}

fn bus_error(pipeline: &gst::Pipeline) -> Option<String> {
    let message = pipeline.bus()?.pop_filtered(&[gst::MessageType::Error])?;
    match message.view() {
        gst::MessageView::Error(err) => Some(err.error().message().to_string()),
        _ => None,
    }
}

// ---- the capture -------------------------------------------------------------------------------------------

/// Called when the status has news.
pub type Notify = Arc<dyn Fn() + Send + Sync>;

/// A running capture. Dropping it closes its files, then the device.
pub struct Capture {
    spec: CaptureSpec,
    pipeline: gst::Pipeline,
    shared: Arc<Shared>,
    captures: Arc<Registry>,
    /// What to record now, for the keeper. None: gone.
    orders: Option<mpsc::Sender<Option<RecordingSpec>>>,
    keeper: Option<JoinHandle<()>>,
}

impl Capture {
    /// Builds `spec` at NULL. The caller attaches its bus watch, then calls `start`.
    pub fn new(spec: &CaptureSpec, host: &Host, captures: Arc<Registry>) -> anyhow::Result<Self> {
        spec.validate()?;
        let pipeline = gst::Pipeline::new();
        let source = gst::parse::bin_from_description(&spec.source, true)
            .map_err(|err| crate::spec_error::SpecError(format!("capture {:?}: cannot parse the source: {}", spec.id, err.message())))?;
        for element in source.iterate_elements().into_iter().flatten() {
            // A sound card (GstAudioBaseSrc): nothing here is in a hurry, and a machine that is busy for a moment must
            // not lose sound.
            if element.has_property_with_type("buffer-time", i64::static_type()) && element.has_property_with_type("latency-time", i64::static_type()) {
                element.set_property("buffer-time", DEVICE_BUFFER_US);
                element.set_property("latency-time", DEVICE_LATENCY_US);
            }
        }
        let mut wanted = gst::Caps::builder("audio/x-raw");
        if let Some(channels) = spec.channels {
            wanted = wanted.field("channels", channels as i32);
        }
        let filter = gst::ElementFactory::make("capsfilter").property("caps", wanted.build()).build()?;
        let convert = gst::ElementFactory::make("audioconvert").build()?;
        let sink = gst_app::AppSink::builder()
            .name("sound")
            .caps(&gst::Caps::builder("audio/x-raw").field("format", "F32LE").field("layout", "interleaved").build())
            .sync(false)
            .enable_last_sample(false)
            .build();
        let shared = Arc::new(Shared { state: Mutex::new(State::new()), waveform: spec.waveform.clone(), streams: host.streams.clone() });
        let taker = shared.clone();
        sink.set_callbacks(
            gst_app::AppSinkCallbacks::builder()
                .new_sample(move |sink| {
                    let sample = sink.pull_sample().map_err(|_| gst::FlowError::Eos)?;
                    taker.take(&sample).map_err(|why| {
                        gst::element_error!(sink, gst::StreamError::Format, ("{why}"));
                        gst::FlowError::Error
                    })?;
                    Ok(gst::FlowSuccess::Ok)
                })
                .build(),
        );
        pipeline.add(&source)?;
        pipeline.add_many([&filter, &convert, sink.upcast_ref()])?;
        source.link(&filter).with_context(|| format!("capture {:?}: the source has no sound", spec.id))?;
        gst::Element::link_many([&filter, &convert, sink.upcast_ref()])?;
        lock(&captures.0).insert(spec.id.clone(), shared.clone());
        Ok(Self { spec: spec.clone(), pipeline, shared, captures, orders: None, keeper: None })
    }

    pub fn pipeline(&self) -> &gst::Pipeline {
        &self.pipeline
    }

    /// Opens the device, on a thread of its own: a sound card may take its time, and the engine's queue must not wait.
    pub fn start(&mut self, host: Host, notify: Notify) -> anyhow::Result<()> {
        let (orders, inbox) = mpsc::channel();
        let mut keeper = Keeper { pipeline: self.pipeline.clone(), shared: self.shared.clone(), host, notify, sheet: None };
        let _ = orders.send(self.spec.recording.clone());
        self.keeper = Some(std::thread::Builder::new().name(format!("capture-{}", self.spec.id)).spawn(move || keeper.keep(&inbox))?);
        self.orders = Some(orders);
        Ok(())
    }

    /// Takes over a new spec of the same device, which goes on running. False when it is another device.
    pub fn change(&mut self, spec: &CaptureSpec) -> bool {
        if !self.spec.same_device(spec) {
            return false;
        }
        if self.spec.recording != spec.recording
            && let Some(orders) = &self.orders
        {
            let _ = orders.send(spec.recording.clone());
        }
        self.spec = spec.clone();
        true
    }

    /// `capture` in the status: what is heard, and what became of the recording.
    pub fn report(&self) -> Json {
        let state = self.shared.lock();
        let recording = state.made.as_ref().map(|made| {
            let mut out = json!({
                "state": match (&made.error, made.to) { (Some(_), _) => "failed", (None, None) => "recording", (None, Some(_)) => "done" },
                "folder": made.folder,
                "startedAt": made.started_at.round(),
                "from": made.from,
                "to": made.to,
            });
            if let Some(error) = &made.error {
                out["error"] = json!(error);
            }
            out
        });
        json!({
            "epoch": state.wave.as_ref().map(|wave| wave.epoch),
            "channels": state.wave.as_ref().map(|wave| wave.channels),
            "rate": state.wave.as_ref().map(|_| state.rate),
            "lost": state.lost,
            "recording": recording,
        })
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        drop(self.orders.take());
        if let Some(keeper) = self.keeper.take() {
            let _ = keeper.join();
        }
        let _ = self.pipeline.set_state(gst::State::Null);
        let mut captures = lock(&self.captures.0);
        if captures.get(&self.spec.id).is_some_and(|shared| Arc::ptr_eq(shared, &self.shared)) {
            captures.remove(&self.spec.id);
        }
    }
}

/// Opens the device, begins and ends recordings, and watches the device, the files and the disk meanwhile.
struct Keeper {
    pipeline: gst::Pipeline,
    shared: Arc<Shared>,
    host: Host,
    notify: Notify,
    /// Of the recording that runs.
    sheet: Option<Sheet>,
}

impl Keeper {
    fn keep(&mut self, orders: &mpsc::Receiver<Option<RecordingSpec>>) {
        self.shared.lock().heard = Instant::now();
        if self.pipeline.set_state(gst::State::Playing).is_err() {
            self.fail("the device cannot be opened");
        }
        let mut waiting: Option<RecordingSpec> = None; // for the device to say its format
        let mut known = false;
        let mut lost = 0;
        loop {
            match orders.recv_timeout(if known && waiting.is_none() { TICK } else { TICK_WAITING }) {
                Ok(order) => {
                    self.finish(None);
                    waiting = order;
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => return self.finish(None),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
            let (opened, now_lost, silent) = {
                let state = self.shared.lock();
                (state.wave.is_some(), state.lost, state.heard.elapsed())
            };
            if opened && let Some(spec) = waiting.take() {
                self.begin(&spec);
            }
            if opened != known || now_lost != lost {
                (known, lost) = (opened, now_lost);
                (self.notify)();
            }
            if silent > if opened { STALLED } else { STALLED_AT_START } {
                self.fail("the device sends nothing");
                self.shared.lock().heard = Instant::now();
            }
            if let Some(why) = self.trouble() {
                self.finish(Some(why));
            }
        }
    }

    /// Reports an error of the device on its pipeline's bus: the engine closes the capture and tries again.
    fn fail(&self, why: &str) {
        if let Some(sink) = self.pipeline.by_name("sound") {
            gst::element_error!(sink, gst::ResourceError::Read, ("{why}"));
        }
    }

    /// Why the running recording cannot go on.
    fn trouble(&self) -> Option<String> {
        let sheet = self.sheet.as_ref()?;
        let free = files::free_space(&sheet.staging).unwrap_or(u64::MAX);
        bus_error(&sheet.pipeline).or_else(|| (free < self.host.reserve).then(|| disk_full(free)))
    }

    fn begin(&mut self, spec: &RecordingSpec) {
        let (rate, channels) = {
            let state = self.shared.lock();
            (state.rate, state.channels())
        };
        // The sound goes on meanwhile: the encoders of 48 tracks take a moment.
        let started = Writing::start(spec, rate, channels, &self.host);
        let mut state = self.shared.lock();
        let from = state.wave.as_ref().map_or(0, Wave::end);
        // The block that is being filled is its first: it began that much before now.
        let ahead = (state.block.len() / channels) as f64 * 1000.0 / f64::from(rate);
        let mut made = Made { folder: spec.folder.clone(), started_at: self.host.now() - ahead, from, to: None, error: None };
        match started {
            Ok((writing, sheet, folder)) => {
                made.folder = folder;
                state.lost = 0;
                state.writing = Some(writing);
                self.sheet = Some(sheet);
            }
            Err(err) => {
                tracing::warn!(%err, "cannot record");
                made.to = Some(from);
                made.error = Some(format!("{err:#}"));
            }
        }
        state.made = Some(made.clone());
        drop(state);
        if let Some(sheet) = &self.sheet {
            sheet.write(&made, &[]);
            tracing::info!(folder = %made.folder, tracks = spec.tracks.len(), rate, "recording");
        }
        (self.notify)();
    }

    /// Ends the running recording, if there is one: `why` it had to.
    fn finish(&mut self, why: Option<String>) {
        let Some(sheet) = self.sheet.take() else {
            return;
        };
        let mut state = self.shared.lock();
        let (channels, lost) = (state.channels(), state.lost);
        let to = state.wave.as_ref().map(Wave::end);
        let (Some(mut writing), Some(mut made)) = (state.writing.take(), state.made.clone()) else {
            return;
        };
        if !state.block.is_empty() {
            writing.push(&state.block, channels); // the last part of a block belongs to it too
        }
        drop(state);
        let ended_at = self.host.now();
        let frames = writing.tracks.iter().map(|track| track.frames).max().unwrap_or(0);
        made.to = to;
        let closed = writing.close(if why.is_some() { CLOSE_WAIT_FAILED } else { CLOSE_WAIT });
        made.error = why.or(closed);
        sheet.settle();
        sheet.write(&made, &[("endedAt", json!(ended_at.round())), ("frames", json!(frames)), ("lost", json!(lost))]);
        match sheet.upload(&self.host) {
            Ok(()) => {
                let _ = std::fs::remove_dir_all(&sheet.staging);
            }
            Err(err) => {
                tracing::warn!(%err, folder = %made.folder, staging = %sheet.staging.display(), "cannot upload the recording");
                if made.error.is_none() {
                    made.error = Some(format!("cannot upload the recording: {err:#}"));
                }
            }
        }
        tracing::info!(folder = %made.folder, error = made.error.as_deref().unwrap_or(""), "recording ended");
        self.shared.lock().made = Some(made);
        (self.notify)();
    }
}

#[cfg(test)]
#[path = "tests/capture.rs"]
mod tests;
