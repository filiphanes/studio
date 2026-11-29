// S1 spike — `layermixer` feasibility (PLAYOUT.md §3 S1).
//
// A minimal `VideoAggregator` subclass that mixes its request sink pads with wgpu, to prove the
// §2.4 element is feasible and to measure its cost on this machine:
//
//   * 8 pads at 1080p50, each with a homography transform (general 3x3, perspective divide in the
//     shader), crop, chroma key and levels;
//   * blend modes that read the destination (normal/add/multiply/screen) through ping-pong targets;
//   * RGBA output read back to system memory (the output GstBuffer).
//
// Per-frame CPU and GPU time is recorded inside `aggregate_frames`, and the latency the stage adds
// is measured at an appsink against a plain videotestsrc baseline.
//
// Modes (all print human-readable evidence; nothing is written outside --dump/--a/--b paths):
//
//   bench (default)  --layers 8 --fps 50 --seconds 30 --adapter auto|software|<name>
//   baseline         source -> appsink latency reference (run automatically by bench)
//   frame            deterministic single-frame capture of the full feature scene
//                    (--dump <path> writes raw RGBA 1920x1080, run twice for determinism)
//   diff <a> <b>     max/mean channel difference between two raw dumps (hardware vs software)
//   adapters         what wgpu enumerates, including the force_fallback_adapter probe
//
// This is a throwaway spike: pad parameters are set programmatically (T17 makes them pad
// properties), and the element knows nothing about GStreamer caps beyond RGBA/BGRA in, RGBA out.

use std::collections::HashMap;
use std::sync::mpsc;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use gst::prelude::*;
use gst_video::prelude::*;
use gst_video::subclass::prelude::*;
use gstreamer as gst;
use gstreamer_app as gst_app;
use gstreamer_video as gst_video;

// ---------------------------------------------------------------------------
// Layer configuration (stands in for the §2.4 pad properties, T17)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct Levels {
    pub brightness: f32,
    pub contrast: f32,
    pub saturation: f32,
    pub gamma: f32,
    pub in_min: f32,
    pub in_max: f32,
    pub out_min: f32,
    pub out_max: f32,
}

impl Default for Levels {
    fn default() -> Self {
        Self {
            brightness: 0.0,
            contrast: 1.0,
            saturation: 1.0,
            gamma: 1.0,
            in_min: 0.0,
            in_max: 1.0,
            out_min: 0.0,
            out_max: 1.0,
        }
    }
}

#[derive(Clone, Debug)]
pub struct Key {
    pub mode: u32, // 0 none, 1 luma, 2 chroma
    pub color: [f32; 4],
    pub similarity: f32,
    pub smoothness: f32,
    pub spill: f32,
    pub clip: f32,
    pub gain: f32,
    pub invert: bool,
}

