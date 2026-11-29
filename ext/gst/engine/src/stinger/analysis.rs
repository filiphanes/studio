//! Stinger clip analysis (STROM.md ST08, PLAYOUT.md T50): decode a clip once and read what a take needs
//! from it, off the streaming path.
//!
//! The analysis decodes the file with `uridecodebin3` to RGBA and samples every eighth pixel of every frame.
//! From those samples it learns the clip's shape and alpha (the layout), where its graphic covers the frame
//! (a classic clip's cut point) and where its matte switches (a track-matte clip played as classic on the
//! software mixer). Results are cached per path and modification time; a failed analysis is cached the same
//! way, so a clip no decoder here can play is decoded once, not once per request.
//!
//! The NATS request `gst.stinger.analyze` takes `{ file }`, a path under `STUDIO_FILES_DIR`, and replies with
//! the [`StingerClipInfo`]. It is served on its own task with `spawn_blocking`: a decode never runs on the
//! engine's runtime or a graph's bus thread.
//!
//! Ported from Eyevinn/strom's `backend/src/stinger/analysis.rs` at commit `b06d0a9` (MIT OR Apache-2.0,
//! Copyright (c) 2025 Eyevinn Technology), rewritten against the types here and trimmed of Strom's hardware
//! decoder fallback, SRT URI checks, media-player file stamp, streaming-thread priority reset and per-file
//! in-flight coordination. `ext/gst/THIRD_PARTY.md` records the source and license.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

use async_nats::service::ServiceExt;
use futures_util::StreamExt;
use gstreamer as gst;
use gstreamer::prelude::*;
use gstreamer_app as gst_app;
use gstreamer_video as gst_video;
use gstreamer_video::prelude::*;
use serde::Deserialize;
use tracing::{debug, info};

use super::{StingerClipInfo, StingerLayout, detect_layout};

/// The subject of the analysis request: `{ file }` in, a [`StingerClipInfo`] out.
pub const ANALYZE_SUBJECT: &str = "gst.stinger.analyze";

/// The NATS service the engine registers its requests under (the extension id, as the hub names services).
pub const SERVICE_NAME: &str = "gst";

/// Every how many pixels a frame is sampled, both ways.
const SAMPLE_STEP: usize = 8;

/// Longest a single analysis may take.
const ANALYSIS_TIMEOUT: Duration = Duration::from_secs(60);

/// An alpha above this counts as covering.
const OPAQUE: u8 = 230;

/// How far a matte's mean may move and still count as standing still.
const MATTE_STILL: f32 = 0.02;

/// A per-frame sample: alpha coverage and matte brightness of each region a layout can use, so the layout
/// can be decided once every frame is in.
#[derive(Debug, Clone, Copy, Default)]
struct FrameStats {
    pts_ns: u64,
    cover_full: f32,
    cover_left: f32,
    cover_top: f32,
    luma_full: f32,
    luma_right: f32,
    luma_bottom: f32,
    /// Mean colour difference between channels; ~0 for a grey frame.
    chroma: f32,
}

/// Why an analysis failed. `timed_out` is separate from the message so the service can answer 504.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AnalysisError {
    pub message: String,
    pub timed_out: bool,
}

impl AnalysisError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            timed_out: false,
        }
    }

    fn timeout(timeout: Duration) -> Self {
        Self {
            message: format!("analysis took longer than {timeout:?}"),
            timed_out: true,
        }
    }
}

impl std::fmt::Display for AnalysisError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for AnalysisError {}

/// A service rejection: the HTTP-like code and the message that go in the standard service error headers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceFailure {
    pub code: u16,
    pub message: String,
}

impl ServiceFailure {
    fn new(code: u16, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for ServiceFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for ServiceFailure {}

/// A file and its stamp: the cache is invalidated when either changes.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct CacheKey {
    path: PathBuf,
    mtime_ns: u128,
    size: u64,
}

static CACHE: LazyLock<Mutex<HashMap<CacheKey, StingerClipInfo>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Analyses that failed, by cache key: a clip no decoder here can play fails the same way every time.
static FAILED: LazyLock<Mutex<HashMap<CacheKey, AnalysisError>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Analyses actually run, per path. Test-only: it proves the cache is used.
#[cfg(test)]
static RUNS: LazyLock<Mutex<HashMap<PathBuf, u64>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn cache_key(path: &Path) -> Result<CacheKey, AnalysisError> {
    let metadata = std::fs::metadata(path)
        .map_err(|err| AnalysisError::new(format!("cannot read {}: {err}", path.display())))?;
    let mtime_ns = metadata
        .modified()
        .ok()
        .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |duration| duration.as_nanos());
    Ok(CacheKey {
        path: path.to_path_buf(),
        mtime_ns,
        size: metadata.len(),
    })
}

/// Analyse `path`, or return the cached result. Blocks while decoding: callers on the tokio runtime use
/// `spawn_blocking` (the service does).
pub fn analyze_cached(path: &Path) -> Result<StingerClipInfo, AnalysisError> {
    let key = cache_key(path)?;
    if let Some(info) = CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(&key)
        .cloned()
    {
        debug!(path = %path.display(), "stinger analysis cache hit");
        return Ok(info);
    }
    if let Some(failure) = FAILED
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(&key)
        .cloned()
    {
        return Err(failure);
    }

    #[cfg(test)]
    {
        *RUNS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .entry(path.to_path_buf())
            .or_default() += 1;
    }

    let result = analyze(path);
    match &result {
        Ok(info) => {
            CACHE
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .insert(key, info.clone());
            info!(
                path = %path.display(),
                width = info.width,
                height = info.height,
                frames = info.frames,
                duration_ms = info.duration_ms,
                alpha = info.has_alpha,
                layout = ?info.detected_layout,
                analysis_ms = info.analysis_ms,
                "analysed a stinger clip"
            );
        }
        Err(err) => {
            FAILED
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .insert(key, err.clone());
            info!(path = %path.display(), %err, "stinger analysis failed");
        }
    }
    result
}

