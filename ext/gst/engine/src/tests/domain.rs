use super::*;

fn engine() -> (Engine, mpsc::UnboundedReceiver<Write>) {
    let (engine, writes, _inputs) = engine_with_inputs();
    (engine, writes)
}

fn engine_with_inputs() -> (
    Engine,
    mpsc::UnboundedReceiver<Write>,
    mpsc::UnboundedReceiver<Input>,
) {
    let (inputs, input_rx) = mpsc::unbounded_channel();
    let (writes, write_rx) = mpsc::unbounded_channel();
    let (streams, _stream_rx) = mpsc::channel(4);
    let (_clock_tx, clock_rx) = watch::channel(None);
    let engine = Engine::new(
        inputs,
        writes,
        streams,
        clock_rx,
        None,
        Owners::default(),
        Arc::new(webrtc::Registry::new()),
        false,
    );
    (engine, write_rx, input_rx)
}

/// Waits (blocking) for the retire thread's `Input::Retired` of `key`.
fn wait_retired(inputs: &mut mpsc::UnboundedReceiver<Input>, key: &UnitKey) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        match inputs.try_recv() {
            Ok(Input::Retired { unit }) if &unit == key => return,
            Ok(_) => {}
            Err(_) => std::thread::sleep(Duration::from_millis(5)),
        }
    }
    panic!("no Retired for {key:?}");
}

fn live_producer(engine: &mut Engine, id: &str, pattern: &str) -> UnitKey {
    let spec =
        json!({ "id": id, "pipeline": format!("videotestsrc is-live=true pattern={pattern}") });
    let parsed: crate::producer::ProducerSpec = serde_json::from_value(spec.clone()).unwrap();
    let key = UnitKey::Producer(id.into());
    let mut unit = Unit::new(spec, None, 0, 0);
    unit.live = Some(Live::Producer(Producer::spawn(&parsed).unwrap()));
    engine.units.insert(key.clone(), unit);
    key
}

fn drain(writes: &mut mpsc::UnboundedReceiver<Write>) -> Vec<Write> {
    let mut out = Vec::new();
    while let Ok(write) = writes.try_recv() {
        out.push(write);
    }
    out
}

fn status_message(writes: &[Write], key: &str) -> Option<String> {
    writes.iter().find_map(|write| match write {
        Write::Put {
            key: written,
            value,
        } if written == key && value["state"] == "error" => {
            value["error"]["message"].as_str().map(str::to_string)
        }
        _ => None,
    })
}

#[test]
fn keys_split_into_primitive_id_and_below() {
    assert_eq!(
        UnitKey::parse("gst/producer/in=cam1"),
        Some((UnitKey::Producer("in=cam1".into()), None))
    );
    assert_eq!(
        UnitKey::parse("gst/producer/in=cam1/transport"),
        Some((UnitKey::Producer("in=cam1".into()), Some("transport")))
    );
    assert_eq!(
        UnitKey::parse("gst/channel/main/layer/2"),
        Some((UnitKey::Channel("main".into()), Some("layer/2")))
    );
    assert_eq!(
        UnitKey::parse("gst/channel/main/master"),
        Some((UnitKey::Channel("main".into()), Some("master")))
    );
    assert_eq!(
        UnitKey::parse("gst/producer/in=cam1/volume"),
        Some((UnitKey::Producer("in=cam1".into()), Some("volume")))
    );
    assert_eq!(UnitKey::parse("gst/graph/x"), None);
    assert_eq!(UnitKey::parse("gst/producer/"), None);
    assert_eq!(
        UnitKey::Channel("main".into()).status_key(),
        "gst/channel/main/status"
    );
}

#[test]
fn only_the_meaningful_status_fields_make_a_new_status() {
    assert!(same_status(
        &json!({ "state": "playing", "since": 1 }),
        &json!({ "state": "playing", "since": 2 })
    ));
    assert!(!same_status(
        &json!({ "state": "playing", "since": 1 }),
        &json!({ "state": "error", "since": 1 })
    ));
    assert!(!same_status(
        &json!({ "state": "playing", "since": 1, "eos": true }),
        &json!({ "state": "playing", "since": 1 })
    ));
}

