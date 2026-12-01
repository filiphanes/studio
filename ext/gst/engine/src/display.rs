//! Local windows for `screen` outputs (GSTREAMER.md T53): a `display` annotation on an `appsink` opens a
//! winit window on one of the hub machine's monitors and presents its RGBA frames with wgpu. The engine is
//! the only process that can put playout on a display without a browser: the hub's Displays extension opens
//! browser windows, this opens a native one from the Consumer that already carries the picture.
//!
//! The window belongs to the render loop, not to the pipeline: the Consumer's `appsink` callbacks keep the last
//! sample in a one-slot slot and ask the event loop to redraw; the redraw takes that sample, uploads it to a
//! texture and draws it letterboxed on a black surface. `fullscreen` windows cover the monitor chosen by
//! `display` (ordered left to right, then top to bottom, the order of `displays.status.screens`), a windowed
//! one opens at `width`×`height` on that monitor's origin.
//!
//! winit's event loop must run on the process's main thread (macOS requires it), so `main` gives it the
//! main thread and the engine runs on a Tokio runtime next to it. On a machine without a window server the
//! loop cannot start: the engine still runs, `gst.status.display.available` is false and a `screen` output
//! is `unavailable` with `code: "screen-runtime"`, never a failed pipeline.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use anyhow::{Context, anyhow, bail, ensure};
use gst::prelude::*;
use gstreamer as gst;
use gstreamer_app as gst_app;
use gstreamer_video as gst_video;
use serde::Deserialize;
use winit::application::ApplicationHandler;
use winit::event::WindowEvent;
use winit::event_loop::{ActiveEventLoop, EventLoop, EventLoopProxy};
use winit::window::{Fullscreen, Window, WindowId};

/// How long opening a window may take before the Consumer build gives up on the render thread.
const OPEN_TIMEOUT: Duration = Duration::from_secs(5);

/// The parts of a `display` annotation the engine reads (a Consumer kind `screen`, `gst.consumer.<id>`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct DisplaySpec {
    #[serde(default)]
    pub mode: DisplayMode,
    /// The monitor index, ordered like `displays.status.screens`: left to right, then top to bottom.
    #[serde(default)]
    pub display: u32,
    /// The windowed size; `None` is 1280×720.
    #[serde(default)]
    pub width: Option<u32>,
    #[serde(default)]
    pub height: Option<u32>,
    #[serde(default)]
    pub title: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DisplayMode {
    Window,
    #[default]
    Fullscreen,
}

impl DisplaySpec {
    fn validate(&self, name: &str) -> anyhow::Result<()> {
        if let Some(width) = self.width {
            ensure!(
                (16..=7680).contains(&width),
                "{name}: display width {width} is not 16..7680"
            );
        }
        if let Some(height) = self.height {
            ensure!(
                (16..=7680).contains(&height),
                "{name}: display height {height} is not 16..7680"
            );
        }
        if let Some(title) = &self.title {
            ensure!(
                title.len() <= 200 && !title.contains('\0'),
                "{name}: display title is longer than 200 bytes or contains NUL"
            );
        }
        Ok(())
    }

    fn title_text(&self) -> &str {
        self.title
            .as_deref()
            .filter(|title| !title.is_empty())
            .unwrap_or("Studio Hub playout")
    }
}

/// The latest frame of one display and whether a redraw is already queued. The appsink callback writes the
/// slot; the event loop takes it. One frame is enough: a display shows the newest picture, never a backlog.
pub struct FrameSlot {
    latest: Mutex<Option<gst::Sample>>,
    queued: AtomicBool,
}

impl FrameSlot {
    fn new() -> Self {
        Self {
            latest: Mutex::new(None),
            queued: AtomicBool::new(false),
        }
    }
}

/// A running window. Dropping it closes the window (the Consumer holds one per screen output).
pub struct Guard {
    id: u64,
}

impl Drop for Guard {
    fn drop(&mut self) {
        if let Some(host) = host() {
            let _ = host.proxy.send_event(UserEvent::Close { id: self.id });
        }
    }
}