/// Decode `path` and measure it. Blocks while decoding.
pub fn analyze(path: &Path) -> Result<StingerClipInfo, AnalysisError> {
    let started = Instant::now();
    let uri = gst::glib::filename_to_uri(path, None).map_err(|err| {
        AnalysisError::new(format!("cannot turn {} into a URI: {err}", path.display()))
    })?;

    let pipeline = gst::Pipeline::new();
    let decodebin = gst::ElementFactory::make("uridecodebin3")
        .property("uri", uri.as_str())
        .property("caps", gst::Caps::builder("video/x-raw").build())
        .build()
        .map_err(|err| AnalysisError::new(format!("uridecodebin3: {err}")))?;
    let convert = gst::ElementFactory::make("videoconvert")
        .build()
        .map_err(|err| AnalysisError::new(format!("videoconvert: {err}")))?;
    let appsink = gst_app::AppSink::builder()
        .caps(
            &gst::Caps::builder("video/x-raw")
                .field("format", "RGBA")
                .build(),
        )
        .sync(false)
        .max_buffers(4)
        .build();

    pipeline
        .add_many([&decodebin, &convert, appsink.upcast_ref()])
        .map_err(|err| AnalysisError::new(format!("add the analysis elements: {err}")))?;
    convert
        .link(&appsink)
        .map_err(|err| AnalysisError::new(format!("link videoconvert to appsink: {err}")))?;

    // The decoder's own output format says whether the clip carries alpha; after the converter every
    // frame is RGBA either way.
    let decoded_alpha: Arc<Mutex<Option<bool>>> = Arc::new(Mutex::new(None));
    {
        let convert = convert.downgrade();
        let decoded_alpha = Arc::clone(&decoded_alpha);
        decodebin.connect_pad_added(move |_, pad| {
            let Some(convert) = convert.upgrade() else {
                return;
            };
            let Some(sink) = convert.static_pad("sink") else {
                return;
            };
            if sink.is_linked() || pad.link(&sink).is_err() {
                return;
            }
            let alpha = Arc::clone(&decoded_alpha);
            let _ = sink.add_probe(gst::PadProbeType::EVENT_DOWNSTREAM, move |_, probe| {
                if let Some(gst::EventView::Caps(caps)) = probe.event().map(|event| event.view())
                    && let Ok(video_info) = gst_video::VideoInfo::from_caps(caps.caps())
                {
                    *alpha
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner()) =
                        Some(video_info.format_info().has_alpha());
                }
                gst::PadProbeReturn::Ok
            });
        });
    }

    // Down to NULL on every way out, a failed start included: a decodebin left half started keeps its
    // threads.
    struct ShutDown(gst::Pipeline);
    impl Drop for ShutDown {
        fn drop(&mut self) {
            let _ = self.0.set_state(gst::State::Null);
        }
    }
    let pipeline = ShutDown(pipeline);
    pipeline
        .0
        .set_state(gst::State::Playing)
        .map_err(|err| AnalysisError::new(format!("start the analysis: {err:?}")))?;

    let (frames, width, height, fps) = collect(&appsink, &pipeline.0, started)?;
    let has_alpha = (*decoded_alpha
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()))
    .unwrap_or(false);
    summarize(&frames, width, height, fps, has_alpha, started.elapsed())
}

type Collected = (Vec<FrameStats>, u32, u32, (i32, i32));

fn collect(
    appsink: &gst_app::AppSink,
    pipeline: &gst::Pipeline,
    started: Instant,
) -> Result<Collected, AnalysisError> {
    let bus = pipeline
        .bus()
        .ok_or_else(|| AnalysisError::new("the analysis pipeline has no bus"))?;
    let mut frames = Vec::new();
    let mut shape: Option<(u32, u32, (i32, i32))> = None;
    loop {
        if started.elapsed() > ANALYSIS_TIMEOUT {
            return Err(AnalysisError::timeout(ANALYSIS_TIMEOUT));
        }
        while let Some(message) =
            bus.pop_filtered(&[gst::MessageType::Error, gst::MessageType::Eos])
        {
            match message.view() {
                gst::MessageView::Error(err) => {
                    return Err(AnalysisError::new(format!(
                        "cannot decode the clip: {}",
                        err.error()
                    )));
                }
                gst::MessageView::Eos(_) => {}
                _ => {}
            }
        }
        match appsink.try_pull_sample(gst::ClockTime::from_mseconds(100)) {
            Some(sample) => {
                let caps = sample
                    .caps()
                    .ok_or_else(|| AnalysisError::new("a frame has no caps"))?;
                let video_info = gst_video::VideoInfo::from_caps(caps)
                    .map_err(|err| AnalysisError::new(err.to_string()))?;
                if shape.is_none() {
                    let fps = video_info.fps();
                    shape = Some((
                        video_info.width(),
                        video_info.height(),
                        (fps.numer(), fps.denom()),
                    ));
                }
                let buffer = sample
                    .buffer()
                    .ok_or_else(|| AnalysisError::new("a sample has no buffer"))?;
                let frame = gst_video::VideoFrameRef::from_buffer_ref_readable(buffer, &video_info)
                    .map_err(|_| AnalysisError::new("a frame is not readable"))?;
                frames.push(measure(
                    &frame,
                    buffer.pts().map_or(0, |pts| pts.nseconds()),
                ));
            }
            None if appsink.is_eos() => break,
            None => {}
        }
    }
    let (width, height, fps) =
        shape.ok_or_else(|| AnalysisError::new("the clip has no video frames"))?;
    debug!(
        frames = frames.len(),
        width, height, "stinger analysis collected the clip"
    );
    Ok((frames, width, height, fps))
}

