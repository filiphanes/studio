//! Small helpers shared across the engine modules.

use gstreamer as gst;

/// The GStreamer error as the text a user reads (the top-level message, then its cause).
pub(crate) fn parse_error(err: &gst::glib::Error) -> String {
    let mut text = err.message().to_string();
    let mut source = std::error::Error::source(err);
    while let Some(err) = source {
        text.push_str(": ");
        text.push_str(&err.to_string());
        source = err.source();
    }
    text
}
