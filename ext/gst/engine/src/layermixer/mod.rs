//! `layermixer` (PLAYOUT §2.4, T17 phase-2 scope): a `VideoAggregator` subclass that mixes its layers
//! with wgpu.
//!
//! **Pads.** Request sink pads `sink_%u` take RGBA, BGRA, NV12 or I420 at any size in system memory
//! (YUV is converted in the shader with the pad's colorimetry). The src pad outputs RGBA or NV12 at the
//! size and rate a downstream capsfilter sets (without one: the largest input and the best input rate,
//! the `VideoAggregator` default fixation).
//!
//! **Element properties:** `background` (`0xRRGGBBAA`, default opaque black), `adapter` (`auto`,
//! `software` or an adapter name; read when the element starts), `adapter-info` (read-only JSON
//! `{ backend, adapter, software }`: the running device, or what `adapter` resolves to before start,
//! `null` when nothing matches), and the inherited `force-live` and `latency`.
//!
//! **Pad properties** (doubles are fractions of the output frame unless noted):
//!
//! - identity: `layer` (z-order, bottom first; pads of one layer draw in pad order), `side` (`a`|`b`);
//! - transform: `x`, `y`, `width`, `height`, `anchor-x`, `anchor-y`, `rotation` (degrees, clockwise).
//!   The source fills a `width` × `height` box whose point (`anchor-x`, `anchor-y`) (box fractions) sits
//!   at (`x`, `y`); the box turns about that point. Defaults: the full frame;
//! - crop: `crop-left`, `crop-top`, `crop-right`, `crop-bottom`: the fraction of the source removed at
//!   each edge (source space). The rest keeps its place in the box: a crop masks, it does not stretch;
//! - look: `opacity` × `visibility`, `blend` (`normal`, `add`, `multiply`, `screen`);
//! - key: `key-mode` `alpha` (default: the source's own alpha) or `none` (the source is opaque);
//! - transition, on the `a` pad: `transition-style` (`cut`, `mix`, `dip`), `transition-position`
//!   (0 = a only, 1 = b only), `transition-color` (`0xRRGGBBAA`, default opaque black).
//!
//! **Layers and transitions.** Each layer is built as one image, `wa·A + wb·B + wc·C` in premultiplied
//! colour (A and B are its `a` and `b` pads with their own transform, crop, key and opacity, C is the dip
//! colour over the whole frame), with the weights of `math::transition_weights`: cut shows `a` until
//! the position reaches 1; mix weighs `1 − p` and `p`; dip fades `a` into the colour over the first half
//! (`wa = 1 − 2p`, `wc = 2p`) and `b` out of it over the second (`wc = 2 − 2p`, `wb = 2p − 1`). The
//! image is then composited on the layers below with the blend of the layer's `a` pad (of its first pad
//! when it has no `a` pad). A layer without an `a` pad has no transition, so its `b` pads are not shown.
//!
//! **Tweens.** The action signal `tween(pad, property, to, start, duration, easing) -> bool` animates a
//! double pad property from its value at the time of the call to `to`, from running time `start` (ns)
//! for `duration` ns with one of the 41 easings (`crate::easing`; an unknown name is linear). Every
//! output frame evaluates the active tweens at its own running time (the output buffer's PTS in the
//! src segment), clamps the value to the property's range, and stores it on the pad. A new tween of the
//! same pad property replaces the old one; setting the property directly cancels it. It returns false
//! for an unknown pad or a property that is not a tweenable double.

mod gpu;
pub mod math;

#[cfg(test)]
mod tests;

use std::sync::{LazyLock, Mutex, OnceLock};

use gst::prelude::*;
use gst::subclass::prelude::*;
use gst_base::prelude::*;
use gst_base::subclass::prelude::*;
use gst_video::prelude::*;
use gst_video::subclass::prelude::*;
use gstreamer as gst;
use gstreamer_base as gst_base;
use gstreamer_video as gst_video;

use crate::easing;
use math::{Blend, Crop, KeyMode, Side, Transform, TransitionStyle, Tween};

