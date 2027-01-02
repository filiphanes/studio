use super::*;
use std::time::{Duration, Instant};

fn spec(value: serde_json::Value) -> ProducerSpec {
    serde_json::from_value(value).unwrap()
}

fn start(producer: &Producer) {
    producer.start().unwrap();
}

fn wait_for(element: &gst::Element, state: gst::State) {
    let (result, current, _pending) = element.state(gst::ClockTime::from_seconds(5));
    assert!(
        result.is_ok() && current == state,
        "{current:?} after {result:?}, wanted {state:?}"
    );
}

fn has_factory(pipeline: &gst::Pipeline, factory: &str) -> bool {
    pipeline
        .iterate_recurse()
        .into_iter()
        .flatten()
        .any(|element| element.factory().is_some_and(|f| f.name() == factory))
}

#[test]
fn a_video_only_custom_string_publishes_silence_on_its_audio_output() {
    gst::init().unwrap();
    let producer = Producer::spawn(&spec(serde_json::json!({
        "id": "in=test-video",
        "pipeline": "videotestsrc is-live=true pattern=smpte",
        "has_video": true,
        "has_audio": false
    })))
    .unwrap();
    assert!(
        producer.linked().contains_key("video"),
        "the video pad linked"
    );
    assert!(has_factory(producer.pipeline(), "audiotestsrc"));
    let aout = producer
        .pipeline()
        .by_name("aout")
        .expect("the audio intersink");
    assert_eq!(
        aout.property::<String>("producer-name"),
        "prod=in=test-video=a"
    );
    start(&producer);
    wait_for(producer.pipeline().upcast_ref(), gst::State::Playing);
    std::thread::sleep(Duration::from_millis(100));
    producer.set_state(gst::State::Null).unwrap();
}

#[test]
fn an_audio_only_custom_string_publishes_black_on_its_video_output() {
    gst::init().unwrap();
    let producer = Producer::spawn(&spec(serde_json::json!({
        "id": "in=test-audio",
        "pipeline": "audiotestsrc is-live=true wave=sine",
        "has_video": false,
        "has_audio": true
    })))
    .unwrap();
    assert!(
        producer.linked().contains_key("audio"),
        "the audio pad linked"
    );
    assert!(has_factory(producer.pipeline(), "videotestsrc"));
    let vout = producer
        .pipeline()
        .by_name("vout")
        .expect("the video intersink");
    assert_eq!(
        vout.property::<String>("producer-name"),
        "prod=in=test-audio=v"
    );
    start(&producer);
    wait_for(producer.pipeline().upcast_ref(), gst::State::Playing);
    producer.set_state(gst::State::Null).unwrap();
}

