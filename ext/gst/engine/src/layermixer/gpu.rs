//! The wgpu side of `layermixer`: one device per element, per-pad source textures, and the passes of
//! one output frame:
//!
//! 1. clear the first accumulation target to the background (premultiplied, `Rgba16Float`);
//! 2. per layer, bottom to top: draw its parts into the layer target (cleared transparent) with
//!    additive blending, each part premultiplied and weighted (side `a`, side `b`, the dip colour), then
//!    composite the layer onto the accumulation target with its blend mode, reading the destination
//!    from the other ping-pong target;
//! 3. convert the result to the output format (RGBA un-premultiplied, or NV12 as a Y and a UV pass);
//! 4. read it back into the output buffer (system memory, §2.4).
//!
//! Sources are uploaded in their own format (RGBA, BGRA, NV12, I420) and YUV is converted in the
//! shader. Every pass draws one fullscreen triangle and reads pixel centres from `@builtin(position)`,
//! so the same input gives the same output on every adapter up to float rounding.

use std::collections::HashMap;
use std::sync::mpsc;

use super::math::{AdapterDesc, AdapterKind, choose_adapter};

/// The uniform block every pass uses (16 vec4 = 256 bytes, one dynamic-offset slot per draw).
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, bytemuck::Pod, bytemuck::Zeroable)]
pub struct Params {
    /// Rows of the output uv → source uv matrix (sides).
    pub m0: [f32; 4],
    pub m1: [f32; 4],
    pub m2: [f32; 4],
    /// The visible source rect: left, top, right, bottom (source uv).
    pub crop: [f32; 4],
    /// Output pixels per source unit in u and v (the antialiased edge).
    pub edge: [f32; 4],
    /// The dip colour, premultiplied (colour parts).
    pub color: [f32; 4],
    /// Colour matrix rows: YUV → RGB for sides, RGB → YUV for the NV12 output.
    pub c0: [f32; 4],
    pub c1: [f32; 4],
    pub c2: [f32; 4],
    /// Sides: weight × opacity × visibility, input kind, key mode (1 = alpha). Composite: blend id.
    pub misc: [f32; 4],
    /// The output size in pixels.
    pub size: [f32; 4],
    pub _pad: [[f32; 4]; 5],
}

const SLOT: u64 = 256;

/// The input formats of a sink pad.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InFormat {
    Rgba,
    Bgra,
    Nv12,
    I420,
}

impl InFormat {
    /// The kind the side shader switches on.
    fn kind(self) -> f32 {
        match self {
            InFormat::Rgba | InFormat::Bgra => 0.0,
            InFormat::Nv12 => 1.0,
            InFormat::I420 => 2.0,
        }
    }

    /// Texture format and size of each plane.
    fn planes(self, w: u32, h: u32) -> Vec<(wgpu::TextureFormat, u32, u32)> {
        let (cw, ch) = (w.div_ceil(2), h.div_ceil(2));
        match self {
            InFormat::Rgba => vec![(wgpu::TextureFormat::Rgba8Unorm, w, h)],
            InFormat::Bgra => vec![(wgpu::TextureFormat::Bgra8Unorm, w, h)],
            InFormat::Nv12 => vec![
                (wgpu::TextureFormat::R8Unorm, w, h),
                (wgpu::TextureFormat::Rg8Unorm, cw, ch),
            ],
            InFormat::I420 => vec![
                (wgpu::TextureFormat::R8Unorm, w, h),
                (wgpu::TextureFormat::R8Unorm, cw, ch),
                (wgpu::TextureFormat::R8Unorm, cw, ch),
            ],
        }
    }
}

/// The output formats of the src pad.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum OutFormat {
    Rgba,
    /// NV12 with the RGB → YUV rows of its colorimetry.
    Nv12([[f32; 4]; 3]),
}

/// One plane of a source frame in system memory.
pub struct Plane<'a> {
    pub data: &'a [u8],
    pub stride: u32,
}

/// One part of a layer: a pad's frame with its uniforms, or the dip colour.
pub enum Part<'a> {
    Side {
        pad: String,
        format: InFormat,
        width: u32,
        height: u32,
        planes: Vec<Plane<'a>>,
        params: Params,
    },
    Color(Params),
}

