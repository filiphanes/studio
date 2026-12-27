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
    let root = Path::new("/srv/show files");
    let p = r#"uridecodebin3 uri="studio-file:ograf/media/clip%20a.mp4" ! mux. mux. ! filesink location=studio-file:playout/rec/%22x%22.ts sync=false"#;
    let out = resolve(p, root).unwrap();
    assert_eq!(
        out,
        r#"uridecodebin3 uri="file:///srv/show%20files/ograf/media/clip%20a.mp4" ! mux. mux. ! filesink location="/srv/show files/playout/rec/\"x\".ts" sync=false"#
    );
    // Nothing to resolve: unchanged.
    assert_eq!(resolve("videotestsrc ! fakesink", root).unwrap(), "videotestsrc ! fakesink");
}

#[tokio::test]
async fn without_a_bus_a_local_copy_is_used_and_a_missing_file_is_an_error() {
    let root = std::env::temp_dir().join(format!("gst-mirror-test-{}", std::process::id()));
    std::fs::create_dir_all(root.join("ograf")).unwrap();
    std::fs::write(root.join("ograf/here.mp4"), b"x").unwrap();
    let mirror = Mirror::new(root.clone(), None);
    assert_eq!(mirror.ensure_all(&["ograf/here.mp4".into()]).await, Ok(()));
    let err = mirror.ensure_all(&["ograf/here.mp4".into(), "ograf/gone.mp4".into()]).await.unwrap_err();
    assert_eq!(err, "file ograf/gone.mp4: no agent has it");
    let _ = std::fs::remove_dir_all(root);
}