impl Default for Key {
    fn default() -> Self {
        Self {
            mode: 0,
            color: [0.0, 1.0, 0.0, 1.0],
            similarity: 0.08,
            smoothness: 0.06,
            spill: 0.5,
            clip: 0.0,
            gain: 1.0,
            invert: false,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub enum Blend {
    Normal,
    Add,
    Multiply,
    Screen,
}

impl Blend {
    fn id(self) -> f32 {
        match self {
            Blend::Normal => 0.0,
            Blend::Add => 1.0,
            Blend::Multiply => 2.0,
            Blend::Screen => 3.0,
        }
    }
}

/// One layer: where a unit square of the source lands on the output (`dst` quad, output-normalized,
/// y down), which part of the source is used (`src` quad), and its look. The 3x3 homography is
/// solved once at construction (DLT, 4 point correspondences): the shader does the perspective
/// divide, so rotation, scale, shear and corner-pin perspective all go through one path.
#[derive(Clone, Debug)]
pub struct LayerCfg {
    pub src: [[f32; 2]; 4],
    pub crop: [f32; 4], // left, top, right, bottom in source uv
    pub key: Key,
    pub levels: Levels,
    pub blend: Blend,
    pub opacity: f32,
    pub homography: [[f32; 3]; 3], // maps output uv -> source uv
}

impl LayerCfg {
    fn new(dst: [[f32; 2]; 4], src: [[f32; 2]; 4]) -> Self {
        Self {
            src,
            crop: [0.0, 0.0, 1.0, 1.0],
            key: Key::default(),
            levels: Levels::default(),
            blend: Blend::Normal,
            opacity: 1.0,
            homography: homography(dst, src),
        }
    }
}

/// 4-point DLT: H (h22 = 1) with q_i ~ H p_i, solved with Gaussian elimination on the 8x8 system.
/// Degenerate quads fall back to the identity (the spike scenes avoid them).
fn homography(p: [[f32; 2]; 4], q: [[f32; 2]; 4]) -> [[f32; 3]; 3] {
    let mut m = [[0.0f64; 9]; 8];
    for i in 0..4 {
        let (px, py) = (p[i][0] as f64, p[i][1] as f64);
        let (qx, qy) = (q[i][0] as f64, q[i][1] as f64);
        m[2 * i] = [px, py, 1.0, 0.0, 0.0, 0.0, -px * qx, -py * qx, qx];
        m[2 * i + 1] = [0.0, 0.0, 0.0, px, py, 1.0, -px * qy, -py * qy, qy];
    }
    // Gaussian elimination with partial pivoting.
    for col in 0..8 {
        let mut pivot = col;
        for row in col..8 {
            if m[row][col].abs() > m[pivot][col].abs() {
                pivot = row;
            }
        }
        if m[pivot][col].abs() < 1e-12 {
            return [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
        }
        m.swap(col, pivot);
        let d = m[col][col];
        for item in m[col].iter_mut().skip(col) {
            *item /= d;
        }
        for row in 0..8 {
            if row == col {
                continue;
            }
            let f = m[row][col];
            if f != 0.0 {
                for k in col..9 {
                    m[row][k] -= f * m[col][k];
                }
            }
        }
    }
    [
        [m[0][8] as f32, m[1][8] as f32, m[2][8] as f32],
        [m[3][8] as f32, m[4][8] as f32, m[5][8] as f32],
        [m[6][8] as f32, m[7][8] as f32, 1.0],
    ]
}

// ---------------------------------------------------------------------------
// GPU side (wgpu)
// ---------------------------------------------------------------------------

#[repr(C)]
#[derive(Clone, Copy, Debug, bytemuck::Pod, bytemuck::Zeroable)]
pub struct LayerUniforms {
    h0: [f32; 4],          // homography row 0 (x, y, 1 dot)
    h1: [f32; 4],          // row 1
    h2: [f32; 4],          // row 2
    crop: [f32; 4],        // left, top, right, bottom (source uv)
    key_color: [f32; 4],   // rgba 0..1
    key_params: [f32; 4],  // similarity, smoothness, spill, clip
    key_params2: [f32; 4], // gain, invert, key mode, blend mode
    levels: [f32; 4],      // brightness, contrast, saturation, gamma
    levels2: [f32; 4],     // in-min, in-max, out-min, out-max
    misc: [f32; 4],        // opacity, bgra flag, unused, unused
}

impl LayerCfg {
    fn uniforms(&self) -> LayerUniforms {
        let h = self.homography;
        LayerUniforms {
            h0: [h[0][0], h[0][1], h[0][2], 0.0],
            h1: [h[1][0], h[1][1], h[1][2], 0.0],
            h2: [h[2][0], h[2][1], h[2][2], 0.0],
            crop: self.crop,
            key_color: self.key.color,
            key_params: [
                self.key.similarity,
                self.key.smoothness,
                self.key.spill,
                self.key.clip,
            ],
            key_params2: [
                self.key.gain,
                if self.key.invert { 1.0 } else { 0.0 },
                self.key.mode as f32,
                self.blend.id(),
            ],
            levels: [
                self.levels.brightness,
                self.levels.contrast,
                self.levels.saturation,
                self.levels.gamma,
            ],
            levels2: [
                self.levels.in_min,
                self.levels.in_max,
                self.levels.out_min,
                self.levels.out_max,
            ],
            misc: [self.opacity, 0.0, 0.0, 0.0],
        }
    }
}

const WGSL: &str = r#"
struct Params {
    h0 : vec4<f32>,
    h1 : vec4<f32>,
    h2 : vec4<f32>,
    crop : vec4<f32>,
    key_color : vec4<f32>,
    key_params : vec4<f32>,
    key_params2 : vec4<f32>,
    levels : vec4<f32>,
    levels2 : vec4<f32>,
    misc : vec4<f32>,
}

@group(0) @binding(0) var src_tex : texture_2d<f32>;
@group(0) @binding(1) var src_samp : sampler;
@group(0) @binding(2) var dst_tex : texture_2d<f32>;
@group(0) @binding(3) var<uniform> p : Params;

struct VSOut {
    @builtin(position) pos : vec4<f32>,
    @location(0) uv : vec2<f32>,
}

@vertex
fn vs_main(@builtin(vertex_index) vi : u32) -> VSOut {
    let xy = vec2<f32>(f32((vi << 1u) & 2u), f32(vi & 2u));
    var out : VSOut;
    out.pos = vec4<f32>(xy * 2.0 - 1.0, 0.0, 1.0);
    out.uv = xy;
    return out;
}

fn luma(c : vec3<f32>) -> f32 {
    return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
}

fn rgb_to_yuv(c : vec3<f32>) -> vec3<f32> {
    let y = luma(c);
    return vec3<f32>(y, c.b - y, c.r - y);
}

@fragment
fn fs_main(in : VSOut) -> @location(0) vec4<f32> {
    let uv = in.uv;
    let dst = textureSample(dst_tex, src_samp, uv);

    // Homography: output uv -> source uv, with a perspective divide.
    let q = vec3<f32>(
        p.h0.x * uv.x + p.h0.y * uv.y + p.h0.z,
        p.h1.x * uv.x + p.h1.y * uv.y + p.h1.z,
        p.h2.x * uv.x + p.h2.y * uv.y + p.h2.z);
    if (q.z <= 1e-6) {
        return dst;
    }
    let suv = q.xy / q.z;

    // Crop (source space), then the source bounds: outside is transparent.
    if (suv.x < p.crop.x || suv.y < p.crop.y || suv.x > p.crop.z || suv.y > p.crop.w) {
        return dst;
    }
    if (suv.x < 0.0 || suv.y < 0.0 || suv.x > 1.0 || suv.y > 1.0) {
        return dst;
    }

    var c = textureSample(src_tex, src_samp, suv);
    if (p.misc.y > 0.5) {
        c = c.bgra;
    }

    // Key: 0 none, 1 luma, 2 chroma. matte 0 = keyed out.
    var matte = 1.0;
    let mode = p.key_params2.z;
    if (mode > 0.5) {
        var dist : f32;
        if (mode < 1.5) {
            dist = abs(luma(c.rgb) - luma(p.key_color.rgb));
        } else {
            let yc = rgb_to_yuv(c.rgb);
            let yk = rgb_to_yuv(p.key_color.rgb);
            dist = distance(yc.yz, yk.yz);
        }
        let sim = p.key_params.x;
        let smoothness = max(p.key_params.y, 1e-4);
        matte = clamp((dist - sim) / smoothness, 0.0, 1.0);
        matte = clamp((matte - p.key_params.w) * p.key_params2.x, 0.0, 1.0);
        if (p.key_params2.y > 0.5) {
            matte = 1.0 - matte;
        }
        // Spill suppression: desaturate towards luma where the matte is partial.
        let rgb = mix(c.rgb, vec3<f32>(luma(c.rgb)), vec3<f32>(p.key_params.z * (1.0 - matte)));
        c = vec4<f32>(rgb, c.a);
    }

    // Levels: in range, brightness/contrast around 0.5, saturation, gamma, out range.
    var rgb = clamp((c.rgb - vec3<f32>(p.levels2.x)) /
        vec3<f32>(max(p.levels2.y - p.levels2.x, 1e-4)), vec3<f32>(0.0), vec3<f32>(1.0));
    rgb = (rgb - vec3<f32>(0.5)) * vec3<f32>(p.levels.y) + vec3<f32>(0.5) + vec3<f32>(p.levels.x);
    let l = luma(rgb);
    rgb = mix(vec3<f32>(l), rgb, vec3<f32>(p.levels.z));
    rgb = pow(max(rgb, vec3<f32>(0.0)), vec3<f32>(1.0 / max(p.levels.w, 1e-3)));
    rgb = mix(vec3<f32>(p.levels2.z), vec3<f32>(p.levels2.w),
        clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)));

    let a = c.a * matte * p.misc.x;

    // Blend with the destination (read from the ping-pong texture), then composite.
    var blended : vec3<f32>;
    if (p.key_params2.w < 0.5) {
        blended = rgb;
    } else if (p.key_params2.w < 1.5) {
        blended = dst.rgb + rgb;
    } else if (p.key_params2.w < 2.5) {
        blended = dst.rgb * rgb;
    } else {
        blended = dst.rgb + rgb - dst.rgb * rgb;
    }
    let out_a = a + dst.a * (1.0 - a);
    return vec4<f32>(mix(dst.rgb, blended, vec3<f32>(a)), out_a);
}
"#;

/// The work done for one output frame, in microseconds (gpu_us from timestamp queries, when the
/// backend supports them).
#[derive(Clone, Copy, Debug, Default)]
pub struct FrameTimes {
    pub upload_us: u64,
    pub encode_us: u64,
    pub submit_us: u64,
    pub wait_us: u64,
    pub copy_us: u64,
    pub gpu_us: Option<u64>,
}

pub struct AdapterReport {
    pub backend: String,
    pub name: String,
    pub device_type: String,
    pub driver: String,
    pub software: bool,
}

struct TimestampSupport {
    query_set: wgpu::QuerySet,
    resolve: wgpu::Buffer,
    read: wgpu::Buffer,
    period: f32,
    /// 1 = encoder-level write_timestamp, 2 = pass-level timestamp_writes.
    mode: u8,
}

struct PadGpu {
    texture: wgpu::Texture,
    uniform: wgpu::Buffer,
    bind_groups: [wgpu::BindGroup; 2],
    size: (u32, u32),
}

pub struct GpuState {
    device: wgpu::Device,
    queue: wgpu::Queue,
    pub adapter: AdapterReport,
    pub gpu_timestamps: bool,
    pub init_ms: u64,
    sampler: wgpu::Sampler,
    bgl: wgpu::BindGroupLayout,
    pipeline: wgpu::RenderPipeline,
    size: (u32, u32),
    targets: [wgpu::Texture; 2],
    target_views: [wgpu::TextureView; 2],
    readback: wgpu::Buffer,
    padded_stride: u32,
    timestamps: Option<TimestampSupport>,
    pads: HashMap<String, PadGpu>,
}

/// One layer's input frame, borrowed from the aggregator's prepared frames.
pub struct LayerJob<'a> {
    pub key: String,
    pub order: usize,
    pub data: &'a [u8],
    pub stride: u32,
    pub width: u32,
    pub height: u32,
    pub bgra: bool,
    pub params: LayerUniforms,
}

impl GpuState {
    fn new(adapter_sel: &str, width: u32, height: u32) -> Result<Self, String> {
        let t0 = Instant::now();
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle());
        let adapter = pollster::block_on(async {
            match adapter_sel {
                "software" => instance
                    .request_adapter(&wgpu::RequestAdapterOptions {
                        power_preference: wgpu::PowerPreference::LowPower,
                        force_fallback_adapter: true,
                        compatible_surface: None,
                        apply_limit_buckets: false,
                    })
                    .await
                    .ok(),
                "auto" | "" => instance
                    .request_adapter(&wgpu::RequestAdapterOptions {
                        power_preference: wgpu::PowerPreference::HighPerformance,
                        force_fallback_adapter: false,
                        compatible_surface: None,
                        apply_limit_buckets: false,
                    })
                    .await
                    .ok(),
                name => {
                    for a in instance.enumerate_adapters(wgpu::Backends::all()).await {
                        if a.get_info().name == name {
                            return Some(a);
                        }
                    }
                    None
                }
            }
        })
        .ok_or_else(|| format!("wgpu: no adapter for selection {adapter_sel:?}"))?;