/// What `main` keeps while the event loop runs.
pub struct EventLoopHost {
    event_loop: EventLoop<UserEvent>,
}

impl EventLoopHost {
    /// Runs the window event loop on the calling (main) thread until `shutdown`.
    pub fn run(self) -> anyhow::Result<()> {
        let mut app = App::default();
        self.event_loop
            .run_app(&mut app)
            .map_err(|err| anyhow!("the window event loop failed: {err}"))
    }
}

/// Starts the window event loop. `None` means the machine has no window server (a headless Linux box, or a
/// session the hub cannot reach); every `screen` output is then unavailable, and the engine runs normally.
pub fn start() -> Option<EventLoopHost> {
    let mut builder = EventLoop::<UserEvent>::with_user_event();
    #[cfg(target_os = "macos")]
    {
        use winit::platform::macos::{ActivationPolicy, EventLoopBuilderExtMacOS};
        // A show output is not an app in the Dock: accessory policy keeps the engine background-only while
        // its windows are still real NSWindows on their monitors.
        builder.with_activation_policy(ActivationPolicy::Accessory);
        builder.with_default_menu(false);
    }
    let event_loop = match builder.build() {
        Ok(event_loop) => event_loop,
        Err(err) => {
            tracing::warn!(%err, "no window server; screen outputs are unavailable");
            return None;
        }
    };
    let proxy = event_loop.create_proxy();
    let _ = HOST.set(Some(Host {
        proxy: proxy.clone(),
    }));
    Some(EventLoopHost { event_loop })
}

/// Whether a window can be opened: `gst.status.display.available`, which playout checks before it writes a
/// screen Consumer.
pub fn available() -> bool {
    host().is_some()
}

/// Ends the event loop. Called after the engine has stopped its Consumers, so every window is already closed.
pub fn shutdown() {
    if let Some(host) = host() {
        let _ = host.proxy.send_event(UserEvent::Shutdown);
    }
}

/// Attaches a window to a Consumer's `appsink`. The element must be an `appsink` (forced RGBA by playout); the
/// callbacks keep the newest sample for the render loop. The returned guard closes the window when the Consumer
/// drops it.
pub fn attach(name: &str, element: &gst::Element, spec: &DisplaySpec) -> anyhow::Result<Guard> {
    spec.validate(name)?;
    let sink = element.downcast_ref::<gst_app::AppSink>().ok_or_else(|| {
        anyhow!(
            "{name}: a display is only valid on an appsink (the factory is {})",
            element
                .factory()
                .map(|f| f.name().to_string())
                .unwrap_or_default()
        )
    })?;
    let host = host().ok_or_else(|| {
        anyhow!("{name}: the engine has no window server (screen output unavailable)")
    })?;
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let shared = Arc::new(FrameSlot::new());
    let (reply_tx, reply_rx) = mpsc::channel();
    host.proxy
        .send_event(UserEvent::Open {
            id,
            spec: spec.clone(),
            shared: Arc::clone(&shared),
            reply: reply_tx,
        })
        .map_err(|_| anyhow!("{name}: the window event loop is gone"))?;
    match reply_rx.recv_timeout(OPEN_TIMEOUT) {
        Ok(Ok(())) => {}
        Ok(Err(err)) => bail!("{name}: cannot open the screen window: {err}"),
        Err(_) => {
            // The event loop may still finish the open after the Consumer gave up; a close queued behind the
            // open removes that late window instead of leaving it on screen forever.
            let _ = host.proxy.send_event(UserEvent::Close { id });
            bail!("{name}: the screen window did not open within {OPEN_TIMEOUT:?}")
        }
    }

    let callback_shared = Arc::clone(&shared);
    let proxy = host.proxy.clone();
    let element_name = name.to_string();
    sink.set_callbacks(
        gst_app::AppSinkCallbacks::builder()
            .new_sample(move |sink| {
                match sink.pull_sample() {
                    Ok(sample) => {
                        // Replace the slot and drop the old sample after the lock is released: dropping a
                        // GstSample can run the buffer pool's release function, and doing that under the lock
                        // would stall the render loop or deadlock against a renegotiation.
                        let old = callback_shared
                            .latest
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner())
                            .replace(sample);
                        drop(old);
                        // One queued redraw per frame burst: the loop always takes the newest sample, so a
                        // slow redraw drops frames instead of queueing them.
                        if !callback_shared.queued.swap(true, Ordering::AcqRel) {
                            let _ = proxy.send_event(UserEvent::Frame { id });
                        }
                    }
                    Err(err) => {
                        tracing::warn!(%err, element = %element_name, "cannot pull a display frame")
                    }
                }
                Ok(gst::FlowSuccess::Ok)
            })
            .build(),
    );
    tracing::info!(element = name, mode = ?spec.mode, display = spec.display, "screen window open");
    Ok(Guard { id })
}