/// One layer: its parts and the blend it is composited with.
pub struct Layer<'a> {
    pub parts: Vec<Part<'a>>,
    pub blend: f32,
}

struct PadTextures {
    format: InFormat,
    size: (u32, u32),
    textures: Vec<wgpu::Texture>,
    bind_group: wgpu::BindGroup,
}

struct Targets {
    size: (u32, u32),
    format: OutFormatKind,
    ping: [wgpu::Texture; 2],
    layer: wgpu::Texture,
    /// Composite bind groups: (layer, ping[i]) for i = 0, 1.
    composite: [wgpu::BindGroup; 2],
    /// Output bind groups: ping[i].
    output: [wgpu::BindGroup; 2],
    /// The output textures: RGBA, or Y and UV.
    out: Vec<wgpu::Texture>,
    /// Per output plane: bytes per texel row padded to 256, rows, row bytes, offset in `readback`.
    layout: Vec<(u32, u32, u32, u64)>,
    readback: wgpu::Buffer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OutFormatKind {
    Rgba,
    Nv12,
}

pub struct Renderer {
    device: wgpu::Device,
    queue: wgpu::Queue,
    pub adapter: AdapterDesc,
    sampler: wgpu::Sampler,
    side_bgl: wgpu::BindGroupLayout,
    load2_bgl: wgpu::BindGroupLayout,
    load1_bgl: wgpu::BindGroupLayout,
    uniform_bgl: wgpu::BindGroupLayout,
    side: wgpu::RenderPipeline,
    composite: wgpu::RenderPipeline,
    out_rgba: wgpu::RenderPipeline,
    out_y: wgpu::RenderPipeline,
    out_uv: wgpu::RenderPipeline,
    /// The bind group of colour parts (1×1 placeholders for the three source textures).
    placeholder: wgpu::BindGroup,
    uniforms: wgpu::Buffer,
    uniform_slots: u64,
    uniform_bg: wgpu::BindGroup,
    targets: Option<Targets>,
    pads: HashMap<String, PadTextures>,
}

const COMMON_WGSL: &str = r#"
struct Params {
    m0 : vec4<f32>, m1 : vec4<f32>, m2 : vec4<f32>,
    crop : vec4<f32>, edge : vec4<f32>, color : vec4<f32>,
    c0 : vec4<f32>, c1 : vec4<f32>, c2 : vec4<f32>,
    misc : vec4<f32>, size : vec4<f32>,
    pad0 : vec4<f32>, pad1 : vec4<f32>, pad2 : vec4<f32>, pad3 : vec4<f32>, pad4 : vec4<f32>,
}
@group(1) @binding(0) var<uniform> p : Params;

@vertex
fn vs_main(@builtin(vertex_index) vi : u32) -> @builtin(position) vec4<f32> {
    let xy = vec2<f32>(f32((vi << 1u) & 2u), f32(vi & 2u));
    return vec4<f32>(xy * 2.0 - 1.0, 0.0, 1.0);
}
"#;

const SIDE_WGSL: &str = r#"
@group(0) @binding(0) var t0 : texture_2d<f32>;
@group(0) @binding(1) var t1 : texture_2d<f32>;
@group(0) @binding(2) var t2 : texture_2d<f32>;
@group(0) @binding(3) var samp : sampler;

fn edge(d : f32, scale : f32) -> f32 {
    return clamp(d * scale + 0.5, 0.0, 1.0);
}

@fragment
fn fs_side(@builtin(position) pos : vec4<f32>) -> @location(0) vec4<f32> {
    let w = p.misc.x;
    let kind = p.misc.y;
    if (kind > 2.5) {
        return p.color * w;
    }
    let uv = vec3<f32>(pos.xy / p.size.xy, 1.0);
    let q = vec3<f32>(dot(p.m0.xyz, uv), dot(p.m1.xyz, uv), dot(p.m2.xyz, uv));
    if (q.z <= 1e-6) {
        return vec4<f32>(0.0);
    }
    let s = q.xy / q.z;
    let cov = edge(s.x - p.crop.x, p.edge.x) * edge(p.crop.z - s.x, p.edge.x)
        * edge(s.y - p.crop.y, p.edge.y) * edge(p.crop.w - s.y, p.edge.y);
    if (cov <= 0.0) {
        return vec4<f32>(0.0);
    }
    let sc = clamp(s, p.crop.xy, p.crop.zw);
    var c : vec4<f32>;
    if (kind < 0.5) {
        c = textureSampleLevel(t0, samp, sc, 0.0);
    } else {
        let y = textureSampleLevel(t0, samp, sc, 0.0).r;
        var chroma : vec2<f32>;
        if (kind < 1.5) {
            chroma = textureSampleLevel(t1, samp, sc, 0.0).rg;
        } else {
            chroma = vec2<f32>(textureSampleLevel(t1, samp, sc, 0.0).r,
                textureSampleLevel(t2, samp, sc, 0.0).r);
        }
        let yuv = vec4<f32>(y, chroma, 1.0);
        let rgb = clamp(vec3<f32>(dot(p.c0, yuv), dot(p.c1, yuv), dot(p.c2, yuv)),
            vec3<f32>(0.0), vec3<f32>(1.0));
        c = vec4<f32>(rgb, 1.0);
    }
    var a = cov * w;
    if (p.misc.z > 0.5) {
        a = a * c.a;
    }
    return vec4<f32>(c.rgb * a, a);
}
"#;

const COMPOSITE_WGSL: &str = r#"
@group(0) @binding(0) var layer_tex : texture_2d<f32>;
@group(0) @binding(1) var dst_tex : texture_2d<f32>;

@fragment
fn fs_composite(@builtin(position) pos : vec4<f32>) -> @location(0) vec4<f32> {
    let px = vec2<i32>(pos.xy);
    let s = textureLoad(layer_tex, px, 0);
    let d = textureLoad(dst_tex, px, 0);
    let mode = p.misc.x;
    let a = s.a + d.a * (1.0 - s.a);
    var rgb : vec3<f32>;
    if (mode < 0.5) {
        rgb = s.rgb + d.rgb * (1.0 - s.a);
    } else {
        // W3C compositing with a separable blend B(Cb, Cs) on unpremultiplied colours:
        // co = cs (1 - ab) + cb (1 - as) + as ab B(Cb, Cs).
        let cs = s.rgb / max(s.a, 1e-6);
        let cb = d.rgb / max(d.a, 1e-6);
        var b : vec3<f32>;
        if (mode < 1.5) {
            b = min(cb + cs, vec3<f32>(1.0));
        } else if (mode < 2.5) {
            b = cb * cs;
        } else {
            b = cb + cs - cb * cs;
        }
        rgb = s.rgb * (1.0 - d.a) + d.rgb * (1.0 - s.a) + s.a * d.a * b;
    }
    return clamp(vec4<f32>(rgb, a), vec4<f32>(0.0), vec4<f32>(1.0));
}
"#;

const OUTPUT_WGSL: &str = r#"
@group(0) @binding(0) var src_tex : texture_2d<f32>;

@fragment
fn fs_rgba(@builtin(position) pos : vec4<f32>) -> @location(0) vec4<f32> {
    let c = textureLoad(src_tex, vec2<i32>(pos.xy), 0);
    if (c.a <= 0.0) {
        return vec4<f32>(0.0);
    }
    return vec4<f32>(clamp(c.rgb / c.a, vec3<f32>(0.0), vec3<f32>(1.0)), c.a);
}

// NV12 carries no alpha: the frame is taken as composited over black (its premultiplied colour).
@fragment
fn fs_y(@builtin(position) pos : vec4<f32>) -> @location(0) vec4<f32> {
    let c = textureLoad(src_tex, vec2<i32>(pos.xy), 0);
    return vec4<f32>(dot(p.c0, vec4<f32>(c.rgb, 1.0)), 0.0, 0.0, 1.0);
}

@fragment
fn fs_uv(@builtin(position) pos : vec4<f32>) -> @location(0) vec4<f32> {
    let base = vec2<i32>(pos.xy) * 2;
    let last = vec2<i32>(p.size.xy) - vec2<i32>(1);
    let c = (textureLoad(src_tex, min(base, last), 0)
        + textureLoad(src_tex, min(base + vec2<i32>(1, 0), last), 0)
        + textureLoad(src_tex, min(base + vec2<i32>(0, 1), last), 0)
        + textureLoad(src_tex, min(base + vec2<i32>(1, 1), last), 0)) * 0.25;
    let v = vec4<f32>(c.rgb, 1.0);
    return vec4<f32>(dot(p.c1, v), dot(p.c2, v), 0.0, 1.0);
}
"#;

const ACCUM: wgpu::TextureFormat = wgpu::TextureFormat::Rgba16Float;

/// The wgpu backend as the product names it (the same words as `gst.status.gpu.backend`).
fn backend_name(backend: wgpu::Backend) -> &'static str {
    match backend {
        wgpu::Backend::Metal => "metal",
        wgpu::Backend::Vulkan => "vulkan",
        wgpu::Backend::Dx12 => "dx12",
        wgpu::Backend::Gl => "gl",
        wgpu::Backend::BrowserWebGpu => "webgpu",
        _ => "other",
    }
}

