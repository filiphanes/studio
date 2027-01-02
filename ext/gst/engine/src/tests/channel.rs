use super::*;
use std::sync::atomic::{AtomicBool, Ordering};

fn channel_spec(layers: serde_json::Value) -> ChannelSpec {
    serde_json::from_value(serde_json::json!({
        "id": "main",
        "width": 320,
        "height": 180,
        "fps": "25/1",
        "sample_rate": 48000,
        "audio_channels": 2,
        "background": "#000000",
        "layers": layers
    }))
    .unwrap()
}

fn color(layer: u32, side: &str, value: &str) -> serde_json::Value {
    let mut layer_obj = serde_json::json!({
        "layer": layer,
        "front": "a",
    });
    layer_obj[side] = serde_json::json!({ "source": format!("color={value}") });
    layer_obj
}

fn has(pipeline: &gst::Pipeline, factory: &str) -> bool {
    pipeline
        .iterate_recurse()
        .into_iter()
        .flatten()
        .any(|element| element.factory().is_some_and(|f| f.name() == factory))
}

fn passthrough(element: &gst::Element) -> bool {
    use gst_base::prelude::BaseTransformExt;
    use gstreamer_base as gst_base;
    element
        .downcast_ref::<gst_base::BaseTransform>()
        .expect("a glshader is a base transform")
        .is_passthrough()
}

#[test]
fn the_mixed_picture_leaves_without_the_clock_and_the_sound_with_it() {
    gst::init().unwrap();
    let channel = Channel::new(&channel_spec(serde_json::json!([]))).unwrap();
    for (name, sync) in [("vout", false), ("aout", true)] {
        let sink = channel.pipeline().by_name(name).unwrap();
        assert_eq!(sink.property::<bool>("sync"), sync, "{name}");
    }
}

#[test]
fn a_channel_hot_plugs_and_releases_color_branches() {
    gst::init().unwrap();
    let spec = channel_spec(serde_json::json!([
        color(1, "a", "#ff0000"),
        color(2, "a", "#0000ff")
    ]));
    let mut channel = Channel::new(&spec).unwrap();
    assert!(has(channel.pipeline(), "glvideomixer"));
    assert!(has(channel.pipeline(), "glupload"));
    assert!(has(channel.pipeline(), "glcolorconvert"));
    assert!(
        passthrough(channel.vfx()),
        "the master FX pass bypasses itself with no effect"
    );
    assert!(
        passthrough(&channel.pipeline().by_name("wipe_1_a").unwrap()),
        "the resting wipe forwards the branch"
    );
    let mut fx = serde_json::json!({ "master-fx": "flash" })
        .as_object()
        .unwrap()
        .clone();
    crate::mixer::master_fx::apply(channel.vfx(), &fx, 0.0);
    assert!(!passthrough(channel.vfx()), "an effect renders");
    fx.insert("master-fx".into(), serde_json::json!("none"));
    crate::mixer::master_fx::apply(channel.vfx(), &fx, 0.0);
    assert!(passthrough(channel.vfx()), "none bypasses again");
    let wipe = channel.pipeline().by_name("wipe_1_a").unwrap();
    let mut mask = serde_json::json!({ "u_position": 0.5 })
        .as_object()
        .unwrap()
        .clone();
    crate::mixer::wipe::apply(&wipe, &mask, 0.0);
    assert!(!passthrough(&wipe), "a half reveal renders");
    mask.insert("u_position".into(), serde_json::json!(1.0));
    crate::mixer::wipe::apply(&wipe, &mask, 0.0);
    assert!(passthrough(&wipe), "the full reveal bypasses");
    assert_eq!(
        channel
            .pipeline()
            .by_name("mix")
            .unwrap()
            .sink_pads()
            .iter()
            .filter(|pad| pad.is_linked())
            .count(),
        3,
        "the background and two layers are mixed"
    );
    // A changed source replaces the branch (a new shader and a new pad), without touching the other.
    let next = channel_spec(serde_json::json!([
        color(1, "a", "#ff0000"),
        color(2, "a", "#00ff00"),
        color(3, "b", "#ffffff")
    ]));
    channel.reconcile(&next).unwrap();
    assert!(channel.branches.contains_key(&(2, Side::A)));
    assert!(channel.branches.contains_key(&(3, Side::B)));
    // Removing a layer releases its branch and layer bus.
    let fewer = channel_spec(serde_json::json!([color(1, "a", "#ff0000")]));
    channel.reconcile(&fewer).unwrap();
    assert_eq!(channel.branches.len(), 1);
    assert_eq!(channel.buses.len(), 1);
    channel.set_state(gst::State::Null).unwrap();
}

#[test]
fn a_front_swap_keeps_both_sides_attached() {
    gst::init().unwrap();
    let spec: ChannelSpec = serde_json::from_value(serde_json::json!({
        "id": "main",
        "width": 320,
        "height": 180,
        "fps": "25/1",
        "background": "#000000",
        "layers": [{
            "layer": 1,
            "front": "a",
            "a": { "source": "color=#ff0000" },
            "b": { "source": "color=#0000ff" }
        }]
    }))
    .unwrap();
    let mut channel = Channel::new(&spec).unwrap();
    let mix = channel.pipeline().by_name("mix").unwrap();
    assert!(mix.static_pad("sink_2").unwrap().is_linked());
    assert!(mix.static_pad("sink_3").unwrap().is_linked());
    let mut next = spec.clone();
    next.layers[0].front = Side::B;
    channel.reconcile(&next).unwrap();
    assert_eq!(channel.branches.len(), 2, "both sides stay hot-plugged");
    assert!(
        mix.static_pad("sink_2").unwrap().is_linked()
            && mix.static_pad("sink_3").unwrap().is_linked(),
        "a TAKE is a property update, not a relink"
    );
    channel.set_state(gst::State::Null).unwrap();
}

