// PLAYOUT spike S6: WHEP through the hub mount (GSTREAMER.md §3 S6). Throwaway example.
//
// The spike path: Chrome plays a live H.264 stream over WebRTC (a plain RTCPeerConnection WHEP
// client). The SDP offer travels browser -> hub HTTP mount /spike/whep (manifest "http", the
// extension HTTP bridge of core/hub/httpserver.go) -> the tiny Node spike backend -> NATS request
// `spike.s6.offer` -> THIS example, which owns the pipeline and one webrtcbin per viewer and
// answers with the SDP answer (ICE gathered first: host candidates only, at most 2 s).
//
// Pipeline (GSTREAMER.md §3 S6 "Do"):
//   videotestsrc is-live ! caps ! <strip probe> ! timeoverlay ! videoconvert
//     ! x264enc tune=zerolatency speed-preset=ultrafast key-int-max=50 bitrate=4000
//     ! h264parse ! video/x-h264,profile=constrained-baseline ! rtph264pay config-interval=-1
//     ! tee name=t allow-not-linked=true
//   per viewer:  t.src_%u ! queue leaky=downstream max-size-buffers=200 ! webrtcbin sink_<mline>
//
// Measurement burn-in: every frame carries its capture time as pixels. The strip probe paints 64
// big-endian bit blocks (16x16 px each, x 0..1024, y 48..64 of the I420 luma plane, 235 = 1 and
// 16 = 0, with neutral chroma under the strip) holding the capture time in unix microseconds
// (base + PTS). The receiving page decodes
// the strip from a canvas and compares it with its own clock (same machine, one clock). timeoverlay
// adds the human-readable running time for screenshot evidence.
//
// NATS (served for the whole run):
//   spike.s6.offer { sdp }     -> { session, sdp }   (the answer; { error } on failure)
//   spike.s6.close { session } -> { ok: true|false }
//
// Usage: s6_whep <nats-url> — the scratch hub's nats.url from /api/info.
//
// Results are recorded in ext/gst/README.md §S6.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, anyhow, bail};
use futures_util::StreamExt;
use gst::prelude::*;
use gstreamer as gst;
use gstreamer_sdp as gst_sdp;
use gstreamer_video as gst_video;
use gstreamer_webrtc as gst_webrtc;

const WIDTH: i32 = 1280;
const HEIGHT: i32 = 720;
const FPS: i32 = 50;
const ENC_KBPS: u32 = 4000;
const KEY_INT_MAX: u32 = 50; // one keyframe per second at 50 fps (§2.5 "keyframe every 1 s")
/// Burn-in strip: BITS big-endian bit blocks of BLOCK x BLOCK px at x 0..BITS*BLOCK, y STRIP_Y.
const BITS: usize = 64;
const BLOCK: usize = 16;
const STRIP_Y: usize = 48;

/// Unix time in microseconds (the same clock the receiving page uses; both run on this machine).
fn now_unix_us() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros() as u64
}