fn kind_of(device_type: wgpu::DeviceType) -> AdapterKind {
    match device_type {
        wgpu::DeviceType::DiscreteGpu => AdapterKind::Discrete,
        wgpu::DeviceType::IntegratedGpu => AdapterKind::Integrated,
        wgpu::DeviceType::VirtualGpu => AdapterKind::Virtual,
        wgpu::DeviceType::Cpu => AdapterKind::Cpu,
        wgpu::DeviceType::Other => AdapterKind::Other,
    }
}

fn describe(adapter: &wgpu::Adapter) -> AdapterDesc {
    let info = adapter.get_info();
    AdapterDesc {
        name: info.name,
        backend: backend_name(info.backend),
        kind: kind_of(info.device_type),
    }
}

/// Every adapter wgpu offers, plus the fallback adapter `request_adapter` finds when the enumeration
/// does not list it.
fn adapters(instance: &wgpu::Instance) -> Vec<wgpu::Adapter> {
    pollster::block_on(async {
        let mut list = instance.enumerate_adapters(wgpu::Backends::all()).await;
        let has_software = list
            .iter()
            .any(|a| a.get_info().device_type == wgpu::DeviceType::Cpu);
        if !has_software
            && let Ok(fallback) = instance
                .request_adapter(&wgpu::RequestAdapterOptions {
                    power_preference: wgpu::PowerPreference::LowPower,
                    force_fallback_adapter: true,
                    compatible_surface: None,
                    apply_limit_buckets: false,
                })
                .await
        {
            list.push(fallback);
        }
        list
    })
}

