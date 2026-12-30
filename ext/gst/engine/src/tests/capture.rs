use super::*;

fn spec(source: &str, channels: u32, recording: Option<Json>) -> CaptureSpec {
    serde_json::from_value(json!({ "id": "t", "source": source, "channels": channels, "waveform": "playout/@waveform", "recording": recording })).unwrap()
}

/// A recording whose tracks all go through `encode`.
fn recording(folder: &str, encode: &str, mut tracks: Json) -> Option<Json> {
    for track in tracks.as_array_mut().unwrap() {
        track["encode"] = json!(encode);
    }
    Some(json!({ "folder": folder, "tracks": tracks }))
}

const FLAC: &str = "audioconvert dithering=none ! audio/x-raw,format=S24LE ! flacenc";
const TONE: &str = "audiotestsrc is-live=true samplesperbuffer=480 volume=0.5 ! capsfilter caps=audio/x-raw,rate=48000";

/// A folder of its own for each test, removed at the end.
struct Folder(PathBuf);
impl Folder {
    fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!("gst-capture-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        let _ = std::fs::remove_dir_all(staging_of(&path));
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }
}
impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
        let _ = std::fs::remove_dir_all(staging_of(&self.0));
    }
}
fn staging_of(root: &Path) -> PathBuf {
    root.with_file_name(format!("{}-staging", root.file_name().unwrap().to_string_lossy()))
}

struct Run {
    capture: Capture,
    frames: tokio::sync::mpsc::Receiver<Publish>,
    news: mpsc::Receiver<()>,
    _clock: watch::Sender<Option<ClockSample>>,
}

fn run(root: &Path, reserve: u64, spec: &CaptureSpec) -> Run {
    gst::init().unwrap();
    let (streams, frames) = tokio::sync::mpsc::channel(256);
    let (clock_tx, clock) = watch::channel(None);
    let (tell, news) = mpsc::channel();
    let staging = staging_of(root);
    std::fs::create_dir_all(&staging).unwrap();
    let dest = root.to_path_buf();
    let deliver: Deliver = Arc::new(move |rel, path| {
        let to = files::local_path(&dest, rel);
        if let Some(parent) = to.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::copy(path, &to).map(|_| ()).map_err(anyhow::Error::from)
    });
    let host = Host { root: root.to_path_buf(), staging, http: None, deliver: Some(deliver), reserve, streams, clock };
    let mut capture = Capture::new(spec, &host, Arc::default()).unwrap();
    capture.start(host, Arc::new(move || { let _ = tell.send(()); })).unwrap();
    Run { capture, frames, news, _clock: clock_tx }
}

impl Run {
    /// Waits until the recording's state in the report is `want`.
    fn until(&self, want: &str) -> Json {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let report = self.capture.report();
            if report["recording"]["state"] == want {
                return report;
            }
            assert!(Instant::now() < deadline, "no {want}: {report}");
            let _ = self.news.recv_timeout(Duration::from_millis(50));
        }
    }
}

/// The samples of a file, as (channels, rate, frames, loudest).
fn read(path: &Path) -> (i32, i32, usize, f32) {
    let launch = format!("filesrc location=\"{}\" ! decodebin ! audioconvert ! audio/x-raw,format=F32LE,layout=interleaved ! appsink name=out sync=false", path.display());
    let pipeline = gst::parse::launch(&launch).unwrap().downcast::<gst::Pipeline>().unwrap();
    let out = pipeline.by_name("out").unwrap().downcast::<gst_app::AppSink>().unwrap();
    pipeline.set_state(gst::State::Playing).unwrap();
    let (mut channels, mut rate, mut bytes, mut loudest) = (0, 0, 0, 0f32);
    while let Ok(sample) = out.pull_sample() {
        let caps = sample.caps().unwrap().structure(0).unwrap();
        (channels, rate) = (caps.get("channels").unwrap(), caps.get("rate").unwrap());
        let map = sample.buffer().unwrap().map_readable().unwrap();
        bytes += map.len();
        for sample in map.as_chunks::<4>().0 {
            loudest = loudest.max(f32::from_le_bytes(*sample).abs());
        }
    }
    assert_eq!(bus_error(&pipeline), None, "{}", path.display());
    pipeline.set_state(gst::State::Null).unwrap();
    (channels, rate, bytes / 4 / channels.max(1) as usize, loudest)
}

#[test]
fn a_level_is_half_decibels_below_full_scale() {
    assert_eq!([1.5, 1.0, 0.5, 0.1, 0.0].map(level_byte), [0, 0, 12, 40, 255]);
}