#[test]
fn an_invalid_spec_is_a_permanent_build_error() {
    assert!(
        invalid_spec("bad json")
            .downcast_ref::<SpecError>()
            .is_some()
    );
    gst::init().unwrap();
    let spec: crate::producer::ProducerSpec =
        serde_json::from_value(json!({ "id": "test", "pipeline": "there-is-no-such-gst-element" }))
            .unwrap();
    let err = match crate::producer::Producer::spawn(&spec) {
        Ok(_) => panic!("an unknown element must fail the parse"),
        Err(err) => err,
    };
    assert!(
        err.downcast_ref::<SpecError>().is_some(),
        "a pipeline syntax error must not be retried: {err:#}"
    );
}

#[test]
fn a_set_request_refuses_a_spec_that_does_not_validate() {
    let good = json!({ "id": "in=1", "pipeline": "videotestsrc is-live=true" });
    assert_eq!(check_set("gst/producer/in=1", Some(&good)), Ok(()));
    let err = check_set("gst/producer/in=2", Some(&good)).unwrap_err();
    assert!(err.contains("does not match"), "{err}");
    let err = check_set("gst/channel/pgm", Some(&json!({ "id": "pgm", "width": 1, "height": 1080 }))).unwrap_err();
    assert!(err.contains("channel"), "{err}");
    assert!(check_set("gst/consumer/out", Some(&json!({ "nope": true }))).is_err());
    // Not a spec, a null or a deletion: the set request's other checks decide.
    assert_eq!(check_set("gst/producer/in=1/transport", Some(&json!({ "playing": true }))), Ok(()));
    assert_eq!(check_set("gst/producer/in=1", Some(&Json::Null)), Ok(()));
    assert_eq!(check_set("gst/producer/in=1", None), Ok(()));
}

#[test]
fn a_spec_id_must_match_its_key() {
    let (mut engine, mut writes) = engine();
    let key = UnitKey::Producer("in=mine".into());
    engine.set(
        key.clone(),
        json!({ "id": "in=other", "pipeline": "videotestsrc is-live=true" }),
    );
    let unit = engine.units.get(&key).expect("the errored unit");
    assert!(unit.errored);
    assert!(unit.live.is_none());
    let message = status_message(&drain(&mut writes), &key.status_key()).expect("an error status");
    assert!(message.contains("does not match"), "{message}");
}

#[test]
fn malformed_json_is_a_permanent_spec_error() {
    let (mut engine, mut writes) = engine();
    let key = UnitKey::Channel("main".into());
    engine.malformed("gst/channel/main", "expected value at line 1 column 1");
    let unit = engine.units.get(&key).expect("the errored unit");
    assert!(unit.errored);
    let message = status_message(&drain(&mut writes), &key.status_key()).expect("an error status");
    assert!(message.contains("invalid JSON"), "{message}");
}

#[test]
fn an_invalid_replacement_keeps_the_running_unit() {
    gst::init().unwrap();
    let good = json!({ "id": "in=keep", "pipeline": "videotestsrc is-live=true pattern=black" });
    let parsed: crate::producer::ProducerSpec = serde_json::from_value(good.clone()).unwrap();
    let producer = Producer::spawn(&parsed).unwrap();
    let (mut engine, mut writes) = engine();
    let key = UnitKey::Producer("in=keep".into());
    let mut unit = Unit::new(good.clone(), None, 0, 0);
    unit.status = Some(json!({ "state": "null", "since": 1 }));
    unit.live = Some(Live::Producer(producer));
    engine.units.insert(key.clone(), unit);

    engine.set(key.clone(), json!({ "id": "in=keep", "pipeline": "" }));

    let unit = engine.units.get(&key).expect("the last good unit");
    assert_eq!(unit.spec, good);
    assert!(unit.live.is_some());
    assert_eq!(unit.status.as_ref().unwrap()["state"], "null");
    assert!(
        drain(&mut writes)
            .iter()
            .all(|write| matches!(write, Write::Publish(_))),
        "an invalid replacement only reports its error"
    );
}