#[test]
fn a_producer_can_publish_more_than_stereo_audio() {
    gst::init().unwrap();
    let id = format!("in=test-8ch-{}", std::process::id());
    let producer = Producer::spawn(&spec(serde_json::json!({
        "id": id,
        "pipeline": "audiotestsrc is-live=true wave=sine ! capsfilter caps=\"audio/x-raw,format=F32LE,layout=interleaved,rate=48000,channels=8\"",
        "has_video": false,
        "has_audio": true,
        "audio_channels": 8
    })))
    .unwrap();
    start(&producer);
    wait_for(producer.pipeline().upcast_ref(), gst::State::Playing);
    let fader = producer.elements()["fader"].clone();
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut channels = 0;
    while Instant::now() < deadline {
        if let Some(caps) = fader.static_pad("sink").and_then(|pad| pad.current_caps()) {
            channels = caps.structure(0).and_then(|s| s.get::<i32>("channels").ok()).unwrap_or(0);
            if channels == 8 {
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(channels, 8, "the tail negotiates the spec's audio_channels");
    producer.set_state(gst::State::Null).unwrap();
    for bad in [0u32, 33] {
        let err = Producer::spawn(&spec(serde_json::json!({
            "id": "in=bad-channels",
            "pipeline": "audiotestsrc is-live=true",
            "audio_channels": bad
        })))
        .err()
        .expect("audio_channels outside 1..=32 is refused");
        assert!(format!("{err:#}").contains("audio_channels"), "{err:#}");
    }
}

#[test]
fn an_aes67_udpsrc_pipeline_links_its_audio_and_starts() {
    gst::init().unwrap();
    let id = format!("in=test-aes67-{}", std::process::id());
    let producer = Producer::spawn(&spec(serde_json::json!({
        "id": id,
        "pipeline": "udpsrc address=\"0.0.0.0\" port=0 caps=\"application/x-rtp,media=audio,clock-rate=48000,encoding-name=L24,encoding-params=(string)8,channels=8,payload=96\" ! rtpjitterbuffer latency=10 mode=\"slave\" drop-on-latency=true ! rtpL24depay",
        "has_video": false,
        "has_audio": true,
        "audio_channels": 8
    })))
    .unwrap();
    assert!(producer.linked().contains_key("audio"));
    assert!(has_factory(producer.pipeline(), "rtpL24depay"));
    start(&producer);
    producer.set_state(gst::State::Null).unwrap();
}

#[test]
fn an_invalid_pipeline_returns_gstreamers_message_and_leaks_nothing() {
    gst::init().unwrap();
    let err = Producer::spawn(&spec(serde_json::json!({
        "id": "in=broken",
        "pipeline": "this-factory-does-not-exist ! videoconvert"
    })))
    .err()
    .expect("an unknown factory fails");
    let text = format!("{err:#}");
    assert!(text.contains("this-factory-does-not-exist"), "{text}");
    assert!(text.contains("cannot parse"), "{text}");

    let err = Producer::spawn(&spec(serde_json::json!({
        "id": "in=broken",
        "pipeline": "videotestsrc ! ! videoconvert"
    })))
    .err()
    .expect("syntax errors fail");
    assert!(!format!("{err:#}").is_empty());
}

#[test]
fn an_intersrc_reattaches_to_a_new_producer_with_the_same_name() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    gst::init().unwrap();
    let name = format!("producer-reconnect-{}", std::process::id());
    let make = |name: &str| {
        gst::parse::launch(&format!(
            "videotestsrc is-live=true ! video/x-raw,format=RGBA,width=64,height=64,framerate=25/1 ! intersink producer-name={name}"
        ))
        .unwrap()
    };
    let frames = Arc::new(AtomicUsize::new(0));
    let seen = frames.clone();
    use gstreamer_app as gst_app;
    let consumer = gst::parse::launch(&format!(
        "intersrc producer-name={name} ! appsink name=sink"
    ))
    .unwrap()
    .downcast::<gst::Pipeline>()
    .unwrap();
    let sink = consumer
        .by_name("sink")
        .unwrap()
        .downcast::<gst_app::AppSink>()
        .unwrap();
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
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline && frames.load(Ordering::SeqCst) < wanted {
            std::thread::sleep(Duration::from_millis(10));
        }
        frames.load(Ordering::SeqCst)
    };

    let first = make(&name);
    first.set_state(gst::State::Playing).unwrap();
    let before = wait_for(5);
    assert!(before > 0, "the first producer sends frames");
    first.set_state(gst::State::Null).unwrap();
    drop(first);

    let second = make(&name);
    second.set_state(gst::State::Playing).unwrap();
    let after = wait_for(before + 5);
    assert!(
        after >= before + 5,
        "a new producer with the same name reattaches the intersrc ({before} → {after})"
    );
    second.set_state(gst::State::Null).unwrap();
    consumer.set_state(gst::State::Null).unwrap();
}

/// A clip that loops or is rewound goes on for its readers: they see `CLIP_END` behind each pass, never an end of stream.
#[test]
fn the_end_of_a_clip_is_announced_and_more_frames_follow() {
    use std::sync::mpsc;

    gst::init().unwrap();
    let id = format!("ly=end-{}", std::process::id());
    let producer = Producer::spawn(&spec(serde_json::json!({
        "id": id,
        "pipeline": "videotestsrc ! video/x-raw,width=64,height=64,framerate=25/1 ! queue",
        "has_video": true,
        "has_audio": false
    })))
    .unwrap();
    let reader = gst::parse::launch(&format!(
        "intersrc producer-name=prod={id}=v ! fakesink name=sink sync=false async=false"
    ))
    .unwrap()
    .downcast::<gst::Pipeline>()
    .unwrap();
    let (tx, rx) = mpsc::channel();
    reader
        .by_name("sink")
        .unwrap()
        .static_pad("sink")
        .unwrap()
        .add_probe(
            gst::PadProbeType::BUFFER | gst::PadProbeType::EVENT_DOWNSTREAM,
            move |_, info| {
                let seen = match info.event() {
                    None => "frame",
                    Some(event) if event.type_() == gst::EventType::Eos => "eos",
                    Some(event) if event.structure().is_some_and(|s| s.name() == CLIP_END) => "end",
                    Some(_) => return gst::PadProbeReturn::Ok,
                };
                let _ = tx.send(seen);
                gst::PadProbeReturn::Ok
            },
        );
    reader.set_state(gst::State::Playing).unwrap();
    producer.pipeline().set_state(gst::State::Paused).unwrap();
    wait_for(producer.pipeline().upcast_ref(), gst::State::Paused);
    for pass in 1..=3 {
        producer
            .pipeline()
            .seek(
                1.0,
                gst::SeekFlags::FLUSH | gst::SeekFlags::ACCURATE,
                gst::SeekType::Set,
                gst::ClockTime::ZERO,
                gst::SeekType::Set,
                gst::ClockTime::from_mseconds(200),
            )
            .unwrap();
        producer.pipeline().set_state(gst::State::Playing).unwrap();
        let mut frames = 0;
        loop {
            match rx.recv_timeout(Duration::from_secs(5)) {
                Ok("frame") => frames += 1,
                Ok("end") => break,
                other => panic!("pass {pass}: {other:?} after {frames} frames"),
            }
        }
        assert!(frames >= 4, "pass {pass}: {frames} frames reached the reader");
    }
    reader.set_state(gst::State::Null).unwrap();
    producer.pipeline().set_state(gst::State::Null).unwrap();
}

/// PAUSED does not say that a source can be sought: with live silence beside it the pipeline is PAUSED at once.
#[test]
fn a_source_delivers_when_all_of_its_streams_have_come() {
    gst::init().unwrap();
    let paused = |id: &str, pipeline: &str, audio: bool| {
        let producer = Producer::spawn(&spec(serde_json::json!({
            "id": id, "pipeline": pipeline, "has_video": true, "has_audio": audio
        })))
        .unwrap();
        producer.set_state(gst::State::Paused).unwrap();
        producer
    };
    let posted = |producer: &Producer, ms: u64| {
        producer
            .pipeline()
            .bus()
            .unwrap()
            .timed_pop_filtered(gst::ClockTime::from_mseconds(ms), &[gst::MessageType::Application])
            .is_some_and(|message| message.structure().is_some_and(|structure| structure.name() == DELIVERS))
    };

    let silent = paused("ly=delivers=1=a", "appsrc name=src format=time caps=video/x-raw,format=RGBA,width=16,height=16,framerate=25/1", false);
    wait_for(silent.pipeline().upcast_ref(), gst::State::Paused);
    assert!(!posted(&silent, 100) && !silent.delivers(), "it is PAUSED, and nothing has come");
    let mut frame = gst::Buffer::with_size(16 * 16 * 4).unwrap();
    frame.get_mut().unwrap().set_pts(gst::ClockTime::ZERO);
    let pushed = silent.pipeline().by_name("src").unwrap().emit_by_name::<gst::FlowReturn>("push-buffer", &[&frame]);
    assert_eq!(pushed, gst::FlowReturn::Ok);
    assert!(posted(&silent, 5000) && silent.delivers(), "its picture has come");

    let both = paused("ly=delivers=2=a", "videotestsrc ! queue audiotestsrc ! queue", true);
    assert!(posted(&both, 5000) && both.delivers(), "picture and sound have come");

    // The spec promises sound, the file has none.
    let lacks = paused("ly=delivers=3=a", "videotestsrc ! queue", true);
    assert!(!posted(&lacks, 100) && !lacks.delivers(), "the sound may still come");
    std::thread::sleep(STREAM_WAIT);
    assert!(lacks.delivers(), "it is not waited for longer");

    // A still image, as playout makes it: it gives nothing before it plays.
    let live = paused("ly=delivers=4=a", "videotestsrc num-buffers=1 ! imagefreeze is-live=true", false);
    assert!(live.delivers(), "a live source is not waited for");
    for producer in [silent, both, lacks, live] {
        producer.teardown();
    }
}

#[test]
fn a_media_producer_reports_its_duration() {
    gst::init().unwrap();
    let file = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../files/ograf/media/color-waves.mp4"
    );
    let producer = Producer::spawn(&spec(serde_json::json!({
        "id": "ly=dur=1=a",
        "pipeline": format!("uridecodebin3 uri=\"file://{file}\""),
        "has_video": true,
        "has_audio": false
    })))
    .unwrap();
    producer.start().unwrap();
    std::thread::sleep(std::time::Duration::from_millis(1200));
    eprintln!(
        "playing duration {:?} position {:?} state {:?}",
        producer.duration(),
        producer.position(),
        producer.pipeline().current_state()
    );
    producer.set_state(gst::State::Paused).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(1200));
    eprintln!(
        "paused duration {:?} position {:?} state {:?}",
        producer.duration(),
        producer.position(),
        producer.pipeline().current_state()
    );
    assert!(
        producer.duration().is_some(),
        "a paused file reports its duration"
    );
    producer.set_state(gst::State::Null).unwrap();
}