static CAT: LazyLock<gst::DebugCategory> = LazyLock::new(|| {
    gst::DebugCategory::new(
        "layermixer",
        gst::DebugColorFlags::empty(),
        Some("wgpu layer mixer"),
    )
});

/// Registers the element statically in this process (no plugin), like the linked Rust plugins.
pub fn register() -> Result<(), glib::BoolError> {
    gst::Element::register(
        None,
        "layermixer",
        gst::Rank::NONE,
        LayerMixer::static_type(),
    )
}

/// The double pad properties: name, minimum, maximum, default, description. These are the ones the
/// `tween` signal animates.
const DOUBLES: &[(&str, f64, f64, f64, &str)] = &[
    ("x", -16.0, 16.0, 0.0, "Anchor position x (output fraction)"),
    ("y", -16.0, 16.0, 0.0, "Anchor position y (output fraction)"),
    (
        "width",
        -16.0,
        16.0,
        1.0,
        "Box width (output fraction; negative mirrors)",
    ),
    (
        "height",
        -16.0,
        16.0,
        1.0,
        "Box height (output fraction; negative mirrors)",
    ),
    ("anchor-x", -16.0, 16.0, 0.0, "Anchor x (box fraction)"),
    ("anchor-y", -16.0, 16.0, 0.0, "Anchor y (box fraction)"),
    (
        "rotation",
        -36000.0,
        36000.0,
        0.0,
        "Rotation about the anchor (degrees, clockwise)",
    ),
    (
        "crop-left",
        0.0,
        1.0,
        0.0,
        "Fraction of the source removed at the left",
    ),
    (
        "crop-top",
        0.0,
        1.0,
        0.0,
        "Fraction of the source removed at the top",
    ),
    (
        "crop-right",
        0.0,
        1.0,
        0.0,
        "Fraction of the source removed at the right",
    ),
    (
        "crop-bottom",
        0.0,
        1.0,
        0.0,
        "Fraction of the source removed at the bottom",
    ),
    ("opacity", 0.0, 1.0, 1.0, "Opacity"),
    (
        "visibility",
        0.0,
        1.0,
        1.0,
        "Visibility (multiplied with opacity)",
    ),
    (
        "transition-position",
        0.0,
        1.0,
        0.0,
        "Transition position on the a pad (0 = a only, 1 = b only)",
    ),
];

/// The settings of one sink pad.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PadSettings {
    pub layer: u32,
    pub side: Side,
    pub transform: Transform,
    pub crop: Crop,
    pub opacity: f64,
    pub visibility: f64,
    pub blend: Blend,
    pub key_mode: KeyMode,
    pub transition_style: TransitionStyle,
    pub transition_position: f64,
    pub transition_color: u32,
}

impl Default for PadSettings {
    fn default() -> Self {
        Self {
            layer: 0,
            side: Side::A,
            transform: Transform::default(),
            crop: Crop::default(),
            opacity: 1.0,
            visibility: 1.0,
            blend: Blend::Normal,
            key_mode: KeyMode::Alpha,
            transition_style: TransitionStyle::Cut,
            transition_position: 0.0,
            transition_color: 0x0000_00ff,
        }
    }
}

impl PadSettings {
    fn double(&mut self, name: &str) -> Option<&mut f64> {
        Some(match name {
            "x" => &mut self.transform.x,
            "y" => &mut self.transform.y,
            "width" => &mut self.transform.width,
            "height" => &mut self.transform.height,
            "anchor-x" => &mut self.transform.anchor_x,
            "anchor-y" => &mut self.transform.anchor_y,
            "rotation" => &mut self.transform.rotation,
            "crop-left" => &mut self.crop.left,
            "crop-top" => &mut self.crop.top,
            "crop-right" => &mut self.crop.right,
            "crop-bottom" => &mut self.crop.bottom,
            "opacity" => &mut self.opacity,
            "visibility" => &mut self.visibility,
            "transition-position" => &mut self.transition_position,
            _ => return None,
        })
    }

    /// The value of a double property, None when `name` is not one.
    pub fn get_double(&self, name: &str) -> Option<f64> {
        let mut copy = *self;
        copy.double(name).map(|v| *v)
    }

