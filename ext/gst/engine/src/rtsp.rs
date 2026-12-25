//! RTSP mounts (`mount`). The engine runs one `RTSPServer` on `config.rtspPort`, on a
//! GLib main loop of its own thread. A Consumer with a `mount` is not run by the engine: it becomes a
//! shared media factory at that path, and each media the server makes for it is a pipeline filled by the
//! same consumer builder as every other output. Its payloaders are the elements named `pay0`, `pay1`, … that
//! the server looks for.
//!
//! The factory is a `RTSPMediaFactory` subclass: its `create_element` returns that chain as a bin, and its
//! `create_pipeline` the pipeline the server runs it in, with the engine's shared clock, base time and GL context
//! like every other Consumer. Buffers come through `intersrc` with the engine's timestamps, so on the server's own
//! pipeline, which starts its time at the first client, they would all be far in the future.

use std::sync::{Arc, Mutex};

use anyhow::{Context, anyhow, ensure};
use gst::glib;
use gst::prelude::*;
use gst_rtsp_server::prelude::*;
use gst_rtsp_server::subclass::prelude::*;
use gstreamer as gst;
use gstreamer_rtsp_server as gst_rtsp_server;
use gstreamer_rtsp_server::gst_rtsp;

use crate::channel::{MediaKind, source_output};

/// Called with the state of each media of a mount as it changes (the engine reports it).
pub type OnState = Arc<dyn Fn(gst::State) + Send + Sync>;

/// What a mount serves: an output pipeline (the same chain a Consumer would run) and where its state goes.
///
/// The chain's entry elements are the template's `in_v` / `in_a`; the factory adds the `intersrc` for the
/// channel's mix, so the payloaders (`pay0`, `pay1`) stay direct children of the pipeline the RTSP server
/// looks through.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MountSpec {
    pub pipeline: String,
    /// The producer base name the video intersrc reads (`ch=main`, `prod=in=cam1`).
    pub source: String,
    /// The audio producer when it differs (a clean feed reads the channel's full mix): `ch=main`.
    pub audio_source: Option<String>,
    pub video: bool,
    pub audio: bool,
}

#[derive(Clone)]
struct Mount {
    spec: MountSpec,
    on_state: OnState,
}

/// Builds what one shared RTSP media runs: the chain plus an `intersrc ! queue` into each named input, in a bin
/// whose direct children are the payloaders the server looks for. A bin and not a pipeline: the server puts it in
/// the pipeline `create_pipeline` made, and a pipeline inside a pipeline loses the engine's base time.
fn build(spec: &MountSpec) -> anyhow::Result<gst::Bin> {
    let bin = gst::parse::bin_from_description(&spec.pipeline, false)
        .map_err(|err| anyhow!("the RTSP chain cannot be parsed: {err}"))?;
    for (kind, wanted, entry) in [("v", spec.video, "in_v"), ("a", spec.audio, "in_a")] {
        if !wanted {
            continue;
        }
        let sink_element = bin
            .by_name(entry)
            .ok_or_else(|| anyhow!("the RTSP chain has no \"{entry}\" entry element"))?;
        let sink = sink_element
            .static_pad("sink")
            .ok_or_else(|| anyhow!("\"{entry}\" has no sink pad"))?;
        // A range output reads the sub-mix for video and the channel's full mix for audio.
        let source = if kind == "a" {
            spec.audio_source.as_deref().unwrap_or(&spec.source)
        } else {
            &spec.source
        };
        let producer = source_output(
            source,
            if kind == "a" {
                MediaKind::Audio
            } else {
                MediaKind::Video
            },
        );
        let src = gst::ElementFactory::make("intersrc")
            .name(format!("{kind}_src"))
            .property("producer-name", producer)
            .build()?;
        let queue = gst::ElementFactory::make("queue")
            .name(format!("{kind}_queue"))
            .build()?;
        bin.add_many([&src, &queue])?;
        gst::Element::link(&src, &queue)?;
        queue.static_pad("src").expect("queue src").link(&sink)?;
    }
    Ok(bin)
}

mod imp {
    use super::*;

    #[derive(Default)]
    pub struct GraphFactory {
        pub(super) mount: Mutex<Option<Mount>>,
    }

    #[glib::object_subclass]
    impl ObjectSubclass for GraphFactory {
        const NAME: &'static str = "GstHostGraphFactory";
        type Type = super::GraphFactory;
        type ParentType = gst_rtsp_server::RTSPMediaFactory;
    }

