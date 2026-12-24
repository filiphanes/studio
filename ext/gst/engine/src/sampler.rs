//! Samplers: the colors of a picture's areas, as raw RGB on a bus key.
//!
//! ```text
//! intersrc <source>=v ─ queue (1, leaky) ─ appsink
//! ```
//!
//! A Sampler reads the picture that a Channel (`ch=<id>`) or a Producer (`prod=<id>`) already has in memory. `intersrc`
//! passes the buffer by reference, so a Sampler adds no copy, no scaling and no conversion, and a frame that is not due is
//! dropped before a pixel is read. Of a due frame it reads a fixed grid of points per cell (`POINTS`, all pixels of a small
//! cell), so a frame costs the same at 720p and 2160p.
//!
//! An area is a grid of cells, one RGB triple each: the average of the cell, or the pixel under it when the cell is no
//! bigger than one (an area without a size picks a pixel). What goes out is the triples of every area in the order of the
//! spec, row by row, three bytes a cell and nothing else: the reader wrote the areas, so it knows how many there are. A
//! frame like the one before it is sent once a second (`KEEP_ALIVE`), for a reader that has just come.
//!
//! The areas, the rate and the key change while the picture runs on (`Sampler::change`).

use std::ops::Range;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use anyhow::{anyhow, ensure};
use gst::prelude::*;
use gstreamer as gst;
use gstreamer_app as gst_app;
use gstreamer_video as gst_video;
use gst_video::{VideoColorMatrix, VideoFormat, VideoFrameExt, VideoFrameRef, VideoInfo};
use serde::Deserialize;

use crate::engine_context;
use crate::kv::{Publish, Streams, send_stream};

/// The cells of one Sampler: 12 kB a frame.
pub const CELLS_MAX: usize = 4096;
/// The points read of a frame, shared among its cells, and the most and the fewest of one cell.
const POINTS: usize = 65_536;
const CELL_POINTS_MAX: usize = 1024;
const CELL_POINTS_MIN: usize = 16;
const RATE_MAX: f64 = 60.0;
/// An unchanged frame goes out this often.
const KEEP_ALIVE: Duration = Duration::from_secs(1);

/// One sampler, as `gst/sampler/<id>` holds it.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct SamplerSpec {
    pub id: String,
    /// The picture: `ch=<channel>` or `prod=<producer>`.
    pub source: String,
    /// The bus key the colors go out on.
    pub frames: String,
    /// The most frames a second.
    #[serde(default = "default_rate")]
    pub rate: f64,
    pub areas: Vec<Area>,
}

fn default_rate() -> f64 {
    30.0
}

/// A part of the picture, in fractions of its width and height, cut into `columns` × `rows` cells.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct Area {
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub width: f64,
    #[serde(default)]
    pub height: f64,
    #[serde(default = "one")]
    pub columns: u32,
    #[serde(default = "one")]
    pub rows: u32,
}

fn one() -> u32 {
    1
}

impl SamplerSpec {
    pub fn validate(&self) -> anyhow::Result<()> {
        ensure!(!self.id.is_empty(), "a sampler has no id");
        ensure!(!self.id.contains(['/', '*', ' ', '\t', '\n', '\r']), "sampler id {:?} is not one key token", self.id);
        ensure!(
            ["ch=", "prod="].iter().any(|kind| self.source.strip_prefix(kind).is_some_and(|id| !id.is_empty())),
            "sampler {:?}: the source {:?} is neither ch=<channel> nor prod=<producer>",
            self.id,
            self.source
        );
        ensure!(
            !self.frames.is_empty() && self.frames.split('/').all(|chunk| !chunk.is_empty() && !chunk.contains(['*', '$', '?', '#', ' '])),
            "sampler {:?}: {:?} is not a key",
            self.id,
            self.frames
        );
        ensure!(self.rate > 0.0 && self.rate <= RATE_MAX, "sampler {:?}: a rate is up to {RATE_MAX} frames a second", self.id);
        for area in &self.areas {
            ensure!(
                [area.x, area.y, area.width, area.height].iter().all(|v| (0.0..=1.0).contains(v)),
                "sampler {:?}: an area is given in fractions of the picture, 0 to 1",
                self.id
            );
            ensure!(area.columns > 0 && area.rows > 0, "sampler {:?}: an area has at least one cell", self.id);
        }
        let cells = self.areas.iter().map(|area| u64::from(area.columns) * u64::from(area.rows)).sum::<u64>();
        ensure!(cells <= CELLS_MAX as u64, "sampler {:?}: {cells} cells, the most is {CELLS_MAX}", self.id);
        Ok(())
    }