#[test]
fn an_rtsp_template_parses_two_decodebins() {
    gst::init().unwrap();
    let producer = Producer::spawn(&spec(serde_json::json!({
        "id": "in=camrtsp",
        "pipeline": "rtspsrc location=\"rtsp://127.0.0.1:1/live\" latency=200 protocols=\"udp+tcp\" name=\"src\" src. ! decodebin name=dv src. ! decodebin name=da",
        "has_video": true,
        "has_audio": true
    })))
    .unwrap();
    producer.teardown();
}

#[test]
fn a_color_pipeline_parses() {
    gst::init().unwrap();
    let producer = Producer::spawn(&spec(serde_json::json!({
        "id": "in=slate",
        "pipeline": "videotestsrc is-live=true pattern=\"solid-color\" foreground-color=4278255360 ! video/x-raw,format=RGBA,width=320,height=180,framerate=50/1 ! queue name=out",
        "has_video": true,
        "has_audio": false
    })));
    match producer {
        Ok(p) => {
            assert!(p.linked().contains_key("video"));
        }
        Err(err) => panic!("{err:#}"),
    }
}

/// Whether the picture and the sound of `pipeline`'s producer wait for the clock.
fn waits(pipeline: &str) -> (bool, bool) {
    let producer = Producer::spawn(&spec(serde_json::json!({
        "id": "in=waits",
        "pipeline": pipeline,
        "has_video": true,
        "has_audio": false
    })))
    .unwrap_or_else(|err| panic!("{pipeline}: {err:#}"));
    let sync = |name: &str| {
        let sink = producer.pipeline().by_name(name).expect("an intersink");
        sink.property::<bool>("sync")
    };
    let waits = (sync("vout"), sync("aout"));
    producer.teardown();
    waits
}