        let info = adapter.get_info();
        let report = AdapterReport {
            backend: format!("{:?}", info.backend),
            name: info.name.clone(),
            device_type: format!("{:?}", info.device_type),
            driver: info.driver.clone(),
            software: matches!(info.device_type, wgpu::DeviceType::Cpu),
        };
        let feats = adapter.features();
        let ts_encoder = feats.contains(wgpu::Features::TIMESTAMP_QUERY)
            && feats.contains(wgpu::Features::TIMESTAMP_QUERY_INSIDE_ENCODERS);
        // Pass-level timestamp_writes need only TIMESTAMP_QUERY (WebGPU semantics); Metal reports
        // exactly that and neither INSIDE_* variant.
        let ts_pass = !ts_encoder && feats.contains(wgpu::Features::TIMESTAMP_QUERY);
        let want_ts = ts_encoder || ts_pass;
        let (device, queue) = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("s1-layermixer"),
            required_features: if ts_encoder {
                wgpu::Features::TIMESTAMP_QUERY | wgpu::Features::TIMESTAMP_QUERY_INSIDE_ENCODERS
            } else if ts_pass {
                wgpu::Features::TIMESTAMP_QUERY
            } else {
                wgpu::Features::empty()
            },
            required_limits: wgpu::Limits::default(),
            experimental_features: wgpu::ExperimentalFeatures::default(),
            memory_hints: wgpu::MemoryHints::default(),
            trace: wgpu::Trace::default(),
        }))
        .map_err(|e| format!("wgpu: request_device failed: {e}"))?;

        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("s1-layermixer"),
            source: wgpu::ShaderSource::Wgsl(WGSL.into()),
        });
        let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: None,
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 3,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
            ],
        });
        let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: None,
            bind_group_layouts: &[Some(&bgl)],
            immediate_size: 0,
        });
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("s1-layermixer"),
            layout: Some(&layout),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs_main"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                buffers: &[],
            },
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fs_main"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format: wgpu::TextureFormat::Rgba8Unorm,
                    blend: None,
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            multiview_mask: None,
            cache: None,
        });
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: None,
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            ..Default::default()
        });

        let make_target = |device: &wgpu::Device, label: &str| {
            let texture = device.create_texture(&wgpu::TextureDescriptor {
                label: Some(label),
                size: wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: wgpu::TextureFormat::Rgba8Unorm,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                    | wgpu::TextureUsages::TEXTURE_BINDING
                    | wgpu::TextureUsages::COPY_SRC,
                view_formats: &[],
            });
            let view = texture.create_view(&Default::default());
            (texture, view)
        };
        let (t0tex, t0view) = make_target(&device, "s1-ping");
        let (t1tex, t1view) = make_target(&device, "s1-pong");

        // copy_texture_to_buffer needs a 256-byte aligned row stride.
        let padded_stride = (width * 4).div_ceil(256) * 256;
        let readback = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("s1-readback"),
            size: u64::from(padded_stride) * u64::from(height),
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });

        let timestamps = want_ts.then(|| TimestampSupport {
            query_set: device.create_query_set(&wgpu::QuerySetDescriptor {
                label: Some("s1-timestamps"),
                ty: wgpu::QueryType::Timestamp,
                count: 2,
            }),
            resolve: device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("s1-ts-resolve"),
                size: 16,
                usage: wgpu::BufferUsages::QUERY_RESOLVE | wgpu::BufferUsages::COPY_SRC,
                mapped_at_creation: false,
            }),
            read: device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("s1-ts-read"),
                size: 16,
                usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
                mapped_at_creation: false,
            }),
            period: queue.get_timestamp_period(),
            mode: if ts_encoder { 1 } else { 2 },
        });

        Ok(Self {
            init_ms: t0.elapsed().as_millis() as u64,
            device,
            queue,
            adapter: report,
            gpu_timestamps: want_ts,
            sampler,
            bgl,
            pipeline,
            size: (width, height),
            targets: [t0tex, t1tex],
            target_views: [t0view, t1view],
            readback,
            padded_stride,
            timestamps,
            pads: HashMap::new(),
        })
    }

    fn ensure_pad(&mut self, job: &LayerJob<'_>) {
        let size = (job.width, job.height);
        match self.pads.get(&job.key) {
            Some(pad) if pad.size == size => {}
            _ => {
                self.pads.insert(job.key.clone(), self.make_pad(size));
            }
        }
    }

    fn make_pad(&self, size: (u32, u32)) -> PadGpu {
        let (w, h) = size;
        let texture = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("s1-src"),
            size: wgpu::Extent3d {
                width: w,
                height: h,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let view = texture.create_view(&Default::default());
        let uniform = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("s1-params"),
            size: std::mem::size_of::<LayerUniforms>() as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let make_bg = |dst: &wgpu::TextureView| {
            self.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: None,
                layout: &self.bgl,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::Sampler(&self.sampler),
                    },
                    wgpu::BindGroupEntry {
                        binding: 2,
                        resource: wgpu::BindingResource::TextureView(dst),
                    },
                    wgpu::BindGroupEntry {
                        binding: 3,
                        resource: uniform.as_entire_binding(),
                    },
                ],
            })
        };
        let bind_groups = [
            make_bg(&self.target_views[0]),
            make_bg(&self.target_views[1]),
        ];
        PadGpu {
            texture,
            uniform,
            bind_groups,
            size,
        }
    }

    /// Render one mixed frame and read it back into `out` (system memory, `out_stride` per row).
    fn render(
        &mut self,
        jobs: &[LayerJob<'_>],
        bg: [f32; 4],
        out: &mut [u8],
        out_stride: usize,
    ) -> FrameTimes {
        let mut times = FrameTimes::default();

        // Upload: source textures and per-layer uniforms.
        let t = Instant::now();
        for job in jobs {
            self.ensure_pad(job);
        }
        for job in jobs {
            let pad = &self.pads[&job.key];
            self.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &pad.texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                job.data,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(job.stride),
                    rows_per_image: Some(job.height),
                },
                wgpu::Extent3d {
                    width: job.width,
                    height: job.height,
                    depth_or_array_layers: 1,
                },
            );
            self.queue
                .write_buffer(&pad.uniform, 0, bytemuck::bytes_of(&job.params));
        }
        times.upload_us = t.elapsed().as_micros() as u64;

        // Encode: clear the first target, then one pass per layer, ping-ponging targets.
        let t = Instant::now();
        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("s1-frame"),
            });
        if let Some(ts) = &self.timestamps
            && ts.mode == 1
        {
            encoder.write_timestamp(&ts.query_set, 0);
        }
        {
            let _pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("s1-clear"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &self.target_views[0],
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color {
                            r: f64::from(bg[0]),
                            g: f64::from(bg[1]),
                            b: f64::from(bg[2]),
                            a: f64::from(bg[3]),
                        }),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: match &self.timestamps {
                    Some(ts) if ts.mode == 2 => Some(wgpu::RenderPassTimestampWrites {
                        query_set: &ts.query_set,
                        beginning_of_pass_write_index: Some(0),
                        end_of_pass_write_index: None,
                    }),
                    _ => None,
                },
                occlusion_query_set: None,
                multiview_mask: None,
            });
        }
        for (i, job) in jobs.iter().enumerate() {
            let pad = &self.pads[&job.key];
            let dst = i % 2;
            let target = (i + 1) % 2;
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("s1-layer"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &self.target_views[target],
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        // SAFETY: the fragment shader covers the whole viewport (a fullscreen
                        // triangle) and writes every pixel of the target before it is stored.
                        load: wgpu::LoadOp::DontCare(unsafe { wgpu::LoadOpDontCare::enabled() }),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                // On this Metal device only "stage boundary" samples work: begin-of-pass writes
                // land, end-of-pass writes stay 0. So bracket the layer passes between the begin
                // sample of the clear pass (query 0) and the begin sample of a dummy pass (query 1)
                // after the readback copy.
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            pass.set_pipeline(&self.pipeline);
            pass.set_bind_group(0, &pad.bind_groups[dst], &[]);
            pass.draw(0..3, 0..1);
        }
        // Read back the final target (the last one written) to system memory.
        let final_idx = jobs.len() % 2;
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: &self.targets[final_idx],
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &self.readback,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(self.padded_stride),
                    rows_per_image: Some(self.size.1),
                },
            },
            wgpu::Extent3d {
                width: self.size.0,
                height: self.size.1,
                depth_or_array_layers: 1,
            },
        );
        if let Some(ts) = &self.timestamps {
            if ts.mode == 1 {
                encoder.write_timestamp(&ts.query_set, 1);
            } else {
                // Second bracket sample: begin of a dummy pass (see the note above). Nothing is
                // loaded, drawn or stored; the pass exists only to take the sample after the
                // readback copy has been recorded.
                let _pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("s1-ts-end"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: &self.target_views[final_idx],
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::DontCare(unsafe {
                                wgpu::LoadOpDontCare::enabled()
                            }),
                            store: wgpu::StoreOp::Discard,
                        },
                    })],
                    depth_stencil_attachment: None,
                    timestamp_writes: Some(wgpu::RenderPassTimestampWrites {
                        query_set: &ts.query_set,
                        beginning_of_pass_write_index: Some(1),
                        end_of_pass_write_index: None,
                    }),
                    occlusion_query_set: None,
                    multiview_mask: None,
                });
            }
            encoder.resolve_query_set(&ts.query_set, 0..2, &ts.resolve, 0);
            encoder.copy_buffer_to_buffer(&ts.resolve, 0, &ts.read, 0, 16);
        }
        times.encode_us = t.elapsed().as_micros() as u64;

        let t = Instant::now();
        self.queue.submit([encoder.finish()]);
        times.submit_us = t.elapsed().as_micros() as u64;

        // Wait for the GPU and map the readback (queue depth 1: this bounds the frame's GPU time).
        let t = Instant::now();
        map_wait(
            &self.device,
            &self.readback,
            0..u64::from(self.padded_stride) * u64::from(self.size.1),
        );
        times.wait_us = t.elapsed().as_micros() as u64;

        let t = Instant::now();
        {
            let view = self
                .readback
                .get_mapped_range(0..u64::from(self.padded_stride) * u64::from(self.size.1))
                .expect("readback mapped");
            let w = self.size.0 as usize * 4;
            for y in 0..self.size.1 as usize {
                let src =
                    &view[y * self.padded_stride as usize..y * self.padded_stride as usize + w];
                out[y * out_stride..y * out_stride + w].copy_from_slice(src);
            }
        }
        self.readback.unmap();
        if let Some(ts) = &self.timestamps {
            map_wait(&self.device, &ts.read, 0..16);
            {
                let view = ts.read.get_mapped_range(0..16).expect("ts mapped");
                let v: [u64; 2] = [
                    u64::from_le_bytes(view[0..8].try_into().unwrap()),
                    u64::from_le_bytes(view[8..16].try_into().unwrap()),
                ];
                if std::env::var_os("S1_DEBUG_TS").is_some() {
                    eprintln!("s1 ts: begin={} end={} period={}", v[0], v[1], ts.period);
                }
                times.gpu_us =
                    Some(((v[1].wrapping_sub(v[0])) as f64 * f64::from(ts.period) / 1000.0) as u64);
            }
            ts.read.unmap();
        }
        times.copy_us = t.elapsed().as_micros() as u64;
        times
    }
}