fn measure(frame: &gst_video::VideoFrameRef<&gst::BufferRef>, pts_ns: u64) -> FrameStats {
    let width = frame.width() as usize;
    let height = frame.height() as usize;
    let stride = frame.plane_stride()[0] as usize;
    let Ok(data) = frame.plane_data(0) else {
        return FrameStats {
            pts_ns,
            ..Default::default()
        };
    };

    #[derive(Default)]
    struct Acc {
        n: u32,
        cover: u32,
        luma: f32,
    }
    let (mut full, mut left, mut right, mut top, mut bottom) = (
        Acc::default(),
        Acc::default(),
        Acc::default(),
        Acc::default(),
        Acc::default(),
    );
    let mut chroma = 0f32;
    for y in (0..height).step_by(SAMPLE_STEP) {
        let Some(row) = data.get(y * stride..) else {
            continue;
        };
        for x in (0..width).step_by(SAMPLE_STEP) {
            let Some(px) = row.get(x * 4..x * 4 + 4) else {
                continue;
            };
            let (r, g, b, a) = (f32::from(px[0]), f32::from(px[1]), f32::from(px[2]), px[3]);
            let luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255.0;
            let covers = u32::from(a >= OPAQUE);
            chroma += ((r - g).abs() + (g - b).abs()) / 510.0;
            for (acc, inside) in [
                (&mut full, true),
                (&mut left, x < width / 2),
                (&mut right, x >= width / 2),
                (&mut top, y < height / 2),
                (&mut bottom, y >= height / 2),
            ] {
                if inside {
                    acc.n += 1;
                    acc.cover += covers;
                    acc.luma += luma;
                }
            }
        }
    }
    let cover = |acc: &Acc| acc.cover as f32 / acc.n.max(1) as f32;
    let luma = |acc: &Acc| acc.luma / acc.n.max(1) as f32;
    FrameStats {
        pts_ns,
        cover_full: cover(&full),
        cover_left: cover(&left),
        cover_top: cover(&top),
        luma_full: luma(&full),
        luma_right: luma(&right),
        luma_bottom: luma(&bottom),
        chroma: chroma / full.n.max(1) as f32,
    }
}

fn summarize(
    frames: &[FrameStats],
    width: u32,
    height: u32,
    fps: (i32, i32),
    has_alpha: bool,
    took: Duration,
) -> Result<StingerClipInfo, AnalysisError> {
    let first = frames
        .first()
        .ok_or_else(|| AnalysisError::new("the clip has no video frames"))?;
    let looks_grey = frames.iter().all(|frame| frame.chroma < 0.02);
    let layout = detect_layout(width, height, has_alpha, looks_grey);

    let t0 = first.pts_ns;
    let at = |index: usize| (frames[index].pts_ns.saturating_sub(t0)) / 1_000_000;
    let frame_ns = if fps.0 > 0 && fps.1 > 0 {
        1_000_000_000u64 * fps.1 as u64 / fps.0 as u64
    } else {
        frames
            .get(1)
            .map(|frame| frame.pts_ns.saturating_sub(t0))
            .unwrap_or(33_333_333)
    };
    let duration_ms = (frames
        .last()
        .map_or(0, |frame| frame.pts_ns.saturating_sub(t0))
        + frame_ns)
        / 1_000_000;

    let cover: Option<Vec<f32>> = match layout {
        StingerLayout::Classic if has_alpha => Some(frames.iter().map(|f| f.cover_full).collect()),
        StingerLayout::SideBySide if has_alpha => {
            Some(frames.iter().map(|f| f.cover_left).collect())
        }
        StingerLayout::Stacked if has_alpha => Some(frames.iter().map(|f| f.cover_top).collect()),
        _ => None,
    };
    let matte: Option<Vec<f32>> = match layout {
        StingerLayout::SideBySide => Some(frames.iter().map(|f| f.luma_right).collect()),
        StingerLayout::Stacked => Some(frames.iter().map(|f| f.luma_bottom).collect()),
        StingerLayout::MaskOnly => Some(frames.iter().map(|f| f.luma_full).collect()),
        _ => None,
    };

    let (cover_peak_ms, cover_peak) = match cover.as_deref().and_then(plateau_middle) {
        Some((index, peak)) => (Some(at(index)), peak),
        None => (None, 0.0),
    };
    let (matte_midpoint_ms, matte_start_ms, matte_end_ms) = match matte.as_deref() {
        Some(matte) => {
            let (middle, start, end) = matte_marks(matte);
            (middle.map(at), start.map(at), end.map(at))
        }
        None => (None, None, None),
    };

    Ok(StingerClipInfo {
        width,
        height,
        framerate_num: fps.0,
        framerate_den: fps.1,
        frames: u32::try_from(frames.len()).unwrap_or(u32::MAX),
        duration_ms,
        has_alpha,
        detected_layout: layout,
        cover_peak_ms,
        cover_peak,
        matte_midpoint_ms,
        matte_start_ms,
        matte_end_ms,
        analysis_ms: u64::try_from(took.as_millis()).unwrap_or(u64::MAX),
    })
}

/// The middle of the first run of frames at the highest coverage, and that coverage. A graphic that holds
/// full cover for a while is cut under in the middle of the hold, furthest from both edges.
fn plateau_middle(cover: &[f32]) -> Option<(usize, f32)> {
    let peak = cover.iter().copied().fold(f32::MIN, f32::max);
    let first = cover.iter().position(|value| *value >= peak - 0.005)?;
    let len = cover[first..]
        .iter()
        .take_while(|value| **value >= peak - 0.005)
        .count();
    Some((first + len.saturating_sub(1) / 2, peak))
}

/// Where a matte crosses half way from where it starts, where it starts moving, and where it stops.
fn matte_marks(matte: &[f32]) -> (Option<usize>, Option<usize>, Option<usize>) {
    let (Some(&first), Some(&last)) = (matte.first(), matte.last()) else {
        return (None, None, None);
    };
    let middle = matte
        .iter()
        .position(|value| (*value >= 0.5) != (first >= 0.5));
    let start = matte
        .iter()
        .position(|value| (*value - first).abs() > MATTE_STILL);
    let end = start.and_then(|start| {
        matte[start..]
            .iter()
            .position(|value| (*value - last).abs() <= MATTE_STILL)
            .map(|index| index + start)
    });
    (middle, start, end)
}