/// Paints the frame's capture time (unix µs = base + PTS) into the luma plane as the bit strip the
/// receiving page decodes from a canvas (whep.html `readStrip`). The base is measured on the first
/// frame: the pipeline's base time is not reliable yet at startup (start-time is NONE), but the
/// buffer's PTS and the wall clock at the probe are, and their difference holds for every frame.
fn paint_strip(info: &gst_video::VideoInfo, buffer: &mut gst::BufferRef, base_unix_us: &AtomicU64) {
    let Some(pts) = buffer.pts() else { return };
    let mut base = base_unix_us.load(Ordering::Relaxed);
    if base == 0 {
        base = now_unix_us().saturating_sub(pts.nseconds() / 1000);
        base_unix_us.store(base, Ordering::Relaxed);
    }
    let bits = base.saturating_add(pts.nseconds() / 1000); // ClockTime ns → µs
    let Ok(mut frame) = gst_video::VideoFrameRef::from_buffer_ref_writable(buffer, info) else {
        return;
    };
    let stride = info.stride()[0] as usize;
    {
        let Ok(plane) = frame.plane_data_mut(0) else {
            return;
        };
        for i in 0..BITS {
            let value: u8 = if (bits >> (BITS - 1 - i)) & 1 == 1 {
                235
            } else {
                16
            };
            let x0 = i * BLOCK;
            for y in STRIP_Y..STRIP_Y + BLOCK {
                plane[y * stride + x0..y * stride + x0 + BLOCK].fill(value);
            }
        }
    }
    // Neutral chroma under the strip: with the bars' own U/V the "white" blocks decode as tinted
    // RGB and the red-channel read is meaningless. I420 halves the chroma resolution.
    let uv_w = (BITS * BLOCK) / 2;
    let uv_h = BLOCK / 2;
    let uv_y = STRIP_Y / 2;
    for p in [1u32, 2] {
        let Ok(plane) = frame.plane_data_mut(p) else {
            continue;
        };
        let stride = info.stride()[p as usize] as usize;
        for y in uv_y..uv_y + uv_h {
            plane[y * stride..y * stride + uv_w].fill(128);
        }
    }
}

/// Builds the source branch: videotestsrc → strip probe → timeoverlay → convert → x264enc →
/// h264parse → constrained-baseline caps → rtph264pay → tee. Returns the pipeline, the tee and the
/// payloader (its `pt` is aligned with each offer).
fn build_pipeline(
    base_unix_us: &Arc<AtomicU64>,
) -> Result<(gst::Pipeline, gst::Element, gst::Element)> {
    let pipeline = gst::Pipeline::with_name("s6");
    pipeline.set_start_time(gst::ClockTime::NONE);

    let src = gst::ElementFactory::make("videotestsrc")
        .name("src")
        .property("is-live", true)
        .property_from_str("pattern", "smpte")
        .property("horizontal-speed", 200i32)
        .build()?;
    let raw_caps: gst::Caps =
        format!("video/x-raw,width={WIDTH},height={HEIGHT},framerate={FPS}/1,format=I420")
            .parse()
            .context("bad source caps")?;
    let caps = gst::ElementFactory::make("capsfilter")
        .name("caps")
        .property("caps", raw_caps)
        .build()?;
    let overlay = gst::ElementFactory::make("timeoverlay")
        .name("ts")
        .property("font-desc", "Sans Bold 42")
        .property_from_str("halignment", "right")
        .property_from_str("valignment", "bottom")
        .property("shaded-background", true)
        .build()?;
    let convert = gst::ElementFactory::make("videoconvert")
        .name("convert")
        .build()?;
    let enc = gst::ElementFactory::make("x264enc")
        .name("enc")
        .property_from_str("tune", "zerolatency")
        .property_from_str("speed-preset", "ultrafast")
        .property("key-int-max", KEY_INT_MAX)
        .property("bitrate", ENC_KBPS)
        .build()?;
    let parse = gst::ElementFactory::make("h264parse")
        .name("parse")
        .build()?;
    let profile_caps: gst::Caps = "video/x-h264,profile=constrained-baseline"
        .parse()
        .context("bad profile caps")?;
    let profile = gst::ElementFactory::make("capsfilter")
        .name("prof")
        .property("caps", profile_caps)
        .build()?;
    let pay = gst::ElementFactory::make("rtph264pay")
        .name("pay")
        .property("config-interval", -1i32)
        // The packets must carry the payload type the viewer's offer lists for H264 (webrtcbin does
        // not rewrite it). Chrome assigns 102 to the first H264 format; a mismatch is reported per
        // offer in negotiate(). Setting `pt` later is NOT safe: the payloader re-pushes caps and the
        // change event breaks the sink-pad/transceiver association ("Could not find caps for
        // mline 0", the answer comes back inactive).
        .property("pt", 102u32)
        .build()?;
    let tee = gst::ElementFactory::make("tee")
        .name("t")
        .property("allow-not-linked", true)
        .build()?;

    let chain = [
        &src, &caps, &overlay, &convert, &enc, &parse, &profile, &pay, &tee,
    ];
    pipeline.add_many(chain)?;
    for pair in chain.windows(2) {
        pair[0].link(pair[1])?;
    }

    // The burn-in probe, on the raw frame right after the source caps.
    let probe_pad = caps
        .static_pad("src")
        .ok_or_else(|| anyhow!("capsfilter without a src pad"))?;
    let base = base_unix_us.clone();
    probe_pad.add_probe(gst::PadProbeType::BUFFER, move |pad, info| {
        let (Some(buffer), Some(caps)) = (info.buffer_mut(), pad.current_caps()) else {
            return gst::PadProbeReturn::Ok;
        };
        let Some(writable) = buffer.get_mut() else {
            return gst::PadProbeReturn::Ok; // shared buffer: leave it alone
        };
        if let Ok(vi) = gst_video::VideoInfo::from_caps(&caps) {
            paint_strip(&vi, writable, &base);
        }
        gst::PadProbeReturn::Ok
    });

    Ok((pipeline, tee, pay))
}