    fn cells(&self) -> usize {
        self.areas.iter().map(|area| (area.columns * area.rows) as usize).sum()
    }
}

// ---- where the cells are in a picture ----------------------------------------------------------------------

/// The part of the points that each column, and each row, of an area reads.
type Grid = (Vec<Range<usize>>, Vec<Range<usize>>);

/// The points of every cell for one picture size. The cells of an area are a grid, so a column's x and a row's y are kept
/// once: 4096 cells take a few kB.
struct Points {
    x: Vec<u32>,
    y: Vec<u32>,
    /// Of each area, in `x` and in `y`.
    grids: Vec<Grid>,
}

/// `parts` equal cuts of the span `at .. at + size` of `length` pixels, at most `most` evenly spread points in each.
/// A cut thinner than a pixel is the pixel it lies on.
fn cut(at: f64, size: f64, parts: u32, length: u32, most: usize, points: &mut Vec<u32>) -> Vec<Range<usize>> {
    let full = f64::from(length);
    (0..parts)
        .map(|part| {
            let edge = |n: u32| (at + size * f64::from(n) / f64::from(parts)) * full;
            let middle = (edge(part) + edge(part + 1)) / 2.0;
            let (mut from, mut to) = (edge(part).round(), edge(part + 1).round().min(full));
            if to - from < 1.0 {
                from = middle.floor().min(full - 1.0);
                to = from + 1.0;
            }
            let (from, wide) = (from as u32, (to - from) as u32);
            let count = most.min(wide as usize).max(1);
            let first = points.len();
            points.extend((0..count as u64).map(|i| from + ((2 * i + 1) * u64::from(wide) / (2 * count as u64)) as u32));
            first..points.len()
        })
        .collect()
}

impl Points {
    fn new(spec: &SamplerSpec, width: u32, height: u32) -> Self {
        let each = (POINTS / spec.cells().max(1)).clamp(CELL_POINTS_MIN, CELL_POINTS_MAX);
        let mut points = Self { x: Vec::new(), y: Vec::new(), grids: Vec::with_capacity(spec.areas.len()) };
        for area in &spec.areas {
            // As many points across as down, unless the cell is narrower than that: then the other way has the more.
            let across = (area.width * f64::from(width) / f64::from(area.columns)).max(1.0);
            let down = (area.height * f64::from(height) / f64::from(area.rows)).max(1.0);
            let side = (each as f64).sqrt();
            let (nx, ny) = if across < side {
                (across.ceil(), each as f64 / across.ceil())
            } else if down < side {
                (each as f64 / down.ceil(), down.ceil())
            } else {
                (side, side)
            };
            let columns = cut(area.x, area.width, area.columns, width, nx as usize, &mut points.x);
            let rows = cut(area.y, area.height, area.rows, height, ny as usize, &mut points.y);
            points.grids.push((columns, rows));
        }
        points
    }

    /// Calls `cell` with the x and y of every cell's points, in the order of the frame.
    fn each(&self, mut cell: impl FnMut(&[u32], &[u32])) {
        for (columns, rows) in &self.grids {
            for row in rows {
                for column in columns {
                    cell(&self.x[column.clone()], &self.y[row.clone()]);
                }
            }
        }
    }
}

// ---- pixels to colors -------------------------------------------------------------------------------------

/// Y'CbCr averages (0..255) to R'G'B': the conversion is linear, so the average is converted once, not each pixel.
struct Matrix {
    black: f32,
    scale: f32,
    chroma: f32,
    red: f32,
    green: (f32, f32),
    blue: f32,
}

impl Matrix {
    fn new(info: &VideoInfo) -> Self {
        let colors = info.colorimetry();
        let (kr, kb) = match colors.matrix() {
            VideoColorMatrix::Bt601 | VideoColorMatrix::Fcc => (0.299, 0.114),
            VideoColorMatrix::Bt2020 => (0.2627, 0.0593),
            VideoColorMatrix::Smpte240m => (0.212, 0.087),
            _ => (0.2126, 0.0722),
        };
        let kg = 1.0 - kr - kb;
        let full = colors.range() == gst_video::VideoColorRange::Range0_255;
        Self {
            black: if full { 0.0 } else { 16.0 },
            scale: if full { 1.0 } else { 255.0 / 219.0 },
            chroma: if full { 1.0 } else { 255.0 / 224.0 },
            red: 2.0 * (1.0 - kr),
            green: (2.0 * kb * (1.0 - kb) / kg, 2.0 * kr * (1.0 - kr) / kg),
            blue: 2.0 * (1.0 - kb),
        }
    }