fn state_with(columns: &[[u8; 2]], from: Option<u32>) -> State {
    let mut state = State::new();
    state.rate = 48000;
    state.wave = Some(Wave { epoch: 7, channels: 2, first: 0, data: columns.concat() });
    state.made = from.map(|from| Made { folder: "f".into(), started_at: 0.0, from, to: None, error: None });
    state
}

/// (first, step, bars) of a frame.
fn parse(frame: &[u8]) -> (u32, u32, Vec<[u8; 2]>) {
    let n = |at: usize| u32::from_le_bytes(frame[at..at + 4].try_into().unwrap());
    assert_eq!((n(0), frame[12], frame[13]), (7, 2, 0));
    let bars: Vec<[u8; 2]> = frame[16..].chunks(2).map(|c| [c[0], c[1]]).collect();
    assert_eq!(u16::from_le_bytes([frame[14], frame[15]]) as usize, bars.len());
    (n(4), n(8), bars)
}

fn ask(span: Option<u32>, bars: u32) -> History {
    History { id: "t".into(), span, bars }
}

#[test]
fn a_history_holds_the_loudest_of_every_bar() {
    let state = state_with(&[[9, 90], [8, 80], [7, 70], [60, 6], [5, 50]], None);
    assert_eq!(parse(&state.history(&ask(Some(3), 3)).unwrap()), (2, 1, vec![[7, 70], [60, 6], [5, 50]]));
    // Four columns in two bars: they are cut where every panel cuts them, and the last one is still growing.
    assert_eq!(parse(&state.history(&ask(Some(4), 2)).unwrap()), (2, 2, vec![[7, 6], [5, 50]]));
    assert_eq!(parse(&state.history(&ask(Some(100), 100)).unwrap()).2.len(), 5, "no more than there is");
}

#[test]
fn everything_begins_with_the_recording() {
    let columns = [[9, 9], [8, 8], [7, 7], [6, 6], [5, 5], [4, 4]];
    assert_eq!(parse(&state_with(&columns, None).history(&ask(None, 3)).unwrap()), (0, 2, vec![[8, 8], [6, 6], [4, 4]]));
    assert_eq!(parse(&state_with(&columns, Some(1)).history(&ask(None, 3)).unwrap()), (1, 2, vec![[7, 7], [5, 5], [4, 4]]));
}

#[test]
fn an_old_waveform_makes_room() {
    let mut wave = Wave { epoch: 1, channels: 1, first: 0, data: vec![1; COLUMNS_KEPT] };
    wave.push(&[2, 3]);
    assert_eq!((wave.first, wave.end()), (COLUMNS_KEPT as u32 / 2, COLUMNS_KEPT as u32 + 2));
    assert_eq!(wave.bars(COLUMNS_KEPT as u32, 1), [2, 3]);
}

#[test]
fn a_spec_names_its_files_and_nothing_outside_their_folder() {
    let ok = |folder: &str, tracks: Json| spec("audiotestsrc", 2, recording(folder, FLAC, tracks)).validate().is_ok();
    assert!(ok("audio/today", json!([{ "channels": [1, 2], "file": "01 Kick.flac" }])));
    for folder in ["../today", "audio//x", ".hidden/x"] {
        assert!(!ok(folder, json!([{ "channels": [1], "file": "a" }])), "{folder}");
    }
    for tracks in [
        json!([]),
        json!([{ "channels": [], "file": "a" }]),
        json!([{ "channels": [0], "file": "a" }]),
        json!([{ "channels": [1, 2, 3], "file": "a" }]),
        json!([{ "channels": [1], "file": "../a" }]),
        json!([{ "channels": [1], "file": "a" }, { "channels": [2], "file": "A" }]),
    ] {
        assert!(!ok("audio/x", tracks.clone()), "{tracks}");
    }
}

#[test]
fn samples_the_device_lost_become_silence() {
    gst::init().unwrap();
    let (streams, _frames) = tokio::sync::mpsc::channel(4);
    let shared = Shared { state: Mutex::new(State::new()), waveform: None, streams };
    let caps = gst::Caps::builder("audio/x-raw").field("rate", 1000i32).field("channels", 1i32).build();
    let sample = |offset: u64| {
        let mut buffer = gst::Buffer::from_slice([1f32; 100].map(f32::to_le_bytes).concat());
        buffer.get_mut().unwrap().set_offset(offset);
        gst::Sample::builder().buffer(&buffer).caps(&caps).build()
    };
    shared.take(&sample(5000)).unwrap(); // a device counts from anywhere
    shared.take(&sample(5100)).unwrap();
    shared.take(&sample(5500)).unwrap(); // 300 are missing
    shared.take(&sample(5600)).unwrap();
    shared.take(&sample(1_000_000)).unwrap(); // it counts anew
    shared.take(&sample(1_000_100)).unwrap();
    let state = shared.lock();
    assert_eq!(state.lost, 300);
    assert_eq!(state.wave.as_ref().unwrap().data, [0, 0, 255, 255, 255, 0, 0, 0]);
}