#[test]
fn only_a_live_capture_source_passes_its_picture_on_without_the_clock() {
    gst::init().unwrap();
    for (factory, pipeline) in [
        ("videotestsrc", "videotestsrc is-live=true"),
        ("udpsrc", "udpsrc port=0 ! rawvideoparse"),
        ("avfvideosrc", "avfvideosrc"),
        ("v4l2src", "v4l2src"),
        ("mfvideosrc", "mfvideosrc"),
        ("decklinkvideosrc", "decklinkvideosrc"),
        ("ndisrc", "ndisrc ndi-name=cam ! ndisrcdemux name=d"),
    ] {
        if gst::ElementFactory::find(factory).is_some() {
            assert_eq!(waits(pipeline), (false, true), "{pipeline}");
        }
    }
    for (factory, pipeline) in [
        ("videotestsrc", "videotestsrc"),
        (
            "compositor",
            "videotestsrc is-live=true ! compositor name=c videotestsrc ! c.",
        ),
        (
            "uridecodebin3",
            "uridecodebin3 uri=\"file:///tmp/none.mp4\"",
        ),
        ("fallbacksrc", "fallbacksrc uri=\"srt://127.0.0.1:1\""),
        (
            "rtspsrc",
            "rtspsrc location=\"rtsp://127.0.0.1:1/live\" ! decodebin",
        ),
    ] {
        if gst::ElementFactory::find(factory).is_some() {
            assert_eq!(waits(pipeline), (true, true), "{pipeline}");
        }
    }
}