fn map_wait(device: &wgpu::Device, buffer: &wgpu::Buffer, range: std::ops::Range<u64>) {
    let (tx, rx) = mpsc::channel();
    buffer.map_async(wgpu::MapMode::Read, range, move |r| {
        let _ = tx.send(r);
    });
    let _ = device.poll(wgpu::PollType::wait_indefinitely());
    rx.recv().expect("map callback").expect("map failed");
}

// ---------------------------------------------------------------------------
// The GStreamer element
// ---------------------------------------------------------------------------

mod imp {
    use super::*;

    #[derive(Default)]
    pub struct S1Mixer {
        pub adapter: Mutex<String>,
        pub background: Mutex<u32>,
        pub scene: Mutex<Vec<LayerCfg>>,
        pub stats: Mutex<Vec<FrameTimes>>,
        pub gpu: Mutex<Option<GpuState>>,
    }

    #[glib::object_subclass]
    impl ObjectSubclass for S1Mixer {
        const NAME: &'static str = "S1LayerMixer";
        type Type = super::S1Mixer;
        type ParentType = gst_video::VideoAggregator;
    }

    impl ObjectImpl for S1Mixer {
        fn properties() -> &'static [glib::ParamSpec] {
            static PROPERTIES: OnceLock<Vec<glib::ParamSpec>> = OnceLock::new();
            PROPERTIES.get_or_init(|| {
                vec![
                    glib::ParamSpecString::builder("adapter")
                        .nick("adapter")
                        .blurb("GPU adapter: auto, software, or a wgpu adapter name")
                        .default_value("auto")
                        .build(),
                    glib::ParamSpecUInt::builder("background")
                        .nick("background")
                        .blurb("Output background color, 0xRRGGBBAA")
                        .default_value(0x0000_00ff)
                        .build(),
                ]
            })
        }

        fn set_property(&self, _id: usize, value: &glib::Value, pspec: &glib::ParamSpec) {
            match pspec.name() {
                "adapter" => {
                    *self.adapter.lock().unwrap() = value.get::<String>().unwrap_or_default();
                }
                "background" => {
                    *self.background.lock().unwrap() = value.get::<u32>().unwrap();
                }
                _ => unimplemented!(),
            }
        }