#[test]
fn tracks_are_files_of_one_or_two_channels_and_the_device_runs_on() {
    let folder = Folder::new("tracks");
    let tracks = json!([{ "channels": [3], "file": "03 Voice.flac", "name": "Voice" }, { "channels": [5, 6], "file": "05-06 Keys.flac", "name": "Keys" }]);
    let idle = spec(TONE, 8, None);
    let mut run = run(&folder.0, 0, &idle);
    std::thread::sleep(Duration::from_millis(700));
    let before = run.capture.report();
    assert_eq!((&before["channels"], &before["rate"], &before["recording"]), (&json!(8), &json!(48000), &Json::Null));

    assert!(run.capture.change(&spec(TONE, 8, recording("audio/one", FLAC, tracks.clone()))));
    let during = run.until("recording");
    assert_eq!(during["epoch"], before["epoch"], "the device was not opened again");
    assert!(during["recording"]["from"].as_u64().unwrap() >= 4);
    std::thread::sleep(Duration::from_millis(1100));
    assert!(run.capture.change(&idle));
    let done = run.until("done");
    assert_eq!((&done["lost"], &done["recording"]["folder"]), (&json!(0), &json!("audio/one")));

    let (channels, rate, frames, loudest) = read(&folder.0.join("audio/one/03 Voice.flac"));
    assert_eq!((channels, rate), (1, 48000));
    assert!((48_000..80_000).contains(&frames), "{frames} frames");
    assert!((loudest - 0.5).abs() < 0.01, "{loudest}");
    let pair = read(&folder.0.join("audio/one/05-06 Keys.flac"));
    assert_eq!((pair.0, pair.2), (2, frames), "every track is as long as the others");
    let about: Json = serde_json::from_slice(&std::fs::read(folder.0.join("audio/one/recording.json")).unwrap()).unwrap();
    assert_eq!((&about["frames"], &about["tracks"]), (&json!(frames), &tracks));
    let length = about["endedAt"].as_f64().unwrap() - about["startedAt"].as_f64().unwrap();
    assert!((length - frames as f64 / 48.0).abs() < 60.0, "{length} ms for {frames} frames");

    // The same folder again, as after a restart: what is there stays.
    assert!(run.capture.change(&spec(TONE, 8, recording("audio/one", FLAC, tracks))));
    assert_eq!(run.until("recording")["recording"]["folder"], "audio/one (2)");
    std::thread::sleep(Duration::from_millis(300));

    // Every frame follows the last, and shows the tone at −6 dB in every channel.
    drop(run.capture); // closes the files
    assert!(read(&folder.0.join("audio/one (2)/03 Voice.flac")).2 > 9_600);
    let mut next = 0;
    while let Ok(frame) = run.frames.try_recv() {
        assert_eq!(frame.subject, "playout/@waveform");
        let n = |at: usize| u32::from_le_bytes(frame.payload[at..at + 4].try_into().unwrap());
        assert_eq!((n(4), n(8)), (next, 1));
        next += 2;
        assert_eq!(frame.payload[16..], [12; 16]);
    }
    assert!(next >= 16, "{next} columns");
}

#[test]
fn the_formats_of_playout_make_files_that_play() {
    let folder = Folder::new("codecs");
    for (name, encode, needs) in [
        ("a.wav", "audioconvert dithering=none ! audio/x-raw,format=S24LE ! wavenc ! audio/x-rf64", "wavenc"),
        ("b.wav", "audioconvert dithering=none ! audio/x-raw,format=F32LE ! wavenc ! audio/x-rf64", "wavenc"),
        ("a.opus", "audioconvert ! audioresample ! audio/x-raw,rate=48000 ! opusenc bitrate=96000 ! oggmux", "opusenc"),
        ("a.m4a", "audioconvert ! audioresample ! avenc_aac bitrate=128000 ! aacparse ! mp4mux fragment-duration=2000 fragment-mode=first-moov-then-finalise", "avenc_aac"),
    ] {
        gst::init().unwrap();
        if gst::ElementFactory::find(needs).is_none() {
            eprintln!("SKIPPED {name}: no {needs}");
            continue;
        }
        let mut run = run(&folder.0, 0, &spec(TONE, 2, recording(name, encode, json!([{ "channels": [1, 2], "file": name }]))));
        run.until("recording");
        std::thread::sleep(Duration::from_millis(2500));
        assert!(run.capture.change(&spec(TONE, 2, None)));
        run.until("done");
        let (channels, _, frames, loudest) = read(&folder.0.join(name).join(name));
        assert_eq!(channels, 2, "{name}");
        assert!(frames > 100_000 && (loudest - 0.5).abs() < 0.05, "{name}: {frames} frames, {loudest}");
    }
}