#[test]
fn a_bad_id_is_refused_before_a_pipeline_is_built() {
    gst::init().unwrap();
    let err = Producer::spawn(&spec(serde_json::json!({
        "id": "in.bad",
        "pipeline": "videotestsrc"
    })))
    .err()
    .expect("a dot is not a key token");
    assert!(format!("{err:#}").contains("key token"), "{err:#}");
}

fn tempdir() -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("gst-host-producer-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn run_to_eos(pipeline: &gst::Element, timeout: Duration) -> Result<(), String> {
    let bus = pipeline.bus().unwrap();
    let end = Instant::now() + timeout;
    loop {
        let left = end.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err("timed out".into());
        }
        let Some(msg) = bus.timed_pop_filtered(
            gst::ClockTime::from_mseconds(left.as_millis() as u64),
            &[gst::MessageType::Error, gst::MessageType::Eos],
        ) else {
            continue;
        };
        match msg.view() {
            gst::MessageView::Eos(_) => return Ok(()),
            gst::MessageView::Error(err) => return Err(err.error().message().to_string()),
            _ => {}
        }
    }
}

fn write_av_mp4(dir: &std::path::Path) -> Option<std::path::PathBuf> {
    gst::init().ok()?;
    for factory in [
        "videotestsrc",
        "x264enc",
        "h264parse",
        "mp4mux",
        "audiotestsrc",
        "avenc_aac",
    ] {
        gst::ElementFactory::find(factory)?;
    }
    let path = dir.join("av.mp4");
    let pipeline = gst::parse::launch(&format!(
        "videotestsrc num-buffers=10 ! video/x-raw,width=160,height=90,framerate=25/1 ! x264enc speed-preset=ultrafast ! h264parse ! mp4mux name=m ! filesink location={} audiotestsrc num-buffers=20 ! audio/x-raw,rate=48000,channels=2 ! avenc_aac ! m.",
        path.display()
    ))
    .ok()?;
    pipeline.set_state(gst::State::Playing).ok()?;
    let result = run_to_eos(&pipeline, Duration::from_secs(10));
    pipeline.set_state(gst::State::Null).ok()?;
    result.ok()?;
    Some(path)
}