    impl ObjectImpl for GraphFactory {}

    impl RTSPMediaFactoryImpl for GraphFactory {
        fn create_element(&self, _url: &gst_rtsp::RTSPUrl) -> Option<gst::Element> {
            let mount = self.mount.lock().unwrap().clone()?;
            match build(&mount.spec) {
                Ok(bin) => Some(bin.upcast()),
                Err(err) => {
                    tracing::warn!(err = %format!("{err:#}"), "an RTSP mount failed to build");
                    None
                }
            }
        }

        fn create_pipeline(&self, media: &gst_rtsp_server::RTSPMedia) -> Option<gst::Pipeline> {
            let pipeline = gst::Pipeline::new();
            crate::engine_context::configure_pipeline(&pipeline);
            media.take_pipeline(&pipeline);
            Some(pipeline)
        }

        fn media_configure(&self, media: &gst_rtsp_server::RTSPMedia) {
            self.parent_media_configure(media);
            let Some(mount) = self.mount.lock().unwrap().clone() else {
                return;
            };
            let on_state = mount.on_state;
            media.connect_new_state(move |_, state| {
                on_state(match state {
                    4 => gst::State::Playing,
                    3 => gst::State::Paused,
                    _ => gst::State::Null,
                })
            });
        }
    }
}

glib::wrapper! {
    pub struct GraphFactory(ObjectSubclass<imp::GraphFactory>)
        @extends gst_rtsp_server::RTSPMediaFactory;
}

/// The engine's RTSP server.
pub struct Server {
    server: gst_rtsp_server::RTSPServer,
    pub port: u16,
}

/// Starts the server on `port` (0: any free port) and runs its main loop on a thread of its own, on a main
/// context of its own (nothing else in the engine iterates GLib contexts, and none ever competes for this
/// one). Fails when the port cannot be bound.
pub fn start(port: u16) -> anyhow::Result<Server> {
    let server = gst_rtsp_server::RTSPServer::new();
    server.set_service(&port.to_string());
    let context = glib::MainContext::new();
    server
        .attach(Some(&context))
        .map_err(|_| anyhow!("cannot listen for RTSP on port {port}"))?;
    let bound = u16::try_from(server.bound_port()).context("the RTSP server has no port")?;
    std::thread::Builder::new()
        .name("rtsp".into())
        .spawn(move || {
            glib::MainLoop::new(Some(&context), false).run();
        })
        .context("cannot start the RTSP thread")?;
    Ok(Server {
        server,
        port: bound,
    })
}

impl Server {
    /// Serves `spec` at `path` as a shared media. The spec is built once and thrown away first, so
    /// a broken chain is an error now rather than for the first client.
    pub fn mount(&self, path: &str, spec: &MountSpec, on_state: OnState) -> anyhow::Result<()> {
        ensure!(
            path.starts_with('/'),
            "mount \"{path}\" does not start with /"
        );
        let check = build(spec)?;
        let _ = check.set_state(gst::State::Null);
        let factory: GraphFactory = glib::Object::new();
        factory.set_shared(true);
        *factory.imp().mount.lock().unwrap() = Some(Mount {
            spec: spec.clone(),
            on_state,
        });
        let mounts = self
            .server
            .mount_points()
            .ok_or_else(|| anyhow!("the RTSP server has no mount points"))?;
        mounts.add_factory(path, factory);
        Ok(())
    }

    /// Stops serving `path`: new clients get "not found", and the clients watching it are closed (which
    /// releases their sessions and stops the path's RTP to them).
    pub fn unmount(&self, path: &str) {
        if let Some(mounts) = self.server.mount_points() {
            mounts.remove_factory(path);
        }
        self.server.client_filter(Some(&mut |_, client| {
            let mut watching = false;
            client.session_filter(Some(&mut |_, session| {
                let (media, matched) = session.media(path);
                // `matched` is the length of the session's media path that prefixes `path`.
                watching |= media.is_some() && usize::try_from(matched).ok() == Some(path.len());
                gst_rtsp_server::RTSPFilterResult::Keep
            }));
            if watching {
                gst_rtsp_server::RTSPFilterResult::Remove
            } else {
                gst_rtsp_server::RTSPFilterResult::Keep
            }
        }));
    }
}

#[cfg(test)]
#[path = "tests/rtsp.rs"]
mod tests;