#[test]
fn a_wav_is_a_plain_one_unless_it_is_too_long_for_that() {
    let folder = Folder::new("wav");
    let wav = "audioconvert dithering=none ! audio/x-raw,format=S24LE ! wavenc ! audio/x-rf64";
    let mut run = run(&folder.0, 0, &spec(TONE, 1, recording("w", wav, json!([{ "channels": [1], "file": "01.wav" }]))));
    run.until("recording");
    std::thread::sleep(Duration::from_millis(1200));
    assert!(run.capture.change(&spec(TONE, 1, None)));
    run.until("done");
    let path = folder.0.join("w/01.wav");
    let made = std::fs::read(&path).unwrap();
    let word = |bytes: &[u8], at: usize| u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap());
    let data = made.windows(4).position(|w| w == b"data").unwrap();
    assert_eq!((&made[..4], &made[8..12], &made[12..16]), (&b"RIFF"[..], &b"WAVE"[..], &b"JUNK"[..]));
    assert_eq!((word(&made, 4) as usize, word(&made, data + 4) as usize), (made.len() - 8, made.len() - data - 8));
    assert!(made.len() > 100_000);

    // One that is longer stays what it is, and so does what is no RF64 at all.
    let mut long = made[..data + 8].to_vec();
    for (at, bytes) in [(0, b"RF64".to_vec()), (4, vec![255; 4]), (12, b"ds64".to_vec()), (20, 5_000_000_100_u64.to_le_bytes().to_vec()), (28, 5_000_000_000_u64.to_le_bytes().to_vec()), (data + 4, vec![255; 4])] {
        long[at..at + bytes.len()].copy_from_slice(&bytes);
    }
    for bytes in [&long[..], &made[..], b"fLaC", b""] {
        std::fs::write(&path, bytes).unwrap();
        plain_wav(&path).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
    }
}

#[test]
fn a_recording_that_cannot_be_made_says_why_and_the_waveform_goes_on() {
    let folder = Folder::new("failures");
    let one = json!([{ "channels": [1], "file": "a.flac" }]);
    let mut run = run(&folder.0, 0, &spec(TONE, 2, recording("r", "no-such-encoder", one.clone())));
    let error = |report: Json| report["recording"]["error"].as_str().unwrap().to_string();
    assert!(error(run.until("failed")).contains("encoder"));
    assert!(run.capture.change(&spec(TONE, 2, recording("r", FLAC, json!([{ "channels": [3], "file": "a.flac" }])))));
    std::thread::sleep(Duration::from_millis(300));
    assert!(error(run.until("failed")).contains("2 channels, not 3"));
    assert!(!folder.0.join("r").exists(), "nothing was made");
    assert!(run.capture.change(&spec(TONE, 2, recording("r", FLAC, one.clone()))));
    run.until("recording");
    drop(run);

    // An encoder that fails on the way: said within seconds, and the device runs on.
    let failing = "audioconvert ! identity error-after=3 ! audio/x-raw,format=S16LE ! flacenc";
    let mut run = self::run(&folder.0, 0, &spec(TONE, 2, recording("f", failing, one.clone())));
    let began = Instant::now();
    let failed = run.until("failed");
    assert!(began.elapsed() < Duration::from_secs(5), "{:?}", began.elapsed());
    assert!(!error(failed.clone()).is_empty() && folder.0.join("f/recording.json").exists());
    assert!(run.capture.change(&spec(TONE, 2, recording("g", FLAC, one.clone()))));
    assert_eq!(run.until("recording")["epoch"], failed["epoch"]);
    drop(run);

    let full = self::run(&folder.0, u64::MAX, &spec(TONE, 2, recording("full", FLAC, one)));
    assert!(error(full.until("failed")).contains("disk space"));
    assert!(!folder.0.join("full").exists());
}
