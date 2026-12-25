use super::*;

fn settings(width: i32, height: i32, framerate: (i32, i32)) -> Settings {
    Settings {
        url: "about:blank".into(),
        width,
        height,
        framerate: gst::Fraction::new(framerate.0, framerate.1),
    }
}

#[test]
fn the_program_built_here_comes_before_the_installed_package() {
    let name = format!("gst-page{}", std::env::consts::EXE_SUFFIX);
    let exe = Path::new("app/ext/gst/bin/linux-amd64/gst-host");
    let built = Path::new("app/ext/gst/bin/page/linux-amd64").join(&name);
    let installed = Path::new("show/ext/gst-page/bin/linux-amd64").join(&name);
    let dirs = r#"{"gst":"app/ext/gst","gst-page":"show/ext/gst-page"}"#;
    assert_eq!(candidates(exe, dirs), Some(vec![built.clone(), installed]));
    for none in ["{}", ""] {
        assert_eq!(candidates(exe, none), Some(vec![built.clone()]));
    }
}

#[test]
fn frames_and_their_sound_lie_on_one_grid_without_drift() {
    gst::init().unwrap();
    for rate in [(60, 1), (50, 1), (30000, 1001)] {
        let settings = settings(16, 16, rate);
        for n in [0, 1, 7, 1_000_003] {
            assert_eq!(settings.frame_at(settings.due(n)), n, "{rate:?}");
            assert_eq!(settings.frame_at(settings.due(n) + gst::ClockTime::from_nseconds(2)), n + 1, "{rate:?}");
        }
    }
    assert_eq!(settings(16, 16, (60, 1)).sound_before(60), 48_000);
    assert_eq!(settings(16, 16, (30000, 1001)).sound_before(30_000), 1001 * 48_000);
}

#[test]
fn sound_starts_with_enough_in_hand_and_never_falls_behind() {
    let bytes = |samples: usize| 1.0f32.to_le_bytes().repeat(samples);
    let loud = |bytes: Vec<u8>| bytes.as_chunks::<4>().0.iter().filter(|sample| f32::from_le_bytes(**sample) == 1.0).count();
    let mut sound = Sound::default();
    sound.put(&bytes(SOUND_READY - 2));
    assert_eq!(loud(sound.take(100)), 0, "not enough yet");
    sound.put(&bytes(2));
    assert_eq!(loud(sound.take(100)), 100);
    assert_eq!(loud(sound.take(SOUND_READY)), SOUND_READY - 100, "the end of a sound is heard");
    sound.put(&bytes(100));
    assert_eq!(loud(sound.take(100)), 0, "it waits for enough again");
    sound.put(&bytes(SOUND_MOST));
    assert_eq!(sound.waiting.len(), SOUND_READY, "what came too late is dropped");
}

/// A program that takes its first frame's question, answers with `body` and ends or stays.
#[cfg(unix)]
fn program(name: &str, body: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = std::env::temp_dir().join(format!("gst-page-test-{}-{name}", std::process::id()));
    std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

/// Runs `script` as the page's program with a pacer that has nowhere to push, until `done`.
#[cfg(unix)]
fn keep(name: &str, script: &str, done: impl Fn(&State) -> bool) -> Arc<Page> {
    gst::init().unwrap();
    let path = program(name, script);
    let page = Page::new(settings(16, 16, (50, 1)));
    let keeper = std::thread::spawn({
        let (page, path) = (page.clone(), path.clone());
        move || page.keep(&path)
    });
    let start = Instant::now();
    while !done(&page.state()) {
        assert!(start.elapsed() < Duration::from_secs(10), "{name}: too slow");
        page.state().ask();
        std::thread::sleep(Duration::from_millis(5));
    }
    page.close();
    keeper.join().unwrap();
    std::fs::remove_file(path).unwrap();
    page
}

/// A 16 × 16 picture whose bytes are all `byte` (octal), as a shell command. Its header says 1024 bytes.
#[cfg(unix)]
fn send_picture(byte: &str) -> String {
    format!("printf 'v\\000\\004\\000\\000'; head -c 1024 /dev/zero | tr '\\000' '\\{byte}'")
}

#[cfg(unix)]
fn first_byte(state: &State) -> u8 {
    state.picture.map_readable().unwrap()[0]
}

#[test]
#[cfg(unix)]
fn a_program_that_ends_is_started_again_and_its_last_picture_stays() {
    let marker = std::env::temp_dir().join(format!("gst-page-test-{}-ran", std::process::id()));
    let _ = std::fs::remove_dir(&marker);
    // The first run shows 7 and ends; the second shows nothing for a moment, then 5.
    let script = format!(
        "if mkdir {marker:?} 2>/dev/null; then {}; else sleep 0.3; {}; cat >/dev/null; fi",
        send_picture("007"),
        send_picture("005"),
    );
    let held = std::cell::Cell::new(false);
    keep("ends", &script, |state| {
        if first_byte(state) == 7 && state.program.is_none() {
            held.set(true);
        }
        first_byte(state) == 5
    });
    assert!(held.get(), "the picture stayed while no program ran");
    std::fs::remove_dir(&marker).unwrap();
}

#[test]
#[cfg(unix)]
fn a_program_that_stops_answering_is_ended() {
    let page = keep("hangs", "printf 't\\000\\000\\000\\000'; exec sleep 60", |state| state.answered && state.asked.is_some());
    let mut state = page.state();
    state.answered = true;
    state.program = Some({
        let mut child = Command::new("sleep").arg("60").stdin(Stdio::piped()).spawn().unwrap();
        let ticks = child.stdin.take().unwrap();
        (child, ticks)
    });
    state.asked = Instant::now().checked_sub(HANGS + Duration::from_secs(1));
    state.ask();
    let (mut child, _) = state.program.take().unwrap();
    assert!(!child.wait().unwrap().success(), "it was ended, not left to finish");
}

#[test]
#[cfg(unix)]
fn closing_a_source_ends_its_program_and_deletes_the_profile() {
    let page = keep("closes", &format!("mkdir \"$4\"; {}; exec sleep 60", send_picture("003")), |state| first_byte(state) == 3);
    assert!(page.state().program.is_none());
    let mine = format!("gst-page-{}-", std::process::id());
    let left: Vec<_> = std::fs::read_dir(std::env::temp_dir()).unwrap().flatten().filter(|entry| entry.file_name().to_string_lossy().starts_with(&mine)).collect();
    assert!(left.len() <= 1, "only a test beside this one may have a profile: {left:?}");
}

#[test]
fn the_element_is_made_from_a_pipeline_line() {
    gst::init().unwrap();
    register().unwrap();
    let line = r#"pagesrc name=page url="http://127.0.0.1/a?b=1&c=2#d" width=1280 framerate="30000/1001""#;
    let page = gst::parse::bin_from_description(line, false).unwrap().by_name("page").unwrap();
    assert_eq!(page.property::<Option<String>>("url").as_deref(), Some("http://127.0.0.1/a?b=1&c=2#d"));
    assert_eq!((page.property::<i32>("width"), page.property::<i32>("height")), (1280, 1080));
    assert_eq!(page.property::<gst::Fraction>("framerate"), gst::Fraction::new(30000, 1001));
    for (pad, caps) in [("video", "video/x-raw"), ("audio", "audio/x-raw")] {
        let pad = page.static_pad(pad).unwrap();
        assert!(pad.query_caps(None).structure(0).is_some_and(|found| found.name() == caps), "{caps}");
    }
}