    /// Sets a double property, clamped to its range; false when `name` is not one.
    pub fn set_double(&mut self, name: &str, value: f64) -> bool {
        let Some((_, min, max, _, _)) = DOUBLES.iter().find(|d| d.0 == name) else {
            return false;
        };
        match self.double(name) {
            Some(slot) if value.is_finite() => {
                *slot = value.clamp(*min, *max);
                true
            }
            _ => false,
        }
    }
}

mod pad_imp {
    use super::*;

    #[derive(Default)]
    pub struct LayerMixerPad {
        pub settings: Mutex<PadSettings>,
    }

    #[glib::object_subclass]
    impl ObjectSubclass for LayerMixerPad {
        const NAME: &'static str = "GstLayerMixerPad";
        type Type = super::LayerMixerPad;
        type ParentType = gst_video::VideoAggregatorPad;
    }

    impl ObjectImpl for LayerMixerPad {
        fn properties() -> &'static [glib::ParamSpec] {
            static PROPERTIES: OnceLock<Vec<glib::ParamSpec>> = OnceLock::new();
            PROPERTIES.get_or_init(|| {
                let mut props = vec![
                    glib::ParamSpecUInt::builder("layer")
                        .blurb("Z-order of the layer (bottom first)")
                        .default_value(0)
                        .mutable_playing()
                        .build(),
                    glib::ParamSpecEnum::builder_with_default("side", Side::A)
                        .blurb("Side of the layer: b is the incoming side of a transition")
                        .mutable_playing()
                        .build(),
                    glib::ParamSpecEnum::builder_with_default("blend", Blend::Normal)
                        .blurb("Blend mode with the layers below")
                        .mutable_playing()
                        .build(),
                    glib::ParamSpecEnum::builder_with_default("key-mode", KeyMode::Alpha)
                        .blurb("Key: none (opaque) or alpha (the source's own alpha)")
                        .mutable_playing()
                        .build(),
                    glib::ParamSpecEnum::builder_with_default(
                        "transition-style",
                        TransitionStyle::Cut,
                    )
                    .blurb("Transition style (on the a pad)")
                    .mutable_playing()
                    .build(),
                    glib::ParamSpecUInt::builder("transition-color")
                        .blurb("Dip colour, 0xRRGGBBAA (on the a pad)")
                        .default_value(0x0000_00ff)
                        .mutable_playing()
                        .build(),
                ];
                for (name, min, max, default, blurb) in DOUBLES {
                    props.push(
                        glib::ParamSpecDouble::builder(name)
                            .blurb(blurb)
                            .minimum(*min)
                            .maximum(*max)
                            .default_value(*default)
                            .mutable_playing()
                            .controllable()
                            .build(),
                    );
                }
                props
            })
        }

        fn set_property(&self, _id: usize, value: &glib::Value, pspec: &glib::ParamSpec) {
            let name = pspec.name();
            // A direct write cancels a tween of the same property. The tween list is locked first,
            // as in the element's frame loop, so the two cannot interleave.
            let mixer = self.obj().parent().and_downcast::<super::LayerMixer>();
            let mut tweens = mixer.as_ref().map(|m| m.imp().tweens.lock().unwrap());
            if let Some(tweens) = tweens.as_mut() {
                let pad = self.obj().name();
                tweens.retain(|t| !(t.pad == pad.as_str() && t.property == name));
            }
            let mut s = self.settings.lock().unwrap();
            match name {
                "layer" => s.layer = value.get().expect("type checked upstream"),
                "side" => s.side = value.get().expect("type checked upstream"),
                "blend" => s.blend = value.get().expect("type checked upstream"),
                "key-mode" => s.key_mode = value.get().expect("type checked upstream"),
                "transition-style" => {
                    s.transition_style = value.get().expect("type checked upstream")
                }
                "transition-color" => {
                    s.transition_color = value.get().expect("type checked upstream")
                }
                other => {
                    let v: f64 = value.get().expect("type checked upstream");
                    s.set_double(other, v);
                }
            }
        }