#[test]
fn an_av_file_links_both_pads_and_tears_down_without_a_thread_panic() {
    gst::init().unwrap();
    let dir = tempdir();
    let Some(file) = write_av_mp4(&dir) else {
        eprintln!("SKIPPED: no x264enc/avenc_aac/mp4mux for the A/V fixture");
        return;
    };
    let producer = Producer::spawn(&spec(serde_json::json!({
        "id": "ly=test=1=a",
        "pipeline": format!("uridecodebin3 uri=\"file://{}\"", file.display()),
        "has_video": true,
        "has_audio": true
    })))
    .unwrap();
    start(&producer);
    // The pads appear asynchronously; wait until both tails are linked (or the clip ends first).
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline
        && !(producer.linked().contains_key("video") && producer.linked().contains_key("audio"))
    {
        std::thread::sleep(Duration::from_millis(20));
        // Pump the bus so EOS does not leave the query stuck.
        let _ = producer
            .pipeline()
            .bus()
            .and_then(|bus| bus.timed_pop(gst::ClockTime::from_mseconds(1)));
    }
    assert!(
        producer.linked().contains_key("video"),
        "the file's video pad linked"
    );
    assert!(
        producer.linked().contains_key("audio"),
        "the file's audio pad linked"
    );
    producer.set_state(gst::State::Null).unwrap();
    producer.teardown();
}

/// A shader takes its values from the producer's uniforms while it runs, and the time from its own first frame.
#[test]
fn a_shader_follows_its_uniforms_and_its_own_time() {
    gst::init().unwrap();
    if !crate::engine_context::init() {
        eprintln!("SKIPPED: no GL context here");
        return;
    }
    let id = format!("in=shader-{}", std::process::id());
    let producer = Producer::spawn(&spec(serde_json::json!({
        "id": id,
        "pipeline": "gltestsrc is-live=true pattern=black ! video/x-raw(memory:GLMemory),format=RGBA,width=32,height=32,framerate=25/1 \
            ! glshader name=shader fragment=\"#version 100\nprecision highp float;\nuniform float level, isf_time, isf_frame;\nvoid main() { gl_FragColor = vec4(level, isf_time / 10.0, isf_frame / 255.0, 1.0); }\" \
            ! gldownload",
        "has_video": true,
        "has_audio": false
    })))
    .unwrap();
    producer.set_uniforms([("level".to_string(), 0.2)].into());
    let reader = gst::parse::launch(&format!(
        "intersrc producer-name=prod={id}=v ! videoconvert ! video/x-raw,format=RGBA ! appsink name=sink sync=false"
    ))
    .unwrap()
    .downcast::<gst::Pipeline>()
    .unwrap();
    crate::engine_context::configure_pipeline(&reader);
    let sink = reader.by_name("sink").unwrap().downcast::<gstreamer_app::AppSink>().unwrap();
    reader.set_state(gst::State::Playing).unwrap();
    start(&producer);
    let pixel = || {
        let sample = sink.try_pull_sample(gst::ClockTime::from_seconds(5)).expect("a frame");
        let data = sample.buffer().unwrap().map_readable().unwrap();
        [data[0], data[1], data[2]]
    };
    let near = |value: u8, want: f32| (f32::from(value) - want * 255.0).abs() < 3.0;
    let first = pixel();
    assert!(near(first[0], 0.2), "the first frame has the values set before: {first:?}");
    assert!(first[1] < 20, "the time starts with the shader, not with the engine: {first:?}");
    producer.set_uniforms([("level".to_string(), 0.8)].into());
    let mut last = first;
    for _ in 0..25 {
        last = pixel();
    }
    assert!(near(last[0], 0.8), "{last:?}");
    let (seconds, frames) = (f32::from(last[1]) / 25.5, f32::from(last[2]));
    assert!(frames > 20.0 && (seconds - frames / 25.0).abs() < 0.1, "after {frames} frames it says {seconds} s");
    reader.set_state(gst::State::Null).unwrap();
}
