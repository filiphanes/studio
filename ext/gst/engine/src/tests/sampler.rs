use super::*;
use crate::producer::{Producer, ProducerSpec};
use serde_json::{Value as Json, json};

fn spec(areas: Json) -> SamplerSpec {
    serde_json::from_value(json!({ "id": "s", "source": "prod=in=t", "frames": "dmx/effect/1/@rgb", "rate": 60, "areas": areas })).unwrap()
}

/// The points of a cell, as x and y.
fn cells(areas: Json, width: u32, height: u32) -> Vec<(Vec<u32>, Vec<u32>)> {
    let mut out = Vec::new();
    Points::new(&spec(areas), width, height).each(|xs, ys, _| out.push((xs.to_vec(), ys.to_vec())));
    out
}

#[test]
fn an_area_without_a_size_is_the_pixel_it_lies_on() {
    let pick = |x: f64, y: f64| cells(json!([{ "x": x, "y": y }]), 1920, 1080);
    assert_eq!(pick(0.0, 0.0), [(vec![0], vec![0])]);
    assert_eq!(pick(0.5, 0.25), [(vec![960], vec![270])]);
    assert_eq!(pick(1.0, 1.0), [(vec![1919], vec![1079])], "the edge belongs to the last pixel");
}

#[test]
fn cells_cut_an_area_without_a_gap_and_small_ones_read_every_pixel() {
    let got = cells(json!([{ "x": 0.0, "y": 0.5, "width": 1.0, "height": 0.5, "columns": 3, "rows": 2 }]), 10, 8);
    let x: Vec<_> = got[..3].iter().map(|(xs, _)| xs.clone()).collect();
    assert_eq!(x, [vec![0, 1, 2], vec![3, 4, 5, 6], vec![7, 8, 9]]);
    assert_eq!((got[0].1.clone(), got[3].1.clone()), (vec![4, 5], vec![6, 7]), "row by row");
    // More cells than pixels: each reads the pixel it lies on.
    let fine = cells(json!([{ "x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0, "columns": 4 }]), 2, 1);
    assert_eq!(fine.iter().map(|(xs, _)| xs[0]).collect::<Vec<_>>(), [0, 0, 1, 1]);
}

#[test]
fn a_picture_costs_the_same_at_every_size() {
    let count = |areas: Json, w, h| cells(areas, w, h).iter().map(|(xs, ys)| xs.len() * ys.len()).sum::<usize>();
    let whole = json!([{ "x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0 }]);
    assert_eq!(count(whole.clone(), 1920, 1080), CELL_POINTS_MAX);
    assert_eq!(count(whole, 3840, 2160), CELL_POINTS_MAX);
    let wall = json!([{ "x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0, "columns": 64, "rows": 64 }]);
    assert!(count(wall, 3840, 2160) <= POINTS);
    // A line of pixels has its points along the line.
    let line = cells(json!([{ "x": 0.0, "y": 0.5, "width": 1.0, "height": 0.0 }]), 1920, 1080);
    assert_eq!((line[0].0.len(), line[0].1.len()), (CELL_POINTS_MAX, 1));
}

#[test]
fn a_spec_is_checked() {
    let valid = |patch: Json| {
        let mut spec = json!({ "id": "s", "source": "ch=main", "frames": "a/@b", "areas": [{ "x": 0.5, "y": 0.5 }] });
        spec.as_object_mut().unwrap().extend(patch.as_object().unwrap().clone());
        serde_json::from_value::<SamplerSpec>(spec).is_ok_and(|spec| spec.validate().is_ok())
    };
    assert!(valid(json!({})) && valid(json!({ "areas": [] })) && valid(json!({ "rate": 12.5 })));
    for bad in [
        json!({ "source": "main" }),
        json!({ "source": "ch=" }),
        json!({ "frames": "a/*" }),
        json!({ "frames": "" }),
        json!({ "rate": 0 }),
        json!({ "rate": 1000 }),
        json!({ "areas": [{ "x": 1.5, "y": 0 }] }),
        json!({ "areas": [{ "x": 0, "y": 0, "columns": 0 }] }),
        json!({ "areas": [{ "x": 0, "y": 0, "columns": 65, "rows": 64 }] }),
        json!({ "areas": [{ "x": 0, "y": 0, "columns": 4_294_967_295u32, "rows": 4_294_967_295u32 }] }),
        json!({ "areas": [{ "x": 0, "y": 0, "colors": 17 }] }),
        json!({ "fade": -1 }),
    ] {
        assert!(!valid(bad.clone()), "{bad}");
    }
}

/// One frame of a launch line's appsink `out`.
fn picture(launch: &str) -> gst::Sample {
    gst::init().unwrap();
    let pipeline = gst::parse::launch(&format!("{launch} ! appsink name=out sync=false")).unwrap().downcast::<gst::Pipeline>().unwrap();
    let out = pipeline.by_name("out").unwrap().downcast::<gst_app::AppSink>().unwrap();
    pipeline.set_state(gst::State::Playing).unwrap();
    let sample = out.pull_sample().unwrap();
    pipeline.set_state(gst::State::Null).unwrap();
    sample
}

/// The colors of the seven upper bars of the SMPTE pattern, in `format`.
fn bars(format: &str) -> Vec<u8> {
    // 322 wide: no plane is a multiple of its row alignment, so a wrong stride would show.
    let sample = picture(&format!("videotestsrc num-buffers=1 pattern=smpte ! video/x-raw,format=RGBA,width=322,height=240 ! videoconvert ! video/x-raw,format={format}"));
    let areas: Vec<Json> = (0..7).map(|i| json!({ "x": (f64::from(i) + 0.25) / 7.0, "y": 0.1, "width": 0.5 / 7.0, "height": 0.4 })).collect();
    State::new(spec(json!(areas))).take(&sample, Instant::now()).unwrap().unwrap()
}

#[test]
fn every_format_gives_the_same_colors() {
    let rgba = bars("RGBA");
    assert_eq!(rgba.len(), 21);
    assert_eq!(rgba[..3], [rgba[0]; 3], "the first bar is grey");
    assert!(rgba[15] < 10 && rgba[16] < 10 || rgba[16] < 10 && rgba[17] < 10, "red and blue are pure: {rgba:?}");
    for format in ["BGRA", "NV12", "I420"] {
        let got = bars(format);
        assert!(got.iter().zip(&rgba).all(|(a, b)| a.abs_diff(*b) <= 3), "{format}: {got:?}, not {rgba:?}");
    }
}

#[test]
fn a_cell_is_the_average_of_its_pixels() {
    // Black and white checks of one pixel: every cell of two pixels and more is the middle between them.
    let sample = picture("videotestsrc num-buffers=1 pattern=checkers-1 foreground-color=0xffffffff ! video/x-raw,format=RGBA,width=64,height=64");
    let mut state = State::new(spec(json!([{ "x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0, "columns": 4, "rows": 4 }])));
    let rgb = state.take(&sample, Instant::now()).unwrap().unwrap();
    assert_eq!(rgb.len(), 48);
    let sums: Vec<u32> = rgb.chunks(3).map(|c| c.iter().map(|v| u32::from(*v)).sum()).collect();
    assert!(sums.iter().all(|s| *s == sums[0] && *s > 100), "{sums:?}");
}

#[test]
fn a_frame_like_the_last_goes_out_once_a_second_and_the_rate_is_kept() {
    let sample = picture("videotestsrc num-buffers=1 ! video/x-raw,format=RGBA,width=64,height=64");
    let mut state = State::new(SamplerSpec { rate: 25.0, ..spec(json!([{ "x": 0.5, "y": 0.5 }])) });
    let start = Instant::now();
    let mut due = 0;
    let mut sent = Vec::new();
    for frame in 0..120u32 {
        let now = start + Duration::from_secs(1) * frame / 60;
        let before = state.due;
        if state.take(&sample, now).unwrap().is_some() {
            sent.push(frame);
        }
        due += u32::from(state.due != before);
    }
    assert_eq!(due, 50, "25 of 60 frames a second are read");
    assert_eq!(sent.len(), 2, "{sent:?}");
    assert!((60..64).contains(&sent[1]), "{sent:?}");
}

#[test]
fn a_palette_takes_its_place_in_the_frame_and_is_the_same_in_every_format() {
    // Four of the seven bars and a grey cell on either side of them.
    let areas = json!([{ "x": 0.02, "y": 0.2 }, { "x": 3.0 / 7.0, "y": 0.05, "width": 4.0 / 7.0, "height": 0.5, "colors": 4 }, { "x": 0.02, "y": 0.2 }]);
    let of = |format: &str| {
        let sample = picture(&format!("videotestsrc num-buffers=1 pattern=smpte ! video/x-raw,format=RGBA,width=1280,height=720 ! videoconvert ! video/x-raw,format={format}"));
        State::new(spec(areas.clone())).take(&sample, Instant::now()).unwrap().unwrap()
    };
    for format in ["RGBA", "BGRA", "NV12", "I420"] {
        let got = of(format);
        assert_eq!(got.len(), 3 + 4 * 4 + 3, "{format}");
        assert_eq!(got[..3], got[19..], "{format}: the cells around it");
        // Green, magenta, red and blue, in any order as they are as many.
        let mut names: Vec<_> = got[3..19].chunks(4).map(|c| c[..3].iter().map(|v| if *v > 90 { '1' } else { '0' }).collect::<String>()).collect();
        names.sort();
        assert_eq!(names, ["001", "010", "100", "101"], "{format}: {got:?}");
        assert!(got[3..19].chunks(4).all(|c| c[3].abs_diff(64) <= 4), "{format}: a quarter each, {got:?}");
    }
}

#[test]
fn colors_fade_to_those_of_the_picture_and_go_on_when_an_area_moves() {
    let (dark, light) = (picture("videotestsrc num-buffers=1 pattern=black ! video/x-raw,format=RGBA,width=64,height=64"), picture("videotestsrc num-buffers=1 pattern=white ! video/x-raw,format=RGBA,width=64,height=64"));
    let faded = |x: f64| SamplerSpec { fade: 1.0, ..spec(json!([{ "x": x, "y": 0.5 }, { "x": x, "y": 0.0, "width": 0.5, "height": 1.0, "colors": 1 }])) };
    let mut state = State::new(faded(0.5));
    let start = Instant::now();
    let at = |state: &mut State, sample: &gst::Sample, ms: u64| state.take(sample, start + Duration::from_millis(ms)).unwrap();
    assert_eq!(at(&mut state, &dark, 0).unwrap(), [0, 0, 0, 0, 0, 0, 255], "the first picture at once");
    let half = at(&mut state, &light, 250).unwrap();
    assert!((120..150).contains(&half[0]) && half[3].abs_diff(half[0]) <= 2, "{half:?}");
    state.change(faded(0.1));
    let on = at(&mut state, &light, 500).unwrap();
    assert!((190..215).contains(&on[0]), "from where it was: {on:?}");
    for ms in (600..4000).step_by(100) {
        at(&mut state, &light, ms);
    }
    assert_eq!(state.sent[..6], [255; 6], "and all the way");
    state.change(spec(json!([{ "x": 0.5, "y": 0.5 }])));
    assert_eq!(at(&mut state, &dark, 5000).unwrap(), [0, 0, 0], "other areas begin anew");
}

struct Run {
    sampler: Sampler,
    frames: tokio::sync::mpsc::Receiver<Publish>,
}

impl Run {
    /// The next frame that is `want`.
    fn until(&mut self, what: &str, want: impl Fn(&[u8]) -> bool) -> Vec<u8> {
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut last = None;
        while Instant::now() < deadline {
            match self.frames.try_recv() {
                Ok(frame) if want(&frame.payload) => {
                    assert!(frame.bytes && frame.subject == "dmx/effect/1/@rgb");
                    return frame.payload;
                }
                Ok(frame) => last = Some(frame.payload),
                Err(_) => std::thread::sleep(Duration::from_millis(5)),
            }
        }
        panic!("no {what}; the last frame was {last:?}");
    }
}

#[test]
fn a_running_picture_is_sampled_and_its_areas_change_without_a_new_pipeline() {
    gst::init().unwrap();
    let _ = gstrsinter::plugin_register_static();
    let producer: ProducerSpec = serde_json::from_value(json!({
        "id": "in=t", "has_audio": false,
        "pipeline": "videotestsrc is-live=true pattern=smpte ! capsfilter caps=video/x-raw,width=640,height=360,framerate=30/1",
    }))
    .unwrap();
    let producer = Producer::spawn(&producer).unwrap();
    producer.start().unwrap();
    let (streams, frames) = tokio::sync::mpsc::channel(256);
    let grey = json!([{ "x": 0.05, "y": 0.2 }]);
    let mut run = Run { sampler: Sampler::new(&spec(grey.clone()), streams).unwrap(), frames };
    run.sampler.pipeline().set_state(gst::State::Playing).unwrap();
    let first = run.until("grey", |rgb| rgb.len() == 3);
    assert!(first[0] > 100 && first[0].abs_diff(first[2]) < 6, "{first:?}");

    let blue = json!([{ "x": 0.05, "y": 0.2 }, { "x": 0.9, "y": 0.1, "width": 0.05, "height": 0.3 }]);
    assert!(run.sampler.change(&spec(blue)));
    let both = run.until("two cells", |rgb| rgb.len() == 6);
    assert!(both[5] > 100 && both[3] < 10 && both[4] < 10, "{both:?}");

    assert!(!run.sampler.change(&SamplerSpec { source: "ch=main".into(), ..spec(grey) }), "another picture is another pipeline");
}