        fn property(&self, _id: usize, pspec: &glib::ParamSpec) -> glib::Value {
            let s = *self.settings.lock().unwrap();
            match pspec.name() {
                "layer" => s.layer.to_value(),
                "side" => s.side.to_value(),
                "blend" => s.blend.to_value(),
                "key-mode" => s.key_mode.to_value(),
                "transition-style" => s.transition_style.to_value(),
                "transition-color" => s.transition_color.to_value(),
                other => s.get_double(other).unwrap_or_default().to_value(),
            }
        }
    }

    impl GstObjectImpl for LayerMixerPad {}
    impl PadImpl for LayerMixerPad {}
    impl AggregatorPadImpl for LayerMixerPad {}
    impl VideoAggregatorPadImpl for LayerMixerPad {}
}

glib::wrapper! {
    /// A sink pad of `layermixer` with the §2.4 pad properties.
    pub struct LayerMixerPad(ObjectSubclass<pad_imp::LayerMixerPad>)
        @extends gst_video::VideoAggregatorPad, gst_base::AggregatorPad, gst::Pad, gst::Object;
}

impl LayerMixerPad {
    /// A copy of the pad's current settings.
    pub fn settings(&self) -> PadSettings {
        *self.imp().settings.lock().unwrap()
    }
}

/// The numeric part of a pad name (`sink_12` → 12): the order of pads within a layer.
fn pad_serial(name: &str) -> u32 {
    name.rsplit('_')
        .next()
        .and_then(|s| s.parse().ok())
        .unwrap_or(u32::MAX)
}

/// The Kr/Kb and range of a colorimetry (BT.709 when the matrix is not a YUV one).
fn matrix_of(colorimetry: &gst_video::VideoColorimetry) -> (f64, f64, bool) {
    let (kr, kb) = colorimetry.matrix().kr_kb().unwrap_or((0.2126, 0.0722));
    let full = colorimetry.range() == gst_video::VideoColorRange::Range0_255;
    (kr, kb, full)
}

fn f32x4(v: [f64; 4]) -> [f32; 4] {
    v.map(|x| x as f32)
}

fn rows(m: [[f64; 4]; 3]) -> [[f32; 4]; 3] {
    m.map(f32x4)
}

mod imp {
    use super::*;

    pub struct ElementSettings {
        pub background: u32,
        pub adapter: String,
    }

    impl Default for ElementSettings {
        fn default() -> Self {
            Self {
                background: 0x0000_00ff,
                adapter: "auto".to_string(),
            }
        }
    }

    #[derive(Default)]
    pub struct LayerMixer {
        pub settings: Mutex<ElementSettings>,
        pub tweens: Mutex<Vec<Tween>>,
        pub renderer: Mutex<Option<gpu::Renderer>>,
    }

    impl LayerMixer {
        /// The `tween` signal: see the module docs.
        pub fn add_tween(
            &self,
            pad: &str,
            property: &str,
            to: f64,
            start: u64,
            duration: u64,
            easing_name: &str,
        ) -> bool {
            let obj = self.obj();
            let Some(target) = obj.static_pad(pad).and_downcast::<LayerMixerPad>() else {
                gst::warning!(CAT, imp = self, "tween: no layermixer pad {pad:?}");
                return false;
            };
            if !to.is_finite() {
                return false;
            }
            if !easing::is_known(easing_name) {
                gst::warning!(
                    CAT,
                    imp = self,
                    "tween: unknown easing {easing_name:?}, using linear"
                );
            }
            let mut tweens = self.tweens.lock().unwrap();
            let Some(from) = target.settings().get_double(property) else {
                gst::warning!(
                    CAT,
                    imp = self,
                    "tween: {property:?} is not a tweenable pad property"
                );
                return false;
            };
            tweens.retain(|t| !(t.pad == pad && t.property == property));
            tweens.push(Tween {
                pad: pad.to_string(),
                property: property.to_string(),
                from,
                to,
                start,
                duration,
                easing: easing_name.to_string(),
            });
            true
        }