#[test]
fn an_idle_owner_replacement_tears_down_the_old_unit() {
    let (mut engine, _writes) = engine();
    let key = UnitKey::Channel("main".into());
    let mut old = Unit::new(
        json!({ "id": "main", "owner": "playout" }),
        Some("playout".into()),
        1,
        0,
    );
    old.mount = Some("/main/old".into());
    let old_stop = old.stop.clone();
    engine.units.insert(key.clone(), old);
    engine.owners.set_agent("za", true);
    owner::track(
        &mut engine.owners,
        Event::Change(Change {
            key: "ext/playout/venue-a".into(),
            revision: 1,
            value: Some(json!({ "status": "stopped", "zid": "za" })),
        }),
    );

    engine.set(
        key.clone(),
        json!({ "id": "main", "owner": "playout", "width": 1280, "height": 720 }),
    );

    assert!(old_stop.load(Ordering::SeqCst), "the old unit was halted");
    let unit = engine.units.get(&key).expect("the idle unit");
    assert!(unit.idle);
    assert!(unit.mount.is_none());
    assert!(
        !unit.stop.load(Ordering::SeqCst),
        "the idle unit is not stopped"
    );
}

#[test]
fn a_status_names_the_spec_revision_it_describes_even_when_nothing_else_changed() {
    let (mut engine, mut writes) = engine();
    engine.owners.set_agent("za", true);
    owner::track(
        &mut engine.owners,
        Event::Change(Change {
            key: "ext/playout/venue-a".into(),
            revision: 1,
            value: Some(json!({ "status": "stopped", "zid": "za" })),
        }),
    );
    let spec = json!({ "id": "main", "owner": "playout", "width": 1280, "height": 720 });
    let status_of = |writes: &[Write]| -> Vec<Json> {
        writes
            .iter()
            .filter_map(|write| match write {
                Write::Put { key, value } if key == "gst/channel/main/status" => Some(value.clone()),
                _ => None,
            })
            .collect()
    };

    engine.change(Change { key: "gst/channel/main".into(), revision: 7, value: Some(spec.clone()) });
    let first = status_of(&drain(&mut writes));
    assert_eq!(first.len(), 1);
    assert_eq!((first[0]["state"].as_str(), first[0]["revision"].as_str()), (Some("idle"), Some("7")));

    // The same spec written again builds nothing, but its status now names the new write.
    engine.change(Change { key: "gst/channel/main".into(), revision: 8, value: Some(spec) });
    let again = status_of(&drain(&mut writes));
    assert_eq!(again.len(), 1, "one status for the new revision");
    assert_eq!((again[0]["state"].as_str(), again[0]["revision"].as_str()), (Some("idle"), Some("8")));
}

#[test]
fn removing_a_spec_keeps_the_transport_and_deletes_the_status() {
    let (mut engine, mut writes) = engine();
    let key = UnitKey::Producer("in=keep".into());
    engine
        .transports
        .insert("in=keep".into(), Follow::new(json!({ "position": 0 })));

    engine.remove(&key);

    assert!(
        engine.transports.contains_key("in=keep"),
        "only the transport key forgets the transport"
    );
    let status_key = key.status_key();
    assert!(
        drain(&mut writes)
            .iter()
            .any(|write| matches!(write, Write::Delete { key } if key == &status_key)),
        "a deleted spec removes its status key"
    );
}

#[test]
fn meter_and_loudness_streams_clear_when_the_spec_goes_away() {
    let mut unit = Unit::new(Json::Null, None, 0, 0);
    let meter = MeterSpec {
        subject: "playout/main/@meter".into(),
        elements: vec!["lv_1".into()],
    };
    apply_meter_spec(&mut unit, Some(&meter));
    assert_eq!(
        unit.meters
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len(),
        1
    );
    apply_meter_spec(&mut unit, None);
    assert!(
        unit.meters
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_empty()
    );

    let loudness = LoudnessSpec {
        subject: "playout/main/@loudness".into(),
        element: Some("mmeter".into()),
        interval: 500,
    };
    apply_loudness_spec(&mut unit, Some(&loudness));
    assert_eq!(
        unit.loudness
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len(),
        1
    );
    apply_loudness_spec(&mut unit, None);
    assert!(
        unit.loudness
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_empty()
    );
}

#[test]
fn a_loudness_change_needs_a_rebuild() {
    let old = json!({ "id": "main" });
    let same: crate::channel::ChannelSpec = serde_json::from_value(old.clone()).unwrap();
    assert!(!loudness_changed(&old, &same));

    let new: crate::channel::ChannelSpec =
        serde_json::from_value(json!({ "id": "main", "loudness": "playout/main/@loudness" }))
            .unwrap();
    assert!(loudness_changed(&old, &new));
}