    fn rgb(&self, y: f32, cb: f32, cr: f32) -> [f32; 3] {
        let y = (y - self.black) * self.scale;
        let (cb, cr) = ((cb - 128.0) * self.chroma, (cr - 128.0) * self.chroma);
        [y + self.red * cr, y - self.green.0 * cb - self.green.1 * cr, y + self.blue * cb]
    }
}

/// The colors of a picture's cells, appended to `out`. The error is a format the pipeline does not let through.
fn read(frame: &VideoFrameRef<&gst::BufferRef>, points: &Points, out: &mut Vec<u8>) -> Result<(), String> {
    let strides = frame.info().stride().iter().map(|s| *s as usize).collect::<Vec<_>>();
    let plane = |n: u32| frame.plane_data(n).map_err(|err| err.to_string());
    let byte = |v: f32| v.round().clamp(0.0, 255.0) as u8;
    match frame.format() {
        format @ (VideoFormat::Rgba | VideoFormat::Bgra) => {
            let (data, stride) = (plane(0)?, strides[0]);
            let swap = format == VideoFormat::Bgra;
            points.each(|xs, ys| {
                let mut sum = [0u32; 3];
                for y in ys {
                    let row = &data[*y as usize * stride..];
                    for x in xs {
                        let pixel = &row[*x as usize * 4..][..4];
                        sum[0] += u32::from(pixel[0]);
                        sum[1] += u32::from(pixel[1]);
                        sum[2] += u32::from(pixel[2]);
                    }
                }
                let count = (xs.len() * ys.len()) as u32;
                let [a, green, b] = sum.map(|s| ((s + count / 2) / count) as u8);
                out.extend(if swap { [b, green, a] } else { [a, green, b] });
            });
        }
        format @ (VideoFormat::Nv12 | VideoFormat::I420) => {
            let (luma, cb) = (plane(0)?, plane(1)?);
            // NV12 has Cb and Cr side by side in one plane, I420 a plane for each.
            let (cr, step) = if format == VideoFormat::Nv12 { (cb.get(1..).unwrap_or_default(), 2) } else { (plane(2)?, 1) };
            let cr_stride = if format == VideoFormat::Nv12 { strides[1] } else { strides[2] };
            let matrix = Matrix::new(frame.info());
            points.each(|xs, ys| {
                let mut sum = [0u32; 3];
                for y in ys {
                    let (y, half) = (*y as usize, *y as usize / 2);
                    let (luma, cb, cr) = (&luma[y * strides[0]..], &cb[half * strides[1]..], &cr[half * cr_stride..]);
                    for x in xs {
                        let (x, half) = (*x as usize, *x as usize / 2 * step);
                        sum[0] += u32::from(luma[x]);
                        sum[1] += u32::from(cb[half]);
                        sum[2] += u32::from(cr[half]);
                    }
                }
                let count = (xs.len() * ys.len()) as f32;
                let [y, cb, cr] = sum.map(|s| s as f32 / count);
                out.extend(matrix.rgb(y, cb, cr).map(byte));
            });
        }
        other => return Err(format!("the picture is {other:?}")),
    }
    Ok(())
}

// ---- the sampler -------------------------------------------------------------------------------------------

struct State {
    spec: SamplerSpec,
    /// The format of the last frame, with the points for its size; None when either is news.
    layout: Option<(gst::Caps, VideoInfo, Points)>,
    /// When the next frame is due.
    due: Option<Instant>,
    rgb: Vec<u8>,
    sent: Vec<u8>,
    sent_at: Option<Instant>,
}

impl State {
    fn new(spec: SamplerSpec) -> Self {
        Self { spec, layout: None, due: None, rgb: Vec::new(), sent: Vec::new(), sent_at: None }
    }

    /// Whether a frame that comes `now` is one to read. It counts from when the frame was due, not from when it came, so
    /// 25 of 60 frames a second are 25 and not 20.
    fn is_due(&mut self, now: Instant) -> bool {
        let period = Duration::from_secs_f64(1.0 / self.spec.rate);
        match self.due {
            Some(due) if now + period / 8 < due => return false,
            Some(due) if now < due + period => self.due = Some(due + period),
            _ => self.due = Some(now + period),
        }
        true
    }