        /// Applies every active tween at running time `rt` and drops the finished ones (after they
        /// landed on their final value) and those of pads that are gone.
        fn apply_tweens(&self, rt: u64) {
            let obj = self.obj();
            let mut tweens = self.tweens.lock().unwrap();
            tweens.retain(|tween| {
                let Some(pad) = obj.static_pad(&tween.pad).and_downcast::<LayerMixerPad>() else {
                    return false;
                };
                match tween.at(rt) {
                    None => true,
                    Some((value, done)) => {
                        pad.imp()
                            .settings
                            .lock()
                            .unwrap()
                            .set_double(&tween.property, value);
                        !done
                    }
                }
            });
        }

        fn adapter_info(&self) -> String {
            if let Some(renderer) = self.renderer.lock().unwrap().as_ref() {
                return math::adapter_info_json(&renderer.adapter);
            }
            let selection = self.settings.lock().unwrap().adapter.clone();
            match gpu::resolve(&selection) {
                Ok(desc) => math::adapter_info_json(&desc),
                Err(_) => "null".to_string(),
            }
        }
    }

    #[glib::object_subclass]
    impl ObjectSubclass for LayerMixer {
        const NAME: &'static str = "GstLayerMixer";
        type Type = super::LayerMixer;
        type ParentType = gst_video::VideoAggregator;
    }

    impl ObjectImpl for LayerMixer {
        fn properties() -> &'static [glib::ParamSpec] {
            static PROPERTIES: OnceLock<Vec<glib::ParamSpec>> = OnceLock::new();
            PROPERTIES.get_or_init(|| {
                vec![
                    glib::ParamSpecUInt::builder("background")
                        .blurb("Background colour, 0xRRGGBBAA")
                        .default_value(0x0000_00ff)
                        .mutable_playing()
                        .build(),
                    glib::ParamSpecString::builder("adapter")
                        .blurb("GPU adapter: auto, software or an adapter name (read at start)")
                        .default_value(Some("auto"))
                        .mutable_ready()
                        .build(),
                    glib::ParamSpecString::builder("adapter-info")
                        .blurb("The adapter as JSON { backend, adapter, software }, or null")
                        .read_only()
                        .build(),
                ]
            })
        }

