//! Channel masks for raw audio caps. GStreamer requires a `channel-mask` when a stream has more than two channels;
//! the layouts below are the fallback positions `audiotestsrc` and the RTP depayloaders use, and above eight channels
//! the mask is 0 (unpositioned): a multichannel stream such as AES67 keeps its own channel order.

use gstreamer as gst;

/// The default channel mask for `channels` interleaved channels.
pub fn channel_mask(channels: u32) -> u64 {
    match channels {
        1 => 0x4,
        2 => 0x3,
        3 => 0xb,
        4 => 0x33,
        5 => 0x37,
        6 => 0x3f,
        7 => 0x13f,
        8 => 0xc3f,
        _ => 0,
    }
}

/// The mask as a caps field value.
pub fn channel_mask_field(channels: u32) -> gst::Bitmask {
    gst::Bitmask::new(channel_mask(channels))
}