    /// The colors of `sample` when they are to be sent `now`.
    fn take(&mut self, sample: &gst::SampleRef, now: Instant) -> Result<Option<Vec<u8>>, String> {
        if self.spec.areas.is_empty() || !self.is_due(now) {
            return Ok(None);
        }
        let caps = sample.caps().ok_or("a picture without a format")?;
        if self.layout.as_ref().is_none_or(|(known, ..)| known.as_ref() != caps) {
            let info = VideoInfo::from_caps(caps).map_err(|err| err.to_string())?;
            let points = Points::new(&self.spec, info.width(), info.height());
            self.layout = Some((caps.to_owned(), info, points));
        }
        let (_, info, points) = self.layout.as_ref().expect("set above");
        let buffer = sample.buffer().ok_or("an empty sample")?;
        // A gap (a source that has just ended) has no picture: the colors stay.
        if buffer.n_memory() == 0 {
            return Ok(None);
        }
        let frame = VideoFrameRef::from_buffer_ref_readable(buffer, info).map_err(|err| err.to_string())?;
        self.rgb.clear();
        read(&frame, points, &mut self.rgb)?;
        if self.rgb == self.sent && self.sent_at.is_some_and(|at| now.duration_since(at) < KEEP_ALIVE) {
            return Ok(None);
        }
        self.sent.clone_from(&self.rgb);
        self.sent_at = Some(now);
        Ok(Some(self.rgb.clone()))
    }
}

fn lock(state: &Mutex<State>) -> MutexGuard<'_, State> {
    state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A running sampler. Dropping it ends it.
pub struct Sampler {
    pipeline: gst::Pipeline,
    state: Arc<Mutex<State>>,
}

impl Sampler {
    /// Builds `spec` at NULL. The caller attaches its bus watch, then sets the pipeline to PLAYING.
    pub fn new(spec: &SamplerSpec, streams: Streams) -> anyhow::Result<Self> {
        spec.validate()?;
        let pipeline = gst::Pipeline::new();
        engine_context::configure_pipeline(&pipeline);
        let make = |factory: &str| gst::ElementFactory::make(factory).build().map_err(|_| anyhow!("sampler {:?}: the {factory} element is missing", spec.id));
        let source = make("intersrc")?;
        source.set_property("producer-name", format!("{}=v", spec.source));
        // The picture's own thread hands a buffer over and goes on; one that finds the last one waiting replaces it.
        let queue = make("queue")?;
        queue.set_property("max-size-buffers", 1u32);
        queue.set_property("max-size-bytes", 0u32);
        queue.set_property("max-size-time", 0u64);
        queue.set_property_from_str("leaky", "downstream");
        let formats = gst::List::new(["RGBA", "BGRA", "NV12", "I420"]);
        let sink = gst_app::AppSink::builder()
            .name("picture")
            .caps(&gst::Caps::builder("video/x-raw").field("format", formats).build())
            .sync(false)
            .max_buffers(1)
            .drop(true)
            .enable_last_sample(false)
            .build();
        let state = Arc::new(Mutex::new(State::new(spec.clone())));
        let taker = state.clone();
        sink.set_callbacks(
            gst_app::AppSinkCallbacks::builder()
                .new_sample(move |sink| {
                    let sample = sink.pull_sample().map_err(|_| gst::FlowError::Eos)?;
                    let mut state = lock(&taker);
                    match state.take(&sample, Instant::now()) {
                        Ok(Some(rgb)) => send_stream(&streams, Publish::bytes(state.spec.frames.clone(), rgb)),
                        Ok(None) => {}
                        Err(why) => {
                            gst::element_error!(sink, gst::StreamError::Format, ("{why}"));
                            return Err(gst::FlowError::Error);
                        }
                    }
                    Ok(gst::FlowSuccess::Ok)
                })
                .build(),
        );
        pipeline.add_many([&source, &queue, sink.upcast_ref()])?;
        gst::Element::link_many([&source, &queue, sink.upcast_ref()])?;
        Ok(Self { pipeline, state })
    }

    pub fn pipeline(&self) -> &gst::Pipeline {
        &self.pipeline
    }

    /// Takes over a new spec of the same picture, which runs on. False when it is another one.
    pub fn change(&mut self, spec: &SamplerSpec) -> bool {
        let mut state = lock(&self.state);
        if state.spec.source != spec.source {
            return false;
        }
        *state = State::new(spec.clone());
        true
    }
}

impl Drop for Sampler {
    fn drop(&mut self) {
        let _ = self.pipeline.set_state(gst::State::Null);
    }
}

#[cfg(test)]
mod tests;