/// A clip without sound is PAUSED before its file is open. The first seek waits for its picture: one that comes while
/// `uridecodebin3` adds its decoders may leave it without one.
#[tokio::test]
async fn the_first_seek_of_a_clip_waits_for_its_picture() {
    gst::init().unwrap();
    let (mut engine, _writes, mut inputs) = engine_with_inputs();
    engine.clock = watch::channel(Some(ClockSample { offset_ms: 0.0, rtt_ms: 0.0 })).1;
    let id = "ly=first-seek=1=a";
    let key = UnitKey::Producer(id.into());
    let spec = json!({
        "id": id, "has_video": true, "has_audio": false,
        "pipeline": "videotestsrc ! video/x-raw,width=16,height=16,framerate=25/1 ! identity name=opening ! queue"
    });
    let producer = Producer::spawn(&serde_json::from_value(spec.clone()).unwrap()).unwrap();
    let pipeline = producer.pipeline().clone();
    // The file takes its time to open.
    let opening = pipeline.by_name("opening").unwrap().static_pad("sink").unwrap();
    let hold = opening.add_probe(gst::PadProbeType::BLOCK_DOWNSTREAM, |_, _| gst::PadProbeReturn::Ok).unwrap();
    let mut unit = Unit::new(spec, None, 0, 0);
    engine.watch(&key, &pipeline, 0, &unit);
    producer.set_state(gst::State::Paused).unwrap();
    unit.live = Some(Live::Producer(producer));
    engine.units.insert(key.clone(), unit);
    engine.transport(id, Some(json!({ "paused": false, "position": 0, "startedAt": local_ms(), "speed": 1 })));

    let mut handle = |engine: &mut Engine, until: &dyn Fn(&PipelineMessage) -> bool| {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            let Ok(input) = inputs.try_recv() else {
                std::thread::sleep(Duration::from_millis(1));
                continue;
            };
            if let Input::Pipeline { unit, generation, message } = input {
                let found = until(&message);
                engine.pipeline_message(&unit, generation, message);
                if found {
                    return;
                }
            }
        }
        panic!("the pipeline did not get there");
    };
    handle(&mut engine, &|message| *message == PipelineMessage::State(gst::State::Paused));
    assert!(engine.transports[id].pending, "PAUSED, but there is nothing to seek in yet");
    opening.remove_probe(hold);
    handle(&mut engine, &|message| *message == PipelineMessage::Delivers);
    assert!(!engine.transports[id].pending, "the picture is there: it seeks at once");
    handle(&mut engine, &|message| *message == PipelineMessage::State(gst::State::Playing));
    pipeline.set_state(gst::State::Null).unwrap();
}

#[test]
fn the_uniforms_of_a_shader_wait_for_its_producer() {
    let (mut engine, _writes) = engine();
    engine.producer_uniforms("in=bg", Some(json!({ "isf_p_speed": 0.5, "isf_p_mode": 2, "name": "x" })));
    assert_eq!(engine.uniforms["in=bg"], [("isf_p_mode".to_string(), 2.0), ("isf_p_speed".to_string(), 0.5)].into());
    engine.producer_uniforms("in=bg", None);
    assert!(engine.uniforms.is_empty());
}

/// A clip with the streams `pipeline` names, which ends in `filesink name=out`.
fn write_clip(name: &str, pipeline: &str) -> Option<std::path::PathBuf> {
    let path = std::env::temp_dir().join(format!("gst-host-loop-{}-{name}", std::process::id()));
    let writer = gst::parse::launch(pipeline).ok()?;
    writer.downcast_ref::<gst::Bin>()?.by_name("out")?.set_property("location", path.to_str()?);
    writer.set_state(gst::State::Playing).ok()?;
    let end = writer.bus()?.timed_pop_filtered(gst::ClockTime::from_seconds(20), &[gst::MessageType::Eos, gst::MessageType::Error]);
    writer.set_state(gst::State::Null).ok()?;
    matches!(end?.view(), gst::MessageView::Eos(_)).then_some(path)
}