        fn signals() -> &'static [glib::subclass::Signal] {
            static SIGNALS: OnceLock<Vec<glib::subclass::Signal>> = OnceLock::new();
            SIGNALS.get_or_init(|| {
                vec![
                    glib::subclass::Signal::builder("tween")
                        .param_types([
                            String::static_type(),
                            String::static_type(),
                            f64::static_type(),
                            u64::static_type(),
                            u64::static_type(),
                            String::static_type(),
                        ])
                        .return_type::<bool>()
                        .action()
                        .class_handler(|args| {
                            let mixer = args[0].get::<super::LayerMixer>().ok()?;
                            let text = |i: usize| {
                                args[i]
                                    .get::<Option<String>>()
                                    .ok()
                                    .flatten()
                                    .unwrap_or_default()
                            };
                            let to = args[3].get::<f64>().unwrap_or(f64::NAN);
                            let start = args[4].get::<u64>().unwrap_or(0);
                            let duration = args[5].get::<u64>().unwrap_or(0);
                            let ok = mixer.imp().add_tween(
                                &text(1),
                                &text(2),
                                to,
                                start,
                                duration,
                                &text(6),
                            );
                            Some(ok.to_value())
                        })
                        .build(),
                ]
            })
        }

        fn set_property(&self, _id: usize, value: &glib::Value, pspec: &glib::ParamSpec) {
            let mut s = self.settings.lock().unwrap();
            match pspec.name() {
                "background" => s.background = value.get().expect("type checked upstream"),
                "adapter" => {
                    s.adapter = value
                        .get::<Option<String>>()
                        .expect("type checked upstream")
                        .unwrap_or_else(|| "auto".to_string())
                }
                _ => unreachable!(),
            }
        }

        fn property(&self, _id: usize, pspec: &glib::ParamSpec) -> glib::Value {
            match pspec.name() {
                "background" => self.settings.lock().unwrap().background.to_value(),
                "adapter" => self.settings.lock().unwrap().adapter.to_value(),
                "adapter-info" => self.adapter_info().to_value(),
                _ => unreachable!(),
            }
        }
    }

    impl GstObjectImpl for LayerMixer {}

    impl ElementImpl for LayerMixer {
        fn metadata() -> Option<&'static gst::subclass::ElementMetadata> {
            static METADATA: OnceLock<gst::subclass::ElementMetadata> = OnceLock::new();
            Some(METADATA.get_or_init(|| {
                gst::subclass::ElementMetadata::new(
                    "Layer mixer",
                    "Filter/Editor/Video/Compositor",
                    "Mixes layers with transforms, crops, blends and transitions on the GPU (wgpu)",
                    "Studio Hub",
                )
            }))
        }

        fn pad_templates() -> &'static [gst::PadTemplate] {
            static TEMPLATES: OnceLock<Vec<gst::PadTemplate>> = OnceLock::new();
            TEMPLATES.get_or_init(|| {
                let caps = |formats: &[&str]| {
                    gst::Caps::builder("video/x-raw")
                        .field("format", gst::List::new(formats.iter().copied()))
                        .field("width", gst::IntRange::<i32>::new(1, 16384))
                        .field("height", gst::IntRange::<i32>::new(1, 16384))
                        .field(
                            "framerate",
                            gst::FractionRange::new(
                                gst::Fraction::new(0, 1),
                                gst::Fraction::new(i32::MAX, 1),
                            ),
                        )
                        .build()
                };
                vec![
                    gst::PadTemplate::with_gtype(
                        "sink_%u",
                        gst::PadDirection::Sink,
                        gst::PadPresence::Request,
                        &caps(&["RGBA", "BGRA", "NV12", "I420"]),
                        LayerMixerPad::static_type(),
                    )
                    .expect("sink template"),
                    gst::PadTemplate::with_gtype(
                        "src",
                        gst::PadDirection::Src,
                        gst::PadPresence::Always,
                        &caps(&["RGBA", "NV12"]),
                        gst_base::AggregatorPad::static_type(),
                    )
                    .expect("src template"),
                ]
            })
        }
    }

    impl AggregatorImpl for LayerMixer {
        fn start(&self) -> Result<(), gst::ErrorMessage> {
            self.parent_start()?;
            let selection = self.settings.lock().unwrap().adapter.clone();
            let renderer = gpu::Renderer::new(&selection).map_err(|err| {
                gst::error_msg!(
                    gst::ResourceError::NotFound,
                    ["layermixer: adapter {selection:?}: {err}"]
                )
            })?;
            gst::info!(
                CAT,
                imp = self,
                "rendering on {}",
                math::adapter_info_json(&renderer.adapter)
            );
            *self.renderer.lock().unwrap() = Some(renderer);
            Ok(())
        }

        fn stop(&self) -> Result<(), gst::ErrorMessage> {
            *self.renderer.lock().unwrap() = None;
            self.tweens.lock().unwrap().clear();
            self.parent_stop()
        }

        /// Sink pads take every template format: the base class would narrow them to the src template.
        fn sink_query(&self, pad: &gst_base::AggregatorPad, query: &mut gst::QueryRef) -> bool {
            match query.view_mut() {
                gst::QueryViewMut::Caps(q) => {
                    let template = pad.pad_template_caps();
                    let caps = match q.filter() {
                        Some(filter) => {
                            filter.intersect_with_mode(&template, gst::CapsIntersectMode::First)
                        }
                        None => template,
                    };
                    q.set_result(&caps);
                    true
                }
                gst::QueryViewMut::AcceptCaps(q) => {
                    let ok = q.caps().can_intersect(&pad.pad_template_caps());
                    q.set_result(ok);
                    true
                }
                _ => self.parent_sink_query(pad, query),
            }
        }
    }

    impl VideoAggregatorImpl for LayerMixer {
        fn update_caps(&self, caps: &gst::Caps) -> Result<gst::Caps, gst::LoggableError> {
            // What downstream allows (its order first), limited to RGBA/NV12; the size and rate are
            // fixated by the base class (downstream's values, else the best input).
            let template = self.obj().src_pad().pad_template_caps();
            let out = caps.intersect_with_mode(&template, gst::CapsIntersectMode::First);
            if out.is_empty() {
                return Err(gst::loggable_error!(
                    CAT,
                    "downstream accepts neither RGBA nor NV12"
                ));
            }
            Ok(out)
        }

        fn aggregate_frames(
            &self,
            token: &gst_video::subclass::AggregateFramesToken,
            outbuf: &mut gst::BufferRef,
        ) -> Result<gst::FlowSuccess, gst::FlowError> {
            let obj = self.obj();

            // The frame's running time drives the tweens.
            let segment = obj.src_pad().segment();
            let running_time = outbuf.pts().and_then(|pts| {
                segment
                    .downcast_ref::<gst::ClockTime>()
                    .and_then(|s| s.to_running_time(pts))
            });
            if let Some(rt) = running_time {
                self.apply_tweens(rt.nseconds());
            }

            let out_info = obj.video_info().ok_or(gst::FlowError::NotNegotiated)?;
            let (w, h) = (out_info.width(), out_info.height());
            let (fw, fh) = (f64::from(w), f64::from(h));

            // Every pad with its settings and, when it has one, its current frame.
            struct Entry<'a> {
                name: String,
                settings: PadSettings,
                frame: Option<(gst_video::VideoFrameRef<&'a gst::BufferRef>, gpu::InFormat)>,
            }
            let mut entries: Vec<Entry<'_>> = Vec::new();
            for pad in obj.sink_pads() {
                let Ok(pad) = pad.downcast::<LayerMixerPad>() else {
                    continue;
                };
                let frame = if pad.has_current_buffer(token) {
                    pad.prepared_frame(token).and_then(|frame| {
                        let format = match frame.format() {
                            gst_video::VideoFormat::Rgba => gpu::InFormat::Rgba,
                            gst_video::VideoFormat::Bgra => gpu::InFormat::Bgra,
                            gst_video::VideoFormat::Nv12 => gpu::InFormat::Nv12,
                            gst_video::VideoFormat::I420 => gpu::InFormat::I420,
                            _ => return None,
                        };
                        Some((frame, format))
                    })
                } else {
                    None
                };
                entries.push(Entry {
                    name: pad.name().to_string(),
                    settings: pad.settings(),
                    frame,
                });
            }
            entries.sort_by_key(|e| (e.settings.layer, e.settings.side, pad_serial(&e.name)));

            let mut layers: Vec<gpu::Layer<'_>> = Vec::new();
            let mut i = 0;
            while i < entries.len() {
                let layer_no = entries[i].settings.layer;
                let end = entries[i..]
                    .iter()
                    .position(|e| e.settings.layer != layer_no)
                    .map_or(entries.len(), |n| i + n);
                let group = &entries[i..end];
                i = end;

                let lead = group.iter().find(|e| e.settings.side == Side::A);
                let (style, position, color) = lead.map_or((TransitionStyle::Cut, 0.0, 0), |e| {
                    (
                        e.settings.transition_style,
                        e.settings.transition_position,
                        e.settings.transition_color,
                    )
                });
                let weights = math::transition_weights(style, position);
                let blend = lead.unwrap_or(&group[0]).settings.blend;

                let mut parts = Vec::new();
                for entry in group {
                    let weight = match entry.settings.side {
                        Side::A => weights.a,
                        Side::B => weights.b,
                    };
                    let s = &entry.settings;
                    let alpha = weight * s.opacity * s.visibility;
                    let Some((frame, format)) = &entry.frame else {
                        continue;
                    };
                    if alpha <= 0.0 {
                        continue;
                    }
                    let (Some(m), Some(crop)) = (
                        math::source_matrix(&s.transform, fw, fh),
                        math::crop_rect(&s.crop),
                    ) else {
                        continue;
                    };
                    let edge = math::edge_scale(&m, fw, fh);
                    let yuv = match format {
                        gpu::InFormat::Nv12 | gpu::InFormat::I420 => {
                            let (kr, kb, full) = matrix_of(&frame.info().colorimetry());
                            rows(math::yuv_to_rgb(kr, kb, full))
                        }
                        _ => [[0.0; 4]; 3],
                    };
                    let mut planes = Vec::new();
                    for plane in 0..frame.n_planes() {
                        let Ok(data) = frame.plane_data(plane) else {
                            continue;
                        };
                        planes.push(gpu::Plane {
                            data,
                            stride: frame.plane_stride()[plane as usize] as u32,
                        });
                    }
                    parts.push(gpu::Part::Side {
                        pad: entry.name.clone(),
                        format: *format,
                        width: frame.width(),
                        height: frame.height(),
                        planes,
                        params: gpu::Params {
                            m0: f32x4([m[0][0], m[0][1], m[0][2], 0.0]),
                            m1: f32x4([m[1][0], m[1][1], m[1][2], 0.0]),
                            m2: f32x4([m[2][0], m[2][1], m[2][2], 0.0]),
                            crop: f32x4(crop),
                            edge: f32x4([edge[0], edge[1], 0.0, 0.0]),
                            c0: yuv[0],
                            c1: yuv[1],
                            c2: yuv[2],
                            misc: [
                                alpha as f32,
                                gpu::Renderer::kind(*format),
                                if s.key_mode == KeyMode::Alpha {
                                    1.0
                                } else {
                                    0.0
                                },
                                0.0,
                            ],
                            ..gpu::Params::default()
                        },
                    });
                }
                if weights.color > 0.0 && lead.is_some() {
                    parts.push(gpu::Part::Color(gpu::Params {
                        color: f32x4(math::premultiplied(color)),
                        misc: [weights.color as f32, 3.0, 0.0, 0.0],
                        ..gpu::Params::default()
                    }));
                }
                if !parts.is_empty() {
                    layers.push(gpu::Layer {
                        parts,
                        blend: blend.id(),
                    });
                }
            }

            let background = f32x4(math::premultiplied(
                self.settings.lock().unwrap().background,
            ));
            let format = match out_info.format() {
                gst_video::VideoFormat::Rgba => gpu::OutFormat::Rgba,
                gst_video::VideoFormat::Nv12 => {
                    let (kr, kb, full) = matrix_of(&out_info.colorimetry());
                    gpu::OutFormat::Nv12(rows(math::rgb_to_yuv(kr, kb, full)))
                }
                _ => return Err(gst::FlowError::NotNegotiated),
            };

            let mut out_frame =
                gst_video::VideoFrameRef::from_buffer_ref_writable(outbuf, &out_info)
                    .map_err(|_| gst::FlowError::Error)?;
            let n_planes = out_frame.n_planes() as usize;
            let strides: Vec<usize> = out_frame.plane_stride()[..n_planes]
                .iter()
                .map(|s| *s as usize)
                .collect();
            let mut out: Vec<(&mut [u8], usize)> = out_frame
                .planes_data_mut()
                .into_iter()
                .take(n_planes)
                .zip(strides)
                .collect();

            let mut renderer = self.renderer.lock().unwrap();
            let Some(renderer) = renderer.as_mut() else {
                gst::element_imp_error!(self, gst::CoreError::Failed, ["no GPU device"]);
                return Err(gst::FlowError::Error);
            };
            let alive: Vec<String> = entries.iter().map(|e| e.name.clone()).collect();
            renderer.retain_pads(&alive);
            if let Err(err) = renderer.render(&layers, background, (w, h), format, &mut out) {
                gst::element_imp_error!(self, gst::ResourceError::Failed, ["layermixer: {err}"]);
                return Err(gst::FlowError::Error);
            }
            Ok(gst::FlowSuccess::Ok)
        }
    }
}

glib::wrapper! {
    /// The `layermixer` element.
    pub struct LayerMixer(ObjectSubclass<imp::LayerMixer>)
        @extends gst_video::VideoAggregator, gst_base::Aggregator, gst::Element, gst::Object;
}