/// Resolve a request's `file` under `root`, rejecting traversal.
///
/// A relative path may only contain normal components (and `.`); `..`, a root prefix or a Windows prefix is
/// rejected outright. An absolute path is accepted only when it canonicalises below `root`. Canonicalising
/// also catches a symlink pointing out of the folder. The file must exist and be a regular file.
fn resolve_file(root: &Path, requested: &str) -> Result<PathBuf, ServiceFailure> {
    if requested.is_empty() {
        return Err(ServiceFailure::new(400, "file is empty"));
    }
    let root = root.canonicalize().map_err(|err| {
        ServiceFailure::new(
            500,
            format!(
                "the files folder {} is not available: {err}",
                root.display()
            ),
        )
    })?;
    let requested_path = Path::new(requested);
    let candidate = if requested_path.is_absolute() {
        requested_path.to_path_buf()
    } else {
        for component in requested_path.components() {
            match component {
                Component::Normal(_) | Component::CurDir => {}
                _ => {
                    return Err(ServiceFailure::new(
                        400,
                        format!("file \"{requested}\" must stay under the files folder"),
                    ));
                }
            }
        }
        root.join(requested_path)
    };
    let canonical = candidate.canonicalize().map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            ServiceFailure::new(404, format!("no such file: {requested}"))
        } else {
            ServiceFailure::new(400, format!("cannot read \"{requested}\": {err}"))
        }
    })?;
    if !canonical.starts_with(&root) {
        return Err(ServiceFailure::new(
            400,
            format!("file \"{requested}\" is outside the files folder"),
        ));
    }
    if !canonical.is_file() {
        return Err(ServiceFailure::new(
            400,
            format!("file \"{requested}\" is not a regular file"),
        ));
    }
    Ok(canonical)
}

#[derive(Debug, Deserialize)]
struct AnalyzeRequest {
    file: String,
}

/// Handles one `gst.stinger.analyze` request: parse it, resolve the file and analyse it. The file work --
/// including canonicalisation and the decode -- runs on a blocking thread, never on the runtime.
pub async fn handle_request(
    files_dir: &Path,
    payload: &[u8],
) -> Result<StingerClipInfo, ServiceFailure> {
    let request: AnalyzeRequest = serde_json::from_slice(payload)
        .map_err(|err| ServiceFailure::new(400, format!("invalid request: {err}")))?;
    let root = files_dir.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let path = resolve_file(&root, &request.file)?;
        analyze_cached(&path).map_err(|err| {
            if err.timed_out {
                ServiceFailure::new(504, err.message)
            } else {
                ServiceFailure::new(422, err.message)
            }
        })
    })
    .await
    .map_err(|err| ServiceFailure::new(500, format!("the analysis task failed: {err}")))?
}

/// A registered `gst.stinger.analyze` service. Keep it alive for as long as the endpoint is served: dropping
/// it closes the endpoint's subscription.
pub struct StingerService {
    _service: async_nats::service::Service,
    endpoint: async_nats::service::endpoint::Endpoint,
    files_dir: PathBuf,
}

/// Registers `gst.stinger.analyze` and waits until the server has its subscription, so a request sent after
/// the engine is ready never finds no responders.
pub async fn start(
    client: async_nats::Client,
    files_dir: PathBuf,
) -> anyhow::Result<StingerService> {
    // A per-process queue group makes every engine in a leafnode subject space receive the request, so the
    // local hub's engine answers its own playout. The hub's `bus.serve` gets the same effect with an empty
    // queue group; async-nats rejects one, so the engine uses a group no other process shares.
    let queue_group = format!("{SERVICE_NAME}-{}", std::process::id());
    let service = client
        .service_builder()
        .description("Stinger clip analysis (STROM.md ST08)")
        .queue_group(queue_group)
        .start(SERVICE_NAME, env!("CARGO_PKG_VERSION"))
        .await
        .map_err(|err| anyhow::anyhow!("cannot start the {SERVICE_NAME} service: {err}"))?;
    let endpoint = service
        .endpoint(ANALYZE_SUBJECT)
        .await
        .map_err(|err| anyhow::anyhow!("cannot add the {ANALYZE_SUBJECT} endpoint: {err}"))?;
    client
        .flush()
        .await
        .map_err(|err| anyhow::anyhow!("cannot flush the {ANALYZE_SUBJECT} subscription: {err}"))?;
    info!(subject = ANALYZE_SUBJECT, "stinger analysis service ready");
    Ok(StingerService {
        _service: service,
        endpoint,
        files_dir,
    })
}

impl StingerService {
    /// Serves the endpoint for the life of the engine: one task per request, so a long decode does not hold
    /// the next request or the runtime.
    pub async fn run(mut self) -> anyhow::Result<()> {
        while let Some(request) = self.endpoint.next().await {
            let files_dir = self.files_dir.clone();
            tokio::spawn(async move {
                let response = match handle_request(&files_dir, &request.message.payload).await {
                    Ok(info) => Ok(serde_json::to_vec(&info)
                        .expect("a StingerClipInfo always serializes")
                        .into()),
                    Err(failure) => Err(async_nats::service::error::Error {
                        status: failure.message,
                        code: usize::from(failure.code),
                    }),
                };
                if let Err(err) = request.respond(response).await {
                    tracing::warn!(%err, "cannot reply to a stinger analysis request");
                }
            });
        }
        anyhow::bail!("the {ANALYZE_SUBJECT} endpoint closed")
    }
}