// ── the host and its messages ───────────────────────────────────────────────────────────────────────

static HOST: OnceLock<Option<Host>> = OnceLock::new();
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

struct Host {
    proxy: EventLoopProxy<UserEvent>,
}

fn host() -> Option<&'static Host> {
    HOST.get().and_then(Option::as_ref)
}

pub enum UserEvent {
    Open {
        id: u64,
        spec: DisplaySpec,
        shared: Arc<FrameSlot>,
        reply: Sender<Result<(), String>>,
    },
    Frame {
        id: u64,
    },
    Close {
        id: u64,
    },
    Shutdown,
}

// ── the render loop ─────────────────────────────────────────────────────────────────────────────────

struct Gpu {
    adapter: wgpu::Adapter,
    device: wgpu::Device,
    queue: wgpu::Queue,
}

#[derive(Default)]
struct App {
    instance: Option<wgpu::Instance>,
    gpu: Option<Gpu>,
    windows: HashMap<u64, WindowState>,
}

impl ApplicationHandler<UserEvent> for App {
    fn resumed(&mut self, event_loop: &ActiveEventLoop) {
        if self.instance.is_none() {
            self.instance = Some(wgpu::Instance::new(
                wgpu::InstanceDescriptor::new_with_display_handle(Box::new(
                    event_loop.owned_display_handle(),
                )),
            ));
        }
    }

    fn user_event(&mut self, event_loop: &ActiveEventLoop, event: UserEvent) {
        match event {
            UserEvent::Open {
                id,
                spec,
                shared,
                reply,
            } => {
                let result = self.open(event_loop, id, spec, shared);
                let _ = reply.send(result);
            }
            UserEvent::Frame { id } => {
                if let Some(window) = self.windows.get(&id) {
                    window.shared.queued.store(false, Ordering::Release);
                    window.window.request_redraw();
                }
            }
            UserEvent::Close { id } => {
                self.windows.remove(&id);
            }
            UserEvent::Shutdown => {
                self.windows.clear();
                event_loop.exit();
            }
        }
    }

    fn window_event(
        &mut self,
        _event_loop: &ActiveEventLoop,
        window_id: WindowId,
        event: WindowEvent,
    ) {
        let Some(id) = self
            .windows
            .iter()
            .find_map(|(id, window)| (window.window.id() == window_id).then_some(*id))
        else {
            return;
        };
        match event {
            WindowEvent::CloseRequested => {
                // Hiding keeps the Consumer and its status unchanged: an operator stops the output in the
                // Outputs panel, which is the one place state lives.
                if let Some(window) = self.windows.get(&id) {
                    window.window.set_visible(false);
                }
            }
            WindowEvent::Resized(size) => {
                if size.width == 0 || size.height == 0 {
                    return;
                }
                if let (Some(gpu), Some(window)) = (self.gpu.as_ref(), self.windows.get_mut(&id)) {
                    window.config.width = size.width;
                    window.config.height = size.height;
                    window.surface.configure(&gpu.device, &window.config);
                    window.window.request_redraw();
                }
            }
            WindowEvent::RedrawRequested => {
                if let (Some(gpu), Some(window)) = (self.gpu.as_ref(), self.windows.get_mut(&id)) {
                    window.redraw(gpu);
                }
            }
            _ => {}
        }
    }
}