const LOOP_VIDEO: &str = "videotestsrc num-buffers=25 ! video/x-raw,width=64,height=64,framerate=25/1 ! x264enc speed-preset=ultrafast key-int-max=10 ! h264parse ! m.";
const LOOP_AUDIO: &str = "audiotestsrc num-buffers=50 samplesperbuffer=960 ! audio/x-raw,rate=48000,channels=2";

#[tokio::test]
async fn a_loop_of_sound_goes_on_without_a_gap() {
    goes_on_without_a_gap("sound.wav", &format!("{LOOP_AUDIO} ! wavenc ! filesink name=out"), false, true);
}

#[tokio::test]
async fn a_loop_of_a_silent_clip_goes_on_without_a_gap() {
    goes_on_without_a_gap("silent.mp4", &format!("mp4mux name=m ! filesink name=out {LOOP_VIDEO}"), true, false);
}

#[tokio::test]
async fn a_loop_of_picture_and_sound_goes_on_without_a_gap() {
    goes_on_without_a_gap("both.mkv", &format!("matroskamux name=m ! filesink name=out {LOOP_VIDEO} {LOOP_AUDIO} ! m."), true, true);
}

/// A loop plays on over its end: every stream goes on without a gap and without a flush, and each round begins exactly when
/// the hub clock says. Switched off, the loop plays its round to the end and holds the last frame.
fn goes_on_without_a_gap(name: &str, pipeline: &str, has_video: bool, has_audio: bool) {
    gst::init().unwrap();
    let Some(file) = write_clip(name, pipeline) else {
        eprintln!("SKIPPED: {name} cannot be written here");
        return;
    };
    let (mut engine, _writes, mut inputs) = engine_with_inputs();
    engine.clock = watch::channel(Some(ClockSample { offset_ms: 0.0, rtt_ms: 0.0 })).1;
    let id = format!("ly={name}=1=a").replace('.', "-");
    let key = UnitKey::Producer(id.clone());
    let spec = json!({ "id": id, "has_video": has_video, "has_audio": has_audio, "pipeline": format!("uridecodebin3 uri=\"file://{}\"", file.display()) });
    let producer = Producer::spawn(&serde_json::from_value(spec.clone()).unwrap()).unwrap();
    let pipeline = producer.pipeline().clone();
    // The running time of each buffer of the source's streams, and the flushes.
    let (seen, flushes) = (Arc::new(Mutex::new(BTreeMap::<String, Vec<f64>>::new())), Arc::new(Mutex::new(0)));
    for (sink, real) in [("vout", has_video), ("aout", has_audio)] {
        if !real {
            continue;
        }
        let (seen, flushes) = (seen.clone(), flushes.clone());
        let segment = Mutex::new(gst::FormattedSegment::<gst::ClockTime>::new());
        pipeline.by_name(sink).unwrap().static_pad("sink").unwrap().add_probe(
            gst::PadProbeType::BUFFER | gst::PadProbeType::EVENT_DOWNSTREAM | gst::PadProbeType::EVENT_FLUSH,
            move |_, info| {
                match info.event().map(|event| event.view()) {
                    Some(gst::EventView::Segment(event)) => *segment.lock().unwrap() = event.segment().clone().downcast().unwrap(),
                    Some(gst::EventView::FlushStop(_)) => {
                        *flushes.lock().unwrap() += 1;
                        seen.lock().unwrap().remove(sink);
                    }
                    _ => {}
                }
                if let Some(pts) = info.buffer().and_then(|buffer| buffer.pts())
                    && let Some(at) = segment.lock().unwrap().to_running_time(pts)
                {
                    seen.lock().unwrap().entry(sink.into()).or_default().push(at.nseconds() as f64 / 1e9);
                }
                gst::PadProbeReturn::Ok
            },
        );
    }
    let mut unit = Unit::new(spec, None, 0, 0);
    engine.watch(&key, &pipeline, 0, &unit);
    producer.set_state(gst::State::Paused).unwrap();
    unit.live = Some(Live::Producer(producer));
    engine.units.insert(key.clone(), unit);
    let started = local_ms();
    let mut record = json!({ "paused": false, "position": 0, "startedAt": started, "speed": 1, "loop": true });
    engine.transport(&id, Some(record.clone()));
    let mut run = |engine: &mut Engine, ms: u64, until: &dyn Fn(&Engine) -> bool| {
        let deadline = Instant::now() + Duration::from_millis(ms);
        while Instant::now() < deadline && !until(engine) {
            match inputs.try_recv() {
                Ok(Input::Pipeline { unit, generation, message }) => engine.pipeline_message(&unit, generation, message),
                Ok(_) => {}
                Err(_) => std::thread::sleep(Duration::from_millis(1)),
            }
        }
    };
    run(&mut engine, 3600, &|_| false);
    assert!(!engine.transports[&id].plain, "{name}: the rounds fit together");
    assert!(engine.transports[&id].playing.is_some(), "{name}: {:?} {:?}", engine.transports[&id], engine.units[&key].duration());
    // The next round may be on its way when the loop goes off: then it is the last one.
    record["loop"] = json!(false);
    engine.transport(&id, Some(record));
    run(&mut engine, 3000, &|engine| engine.transports[&id].at_end);
    assert!(engine.transports[&id].at_end, "{name}: the loop ends and is held");
    let took = (local_ms() - started) / 1000.0;
    pipeline.set_state(gst::State::Null).unwrap();
    let _ = std::fs::remove_file(&file);
    assert!((took - took.round()).abs() < 0.3, "{name}: it ends with a round, after {took} s");

    let seen = seen.lock().unwrap();
    assert_eq!(*flushes.lock().unwrap(), seen.len(), "{name}: only the first seek flushes");
    assert_eq!(seen.len(), usize::from(has_video) + usize::from(has_audio));
    for (sink, times) in seen.iter() {
        let longest = times.windows(2).map(|pair| pair[1] - pair[0]).fold(0.0, f64::max);
        let back = times.windows(2).any(|pair| pair[1] < pair[0]);
        assert!(longest < 0.045 && !back, "{name} {sink}: a gap of {longest} s, backwards: {back}");
        assert!(times.last().unwrap() - times[0] > 3.5, "{name} {sink}: {} s", times.last().unwrap() - times[0]);
    }
}

