//! RTSP mounts (PLAYOUT §2.3 `mount`, T16). The engine runs one `RTSPServer` on `config.rtspPort`, on a
//! GLib main loop of its own thread. A graph with a `mount` is not run by the reconciler: it becomes a shared
//! media factory at that path, and each media the server makes for it is a bin filled by the same builder
//! as every other graph (`graph::populate`: the element factories, props through their GParamSpec, the
//! links, taps). Its payloaders are the elements named `pay0`, `pay1`, … that the server looks for.
//!
//! The factory is a `RTSPMediaFactory` subclass whose `create_element` returns that bin, rather than a
//! `gst_parse_launch` description written from the spec: the builder already converts every prop by its
//! GParamSpec and links request and sometimes pads, which a launch string would have to re-encode (quoting,
//! flags, caps, `name.video` pads) and then re-parse with different rules.

use std::sync::{Arc, Mutex};

use anyhow::{Context, anyhow, ensure};
use gst::glib;
use gst::prelude::*;
use gst_rtsp_server::prelude::*;
use gst_rtsp_server::subclass::prelude::*;
use gstreamer as gst;
use gstreamer_rtsp_server as gst_rtsp_server;
use gstreamer_rtsp_server::gst_rtsp;

use crate::graph::{self, GraphSpec};
use crate::kv::Streams;

/// Called with the state of each media of a mount as it changes (the reconciler reports it).
pub type OnState = Arc<dyn Fn(gst::State) + Send + Sync>;

/// What a mount serves: the graph, the queue its taps publish into, and where its state goes.
#[derive(Clone)]
struct Mount {
    spec: GraphSpec,
    streams: Streams,
    on_state: OnState,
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
            let bin = gst::Bin::new();
            match graph::populate(&bin, &mount.spec, &mount.streams) {
                Ok(()) => Some(bin.upcast()),
                Err(err) => {
                    tracing::warn!(err = %format!("{err:#}"), "an RTSP mount failed to build");
                    None
                }
            }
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
    /// Serves `spec` at `path` as a shared media. The spec is built once into a throwaway bin first, so a
    /// broken graph is an error now rather than for the first client.
    pub fn mount(
        &self,
        path: &str,
        spec: &GraphSpec,
        streams: &Streams,
        on_state: OnState,
    ) -> anyhow::Result<()> {
        ensure!(
            path.starts_with('/'),
            "mount \"{path}\" does not start with /"
        );
        let check = gst::Bin::new();
        graph::populate(&check, spec, streams)?;
        let _ = check.set_state(gst::State::Null);
        let factory: GraphFactory = glib::Object::new();
        factory.set_shared(true);
        *factory.imp().mount.lock().unwrap() = Some(Mount {
            spec: spec.clone(),
            streams: streams.clone(),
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