impl App {
    fn open(
        &mut self,
        event_loop: &ActiveEventLoop,
        id: u64,
        spec: DisplaySpec,
        shared: Arc<FrameSlot>,
    ) -> Result<(), String> {
        let instance = self
            .instance
            .get_or_insert_with(|| {
                wgpu::Instance::new(wgpu::InstanceDescriptor::new_with_display_handle(Box::new(
                    event_loop.owned_display_handle(),
                )))
            })
            .clone();

        // The displays in the Displays extension's order (left to right, then top to bottom). An index the
        // machine no longer has falls back to the primary monitor, so a saved output still opens.
        let mut monitors: Vec<_> = event_loop.available_monitors().collect();
        monitors.sort_by_key(|monitor| {
            let position = monitor.position();
            (position.x, position.y)
        });
        let monitor = monitors
            .get(spec.display as usize)
            .cloned()
            .or_else(|| event_loop.primary_monitor());

        let mut attributes = Window::default_attributes().with_title(spec.title_text());
        // A window appears once its surface is ready (no white flash). A full-screen window is shown as it
        // is created: a hidden NSWindow can enter the full-screen space without the transition completing.
        let hidden = spec.mode == DisplayMode::Window;
        attributes = match spec.mode {
            DisplayMode::Fullscreen => {
                attributes.with_fullscreen(Some(Fullscreen::Borderless(monitor.clone())))
            }
            DisplayMode::Window => {
                let width = spec.width.unwrap_or(1280);
                let height = spec.height.unwrap_or(720);
                let attributes = attributes
                    .with_visible(false)
                    .with_inner_size(winit::dpi::LogicalSize::new(width, height));
                match monitor {
                    Some(monitor) => attributes.with_position(monitor.position()),
                    None => attributes,
                }
            }
        };
        let window = Arc::new(
            event_loop
                .create_window(attributes)
                .map_err(|err| format!("cannot create the window: {err}"))?,
        );
        let surface = instance
            .create_surface(window.clone())
            .map_err(|err| format!("cannot create the window surface: {err}"))?;

        if self.gpu.is_none() {
            let adapter =
                pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
                    power_preference: wgpu::PowerPreference::HighPerformance,
                    compatible_surface: Some(&surface),
                    ..Default::default()
                }))
                .map_err(|err| format!("no GPU adapter for the window: {err}"))?;
            let (device, queue) =
                pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor::default()))
                    .map_err(|err| format!("no GPU device for the window: {err}"))?;
            self.gpu = Some(Gpu {
                adapter,
                device,
                queue,
            });
        }
        let gpu = self.gpu.as_ref().expect("just created");

        let state = WindowState::new(gpu, surface, window.clone(), shared)?;
        self.windows.insert(id, state);
        if hidden {
            window.set_visible(true);
        }
        window.request_redraw();
        Ok(())
    }
}

/// One window: its surface, the shader that draws the video texture, and the last frame size.
struct WindowState {
    window: Arc<Window>,
    surface: wgpu::Surface<'static>,
    config: wgpu::SurfaceConfiguration,
    pipeline: wgpu::RenderPipeline,
    layout: wgpu::BindGroupLayout,
    sampler: wgpu::Sampler,
    texture: Option<wgpu::Texture>,
    binding: Option<wgpu::BindGroup>,
    video_size: (u32, u32),
    texture_format: wgpu::TextureFormat,
    /// The caps and VideoInfo of the last frame: a resolution change extracts the info again, a steady stream
    /// reuses it (VideoInfo::from_caps walks the caps on every frame otherwise).
    last_caps: Option<gst::Caps>,
    video_info: Option<gst_video::VideoInfo>,
    /// Scratch rows for frames whose stride is not 256-byte aligned: reused, so an unaligned resolution does
    /// not allocate a buffer per frame.
    scratch: Vec<u8>,
    shared: Arc<FrameSlot>,
}