/// One WHEP viewer: a queue (leaky, so a stalled viewer never adds latency) off the tee into a
/// webrtcbin's sink pad (one m-line).
struct Session {
    webrtc: gst::Element,
    queue: gst::Element,
    tee_src: gst::Pad,
}

type Sessions = Arc<Mutex<HashMap<String, Session>>>;

struct App {
    pipeline: gst::Pipeline,
    tee: gst::Element,
    pay: gst::Element,
    sessions: Sessions,
    counter: AtomicU64,
}

/// Tears one viewer down and releases its tee pad. True when the session existed.
fn drop_session(app: &App, session: &str) -> bool {
    let Some(s) = app.sessions.lock().unwrap().remove(session) else {
        return false;
    };
    let _ = s.webrtc.set_state(gst::State::Null);
    let _ = s.queue.set_state(gst::State::Null);
    app.tee.release_request_pad(&s.tee_src);
    let _ = app.pipeline.remove(&s.webrtc);
    let _ = app.pipeline.remove(&s.queue);
    true
}

/// The WHEP handshake engine side: align the payloader's payload type with the offer (webrtcbin
/// does not rewrite it — the packets must carry a PT the offer lists for H264), wait for RTP caps
/// on the webrtcbin sink pad (answering earlier yields a "recvonly" echo of the offer), apply the
/// offer, answer, gather ICE (host only, ≤ 2 s) and return (session id, answer SDP with the
/// gathered candidates appended).
async fn negotiate(app: &App, offer_text: &str) -> Result<(String, String)> {
    let msg =
        gst_sdp::SDPMessage::parse_buffer(offer_text.as_bytes()).context("not an SDP offer")?;
    let mline = msg
        .medias()
        .position(|m| m.media() == Some("video"))
        .ok_or_else(|| anyhow!("the offer has no video m-line"))?;
    if mline != 0 {
        bail!("the spike expects the video m-line first (got index {mline})");
    }
    // The payload type of the first H264 format in the offer: what the packets must carry.
    let pt = offer_text
        .lines()
        .find_map(|l| {
            l.strip_prefix("a=rtpmap:")
                .and_then(|r| r.split_once(' '))
                .filter(|(_, name)| name.starts_with("H264/"))
                .and_then(|(pt, _)| pt.parse::<u32>().ok())
        })
        .ok_or_else(|| anyhow!("the offer lists no H264 format"))?;
    let old_pt: u32 = app.pay.property("pt");
    if old_pt != pt {
        println!(
            "s6 note: the offer's first H264 payload type is {pt}, the graph sends {old_pt} \
             (changing pt mid-stream is unsafe; the spike expects Chrome's 102)"
        );
    }
    let n = app.counter.fetch_add(1, Ordering::Relaxed);
    let session = format!("s{n}");

    let webrtc = gst::ElementFactory::make("webrtcbin")
        .name(format!("wb-{n}"))
        .build()?;
    let queue = gst::ElementFactory::make("queue")
        .name(format!("q-{n}"))
        .property_from_str("leaky", "downstream")
        // RTP packets, not frames: 200 buffers ≈ 250 ms at 720p50. The old 5 dropped most of the
        // stream whenever webrtcbin's send path was a few milliseconds behind.
        .property("max-size-buffers", 200u32)
        .property("max-size-bytes", 0u32)
        .property("max-size-time", 0u64)
        .build()?;
    app.pipeline.add_many([&queue, &webrtc])?;
    let tee_src = app
        .tee
        .request_pad_simple("src_%u")
        .ok_or_else(|| anyhow!("tee gave no request pad"))?;
    let queue_src = queue
        .static_pad("src")
        .ok_or_else(|| anyhow!("queue without a src pad"))?;
    // Only webrtcbin is synced now: it has no sink pad yet, so nothing can push into it. The queue
    // stays in NULL until both of its pads are linked, because a queue whose src pad is unlinked
    // while PLAYING stops its task on NOT_LINKED and does not resume when the pad is linked later.
    webrtc.sync_state_with_parent()?;
    app.sessions.lock().unwrap().insert(
        session.clone(),
        Session {
            webrtc: webrtc.clone(),
            queue: queue.clone(),
            tee_src: tee_src.clone(),
        },
    );

    // Local ICE candidates, appended to the answer text (non-trickle: the answer carries them).
    let candidates = Arc::new(Mutex::new(Vec::<String>::new()));
    {
        let collected = candidates.clone();
        webrtc.connect("on-ice-candidate", false, move |values| {
            if let Ok(cand) = values[2].get::<String>()
                && !cand.is_empty()
            {
                collected.lock().unwrap().push(format!("a={cand}"));
            }
            None
        });
    }

    // set-remote-description(offer) creates the transceiver for the m-line, with the direction
    // from the offer (recvonly for a viewer). Requesting a sink pad for a recvonly transceiver is
    // rejected, and an answer built from one intersects to "inactive": the transceiver must be
    // flipped to sendonly before the pad is attached and the answer is created.
    let offer = gst_webrtc::WebRTCSessionDescription::new(gst_webrtc::WebRTCSDPType::Offer, msg);
    let (tx, rx) = tokio::sync::oneshot::channel();
    let promise = gst::Promise::with_change_func(move |res| {
        let _ = tx.send(res.is_ok());
    });
    webrtc.emit_by_name::<()>("set-remote-description", &[&offer, &promise]);
    if !rx.await.unwrap_or(false) {
        drop_session(app, &session);
        bail!("set-remote-description was interrupted");
    }

    let trans = webrtc
        .emit_by_name::<Option<gst_webrtc::WebRTCRTPTransceiver>>("get-transceiver", &[&0i32])
        .ok_or_else(|| anyhow!("webrtcbin has no transceiver for m-line 0"))?;
    if trans.mlineindex() != mline as u32 {
        drop_session(app, &session);
        bail!(
            "transceiver 0 is for m-line {}, expected {mline}",
            trans.mlineindex()
        );
    }
    trans.set_direction(gst_webrtc::WebRTCRTPTransceiverDirection::Sendonly);
    // The encoder's SPS says profile-level-id=42c020 (constrained baseline 3.2), while Chrome's
    // H264 formats declare 42001f/42e01f. webrtcbin intersects the pad caps with the offer and
    // rejects the m-line on that string mismatch. Declare the shape we actually send (payload,
    // clock, packetization) without the SPS-derived profile fields: the offer's own profile-level-id
    // then stays in the answer, and the in-band SPS configures the decoder.
    let prefs: gst::Caps = format!(
        "application/x-rtp,media=video,clock-rate=90000,encoding-name=H264,payload={pt},packetization-mode=(string)1"
    )
    .parse()
    .context("bad codec preference caps")?;
    trans.set_codec_preferences(Some(&prefs));
    println!(
        "s6 note: transceiver mid={:?} direction={:?}",
        trans.mid(),
        trans.direction()
    );

    // Attach the sink pad while the queue is still in NULL. The pad is a ghost pad whose target is
    // only set when the local description is applied (webrtcbin connects the input stream then), so
    // nothing may push into it yet. The queue's src is linked first: its task starts with a valid
    // peer when the queue is brought up later.
    let webrtc_sink = webrtc
        .request_pad_simple(&format!("sink_{mline}"))
        .ok_or_else(|| anyhow!("webrtcbin gave no sink pad"))?;
    if webrtc_sink.name() != format!("sink_{mline}") {
        bail!(
            "webrtcbin pad {} does not match m-line {mline}",
            webrtc_sink.name()
        );
    }
    queue_src.link(&webrtc_sink)?;

    // create-answer → the answer SDP text (the change func runs on a GStreamer thread and hands
    // plain text back over the channel). The answer must be created before data flows: webrtcbin
    // connects the input stream and lifts the sink pad's block when the local description is set.
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<String>>();
    let promise = gst::Promise::with_change_func(move |res| {
        let text = res
            .ok()
            .flatten()
            .and_then(|s| s.get::<gst_webrtc::WebRTCSessionDescription>("answer").ok())
            .and_then(|a| a.sdp().as_text().ok());
        let _ = tx.send(text);
    });
    webrtc.emit_by_name::<()>("create-answer", &[&None::<gst::Structure>, &promise]);
    let answer_text = rx
        .await
        .unwrap_or(None)
        .ok_or_else(|| anyhow!("create-answer failed"))?;
    eprintln!(
        "s6: answer m-line {:?} dir {:?} pt {pt}",
        answer_text
            .lines()
            .find(|l| l.starts_with("m="))
            .unwrap_or(""),
        answer_text
            .lines()
            .find(|l| {
                l.starts_with("a=sendonly")
                    || l.starts_with("a=recvonly")
                    || l.starts_with("a=inactive")
                    || l.starts_with("a=sendrecv")
            })
            .unwrap_or("")
    );

    // set-local-description(answer): this is what connects the sink pad's input stream to rtpbin.
    let local = gst_webrtc::WebRTCSessionDescription::new(
        gst_webrtc::WebRTCSDPType::Answer,
        gst_sdp::SDPMessage::parse_buffer(answer_text.as_bytes())?,
    );
    let (tx, rx) = tokio::sync::oneshot::channel();
    let promise = gst::Promise::with_change_func(move |res| {
        let _ = tx.send(res.is_ok());
    });
    webrtc.emit_by_name::<()>("set-local-description", &[&local, &promise]);
    if !rx.await.unwrap_or(false) {
        drop_session(app, &session);
        bail!("set-local-description was interrupted");
    }

    // Now the queue can go up and the tee can feed it. Sync first, then link: the tee must never
    // push into a NULL queue.
    let queue_sink = queue
        .static_pad("sink")
        .ok_or_else(|| anyhow!("queue without a sink pad"))?;
    queue.sync_state_with_parent()?;
    tee_src.link(&queue_sink)?;

    // The first RTP caps on the webrtcbin pad prove the input stream is wired; media flow itself is
    // measured by the harness. Log rather than fail: the answer is already on its way to the viewer.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while webrtc_sink.current_caps().is_none() && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    if webrtc_sink.current_caps().is_none() {
        eprintln!(
            "s6: no RTP caps on the webrtcbin sink pad after 2 s (queue {:?}, tee linked {})",
            queue.current_state(),
            tee_src.is_linked()
        );
    }

    // ICE gathering: host candidates only (no STUN/TURN configured), at most 2 s (§2.3).
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while webrtc.property::<gst_webrtc::WebRTCICEGatheringState>("ice-gathering-state")
        != gst_webrtc::WebRTCICEGatheringState::Complete
        && tokio::time::Instant::now() < deadline
    {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let mut text = answer_text.trim_end().to_string();
    text.push_str("\r\n");
    for line in candidates.lock().unwrap().iter() {
        text.push_str(line);
        text.push_str("\r\n");
    }
    Ok((session, text))
}