        fn property(&self, _id: usize, pspec: &glib::ParamSpec) -> glib::Value {
            match pspec.name() {
                "adapter" => self.adapter.lock().unwrap().to_value(),
                "background" => self.background.lock().unwrap().to_value(),
                _ => unimplemented!(),
            }
        }
    }

    impl GstObjectImpl for S1Mixer {}

    impl ElementImpl for S1Mixer {
        fn metadata() -> Option<&'static gst::subclass::ElementMetadata> {
            static METADATA: OnceLock<gst::subclass::ElementMetadata> = OnceLock::new();
            Some(METADATA.get_or_init(|| {
                gst::subclass::ElementMetadata::new(
                    "S1 layermixer (spike)",
                    "Video/Aggregator/Mixer",
                    "PLAYOUT S1 spike: wgpu layer mixer on VideoAggregator",
                    "PLAYOUT spike",
                )
            }))
        }

        fn pad_templates() -> &'static [gst::PadTemplate] {
            static TEMPLATES: OnceLock<Vec<gst::PadTemplate>> = OnceLock::new();
            TEMPLATES.get_or_init(|| {
                let sink_caps = gst::Caps::builder("video/x-raw")
                    .field("format", gst::List::new(["RGBA", "BGRA"]))
                    .field("width", gst::IntRange::<i32>::new(1, 16384))
                    .field("height", gst::IntRange::<i32>::new(1, 16384))
                    .field("framerate", framerate_range())
                    .build();
                let src_caps = gst::Caps::builder("video/x-raw")
                    .field("format", "RGBA")
                    .field("width", gst::IntRange::<i32>::new(1, 16384))
                    .field("height", gst::IntRange::<i32>::new(1, 16384))
                    .field("framerate", framerate_range())
                    .build();
                vec![
                    gst::PadTemplate::with_gtype(
                        "sink_%u",
                        gst::PadDirection::Sink,
                        gst::PadPresence::Request,
                        &sink_caps,
                        gst_video::VideoAggregatorPad::static_type(),
                    )
                    .unwrap(),
                    gst::PadTemplate::new(
                        "src",
                        gst::PadDirection::Src,
                        gst::PadPresence::Always,
                        &src_caps,
                    )
                    .unwrap(),
                ]
            })
        }
    }

    impl AggregatorImpl for S1Mixer {}

    impl VideoAggregatorImpl for S1Mixer {
        fn update_caps(&self, caps: &gst::Caps) -> Result<gst::Caps, gst::LoggableError> {
            // Force RGBA out; the size and rate come from downstream (the pipeline capsfilter).
            let wanted = gst::Caps::builder("video/x-raw")
                .field("format", "RGBA")
                .field("width", gst::IntRange::<i32>::new(1, 16384))
                .field("height", gst::IntRange::<i32>::new(1, 16384))
                .field("framerate", framerate_range())
                .build();
            let out = caps.intersect(&wanted);
            if out.is_empty() {
                return Err(gst::loggable_error!(
                    gst::CAT_DEFAULT,
                    "no RGBA output format downstream"
                ));
            }
            let mut out = out;
            out.fixate();
            Ok(out)
        }

        fn aggregate_frames(
            &self,
            token: &gst_video::subclass::AggregateFramesToken,
            outbuf: &mut gst::BufferRef,
        ) -> Result<gst::FlowSuccess, gst::FlowError> {
            let obj = self.obj();

            // Collect the frames the pads prepared (borrowed for the token's lifetime).
            let mut pinned = Vec::new();
            for pad in obj.sink_pads() {
                let Some(vpad) = pad.downcast_ref::<gst_video::VideoAggregatorPad>() else {
                    continue;
                };
                if !vpad.has_current_buffer(token) {
                    continue;
                }
                let Some(frame) = vpad.prepared_frame(token) else {
                    continue;
                };
                let Some(info) = vpad.video_info() else {
                    continue;
                };
                let order = pad_order(vpad.name().as_str());
                let cfg = {
                    let scene = self.scene.lock().unwrap();
                    match scene.get(order) {
                        Some(cfg) => cfg.clone(),
                        None => continue,
                    }
                };
                pinned.push((frame, vpad.name().to_string(), order, info, cfg));
            }
            pinned.sort_by_key(|(_, _, order, _, _)| *order);

            let mut jobs = Vec::new();
            for (frame, key, order, info, cfg) in &pinned {
                let Ok(data) = frame.plane_data(0) else {
                    continue;
                };
                jobs.push(LayerJob {
                    key: key.clone(),
                    order: *order,
                    data,
                    stride: frame.plane_stride()[0] as u32,
                    width: info.width(),
                    height: info.height(),
                    bgra: info.format() == gst_video::VideoFormat::Bgra,
                    params: {
                        let mut u = cfg.uniforms();
                        u.misc[1] = if info.format() == gst_video::VideoFormat::Bgra {
                            1.0
                        } else {
                            0.0
                        };
                        u
                    },
                });
            }

            let out_info = obj.video_info().ok_or(gst::FlowError::Error)?;
            let (w, h) = (out_info.width(), out_info.height());
            let bg = {
                let v = *self.background.lock().unwrap();
                [
                    f32::from((v >> 24) as u8) / 255.0,
                    f32::from((v >> 16) as u8) / 255.0,
                    f32::from((v >> 8) as u8) / 255.0,
                    f32::from(v as u8) / 255.0,
                ]
            };

            let mut gpu_guard = self.gpu.lock().unwrap();
            let mut initialized_now = false;
            if gpu_guard.is_none() {
                let sel = self.adapter.lock().unwrap().clone();
                match GpuState::new(&sel, w, h) {
                    Ok(state) => {
                        eprintln!(
                            "s1: wgpu adapter {:?} ({:?}, driver {:?}) software={} timestamps={} init={} ms",
                            state.adapter.name,
                            state.adapter.backend,
                            state.adapter.driver,
                            state.adapter.software,
                            state.gpu_timestamps,
                            state.init_ms
                        );
                        *gpu_guard = Some(state);
                        initialized_now = true;
                    }
                    Err(msg) => {
                        eprintln!("s1: wgpu init failed: {msg}");
                        gst::element_error!(
                            obj,
                            gst::ResourceError::Failed,
                            ["failed to create wgpu state: {msg}"]
                        );
                        return Err(gst::FlowError::Error);
                    }
                }
            }
            let gpu = gpu_guard.as_mut().unwrap();

            let mut out_frame =
                gst_video::VideoFrameRef::from_buffer_ref_writable(outbuf, &out_info)
                    .map_err(|_| gst::FlowError::Error)?;
            let out_stride = out_frame.plane_stride()[0] as usize;
            let out_plane = out_frame
                .plane_data_mut(0)
                .map_err(|_| gst::FlowError::Error)?;
            let times = gpu.render(&jobs, bg, out_plane, out_stride);
            drop(out_frame);

            // The first frame includes device/pipeline creation; keep it out of the per-frame stats.
            if !initialized_now {
                let mut stats = self.stats.lock().unwrap();
                if stats.len() < 200_000 {
                    stats.push(times);
                }
            }
            Ok(gst::FlowSuccess::Ok)
        }
    }

    fn framerate_range() -> gst::FractionRange {
        gst::FractionRange::new(gst::Fraction::new(0, 1), gst::Fraction::new(240, 1))
    }

    fn pad_order(name: &str) -> usize {
        name.rsplit('_')
            .next()
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(0)
    }
}

glib::wrapper! {
    pub struct S1Mixer(ObjectSubclass<imp::S1Mixer>)
        @extends gst_video::VideoAggregator, gst_video::gst_base::Aggregator, gst::Element, gst::Object;
}

impl S1Mixer {
    fn set_scene(&self, scene: Vec<LayerCfg>) {
        *self.imp().scene.lock().unwrap() = scene;
    }