/// The adapter `selection` resolves to (§2.4 `adapter`), without creating a device.
pub fn resolve(selection: &str) -> Result<AdapterDesc, String> {
    let instance = wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle());
    let list = adapters(&instance);
    let descs: Vec<AdapterDesc> = list.iter().map(describe).collect();
    let index = choose_adapter(selection, &descs)?;
    Ok(descs[index].clone())
}

fn texture_entry(binding: u32, filterable: bool) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::FRAGMENT,
        ty: wgpu::BindingType::Texture {
            sample_type: wgpu::TextureSampleType::Float { filterable },
            view_dimension: wgpu::TextureViewDimension::D2,
            multisampled: false,
        },
        count: None,
    }
}

fn view(texture: &wgpu::Texture) -> wgpu::TextureView {
    texture.create_view(&wgpu::TextureViewDescriptor::default())
}

impl Renderer {
    /// Opens the adapter `selection` resolves to and builds the pipelines.
    pub fn new(selection: &str) -> Result<Self, String> {
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle());
        let list = adapters(&instance);
        let descs: Vec<AdapterDesc> = list.iter().map(describe).collect();
        let index = choose_adapter(selection, &descs)?;
        let adapter = &list[index];
        let desc = descs[index].clone();
        let limits = wgpu::Limits {
            max_texture_dimension_2d: adapter.limits().max_texture_dimension_2d,
            ..wgpu::Limits::default()
        };
        let (device, queue) = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("layermixer"),
            required_features: wgpu::Features::empty(),
            required_limits: limits,
            experimental_features: wgpu::ExperimentalFeatures::default(),
            memory_hints: wgpu::MemoryHints::default(),
            trace: wgpu::Trace::default(),
        }))
        .map_err(|e| format!("adapter {:?}: cannot open a device: {e}", desc.name))?;

        let side_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("layermixer-side"),
            entries: &[
                texture_entry(0, true),
                texture_entry(1, true),
                texture_entry(2, true),
                wgpu::BindGroupLayoutEntry {
                    binding: 3,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
            ],
        });
        let load2_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("layermixer-load2"),
            entries: &[texture_entry(0, false), texture_entry(1, false)],
        });
        let load1_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("layermixer-load1"),
            entries: &[texture_entry(0, false)],
        });
        let uniform_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("layermixer-uniforms"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: true,
                    min_binding_size: wgpu::BufferSize::new(SLOT),
                },
                count: None,
            }],
        });

        let module = |label: &str, body: &str| {
            device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some(label),
                source: wgpu::ShaderSource::Wgsl(format!("{COMMON_WGSL}{body}").into()),
            })
        };
        let side_module = module("layermixer-side", SIDE_WGSL);
        let composite_module = module("layermixer-composite", COMPOSITE_WGSL);
        let output_module = module("layermixer-output", OUTPUT_WGSL);

        let pipeline = |label: &str,
                        bgl: &wgpu::BindGroupLayout,
                        module: &wgpu::ShaderModule,
                        entry: &str,
                        format: wgpu::TextureFormat,
                        blend: Option<wgpu::BlendState>| {
            let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some(label),
                bind_group_layouts: &[Some(bgl), Some(&uniform_bgl)],
                immediate_size: 0,
            });
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(label),
                layout: Some(&layout),
                vertex: wgpu::VertexState {
                    module,
                    entry_point: Some("vs_main"),
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                    buffers: &[],
                },
                fragment: Some(wgpu::FragmentState {
                    module,
                    entry_point: Some(entry),
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                    targets: &[Some(wgpu::ColorTargetState {
                        format,
                        blend,
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                }),
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            })
        };
        let additive = wgpu::BlendComponent {
            src_factor: wgpu::BlendFactor::One,
            dst_factor: wgpu::BlendFactor::One,
            operation: wgpu::BlendOperation::Add,
        };
        let side = pipeline(
            "layermixer-side",
            &side_bgl,
            &side_module,
            "fs_side",
            ACCUM,
            Some(wgpu::BlendState {
                color: additive,
                alpha: additive,
            }),
        );
        let composite = pipeline(
            "layermixer-composite",
            &load2_bgl,
            &composite_module,
            "fs_composite",
            ACCUM,
            None,
        );
        let out_rgba = pipeline(
            "layermixer-out-rgba",
            &load1_bgl,
            &output_module,
            "fs_rgba",
            wgpu::TextureFormat::Rgba8Unorm,
            None,
        );
        let out_y = pipeline(
            "layermixer-out-y",
            &load1_bgl,
            &output_module,
            "fs_y",
            wgpu::TextureFormat::R8Unorm,
            None,
        );
        let out_uv = pipeline(
            "layermixer-out-uv",
            &load1_bgl,
            &output_module,
            "fs_uv",
            wgpu::TextureFormat::Rg8Unorm,
            None,
        );

        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("layermixer"),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            ..Default::default()
        });
        let placeholder_tex = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("layermixer-placeholder"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        });
        let placeholder = Self::side_bind_group(
            &device,
            &side_bgl,
            &sampler,
            &[&placeholder_tex, &placeholder_tex, &placeholder_tex],
        );
        let uniform_slots = 16;
        let (uniforms, uniform_bg) = Self::uniform_buffer(&device, &uniform_bgl, uniform_slots);

        Ok(Self {
            device,
            queue,
            adapter: desc,
            sampler,
            side_bgl,
            load2_bgl,
            load1_bgl,
            uniform_bgl,
            side,
            composite,
            out_rgba,
            out_y,
            out_uv,
            placeholder,
            uniforms,
            uniform_slots,
            uniform_bg,
            targets: None,
            pads: HashMap::new(),
        })
    }

    fn side_bind_group(
        device: &wgpu::Device,
        layout: &wgpu::BindGroupLayout,
        sampler: &wgpu::Sampler,
        textures: &[&wgpu::Texture; 3],
    ) -> wgpu::BindGroup {
        let views: Vec<wgpu::TextureView> = textures.iter().map(|t| view(t)).collect();
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("layermixer-side"),
            layout,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(&views[0]),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(&views[1]),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(&views[2]),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: wgpu::BindingResource::Sampler(sampler),
                },
            ],
        })
    }

    fn uniform_buffer(
        device: &wgpu::Device,
        layout: &wgpu::BindGroupLayout,
        slots: u64,
    ) -> (wgpu::Buffer, wgpu::BindGroup) {
        let buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("layermixer-uniforms"),
            size: slots * SLOT,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("layermixer-uniforms"),
            layout,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                    buffer: &buffer,
                    offset: 0,
                    size: wgpu::BufferSize::new(SLOT),
                }),
            }],
        });
        (buffer, bind_group)
    }

    fn texture(
        &self,
        label: &str,
        format: wgpu::TextureFormat,
        (width, height): (u32, u32),
        usage: wgpu::TextureUsages,
    ) -> wgpu::Texture {
        self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some(label),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format,
            usage,
            view_formats: &[],
        })
    }

    fn ensure_targets(&mut self, size: (u32, u32), format: OutFormatKind) {
        if let Some(t) = &self.targets
            && t.size == size
            && t.format == format
        {
            return;
        }
        let accum_usage =
            wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING;
        let ping = [
            self.texture("layermixer-ping", ACCUM, size, accum_usage),
            self.texture("layermixer-pong", ACCUM, size, accum_usage),
        ];
        let layer = self.texture("layermixer-layer", ACCUM, size, accum_usage);
        let composite = [0, 1].map(|i| {
            self.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("layermixer-composite"),
                layout: &self.load2_bgl,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&view(&layer)),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::TextureView(&view(&ping[i])),
                    },
                ],
            })
        });
        let output = [0, 1].map(|i| {
            self.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("layermixer-output"),
                layout: &self.load1_bgl,
                entries: &[wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(&view(&ping[i])),
                }],
            })
        });
        let out_usage = wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC;
        let planes: Vec<(wgpu::TextureFormat, (u32, u32), u32)> = match format {
            OutFormatKind::Rgba => vec![(wgpu::TextureFormat::Rgba8Unorm, size, 4)],
            OutFormatKind::Nv12 => vec![
                (wgpu::TextureFormat::R8Unorm, size, 1),
                (
                    wgpu::TextureFormat::Rg8Unorm,
                    (size.0.div_ceil(2), size.1.div_ceil(2)),
                    2,
                ),
            ],
        };
        let mut out = Vec::new();
        let mut layout = Vec::new();
        let mut offset = 0u64;
        for (fmt, plane_size, bpp) in planes {
            out.push(self.texture("layermixer-out", fmt, plane_size, out_usage));
            let row = plane_size.0 * bpp;
            let padded = row.div_ceil(256) * 256;
            layout.push((padded, plane_size.1, row, offset));
            offset += u64::from(padded) * u64::from(plane_size.1);
        }
        let readback = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("layermixer-readback"),
            size: offset,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        self.targets = Some(Targets {
            size,
            format,
            ping,
            layer,
            composite,
            output,
            out,
            layout,
            readback,
        });
    }

    fn ensure_pad(&mut self, pad: &str, format: InFormat, size: (u32, u32)) {
        if let Some(t) = self.pads.get(pad)
            && t.format == format
            && t.size == size
        {
            return;
        }
        let usage = wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST;
        let textures: Vec<wgpu::Texture> = format
            .planes(size.0, size.1)
            .into_iter()
            .map(|(fmt, w, h)| self.texture("layermixer-source", fmt, (w, h), usage))
            .collect();
        let pick = |i: usize| textures.get(i).unwrap_or(&textures[0]);
        let bind_group = Self::side_bind_group(
            &self.device,
            &self.side_bgl,
            &self.sampler,
            &[pick(0), pick(1), pick(2)],
        );
        self.pads.insert(
            pad.to_string(),
            PadTextures {
                format,
                size,
                textures,
                bind_group,
            },
        );
    }

    /// Forgets the textures of pads that are gone.
    pub fn retain_pads(&mut self, alive: &[String]) {
        self.pads.retain(|name, _| alive.contains(name));
    }

    /// Renders one frame and writes it into `out` (one slice per output plane, with its stride).
    pub fn render(
        &mut self,
        layers: &[Layer<'_>],
        background: [f32; 4],
        size: (u32, u32),
        format: OutFormat,
        out: &mut [(&mut [u8], usize)],
    ) -> Result<(), String> {
        let kind = match format {
            OutFormat::Rgba => OutFormatKind::Rgba,
            OutFormat::Nv12(_) => OutFormatKind::Nv12,
        };
        self.ensure_targets(size, kind);

        // Uniforms: one slot per part and per layer composite, then the output pass.
        let mut slots: Vec<Params> = Vec::new();
        let size_v = [size.0 as f32, size.1 as f32, 0.0, 0.0];
        for layer in layers {
            for part in &layer.parts {
                let mut params = match part {
                    Part::Side { params, .. } | Part::Color(params) => *params,
                };
                params.size = size_v;
                slots.push(params);
            }
            slots.push(Params {
                misc: [layer.blend, 0.0, 0.0, 0.0],
                size: size_v,
                ..Params::default()
            });
        }
        let mut out_params = Params {
            size: size_v,
            ..Params::default()
        };
        if let OutFormat::Nv12(rows) = format {
            out_params.c0 = rows[0];
            out_params.c1 = rows[1];
            out_params.c2 = rows[2];
        }
        slots.push(out_params);
        let needed = slots.len() as u64;
        if needed > self.uniform_slots {
            let slots_new = needed.next_power_of_two();
            let (buffer, bg) = Self::uniform_buffer(&self.device, &self.uniform_bgl, slots_new);
            self.uniforms = buffer;
            self.uniform_bg = bg;
            self.uniform_slots = slots_new;
        }
        let mut bytes = vec![0u8; (needed * SLOT) as usize];
        for (i, params) in slots.iter().enumerate() {
            let at = i * SLOT as usize;
            bytes[at..at + size_of::<Params>()].copy_from_slice(bytemuck::bytes_of(params));
        }
        self.queue.write_buffer(&self.uniforms, 0, &bytes);

        // Sources.
        for layer in layers {
            for part in &layer.parts {
                let Part::Side {
                    pad,
                    format,
                    width,
                    height,
                    planes,
                    ..
                } = part
                else {
                    continue;
                };
                self.ensure_pad(pad, *format, (*width, *height));
                let textures = &self.pads[pad.as_str()].textures;
                for ((texture, plane), (fmt, w, h)) in textures
                    .iter()
                    .zip(planes)
                    .zip(format.planes(*width, *height))
                {
                    let bpp = fmt.block_copy_size(None).unwrap_or(1);
                    if (plane.stride as usize) < (w * bpp) as usize
                        || plane.data.len()
                            < plane.stride as usize * (h as usize - 1) + (w * bpp) as usize
                    {
                        return Err(format!("{pad}: a plane is smaller than its frame"));
                    }
                    self.queue.write_texture(
                        wgpu::TexelCopyTextureInfo {
                            texture,
                            mip_level: 0,
                            origin: wgpu::Origin3d::ZERO,
                            aspect: wgpu::TextureAspect::All,
                        },
                        plane.data,
                        wgpu::TexelCopyBufferLayout {
                            offset: 0,
                            bytes_per_row: Some(plane.stride),
                            rows_per_image: Some(h),
                        },
                        wgpu::Extent3d {
                            width: w,
                            height: h,
                            depth_or_array_layers: 1,
                        },
                    );
                }
            }
        }

        let targets = self.targets.as_ref().expect("targets");
        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("layermixer-frame"),
            });
        let clear = |encoder: &mut wgpu::CommandEncoder,
                     view: &wgpu::TextureView,
                     color: wgpu::Color,
                     label: &str|
         -> wgpu::RenderPass<'static> {
            encoder
                .begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some(label),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(color),
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    depth_stencil_attachment: None,
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    multiview_mask: None,
                })
                .forget_lifetime()
        };
        let ping_views = [view(&targets.ping[0]), view(&targets.ping[1])];
        let layer_view = view(&targets.layer);
        let [r, g, b, a] = background.map(f64::from);
        drop(clear(
            &mut encoder,
            &ping_views[0],
            wgpu::Color { r, g, b, a },
            "layermixer-background",
        ));
        let mut current = 0usize;
        let mut slot = 0u64;
        for layer in layers {
            {
                let mut pass = clear(
                    &mut encoder,
                    &layer_view,
                    wgpu::Color::TRANSPARENT,
                    "layermixer-layer",
                );
                pass.set_pipeline(&self.side);
                for part in &layer.parts {
                    let group = match part {
                        Part::Side { pad, .. } => &self.pads[pad.as_str()].bind_group,
                        Part::Color(_) => &self.placeholder,
                    };
                    pass.set_bind_group(0, group, &[]);
                    pass.set_bind_group(1, &self.uniform_bg, &[(slot * SLOT) as u32]);
                    pass.draw(0..3, 0..1);
                    slot += 1;
                }
            }
            {
                let mut pass = clear(
                    &mut encoder,
                    &ping_views[1 - current],
                    wgpu::Color::TRANSPARENT,
                    "layermixer-composite",
                );
                pass.set_pipeline(&self.composite);
                pass.set_bind_group(0, &targets.composite[current], &[]);
                pass.set_bind_group(1, &self.uniform_bg, &[(slot * SLOT) as u32]);
                pass.draw(0..3, 0..1);
                slot += 1;
            }
            current = 1 - current;
        }
        let out_pipelines: Vec<&wgpu::RenderPipeline> = match kind {
            OutFormatKind::Rgba => vec![&self.out_rgba],
            OutFormatKind::Nv12 => vec![&self.out_y, &self.out_uv],
        };
        for (texture, pipeline) in targets.out.iter().zip(out_pipelines) {
            let mut pass = clear(
                &mut encoder,
                &view(texture),
                wgpu::Color::TRANSPARENT,
                "layermixer-output",
            );
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, &targets.output[current], &[]);
            pass.set_bind_group(1, &self.uniform_bg, &[(slot * SLOT) as u32]);
            pass.draw(0..3, 0..1);
        }
        for (texture, &(padded, rows, _, offset)) in targets.out.iter().zip(&targets.layout) {
            encoder.copy_texture_to_buffer(
                wgpu::TexelCopyTextureInfo {
                    texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                wgpu::TexelCopyBufferInfo {
                    buffer: &targets.readback,
                    layout: wgpu::TexelCopyBufferLayout {
                        offset,
                        bytes_per_row: Some(padded),
                        rows_per_image: Some(rows),
                    },
                },
                texture.size(),
            );
        }
        self.queue.submit([encoder.finish()]);

        // Wait for the frame (queue depth 1) and copy the rows into the output buffer.
        let (tx, rx) = mpsc::channel();
        targets
            .readback
            .map_async(wgpu::MapMode::Read, .., move |r| {
                let _ = tx.send(r);
            });
        self.device
            .poll(wgpu::PollType::wait_indefinitely())
            .map_err(|e| format!("GPU wait failed: {e}"))?;
        rx.recv()
            .map_err(|_| "readback callback lost".to_string())?
            .map_err(|e| format!("readback failed: {e}"))?;
        {
            let mapped = targets
                .readback
                .get_mapped_range(..)
                .map_err(|e| format!("readback map: {e}"))?;
            for ((plane, stride), &(padded, rows, row, offset)) in
                out.iter_mut().zip(&targets.layout)
            {
                let row = row as usize;
                for y in 0..rows as usize {
                    let src = offset as usize + y * padded as usize;
                    let dst = y * *stride;
                    if dst + row > plane.len() {
                        break;
                    }
                    plane[dst..dst + row].copy_from_slice(&mapped[src..src + row]);
                }
            }
        }
        targets.readback.unmap();
        Ok(())
    }

    /// The input kind of a format, for the side uniforms.
    pub fn kind(format: InFormat) -> f32 {
        format.kind()
    }
}