/// A source whose rounds end elsewhere than asked loops as before, by a flushing seek.
#[test]
fn an_inexact_demuxer_plays_no_rounds() {
    gst::init().unwrap();
    for (pipeline, rounds) in [("videotestsrc", true), ("filesrc ! qtdemux", true), ("filesrc ! tsdemux", false), ("souphttpsrc ! qtdemux", false)] {
        let spec = json!({ "id": "ly=rounds", "pipeline": format!("{pipeline} ! queue"), "has_video": true, "has_audio": false });
        match Producer::spawn(&serde_json::from_value(spec).unwrap()) {
            Ok(producer) => assert_eq!(producer.plays_rounds(), rounds, "{pipeline}"),
            Err(err) => eprintln!("SKIPPED: {pipeline}: {err:#}"),
        }
    }
}

#[tokio::test]
async fn ready_waits_for_the_initial_replay_barrier() {
    let (mut engine, _writes) = engine();
    let (ready_tx, mut ready_rx) = oneshot::channel();
    let mut ready = Some(ready_tx);

    engine.handle(Input::Kv(Event::Replayed), &mut ready).await;
    assert!(
        ready.is_some(),
        "one pattern's marker does not ready the engine"
    );
    assert!(ready_rx.try_recv().is_err());

    engine
        .handle(Input::InitialReplayComplete, &mut ready)
        .await;
    assert!(ready.is_none());
    assert!(ready_rx.try_recv().is_ok());
}

#[test]
fn a_removed_unit_stops_on_a_retire_thread() {
    gst::init().unwrap();
    let (mut engine, _writes, mut inputs) = engine_with_inputs();
    let key = live_producer(&mut engine, "in=gone", "black");

    engine.remove(&key);

    assert!(!engine.units.contains_key(&key));
    assert_eq!(
        engine.retiring.get(&key),
        Some(&1),
        "the old pipeline is retiring"
    );
    wait_retired(&mut inputs, &key);
    engine.retired(&key);
    assert!(engine.retiring.is_empty());
}