/// The branch is `glupload ! glcolorconvert ! glshader`: every format a producer tail may publish reaches
/// the mixer as it is, and the channel contains no CPU `videoconvert`. A real
/// producer publishes each format; the probe on the branch's uploader reads the caps it negotiated.
#[test]
fn every_producer_pixel_format_reaches_the_mixer_without_a_cpu_convert() {
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};

    gst::init().unwrap();
    for format in ["RGBA", "BGRA", "NV12", "I420"] {
        let id = format!("in=fmt-{}", format.to_ascii_lowercase());
        let producer = gst::parse::launch(&format!(
            "videotestsrc is-live=true ! video/x-raw,format={format},width=160,height=90,framerate=25/1 \
             ! queue ! intersink producer-name=prod={id}=v"
        ))
        .unwrap()
        .downcast::<gst::Pipeline>()
        .unwrap();
        let spec = channel_spec(serde_json::json!([{
            "layer": 1,
            "front": "a",
            "a": { "source": format!("prod={id}"), "audio": false }
        }]));
        let channel = Channel::new(&spec).unwrap();
        assert!(
            !has(channel.pipeline(), "videoconvert"),
            "{format}: the channel must not convert a producer on the CPU"
        );
        let upload = channel
            .pipeline()
            .by_name("glup_1_a")
            .expect("the branch uploader");
        let sink = upload.static_pad("sink").expect("the uploader's sink pad");
        let seen = Arc::new(Mutex::new(None::<String>));
        let frames = Arc::new(AtomicUsize::new(0));
        let (got, count) = (seen.clone(), frames.clone());
        let probe = sink
            .add_probe(gst::PadProbeType::BUFFER, move |pad, _| {
                if let Some(caps) = pad.current_caps()
                    && let Some(structure) = caps.structure(0)
                    && let Ok(name) = structure.get::<&str>("format")
                {
                    *got.lock().unwrap_or_else(|p| p.into_inner()) = Some(name.to_string());
                }
                count.fetch_add(1, Ordering::SeqCst);
                gst::PadProbeReturn::Ok
            })
            .expect("the uploader can be probed");
        // A headless run may have no GL at all; the streaming test above skips for the same reason.
        if let Err(err) = channel.start() {
            eprintln!("SKIPPED {format}: the channel cannot start here: {err:#}");
            producer.set_state(gst::State::Null).unwrap();
            return;
        }
        producer.set_state(gst::State::Playing).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut observed = None;
        while Instant::now() < deadline {
            observed = seen.lock().unwrap_or_else(|p| p.into_inner()).clone();
            if observed.as_deref() == Some(format) && frames.load(Ordering::SeqCst) >= 2 {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        let seen_frames = frames.load(Ordering::SeqCst);
        producer.set_state(gst::State::Null).unwrap();
        channel.set_state(gst::State::Null).unwrap();
        sink.remove_probe(probe);
        assert_eq!(
            observed.as_deref(),
            Some(format),
            "{format}: the branch negotiated a different format"
        );
        assert!(
            seen_frames >= 2,
            "{format}: {seen_frames} frames reached the uploader"
        );
    }
}

/// A TAKE is a front swap plus the look groups: the same branch bins and mixer pads, the new
/// alphas, and no relink — a detach/attach would wait for an idle probe instead.
#[test]
fn a_take_updates_the_same_branches_and_pads() {
    gst::init().unwrap();
    let spec = channel_spec(serde_json::json!([{
        "layer": 1,
        "front": "a",
        "a": { "source": "color=#ff0000", "audio": false },
        "b": { "source": "color=#0000ff", "audio": false }
    }]));
    let mut channel = Channel::new(&spec).unwrap();
    let mix = channel.pipeline().by_name("mix").unwrap();
    let branch = |channel: &Channel, side| {
        channel.branches[&(1, side)]
            .video
            .as_ref()
            .expect("a video branch")
            .bin
            .clone()
    };
    let (bin_a, bin_b) = (branch(&channel, Side::A), branch(&channel, Side::B));
    let (pad_a, pad_b) = (
        mix.static_pad("sink_2").unwrap(),
        mix.static_pad("sink_3").unwrap(),
    );
    let alpha = || {
        (
            pad_a.property::<f64>("alpha"),
            pad_b.property::<f64>("alpha"),
        )
    };
    assert_eq!(alpha(), (1.0, 1.0), "both sides start as attached branches");

    let graph = "gst/channel/main";
    let target = |pad: &str, group: &str| crate::holds::PropTarget {
        element: "mix".into(),
        pad: Some(pad.into()),
        group: group.into(),
    };
    let mut holds = crate::holds::Holds::default();
    // What derive writes before a take: an identity per pad, the front showing and the back hidden.
    holds.put(
        graph,
        target("sink_2", "identity"),
        1,
        serde_json::json!({ "values": { "layer": 1, "side": "a" } }),
    );
    holds.put(
        graph,
        target("sink_3", "identity"),
        2,
        serde_json::json!({ "values": { "layer": 1, "side": "b" } }),
    );
    holds.put(
        graph,
        target("sink_2", "look"),
        3,
        serde_json::json!({ "values": { "opacity": 1.0, "blend": "normal" } }),
    );
    holds.put(
        graph,
        target("sink_3", "look"),
        4,
        serde_json::json!({ "values": { "opacity": 0.0, "blend": "normal" } }),
    );
    holds.apply(graph, "mix", &mix, None);
    assert_eq!(alpha(), (1.0, 0.0), "the front shows and the back hides");

    // The take: the front flips. Derive writes the identity sides and the look groups for the new front,
    // and the engine applies them to the pads that are already there — nothing may be detached or relinked.
    let started = Instant::now();
    holds.put(
        graph,
        target("sink_2", "identity"),
        5,
        serde_json::json!({ "values": { "layer": 1, "side": "b" } }),
    );
    holds.put(
        graph,
        target("sink_3", "identity"),
        6,
        serde_json::json!({ "values": { "layer": 1, "side": "a" } }),
    );
    holds.put(
        graph,
        target("sink_2", "look"),
        7,
        serde_json::json!({ "values": { "opacity": 1.0, "blend": "normal" } }),
    );
    holds.put(
        graph,
        target("sink_3", "look"),
        8,
        serde_json::json!({ "values": { "opacity": 1.0, "blend": "normal" } }),
    );
    holds.apply(graph, "mix", &mix, None);
    let mut next = spec.clone();
    next.layers[0].front = Side::B;
    channel.reconcile(&next).unwrap();
    let elapsed = started.elapsed();

    assert_eq!(alpha(), (0.0, 1.0), "the take flips the picture");
    assert!(
        std::ptr::eq(bin_a.as_ptr(), branch(&channel, Side::A).as_ptr()),
        "the A branch is the same bin"
    );
    assert!(
        std::ptr::eq(bin_b.as_ptr(), branch(&channel, Side::B).as_ptr()),
        "the B branch is the same bin"
    );
    assert!(
        std::ptr::eq(mix.static_pad("sink_2").unwrap().as_ptr(), pad_a.as_ptr()),
        "the A mixer pad is the same pad"
    );
    assert!(
        std::ptr::eq(mix.static_pad("sink_3").unwrap().as_ptr(), pad_b.as_ptr()),
        "the B mixer pad is the same pad"
    );
    assert!(
        elapsed < Duration::from_millis(100),
        "a take took {elapsed:?}; it must not wait for an idle probe"
    );
    channel.set_state(gst::State::Null).unwrap();
}

/// A Channel keeps rendering when a Producer it reads is replaced under the same producer name (a media
/// file change): the branch `intersrc` must attach to the new `intersink`, or the mixer stalls on the
/// missing live pad (the media-input flow).
#[test]
fn a_channel_keeps_rendering_when_a_producer_is_replaced() {
    use gstreamer_app as gst_app;
    use std::sync::atomic::{AtomicUsize, Ordering};

    gst::init().unwrap();
    let spec = channel_spec(serde_json::json!([{
        "layer": 1,
        "front": "a",
        "a": { "source": "prod=in=swap", "audio": false }
    }]));
    let channel = Channel::new(&spec).unwrap();
    if let Err(err) = channel.start() {
        eprintln!("SKIPPED: the channel cannot start here: {err:#}");
        return;
    }
    let source = |pattern: &str| {
        gst::parse::launch(&format!(
            "videotestsrc is-live=true pattern={pattern} ! video/x-raw,format=RGBA,width=160,height=90,framerate=25/1 \
             ! queue ! intersink producer-name=prod=in=swap=v"
        ))
        .unwrap()
        .downcast::<gst::Pipeline>()
        .unwrap()
    };
    let consumer = gst::parse::launch(
        "intersrc producer-name=ch=main=v ! queue ! appsink name=sink sync=false max-buffers=1 drop=true",
    )
    .unwrap()
    .downcast::<gst::Pipeline>()
    .unwrap();
    let frames = Arc::new(AtomicUsize::new(0));
    let sink = consumer
        .by_name("sink")
        .unwrap()
        .downcast::<gst_app::AppSink>()
        .unwrap();
    let seen = frames.clone();
    sink.set_callbacks(
        gst_app::AppSinkCallbacks::builder()
            .new_sample(move |sink| {
                let _ = sink.pull_sample();
                seen.fetch_add(1, Ordering::SeqCst);
                Ok(gst::FlowSuccess::Ok)
            })
            .build(),
    );
    consumer.set_state(gst::State::Playing).unwrap();
    let wait_for = |wanted: usize| {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline && frames.load(Ordering::SeqCst) < wanted {
            std::thread::sleep(Duration::from_millis(10));
        }
        frames.load(Ordering::SeqCst)
    };

    let first = source("smpte");
    first.set_state(gst::State::Playing).unwrap();
    let before = wait_for(5);
    assert!(before > 0, "the first producer renders");
    first.set_state(gst::State::Null).unwrap();
    drop(first);
    let second = source("ball");
    second.set_state(gst::State::Playing).unwrap();
    let after = wait_for(before + 5);
    second.set_state(gst::State::Null).unwrap();
    consumer.set_state(gst::State::Null).unwrap();
    channel.set_state(gst::State::Null).unwrap();
    assert!(
        after >= before + 5,
        "a replaced producer reattaches the channel branch ({before} → {after})"
    );
}

/// The same replacement after the old Producer reached its end: a media clip at EOS holds its last frame,
/// and the new file must resume through the channel. This is the media-input case (playout holds a clip
/// at its out point, then the operator takes another file).
#[test]
fn a_channel_resumes_when_the_replaced_producer_had_reached_eos() {
    use gstreamer_app as gst_app;
    use std::sync::atomic::{AtomicUsize, Ordering};

    gst::init().unwrap();
    let spec = channel_spec(serde_json::json!([{
        "layer": 1,
        "front": "a",
        "a": { "source": "prod=in=swap", "audio": false }
    }]));
    let channel = Channel::new(&spec).unwrap();
    if let Err(err) = channel.start() {
        eprintln!("SKIPPED: the channel cannot start here: {err:#}");
        return;
    }
    let source = |pattern: &str, buffers: Option<i32>| {
        let count = buffers
            .map(|n| format!(" num-buffers={n}"))
            .unwrap_or_default();
        gst::parse::launch(&format!(
            "videotestsrc is-live=true{count} pattern={pattern} ! video/x-raw,format=RGBA,width=160,height=90,framerate=25/1 \
             ! queue ! intersink producer-name=prod=in=swap=v"
        ))
        .unwrap()
        .downcast::<gst::Pipeline>()
        .unwrap()
    };
    let consumer = gst::parse::launch(
        "intersrc producer-name=ch=main=v ! queue ! appsink name=sink sync=false max-buffers=1 drop=true",
    )
    .unwrap()
    .downcast::<gst::Pipeline>()
    .unwrap();
    let frames = Arc::new(AtomicUsize::new(0));
    let sink = consumer
        .by_name("sink")
        .unwrap()
        .downcast::<gst_app::AppSink>()
        .unwrap();
    let seen = frames.clone();
    sink.set_callbacks(
        gst_app::AppSinkCallbacks::builder()
            .new_sample(move |sink| {
                let _ = sink.pull_sample();
                seen.fetch_add(1, Ordering::SeqCst);
                Ok(gst::FlowSuccess::Ok)
            })
            .build(),
    );
    consumer.set_state(gst::State::Playing).unwrap();
    let first = source("smpte", Some(10));
    first.set_state(gst::State::Playing).unwrap();
    // The source plays 10 frames and ends; give EOS time to reach the branch, then replace it.
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline && frames.load(Ordering::SeqCst) < 5 {
        std::thread::sleep(Duration::from_millis(10));
    }
    std::thread::sleep(Duration::from_millis(1500));
    let before = frames.load(Ordering::SeqCst);
    first.set_state(gst::State::Null).unwrap();
    drop(first);
    let second = source("ball", None);
    second.set_state(gst::State::Playing).unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline && frames.load(Ordering::SeqCst) < before + 5 {
        std::thread::sleep(Duration::from_millis(10));
    }
    let after = frames.load(Ordering::SeqCst);
    second.set_state(gst::State::Null).unwrap();
    consumer.set_state(gst::State::Null).unwrap();
    channel.set_state(gst::State::Null).unwrap();
    assert!(
        after >= before + 5,
        "a live producer after an ended one resumes the channel ({before} → {after})"
    );
}

/// A clip above a green layer, played over and over and then left at its end: its picture never gives way to the layer
/// below, a later pass is seen, and the mixer does not wait for a clip that has ended.
#[test]
fn a_clip_that_loops_or_ends_keeps_its_picture() {
    use crate::producer::{Producer, ProducerSpec};
    use gstreamer_app as gst_app;

    const PASS: gst::ClockTime = gst::ClockTime::from_mseconds(300);

    gst::init().unwrap();
    let id = format!("ly=loop-{}", std::process::id());
    let mut clip = serde_json::json!({ "layer": 2, "front": "a" });
    clip["a"] = serde_json::json!({ "source": format!("prod={id}"), "audio": false });
    let spec = channel_spec(serde_json::json!([color(1, "a", "#00ff00"), clip]));
    let channel = Channel::new(&spec).unwrap();
    if let Err(err) = channel.start() {
        eprintln!("SKIPPED: the channel cannot start here: {err:#}");
        return;
    }
    let producer: ProducerSpec = serde_json::from_value(serde_json::json!({
        "id": id,
        "pipeline": "videotestsrc name=src pattern=solid-color foreground-color=0xffff0000 ! video/x-raw,width=160,height=90,framerate=25/1 ! queue",
        "has_video": true,
        "has_audio": false
    }))
    .unwrap();
    let producer = Producer::spawn(&producer).unwrap();
    let clip = producer.pipeline().clone();
    let screen = gst::parse::launch(
        "intersrc producer-name=ch=main=v ! queue ! appsink name=sink sync=false caps=video/x-raw,format=RGBA",
    )
    .unwrap()
    .downcast::<gst::Pipeline>()
    .unwrap();
    // The color of every picture of the programme: the strongest of R, G and B in its middle, or black.
    let colors = Arc::new(Mutex::new(String::new()));
    let seen = colors.clone();
    screen
        .by_name("sink")
        .unwrap()
        .downcast::<gst_app::AppSink>()
        .unwrap()
        .set_callbacks(
            gst_app::AppSinkCallbacks::builder()
                .new_sample(move |sink| {
                    let sample = sink.pull_sample().map_err(|_| gst::FlowError::Eos)?;
                    let picture = sample.buffer().unwrap().map_readable().unwrap();
                    let middle = (90 * 320 + 160) * 4;
                    let strongest = (0..3).max_by_key(|i| picture[middle + i]).unwrap();
                    let black = picture[middle + strongest] < 64;
                    seen.lock().unwrap().push(if black { '.' } else { ['r', 'g', 'b'][strongest] });
                    Ok(gst::FlowSuccess::Ok)
                })
                .build(),
        );
    screen.set_state(gst::State::Playing).unwrap();
    clip.set_state(gst::State::Paused).unwrap();
    let _ = clip.state(gst::ClockTime::from_seconds(5));
    let play = || {
        let now = clip
            .clock()
            .zip(clip.base_time())
            .map_or(0, |(clock, base)| clock.time().nseconds() as i64 - base.nseconds() as i64);
        crate::transport::set_offset(&clip, now + 100_000_000);
        clip.seek(
            1.0,
            gst::SeekFlags::FLUSH | gst::SeekFlags::ACCURATE,
            gst::SeekType::Set,
            gst::ClockTime::ZERO,
            gst::SeekType::Set,
            PASS,
        )
        .unwrap();
        clip.set_state(gst::State::Playing).unwrap();
        let end = clip
            .bus()
            .unwrap()
            .timed_pop_filtered(gst::ClockTime::from_seconds(5), &[gst::MessageType::Eos]);
        assert!(end.is_some(), "the clip reaches its end");
    };
    for _ in 0..5 {
        play();
    }
    // The last pass is blue, and then the clip rests.
    clip.by_name("src").unwrap().set_property("foreground-color", 0xff00_00ffu32);
    play();
    std::thread::sleep(Duration::from_millis(600));
    let queue = mixer_queue(&channel.mix, &channel.branches[&(2, Side::A)].video.as_ref().unwrap().mixer_pad).unwrap();
    let waiting = queue.peek_buffer().and_then(|frame| frame.pts());
    let colors = colors.lock().unwrap().clone();
    screen.set_state(gst::State::Null).unwrap();
    clip.set_state(gst::State::Null).unwrap();
    channel.set_state(gst::State::Null).unwrap();

    let clip = colors.trim_start_matches(['.', 'g']);
    assert!(clip.starts_with('r') && clip.ends_with("bbbbbbbbbb"), "the clip plays and its last pass stays: {colors}");
    assert!(!clip.contains(['.', 'g']), "the layer below shows through: {colors}");
    assert_eq!(waiting, Some(NEVER), "the ended clip keeps its mixer pad busy");
}

/// A clip at its end in front of a mixer whose thread stands still while the test holds `gate`, as on a busy machine.
struct BusyMixer {
    pipeline: gst::Pipeline,
    clip: gst::Pad,
    queue: gst_base::AggregatorPad,
    gate: Arc<Mutex<()>>,
    stands: Arc<AtomicBool>,
}

impl BusyMixer {
    fn new() -> Self {
        gst::init().unwrap();
        let pipeline = gst::Pipeline::new();
        let mixer = gst::ElementFactory::make("compositor").property("force-live", true).build().unwrap();
        let caps = gst::ElementFactory::make("capsfilter")
            .property("caps", raw_video_caps("RGBA", 16, 16, gst::Fraction::new(50, 1)).unwrap())
            .build()
            .unwrap();
        let sink = gst::ElementFactory::make("fakesink").build().unwrap();
        pipeline.add_many([&mixer, &caps, &sink]).unwrap();
        gst::Element::link_many([&mixer, &caps, &sink]).unwrap();
        let (gate, stands) = (Arc::new(Mutex::new(())), Arc::new(AtomicBool::new(false)));
        let (at, waits) = (gate.clone(), stands.clone());
        mixer.static_pad("src").unwrap().add_probe(gst::PadProbeType::BUFFER, move |_, _| {
            waits.store(true, Ordering::SeqCst);
            drop(at.lock());
            waits.store(false, Ordering::SeqCst);
            gst::PadProbeReturn::Ok
        });
        let queue: gst_base::AggregatorPad = mixer.request_pad_simple("sink_%u").unwrap().downcast().unwrap();
        // Another input, as a channel's background: a flush of the only one would stop the mixer.
        mixer.request_pad_simple("sink_%u").unwrap();
        let clip = gst::Pad::builder(gst::PadDirection::Src).build();
        hold_the_last_frame(&clip, queue.clone());
        clip.link(&queue).unwrap();
        clip.set_active(true).unwrap();
        pipeline.set_state(gst::State::Playing).unwrap();
        clip.push_event(gst::event::StreamStart::new("clip"));
        clip.push_event(gst::event::Caps::new(&raw_video_caps("RGBA", 16, 16, gst::Fraction::new(25, 1)).unwrap()));
        clip.push_event(gst::event::Segment::new(&gst::FormattedSegment::<gst::ClockTime>::new()));
        Self { pipeline, clip, queue, gate, stands }
    }

    /// The next frame of the clip, due now.
    fn frame(&self) -> gst::Buffer {
        let mut frame = gst::Buffer::with_size(16 * 16 * 4).unwrap();
        let due = frame.get_mut().unwrap();
        due.set_pts(self.pipeline.current_running_time());
        due.set_duration(gst::ClockTime::from_mseconds(40));
        frame
    }

    fn end(&self) {
        self.clip.push_event(gst::event::CustomDownstream::new(gst::Structure::new_empty(CLIP_END)));
    }
}

fn soon(what: &str, done: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !done() {
        assert!(Instant::now() < deadline, "{what}");
        std::thread::sleep(Duration::from_millis(1));
    }
}

/// The clip ends and goes on before the mixer has seen its end: with the `NEVER` frame's segment first in the queue, or with a
/// frame of the clip still ahead of that, for longer than a moment. The new frames must not wait behind the `NEVER` frame.
#[test]
fn a_clip_goes_on_at_once_when_the_mixer_is_behind() {
    for (ahead, stall) in [(false, 100), (true, 100), (true, 1300)] {
        let busy = BusyMixer::new();
        busy.clip.push(busy.frame()).unwrap();
        soon("the mixer takes the first frame", || !busy.queue.has_buffer());

        let gate = busy.gate.lock().unwrap();
        soon("the mixer stands still", || busy.stands.load(Ordering::SeqCst));
        if ahead {
            busy.clip.push(busy.frame()).unwrap();
        }
        busy.end();
        let (clip, next) = (busy.clip.clone(), busy.frame());
        let pushed = std::thread::spawn(move || clip.push(next));
        std::thread::sleep(Duration::from_millis(stall));
        drop(gate);

        assert_eq!(pushed.join().unwrap(), Ok(gst::FlowSuccess::Ok));
        soon(&format!("the clip waits behind its last frame (a frame ahead: {ahead}, {stall} ms)"), || {
            busy.queue.peek_buffer().is_none()
        });
        busy.pipeline.set_state(gst::State::Null).unwrap();
    }
}

/// A branch is taken out while its clip waits for a mixer that stands still: the flush of `detach_branches` lets the clip's thread go.
#[test]
fn a_flush_ends_the_wait_for_a_mixer_that_stands_still() {
    let busy = BusyMixer::new();
    busy.clip.push(busy.frame()).unwrap();
    soon("the mixer takes the first frame", || !busy.queue.has_buffer());
    let gate = busy.gate.lock().unwrap();
    soon("the mixer stands still", || busy.stands.load(Ordering::SeqCst));
    busy.end();
    let (clip, next) = (busy.clip.clone(), busy.frame());
    let pushed = std::thread::spawn(move || clip.push(next));
    std::thread::sleep(Duration::from_millis(100));
    assert!(!pushed.is_finished(), "the clip waits for the mixer");
    busy.queue.send_event(gst::event::FlushStart::new());
    soon("the flush lets the clip go", || pushed.is_finished());
    assert_eq!(pushed.join().unwrap(), Err(gst::FlowError::Flushing));
    drop(gate);
    busy.pipeline.set_state(gst::State::Null).unwrap();
}

/// The channel branch of a replaced producer is recreated: a branch left waiting by the old producer's
/// hold/EOS gets a fresh `intersrc`, so the new producer's frames reach the mixer (the media-input case).
#[test]
fn resetting_a_source_rebuilds_the_branches_that_read_it() {
    gst::init().unwrap();
    let spec = channel_spec(serde_json::json!([{
        "layer": 1,
        "front": "a",
        "a": { "source": "prod=in=swap", "audio": false }
    }]));
    let mut channel = Channel::new(&spec).unwrap();
    let before = channel.branches[&(1, Side::A)]
        .video
        .as_ref()
        .expect("a video branch")
        .bin
        .clone();
    assert!(
        channel.reset_source("in=swap").unwrap(),
        "the matching branch is reset"
    );
    let after = channel.branches[&(1, Side::A)]
        .video
        .as_ref()
        .expect("a video branch")
        .bin
        .clone();
    assert!(
        !std::ptr::eq(before.as_ptr(), after.as_ptr()),
        "the branch is a new bin"
    );
    assert!(
        !channel.reset_source("in=other").unwrap(),
        "no branch reads it"
    );
    channel.set_state(gst::State::Null).unwrap();
}

#[test]
fn a_look_group_sets_the_mixer_pads_alpha() {
    gst::init().unwrap();
    let spec = channel_spec(serde_json::json!([color(1, "a", "#ff0000")]));
    let channel = Channel::new(&spec).unwrap();
    let mix = channel.pipeline().by_name("mix").unwrap();
    let pad = mix.static_pad("sink_2").unwrap();
    assert_eq!(pad.property::<f64>("alpha"), 1.0);
    let mut holds = crate::holds::Holds::default();
    let target = crate::holds::PropTarget {
        element: "mix".into(),
        pad: Some("sink_2".into()),
        group: "look".into(),
    };
    let identity = crate::holds::PropTarget {
        element: "mix".into(),
        pad: Some("sink_2".into()),
        group: "identity".into(),
    };
    holds.put(
        "gst/channel/main",
        identity.clone(),
        1,
        serde_json::json!({ "values": { "layer": 1, "side": "a" } }),
    );
    holds.put(
        "gst/channel/main",
        target.clone(),
        2,
        serde_json::json!({ "values": { "opacity": 0.0, "blend": "normal" } }),
    );
    holds.apply_target("gst/channel/main", &identity, &mix, None);
    holds.apply_target("gst/channel/main", &target, &mix, None);
    assert_eq!(
        pad.property::<f64>("alpha"),
        0.0,
        "the look group hides the layer"
    );
}

#[test]
fn a_streaming_branch_is_replaced_without_stalling_the_channel() {
    gst::init().unwrap();
    let spec = channel_spec(serde_json::json!([color(1, "a", "#ff0000")]));
    let mut channel = Channel::new(&spec).unwrap();
    // A headless test run may not be able to start a GL pipeline (no NSApplication); the branch
    // replacement is the same either way, and the streaming path is covered by the workflow tests.
    if channel.start().is_err() {
        eprintln!("SKIPPED the streaming part: the GL pipeline cannot start here");
    }
    let _ = channel.pipeline().state(gst::ClockTime::from_seconds(5));
    let next = channel_spec(serde_json::json!([color(1, "a", "#0000ff")]));
    channel.reconcile(&next).unwrap();
    assert_eq!(
        channel.branches[&(1, Side::A)].side.source,
        "color=#0000ff",
        "the branch was replaced"
    );
    channel.set_state(gst::State::Null).unwrap();
}

#[test]
fn a_backbone_change_needs_a_new_pipeline() {
    gst::init().unwrap();
    let spec = channel_spec(serde_json::json!([]));
    let mut changed = spec.clone();
    changed.width = 1920;
    let pipeline = Channel::new(&spec).unwrap();
    assert!(pipeline.needs_rebuild(&changed));
    changed.width = 320;
    assert!(!pipeline.needs_rebuild(&changed));
}

#[test]
fn every_layer_has_an_audio_bus_and_a_meter_even_without_sound() {
    gst::init().unwrap();
    let mut spec = channel_spec(serde_json::json!([color(1, "a", "#ff0000")]));
    spec.meter = Some("playout/main/@meter".into());
    let channel = Channel::new(&spec).unwrap();
    assert!(has(channel.pipeline(), "audiomixer"));
    assert!(
        has(channel.pipeline(), "audiotestsrc"),
        "the silent fallback"
    );
    let meter = channel.meter_spec().expect("the meter");
    assert_eq!(meter.subject, "playout/main/@meter");
    assert_eq!(meter.elements, vec!["lv_1", "master_level"]);
}

/// The sound of a layer put into a channel that plays already: its mixer and meter have to be started with it, or it is
/// silent on the layer and in the master while its picture shows. And the mixers have to wait as long as its source takes,
/// or they drop all but a few buffers.
#[test]
fn the_sound_of_a_channel_made_later_starts_at_the_present() {
    gst::init().unwrap();
    crate::engine_context::clock_and_base_time();
    std::thread::sleep(Duration::from_millis(1500));
    // A name of its own: the other tests' channels play in this process too, and an intersink's name is taken once.
    let mut spec = channel_spec(serde_json::json!([color(1, "a", "#ff0000ff")]));
    spec.id = "later".into();
    let channel = Channel::new(&spec).unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    for name in ["amix", "amix_1"] {
        let tx = tx.clone();
        let pad = channel.pipeline().by_name(name).unwrap().static_pad("src").unwrap();
        pad.add_probe(gst::PadProbeType::BUFFER, move |_, info| {
            if let Some(gst::PadProbeData::Buffer(buffer)) = &info.data {
                let _ = tx.send((name, buffer.pts()));
            }
            gst::PadProbeReturn::Remove
        });
    }
    channel.pipeline().set_state(gst::State::Playing).unwrap();
    for _ in 0..2 {
        let (name, pts) = rx.recv_timeout(Duration::from_secs(5)).expect("both mixers run");
        assert!(pts >= Some(gst::ClockTime::from_mseconds(1400)), "{name} starts at {pts:?}, not at the present");
    }
    channel.pipeline().set_state(gst::State::Null).unwrap();
}

/// The mixer of a channel that is made (or made again) an hour after the engine started: from running time 0 it would first mix
/// that hour, with its inputs full.
#[test]
fn the_picture_of_a_channel_made_later_starts_at_the_present() {
    gst::init().unwrap();
    let mut spec = channel_spec(serde_json::json!([color(1, "a", "#ff0000ff")]));
    spec.id = "later-picture".into();
    let mut channel = Channel::new(&spec).unwrap();
    let hour = gst::ClockTime::from_seconds(3600);
    let clock = gst::SystemClock::obtain();
    let base = clock.time().saturating_sub(hour);
    channel.pipeline().set_base_time(base);
    let (tx, rx) = std::sync::mpsc::channel();
    let pad = channel.pipeline().by_name("mix").unwrap().static_pad("src").unwrap();
    pad.add_probe(gst::PadProbeType::BUFFER, move |_, info| {
        if let Some(gst::PadProbeData::Buffer(buffer)) = &info.data {
            let _ = tx.send(buffer.pts());
        }
        gst::PadProbeReturn::Ok
    });
    if channel.start().is_err() {
        eprintln!("SKIPPED: the channel cannot start here");
        return;
    }
    let first = rx.recv_timeout(Duration::from_secs(5)).expect("the mixer runs");
    assert!(first >= Some(hour), "it starts at {first:?}, not at the present");
    std::thread::sleep(Duration::from_millis(500));
    let last = rx.try_iter().last().flatten().expect("it goes on");
    let now = clock.time() - base;
    assert!(now.absdiff(last) < gst::ClockTime::from_mseconds(300), "at {last}, and it is {now}");

    let started = Instant::now();
    channel.reconcile(&{ let mut next = channel_spec(serde_json::json!([color(1, "a", "#00ff00ff")])); next.id = spec.id.clone(); next }).unwrap();
    assert!(started.elapsed() < Duration::from_millis(900), "a switch takes {:?}", started.elapsed());
    channel.set_state(gst::State::Null).unwrap();
}

/// On a busy machine the first buffer of an input comes before the mixer's own thread has chosen where to start. With
/// `start-time-selection=now` GStreamer 1.28 then waits for a lock it holds, and the channel never plays. A mixer at PAUSED does
/// not choose yet, so here the buffer is always first.
#[test]
fn a_buffer_before_the_mixer_has_started_does_not_lock_it() {
    gst::init().unwrap();
    let hour = gst::ClockTime::from_seconds(3600);
    let pipeline = gst::Pipeline::new();
    engine_context::configure_pipeline_clock(&pipeline);
    let clock = gst::SystemClock::obtain();
    pipeline.set_base_time(clock.time().saturating_sub(hour));
    let mixer = audio_mixer("early", &pipeline).unwrap();
    let sink = gst::ElementFactory::make("fakesink").build().unwrap();
    pipeline.add_many([&mixer, &sink]).unwrap();
    mixer.link(&sink).unwrap();
    let pads: Vec<gst::Pad> = (0..2).map(|_| mixer.request_pad_simple("sink_%u").unwrap()).collect();
    pipeline.set_state(gst::State::Paused).unwrap();

    let (tx, rx) = std::sync::mpsc::channel();
    let caps = audio_caps(&channel_spec(serde_json::json!([]))).unwrap();
    for (i, pad) in pads.into_iter().enumerate() {
        let (tx, caps) = (tx.clone(), caps.clone());
        std::thread::spawn(move || {
            pad.send_event(gst::event::StreamStart::new(&format!("early-{i}")));
            pad.send_event(gst::event::Caps::new(&caps));
            pad.send_event(gst::event::Segment::new(&gst::FormattedSegment::<gst::ClockTime>::new()));
            let mut buffer = gst::Buffer::with_size(480 * 8).unwrap();
            buffer.get_mut().unwrap().set_pts(hour);
            let _ = tx.send(pad.chain(buffer));
        });
    }
    for _ in 0..2 {
        // A locked mixer cannot be stopped either: the test ends here with its threads left behind.
        let Ok(taken) = rx.recv_timeout(Duration::from_secs(5)) else {
            std::mem::forget(pipeline);
            panic!("the mixer locked itself out");
        };
        assert_eq!(taken, Ok(gst::FlowSuccess::Ok));
    }
    let segment = mixer.downcast_ref::<gst_base::Aggregator>().unwrap().src_pad().segment();
    let start = segment.downcast_ref::<gst::ClockTime>().unwrap().position();
    assert!(start >= Some(hour), "it starts at {start:?}, not at the present");
    pipeline.set_state(gst::State::Null).unwrap();
}

/// A channel that plays a live input of many small pictures and blocks of sound, and that input. None where no channel plays.
fn on_a_fast_input(id: &str) -> Option<(Channel, gst::Pipeline)> {
    gst::init().unwrap();
    let source = format!("prod=in={id}");
    let mut spec = channel_spec(serde_json::json!([{ "layer": 1, "front": "a", "a": { "source": source, "audio": true } }]));
    spec.id = id.into();
    let channel = Channel::new(&spec).unwrap();
    let input = gst::parse::launch(&format!(
        "videotestsrc is-live=true ! video/x-raw,width=320,height=180,framerate=500/1 ! intersink producer-name={source}=v \
         audiotestsrc is-live=true samplesperbuffer=48 ! audio/x-raw,rate=48000,channels=2 ! intersink producer-name={source}=a",
    ))
    .unwrap()
    .downcast::<gst::Pipeline>()
    .unwrap();
    engine_context::configure_pipeline_clock(&input);
    input.set_state(gst::State::Playing).unwrap();
    if channel.start().is_err() || channel.pipeline().state(gst::ClockTime::from_seconds(5)).1 != gst::State::Playing {
        eprintln!("SKIPPED: the channel does not play here");
        input.set_state(gst::State::Null).unwrap();
        return None;
    }
    Some((channel, input))
}

/// A multichannel channel needs a channel mask in its caps (GStreamer refuses more than two channels without one):
/// an 8-channel live input reaches the 8-channel mixer and its output without an error.
#[test]
fn an_eight_channel_channel_starts_and_keeps_its_mask() {
    gst::init().unwrap();
    let mut spec = channel_spec(serde_json::json!([{ "layer": 1, "front": "a", "a": { "source": "prod=in=wide", "audio": true } }]));
    spec.id = "wide".into();
    spec.audio_channels = 8;
    let channel = Channel::new(&spec).unwrap();
    let input = gst::parse::launch(
        "videotestsrc is-live=true ! video/x-raw,width=64,height=64,framerate=25/1 ! intersink producer-name=prod=in=wide=v \
         audiotestsrc is-live=true samplesperbuffer=48 ! audio/x-raw,format=F32LE,layout=interleaved,rate=48000,channels=8,channel-mask=(bitmask)0xc3f ! intersink producer-name=prod=in=wide=a",
    )
    .unwrap()
    .downcast::<gst::Pipeline>()
    .unwrap();
    engine_context::configure_pipeline_clock(&input);
    input.set_state(gst::State::Playing).unwrap();
    if channel.start().is_err() {
        eprintln!("SKIPPED: the channel cannot start here");
        input.set_state(gst::State::Null).unwrap();
        return;
    }
    let (result, state, _) = channel.pipeline().state(gst::ClockTime::from_seconds(5));
    assert!(result.is_ok() && state == gst::State::Playing, "the 8-channel channel plays: {result:?} {state:?}");
    std::thread::sleep(Duration::from_millis(200));
    let errors = new_errors(&channel, "8-channel");
    channel.set_state(gst::State::Null).unwrap();
    input.set_state(gst::State::Null).unwrap();
    assert!(errors.is_empty(), "{} errors: {errors:#?}", errors.len());
}

/// The errors on the channel's bus since the last look.
fn new_errors(channel: &Channel, when: &str) -> Vec<String> {
    let bus = channel.pipeline().bus().unwrap();
    std::iter::from_fn(|| bus.pop_filtered(&[gst::MessageType::Error])).map(|message| format!("{when}: {message:?}")).collect()
}

/// A picture of the old branch may arrive while it is taken out: that is no error of the channel, which the engine would rebuild.
#[test]
fn many_switches_of_a_playing_input_give_no_error() {
    let Some((mut channel, input)) = on_a_fast_input("switches") else { return };
    let mut errors = Vec::new();
    for turn in 0..100 {
        std::thread::sleep(Duration::from_millis(20));
        assert!(channel.reset_source("in=switches").unwrap(), "a branch reads the input");
        errors.extend(new_errors(&channel, &format!("switch {turn}")));
    }
    channel.set_state(gst::State::Null).unwrap();
    input.set_state(gst::State::Null).unwrap();
    assert!(errors.is_empty(), "{} errors, first {}", errors.len(), errors[0]);
}

/// The same without luck: as on a busy machine, a picture or a block of sound is in a probe of the branch's last pad
/// (`hold_the_last_frame` is one) at the moment the branch is taken out. GStreamer calls such a pad idle.
#[test]
fn a_picture_just_before_the_mixer_gives_no_error_when_its_branch_goes() {
    let Some((mut channel, input)) = on_a_fast_input("before") else { return };
    let mut errors = Vec::new();
    for turn in 0..10 {
        let branch = &channel.branches[&(1, Side::A)];
        let (what, pad) = match turn % 2 {
            0 => ("a picture", &branch.video.as_ref().unwrap().src),
            _ => ("a block of sound", &branch.audio.as_ref().unwrap().src),
        };
        let (tx, rx) = mpsc::channel();
        pad.add_probe(gst::PadProbeType::BUFFER, move |_, _| {
            let _ = tx.send(());
            std::thread::sleep(Duration::from_millis(100));
            gst::PadProbeReturn::Remove
        });
        rx.recv_timeout(Duration::from_secs(5)).expect("the input plays");
        channel.reset_source("in=before").unwrap();
        errors.extend(new_errors(&channel, what));
    }
    channel.set_state(gst::State::Null).unwrap();
    input.set_state(gst::State::Null).unwrap();
    assert!(errors.is_empty(), "{} errors: {errors:#?}", errors.len());
}

/// An input whose sticky events change all the time. A pad that is stopped while its branch still plays refuses them, and
/// GStreamer makes an error of that, not a flush.
#[test]
fn events_on_their_way_give_no_error_when_their_branch_goes() {
    let Some((mut channel, input)) = on_a_fast_input("events") else { return };
    channel.pipeline().connect_deep_element_added(|_, _, element| {
        if !["q_1_a", "aq_1_a"].contains(&element.name().as_str()) {
            return;
        }
        let count = std::sync::atomic::AtomicUsize::new(0);
        element.static_pad("src").unwrap().add_probe(gst::PadProbeType::BUFFER, move |pad, _| {
            for _ in 0..8 {
                let title = count.fetch_add(1, Ordering::SeqCst).to_string();
                let mut tags = gst::TagList::new();
                tags.get_mut().unwrap().add::<gst::tags::Title>(&title.as_str(), gst::TagMergeMode::Append);
                pad.push_event(gst::event::Tag::new(tags));
            }
            gst::PadProbeReturn::Ok
        });
    });
    let mut errors = Vec::new();
    for turn in 0..400 {
        channel.reset_source("in=events").unwrap();
        std::thread::sleep(Duration::from_micros(4000 + turn * 37 % 6000));
        errors.extend(new_errors(&channel, "events"));
    }
    channel.set_state(gst::State::Null).unwrap();
    input.set_state(gst::State::Null).unwrap();
    assert!(errors.is_empty(), "{} errors: {errors:#?}", errors.len());
}

/// A layer gets its first sound, so its silence goes. As on a busy machine, the last it sent is still on its way then: a block,
/// or the first events of a silence made just now. That is no error of the channel either.
#[test]
fn silence_that_is_still_on_its_way_when_it_goes_gives_no_error() {
    gst::init().unwrap();
    let mut spec = channel_spec(serde_json::json!([color(1, "a", "#ff0000")]));
    spec.id = "silence".into();
    let mut channel = Channel::new(&spec).unwrap();
    if channel.start().is_err() || channel.pipeline().state(gst::ClockTime::from_seconds(5)).1 != gst::State::Playing {
        eprintln!("SKIPPED: the channel does not play here");
        return;
    }
    let late = |caps: &gst::Element, what: gst::PadProbeType| {
        let (tx, rx) = std::sync::mpsc::channel();
        caps.static_pad("sink").unwrap().add_probe(what, move |_, _| {
            let _ = tx.send(());
            std::thread::sleep(Duration::from_millis(100));
            gst::PadProbeReturn::Remove
        });
        rx
    };
    let bus = channel.pipeline().bus().unwrap();
    let error = || bus.pop_filtered(&[gst::MessageType::Error]);

    let silence = channel.buses.get_mut(&1).unwrap().silence.take().expect("a layer without sound has silence");
    late(&silence.caps, gst::PadProbeType::BUFFER).recv_timeout(Duration::from_secs(5)).expect("the silence plays");
    remove_silence(&silence);
    let of_a_block = error();

    let (tx, rx) = std::sync::mpsc::channel();
    let added = channel.pipeline().connect_element_added(move |_, element| {
        if element.name() == "silcaps_1" {
            let _ = tx.send(late(element, gst::PadProbeType::EVENT_DOWNSTREAM));
        }
    });
    channel.ensure_silence(1).unwrap();
    rx.recv().unwrap().recv_timeout(Duration::from_secs(5)).expect("the silence starts");
    remove_silence(&channel.buses.get_mut(&1).unwrap().silence.take().unwrap());
    let of_its_start = error();
    channel.pipeline().disconnect(added);
    channel.set_state(gst::State::Null).unwrap();
    assert!(of_a_block.is_none() && of_its_start.is_none(), "a block: {of_a_block:?}, its start: {of_its_start:?}");
}

/// The same without help, at every moment of a silence's first milliseconds, which is when a switch of an input takes it out again.
#[test]
fn silence_that_comes_and_goes_gives_no_error() {
    gst::init().unwrap();
    let mut spec = channel_spec(serde_json::json!([color(1, "a", "#ff0000")]));
    spec.id = "comes".into();
    let mut channel = Channel::new(&spec).unwrap();
    if channel.start().is_err() || channel.pipeline().state(gst::ClockTime::from_seconds(5)).1 != gst::State::Playing {
        eprintln!("SKIPPED: the channel does not play here");
        return;
    }
    for turn in 0..1000 {
        remove_silence(&channel.buses.get_mut(&1).unwrap().silence.take().unwrap());
        channel.ensure_silence(1).unwrap();
        std::thread::sleep(Duration::from_micros(turn * 37 % 3000));
    }
    let error = channel.pipeline().bus().unwrap().pop_filtered(&[gst::MessageType::Error]);
    channel.set_state(gst::State::Null).unwrap();
    assert!(error.is_none(), "{error:?}");
}

/// A mixer that takes no pictures (here: its output is held) has full inputs. A branch still comes off, and the channel goes on.
#[test]
fn a_branch_comes_off_a_mixer_that_stands_still() {
    gst::init().unwrap();
    let mut spec = channel_spec(serde_json::json!([color(1, "a", "#ff0000ff"), color(2, "a", "#0000ffff")]));
    spec.id = "stands".into();
    let channel = Channel::new(&spec).unwrap();
    if channel.start().is_err() || channel.pipeline().state(gst::ClockTime::from_seconds(5)).1 != gst::State::Playing {
        eprintln!("SKIPPED: the channel does not play here");
        return;
    }
    let pad = channel.pipeline().by_name("mix").unwrap().static_pad("src").unwrap();
    let hold = pad.add_probe(gst::PadProbeType::BLOCK_DOWNSTREAM, |_, _| gst::PadProbeReturn::Ok).unwrap();
    std::thread::sleep(Duration::from_millis(500));

    let (tx, rx) = std::sync::mpsc::channel();
    let mut next = spec.clone();
    next.layers.remove(0);
    let pipeline = channel.pipeline().clone();
    std::thread::spawn(move || {
        let mut channel = channel;
        channel.reconcile(&next).unwrap();
        let _ = tx.send(channel);
    });
    let channel = rx.recv_timeout(Duration::from_secs(5));
    pad.remove_probe(hold);
    let channel = channel.expect("the branch comes off while the mixer stands still");

    let frames = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let seen = frames.clone();
    pad.add_probe(gst::PadProbeType::BUFFER, move |_, _| {
        seen.fetch_add(1, Ordering::SeqCst);
        gst::PadProbeReturn::Ok
    });
    std::thread::sleep(Duration::from_secs(1));
    assert!(frames.load(Ordering::SeqCst) > 10, "the channel goes on: {frames:?}");
    let error = pipeline.bus().unwrap().pop_filtered(&[gst::MessageType::Error]);
    assert!(error.is_none(), "{error:?}");
    channel.set_state(gst::State::Null).unwrap();
}

#[test]
fn a_layer_added_to_a_running_channel_is_heard() {
    gst::init().unwrap();
    let mut channel = Channel::new(&channel_spec(serde_json::json!([]))).unwrap();
    if let Err(err) = channel.start() {
        eprintln!("SKIPPED: the channel cannot start here: {err:#}");
        return;
    }
    let (started, state, _) = channel.pipeline().state(gst::ClockTime::from_seconds(5));
    if started.is_err() || state != gst::State::Playing {
        eprintln!("SKIPPED: the channel does not play here ({state:?})");
        return;
    }
    let tone = gst::parse::launch(
        "audiotestsrc is-live=true volume=0.5 ! audio/x-raw,format=F32LE,rate=48000,channels=2 \
         ! intersink producer-name=prod=in=tone=a",
    )
    .unwrap()
    .downcast::<gst::Pipeline>()
    .unwrap();
    engine_context::configure_pipeline_clock(&tone);
    tone.set_state(gst::State::Playing).unwrap();

    let bus = channel.pipeline().bus().unwrap();
    // Waits for a second of levels in a row (25) that all carry the tone (a sine of volume 0.5 peaks at -6 dB).
    let heard = |channel: &Channel, name: &str| {
        let mut row = 0;
        let deadline = Instant::now() + Duration::from_secs(5);
        while let Some(left) = deadline.checked_duration_since(Instant::now()) {
            let wait = gst::ClockTime::from_mseconds(left.as_millis() as u64);
            let types = [gst::MessageType::Element, gst::MessageType::Latency];
            let Some(message) = bus.timed_pop_filtered(wait, &types) else {
                break;
            };
            if message.type_() == gst::MessageType::Latency {
                let _ = channel.pipeline().recalculate_latency(); // as the engine's bus watch does (domain.rs)
            } else if message.src().is_some_and(|src| src.name() == name)
                && let Some(level) = message.structure().filter(|s| s.name() == "level")
                && let Ok(peak) = level.get::<gst::glib::ValueArray>("peak")
            {
                let loud = peak.first().and_then(|v| v.get::<f64>().ok()).is_some_and(|db| db > -12.0);
                row = if loud { row + 1 } else { 0 };
                if row == 25 {
                    return true;
                }
            }
        }
        false
    };
    let layer = |n: u32| serde_json::json!({ "layer": n, "front": "a", "a": { "source": "prod=in=tone", "audio": true } });
    let mut results = Vec::new();
    channel.reconcile(&channel_spec(serde_json::json!([layer(1)]))).unwrap();
    results.push(("lv_1", heard(&channel, "lv_1")));
    results.push(("master_level", heard(&channel, "master_level")));
    // One more beside it, and the first one taken out and put back.
    channel.reconcile(&channel_spec(serde_json::json!([layer(1), layer(2)]))).unwrap();
    results.push(("lv_2", heard(&channel, "lv_2")));
    results.push(("lv_1 beside it", heard(&channel, "lv_1")));
    channel.reconcile(&channel_spec(serde_json::json!([layer(2)]))).unwrap();
    channel.reconcile(&channel_spec(serde_json::json!([layer(1), layer(2)]))).unwrap();
    results.push(("lv_1 again", heard(&channel, "lv_1")));
    tone.set_state(gst::State::Null).unwrap();
    channel.set_state(gst::State::Null).unwrap();
    let silent: Vec<&str> = results.iter().filter(|(_, ok)| !ok).map(|(name, _)| *name).collect();
    assert!(silent.is_empty(), "silent: {silent:?}");
}

#[test]
fn sources_are_validated_before_anything_is_built() {
    let mut spec = channel_spec(serde_json::json!([]));
    spec.layers = vec![LayerSpec {
        layer: 1,
        front: Side::A,
        a: Some(LayerSideSpec {
            source: "nonsense".into(),
            audio: true,
        }),
        b: None,
    }];
    assert!(spec.validate().is_err());
    spec.layers[0].a = Some(LayerSideSpec {
        source: "color=not-a-color".into(),
        audio: true,
    });
    assert!(spec.validate().is_err());
}

/// The side of a layer producer (`ly=<channel>=<layer>=a`) is part of its id, not a media kind: a Channel
/// appends the kind after it, so side `a` reads `prod=ly=main=10=a=v` / `=a`, and side `b` never loses its
/// side either.
#[test]
fn a_layer_producer_keeps_its_side_when_the_media_kind_is_appended() {
    gst::init().unwrap();
    for (source, video, audio) in [
        (
            "prod=ly=main=10=a",
            "prod=ly=main=10=a=v",
            "prod=ly=main=10=a=a",
        ),
        (
            "prod=ly=main=10=b",
            "prod=ly=main=10=b=v",
            "prod=ly=main=10=b=a",
        ),
        ("prod=in=cam1", "prod=in=cam1=v", "prod=in=cam1=a"),
        ("prod=in=cam1=v", "prod=in=cam1=v", "prod=in=cam1=a"),
    ] {
        let spec = channel_spec(serde_json::json!([{
            "layer": 1,
            "front": "a",
            "a": { "source": source, "audio": true }
        }]));
        let channel = Channel::new(&spec).unwrap();
        assert_eq!(
            channel
                .pipeline()
                .by_name("src_1_a")
                .unwrap()
                .property::<String>("producer-name"),
            video,
            "{source} video"
        );
        assert_eq!(
            channel
                .pipeline()
                .by_name("asrc_1_a")
                .unwrap()
                .property::<String>("producer-name"),
            audio,
            "{source} audio"
        );
        channel.set_state(gst::State::Null).unwrap();
    }
}

/// `reset_source` matches the producer id a layer side reads (`ly=main=10=a`), not a name with the side
/// mistaken for an audio kind (`ly=main=10`) and not the other side.
#[test]
fn resetting_a_layer_source_keeps_the_side_in_the_producer_id() {
    gst::init().unwrap();
    let spec = channel_spec(serde_json::json!([{
        "layer": 1,
        "front": "a",
        "a": { "source": "prod=ly=main=10=a", "audio": false }
    }]));
    let mut channel = Channel::new(&spec).unwrap();
    let before = channel.branches[&(1, Side::A)]
        .video
        .as_ref()
        .expect("a video branch")
        .bin
        .clone();
    assert!(
        channel.reset_source("ly=main=10=a").unwrap(),
        "the layer producer is recognised with its side"
    );
    let after = channel.branches[&(1, Side::A)]
        .video
        .as_ref()
        .expect("a video branch")
        .bin
        .clone();
    assert!(
        !std::ptr::eq(before.as_ptr(), after.as_ptr()),
        "the branch is a new bin"
    );
    assert!(
        !channel.reset_source("ly=main=10").unwrap(),
        "the id without its side is another producer"
    );
    assert!(
        !channel.reset_source("ly=main=10=b").unwrap(),
        "the other side reads another producer"
    );
    channel.set_state(gst::State::Null).unwrap();
}

/// A tone through a layer and the mix has no holes: each buffer comes a little later than its source announced, as every
/// thread does, and the mixers wait for it. Without that there are 7 to 20 in these 4 s. A machine that stalls for longer
/// than the mixers wait makes one of its own, so a few are allowed.
#[test]
fn a_tone_goes_through_the_mix_without_holes() {
    gst::init().unwrap();
    engine_context::clock_and_base_time();
    let runs: Vec<_> = [1024, 1152].map(|samples| std::thread::spawn(move || (samples, holes_in_the_mix(samples)))).into();
    for run in runs {
        let (samples, (holes, delay)) = run.join().unwrap();
        assert!(holes.len() <= 3, "with buffers of {samples} samples: {} holes of {holes:?} samples", holes.len());
        assert_eq!(delay, gst::ClockTime::from_mseconds(10), "a mixer delays the sound no more than GStreamer's own block does");
    }
}

/// The silent runs in 4 s of the mix of a tone whose buffers have `samples` samples, and how much later than the layer's mixer
/// the channel's gets the sound.
fn holes_in_the_mix(samples: u32) -> (Vec<usize>, gst::ClockTime) {
    let id = format!("tone-{}-{samples}", std::process::id());
    let producer = crate::producer::Producer::spawn(
        &serde_json::from_value(serde_json::json!({
            "id": id,
            "pipeline": format!("audiotestsrc is-live=true freq=440 samplesperbuffer={samples}"),
            "has_video": false,
            "has_audio": true
        }))
        .unwrap(),
    )
    .unwrap();
    let mut spec = channel_spec(serde_json::json!([
        { "layer": 1, "front": "a", "a": { "source": format!("prod={id}"), "audio": true } }
    ]));
    spec.id = id.clone();
    let channel = Channel::new(&spec).unwrap();
    let reader = gst::parse::launch(&format!(
        "intersrc producer-name=ch={id}=a ! audioconvert ! audio/x-raw,format=F32LE,channels=1,layout=interleaved \
         ! appsink name=sink sync=false"
    ))
    .unwrap()
    .downcast::<gst::Pipeline>()
    .unwrap();
    engine_context::configure_pipeline(&reader);
    let sound = Arc::new(Mutex::new(Vec::<f32>::new()));
    let heard = sound.clone();
    reader.by_name("sink").unwrap().downcast::<gstreamer_app::AppSink>().unwrap().set_callbacks(
        gstreamer_app::AppSinkCallbacks::builder()
            .new_sample(move |sink| {
                let sample = sink.pull_sample().unwrap();
                let data = sample.buffer().unwrap().map_readable().unwrap();
                let values = data.as_chunks().0.iter().map(|bytes| f32::from_le_bytes(*bytes));
                heard.lock().unwrap().extend(values);
                Ok(gst::FlowSuccess::Ok)
            })
            .build(),
    );
    reader.set_state(gst::State::Playing).unwrap();
    producer.pipeline().set_state(gst::State::Playing).unwrap();
    channel.start().unwrap();
    // As the engine's bus watch does: the source announces its latency when it joins.
    let (bus, end) = (channel.pipeline().bus().unwrap(), Instant::now() + Duration::from_secs(5));
    while let Some(left) = end.checked_duration_since(Instant::now()) {
        let message = bus.timed_pop_filtered(gst::ClockTime::try_from(left).unwrap(), &[gst::MessageType::Latency]);
        if message.is_some() {
            let _ = channel.pipeline().recalculate_latency();
        }
    }
    let upstream = |mixer: &str| {
        let mut latency = gst::query::Latency::new();
        assert!(channel.pipeline().by_name(mixer).unwrap().sink_pads()[0].peer_query(&mut latency));
        latency.result().1
    };
    let delay = upstream("amix") - upstream("amix_1");
    for pipeline in [&reader, channel.pipeline(), producer.pipeline()] {
        pipeline.set_state(gst::State::Null).unwrap();
    }

    let sound = sound.lock().unwrap();
    // The first second is the start: the latency of the source comes with its first buffer.
    let start = sound.iter().position(|value| value.abs() > 0.03).expect("the tone is heard") + 48_000;
    assert!(sound.len() > start + 3 * 48_000, "only {} samples came", sound.len());
    // A 440 Hz tone is never this quiet for more than a sample or two.
    let holes = sound[start..].split(|value| value.abs() > 1e-4).map(<[f32]>::len).filter(|silent| *silent > 8).collect();
    (holes, delay)
}