impl WindowState {
    fn new(
        gpu: &Gpu,
        surface: wgpu::Surface<'static>,
        window: Arc<Window>,
        shared: Arc<FrameSlot>,
    ) -> Result<Self, String> {
        let size = window.inner_size();
        let width = size.width.max(1);
        let height = size.height.max(1);
        let mut config = surface
            .get_default_config(&gpu.adapter, width, height)
            .ok_or_else(|| "the window surface has no supported format".to_string())?;
        // Live video: Fifo is always supported and paces presentation against the monitor.
        config.present_mode = wgpu::PresentMode::Fifo;
        config.desired_maximum_frame_latency = 2;
        surface.configure(&gpu.device, &config);

        let shader = gpu
            .device
            .create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("screen-shader"),
                source: wgpu::ShaderSource::Wgsl(SHADER.into()),
            });
        let layout = gpu
            .device
            .create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("screen-bind-group-layout"),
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
                ],
            });
        let pipeline_layout = gpu
            .device
            .create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("screen-pipeline-layout"),
                bind_group_layouts: &[Some(&layout)],
                immediate_size: 0,
            });
        let pipeline = gpu
            .device
            .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("screen-pipeline"),
                layout: Some(&pipeline_layout),
                vertex: wgpu::VertexState {
                    module: &shader,
                    entry_point: Some("vs"),
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                    buffers: &[],
                },
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                fragment: Some(wgpu::FragmentState {
                    module: &shader,
                    entry_point: Some("fs"),
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: config.format,
                        blend: None,
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                }),
                multiview_mask: None,
                cache: None,
            });
        let sampler = gpu.device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("screen-sampler"),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            address_mode_w: wgpu::AddressMode::ClampToEdge,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Nearest,
            ..Default::default()
        });
        Ok(Self {
            window,
            surface,
            config,
            pipeline,
            layout,
            sampler,
            texture: None,
            binding: None,
            video_size: (0, 0),
            texture_format: wgpu::TextureFormat::Rgba8UnormSrgb,
            last_caps: None,
            video_info: None,
            scratch: Vec::new(),
            shared,
        })
    }

    /// Draws the newest frame (or the last texture, or black) letterboxed on the window.
    fn redraw(&mut self, gpu: &Gpu) {
        let frame = match self.surface.get_current_texture() {
            wgpu::CurrentSurfaceTexture::Success(frame)
            | wgpu::CurrentSurfaceTexture::Suboptimal(frame) => frame,
            wgpu::CurrentSurfaceTexture::Lost | wgpu::CurrentSurfaceTexture::Outdated => {
                self.surface.configure(&gpu.device, &self.config);
                return;
            }
            wgpu::CurrentSurfaceTexture::Timeout | wgpu::CurrentSurfaceTexture::Occluded => return,
            wgpu::CurrentSurfaceTexture::Validation => {
                tracing::warn!("the screen output surface reported a validation error");
                return;
            }
        };
        let sample = self
            .shared
            .latest
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        if let Some(sample) = sample
            && let Err(err) = self.upload(gpu, &sample)
        {
            tracing::warn!(%err, "cannot upload a screen frame");
        }

        let view = frame
            .texture
            .create_view(&wgpu::TextureViewDescriptor::default());
        let mut encoder = gpu
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("screen-frame"),
            });
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("screen"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            if let Some(binding) = &self.binding {
                let (video_width, video_height) = self.video_size;
                let (window_width, window_height) = (self.config.width, self.config.height);
                let scale = (window_width as f32 / video_width as f32)
                    .min(window_height as f32 / video_height as f32);
                // Floor, so rounding can never put a viewport edge past the surface (a validation error).
                let width = (video_width as f32 * scale)
                    .floor()
                    .clamp(1.0, window_width as f32);
                let height = (video_height as f32 * scale)
                    .floor()
                    .clamp(1.0, window_height as f32);
                let x = ((window_width as f32 - width) / 2.0).floor().max(0.0);
                let y = ((window_height as f32 - height) / 2.0).floor().max(0.0);
                pass.set_viewport(x, y, width, height, 0.0, 1.0);
                pass.set_pipeline(&self.pipeline);
                pass.set_bind_group(0, binding, &[]);
                pass.draw(0..3, 0..1);
            }
        }
        gpu.queue.submit(Some(encoder.finish()));
        gpu.queue.present(frame);
    }

    /// Copies one sample into the video texture, making the texture and its bind group when the size or the
    /// pixel format changed. Only RGBA and BGRA are accepted: playout fixes the appsink caps to RGBA, and
    /// the alpha channel is premultiplied over the window's black background.
    fn upload(&mut self, gpu: &Gpu, sample: &gst::Sample) -> anyhow::Result<()> {
        let caps = sample.caps().context("the frame has no caps")?;
        if self.last_caps.as_ref().map(|caps| caps.as_ref()) != Some(caps) {
            self.video_info = Some(
                gst_video::VideoInfo::from_caps(caps).context("the frame caps are not video")?,
            );
            self.last_caps = Some(caps.to_owned());
        }
        let info = self.video_info.as_ref().expect("cached above");
        let format = info.format();
        let srgb = matches!(
            self.config.format,
            wgpu::TextureFormat::Rgba8UnormSrgb | wgpu::TextureFormat::Bgra8UnormSrgb
        );
        let texture_format = match (format, srgb) {
            (gst_video::VideoFormat::Rgba, true) => wgpu::TextureFormat::Rgba8UnormSrgb,
            (gst_video::VideoFormat::Rgba, false) => wgpu::TextureFormat::Rgba8Unorm,
            (gst_video::VideoFormat::Bgra, true) => wgpu::TextureFormat::Bgra8UnormSrgb,
            (gst_video::VideoFormat::Bgra, false) => wgpu::TextureFormat::Bgra8Unorm,
            (other, _) => bail!("a screen frame is {other:?}, not RGBA or BGRA"),
        };
        let size = (info.width(), info.height());
        ensure!(size.0 > 0 && size.1 > 0, "a screen frame has no size");
        if self.binding.is_none()
            || self.video_size != size
            || self.texture_format != texture_format
        {
            let texture = gpu.device.create_texture(&wgpu::TextureDescriptor {
                label: Some("screen-frame"),
                size: wgpu::Extent3d {
                    width: size.0,
                    height: size.1,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: texture_format,
                usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
            });
            let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
            self.binding = Some(gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("screen-frame"),
                layout: &self.layout,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::Sampler(&self.sampler),
                    },
                ],
            }));
            self.texture = Some(texture);
            self.video_size = size;
            self.texture_format = texture_format;
        }

        let buffer = sample.buffer().context("the frame has no buffer")?;
        let mapped = buffer
            .map_readable()
            .context("the frame cannot be mapped")?;
        let stride = *info.stride().first().context("the frame has no stride")? as usize;
        let row = size.0 as usize * 4;
        ensure!(
            stride >= row,
            "the frame stride {stride} is shorter than its {row}-byte row"
        );
        ensure!(
            mapped.len() >= stride * (size.1 as usize - 1) + row,
            "the frame buffer is shorter than its picture"
        );
        // copy_buffer_to_texture wants 256-byte rows; GStreamer's stride often is (1920×4 = 7680) but not
        // for every width. Pad on the CPU when it is not, into the window's scratch buffer (so a steady
        // unaligned resolution allocates nothing per frame).
        let padded = row.next_multiple_of(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT as usize);
        let data: &[u8] = if stride == padded {
            &mapped[..padded * size.1 as usize]
        } else {
            let needed = padded * size.1 as usize;
            if self.scratch.len() != needed {
                self.scratch.resize(needed, 0);
            }
            for y in 0..size.1 as usize {
                let start = y * stride;
                self.scratch[y * padded..y * padded + row]
                    .copy_from_slice(&mapped[start..start + row]);
            }
            &self.scratch[..needed]
        };
        gpu.queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: self
                    .texture
                    .as_ref()
                    .expect("the frame texture was just made"),
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            data,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(padded as u32),
                rows_per_image: Some(size.1),
            },
            wgpu::Extent3d {
                width: size.0,
                height: size.1,
                depth_or_array_layers: 1,
            },
        );
        Ok(())
    }
}