#[test]
fn a_rebuild_of_the_same_key_waits_for_the_old_pipeline() {
    gst::init().unwrap();
    let (mut engine, _writes, mut inputs) = engine_with_inputs();
    let key = live_producer(&mut engine, "in=cam", "black");

    // A new spec replaces the producer: the old one retires and the new one waits for it (same inter names).
    let next = json!({ "id": "in=cam", "pipeline": "videotestsrc is-live=true pattern=white" });
    engine.set(key.clone(), next.clone());
    let unit = engine.units.get(&key).expect("the waiting unit");
    assert!(unit.waiting);
    assert!(
        unit.live.is_none(),
        "nothing is built while the old pipeline stops"
    );
    assert!(unit.reset_dependents, "the channels re-plug once it starts");
    assert_eq!(unit.spec, next);

    // Another key is not held up by it.
    let other = UnitKey::Producer("in=other".into());
    engine.start(
        other.clone(),
        json!({ "id": "in=other", "pipeline": "videotestsrc is-live=true" }),
        0,
    );
    assert!(engine.units[&other].live.is_some());

    wait_retired(&mut inputs, &key);
    engine.retired(&key);
    let unit = engine.units.get(&key).expect("the built unit");
    assert!(!unit.waiting);
    assert!(
        unit.live.is_some(),
        "the replacement is built once the old one is gone"
    );

    engine.shutdown();
}

#[test]
fn a_pipeline_that_never_stops_holds_a_rebuild_up_only_for_a_while() {
    let key = UnitKey::Consumer("wr=main".into());
    let (inputs, mut rx) = mpsc::unbounded_channel();
    let (release, hung) = std::sync::mpsc::channel::<()>();
    let started = Instant::now();
    retire_on_thread(inputs, key.clone(), Duration::from_millis(200), move || {
        let _ = hung.recv();
    })
    .unwrap();
    wait_retired(&mut rx, &key);
    assert!(started.elapsed() >= Duration::from_millis(200));
    release.send(()).unwrap();
    std::thread::sleep(Duration::from_millis(200));
    assert!(rx.try_recv().is_err(), "it is reported once, also when it stops after all");
}

#[test]
fn an_idle_owner_cancels_a_waiting_build() {
    gst::init().unwrap();
    let (mut engine, _writes, mut inputs) = engine_with_inputs();
    let key = live_producer(&mut engine, "in=cam", "black");
    engine.set(
        key.clone(),
        json!({ "id": "in=cam", "owner": "playout", "pipeline": "videotestsrc is-live=true" }),
    );
    assert!(engine.units[&key].waiting);

    engine.go_idle(&key);
    wait_retired(&mut inputs, &key);
    engine.retired(&key);

    let unit = &engine.units[&key];
    assert!(unit.idle);
    assert!(!unit.waiting);
    assert!(unit.live.is_none(), "an idle owner's unit is not built");
}

#[test]
fn shutdown_stops_every_pipeline_inline() {
    gst::init().unwrap();
    let (mut engine, _writes) = engine();
    let key = live_producer(&mut engine, "in=a", "black");
    let pipeline = engine.units[&key].pipeline().unwrap();
    pipeline.set_state(gst::State::Playing).unwrap();

    engine.shutdown();

    assert!(
        engine.retiring.is_empty(),
        "nothing is left to a retire thread"
    );
    assert_eq!(pipeline.current_state(), gst::State::Null);
}

#[tokio::test]
async fn a_producer_reads_the_files_it_names_from_the_files_folder() {
    gst::init().unwrap();
    let root = std::env::temp_dir().join(format!("gst-domain-files-{}", std::process::id()));
    std::fs::create_dir_all(root.join("ograf")).unwrap();
    std::fs::write(root.join("ograf/still.png"), b"not really a png").unwrap();
    let (mut engine, _writes, _inputs) = engine_with_inputs();
    engine.files.root = root.clone();

    let key = UnitKey::Producer("ly=a".into());
    engine.set(key.clone(), json!({ "id": "ly=a", "pipeline": r#"filesrc location="studio-file:ograf/still.png" ! fakesink"#, "has_video": false, "has_audio": false }));
    assert!(engine.units[&key].live.is_some());
    engine.remove(&key);

    // A malformed reference is refused before anything is built (and by a set request).
    assert!(check_set("gst/producer/ly=c", Some(&json!({ "id": "ly=c", "pipeline": r#"uridecodebin3 uri="studio-file:../x""# }))).is_err());
    let _ = std::fs::remove_dir_all(root);
}