/// Starts and runs the service in one future, for callers that do not need to wait for registration.
pub async fn serve(client: async_nats::Client, files_dir: PathBuf) {
    match start(client, files_dir).await {
        Ok(service) => {
            if let Err(err) = service.run().await {
                tracing::error!(%err, subject = ANALYZE_SUBJECT, "the stinger analysis service stopped");
            }
        }
        Err(err) => {
            tracing::error!(%err, subject = ANALYZE_SUBJECT, "the stinger analysis service did not start");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn frame(pts_ns: u64) -> FrameStats {
        FrameStats {
            pts_ns,
            ..Default::default()
        }
    }

    #[test]
    fn a_held_peak_is_cut_under_in_its_middle() {
        assert_eq!(
            plateau_middle(&[0.0, 0.5, 1.0, 1.0, 1.0, 0.4]),
            Some((3, 1.0))
        );
        assert_eq!(plateau_middle(&[0.2, 0.9, 0.3]), Some((1, 0.9)));
        assert_eq!(plateau_middle(&[]), None);
    }

    #[test]
    fn matte_marks_find_the_switch_either_way_round() {
        let rising = [0.0, 0.0, 0.1, 0.4, 0.6, 0.9, 1.0, 1.0];
        assert_eq!(matte_marks(&rising), (Some(4), Some(2), Some(6)));
        let falling = [1.0, 1.0, 0.7, 0.3, 0.0];
        assert_eq!(matte_marks(&falling), (Some(3), Some(2), Some(4)));
        assert_eq!(matte_marks(&[0.0, 0.0]), (None, None, None));
    }

    fn frames_with(mut each: impl FnMut(usize) -> FrameStats) -> Vec<FrameStats> {
        (0..30).map(&mut each).collect()
    }

    #[test]
    fn a_classic_clip_reports_its_cover_peak_within_one_frame() {
        // A 25 fps clip: frame n is stamped at n × 40 ms. The graphic covers fully on frames 10…19, so the
        // middle of the hold is frame 14, 560 ms in.
        let frames = frames_with(|index| {
            let mut stats = frame(index as u64 * 40_000_000);
            stats.cover_full = if (10..20).contains(&index) { 1.0 } else { 0.2 };
            stats.chroma = 0.4;
            stats
        });
        let info = summarize(&frames, 1920, 1080, (25, 1), true, Duration::from_millis(3)).unwrap();
        assert_eq!(info.detected_layout, StingerLayout::Classic);
        assert_eq!(info.frames, 30);
        assert_eq!(info.duration_ms, 1_200);
        assert_eq!(info.cover_peak_ms, Some(560));
        assert_eq!(info.cover_peak, 1.0);
        assert_eq!(info.matte_midpoint_ms, None);
        assert_eq!(info.analysis_ms, 3);
        let frame_ms = 40;
        assert!(
            info.cover_peak_ms.unwrap().abs_diff(560) <= frame_ms,
            "the cut point is within one frame of the hold's middle"
        );
    }

    #[test]
    fn a_side_by_side_clip_reads_the_left_half_and_its_matte() {
        // The left half (the graphic) covers fully; the right half (the matte) ramps from 0 to 1 over
        // frames 0…20, crossing half at frame 10 (400 ms) and reaching full white at frame 20 (800 ms).
        let frames = frames_with(|index| {
            let mut stats = frame(index as u64 * 40_000_000);
            stats.cover_left = 1.0;
            stats.luma_right = (index as f32 / 20.0).min(1.0);
            stats.chroma = 0.3;
            stats
        });
        let info = summarize(&frames, 3840, 1080, (25, 1), true, Duration::ZERO).unwrap();
        assert_eq!(info.detected_layout, StingerLayout::SideBySide);
        assert_eq!(
            info.cover_peak_ms,
            Some(560),
            "the left half holds full cover; its middle is frame 14"
        );
        assert_eq!(
            info.matte_start_ms,
            Some(40),
            "the first frame over the 0.02 still threshold"
        );
        assert_eq!(info.matte_midpoint_ms, Some(400));
        assert_eq!(
            info.matte_end_ms,
            Some(800),
            "the first frame at full white"
        );
    }

    #[test]
    fn a_stacked_clip_reads_the_bottom_half_as_its_matte() {
        let frames = frames_with(|index| {
            let mut stats = frame(index as u64 * 40_000_000);
            stats.cover_top = 1.0;
            stats.luma_bottom = (index as f32 / 20.0).min(1.0);
            stats.chroma = 0.3;
            stats
        });
        let info = summarize(&frames, 1920, 2160, (25, 1), true, Duration::ZERO).unwrap();
        assert_eq!(info.detected_layout, StingerLayout::Stacked);
        assert_eq!(info.matte_midpoint_ms, Some(400));
    }

    #[test]
    fn a_mask_only_clip_is_grey_and_opaque() {
        let frames = frames_with(|index| {
            let mut stats = frame(index as u64 * 40_000_000);
            stats.luma_full = index as f32 / 29.0;
            stats
        });
        let info = summarize(&frames, 1920, 1080, (25, 1), false, Duration::ZERO).unwrap();
        assert_eq!(info.detected_layout, StingerLayout::MaskOnly);
        assert_eq!(info.matte_start_ms, Some(40));
        assert_eq!(info.matte_midpoint_ms, Some(600));
        assert_eq!(info.matte_end_ms, Some(1_160));
    }

    #[test]
    fn a_gif_without_a_frame_rate_falls_back_to_its_frame_deltas() {
        let frames = frames_with(|index| {
            let mut stats = frame(index as u64 * 50_000_000);
            stats.cover_full = 0.5;
            stats.chroma = 0.5;
            stats
        });
        let info = summarize(&frames, 320, 180, (0, 1), true, Duration::ZERO).unwrap();
        assert_eq!(info.framerate_num, 0);
        assert_eq!(info.framerate_den, 1);
        // 29 × 50 ms + one 50 ms frame.
        assert_eq!(info.duration_ms, 1_500);
    }

    /// A unique scratch folder, removed on drop.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(1);
            let path = std::env::temp_dir().join(format!(
                "gst-host-stinger-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir_all(&path).expect("a scratch folder");
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// Writes one PNG with `videotestsrc`; `rgba` picks whether the file carries alpha. The PNG's one frame
    /// is enough for the layout and the decoded shape.
    fn write_png(
        folder: &Path,
        name: &str,
        width: u32,
        height: u32,
        rgba: bool,
        pattern: &str,
    ) -> PathBuf {
        let path = folder.join(name);
        let pipeline = gst::Pipeline::new();
        let source = gst::ElementFactory::make("videotestsrc")
            .name("src")
            .property("num-buffers", 1)
            .property_from_str("pattern", pattern)
            .property("foreground-color", 0xffff_ffffu32)
            .build()
            .expect("videotestsrc");
        let convert = gst::ElementFactory::make("videoconvert")
            .name("convert")
            .build()
            .expect("videoconvert");
        let caps = gst::Caps::builder("video/x-raw")
            .field("format", if rgba { "RGBA" } else { "RGB" })
            .field("width", i32::try_from(width).unwrap())
            .field("height", i32::try_from(height).unwrap())
            .field("framerate", gst::Fraction::new(25, 1))
            .build();
        let capsfilter = gst::ElementFactory::make("capsfilter")
            .name("caps")
            .property("caps", caps)
            .build()
            .expect("capsfilter");
        let encoder = gst::ElementFactory::make("pngenc")
            .name("png")
            .build()
            .expect("pngenc");
        let sink = gst::ElementFactory::make("filesink")
            .name("sink")
            .property("location", path.to_string_lossy().as_ref())
            .build()
            .expect("filesink");
        pipeline
            .add_many([&source, &convert, &capsfilter, &encoder, &sink])
            .expect("add the PNG elements");
        gst::Element::link_many([&source, &convert, &capsfilter, &encoder, &sink])
            .expect("link the PNG elements");
        pipeline
            .set_state(gst::State::Playing)
            .expect("start the PNG writer");
        let bus = pipeline.bus().expect("a bus");
        let message = bus
            .timed_pop_filtered(
                gst::ClockTime::from_seconds(10),
                &[gst::MessageType::Eos, gst::MessageType::Error],
            )
            .expect("the PNG writer finishes");
        if let gst::MessageView::Error(err) = message.view() {
            panic!(
                "cannot write the test PNG: {} ({:?})",
                err.error(),
                err.debug()
            );
        }
        pipeline
            .set_state(gst::State::Null)
            .expect("stop the PNG writer");
        assert!(path.is_file(), "{} was written", path.display());
        path
    }

    /// Writes a multi-frame PNG in a QuickTime container: a real clip with a frame rate, duration and
    /// alpha (or RGB for a mask). `qtmux` carries PNG frames with their alpha intact.
    fn write_mov(
        folder: &Path,
        name: &str,
        width: u32,
        height: u32,
        frames: u32,
        rgba: bool,
        pattern: &str,
    ) -> PathBuf {
        let path = folder.join(name);
        let pipeline = gst::Pipeline::new();
        let source = gst::ElementFactory::make("videotestsrc")
            .name("src")
            .property("num-buffers", i32::try_from(frames).unwrap())
            .property_from_str("pattern", pattern)
            .build()
            .expect("videotestsrc");
        let convert = gst::ElementFactory::make("videoconvert")
            .name("convert")
            .build()
            .expect("videoconvert");
        let caps = gst::Caps::builder("video/x-raw")
            .field("format", if rgba { "RGBA" } else { "RGB" })
            .field("width", i32::try_from(width).unwrap())
            .field("height", i32::try_from(height).unwrap())
            .field("framerate", gst::Fraction::new(25, 1))
            .build();
        let capsfilter = gst::ElementFactory::make("capsfilter")
            .name("caps")
            .property("caps", caps)
            .build()
            .expect("capsfilter");
        let encoder = gst::ElementFactory::make("pngenc")
            .name("png")
            .build()
            .expect("pngenc");
        let muxer = gst::ElementFactory::make("qtmux")
            .name("mux")
            .build()
            .expect("qtmux");
        let sink = gst::ElementFactory::make("filesink")
            .name("sink")
            .property("location", path.to_string_lossy().as_ref())
            .build()
            .expect("filesink");
        pipeline
            .add_many([&source, &convert, &capsfilter, &encoder, &muxer, &sink])
            .expect("add the MOV elements");
        gst::Element::link_many([&source, &convert, &capsfilter, &encoder, &muxer, &sink])
            .expect("link the MOV elements");
        pipeline
            .set_state(gst::State::Playing)
            .expect("start the MOV writer");
        let bus = pipeline.bus().expect("a bus");
        let message = bus
            .timed_pop_filtered(
                gst::ClockTime::from_seconds(30),
                &[gst::MessageType::Eos, gst::MessageType::Error],
            )
            .expect("the MOV writer finishes");
        if let gst::MessageView::Error(err) = message.view() {
            panic!(
                "cannot write the test MOV: {} ({:?})",
                err.error(),
                err.debug()
            );
        }
        pipeline
            .set_state(gst::State::Null)
            .expect("stop the MOV writer");
        assert!(path.is_file(), "{} was written", path.display());
        path
    }

    #[test]
    fn a_generated_classic_clip_cuts_at_the_middle_of_its_cover() {
        if !factories_ready() || gst::ElementFactory::find("qtmux").is_none() {
            eprintln!("skipped: qtmux/pngenc is not installed");
            return;
        }
        let folder = TempDir::new();
        let path = write_mov(folder.path(), "classic.mov", 320, 180, 20, true, "smpte");
        let info = analyze_cached(&path).expect("the generated clip analyses");
        assert_eq!(info.detected_layout, StingerLayout::Classic);
        assert_eq!(info.frames, 20);
        assert_eq!(info.framerate_num, 25);
        assert_eq!(info.framerate_den, 1);
        assert_eq!(info.duration_ms, 800);
        assert!(info.has_alpha);
        assert_eq!(info.cover_peak, 1.0);
        let cut = info.cover_peak_ms.expect("a cover peak");
        // The 20 frames hold full cover; upstream cuts in the middle of the hold, frame 9 (360 ms).
        // A frame is 40 ms, so anything within one frame of 360 ms passes.
        assert!(
            cut.abs_diff(360) <= 40,
            "the cut is {cut} ms, not within one frame of the middle"
        );
    }

    fn factories_ready() -> bool {
        gst::init().expect("GStreamer initialises");
        [
            "uridecodebin3",
            "videoconvert",
            "pngenc",
            "pngdec",
            "filesink",
        ]
        .iter()
        .all(|factory| gst::ElementFactory::find(factory).is_some())
    }

    /// Writes a WebM clip with `videotestsrc`, for the length cases (a 60 s clip is 60 frames of 1 fps
    /// here, so the test does not spend a minute encoding).
    fn write_webm(
        folder: &Path,
        name: &str,
        width: u32,
        height: u32,
        frames: u32,
        fps: (i32, i32),
        pattern: &str,
    ) -> PathBuf {
        let path = folder.join(name);
        let pipeline = gst::Pipeline::new();
        let source = gst::ElementFactory::make("videotestsrc")
            .name("src")
            .property("num-buffers", i32::try_from(frames).unwrap())
            .property_from_str("pattern", pattern)
            .build()
            .expect("videotestsrc");
        let convert = gst::ElementFactory::make("videoconvert")
            .name("convert")
            .build()
            .expect("videoconvert");
        let caps = gst::Caps::builder("video/x-raw")
            .field("format", "I420")
            .field("width", i32::try_from(width).unwrap())
            .field("height", i32::try_from(height).unwrap())
            .field("framerate", gst::Fraction::new(fps.0, fps.1))
            .build();
        let capsfilter = gst::ElementFactory::make("capsfilter")
            .name("caps")
            .property("caps", caps)
            .build()
            .expect("capsfilter");
        let encoder = gst::ElementFactory::make("vp9enc")
            .name("vp9")
            .property("deadline", 1i64)
            .property("cpu-used", 8i32)
            .build()
            .expect("vp9enc");
        let muxer = gst::ElementFactory::make("webmmux")
            .name("mux")
            .build()
            .expect("webmmux");
        let sink = gst::ElementFactory::make("filesink")
            .name("sink")
            .property("location", path.to_string_lossy().as_ref())
            .build()
            .expect("filesink");
        pipeline
            .add_many([&source, &convert, &capsfilter, &encoder, &muxer, &sink])
            .expect("add the WebM elements");
        gst::Element::link_many([&source, &convert, &capsfilter, &encoder, &muxer, &sink])
            .expect("link the WebM elements");
        pipeline
            .set_state(gst::State::Playing)
            .expect("start the WebM writer");
        let bus = pipeline.bus().expect("a bus");
        let message = bus
            .timed_pop_filtered(
                gst::ClockTime::from_seconds(30),
                &[gst::MessageType::Eos, gst::MessageType::Error],
            )
            .expect("the WebM writer finishes");
        if let gst::MessageView::Error(err) = message.view() {
            panic!(
                "cannot write the test WebM: {} ({:?})",
                err.error(),
                err.debug()
            );
        }
        pipeline
            .set_state(gst::State::Null)
            .expect("stop the WebM writer");
        assert!(path.is_file(), "{} was written", path.display());
        path
    }

    #[test]
    fn a_sixty_second_clip_analyses_within_the_timeout() {
        if !factories_ready()
            || !["vp9enc", "webmmux", "matroskademux", "vp9dec"]
                .iter()
                .all(|factory| gst::ElementFactory::find(factory).is_some())
        {
            eprintln!("skipped: vp9enc/WebM is not installed");
            return;
        }
        let folder = TempDir::new();
        let path = write_webm(folder.path(), "long.webm", 320, 180, 64, (1, 1), "smpte");
        let info = analyze_cached(&path).expect("the 60 s clip analyses");
        assert!(
            info.analysis_ms < 60_000,
            "the analysis exceeded its timeout: {} ms",
            info.analysis_ms
        );
        assert!(
            info.frames >= 55,
            "the clip should have about a minute of frames: {}",
            info.frames
        );
        assert_eq!(info.framerate_num, 1);
        assert_eq!(info.framerate_den, 1);
        assert!(
            info.duration_ms >= 59_000,
            "the clip is not a minute long: {} ms",
            info.duration_ms
        );
        assert_eq!(info.detected_layout, StingerLayout::Classic);
    }

    #[test]
    fn generated_clips_detect_their_layout() {
        if !factories_ready() {
            eprintln!("skipped: pngenc or uridecodebin3 is not installed");
            return;
        }
        let folder = TempDir::new();
        let cases = [
            (
                "classic.png",
                320,
                180,
                true,
                "smpte",
                StingerLayout::Classic,
            ),
            (
                "side-by-side.png",
                640,
                180,
                true,
                "smpte",
                StingerLayout::SideBySide,
            ),
            (
                "stacked.png",
                320,
                360,
                true,
                "smpte",
                StingerLayout::Stacked,
            ),
            (
                "mask.png",
                320,
                180,
                false,
                "solid-color",
                StingerLayout::MaskOnly,
            ),
        ];
        for (name, width, height, rgba, pattern, layout) in cases {
            let path = write_png(folder.path(), name, width, height, rgba, pattern);
            let info = analyze_cached(&path).expect("the generated clip analyses");
            assert_eq!(
                info.detected_layout, layout,
                "{name}: {}x{}, alpha={}",
                info.width, info.height, info.has_alpha
            );
            assert_eq!(info.width, width, "{name}");
            assert_eq!(info.height, height, "{name}");
            assert_eq!(info.frames, 1, "{name}");
            assert_eq!(info.has_alpha, rgba, "{name}");
            // A PNG carries no frame rate; a real clip does. Either way the analysis reports the decoder's
            // answer instead of inventing one.
            assert!(
                info.framerate_num == 0 || info.framerate_num == 25,
                "{name}: {}",
                info.framerate_num
            );
        }
    }

    #[test]
    fn the_analysis_cache_follows_the_file() {
        if !factories_ready() {
            eprintln!("skipped: pngenc or uridecodebin3 is not installed");
            return;
        }
        let folder = TempDir::new();
        let path = write_png(folder.path(), "cache.png", 320, 180, true, "smpte");
        let first = analyze_cached(&path).expect("the generated clip analyses");
        assert_eq!(runs_for(&path), 1);
        let second = analyze_cached(&path).expect("the cached clip analyses");
        assert_eq!(runs_for(&path), 1, "a second request uses the cache");
        assert_eq!(first, second);

        // Rewriting the same bytes moves the mtime, which invalidates the cache key.
        let bytes = std::fs::read(&path).expect("the generated clip");
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(&path, bytes).expect("rewrite the generated clip");
        analyze_cached(&path).expect("the changed clip analyses again");
        assert_eq!(runs_for(&path), 2);
    }

    #[cfg(test)]
    fn runs_for(path: &Path) -> u64 {
        RUNS.lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(path)
            .copied()
            .unwrap_or(0)
    }

    #[test]
    fn a_corrupt_file_is_an_analysis_error() {
        if gst::init().is_err() || gst::ElementFactory::find("uridecodebin3").is_none() {
            eprintln!("skipped: uridecodebin3 is not installed");
            return;
        }
        let folder = TempDir::new();
        let path = folder.path().join("corrupt.webm");
        std::fs::write(&path, b"this is not a media file").expect("the corrupt file");
        let err = analyze_cached(&path).expect_err("a corrupt file does not analyse");
        assert!(!err.timed_out);
        assert!(
            err.message.contains("decode") || err.message.contains("video frames"),
            "unexpected error: {err}"
        );
    }

    #[tokio::test]
    async fn the_service_handler_reads_the_request_and_rejects_traversal() {
        let folder = TempDir::new();
        let files = folder.path().join("files");
        std::fs::create_dir_all(&files).expect("the files folder");
        if factories_ready() {
            write_png(&files, "clip.png", 320, 180, true, "smpte");
        }
        let ok = handle_request(&files, br#"{"file":"clip.png"}"#).await;
        if factories_ready() {
            assert_eq!(
                ok.expect("the generated clip").detected_layout,
                StingerLayout::Classic
            );
        }

        let err = handle_request(&files, br#"{"file":"../outside.png"}"#)
            .await
            .expect_err("traversal is rejected");
        assert_eq!(err.code, 400);
        assert!(err.message.contains("files folder"));

        let err = handle_request(&files, br#"{"file":"/etc/passwd"}"#)
            .await
            .expect_err("an absolute path outside the folder is rejected");
        assert_eq!(err.code, 400);

        let err = handle_request(&files, br#"{"file":"missing.png"}"#)
            .await
            .expect_err("a missing file is rejected");
        assert_eq!(err.code, 404);

        let err = handle_request(&files, br#"{"file":7}"#)
            .await
            .expect_err("a malformed request is rejected");
        assert_eq!(err.code, 400);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_symlink_out_of_the_files_folder_is_rejected() {
        let folder = TempDir::new();
        let files = folder.path().join("files");
        std::fs::create_dir_all(&files).expect("the files folder");
        let outside = folder.path().join("outside.png");
        std::fs::write(&outside, b"not under the files folder").expect("the outside file");
        std::os::unix::fs::symlink(&outside, files.join("link.png")).expect("the symlink");
        let err = handle_request(&files, br#"{"file":"link.png"}"#)
            .await
            .expect_err("a symlink out of the folder is rejected");
        assert_eq!(err.code, 400);
        assert!(err.message.contains("outside the files folder"));
    }

    #[test]
    fn a_corrupt_file_is_a_service_error() {
        if gst::init().is_err() || gst::ElementFactory::find("uridecodebin3").is_none() {
            eprintln!("skipped: uridecodebin3 is not installed");
            return;
        }
        let folder = TempDir::new();
        let files = folder.path().join("files");
        std::fs::create_dir_all(&files).expect("the files folder");
        std::fs::write(files.join("corrupt.webm"), b"this is not a media file")
            .expect("the corrupt file");
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("a test runtime");
        let err = runtime
            .block_on(handle_request(&files, br#"{"file":"corrupt.webm"}"#))
            .expect_err("a corrupt file is a service error");
        assert_eq!(err.code, 422);
        assert!(
            err.message.contains("decode") || err.message.contains("video frames"),
            "unexpected error: {err}"
        );
    }

    /// A local `nats-server` on a free port, killed on drop. The end-to-end service test skips when the
    /// binary is not installed: it is a developer-machine check, not a library dependency.
    struct TestNats {
        child: std::process::Child,
        port: u16,
    }

    impl TestNats {
        async fn start() -> Option<Self> {
            let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).ok()?;
            let port = listener.local_addr().ok()?.port();
            drop(listener);
            let mut child = std::process::Command::new("nats-server")
                .args(["-a", "127.0.0.1", "-p", &port.to_string()])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .ok()?;
            for _ in 0..100 {
                if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
                    return Some(Self { child, port });
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            let _ = child.kill();
            let _ = child.wait();
            None
        }

        fn url(&self) -> String {
            format!("nats://127.0.0.1:{}", self.port)
        }
    }

    impl Drop for TestNats {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    async fn request_service(
        client: &async_nats::Client,
        payload: serde_json::Value,
    ) -> async_nats::Message {
        let payload = payload.to_string();
        for _ in 0..50 {
            match client
                .request(ANALYZE_SUBJECT, payload.clone().into_bytes().into())
                .await
            {
                Ok(message) => return message,
                Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
            }
        }
        panic!("the stinger analysis service did not answer");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_nats_service_replies_with_info_and_service_errors() {
        let Some(server) = TestNats::start().await else {
            eprintln!("skipped: nats-server is not on PATH");
            return;
        };
        if !factories_ready() {
            eprintln!("skipped: pngenc or uridecodebin3 is not installed");
            return;
        }
        let folder = TempDir::new();
        let files = folder.path().join("files");
        std::fs::create_dir_all(&files).expect("the files folder");
        let writer = {
            let files = files.clone();
            tokio::task::spawn_blocking(move || {
                write_png(&files, "clip.png", 320, 180, true, "smpte")
            })
        };
        writer.await.expect("the generated clip");

        let client = async_nats::connect(server.url())
            .await
            .expect("a NATS connection");
        let service = tokio::spawn(serve(client.clone(), files.clone()));

        let reply = request_service(&client, json!({ "file": "clip.png" })).await;
        let info: StingerClipInfo =
            serde_json::from_slice(&reply.payload).expect("a StingerClipInfo reply");
        assert_eq!(info.detected_layout, StingerLayout::Classic);
        assert_eq!(info.width, 320);
        assert!(info.has_alpha);

        std::fs::write(files.join("corrupt.webm"), b"this is not a media file")
            .expect("the corrupt file");
        let reply = request_service(&client, json!({ "file": "corrupt.webm" })).await;
        let headers = reply.headers.expect("service error headers");
        assert_eq!(
            headers
                .get("Nats-Service-Error-Code")
                .expect("the error code header")
                .as_str(),
            "422"
        );
        assert!(
            reply.payload.is_empty(),
            "an error reply carries no payload"
        );

        service.abort();
    }
}