    fn take_stats(&self) -> Vec<FrameTimes> {
        std::mem::take(&mut *self.imp().stats.lock().unwrap())
    }
}

// ---------------------------------------------------------------------------
// Scenes
// ---------------------------------------------------------------------------

/// Output-normalized rectangle corners (y down), rotated about its centre.
fn rect(cx: f32, cy: f32, w: f32, h: f32, rot_deg: f32) -> [[f32; 2]; 4] {
    let r = rot_deg.to_radians();
    let (s, c) = (r.sin(), r.cos());
    let corners = [
        [-w / 2.0, -h / 2.0],
        [w / 2.0, -h / 2.0],
        [w / 2.0, h / 2.0],
        [-w / 2.0, h / 2.0],
    ];
    let mut out = [[0.0f32; 2]; 4];
    for (i, [x, y]) in corners.into_iter().enumerate() {
        // Rotation in output-normalized space is defined on pixel aspect; 1080p is 16:9, so scale
        // y by 16/9 for the rotation and unscale after (keeps angles looking right).
        let (x2, y2) = (x, y * 16.0 / 9.0);
        out[i] = [cx + x2 * c - y2 * s, cy + (x2 * s + y2 * c) * 9.0 / 16.0];
    }
    out
}

const UNIT: [[f32; 2]; 4] = [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]];

/// The 8-layer feature scene: every layer exercises the homography (translation, scale, rotation or
/// a perspective corner pin), with crop, keys, levels and the destination-reading blends spread
/// over the stack. `n` layers take the first `n` entries (z order = index).
fn scene(n: usize) -> Vec<LayerCfg> {
    let mut layers = vec![
        // 0: full frame base, normal.
        LayerCfg::new(UNIT, UNIT),
        // 1: rotated box with a crop, normal.
        {
            let mut l = LayerCfg::new(rect(0.35, 0.4, 0.55, 0.55, 12.0), UNIT);
            l.crop = [0.1, 0.1, 0.9, 0.9];
            l
        },
        // 2: rotated box, levels, multiply (reads the destination).
        {
            let mut l = LayerCfg::new(rect(0.6, 0.55, 0.5, 0.6, -20.0), UNIT);
            l.blend = Blend::Multiply;
            l.levels.contrast = 1.3;
            l.levels.saturation = 1.4;
            l.levels.gamma = 1.1;
            l
        },
        // 3: chroma-keyed green source, screen (reads the destination).
        {
            let mut l = LayerCfg::new(rect(0.25, 0.65, 0.45, 0.45, 0.0), UNIT);
            l.key = Key {
                mode: 2,
                color: [0.0, 1.0, 0.0, 1.0],
                similarity: 0.06,
                smoothness: 0.08,
                spill: 0.6,
                clip: 0.0,
                gain: 1.0,
                invert: false,
            };
            l.blend = Blend::Screen;
            l
        },
        // 4: add blend with partial opacity.
        {
            let mut l = LayerCfg::new(rect(0.5, 0.45, 0.45, 0.5, 8.0), UNIT);
            l.blend = Blend::Add;
            l.opacity = 0.75;
            l
        },
        // 5: perspective corner pin (non-affine homography), luma key, crop.
        {
            let dst = [[0.42, 0.18], [0.92, 0.10], [0.86, 0.72], [0.36, 0.62]];
            let mut l = LayerCfg::new(dst, UNIT);
            l.key = Key {
                mode: 1,
                color: [1.0, 1.0, 1.0, 1.0],
                similarity: 0.9,
                smoothness: 0.1,
                ..Key::default()
            };
            l.crop = [0.05, 0.05, 0.95, 0.95];
            l.blend = Blend::Normal;
            l
        },
        // 6: 45 deg rotation, levels, multiply.
        {
            let mut l = LayerCfg::new(rect(0.5, 0.5, 0.4, 0.4, 45.0), UNIT);
            l.blend = Blend::Multiply;
            l.levels.brightness = 0.08;
            l.levels.in_min = 0.1;
            l.levels.out_min = 0.05;
            l.levels.out_max = 0.95;
            l
        },
        // 7: full frame screen at half opacity (worst case for the destination read).
        {
            let mut l = LayerCfg::new(UNIT, UNIT);
            l.blend = Blend::Screen;
            l.opacity = 0.5;
            l
        },
    ];
    layers.truncate(n);
    layers
}

const PATTERNS: [&str; 8] = [
    "smpte",
    "ball",
    "green",
    "smpte75",
    "checkers-8",
    "gradient",
    "pinwheel",
    "colors",
];

// ---------------------------------------------------------------------------
// Pipeline plumbing
// ---------------------------------------------------------------------------

fn make_caps(fps: u32) -> gst::Caps {
    gst::Caps::builder("video/x-raw")
        .field("format", "RGBA")
        .field("width", 1920i32)
        .field("height", 1080i32)
        .field("framerate", gst::Fraction::new(fps as i32, 1))
        .build()
}

fn new_src(pattern: &str, live: bool, num_buffers: Option<u32>) -> anyhow::Result<gst::Element> {
    let mut b = gst::ElementFactory::make("videotestsrc")
        .property("is-live", live)
        .property_from_str("pattern", pattern);
    if let Some(n) = num_buffers {
        b = b.property("num-buffers", n as i32);
    }
    Ok(b.build()?)
}

fn build_mixer_pipeline(
    mixer: &S1Mixer,
    n: usize,
    fps: u32,
    live: bool,
    num_buffers: Option<u32>,
) -> anyhow::Result<(gst::Pipeline, gst_app::AppSink)> {
    let pipeline = gst::Pipeline::default();
    pipeline.add(mixer.upcast_ref::<gst::Element>())?;
    let caps = make_caps(fps);
    for i in 0..n {
        let src = new_src(PATTERNS[i % PATTERNS.len()], live, num_buffers)?;
        let filter = gst::ElementFactory::make("capsfilter")
            .property("caps", &caps)
            .build()?;
        pipeline.add_many([&src, &filter])?;
        src.link(&filter)?;
        let sink_pad = mixer
            .request_pad_simple("sink_%u")
            .expect("request pad sink_%u");
        filter
            .static_pad("src")
            .unwrap()
            .link(&sink_pad)
            .map_err(|e| anyhow::anyhow!("link to mixer pad failed: {e}"))?;
    }
    let (pipeline, appsink) = add_sink(&pipeline, mixer.upcast_ref(), fps)?;
    Ok((pipeline, appsink))
}

fn add_sink(
    pipeline: &gst::Pipeline,
    src: &gst::Element,
    fps: u32,
) -> anyhow::Result<(gst::Pipeline, gst_app::AppSink)> {
    // The spec: the src pad outputs at the size and rate set by a downstream capsfilter.
    let filter = gst::ElementFactory::make("capsfilter")
        .property("caps", make_caps(fps))
        .build()?;
    let appsink_el = gst::ElementFactory::make("appsink")
        .property("sync", false)
        .property("max-buffers", 2u32)
        .property("drop", false)
        .build()?;
    pipeline.add_many([&filter, &appsink_el])?;
    src.link(&filter)?;
    filter.link(&appsink_el)?;
    let appsink = appsink_el.dynamic_cast::<gst_app::AppSink>().unwrap();
    Ok((pipeline.clone(), appsink))
}

fn build_baseline_pipeline(fps: u32) -> anyhow::Result<(gst::Pipeline, gst_app::AppSink)> {
    let pipeline = gst::Pipeline::default();
    let src = new_src("smpte", true, None)?;
    pipeline.add(&src)?;
    add_sink(&pipeline, &src, fps)
}

