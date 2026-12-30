use super::*;

#[test]
fn named_files_are_decoded_once_each() {
    let p = r#"uridecodebin3 uri="studio-file:ograf/media/clip%20a.mp4" ! queue ! fakesink filesrc location=studio-file:ograf/media/clip%20a.mp4"#;
    assert_eq!(named(p).unwrap(), vec!["ograf/media/clip a.mp4".to_string()]);
    assert_eq!(named("videotestsrc ! fakesink").unwrap(), Vec::<String>::new());
    // A quoted reference keeps a `!` and spaces; a bare one ends at a link.
    assert_eq!(named(r#"uridecodebin3 uri="studio-file:ograf/a!b c.mp4" ! fakesink"#).unwrap(), vec!["ograf/a!b c.mp4".to_string()]);
    assert_eq!(named("filesink location=studio-file:rec.ts!x").unwrap(), vec!["rec.ts".to_string()]);
}

#[test]
fn bad_references_are_refused() {
    for p in [
        r#"uridecodebin3 uri="studio-file:ograf/../x.mp4""#,
        r#"uridecodebin3 uri="studio-file:ograf/.hidden""#,
        r#"uridecodebin3 uri="studio-file:ograf//x""#,
        r#"uridecodebin3 uri="studio-file:ograf/a%2""#,
        "uridecodebin3 studio-file:ograf/x.mp4",
    ] {
        assert!(named(p).is_err(), "{p}");
    }
}

#[test]
fn locations_are_paths_and_other_properties_uris() {
    gst::init().unwrap();
    let files = Files { root: "/srv/show files".into(), staging: "/srv/staging".into(), http: None, reserve: 0 };
    let p = r#"uridecodebin3 uri="studio-file:ograf/media/clip%20a.mp4" ! mux. mux. ! filesink location=studio-file:playout/rec/%22x%22.ts sync=false"#;
    let out = files.resolve(p).unwrap();
    assert_eq!(
        out,
        r#"uridecodebin3 uri="file:///srv/show%20files/ograf/media/clip%20a.mp4" ! mux. mux. ! filesink location="/srv/show files/playout/rec/\"x\".ts" sync=false"#
    );
    // Nothing to resolve: unchanged.
    assert_eq!(files.resolve("videotestsrc ! fakesink").unwrap(), "videotestsrc ! fakesink");
}

#[test]
fn a_file_that_is_not_here_is_read_through_the_agent() {
    gst::init().unwrap();
    let root = std::env::temp_dir().join(format!("gst-files-test-{}", std::process::id()));
    std::fs::create_dir_all(root.join("ograf")).unwrap();
    std::fs::write(root.join("ograf/here.mp4"), b"x").unwrap();
    let files = Files { root: root.clone(), staging: root.with_file_name("gst-files-staging"), http: Some("http://127.0.0.1:8080/".into()), reserve: 0 };
    let read = |rel: &str| files.resolve(&format!("uridecodebin3 uri=\"studio-file:{rel}\"")).unwrap();
    assert!(read("ograf/here.mp4").contains("file://"), "this machine's copy");
    assert_eq!(read("ograf/a%20b%23%C3%A1.mp4"), r#"uridecodebin3 uri="http://127.0.0.1:8080/files/ograf/a%20b%23%C3%A1.mp4""#);
    // What is written stays on this machine.
    assert!(!files.resolve("filesink location=studio-file:rec/new.ts").unwrap().contains("http"));
    let _ = std::fs::remove_dir_all(root);
}
