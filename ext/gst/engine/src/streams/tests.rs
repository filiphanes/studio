use super::*;
use gst::prelude::*;

#[test]
fn decibels_pack_into_bytes() {
    assert_eq!(db_byte(0.0), 255);
    assert_eq!(db_byte(6.0), 255, "above full scale clamps");
    assert_eq!(db_byte(-60.0), 0);
    assert_eq!(db_byte(-90.0), 0, "below the floor clamps");
    assert_eq!(db_byte(-30.0), 128, "round(0.5 × 255)");
    assert_eq!(db_byte(-6.0), 230, "round(0.9 × 255)");
    assert_eq!(db_byte(f64::NAN), 0);
    assert_eq!(db_byte(f64::NEG_INFINITY), 0);
    assert_eq!(db_byte(-f64::MAX), 0);
}

/// The levels of the first `level` message of a half-volume sine: mono, or panned hard left to stereo.
fn first_level(stereo: bool) -> [f64; 4] {
    gst::init().unwrap();
    let pan = if stereo {
        "audiopanorama panorama=-1 method=simple ! "
    } else {
        ""
    };
    let pipeline = gst::parse::launch(&format!(
        "audiotestsrc num-buffers=20 volume=0.5 ! audio/x-raw,channels=1 ! {pan}\
         level post-messages=true interval=10000000 ! fakesink"
    ))
    .unwrap();
    pipeline.set_state(gst::State::Playing).unwrap();
    let bus = pipeline.bus().unwrap();
    let levels = loop {
        let msg = bus
            .timed_pop_filtered(
                gst::ClockTime::from_seconds(5),
                &[gst::MessageType::Element],
            )
            .expect("a level message");
        if let Some(structure) = msg.structure()
            && structure.name() == "level"
        {
            break level_db(structure).expect("peak and rms");
        }
    };
    pipeline.set_state(gst::State::Null).unwrap();
    levels
}

#[test]
fn a_level_message_reads_both_sides_and_mono_doubles_channel_zero() {
    let [peak_l, peak_r, rms_l, rms_r] = first_level(true);
    assert!(
        (peak_l + 6.0).abs() < 0.5,
        "a half-volume sine peaks at -6 dB: {peak_l}"
    );
    assert!(peak_r < -60.0, "the right side is silent: {peak_r}");
    assert!(rms_l < peak_l && rms_r < -60.0);
    let [peak_l, peak_r, rms_l, rms_r] = first_level(false);
    assert_eq!(peak_l, peak_r, "mono reads channel 0 for both sides");
    assert_eq!(rms_l, rms_r);
    assert!((peak_l + 6.0).abs() < 0.5, "{peak_l}");
    assert_eq!(level_db(&gst::Structure::new_empty("level")), None);
}

#[test]
fn a_loudness_payload_keeps_silence_and_uses_the_st03_field_names() {
    gst::init().unwrap();
    let spec = LoudnessSpec {
        subject: "playout/main/@loudness".into(),
        element: None,
        interval: 500,
    };
    let stream = Loudness::new("master-meter", &spec);
    assert_eq!(stream.element, "master-meter");
    let structure = gst::Structure::builder("stromdsp-meter")
        .field("momentary", -23.1f64)
        .field("short-term", -23.0f64)
        .field("integrated", -23.2f64)
        .field("loudness-range", 4.1f64)
        .field("true-peak-max", -1.2f64)
        .field("sample-peak-max", -1.0f64)
        .field("correlation", 0.98f64)
        .field("channels", 2i32)
        .build();
    let payload = stream
        .payload(&structure, 1730000000000.0)
        .expect("a payload");
    assert_eq!(payload["momentary"], -23.1);
    assert_eq!(payload["shortTerm"], -23.0);
    assert_eq!(payload["integrated"], -23.2);
    assert_eq!(payload["range"], 4.1);
    assert_eq!(payload["truePeak"], -1.2);
    assert_eq!(payload["samplePeak"], -1.0);
    assert_eq!(payload["correlation"], 0.98);
    assert_eq!(payload["channels"], 2);
    assert_eq!(payload["time"], 1730000000000.0);
    // Silence is -200 from the element (never NaN or -Infinity).
    let silent = gst::Structure::builder("stromdsp-meter")
        .field("momentary", -200.0f64)
        .field("integrated", -200.0f64)
        .build();
    let payload = stream.payload(&silent, 1.0).expect("a payload");
    assert_eq!(payload["momentary"], -200.0);
    assert_eq!(payload["integrated"], -200.0);
}

#[test]
fn a_meter_frames_its_elements_in_order_and_falls_silent_once() {
    let mut meter = Meter::new(&MeterSpec {
        subject: "m".into(),
        elements: vec!["a".into(), "b".into()],
    });
    let start = Instant::now();
    assert_eq!(meter.frame(start), None, "nothing before the first level");
    meter.update("b", [0.0, 0.0, -60.0, -60.0], start);
    let frame = meter.frame(start).unwrap();
    assert_eq!(frame.payload, vec![0, 0, 0, 0, 255, 255, 0, 0]);
    assert!(frame.bytes);
    let later = start + Duration::from_secs(1);
    assert_eq!(
        meter.frame(later).unwrap().payload,
        vec![0; 8],
        "one silent frame after the levels stop"
    );
    assert_eq!(meter.frame(later), None, "then nothing");
}