#[tokio::main]
async fn main() -> Result<()> {
    gst::init().context("GStreamer failed to initialise")?;
    let nats_url = std::env::args()
        .nth(1)
        .or_else(|| std::env::var("STUDIO_NATS_URL").ok())
        .context("usage: s6_whep <nats-url>")?;

    let base_unix_us = Arc::new(AtomicU64::new(0));
    let (pipeline, tee, pay) = build_pipeline(&base_unix_us)?;
    pipeline.set_state(gst::State::Playing)?;
    if let Some(bus) = pipeline.bus() {
        std::thread::spawn(move || {
            use gst::MessageView;
            loop {
                let Some(msg) = bus.timed_pop(gst::ClockTime::from_mseconds(200)) else {
                    continue;
                };
                match msg.view() {
                    MessageView::Error(e) => {
                        eprintln!("s6 bus error: {} debug={:?}", e.error(), e.debug())
                    }
                    MessageView::Warning(w) => eprintln!("s6 bus warning: {}", w.error()),
                    MessageView::Eos(_) => eprintln!("s6 bus eos"),
                    _ => {}
                }
            }
        });
    }
    std::thread::sleep(Duration::from_millis(100));

    let client = async_nats::connect(nats_url.as_str())
        .await
        .with_context(|| format!("cannot connect to the NATS server at {nats_url}"))?;
    let mut offers = client
        .subscribe("spike.s6.offer")
        .await
        .context("cannot subscribe to spike.s6.offer")?;
    let mut closes = client
        .subscribe("spike.s6.close")
        .await
        .context("cannot subscribe to spike.s6.close")?;

    let app = App {
        pipeline,
        tee,
        pay,
        sessions: Sessions::default(),
        counter: AtomicU64::new(1),
    };
    println!("s6_whep ready encoder=x264enc stream={WIDTH}x{HEIGHT}@{FPS}");

    loop {
        tokio::select! {
            msg = offers.next() => {
                let Some(msg) = msg else { break };
                let Some(reply) = msg.reply.clone() else { continue };
                let req: serde_json::Value = serde_json::from_slice(&msg.payload).unwrap_or_default();
                let sdp = req["sdp"].as_str().unwrap_or_default().to_string();
                let t0 = std::time::Instant::now();
                let out = match negotiate(&app, &sdp).await {
                    Ok((session, answer)) => {
                        println!("offer ok session={session} answer_ms={}", t0.elapsed().as_millis());
                        serde_json::json!({ "session": session, "sdp": answer })
                    }
                    Err(err) => {
                        println!("offer error: {err:#}");
                        serde_json::json!({ "error": format!("{err:#}") })
                    }
                };
                client
                    .publish(reply, out.to_string().into())
                    .await
                    .context("cannot reply to spike.s6.offer")?;
            }
            msg = closes.next() => {
                let Some(msg) = msg else { break };
                let req: serde_json::Value = serde_json::from_slice(&msg.payload).unwrap_or_default();
                let session = req["session"].as_str().unwrap_or_default().to_string();
                let dropped = drop_session(&app, &session);
                println!("close session={session} dropped={dropped}");
                if let Some(reply) = msg.reply {
                    client
                        .publish(reply, serde_json::json!({ "ok": dropped }).to_string().into())
                        .await
                        .context("cannot reply to spike.s6.close")?;
                }
            }
        }
    }
    Ok(())
}