struct PullResult {
    frames: u64,
    wall: Duration,
    latencies_ms: Vec<f64>, // arrival running time - buffer PTS
    max_gap_frames: f64,
}

/// Print any error/warning the pipeline posted, so failures are on the record.
fn drain_bus_messages(pipeline: &gst::Pipeline) {
    if let Some(bus) = pipeline.bus() {
        while let Some(msg) = bus.timed_pop_filtered(
            gst::ClockTime::ZERO,
            &[gst::MessageType::Error, gst::MessageType::Warning],
        ) {
            match msg.view() {
                gst::MessageView::Error(e) => eprintln!(
                    "bus error: {} ({})",
                    e.error(),
                    e.debug().unwrap_or_default()
                ),
                gst::MessageView::Warning(w) => eprintln!(
                    "bus warning: {} ({})",
                    w.error(),
                    w.debug().unwrap_or_default()
                ),
                _ => {}
            }
        }
    }
}

fn pull_loop(
    pipeline: &gst::Pipeline,
    appsink: &gst_app::AppSink,
    fps: u32,
    seconds: u64,
) -> PullResult {
    let frame_ns = 1_000_000_000i128 / i128::from(fps);
    let t0 = Instant::now();
    let mut frames = 0u64;
    let mut latencies_ms = Vec::new();
    let mut last_pts: Option<u64> = None;
    let mut max_gap_ns: i128 = 0;
    while t0.elapsed() < Duration::from_secs(seconds) {
        let Some(sample) = appsink.try_pull_sample(gst::ClockTime::from_mseconds(1000)) else {
            break;
        };
        let buf = sample.buffer().unwrap();
        if let Some(pts) = buf.pts() {
            if let Some(now) = pipeline.current_running_time() {
                let lat = i128::from(now.nseconds()) - i128::from(pts.nseconds());
                latencies_ms.push(lat as f64 / 1.0e6);
            }
            if let Some(prev) = last_pts {
                max_gap_ns = max_gap_ns.max(i128::from(pts.nseconds()) - i128::from(prev));
            }
            last_pts = Some(pts.nseconds());
        }
        frames += 1;
    }
    PullResult {
        frames,
        wall: t0.elapsed(),
        latencies_ms,
        max_gap_frames: max_gap_ns as f64 / frame_ns as f64,
    }
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

fn pct(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((sorted.len() as f64 - 1.0) * p).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

fn stat_line(name: &str, mut v: Vec<f64>) {
    if v.is_empty() {
        println!("  {name:<28} (no samples)");
        return;
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let mean = v.iter().sum::<f64>() / v.len() as f64;
    println!(
        "  {name:<28} mean {:>8.3}  p50 {:>8.3}  p95 {:>8.3}  max {:>8.3}  (ms, {} frames)",
        mean,
        pct(&v, 0.5),
        pct(&v, 0.95),
        v[v.len() - 1],
        v.len()
    );
}

fn print_adapters(instance: &wgpu::Instance) {
    let adapters = pollster::block_on(instance.enumerate_adapters(wgpu::Backends::all()));
    println!("wgpu adapters ({} found):", adapters.len());
    for a in &adapters {
        let i = a.get_info();
        println!(
            "  - name={:?} backend={:?} device_type={:?} driver={:?} software={} features={:?}",
            i.name,
            i.backend,
            i.device_type,
            i.driver,
            matches!(i.device_type, wgpu::DeviceType::Cpu),
            a.features()
        );
    }
    let fallback = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
        power_preference: wgpu::PowerPreference::LowPower,
        force_fallback_adapter: true,
        compatible_surface: None,
        apply_limit_buckets: false,
    }));
    match fallback {
        Ok(a) => {
            let i = a.get_info();
            println!(
                "force_fallback_adapter: {:?} backend={:?} device_type={:?} driver={:?}",
                i.name, i.backend, i.device_type, i.driver
            );
        }
        Err(e) => println!("force_fallback_adapter: none ({e})"),
    }
}

// ---------------------------------------------------------------------------
// Modes
// ---------------------------------------------------------------------------

struct Args {
    mode: String,
    layers: usize,
    fps: u32,
    seconds: u64,
    adapter: String,
    dump: Option<String>,
    files: Vec<String>,
}

impl Args {
    fn parse() -> Self {
        let mut args = Args {
            mode: "bench".into(),
            layers: 8,
            fps: 50,
            seconds: 30,
            adapter: "auto".into(),
            dump: None,
            files: Vec::new(),
        };
        let mut it = std::env::args().skip(1);
        while let Some(a) = it.next() {
            match a.as_str() {
                "--layers" => args.layers = it.next().unwrap().parse().unwrap(),
                "--fps" => args.fps = it.next().unwrap().parse().unwrap(),
                "--seconds" => args.seconds = it.next().unwrap().parse().unwrap(),
                "--adapter" => args.adapter = it.next().unwrap(),
                "--dump" => args.dump = it.next(),
                _ => {
                    if a.starts_with("--") {
                        eprintln!("unknown flag {a}");
                        std::process::exit(2);
                    }
                    if args.mode == "bench"
                        && !["baseline", "frame", "diff", "adapters"].contains(&args.mode.as_str())
                    {
                        // first positional is the mode unless it is a file for diff
                        if ["baseline", "frame", "diff", "adapters"].contains(&a.as_str()) {
                            args.mode = a;
                        } else {
                            args.files.push(a);
                        }
                    } else {
                        args.files.push(a);
                    }
                }
            }
        }
        args
    }
}