const SHADER: &str = r#"
struct VsOut {
    @builtin(position) position: vec4f,
    @location(0) uv: vec2f,
};

@group(0) @binding(0) var frame: texture_2d<f32>;
@group(0) @binding(1) var frame_sampler: sampler;

@vertex
fn vs(@builtin(vertex_index) index: u32) -> VsOut {
    var positions = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
    var uvs = array<vec2f, 3>(vec2f(0.0, 1.0), vec2f(2.0, 1.0), vec2f(0.0, -1.0));
    var out: VsOut;
    out.position = vec4f(positions[index], 0.0, 1.0);
    out.uv = uvs[index];
    return out;
}

@fragment
fn fs(in: VsOut) -> @location(0) vec4f {
    // The window is the final display over black: premultiply transparent source pixels so a clean-feed
    // range shows black where nothing paints instead of its un-premultiplied colour.
    let c = textureSample(frame, frame_sampler, in.uv);
    return vec4f(c.rgb * c.a, 1.0);
}
"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_display_spec_defaults_to_the_first_monitor_in_fullscreen() {
        let spec: DisplaySpec = serde_json::from_value(serde_json::json!({})).unwrap();
        assert_eq!(spec.mode, DisplayMode::Fullscreen);
        assert_eq!(spec.display, 0);
        assert_eq!(spec.width, None);
        assert_eq!(spec.title_text(), "Studio Hub playout");
        let windowed: DisplaySpec = serde_json::from_value(serde_json::json!({
            "mode": "window", "display": 2, "width": 1024, "height": 576, "title": "Wall"
        }))
        .unwrap();
        assert_eq!(windowed.mode, DisplayMode::Window);
        assert_eq!(
            (windowed.display, windowed.width, windowed.height),
            (2, Some(1024), Some(576))
        );
        assert_eq!(windowed.title_text(), "Wall");
        // An unknown mode is a spec error, never a silently full-screen window.
        assert!(
            serde_json::from_value::<DisplaySpec>(serde_json::json!({ "mode": "kiosk" })).is_err()
        );
    }

    #[test]
    fn display_sizes_and_titles_are_checked_before_a_window_opens() {
        let spec = |over: serde_json::Value| {
            let mut value = serde_json::json!({});
            value
                .as_object_mut()
                .unwrap()
                .extend(over.as_object().unwrap().clone());
            serde_json::from_value::<DisplaySpec>(value).unwrap()
        };
        assert!(
            spec(serde_json::json!({ "width": 1024 }))
                .validate("sink")
                .is_ok()
        );
        assert!(
            spec(serde_json::json!({ "width": 8 }))
                .validate("sink")
                .is_err()
        );
        assert!(
            spec(serde_json::json!({ "height": 8000 }))
                .validate("sink")
                .is_err()
        );
        assert!(
            spec(serde_json::json!({ "title": "x".repeat(201) }))
                .validate("sink")
                .is_err()
        );
    }

    #[test]
    fn a_display_belongs_to_an_appsink_only() {
        gst::init().unwrap();
        let element = gst::ElementFactory::make("fakesink").build().unwrap();
        let spec = DisplaySpec {
            mode: DisplayMode::Window,
            display: 0,
            width: None,
            height: None,
            title: None,
        };
        let err = attach("sink", &element, &spec)
            .err()
            .expect("a display is not valid on a fakesink")
            .to_string();
        assert!(err.contains("appsink"), "{err}");
    }
}