fn run_bench(args: &Args) -> anyhow::Result<()> {
    println!("=== S1 layermixer bench ===");
    println!(
        "host: arch={} os={} gstreamer={}",
        std::env::consts::ARCH,
        std::env::consts::OS,
        gst::version_string()
    );
    let instance = wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle());
    print_adapters(&instance);
    println!(
        "run: layers={} fps={} output=1920x1080 RGBA seconds={} adapter={:?}",
        args.layers, args.fps, args.seconds, args.adapter
    );

    // Baseline: source -> appsink, the reference delivery latency.
    let (pipeline, appsink) = build_baseline_pipeline(args.fps)?;
    pipeline.set_state(gst::State::Playing)?;
    let base = pull_loop(&pipeline, &appsink, args.fps, 5.min(args.seconds));
    drain_bus_messages(&pipeline);
    pipeline.set_state(gst::State::Null)?;
    stat_line("baseline latency", base.latencies_ms.clone());
    let base_p50 = pct(
        &{
            let mut v = base.latencies_ms.clone();
            v.sort_by(|a, b| a.partial_cmp(b).unwrap());
            v
        },
        0.5,
    );

    // The mixer run.
    let mixer = glib::Object::builder::<S1Mixer>()
        .property("adapter", &args.adapter)
        .build();
    mixer.set_scene(scene(args.layers));
    let (pipeline, appsink) = build_mixer_pipeline(&mixer, args.layers, args.fps, true, None)?;
    pipeline.set_state(gst::State::Playing)?;
    let run = pull_loop(&pipeline, &appsink, args.fps, args.seconds);
    drain_bus_messages(&pipeline);
    pipeline.set_state(gst::State::Null)?;
    let stats = mixer.take_stats();

    let fps_actual = run.frames as f64 / run.wall.as_secs_f64();
    println!();
    println!(
        "frames: {} in {:.2} s -> {:.2} fps (target {}), max PTS gap {:.2} frames",
        run.frames,
        run.wall.as_secs_f64(),
        fps_actual,
        args.fps,
        run.max_gap_frames
    );

    let mut total = Vec::new();
    let mut upload = Vec::new();
    let mut encode = Vec::new();
    let mut submit = Vec::new();
    let mut wait = Vec::new();
    let mut copy = Vec::new();
    let mut gpu = Vec::new();
    for f in &stats {
        total.push(
            (f.upload_us + f.encode_us + f.submit_us + f.wait_us + f.copy_us) as f64 / 1000.0,
        );
        upload.push(f.upload_us as f64 / 1000.0);
        encode.push(f.encode_us as f64 / 1000.0);
        submit.push(f.submit_us as f64 / 1000.0);
        wait.push(f.wait_us as f64 / 1000.0);
        copy.push(f.copy_us as f64 / 1000.0);
        if let Some(g) = f.gpu_us {
            gpu.push(g as f64 / 1000.0);
        }
    }
    println!();
    println!("per-frame times (aggregate_frames):");
    stat_line("total (CPU+GPU)", total.clone());
    stat_line("upload (write_texture)", upload);
    stat_line("encode (command buffer)", encode);
    stat_line("submit (queue.submit)", submit);
    stat_line("wait (submit -> readback)", wait);
    stat_line("copy (readback -> outbuf)", copy);
    if gpu.is_empty() {
        println!(
            "  {:<28} not available on this adapter (TIMESTAMP_QUERY / _INSIDE_ENCODERS unsupported)",
            "gpu (timestamp queries)"
        );
    } else {
        stat_line("gpu (timestamp queries)", gpu);
    }

    let mut sorted = run.latencies_ms.clone();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let p50 = pct(&sorted, 0.5);
    println!();
    stat_line("latency source -> output", run.latencies_ms.clone());
    println!(
        "  added latency of the mixer stage (p50 - baseline p50): {:.3} ms = {:.2} frames at {} fps",
        p50 - base_p50,
        (p50 - base_p50) * f64::from(args.fps) / 1000.0,
        args.fps
    );

    // Criteria (PLAYOUT.md §3 S1).
    let mut total_sorted = total;
    total_sorted.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let total_p95 = pct(&total_sorted, 0.95);
    let period_ms = 1000.0 / f64::from(args.fps);
    println!();
    println!("criteria:");
    let hw_ok = fps_actual >= f64::from(args.fps) * 0.99 && total_p95 < period_ms;
    println!(
        "  hardware sustains 1080p{} with {} layers: {} ({:.2} fps, p95 frame time {:.3} ms < {:.3} ms)",
        args.fps,
        args.layers,
        if hw_ok { "PASS" } else { "FAIL" },
        fps_actual,
        total_p95,
        period_ms
    );
    println!(
        "  software sustains at least 1080p25 with 4 layers: NOT EVALUABLE on this machine (no software adapter; see the adapters output)"
    );
    println!(
        "  output pixel-equal within +/-2/255 hardware vs software: NOT EVALUABLE on this machine (no software adapter; use `frame` + `diff` where one exists)"
    );
    Ok(())
}

fn run_frame(args: &Args) -> anyhow::Result<()> {
    println!("=== S1 layermixer deterministic frame ===");
    for pass in 0..2u32 {
        let mixer = glib::Object::builder::<S1Mixer>()
            .property("adapter", &args.adapter)
            .build();
        mixer.set_scene(scene(8));
        let (pipeline, appsink) = build_mixer_pipeline(&mixer, 8, args.fps, false, Some(1))?;
        pipeline.set_state(gst::State::Playing)?;
        let sample = appsink.try_pull_sample(gst::ClockTime::from_seconds(20));
        drain_bus_messages(&pipeline);
        let sample = sample.ok_or_else(|| anyhow::anyhow!("no output frame"))?;
        pipeline.set_state(gst::State::Null)?;
        let buf = sample.buffer().unwrap();
        let map = buf.map_readable()?;
        let data = map.as_slice();
        println!(
            "pass {}: {} bytes, crc32={:08x}",
            pass + 1,
            data.len(),
            crc32(data)
        );
        if pass == 0 {
            for (x, y) in [
                (0usize, 0usize),
                (960, 540),
                (1919, 1079),
                (100, 100),
                (1800, 200),
            ] {
                let o = (y * 1920 + x) * 4;
                println!("  pixel ({x},{y}) = {:?}", &data[o..o + 4]);
            }
            if let Some(path) = &args.dump {
                std::fs::write(path, data)?;
                println!("  wrote raw RGBA 1920x1080 to {path}");
            }
        }
    }
    println!("(two passes over the same scene: equal crc32 = deterministic on this adapter)");
    Ok(())
}

fn run_diff(args: &Args) -> anyhow::Result<()> {
    if args.files.len() != 2 {
        anyhow::bail!("diff takes two raw RGBA files");
    }
    let a = std::fs::read(&args.files[0])?;
    let b = std::fs::read(&args.files[1])?;
    if a.len() != b.len() {
        anyhow::bail!("size mismatch: {} vs {}", a.len(), b.len());
    }
    let mut max_diff = 0i64;
    let mut sum_diff = 0f64;
    let mut over2 = 0u64;
    let mut pixels = 0u64;
    for (x, y) in a.chunks(4).zip(b.chunks(4)) {
        let mut pd = 0i64;
        for i in 0..4 {
            let d = i64::from(x[i]) - i64::from(y[i]);
            pd = pd.max(d.abs());
            sum_diff += d.abs() as f64;
        }
        max_diff = max_diff.max(pd);
        if pd > 2 {
            over2 += 1;
        }
        pixels += 1;
    }
    println!("pixels: {pixels}");
    println!("max channel difference: {max_diff}/255");
    println!(
        "mean channel difference: {:.4}/255",
        sum_diff / (pixels * 4) as f64
    );
    println!("pixels with any channel over 2/255: {over2}");
    println!(
        "pixel-equal within +/-2/255: {}",
        if max_diff <= 2 { "PASS" } else { "FAIL" }
    );
    Ok(())
}

fn crc32(data: &[u8]) -> u32 {
    let mut table = [0u32; 256];
    for (i, t) in table.iter_mut().enumerate() {
        let mut c = i as u32;
        for _ in 0..8 {
            c = if c & 1 != 0 {
                0xEDB8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
        }
        *t = c;
    }
    let mut crc = 0xFFFF_FFFFu32;
    for &b in data {
        crc = table[((crc ^ u32::from(b)) & 0xff) as usize] ^ (crc >> 8);
    }
    crc ^ 0xFFFF_FFFF
}

fn main() -> anyhow::Result<()> {
    gst::init()?;
    // Touch the type on the main thread before any streaming thread does.
    S1Mixer::static_type();
    let args = Args::parse();
    match args.mode.as_str() {
        "bench" => run_bench(&args),
        "baseline" => {
            let (pipeline, appsink) = build_baseline_pipeline(args.fps)?;
            pipeline.set_state(gst::State::Playing)?;
            let base = pull_loop(&pipeline, &appsink, args.fps, args.seconds);
            drain_bus_messages(&pipeline);
            pipeline.set_state(gst::State::Null)?;
            println!(
                "frames: {} in {:.2} s",
                base.frames,
                base.wall.as_secs_f64()
            );
            stat_line("baseline latency", base.latencies_ms);
            Ok(())
        }
        "frame" => run_frame(&args),
        "diff" => run_diff(&args),
        "adapters" => {
            println!(
                "host: arch={} os={} gstreamer={}",
                std::env::consts::ARCH,
                std::env::consts::OS,
                gst::version_string()
            );
            let instance =
                wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle());
            print_adapters(&instance);
            Ok(())
        }
        other => anyhow::bail!("unknown mode {other}"),
    }
}
